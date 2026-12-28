import type { FastifyInstance, FastifyRequest } from 'fastify';
import { api, capabilitiesFor, isSafeReturnTo, type Me, type PlanEntitlements } from '@neurouter/shared';
import { AppError } from '../../../kernel/lib/errors.js';
import { issueUrlOf } from '../../../kernel/config/env.js';
import { newId } from '../../../kernel/lib/ids.js';
import { loadConsoleUser, type ConsoleUser } from '../../../kernel/principal.js';
import { clientMeta, requireTenant, requireUser } from '../../auth/guards.js';
import { tenantSummary, tenantsOf } from './members.js';
import { anyProviderKey } from '../../evals/model-keys.js';
import { liveIssue, notEvalOnlyGroup } from '../../traces/origin.js';
import type { ApiContext } from '../context.js';
import { embedderView, policyToolsFor, tenantCodeMode, tenantEntitlements } from '../context.js';
import { route } from '../routes.js';
import type { TenantRef } from '../../../kernel/tenancy/types.js';
import type { LoginFlow, LoginProvider } from '../../auth/login.js';

export const ANONYMOUS_EMAIL = 'anonymous@demo.invalid';

/** Sidebar badge counts of one tenant (spec §4.9 G8). */
async function badges(c: ApiContext, tenantId: string | null) {
  if (!tenantId) return { inboxOpen: 0, evalsRunning: 0 };
  const db = c.dbs.main.db;
  const [n, i, e] = await Promise.all([
    db.selectFrom('need_groups').select((eb) => eb.fn.countAll<number>().as('n')).where('tenant_id', '=', tenantId).where('status', '=', 'open').where(notEvalOnlyGroup(db, tenantId)).executeTakeFirst(),
    db.selectFrom('issues').select((eb) => eb.fn.countAll<number>().as('n')).where('tenant_id', '=', tenantId).where('status', '=', 'open').where(liveIssue(db, tenantId)).executeTakeFirst(),
    db.selectFrom('eval_runs').select((eb) => eb.fn.countAll<number>().as('n')).where('tenant_id', '=', tenantId).where('status', 'in', ['queued', 'running']).executeTakeFirst(),
  ]);
  return { inboxOpen: Number(n?.n ?? 0) + Number(i?.n ?? 0), evalsRunning: Number(e?.n ?? 0) };
}

export async function evalsConfigured(c: ApiContext, t: TenantRef | null): Promise<boolean> {
  if (c.config.env.NEUROUTER_EVAL_LLM || c.config.env.NEUROUTER_EVAL_FAKE_LLM) return true;
  if (!t) return false;
  return anyProviderKey({ env: c.config.env as unknown as Record<string, string | undefined>, settings: c.settings, tenantId: t.id, allowEnvKeys: c.modelKeys.allowEnvKeys(t) });
}

export async function buildMe(c: ApiContext, req: FastifyRequest, user: ConsoleUser, csrfToken: string): Promise<Me> {
  // the session may be brand new (link sign-in, demo visitor): resolve the tenant here when the guard did not
  // (public routes carry the public tenant with no role: resolve the user's membership instead)
  // a stale or foreign `X-Neurouter-Tenant` (another tab, a removed membership) must not lock the console out:
  // `me` falls back to the session's organization, and the SPA then corrects its stored slug
  const sessionTenant = req.webAuth?.session.activeTenantId ?? null;
  const tc = req.tenantCtx?.role
    ? req.tenantCtx
    : ((await c.tenancy.forConsole(req, user.id, sessionTenant)) ?? (await c.tenancy.forConsole({ ...req, headers: {}, query: {} } as FastifyRequest, user.id, sessionTenant)));
  const t = tc?.tenant ?? null;
  const role = tc?.role ?? 'viewer';
  const codeMode = t ? (await tenantCodeMode(c, t.id)) && c.ports.executorStatus().ok : false;
  return {
    user: { id: user.id, email: user.email, name: user.name, role, anonymous: user.anonymous },
    tenant: t && tc?.role ? await tenantSummary(c, t, tc.role) : null,
    tenants: user.anonymous ? (t && tc?.role ? [await tenantSummary(c, t, tc.role)] : []) : await tenantsOf(c, user.id),
    tenancy: { multi: c.tenancy.multi },
    capabilities: tc ? capabilitiesFor(role) : [],
    csrfToken,
    features: {
      codeMode,
      embeddings: c.embedderStatus(),
      evals: await evalsConfigured(c, t),
      oauthBroker: true,
      externalAs: c.config.externalAs !== null,
      events: true,
      configMode: c.config.configMode,
      policies: c.config.env.NEUROUTER_POLICIES === 'on',
      policyTools: await policyToolsFor(c, t),
      adminMcp: { mode: c.adminMcp?.mode ?? 'off', enabled: t && c.adminMcp && c.adminMcp.mode !== 'off' ? (await c.adminMcp.settingsOf(t.id)).enabled : false },
    },
    badges: await badges(c, t?.id ?? null),
    instance: { name: (t ? await c.settings.get('orgName', t.id) : null) ?? c.config.env.ORG_NAME, version: c.version, demoReadOnly: c.config.env.NEUROUTER_DEMO_READ_ONLY },
  };
}

/** The demo's shared anonymous viewer user (§13.1). */
async function anonymousUser(c: ApiContext): Promise<string> {
  const db = c.dbs.main.db;
  const t = await c.tenancy.defaultTenant();
  if (!t) throw AppError.unauthenticated();
  const u = await db.selectFrom('users').select('id').where('tenant_id', '=', t.id).where('email', '=', ANONYMOUS_EMAIL).executeTakeFirst();
  if (u) return u.id;
  const id = newId();
  const now = c.clock.now();
  await db.insertInto('users').values({ id, tenant_id: t.id, email: ANONYMOUS_EMAIL, name: 'Demo visitor', role: 'viewer', role_source: 'local', created_at: now, updated_at: now }).onConflict((oc) => oc.doNothing()).execute();
  const uid = (await db.selectFrom('users').select('id').where('tenant_id', '=', t.id).where('email', '=', ANONYMOUS_EMAIL).executeTakeFirstOrThrow()).id;
  // the demo visitor is a viewer of the demo tenant
  await db.insertInto('memberships').values({ tenant_id: t.id, user_id: uid, role: 'viewer', role_source: 'local', status: 'active', invited_by: null, created_at: now, updated_at: now }).onConflict((oc) => oc.doNothing()).execute();
  return uid;
}

async function startSession(c: ApiContext, req: FastifyRequest, reply: Parameters<Parameters<typeof route>[3]>[1], userId: string, opts: { anonymous?: boolean; idTokenHint?: string | null } = {}) {
  const m = clientMeta(req);
  const sess = await c.sessions.create(userId, { ip: m.ip, userAgent: m.userAgent, ...(opts.idTokenHint ? { idTokenHint: opts.idTokenHint } : {}), ...(opts.anonymous ? { anonymous: true } : {}) });
  c.sessions.setCookie(reply, sess.token, sess.expiresAt);
  return sess;
}

/**
 * The host's `extensions.auth.onNoMembership` for a user with no active membership (a first-time user of a
 * multi-tenant deployment): the path it returns, when safe, replaces returnTo. Never fails the sign-in.
 */
async function noMembershipRedirect(c: ApiContext, req: FastifyRequest, userId: string, provider: LoginProvider, returnTo: string): Promise<string | null> {
  const hook = c.onNoMembership;
  if (!hook) return null;
  // sign-in happens before any tenant is known: does the user belong to any organization?
  // tenant-scope: user-scope
  const member = await c.dbs.main.db.selectFrom('memberships').select('tenant_id').where('user_id', '=', userId).where('status', '=', 'active').executeTakeFirst();
  if (member) return null;
  const u = await c.dbs.main.db.selectFrom('users').select(['email', 'name']).where('id', '=', userId).executeTakeFirst();
  if (!u) return null;
  try {
    const to = await hook({ userId, email: u.email, name: u.name, provider, returnTo }, req);
    return to && isSafeReturnTo(to) ? to : null;
  } catch (err) {
    c.logger.warn({ err }, 'onNoMembership hook failed; continuing the sign-in');
    return null;
  }
}

/** `auth.*` and `me.*` (§14.2). */
export async function authRoutes(app: FastifyInstance, c: ApiContext): Promise<void> {
  route(app, 'auth.config', api.auth.config, async (req) => ({
    oidc: { enabled: c.login.oidcEnabled, displayName: c.config.env.OIDC_DISPLAY_NAME },
    // the OIDC_* button keeps the 0.5.1 route (its registered redirect URI); built-in providers use /auth/login/<id>
    providers: c.login.providers.map((id) =>
      id === 'oidc' ? { id, displayName: c.config.env.OIDC_DISPLAY_NAME, startUrl: api.auth.oidcStart.path } : { id, displayName: c.login.displayName(id), startUrl: `/auth/login/${id}` },
    ),
    localLink: c.config.localLink,
    demoReadOnly: c.config.env.NEUROUTER_DEMO_READ_ONLY,
    // signed-out pages: NEUROUTER_PUBLIC_NAME when set (a multi-tenant deployment must not show an organization's name to everyone)
    orgName: c.config.env.NEUROUTER_PUBLIC_NAME ?? (req.tenantCtx ? await c.settings.get('orgName', req.tenantCtx.tenant.id) : null) ?? c.config.env.ORG_NAME,
    issueUrl: issueUrlOf(c.config.env),
    signupUrl: c.config.env.NEUROUTER_SIGNUP_URL ?? null,
    features: { tenancy: { multi: c.tenancy.multi }, ...(await c.features()) },
  }));

  const loginCookie = c.config.cookieNames.login;
  const cookieOpts = { path: '/', httpOnly: true, secure: c.config.publicUrl.startsWith('https://'), sameSite: 'lax' as const };
  /** Starts a sign-in: the state is bound to this browser by a 10-minute httpOnly cookie. */
  const begin = async (req: FastifyRequest, reply: Parameters<Parameters<typeof route>[3]>[1], returnTo: string | undefined, flow: LoginFlow) => {
    const { url, binding } = await c.login.start(returnTo, { ...flow, binding: req.cookies?.[loginCookie] ?? null });
    reply.setCookie(loginCookie, binding, { ...cookieOpts, maxAge: 600 });
    return reply.redirect(url, 302);
  };
  /** Finishes a sign-in: session, the no-membership hook, then returnTo (or /auth/login?error=). */
  const complete = async (req: FastifyRequest, reply: Parameters<Parameters<typeof route>[3]>[1], flow: LoginFlow) => {
    const url = new URL(req.url, c.config.publicUrl);
    const out = await c.login.finish(url, { ...flow, binding: req.cookies?.[loginCookie] ?? null }, clientMeta(req));
    reply.clearCookie(loginCookie, cookieOpts);
    if (!out.ok) return reply.redirect(`/auth/login?error=${out.error}`, 302);
    await startSession(c, req, reply, out.userId, { idTokenHint: out.idToken });
    await c.settings.set('firstAdminSignedIn', true);
    const next = (await noMembershipRedirect(c, req, out.userId, out.provider, out.returnTo)) ?? out.returnTo;
    return reply.redirect(isSafeReturnTo(next) ? next : '/', 302);
  };

  route(app, 'auth.oidcStart', api.auth.oidcStart, async (req, reply) => {
    if (!c.login.oidcEnabled) throw AppError.notFound('OIDC sign-in');
    return begin(req, reply, req.query.returnTo, { provider: 'oidc', legacy: true });
  });

  route(app, 'auth.oidcCallback', api.auth.oidcCallback, async (req, reply) => complete(req, reply, { provider: 'oidc', legacy: true }));

  route(app, 'auth.providerStart', api.auth.providerStart, async (req, reply) => {
    const p = req.params.provider;
    if (!c.login.enabled(p)) throw AppError.notFound('Sign-in provider');
    return begin(req, reply, req.query.returnTo, { provider: p });
  });

  route(app, 'auth.providerCallback', api.auth.providerCallback, async (req, reply) => {
    const p = req.params.provider;
    if (!c.login.enabled(p)) throw AppError.notFound('Sign-in provider');
    return complete(req, reply, { provider: p });
  });

  route(app, 'auth.link', api.auth.link, async (req, reply) => {
    if (!c.config.localLink) throw AppError.unauthenticated('Local sign-in links are disabled');
    const userId = await c.links.consume(req.body.token);
    if (!userId) {
      c.audit.auth({ tenantId: null, userId: null, action: 'auth.local_link.use', status: 'blocked', reason: 'invalid_or_used' });
      throw AppError.unauthenticated('The sign-in link is invalid, expired or already used');
    }
    const user = await loadConsoleUser(c.dbs.main.db, userId);
    if (!user || user.status !== 'active') throw AppError.unauthenticated('The account is disabled');
    const sess = await startSession(c, req, reply, userId);
    await c.dbs.main.db.updateTable('users').set({ last_login_at: c.clock.now() }).where('id', '=', userId).execute();
    await c.settings.set('firstAdminSignedIn', true);
    c.audit.auth({ tenantId: (await c.tenancy.forConsole(req, userId, null))?.tenant.id ?? null, userId, action: 'auth.local_link.use', ...clientMeta(req) });
    return buildMe(c, req, user, sess.csrfToken);
  });

  route(app, 'auth.logout', api.auth.logout, async (req, reply) => {
    const auth = req.webAuth;
    let endSessionUrl: string | null = null;
    if (auth) {
      await c.sessions.destroy(auth.session.idHash);
      if (c.oidcProvider && auth.session.idTokenHint) endSessionUrl = await c.oidcProvider.endSessionUrl({ idTokenHint: auth.session.idTokenHint, postLogoutRedirectUri: `${c.config.publicUrl}/auth/logged-out` });
      c.audit.auth({ tenantId: req.tenantCtx?.tenant.id ?? null, userId: auth.user.id, action: 'auth.logout' });
    }
    c.sessions.clearCookie(reply);
    return { endSessionUrl };
  });

  route(app, 'me.get', api.me.get, async (req, reply) => {
    if (!req.webAuth) {
      if (!c.config.env.NEUROUTER_DEMO_READ_ONLY) throw AppError.unauthenticated();
      const id = await anonymousUser(c);
      const sess = await startSession(c, req, reply, id, { anonymous: true });
      const user = (await loadConsoleUser(c.dbs.main.db, id, true))!;
      return buildMe(c, req, user, sess.csrfToken);
    }
    return buildMe(c, req, requireUser(req), req.webAuth.session.csrfToken);
  });

  route(app, 'me.badges', api.me.badges, async (req) => badges(c, req.tenantCtx?.tenant.id ?? null));

  // what the policies see for me in this organization (IdP groups and claims after the mapping)
  route(app, 'me.identity', api.me.identity, async (req) => {
    const user = requireUser(req);
    const t = requireTenant(req).tenant;
    const snap = await c.identity.snapshotOf(user.id);
    const mapped = await c.identity.forUser(t.id, user.id);
    return {
      source: snap ? { provider: snap.provider, issuer: snap.issuer, capturedAt: new Date(snap.capturedAt).toISOString() } : null,
      captured: snap?.snapshot.values ?? {},
      unresolved: snap?.snapshot.unresolved ?? [],
      groups: mapped.groups,
      groupsUnknown: mapped.groupsUnknown === true,
      unknownReason: mapped.unknownReason ?? null,
      claims: mapped.claims,
    };
  });

  route(app, 'me.entitlements', api.me.entitlements, async (req) => {
    const t = requireTenant(req).tenant;
    const e = await tenantEntitlements(c, t);
    const limits: PlanEntitlements['limits'] = {};
    for (const [k, v] of Object.entries(e.limits ?? {}) as Array<[keyof PlanEntitlements['limits'], { used: number; limit: number } | undefined]>) {
      // an unlimited plan may report a huge limit: only finite, sane counts reach the console
      if (v && Number.isSafeInteger(v.used) && Number.isSafeInteger(v.limit) && v.used >= 0 && v.limit >= 0 && v.limit < 1_000_000_000) limits[k] = { used: v.used, limit: v.limit };
    }
    const up = e.upgradeUrl;
    return { plan: e.plan ?? null, codeMode: { available: e.codeMode !== false }, limits, upgradeUrl: up && (isSafeReturnTo(up) || /^https?:\/\//i.test(up)) ? up : null };
  });
  void embedderView;
}
