import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mintConsoleLink } from '../../../console.js';
import { createTestContext, importPetstore, type TestContext } from '../../../test/fakes/app-context.js';
import { createFakeIdp, type FakeIdp, type Grant } from '../../../test/fakes/idp.js';
import type { NoMembershipSignIn } from '../../../extensions.js';

describe('console auth: local link, me, logout', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  }, 60_000);
  afterAll(async () => t?.close());

  it('auth.config is public', async () => {
    const r = await t.json(null, { url: '/api/auth/config' }, 200);
    expect(r).toMatchObject({ localLink: true, demoReadOnly: false, oidc: { enabled: false } });
    // the "Report an issue" button target (NEUROUTER_ISSUE_URL default)
    expect(r.issueUrl).toBe('https://github.com/neurouter/core/issues/new');
    expect((await t.as(null, { url: '/api/auth/oidc/start' })).statusCode).toBe(404);
  });

  it('a minted link signs in once (Me + cookie), then is single-use', async () => {
    const url = await mintConsoleLink(t.s.services);
    expect(url).toMatch(/^http:\/\/console\.test\/auth\/link#t=/);
    const token = url.split('#t=')[1]!;
    const r = await t.as(null, { method: 'POST', url: '/api/auth/link', payload: { token } });
    expect(r.statusCode).toBe(200);
    const me = JSON.parse(r.body);
    // the bootstrap admin owns the install's organization (multi-tenancy spec §2.2)
    expect(me.user).toMatchObject({ email: 'admin@localhost', role: 'owner', anonymous: false });
    expect(me.capabilities).toEqual(expect.arrayContaining(['settings:write', 'members:manage', 'tenant:delete']));
    expect(me.tenant).toMatchObject({ slug: 'default', role: 'owner', kind: 'org', status: 'active' });
    expect(me.tenants).toHaveLength(1);
    expect(me.tenancy).toEqual({ multi: false });
    const cookie = String(r.headers['set-cookie']).split(';')[0]!;
    const me2 = await t.s.app.inject({ url: '/api/me', headers: { cookie } });
    expect(JSON.parse(me2.body).user.email).toBe('admin@localhost');
    expect((await t.as(null, { method: 'POST', url: '/api/auth/link', payload: { token } })).statusCode).toBe(401);
    const out = await t.s.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, 'x-csrf-token': me.csrfToken } });
    expect(JSON.parse(out.body)).toEqual({ endSessionUrl: null });
    expect((await t.s.app.inject({ url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
  });

  it('me.get without a session is 401 outside demo mode; badges', async () => {
    expect((await t.as(null, { url: '/api/me' })).statusCode).toBe(401);
    expect(await t.json(t.admin, { url: '/api/me/badges' }, 200)).toEqual({ inboxOpen: 0, evalsRunning: 0 });
  });
});

describe('demo mode (NEUROUTER_DEMO_READ_ONLY)', () => {
  let t: TestContext;
  let serverId: string;
  beforeAll(async () => {
    t = await createTestContext({ NEUROUTER_DEMO_READ_ONLY: 'true' });
    serverId = (await importPetstore(t)).id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('anonymous GET /api/me creates a viewer session; mutations → 403 demo_read_only; allow-listed ones pass; secrets masked', async () => {
    const r = await t.as(null, { url: '/api/me' });
    const me = JSON.parse(r.body);
    expect(me.user).toMatchObject({ anonymous: true, role: 'viewer' });
    const cookie = String(r.headers['set-cookie']).split(';')[0]!;
    const h = { cookie, 'x-csrf-token': me.csrfToken };
    expect((await t.s.app.inject({ url: '/api/servers', headers: h })).statusCode).toBe(200);
    const m = await t.s.app.inject({ method: 'PATCH', url: `/api/servers/${serverId}`, payload: { description: 'x' }, headers: h });
    expect(m.statusCode).toBe(403);
    expect(JSON.parse(m.body).reason).toBe('demo_read_only');
    const v = await t.s.app.inject({ method: 'POST', url: '/api/overlays/validate', payload: { serverId, yaml: 'overlay: 1\n' }, headers: h });
    expect(v.statusCode).toBe(200);
    const url = await t.s.app.inject({ method: 'POST', url: '/api/spec-previews', payload: { source: { url: 'https://example.com/spec.yaml' } }, headers: h });
    expect(url.statusCode).toBe(403);
    const gql = await t.s.app.inject({ method: 'POST', url: '/api/spec-previews', payload: { source: { graphqlEndpoint: 'https://example.com/graphql' } }, headers: h });
    expect(gql.statusCode).toBe(403);
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/environments`, payload: { slug: 'prod', kind: 'prod', baseUrl: 'https://api.example.com', auth: { type: 'bearer', secretRef: 'env:PET_TOKEN' } } }, 201);
    const envs = JSON.parse((await t.s.app.inject({ url: `/api/servers/${serverId}/environments`, headers: h })).body);
    const prod = envs.items.find((e: any) => e.slug === 'prod');
    expect(prod.auth.secretRef).toBe('env:••••');
  });

  it('signed-in admins keep full access in demo mode', async () => {
    expect((await t.as(t.admin, { method: 'PATCH', url: `/api/servers/${serverId}`, payload: { description: 'Demo' } })).statusCode).toBe(200);
  });
});

describe('sign-in providers: back-compat with the 0.5.1 OIDC config', () => {
  it('without AUTH_PROVIDERS the OIDC_* provider is the only one and keeps its routes', async () => {
    const t = await createTestContext({ OIDC_ISSUER: 'https://idp.example.com', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's', OIDC_DISPLAY_NAME: 'Acme SSO' });
    try {
      const r = await t.json(null, { url: '/api/auth/config' }, 200);
      expect(r.oidc).toEqual({ enabled: true, displayName: 'Acme SSO' });
      expect(r.providers).toEqual([{ id: 'oidc', displayName: 'Acme SSO', startUrl: '/api/auth/oidc/start' }]);
      for (const p of ['google', 'github', 'microsoft']) expect((await t.as(null, { url: `/auth/login/${p}` })).statusCode).toBe(404);
      // a callback without a matching state still lands on the login page with an error, as in 0.5.1
      const cb = await t.as(null, { url: '/api/auth/oidc/callback?code=x&state=nope' });
      expect(cb.statusCode).toBe(302);
      expect(cb.headers.location).toBe('/auth/login?error=idp_error');
    } finally {
      await t.close();
    }
  }, 60_000);

  it('AUTH_PROVIDERS without oidc turns the OIDC_* provider and its 0.5.1 routes off', async () => {
    const t = await createTestContext({ AUTH_PROVIDERS: 'github', GITHUB_CLIENT_ID: 'gh', GITHUB_CLIENT_SECRET: 'ghs', OIDC_ISSUER: 'https://idp.example.com', OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's' });
    try {
      const r = await t.json(null, { url: '/api/auth/config' }, 200);
      expect(r.oidc.enabled).toBe(false);
      expect(r.providers).toEqual([{ id: 'github', displayName: 'GitHub', startUrl: '/auth/login/github' }]);
      expect((await t.as(null, { url: '/api/auth/oidc/start' })).statusCode).toBe(404);
      expect((await t.as(null, { url: '/auth/login/oidc' })).statusCode).toBe(404);
      expect((await t.as(null, { url: '/auth/login/nope' })).statusCode).toBe(404);
    } finally {
      await t.close();
    }
  }, 60_000);
});

describe('sign-in providers over HTTP (mocked Google, GitHub, Microsoft)', () => {
  let t: TestContext;
  let idp: FakeIdp;
  const hookCalls: NoMembershipSignIn[] = [];
  let hookResult: () => Promise<string | null> = async () => '/signup';
  const TID = '11111111-2222-3333-4444-555555555555';
  beforeAll(async () => {
    idp = await createFakeIdp();
    t = await createTestContext(
      { AUTH_PROVIDERS: 'google,github,microsoft', GOOGLE_CLIENT_ID: 'g-cid', GOOGLE_CLIENT_SECRET: 'g-cs', GITHUB_CLIENT_ID: 'gh-cid', GITHUB_CLIENT_SECRET: 'gh-cs', MICROSOFT_CLIENT_ID: 'ms-cid', MICROSOFT_CLIENT_SECRET: 'ms-cs' },
      { outboundFetch: idp.fetch },
      {
        auth: {
          onNoMembership: async (u) => {
            hookCalls.push(u);
            return hookResult();
          },
        },
      },
    );
  }, 60_000);
  afterAll(async () => t?.close());

  const cookieOf = (r: { headers: Record<string, unknown> }, name: string) => {
    const all = ([] as string[]).concat((r.headers['set-cookie'] as string | string[] | undefined) ?? []);
    return all.find((c) => c.startsWith(`${name}=`))?.split(';')[0] ?? null;
  };

  /** Browser: start → (provider) → callback with the binding cookie. */
  async function signIn(provider: string, grant: Grant, returnTo = '/servers', opts: { dropCookie?: boolean } = {}) {
    const start = await t.as(null, { url: `/auth/login/${provider}?returnTo=${encodeURIComponent(returnTo)}` });
    expect(start.statusCode).toBe(302);
    const bind = cookieOf(start, t.s.config.cookieNames.login);
    expect(bind).toBeTruthy();
    expect(String(start.headers['set-cookie'])).toMatch(/HttpOnly/i);
    const loc = new URL(String(start.headers.location));
    expect(loc.searchParams.get('redirect_uri')).toBe(`http://console.test/auth/callback/${provider}`);
    const code = idp.authorize(loc.href, grant);
    const cb = await t.as(null, { url: `/auth/callback/${provider}?code=${code}&state=${loc.searchParams.get('state')}`, headers: opts.dropCookie ? {} : { cookie: bind! } });
    return { start, cb, session: cookieOf(cb, t.s.config.cookieNames.session) };
  }

  it('auth.config lists one button per provider', async () => {
    const r = await t.json(null, { url: '/api/auth/config' }, 200);
    expect(r.providers).toEqual([
      { id: 'google', displayName: 'Google', startUrl: '/auth/login/google' },
      { id: 'github', displayName: 'GitHub', startUrl: '/auth/login/github' },
      { id: 'microsoft', displayName: 'Microsoft', startUrl: '/auth/login/microsoft' },
    ]);
    expect(r.oidc.enabled).toBe(false);
  });

  it('Google: start → callback signs in and returns to returnTo (a member: no hook)', async () => {
    const { cb, session } = await signIn('google', { claims: { sub: 'g-1', email: 'ann@acme.dev', email_verified: true, name: 'Ann' } });
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toBe('/servers');
    expect(session).toBeTruthy();
    const me = await t.s.app.inject({ url: '/api/me', headers: { cookie: session! } });
    expect(JSON.parse(me.body).user).toMatchObject({ email: 'ann@acme.dev', name: 'Ann' });
    expect(hookCalls).toHaveLength(0);
  });

  it('a callback without the browser-binding cookie is refused', async () => {
    const { cb, session } = await signIn('github', { github: { user: { id: 1 }, emails: [{ email: 'gh@acme.dev', primary: true, verified: true }] } }, '/', { dropCookie: true });
    expect(cb.headers.location).toBe('/auth/login?error=idp_error');
    expect(session).toBeNull();
  });

  it('Microsoft without a verified email: /auth/login?error=email_not_verified', async () => {
    const { cb, session } = await signIn('microsoft', { claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-000000000001', email: 'admin@test.dev' } });
    expect(cb.headers.location).toBe('/auth/login?error=email_not_verified');
    expect(session).toBeNull();
  });

  it('a user with no active membership goes through extensions.auth.onNoMembership', async () => {
    const u = await t.user('nomember@acme.dev', 'viewer');
    await t.s.services.dbs.main.db.updateTable('memberships').set({ status: 'disabled' }).where('user_id', '=', u.id).execute();
    const grant = (n: string): Grant => ({ github: { user: { id: 5000, login: n }, emails: [{ email: 'nomember@acme.dev', primary: true, verified: true }] } });
    const first = await signIn('github', grant('nm'), '/evals');
    expect(first.cb.headers.location).toBe('/signup');
    expect(first.session).toBeTruthy();
    expect(hookCalls.at(-1)).toEqual({ userId: u.id, email: 'nomember@acme.dev', name: 'nm', provider: 'github', returnTo: '/evals' });
    // an unsafe path from the hook is ignored; a failing hook does not fail the sign-in
    hookResult = async () => '//evil.example/x';
    expect((await signIn('github', grant('nm'), '/evals')).cb.headers.location).toBe('/evals');
    hookResult = async () => {
      throw new Error('boom');
    };
    expect((await signIn('github', grant('nm'), '/evals')).cb.headers.location).toBe('/evals');
  });
});

describe('auth.config issueUrl (NEUROUTER_ISSUE_URL)', () => {
  it('exposes a custom URL, and null when off', async () => {
    const custom = await createTestContext({ NEUROUTER_ISSUE_URL: 'https://git.acme.example/ops/neurouter/issues/new?labels=bug' });
    try {
      const r = await custom.json(null, { url: '/api/auth/config' }, 200);
      expect(r.issueUrl).toBe('https://git.acme.example/ops/neurouter/issues/new?labels=bug');
    } finally {
      await custom.close();
    }
    const off = await createTestContext({ NEUROUTER_ISSUE_URL: 'off' });
    try {
      const r = await off.json(null, { url: '/api/auth/config' }, 200);
      expect(r).toHaveProperty('issueUrl', null);
    } finally {
      await off.close();
    }
  }, 60_000);
});

describe('auth.config public name and sign-up link (NEUROUTER_PUBLIC_NAME, NEUROUTER_SIGNUP_URL)', () => {
  it('defaults: the organization name, no sign-up link', async () => {
    const t = await createTestContext({ ORG_NAME: 'Acme' });
    try {
      const r = await t.json(null, { url: '/api/auth/config' }, 200);
      expect(r.orgName).toBe('Acme');
      expect(r).toHaveProperty('signupUrl', null);
    } finally {
      await t.close();
    }
  }, 60_000);

  it('a public name replaces the organization name on signed-out pages; the sign-up link is exposed', async () => {
    const t = await createTestContext({ ORG_NAME: 'Acme', NEUROUTER_PUBLIC_NAME: 'Neurouter', NEUROUTER_SIGNUP_URL: '/signup' });
    try {
      await t.json(t.admin, { method: 'PATCH', url: '/api/settings', payload: { general: { orgName: 'Acme Ops' } } }, 200);
      const r = await t.json(null, { url: '/api/auth/config' }, 200);
      expect(r.orgName).toBe('Neurouter');
      expect(r.signupUrl).toBe('/signup');
      expect(JSON.stringify(r)).not.toContain('Acme');
      // signed in, the console still shows the organization's own name
      const me = await t.json<{ instance: { name: string } }>(t.admin, { url: '/api/me' }, 200);
      expect(me.instance.name).toBe('Acme Ops');
    } finally {
      await t.close();
    }
  }, 60_000);
});
