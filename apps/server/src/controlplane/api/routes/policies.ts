import type { FastifyInstance, FastifyRequest } from 'fastify';
import { cedarSchema } from '@neurouter/shared/policy';
import { api, type PolicyRevisionDetail, type PolicyRevisionRow as PolicyRevisionRowApi, type PolicySetView, type PolicyValidation, type ToolDef } from '@neurouter/shared';
import { toIso } from '../../../kernel/lib/clock.js';
import { AppError } from '../../../kernel/lib/errors.js';
import { parseJsonColumn } from '../../../kernel/lib/json.js';
import { clampLimit, decodeCursor, toPage } from '../../../kernel/lib/pagination.js';
import { errorCount, type LayerValidation } from '../../../kernel/policy/validate.js';
import { requireUser, tenantOf } from '../../auth/guards.js';
import { contentOf, type LayerRef, type PolicyRevisionRow, type PublishOutcome } from '../../policies/policies.service.js';
import type { ApiContext } from '../context.js';
import { route } from '../routes.js';
import { serverOr404 } from './servers.js';

/** A validation as the API returns it (ISO time). */
export function validationView(v: LayerValidation & { checkedAt: number | string }): PolicyValidation {
  return { ...v, checkedAt: typeof v.checkedAt === 'string' ? v.checkedAt : toIso(v.checkedAt) };
}

/** `policies.*` (Cedar design §14): environment and org policy sets, revisions, revert, validation, schema export. */
export async function policyRoutes(app: FastifyInstance, c: ApiContext): Promise<void> {
  const db = c.dbs.main.db;
  const p = c.policies;

  const envRef = async (req: FastifyRequest, id: string): Promise<LayerRef & { scope: 'environment' }> => {
    const e = await db.selectFrom('environments').select('id').where('tenant_id', '=', tenantOf(req)).where('id', '=', id).executeTakeFirst();
    if (!e) throw AppError.notFound('Environment');
    return { scope: 'environment', environmentId: e.id };
  };

  const revisionRow = async (r: PolicyRevisionRow): Promise<PolicyRevisionRowApi> => {
    const v = parseJsonColumn<LayerValidation>(r.validation);
    const content = contentOf(r);
    return {
      id: r.id,
      rev: r.rev,
      source: r.source,
      message: r.message,
      hash: r.hash,
      basedOnRev: r.based_on_rev,
      defaultEffect: r.default_effect,
      ruleCount: content.shorthand.length,
      hasCedar: Boolean(content.cedar),
      errorCount: v ? errorCount(v) : 0,
      createdBy: await c.views.userRef(r.created_by),
      createdAt: toIso(r.created_at),
    };
  };

  const revisionDetail = async (r: PolicyRevisionRow): Promise<PolicyRevisionDetail> => {
    const content = contentOf(r);
    const v = parseJsonColumn<LayerValidation & { checkedAt: string }>(r.validation);
    return { ...(await revisionRow(r)), shorthand: content.shorthand as PolicyRevisionDetail['shorthand'], cedar: content.cedar, validation: v ? validationView(v) : null };
  };

  const view = async (tenantId: string, l: LayerRef): Promise<PolicySetView> => {
    const pub = await p.published(tenantId, l);
    const envRow = l.scope === 'environment' ? await db.selectFrom('environments').select(['managed_by', 'config_path', 'config_line']).where('tenant_id', '=', tenantId).where('id', '=', l.environmentId).executeTakeFirst() : undefined;
    const fileRow = pub.set?.managed_by === 'file' ? pub.set : envRow?.managed_by === 'file' ? envRow : null;
    const has = pub.content.shorthand.length > 0 || Boolean(pub.content.cedar) || pub.content.defaultEffect === 'deny';
    const current = has ? await p.validate(tenantId, l, pub.content) : null;
    return {
      scope: l.scope,
      environmentId: l.scope === 'environment' ? l.environmentId : null,
      defaultEffect: pub.content.defaultEffect,
      managedBy: fileRow ? 'file' : 'console',
      fileManaged: Boolean(fileRow) && c.config.configMode !== 'console',
      config: fileRow?.config_path ? { path: fileRow.config_path, line: fileRow.config_line ?? null } : null,
      published: pub.revision ? await revisionDetail(pub.revision) : null,
      current: current ? validationView(current) : null,
      engine: { mode: p.engineMode, notEnforced: p.notEnforced(pub.content) },
      cedarAuthoring: p.cedarAuthoring,
      ...(l.scope === 'environment' ? { promotionBlocked: await promotionBlocked(tenantId, l.environmentId) } : {}),
    };
  };

  /** The server's latest build when the promotion gate held it back from this environment. */
  const promotionBlocked = async (tenantId: string, environmentId: string) => {
    const e = await db.selectFrom('environments as e').innerJoin('servers as s', 's.id', 'e.server_id').select(['e.build_id', 's.latest_build_id']).where('e.tenant_id', '=', tenantId).where('s.tenant_id', '=', tenantId).where('e.id', '=', environmentId).executeTakeFirst();
    if (!e?.latest_build_id || e.latest_build_id === e.build_id) return null;
    const b = await db.selectFrom('builds').select(['id', 'hash', 'policy_check']).where('tenant_id', '=', tenantId).where('id', '=', e.latest_build_id).executeTakeFirst();
    const hit = parseJsonColumn<{ environments?: Array<{ environmentId: string; errors: Array<{ message: string }> }> }>(b?.policy_check)?.environments?.find((x) => x.environmentId === environmentId);
    return b && hit ? { buildId: b.id, buildHash: b.hash, errors: hit.errors.map((x) => x.message) } : null;
  };

  const result = async (tenantId: string, l: LayerRef, out: PublishOutcome) => ({
    set: await view(tenantId, l),
    revision: await revisionRow(out.revision),
    warnings: [
      ...out.validation.issues.filter((i) => i.severity === 'warning'),
      ...out.validation.builds.flatMap((b) => b.warnings),
      ...p.notEnforced(contentOf(out.revision)).map((m) => ({ severity: 'warning' as const, code: 'not_enforced', message: m, policyId: null })),
    ],
  });

  const revisionsPage = async (tenantId: string, l: LayerRef, q: { limit?: number; cursor?: string }) => {
    const set = await p.setOf(tenantId, l);
    if (!set) return { items: [], nextCursor: null };
    const limit = clampLimit(q.limit);
    const key = decodeCursor(q.cursor);
    const rows = await p.revisions(tenantId, set.id, { limit: limit + 1, ...(key ? { beforeRev: Number(key[0]) } : {}) });
    const page = toPage(rows, limit, (r) => r, (r) => [r.rev]);
    return { items: await Promise.all(page.items.map(revisionRow)), nextCursor: page.nextCursor };
  };

  const revisionOf = async (tenantId: string, l: LayerRef, rev: number) => {
    const set = await p.setOf(tenantId, l);
    const r = set ? await p.revision(tenantId, set.id, rev) : undefined;
    if (!r) throw AppError.notFound(`Policy revision ${rev}`);
    return revisionDetail(r);
  };

  /* environment */
  route(app, 'policies.getEnv', api.policies.getEnv, async (req) => view(tenantOf(req), await envRef(req, req.params.id)));
  route(app, 'policies.putEnv', api.policies.putEnv, async (req) => {
    const u = requireUser(req);
    const l = await envRef(req, req.params.id);
    const out = await p.publish(tenantOf(req), l, req.body, { source: 'api', actorUserId: u.id });
    return result(tenantOf(req), l, out);
  });
  route(app, 'policies.envRevisions', api.policies.envRevisions, async (req) => revisionsPage(tenantOf(req), await envRef(req, req.params.id), req.query));
  route(app, 'policies.envRevision', api.policies.envRevision, async (req) => revisionOf(tenantOf(req), await envRef(req, req.params.id), req.params.rev));
  route(app, 'policies.revertEnv', api.policies.revertEnv, async (req) => {
    const u = requireUser(req);
    const l = await envRef(req, req.params.id);
    const out = await p.revert(tenantOf(req), l, req.body.rev, { actorUserId: u.id, ...(req.body.message ? { message: req.body.message } : {}) });
    return result(tenantOf(req), l, out);
  });

  /* organization */
  const org: LayerRef = { scope: 'org' };
  route(app, 'policies.getOrg', api.policies.getOrg, async (req) => view(tenantOf(req), org));
  route(app, 'policies.putOrg', api.policies.putOrg, async (req) => {
    const u = requireUser(req);
    const out = await p.publish(tenantOf(req), org, req.body, { source: 'api', actorUserId: u.id });
    return result(tenantOf(req), org, out);
  });
  route(app, 'policies.orgRevisions', api.policies.orgRevisions, async (req) => revisionsPage(tenantOf(req), org, req.query));
  route(app, 'policies.orgRevision', api.policies.orgRevision, async (req) => revisionOf(tenantOf(req), org, req.params.rev));
  route(app, 'policies.revertOrg', api.policies.revertOrg, async (req) => {
    const u = requireUser(req);
    const out = await p.revert(tenantOf(req), org, req.body.rev, { actorUserId: u.id, ...(req.body.message ? { message: req.body.message } : {}) });
    return result(tenantOf(req), org, out);
  });

  /* dry validation */
  route(app, 'policies.validate', api.policies.validate, async (req) => {
    const tenantId = tenantOf(req);
    const b = req.body;
    if (b.scope === 'environment' && !b.environmentId) throw AppError.validation('environmentId is required for an environment layer', [{ path: ['environmentId'], message: 'required', code: 'required' }]);
    const l: LayerRef = b.scope === 'org' ? org : await envRef(req, b.environmentId!);
    const cur = await p.published(tenantId, l);
    const content = {
      defaultEffect: b.scope === 'org' ? (b.defaultEffect ?? 'allow') : (b.defaultEffect ?? cur.content.defaultEffect),
      shorthand: (b.shorthand ?? cur.content.shorthand) as typeof cur.content.shorthand,
      cedar: b.cedar === undefined ? cur.content.cedar : b.cedar?.trim() ? b.cedar : null,
    };
    return validationView(await p.validate(tenantId, l, content));
  });

  /* schema export */
  route(app, 'policies.cedarSchema', api.policies.cedarSchema, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const b = await db.selectFrom('builds').select(['id', 'hash', 'status', 'server_id']).where('tenant_id', '=', tenantOf(req)).where('id', '=', req.params.buildId).executeTakeFirst();
    if (!b || b.server_id !== s.id) throw AppError.notFound('Build');
    if (b.status !== 'ok') throw AppError.conflict('The build failed; it has no tools to describe');
    const rows = await db.selectFrom('tools').select('def').where('tenant_id', '=', tenantOf(req)).where('build_id', '=', b.id).orderBy('seq').execute();
    const tools = rows.map((r) => parseJsonColumn<ToolDef>(r.def)!);
    return { serverId: s.id, buildId: b.id, buildHash: b.hash, schema: cedarSchema(tools) };
  });
}
