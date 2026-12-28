import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ALL_ENDPOINTS, api, buildOpenApi, type AdminKeyRow, type AdminMcpView, type AdminOAuthScope } from '@neurouter/shared';
import { toIso, toIsoOrNull } from '../../../kernel/lib/clock.js';
import { AppError } from '../../../kernel/lib/errors.js';
import { parseJsonColumn } from '../../../kernel/lib/json.js';
import { requireTenant, requireUser, tenantOf } from '../../auth/guards.js';
import { AUTH_REVOKED_CHANNEL, type ApiKeyRowDb } from '../../keys/api-keys.service.js';
import type { AdminMcpService } from '../../admin-mcp/service.js';
import type { AgentHandoffs } from '../../admin-mcp/handoff.js';
import type { ApiContext } from '../context.js';
import { route } from '../routes.js';
import { DELETED } from '../views.js';

/**
 * `adminMcp.*` (Settings → Agents), `secretRequests.*` and `keyReveals.*` (the pages an agent hands its user to), and
 * `/api/openapi.json` (docs/admin-mcp.md).
 */
export async function adminMcpRoutes(app: FastifyInstance, c: ApiContext): Promise<void> {
  const db = c.dbs.main.db;
  const unavailable = () => new AppError('not_found', 'The Admin MCP is off on this deployment', { extensions: { reason: 'feature_unavailable' } });
  const admin = (): AdminMcpService => {
    if (!c.adminMcp || c.adminMcp.mode === 'off') throw unavailable();
    return c.adminMcp;
  };
  const handoffs = (): AgentHandoffs => {
    if (!c.handoffs || !c.adminMcp || c.adminMcp.mode === 'off') throw unavailable();
    return c.handoffs;
  };

  const keyRow = async (k: ApiKeyRowDb): Promise<AdminKeyRow> => {
    const o = await db.selectFrom('users').select(['id', 'name', 'email']).where('id', '=', k.owner_user_id).executeTakeFirst();
    return {
      id: k.id,
      name: k.name,
      displayPrefix: k.display_prefix,
      scopes: (parseJsonColumn<string[]>(k.scopes) ?? []).filter((s): s is AdminOAuthScope => s.startsWith('admin:')),
      profile: k.profile,
      owner: o ? { id: o.id, name: o.name || o.email } : { id: k.owner_user_id, name: DELETED },
      expiresAt: toIsoOrNull(k.expires_at),
      revokedAt: toIsoOrNull(k.revoked_at),
      lastUsedAt: toIsoOrNull(k.last_used_at),
      createdAt: toIso(k.created_at),
    };
  };

  const view = async (req: FastifyRequest): Promise<AdminMcpView> => {
    const a = admin();
    const t = requireTenant(req).tenant;
    const settings = await a.settingsOf(t.id);
    const sys = await a.systemOf(t.id);
    let build: AdminMcpView['build'] = null;
    let keys: AdminKeyRow[] = [];
    const grants: AdminMcpView['grants'] = [];
    if (sys) {
      const s = await db.selectFrom('servers').select('latest_build_id').where('tenant_id', '=', t.id).where('id', '=', sys.serverId).executeTakeFirst();
      const b = s?.latest_build_id ? await db.selectFrom('builds').select(['id', 'tool_count', 'lint_score', 'created_at']).where('tenant_id', '=', t.id).where('id', '=', s.latest_build_id).executeTakeFirst() : undefined;
      if (b) build = { id: b.id, toolCount: b.tool_count, lintScore: b.lint_score ?? 0, createdAt: toIso(b.created_at) };
      const rows = await db.selectFrom('api_keys').selectAll().where('tenant_id', '=', t.id).where('environment_id', '=', sys.environmentId).orderBy('created_at', 'desc').limit(200).execute();
      keys = await Promise.all(rows.map(keyRow));
      const g = await db
        .selectFrom('oauth_consents as g')
        .innerJoin('users as u', 'u.id', 'g.user_id')
        .innerJoin('oauth_clients as cl', 'cl.id', 'g.client_id')
        .select(['g.id', 'g.scopes', 'g.created_at', 'g.user_id', 'g.client_id', 'u.name as uname', 'u.email', 'cl.client_name'])
        .where('g.tenant_id', '=', t.id)
        .where('g.environment_id', '=', sys.environmentId)
        .where('g.resource_kind', '=', 'admin')
        .where('g.revoked_at', 'is', null)
        .orderBy('g.created_at', 'desc')
        .limit(200)
        .execute();
      for (const r of g) {
        const last = await db.selectFrom('oauth_tokens').select((eb) => eb.fn.max('last_used_at').as('m')).where('tenant_id', '=', t.id).where('user_id', '=', r.user_id).where('client_id', '=', r.client_id).where('environment_id', '=', sys.environmentId).executeTakeFirst();
        grants.push({ id: r.id, user: { id: r.user_id, name: r.uname || r.email, email: r.email }, client: { id: r.client_id, name: r.client_name }, scopes: r.scopes.split(/\s+/).filter(Boolean), lastUsedAt: toIsoOrNull(last?.m == null ? null : Number(last.m)), createdAt: toIso(r.created_at) });
      }
    }
    return {
      mode: a.mode,
      enabled: settings.enabled,
      maxScopes: settings.maxScopes,
      configManaged: false,
      url: settings.enabled ? a.url(t) : null,
      build,
      emergencyStop: await a.emergencyStopped(t.id),
      builtinPolicies: a.builtinPolicies(),
      keys,
      grants,
    };
  };

  route(app, 'adminMcp.get', api.adminMcp.get, async (req) => view(req));
  route(app, 'adminMcp.update', api.adminMcp.update, async (req) => {
    const u = requireUser(req);
    await admin().update(tenantOf(req), req.body, u.id);
    return view(req);
  });
  route(app, 'adminMcp.createKey', api.adminMcp.createKey, async (req) => {
    const u = requireUser(req);
    const role = requireTenant(req).role ?? 'viewer';
    const out = await admin().createKey(tenantOf(req), role, u.id, req.body);
    return { key: await keyRow(out.key), token: out.token };
  });
  route(app, 'adminMcp.revokeKey', api.adminMcp.revokeKey, async (req) => {
    const u = requireUser(req);
    const sys = await admin().systemOf(tenantOf(req));
    const k = await c.apiKeys.get(tenantOf(req), req.params.id);
    if (!sys || k.environment_id !== sys.environmentId) throw AppError.notFound('Admin key');
    return keyRow(await c.apiKeys.revoke(tenantOf(req), k.id, u.id, { audited: true }));
  });
  route(app, 'adminMcp.revokeGrant', api.adminMcp.revokeGrant, async (req) => {
    const g = await db.selectFrom('oauth_consents').selectAll().where('id', '=', req.params.id).where('tenant_id', '=', tenantOf(req)).executeTakeFirst();
    if (!g || g.resource_kind !== 'admin') throw AppError.notFound('Grant');
    const now = c.clock.now();
    await db.updateTable('oauth_consents').set({ revoked_at: now }).where('id', '=', g.id).where('tenant_id', '=', g.tenant_id).execute();
    await db.updateTable('oauth_tokens').set({ revoked_at: now }).where('tenant_id', '=', g.tenant_id).where('user_id', '=', g.user_id).where('client_id', '=', g.client_id).where('environment_id', '=', g.environment_id).where('revoked_at', 'is', null).execute();
    await c.coord.publish(AUTH_REVOKED_CHANNEL, { grantId: g.id, tenantId: g.tenant_id });
  });
  route(app, 'adminMcp.emergencyStop', api.adminMcp.emergencyStop, async (req) => {
    const u = requireUser(req);
    await admin().setEmergencyStop(tenantOf(req), req.body.enabled, u.id, req.body.reason);
    return view(req);
  });

  // the whole console API as OpenAPI 3.1 (signed-in users only: it describes the console, not one organization)
  let openapi: Record<string, unknown> | null = null;
  route(app, 'adminMcp.openapi', api.adminMcp.openapi, async (req) => {
    requireUser(req);
    openapi ??= buildOpenApi({ title: 'Neurouter console API', version: c.version, endpoints: ALL_ENDPOINTS.map(({ key, def }) => ({ key, def })) }) as Record<string, unknown>;
    return openapi;
  });

  /* ------------------------------------------------------------------ secret requests */

  route(app, 'secretRequests.create', api.secretRequests.create, async (req) => {
    const u = requireUser(req);
    const tenantId = tenantOf(req);
    const env = await db.selectFrom('environments').select(['id', 'server_id']).where('tenant_id', '=', tenantId).where('id', '=', req.body.environmentId).executeTakeFirst();
    if (!env) throw AppError.notFound('Environment');
    const call = req.adminCall;
    const r = await handoffs().requestSecret({ tenantId, userId: u.id, environmentId: env.id, serverId: env.server_id, name: req.body.name, credentialKey: call?.credentialKey ?? null, clientName: call?.clientName ?? null });
    return { id: r.id, status: r.status, ref: r.ref, url: r.url, expiresAt: toIso(r.expiresAt), updatedAt: toIsoOrNull(r.updatedAt) };
  });
  route(app, 'secretRequests.get', api.secretRequests.get, async (req) => {
    const u = requireUser(req);
    const t = requireTenant(req).tenant;
    const { row, status } = await handoffs().secretRequest(t.id, req.params.id, u.id);
    const [s, e] = await Promise.all([
      db.selectFrom('servers').select(['id', 'slug', 'name']).where('tenant_id', '=', t.id).where('id', '=', row.server_id).executeTakeFirst(),
      db.selectFrom('environments').select(['id', 'slug', 'name', 'kind', 'base_url']).where('tenant_id', '=', t.id).where('id', '=', row.environment_id).executeTakeFirst(),
    ]);
    if (!s || !e) throw AppError.notFound('Secret request');
    return { id: row.id, status, name: row.name, ref: `secret:${row.name}`, organization: { id: t.id, name: t.name }, server: s, environment: { id: e.id, slug: e.slug, name: e.name, kind: e.kind, baseUrl: e.base_url }, client: row.client_name, expiresAt: toIso(row.expires_at), createdAt: toIso(row.created_at) };
  });

  /* ------------------------------------------------------------------ key reveals */

  const revealKey = async (tenantId: string, apiKeyId: string) => {
    const k = await db
      .selectFrom('api_keys as k')
      .leftJoin('servers as s', 's.id', 'k.server_id')
      .leftJoin('environments as e', 'e.id', 'k.environment_id')
      .select(['k.id', 'k.name', 'k.display_prefix', 'k.scopes', 's.slug as sslug', 'e.slug as eslug'])
      .where('k.tenant_id', '=', tenantId)
      .where('k.id', '=', apiKeyId)
      .executeTakeFirst();
    if (!k) throw AppError.notFound('API key');
    return { id: k.id, name: k.name, displayPrefix: k.display_prefix, server: k.sslug ?? DELETED, environment: k.eslug ?? DELETED, scopes: parseJsonColumn<string[]>(k.scopes) ?? [] };
  };
  route(app, 'keyReveals.get', api.keyReveals.get, async (req) => {
    const u = requireUser(req);
    const tenantId = tenantOf(req);
    const { row, status } = await handoffs().reveal(tenantId, req.params.id, u.id, false);
    return { id: row.id, status, key: await revealKey(tenantId, row.api_key_id), client: row.client_name, expiresAt: toIso(row.expires_at) };
  });
  route(app, 'keyReveals.reveal', api.keyReveals.reveal, async (req) => {
    const u = requireUser(req);
    // a person in a browser session: never an agent's call
    if (req.adminCall) throw new AppError('forbidden', 'Only the user can open this page', { extensions: { reason: 'admin_mcp_forbidden' } });
    const tenantId = tenantOf(req);
    const out = await handoffs().reveal(tenantId, req.params.id, u.id, true);
    return { token: out.token!, key: await revealKey(tenantId, out.row.api_key_id) };
  });
}
