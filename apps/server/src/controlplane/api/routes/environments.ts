import type { FastifyInstance, FastifyRequest } from 'fastify';
import { api, detectLoginExchange, LoginExchangeConfig, type ToolDef } from '@neurouter/shared';
import { toIso } from '../../../kernel/lib/clock.js';
import { parseJsonColumn } from '../../../kernel/lib/json.js';
import { AppError } from '../../../kernel/lib/errors.js';
import { environmentRuntime } from '../../../kernel/runtime-config.js';
import { requireUser, tenantOf } from '../../auth/guards.js';
import { assertConsoleManaged, assertWithinCodeCap, EnvironmentsService, type EnvRow } from '../../environments/environments.service.js';
import type { ApiContext } from '../context.js';
import { route } from '../routes.js';
import { serverOr404 } from './servers.js';
import { assertEnvRefsAllowed } from '../env-refs.js';
import { assertCreateQuota } from '../quotas.js';

/** `environments.*`, `writeSwitches.get` (§14.7, §14.15). */
export async function environmentRoutes(app: FastifyInstance, c: ApiContext): Promise<void> {
  const db = c.dbs.main.db;
  const envsFor = (req: FastifyRequest) => new EnvironmentsService(db, c.clock, c.coord, c.config, tenantOf(req));
  const detail = async (req: FastifyRequest, e: EnvRow) => {
    const u = req.webAuth?.user;
    const connected = u && c.ports.upstreamConnected ? await c.ports.upstreamConnected(e.tenant_id, e.id, u.id).catch(() => false) : false;
    return c.views.envDetail(e, { anonymous: Boolean(u?.anonymous), ...(u ? { userId: u.id } : {}), connected });
  };
  const writeToolsOf = async (e: EnvRow): Promise<string[]> => {
    if (!e.build_id) return [];
    return (await db.selectFrom('tools').where('tenant_id', '=', e.tenant_id).select('name').where('build_id', '=', e.build_id).where('write', '=', 1).where('hidden', '=', 0).execute()).map((t) => t.name);
  };

  route(app, 'environments.list', api.environments.list, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const list = await c.servers.environments(s.id);
    return { items: await Promise.all(list.map((e) => detail(req, e))) };
  });
  route(app, 'environments.create', api.environments.create, async (req, reply) => {
    const s = await serverOr404(c, req, req.params.id);
    assertWithinCodeCap(req.body.limits, await c.settings.get('codeLimitsCap'));
    await assertEnvRefsAllowed(c.envRefs, req, req.body.auth, ['auth']);
    await assertCreateQuota(c, req, 'environment');
    const e = await envsFor(req).create(s.id, req.body);
    reply.status(201);
    return detail(req, e);
  });
  route(app, 'environments.detectLogin', api.environments.detectLogin, async (req) => {
    const e = await envsFor(req).get(req.params.id);
    if (!e.build_id) return { candidates: [] };
    const tools = await c.builds.tools(e.build_id);
    return { candidates: detectLoginExchange(tools).map((x) => ({ loginTool: x.loginTool, refreshTool: x.refreshTool, config: LoginExchangeConfig.parse(x.config) })) };
  });
  route(app, 'environments.customers', api.environments.customers, async (req) => {
    const e = await envsFor(req).get(req.params.id);
    const rows = await c.customers.list(e.tenant_id, e.id);
    return { items: rows.map((r) => ({ id: r.id, label: r.label, status: r.status, createdAt: toIso(r.createdAt), lastSignInAt: toIso(r.lastSignInAt), lastUsedAt: r.lastUsedAt === null ? null : toIso(r.lastUsedAt), connections: r.connections })) };
  });
  route(app, 'environments.customerSignOut', api.environments.customerSignOut, async (req) => {
    const e = await envsFor(req).get(req.params.id);
    await c.customers.signOut(e.tenant_id, e.id, req.params.customerId, requireUser(req).id);
  });
  route(app, 'environments.customerBlock', api.environments.customerBlock, async (req) => {
    const e = await envsFor(req).get(req.params.id);
    await c.customers.setBlocked(e.tenant_id, e.id, req.params.customerId, req.body.blocked, requireUser(req).id);
  });
  route(app, 'environments.get', api.environments.get, async (req) => detail(req, await envsFor(req).get(req.params.id)));
  route(app, 'environments.update', api.environments.update, async (req) => {
    assertWithinCodeCap(req.body.limits, await c.settings.get('codeLimitsCap'));
    await assertEnvRefsAllowed(c.envRefs, req, req.body.auth, ['auth']);
    const { policies, ...rest } = req.body;
    if (policies !== undefined) {
      // kept for compatibility: the shorthand rules become a new revision of the environment's policy set (validated; 422)
      const e = await envsFor(req).get(req.params.id);
      assertConsoleManaged(c.config, e, 'This environment');
      const out = await c.policies.publish(tenantOf(req), { scope: 'environment', environmentId: e.id }, { shorthand: policies }, { source: 'api', actorUserId: requireUser(req).id });
      // the host's publish gate held the change: say so rather than report the old rules as the new ones
      if ('pending' in out) throw new AppError('conflict', `${out.pending.message} (use PUT /api/environments/:id/policies to follow it)`, { extensions: { reason: 'publish_pending', pendingId: out.pending.id, url: out.pending.url } });
    }
    return detail(req, await envsFor(req).update(req.params.id, rest));
  });
  route(app, 'environments.delete', api.environments.delete, async (req) => {
    await envsFor(req).delete(req.params.id, req.query.confirm);
  });
  route(app, 'environments.setWrites', api.environments.setWrites, async (req) => detail(req, await envsFor(req).setWrites(req.params.id, req.body)));
  route(app, 'environments.setToolWrite', api.environments.setToolWrite, async (req) => {
    const e = await envsFor(req).get(req.params.id);
    return detail(req, await envsFor(req).setToolWrite(e.id, req.params.toolName, req.body, await writeToolsOf(e)));
  });
  route(app, 'environments.pinBuild', api.environments.pinBuild, async (req) => {
    const e = await envsFor(req).get(req.params.id);
    if (e.kind === 'prod') assertConsoleManaged(c.config, { ...e, managed_by: 'console' }, 'This environment');
    // promotion gate (Cedar design §6): the published policies must validate against the build, unless acknowledged
    const b = await db.selectFrom('builds').select(['server_id', 'status']).where('tenant_id', '=', e.tenant_id).where('id', '=', req.body.buildId).executeTakeFirst();
    if (b && b.server_id === e.server_id && b.status === 'ok' && req.body.buildId !== e.build_id) {
      const failed = (await c.policies.checkBuild(e.tenant_id, e.server_id, req.body.buildId, [e.id], { record: false })).get(e.id) ?? [];
      if (failed.length && !req.body.acknowledgePolicyErrors) {
        throw new AppError('policy_invalid', `The environment's published policies have ${failed.length} error(s) on this build; fix them or pin with acknowledgePolicyErrors`, { fieldErrors: failed.slice(0, 50).map((i) => ({ path: [i.policyId ?? 'policies'], message: i.message, code: i.code })) });
      }
      if (failed.length) c.audit.admin({ tenantId: e.tenant_id, actorUserId: requireUser(req).id, action: 'policy.pin_acknowledged', targetType: 'environment', targetId: e.id, serverId: e.server_id, after: { buildId: req.body.buildId, errors: failed.slice(0, 20).map((i) => i.message) } });
    }
    return detail(req, await envsFor(req).pinBuild(e.id, req.body.buildId));
  });
  route(app, 'environments.setSecret', api.environments.setSecret, async (req) => {
    const u = requireUser(req);
    const e = await envsFor(req).get(req.params.id);
    const out = await c.namedSecrets.set(tenantOf(req), 'environment', e.id, req.params.name, req.body.value, u.id);
    c.runtime.invalidate();
    return { name: req.params.name, ref: `secret:${req.params.name}`, updatedAt: toIso(out.updatedAt) };
  });
  route(app, 'environments.deleteSecret', api.environments.deleteSecret, async (req) => {
    const e = await envsFor(req).get(req.params.id);
    if (!(await c.namedSecrets.delete(tenantOf(req), 'environment', e.id, req.params.name))) throw AppError.notFound('Secret');
    c.runtime.invalidate();
  });
  route(app, 'environments.test', api.environments.test, async (req) => {
    const u = requireUser(req);
    const e = await envsFor(req).get(req.params.id);
    const draftUrl = req.body.toolName ? undefined : req.body.baseUrl;
    if (u.anonymous && !(draftUrl ?? e.base_url).startsWith('mock:')) throw new AppError('forbidden', 'The public demo only tests mock environments', { extensions: { reason: 'demo_read_only' } });
    const out = await c.ports.testEnvironment(e.tenant_id, e.id, req.body.toolName, req.body.arguments, u.id, draftUrl);
    // the health of the environment is its saved URL's: a test of an unsaved one is not recorded
    if (!req.body.toolName && (draftUrl === undefined || draftUrl === e.base_url)) await envsFor(req).recordHealth(e.id, { status: out.ok ? 'up' : 'down', latencyMs: out.latencyMs, error: out.ok ? null : (out.detail ?? null) });
    return out;
  });
  route(app, 'environments.resetMock', api.environments.resetMock, async (req) => {
    const e = await envsFor(req).get(req.params.id);
    if (!e.base_url.startsWith('mock:')) throw AppError.validation('Not a mock environment', [{ path: ['id'], message: 'baseUrl is not mock:', code: 'not_mock' }]);
    await c.ports.resetMock(e.tenant_id, e.id, req.body.seed);
  });
  route(app, 'environments.testDraft', api.environments.testDraft, async (req) => {
    const p = await db.selectFrom('spec_previews').select(['id', 'expires_at', 'state']).where('id', '=', req.params.id).where('tenant_id', '=', tenantOf(req)).executeTakeFirst();
    if (!p || p.expires_at <= c.clock.now()) throw AppError.notFound('Spec preview');
    if (req.body.baseUrl === 'mock:') return { ok: true, outcome: 'ok' as const, latencyMs: 0, credential: 'not_required' as const };
    const u = requireUser(req);
    if (u.anonymous) throw new AppError('forbidden', 'The public demo only tests mock environments', { extensions: { reason: 'demo_read_only' } });
    const a = req.body.auth;
    const ref = 'secretRef' in a ? a.secretRef : 'clientSecretRef' in a ? a.clientSecretRef : undefined;
    // env presence only through the tenant's env-ref gate: no oracle on gateway-internal variables (G12)
    const credential = a.type === 'none' ? 'not_required' : ref?.startsWith('env:') ? ((await c.envRefs.read(tenantOf(req), ref.slice(4))) ? 'ok' : 'missing') : 'missing';
    // the same probe as a saved environment's (0.5.2: a real read operation of the spec), on the tools the preview kept
    const tools = parseJsonColumn<{ probeTools?: ToolDef[] }>(p.state)?.probeTools ?? [];
    const out = await c.ports.probeConnection(req.body.baseUrl, tools, true);
    return { ...out, credential: credential as 'ok' | 'missing' | 'not_required' };
  });

  route(app, 'writeSwitches.get', api.writeSwitches.get, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const list = await c.servers.environments(s.id);
    const buildId = s.latest_build_id;
    const tools = buildId ? await db.selectFrom('tools').where('tenant_id', '=', tenantOf(req)).select(['name', 'title', 'def']).where('build_id', '=', buildId).where('write', '=', 1).where('hidden', '=', 0).orderBy('name').execute() : [];
    const rts = list.map((e) => ({ e, rt: environmentRuntime(e) }));
    return {
      environments: rts.map(({ e, rt }) => ({ id: e.id, slug: e.slug, kind: e.kind, writesEnabled: rt.writes.enabled, confirm: rt.writes.confirm, managedBy: e.managed_by })),
      tools: tools.map((t) => {
        const def = JSON.parse(typeof t.def === 'string' ? t.def : JSON.stringify(t.def)) as { risk?: { destructive?: boolean } };
        return { name: t.name, title: t.title, destructive: Boolean(def.risk?.destructive), cells: Object.fromEntries(rts.map(({ e, rt }) => [e.slug, rt.writes.enabled && (rt.writes.tools === null || rt.writes.tools.includes(t.name))])) };
      }),
    };
  });
}
