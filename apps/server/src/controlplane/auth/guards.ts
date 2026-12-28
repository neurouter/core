import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { DEMO_ANONYMOUS_ALLOW, hasCapability, type Capability, type EndpointKey } from '@neurouter/shared';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { MainDB } from '../../kernel/db/schema.js';
import { timingSafeEqualStr } from '../../kernel/lib/crypto.js';
import { AppError } from '../../kernel/lib/errors.js';
import { loadConsoleUser, type ConsoleUser } from '../../kernel/principal.js';
import type { SessionService, WebSession } from './sessions.js';
import type { TenantContext, TenantResolver } from '../../kernel/tenancy/types.js';
import { hasPath, hiddenPaths, internalAllowed, mentions, SESSION_SYSTEM_WRITE_KEYS, systemRefs, toolMayReach, type AdminGuardDeps } from '../admin-mcp/guard.js';
import { ADMIN_CALL_HEADER, INTERNAL_HEADER } from '../../kernel/admin-mcp/upstream.js';

export interface WebAuth {
  user: ConsoleUser;
  session: WebSession;
}

declare module 'fastify' {
  interface FastifyRequest {
    webAuth: WebAuth | null;
    /** The request's tenant (multi-tenancy spec §3.3): from the signed-in user's membership, or the public tenant on `public` routes. */
    tenantCtx: TenantContext | null;
  }
  interface FastifyContextConfig {
    /** Registry key of the route (`servers.get`), set by `route()`. */
    key?: string;
    /** False on tenant-free endpoints (`EndpointDef.tenant`); every other signed-in endpoint needs the request's tenant. */
    tenant?: boolean;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const DEMO_ALLOW = new Set<string>(DEMO_ANONYMOUS_ALLOW);
/**
 * Requests that change nothing live, so they are not audited: overlay checks and previews (searchPreview's temporary
 * build is internal and swept) and draft saves (the draft keeps `updated_by`; publishing it is audited as
 * `overlay.publish`). The overlay editor sends them as the user types, and auditing each one buried the real changes.
 */
const NOT_AUDITED = new Set<string>(['overlays.validate', 'overlays.preview', 'overlays.impact', 'overlays.searchPreview', 'overlays.updateDraft'] satisfies EndpointKey[]);

/**
 * `/api/*` session + CSRF + access gate (ADAPT Hub auth/web/guards.ts): loads the session user
 * (active only), requires `X-CSRF-Token` on non-GET requests that carry a session, checks the
 * contract's access list (capabilities; admin all, viewer `:read`), and in demo mode answers 403
 * `demo_read_only` for anonymous mutations outside DEMO_ANONYMOUS_ALLOW. Mutations by signed-in
 * users are audited as `admin_action` (after = redacted request body).
 */
export function installWebAuth(app: FastifyInstance, deps: { db: Kysely<MainDB>; sessions: SessionService; audit: AuditRecorder; demoReadOnly: boolean; tenancy: TenantResolver; maintenance?: boolean; admin?: AdminGuardDeps }): void {
  app.decorateRequest('webAuth', null);
  app.decorateRequest('tenantCtx', null);
  app.decorateRequest('adminCall', null);
  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/') && !req.url.startsWith('/oauth/')) return;
    // an in-process Admin MCP call (docs/admin-mcp.md): both headers must match this process's call registry; a
    // request from the network carrying either header is refused. The user and the membership of the call's tenant
    // only are loaded (tenant headers and ?org= are ignored); no CSRF: a bearer token is not an ambient credential
    const ih = req.headers[INTERNAL_HEADER];
    const ic = req.headers[ADMIN_CALL_HEADER];
    if (ih !== undefined || ic !== undefined) {
      const call = deps.admin?.calls.resolve(ih, ic) ?? null;
      if (!call || !req.url.startsWith('/api/')) throw new AppError('bad_request', 'Internal headers are not accepted', { extensions: { reason: 'internal_header' } });
      const user = await loadConsoleUser(deps.db, call.userId, false);
      if (!user || user.status !== 'active') throw AppError.unauthenticated('The user this agent acts for is disabled');
      const role = await deps.tenancy.roleOf(call.tenantId, call.userId);
      const tenant = role ? await deps.tenancy.byId(call.tenantId) : null;
      if (!role || !tenant || tenant.status === 'deleted' || tenant.status === 'pending_deletion') throw new AppError('forbidden', 'The user this agent acts for is no longer a member of the organization', { extensions: { reason: 'no_tenant' } });
      req.webAuth = { user, session: { userId: user.id, csrfToken: '', expiresAt: 0, idTokenHint: null, idHash: Buffer.alloc(0), anonymous: false, activeTenantId: tenant.id } };
      req.tenantCtx = { tenant, role };
      req.adminCall = call;
      return;
    }
    const token = deps.sessions.readCookie(req);
    if (!token) return;
    const session = await deps.sessions.validate(token);
    if (!session) return;
    const user = await loadConsoleUser(deps.db, session.userId, session.anonymous);
    if (!user || user.status !== 'active') return;
    if (!SAFE_METHODS.has(req.method) && req.url.startsWith('/api/')) {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || !timingSafeEqualStr(header, session.csrfToken)) throw new AppError('forbidden', 'Missing or invalid CSRF token', { extensions: { reason: 'csrf' } });
    }
    req.webAuth = { user, session };
    const t = await deps.tenancy.forConsole(req, user.id, session.activeTenantId);
    if (t) req.tenantCtx = { tenant: t.tenant, role: t.role };
  });
  app.addHook('preValidation', async (req) => {
    const cfg = req.routeOptions.config as { access?: readonly string[]; key?: string; tenant?: boolean } | undefined;
    const access = cfg?.access;
    if (!access) return;
    if (access.includes('public')) {
      // public pages (reports, badges, auth config) resolve their own tenant (legacy paths: the default tenant)
      if (!req.tenantCtx) {
        const slug = (req.params as Record<string, string> | undefined)?.tenant ?? null;
        const t = await deps.tenancy.forPublic({ tenantSlug: slug });
        if (t) req.tenantCtx = { tenant: t, role: null };
      }
      return;
    }
    if (deps.maintenance && !SAFE_METHODS.has(req.method) && !(cfg?.key ?? '').startsWith('auth.')) throw new AppError('service_unavailable', 'Neurouter is in maintenance; changes are paused', { headers: { 'retry-after': '120' }, extensions: { reason: 'maintenance' } });
    // demo mode: unauthenticated GET /api/me creates the anonymous session in the handler
    if (cfg?.key === 'me.get' && !req.webAuth && deps.demoReadOnly) return;
    const user = requireUser(req);
    if (user.anonymous && !SAFE_METHODS.has(req.method) && !DEMO_ALLOW.has(cfg?.key ?? '')) {
      throw new AppError('forbidden', 'The public demo is read-only', { extensions: { reason: 'demo_read_only' } });
    }
    if (cfg?.tenant === false) return;
    // every tenant-scoped endpoint needs the request's tenant (403 `no_tenant` without a membership, spec §3.3)
    const ctx = requireTenant(req);
    if (ctx.tenant.status === 'suspended' && !SAFE_METHODS.has(req.method)) throw new AppError('forbidden', 'This organization is suspended', { extensions: { reason: 'tenant_suspended' } });
    if (access.includes('user')) return;
    if (!access.some((a) => hasCapability(roleOf(ctx), a as Capability))) throw new AppError('forbidden', 'You do not have permission to perform this action', { extensions: { reason: 'capability' } });
  });
  // Admin MCP limits (docs/admin-mcp.md), after validation: what an admin call may reach, and the system server's own
  // configuration, which no agent and no generic console endpoint changes
  if (deps.admin) {
    const admin = deps.admin;
    app.addHook('preHandler', async (req) => {
      const key = (req.routeOptions.config as { key?: string } | undefined)?.key;
      const call = req.adminCall;
      // an admin call reaches registry endpoints only (fail closed for any route without a key)
      if (!key) {
        if (call) throw new AppError('forbidden', 'This endpoint is not available to agents', { extensions: { reason: 'admin_mcp_forbidden' } });
        return;
      }
      if (call) {
        if (!internalAllowed(key, admin.host) || !toolMayReach(call.toolName, key, admin.host)) throw new AppError('forbidden', 'This endpoint is not available to agents', { extensions: { reason: 'admin_mcp_forbidden' } });
        for (const p of hiddenPaths(key, admin.host)) if (hasPath(req.body, p)) throw AppError.validation(`${p} takes a secret value, which agents never send; use request_secret and the console page`, [{ path: p.split('.'), message: 'Not accepted from agents', code: 'secret_not_accepted' }]);
      }
      const tenantId = req.tenantCtx?.tenant.id;
      if (!tenantId) return;
      const sys = await admin.systemOf(tenantId);
      if (!sys || !mentions(systemRefs(sys), req.params, req.query, req.body)) return;
      if (call) throw new AppError('forbidden', 'The Admin MCP cannot change or read its own configuration', { extensions: { reason: 'admin_mcp_self' } });
      if (!SAFE_METHODS.has(req.method) && !SESSION_SYSTEM_WRITE_KEYS.has(key)) throw new AppError('forbidden', 'The Admin MCP is configured on Settings → Agents', { extensions: { reason: 'admin_mcp_self' } });
    });
  }
  app.addHook('onResponse', async (req, reply) => {
    const cfg = req.routeOptions.config as { key?: string } | undefined;
    if (SAFE_METHODS.has(req.method) || !cfg?.key || !req.webAuth || req.webAuth.user.anonymous) return;
    if (reply.statusCode >= 300 || cfg.key.startsWith('auth.') || NOT_AUDITED.has(cfg.key)) return;
    const params = (req.params ?? {}) as Record<string, string>;
    const targetId = params.id ?? params.groupId ?? params.reportId ?? params.auditId ?? null;
    const call = req.adminCall;
    // an Admin MCP call: the agent's identity on the row, linked to its tool_call row by request id
    const via = call ? { via: 'admin_mcp', apiKeyId: call.apiKeyId, oauthClientId: call.oauthClientId, clientName: call.clientName, clientVersion: call.clientVersion, requestId: call.requestId, credentialKey: call.credentialKey, principalType: call.principalType, taskId: call.taskId } : {};
    deps.audit.admin({ tenantId: req.tenantCtx?.tenant.id ?? null, actorUserId: req.webAuth.user.id, action: cfg.key, targetType: cfg.key.split('.')[0]!, targetId, after: sanitizeBody(req.body), ip: call ? call.ip : req.ip, userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 512) : null, ...via });
  });
}

/** Secret values never reach the audit log, not even redacted. */
function sanitizeBody(body: unknown): unknown {
  if (!body || typeof body !== 'object') return body ?? null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) out[k] = /^(value|apiKey|token|content|password|secret|webhookSecret|headers)$/i.test(k) ? '[omitted]' : v && typeof v === 'object' && !Array.isArray(v) ? sanitizeBody(v) : v;
  return out;
}

export function requireUser(req: FastifyRequest): ConsoleUser {
  if (!req.webAuth) throw AppError.unauthenticated();
  return req.webAuth.user;
}

export function requireCap(req: FastifyRequest, cap: Capability): ConsoleUser {
  const user = requireUser(req);
  if (!hasCapability(roleOf(requireTenant(req)), cap)) throw AppError.forbidden();
  return user;
}

/** The membership role that drives capability checks; a context without a role (data plane, public pages) gets the viewer set. */
function roleOf(ctx: TenantContext) {
  return ctx.role ?? 'viewer';
}

/** Whether the request's member role has a capability (for detail inside a response, beyond the endpoint's access). */
export function canDo(req: FastifyRequest, cap: Capability): boolean {
  return hasCapability(roleOf(requireTenant(req)), cap);
}

/** The request's tenant context; 403 `no_tenant` when the user has no membership (spec §3.3). */
export function requireTenant(req: FastifyRequest): TenantContext {
  if (!req.tenantCtx) {
    if (!req.webAuth) throw AppError.unauthenticated();
    throw new AppError('forbidden', 'You are not a member of any organization on this server', { extensions: { reason: 'no_tenant' } });
  }
  return req.tenantCtx;
}

/** The id of the request's tenant (every tenant-scoped `/api` handler reads it from here). */
export function tenantOf(req: FastifyRequest): string {
  return requireTenant(req).tenant.id;
}

export function clientMeta(req: FastifyRequest): { ip: string; userAgent: string | null } {
  const ua = req.headers['user-agent'];
  return { ip: req.ip, userAgent: typeof ua === 'string' ? ua.slice(0, 512) : null };
}
