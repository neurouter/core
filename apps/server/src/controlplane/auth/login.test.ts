import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { INSTANCE_SCOPE_ID } from '../../kernel/tenancy/index.js';
import { createTestContext, type TestContext } from '../../test/fakes/app-context.js';
import { createFakeIdp, type FakeIdp, type Grant } from '../../test/fakes/idp.js';
import { LoginService, roleFromClaims, type LoginFlow } from './login.js';
import type { OidcProvider } from './oidc.js';
import { GitHubProvider, GoogleProvider, MicrosoftProvider, type SocialProvider, type SocialProviderId } from './providers.js';

function fakeProvider(claims: Record<string, unknown>): OidcProvider & { lastState: string } {
  const p = {
    issuer: 'https://idp.test',
    lastState: '',
    async authorizationUrl(x: { state: string }) {
      p.lastState = x.state;
      return `https://idp.test/authorize?state=${x.state}`;
    },
    async callback() {
      return { claims, idToken: 'id-token' };
    },
    async endSessionUrl() {
      return null;
    },
  };
  return p;
}

const CB = 'http://console.test/api/auth/oidc/callback';
const cfg = (domains: string[] = []) => ({ redirectUri: CB, publicUrl: 'http://console.test', scopes: 'openid email', groupsClaim: 'groups', adminGroups: ['platform-admins'], defaultRole: 'viewer' as const, allowedEmailDomains: domains });

describe('OIDC login (single provider, 0.5.1 routes)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ BOOTSTRAP_ADMIN_EMAIL: 'boss@acme.dev' });
  }, 60_000);
  afterAll(async () => t?.close());

  const svc = (claims: Record<string, unknown>, domains: string[] = []) => {
    const s = t.s.services;
    const provider = fakeProvider(claims);
    return { provider, login: new LoginService(s.dbs.main.db, s.clock, s.envelope, s.users, s.audit, cfg(domains), provider) };
  };

  it('maps roles from groups; default viewer; bootstrap email is admin', async () => {
    expect(roleFromClaims({ groups: ['platform-admins'] }, { groupsClaim: 'groups', adminGroups: ['platform-admins'], defaultRole: 'viewer' })).toBe('admin');
    for (const [email, groups, role] of [['ann@acme.dev', ['platform-admins'], 'admin'], ['bob@acme.dev', [], 'viewer'], ['boss@acme.dev', [], 'admin']] as const) {
      const { provider, login } = svc({ sub: email, email, email_verified: true, groups });
      const { binding } = await login.start('/servers');
      const out = await login.finish(new URL(`${CB}?code=x&state=${provider.lastState}`), { provider: 'oidc', legacy: true, binding });
      expect(out.ok).toBe(true);
      const u = await t.s.services.users.get((out as { userId: string }).userId);
      expect(u.role).toBe(role);
      if (out.ok) expect(out.returnTo).toBe('/servers');
    }
  });

  it('enforces allowed domains and single-use state', async () => {
    const { provider, login } = svc({ sub: 'x', email: 'eve@evil.dev', email_verified: true }, ['acme.dev']);
    const { binding } = await login.start(undefined);
    const url = new URL(`${CB}?code=x&state=${provider.lastState}`);
    const flow: LoginFlow = { provider: 'oidc', legacy: true, binding };
    expect(await login.finish(url, flow)).toMatchObject({ ok: false, error: 'domain_not_allowed' });
    expect(await login.finish(url, flow)).toMatchObject({ ok: false, reason: 'unknown_state' });
  });

  it('a missing email_verified claim is unverified (OIDC_ASSUME_EMAIL_VERIFIED opts out)', async () => {
    const s = t.s.services;
    const finish = async (claims: Record<string, unknown>, assume = false) => {
      const provider = fakeProvider(claims);
      const login = new LoginService(s.dbs.main.db, s.clock, s.envelope, s.users, s.audit, { ...cfg(), assumeEmailVerified: assume }, provider);
      const { binding } = await login.start('/');
      return login.finish(new URL(`${CB}?code=x&state=${provider.lastState}`), { provider: 'oidc', legacy: true, binding });
    };
    expect(await finish({ sub: 'mv-1', email: 'boss@acme.dev' })).toMatchObject({ ok: false, error: 'email_not_verified', reason: 'email_verified_missing' });
    expect(await finish({ sub: 'mv-2', email: 'boss@acme.dev', email_verified: false })).toMatchObject({ ok: false, error: 'email_not_verified', reason: 'email_not_verified' });
    expect(await finish({ sub: 'mv-3', email: 'boss@acme.dev', email_verified: 'false' })).toMatchObject({ ok: false, error: 'email_not_verified' });
    const ids = await s.dbs.main.db.selectFrom('user_identities').select('subject').where('subject', 'in', ['mv-1', 'mv-2', 'mv-3']).execute();
    expect(ids).toEqual([]);
    expect(await finish({ sub: 'mv-4', email: 'mv4@acme.dev', email_verified: 'true' })).toMatchObject({ ok: true });
    expect(await finish({ sub: 'mv-5', email: 'mv5@acme.dev' }, true)).toMatchObject({ ok: true });
    // the opt-out never overrides an explicit false
    expect(await finish({ sub: 'mv-6', email: 'mv6@acme.dev', email_verified: false }, true)).toMatchObject({ ok: false, error: 'email_not_verified' });
  });

  it('the state is bound to the browser that started the sign-in', async () => {
    const { provider, login } = svc({ sub: 'b', email: 'bob@acme.dev', email_verified: true });
    await login.start('/');
    const url = new URL(`${CB}?code=x&state=${provider.lastState}`);
    expect(await login.finish(url, { provider: 'oidc', legacy: true, binding: LoginService.newBinding() })).toMatchObject({ ok: false, reason: 'browser_mismatch' });
    await login.start('/');
    expect(await login.finish(new URL(`${CB}?code=x&state=${provider.lastState}`), { provider: 'oidc', legacy: true, binding: null })).toMatchObject({ ok: false, reason: 'browser_mismatch' });
  });

  it('keeps one binding per browser across parallel sign-ins (two tabs)', async () => {
    const { provider, login } = svc({ sub: 'c', email: 'cat@acme.dev', email_verified: true });
    const a = await login.start('/a');
    const stateA = provider.lastState;
    const b = await login.start('/b', { provider: 'oidc', legacy: true, binding: a.binding });
    expect(b.binding).toBe(a.binding);
    expect(await login.finish(new URL(`${CB}?code=x&state=${stateA}`), { provider: 'oidc', legacy: true, binding: a.binding })).toMatchObject({ ok: true, returnTo: '/a' });
  });
});

describe('Google, GitHub and Microsoft sign-in (mocked providers)', () => {
  let t: TestContext;
  let idp: FakeIdp;
  beforeAll(async () => {
    t = await createTestContext({ BOOTSTRAP_ADMIN_EMAIL: 'boss@acme.dev' });
    idp = await createFakeIdp();
  }, 60_000);
  afterAll(async () => t?.close());

  const TID = '11111111-2222-3333-4444-555555555555';
  const providers = (): Map<SocialProviderId, SocialProvider> => {
    const o = { clientId: 'cid', clientSecret: 'cs', fetch: idp.fetch };
    return new Map<SocialProviderId, SocialProvider>([
      ['google', new GoogleProvider(o)],
      ['github', new GitHubProvider(o)],
      ['microsoft', new MicrosoftProvider(o)],
    ]);
  };
  const svc = (domains: string[] = [], invited?: (e: string) => Promise<boolean>) => {
    const s = t.s.services;
    return new LoginService(s.dbs.main.db, s.clock, s.envelope, s.users, s.audit, { ...cfg(domains), ...(invited ? { invited } : {}) }, null, providers());
  };

  /** start → provider authorize → callback URL (as the browser would bring it back). */
  async function run(login: LoginService, provider: SocialProviderId, grant: Grant, opts: { returnTo?: string; binding?: string | null; callbackProvider?: SocialProviderId } = {}) {
    const { url, binding } = await login.start(opts.returnTo ?? '/', { provider });
    const authUrl = new URL(url);
    expect(authUrl.searchParams.get('redirect_uri')).toBe(`http://console.test/auth/callback/${provider}`);
    const code = idp.authorize(url, grant);
    const cb = new URL(`http://console.test/auth/callback/${opts.callbackProvider ?? provider}?code=${code}&state=${authUrl.searchParams.get('state')}`);
    const flow: LoginFlow = { provider: opts.callbackProvider ?? provider, binding: opts.binding === undefined ? binding : opts.binding };
    return { out: await login.finish(cb, flow), cb, flow };
  }
  const userByEmail = (email: string) => t.s.services.dbs.main.db.selectFrom('users').selectAll().where('email', '=', email).executeTakeFirst();
  const identities = (userId: string) => t.s.services.dbs.main.db.selectFrom('user_identities').select(['provider', 'subject', 'email', 'email_verified']).where('user_id', '=', userId).orderBy('provider').execute();

  it('lists the enabled providers; the OIDC_* provider is off without OIDC config', () => {
    const login = svc();
    expect(login.providers).toEqual(['google', 'github', 'microsoft']);
    expect(login.oidcEnabled).toBe(false);
    expect(login.enabled('oidc')).toBe(false);
  });

  it('Google: signs in with a verified email, records the identity; the state cannot be reused', async () => {
    const login = svc();
    const { out, cb, flow } = await run(login, 'google', { claims: { sub: 'g-100', email: 'gail@acme.dev', email_verified: true, name: 'Gail' } }, { returnTo: '/servers' });
    expect(out).toMatchObject({ ok: true, returnTo: '/servers', provider: 'google', idToken: null });
    const u = (await userByEmail('gail@acme.dev'))!;
    expect(u).toMatchObject({ name: 'Gail', role: 'viewer' });
    expect(await identities(u.id)).toEqual([{ provider: 'google', subject: 'g-100', email: 'gail@acme.dev', email_verified: 1 }]);
    expect(await login.finish(cb, flow)).toMatchObject({ ok: false, error: 'idp_error', reason: 'unknown_state' });
  });

  it('refuses an unverified Google email and creates no user', async () => {
    const { out } = await run(svc(), 'google', { claims: { sub: 'g-101', email: 'ghost@acme.dev', email_verified: false } });
    expect(out).toMatchObject({ ok: false, error: 'email_not_verified', reason: 'google_email_not_verified' });
    expect(await userByEmail('ghost@acme.dev')).toBeUndefined();
  });

  it('GitHub: primary verified email; an unverified primary is refused', async () => {
    const ok = await run(svc(), 'github', { github: { user: { id: 777, login: 'hub' }, emails: [{ email: 'hub@acme.dev', primary: true, verified: true }] } });
    expect(ok.out).toMatchObject({ ok: true, provider: 'github' });
    const u = (await userByEmail('hub@acme.dev'))!;
    expect(u.name).toBe('hub');
    expect(await identities(u.id)).toEqual([{ provider: 'github', subject: '777', email: 'hub@acme.dev', email_verified: 1 }]);
    const bad = await run(svc(), 'github', { github: { user: { id: 778, login: 'x' }, emails: [{ email: 'x@acme.dev', primary: true, verified: false }] } });
    expect(bad.out).toMatchObject({ ok: false, error: 'email_not_verified', reason: 'github_primary_email_not_verified' });
  });

  it('Microsoft: an unverified email never links to an existing user (nOAuth), even the bootstrap owner', async () => {
    const boss = await t.s.services.users.ensureBootstrapAdmin();
    const before = await identities(boss.id);
    const { out } = await run(svc(), 'microsoft', { claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-00000000000b', email: 'boss@acme.dev', name: 'Not the boss' } });
    expect(out).toMatchObject({ ok: false, error: 'email_not_verified', reason: 'microsoft_email_not_verified' });
    expect(await identities(boss.id)).toEqual(before);
    expect((await userByEmail('boss@acme.dev'))!.name).not.toBe('Not the boss');
    const sneaky = await run(svc(), 'microsoft', { claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-00000000000c', email: 'boss@acme.dev', xms_edov: false, preferred_username: 'boss@acme.dev' } });
    expect(sneaky.out).toMatchObject({ ok: false, error: 'email_not_verified' });
  });

  it('Microsoft: a domain-verified email (xms_edov) links by email to the existing user', async () => {
    const google = await run(svc(), 'google', { claims: { sub: 'g-200', email: 'mo@acme.dev', email_verified: true } });
    expect(google.out.ok).toBe(true);
    const { out } = await run(svc(), 'microsoft', { claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-000000000001', email: 'mo@acme.dev', xms_edov: true } });
    expect(out).toMatchObject({ ok: true, provider: 'microsoft' });
    expect(out.ok && out.userId).toBe(google.out.ok && google.out.userId);
    const u = (await userByEmail('mo@acme.dev'))!;
    expect((await identities(u.id)).map((i) => [i.provider, i.subject])).toEqual([
      ['google', 'g-200'],
      ['microsoft', `${TID}:aaaaaaaa-0000-0000-0000-000000000001`],
    ]);
  });

  it('a returning identity maps to the same user even when the provider email changed', async () => {
    const first = await run(svc(), 'github', { github: { user: { id: 9001, login: 'mover' }, emails: [{ email: 'mover@acme.dev', primary: true, verified: true }] } });
    const second = await run(svc(), 'github', { github: { user: { id: 9001, login: 'mover' }, emails: [{ email: 'mover@new.example', primary: true, verified: true }] } });
    expect(first.out.ok && second.out.ok).toBe(true);
    expect(second.out.ok && second.out.userId).toBe(first.out.ok && first.out.userId);
    expect(await userByEmail('mover@new.example')).toBeUndefined();
  });

  it('OIDC_ALLOWED_EMAIL_DOMAINS applies to every provider (an invited email may still sign in)', async () => {
    const login = svc(['acme.dev'], async (e) => e === 'guest@partner.example');
    expect((await run(login, 'google', { claims: { sub: 'g-300', email: 'out@other.example', email_verified: true } })).out).toMatchObject({ ok: false, error: 'domain_not_allowed' });
    expect((await run(login, 'github', { github: { user: { id: 300 }, emails: [{ email: 'out@other.example', primary: true, verified: true }] } })).out).toMatchObject({ ok: false, error: 'domain_not_allowed' });
    expect((await run(login, 'microsoft', { claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-000000000300', email: 'out@other.example', xms_edov: true } })).out).toMatchObject({ ok: false, error: 'domain_not_allowed' });
    expect((await run(login, 'google', { claims: { sub: 'g-301', email: 'guest@partner.example', email_verified: true } })).out).toMatchObject({ ok: true });
  });

  it('rejects a state from another provider, another browser, or a Microsoft issuer mismatch', async () => {
    const other = await run(svc(), 'google', { claims: { sub: 'g-400', email: 'x@acme.dev', email_verified: true } }, { callbackProvider: 'github' });
    expect(other.out).toMatchObject({ ok: false, reason: 'provider_mismatch' });
    const browser = await run(svc(), 'google', { claims: { sub: 'g-401', email: 'y@acme.dev', email_verified: true } }, { binding: LoginService.newBinding() });
    expect(browser.out).toMatchObject({ ok: false, reason: 'browser_mismatch' });
    const iss = await run(svc(), 'microsoft', { claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-000000000401', email: 'z@acme.dev', xms_edov: true, iss: 'https://login.microsoftonline.com/99999999-8888-7777-6666-555555555555/v2.0' } });
    expect(iss.out).toMatchObject({ ok: false, error: 'idp_error' });
    expect(!iss.out.ok && iss.out.reason).toMatch(/issuer does not match its tenant/);
    expect(await userByEmail('z@acme.dev')).toBeUndefined();
  });

  it('auth.login is audited under the organization the user lands in, or none (never the deprecated home column)', async () => {
    const audit = async (userId: string) => {
      await t.s.services.auditStore.flush();
      return t.s.services.dbs.audit.db.selectFrom('audit_log').select(['tenant_id', 'status']).where('action', '=', 'auth.login').where('user_id', '=', userId).orderBy('seq', 'desc').executeTakeFirstOrThrow();
    };
    const member = await run(svc(), 'google', { claims: { sub: 'g-aud-1', email: 'aud1@acme.dev', email_verified: true } });
    expect(member.out.ok).toBe(true);
    const m = await t.s.services.dbs.main.db.selectFrom('memberships').select('tenant_id').where('user_id', '=', member.out.ok ? member.out.userId : '').executeTakeFirstOrThrow();
    expect(await audit(member.out.ok ? member.out.userId : '')).toEqual({ tenant_id: m.tenant_id, status: 'ok' });
    // no active membership: the row carries no organization (the instance scope, not the default organization)
    await t.s.services.dbs.main.db.updateTable('memberships').set({ status: 'disabled' }).where('user_id', '=', member.out.ok ? member.out.userId : '').execute();
    const again = await run(svc(), 'google', { claims: { sub: 'g-aud-1', email: 'aud1@acme.dev', email_verified: true } });
    expect(again.out.ok).toBe(true);
    expect(await audit(again.out.ok ? again.out.userId : '')).toEqual({ tenant_id: INSTANCE_SCOPE_ID, status: 'ok' });
    expect(INSTANCE_SCOPE_ID).not.toBe(DEFAULT_TENANT_ID);
  });

  it('an expired state is refused', async () => {
    const login = svc();
    const { url, binding } = await login.start('/', { provider: 'google' });
    const state = new URL(url).searchParams.get('state')!;
    await t.s.services.dbs.main.db.updateTable('oidc_login_states').set({ expires_at: 0 }).execute();
    expect(await login.finish(new URL(`http://console.test/auth/callback/google?code=c&state=${state}`), { provider: 'google', binding })).toMatchObject({ ok: false, reason: 'state_expired' });
  });

  it('the bootstrap email signing in with a verified Google identity becomes the owner', async () => {
    const { out } = await run(svc(), 'google', { claims: { sub: 'g-boss', email: 'boss@acme.dev', email_verified: true } });
    expect(out.ok).toBe(true);
    const m = await t.s.services.dbs.main.db.selectFrom('memberships').select('role').where('user_id', '=', out.ok ? out.userId : '').executeTakeFirst();
    expect(m?.role).toBe('owner');
  });
});
