import type { FastifyInstance, FastifyRequest } from 'fastify';
import { cedarSchema } from '@neurouter/shared/policy';
import { api, type PolicyDraftView, type PolicyPublishOutcome, type PolicyRevisionDetail, type PolicyRevisionRow as PolicyRevisionRowApi, type PolicySetView, type PolicySimulation, type PolicyValidation, type ToolDef } from '@neurouter/shared';
import { toIso } from '../../../kernel/lib/clock.js';
import { AppError } from '../../../kernel/lib/errors.js';
import { parseJsonColumn } from '../../../kernel/lib/json.js';
import { clampLimit, decodeCursor, toPage } from '../../../kernel/lib/pagination.js';
import { errorCount, type LayerValidation } from '../../../kernel/policy/validate.js';
import { requireTenant, requireUser, tenantOf } from '../../auth/guards.js';
import { contentOf, draftContent, type CandidateRef, type LayerRef, type PendingPublish, type PolicyDraftRow, type PolicyRevisionRow, type PolicySetRow, type PublishOutcome } from '../../policies/policies.service.js';
import { policyToolsFor, type ApiContext } from '../context.js';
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

  const org: LayerRef = { scope: 'org' };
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
      engine: { enabled: p.policiesOn, notEnforced: p.notEnforced(pub.content) },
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

  const result = async (tenantId: string, l: LayerRef, out: PublishOutcome | PendingPublish): Promise<PolicyPublishOutcome> => {
    const warnings = [...out.validation.issues.filter((i) => i.severity === 'warning'), ...out.validation.builds.flatMap((b) => b.warnings)];
    if ('pending' in out) return { status: 'pending', pending: out.pending, set: await view(tenantId, l), warnings };
    return {
      status: 'published',
      set: await view(tenantId, l),
      revision: await revisionRow(out.revision),
      warnings: [...warnings, ...p.notEnforced(contentOf(out.revision)).map((m) => ({ severity: 'warning' as const, code: 'not_enforced', message: m, policyId: null }))],
    };
  };

  const draftView = async (l: LayerRef, d: { set: PolicySetRow; draft: PolicyDraftRow } | null): Promise<PolicyDraftView | null> => {
    if (!d) return null;
    const content = draftContent(d.draft);
    const pub = d.set.published_rev ?? 0;
    return {
      scope: l.scope,
      environmentId: l.scope === 'environment' ? l.environmentId : null,
      defaultEffect: content.defaultEffect,
      shorthand: content.shorthand as PolicyDraftView['shorthand'],
      cedar: content.cedar,
      basedOnRev: d.draft.based_on_rev,
      stale: (d.draft.based_on_rev ?? 0) !== pub,
      updatedBy: await c.views.userRef(d.draft.updated_by),
      updatedAt: toIso(d.draft.updated_at),
    };
  };

  /** The layer of a simulation or analysis body (`environmentId` required for an environment). */
  const layerOf = async (req: FastifyRequest, b: { scope: 'org' | 'environment'; environmentId?: string | undefined }): Promise<LayerRef> => {
    if (b.scope === 'org') return org;
    if (!b.environmentId) throw AppError.validation('environmentId is required for an environment layer', [{ path: ['environmentId'], message: 'required', code: 'required' }]);
    return envRef(req, b.environmentId);
  };

  /** 404 when the host lacks the tool; 403 (`plan_required`) when the organization's plan does not include it. */
  const assertTool = async (req: FastifyRequest, tool: 'simulate' | 'analyze', what: string) => {
    const h = c.policyTools;
    const has = tool === 'simulate' ? Boolean(h?.simulate && h.simulation) : Boolean(h?.analyze);
    if (!has) throw new AppError('not_found', `${what} is not available on this server`, { extensions: { reason: 'feature_unavailable' } });
    const avail = await policyToolsFor(c, requireTenant(req).tenant);
    if (!avail[tool]) throw new AppError('forbidden', `${what} is not included in this organization's plan`, { extensions: { reason: 'plan_required' } });
  };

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

  /* editor drafts */
  route(app, 'policies.envDraft', api.policies.envDraft, async (req) => {
    const l = await envRef(req, req.params.id);
    return { draft: await draftView(l, await p.draft(tenantOf(req), l)) };
  });
  route(app, 'policies.putEnvDraft', api.policies.putEnvDraft, async (req) => {
    const l = await envRef(req, req.params.id);
    return { draft: await draftView(l, await p.saveDraft(tenantOf(req), l, req.body, { actorUserId: requireUser(req).id })) };
  });
  route(app, 'policies.deleteEnvDraft', api.policies.deleteEnvDraft, async (req) => {
    requireUser(req);
    await p.discardDraft(tenantOf(req), await envRef(req, req.params.id));
  });
  route(app, 'policies.orgDraft', api.policies.orgDraft, async (req) => ({ draft: await draftView(org, await p.draft(tenantOf(req), org)) }));
  route(app, 'policies.putOrgDraft', api.policies.putOrgDraft, async (req) => ({ draft: await draftView(org, await p.saveDraft(tenantOf(req), org, req.body, { actorUserId: requireUser(req).id })) }));
  route(app, 'policies.deleteOrgDraft', api.policies.deleteOrgDraft, async (req) => {
    requireUser(req);
    await p.discardDraft(tenantOf(req), org);
  });

  /* host tools: simulation against the audit log, formal analysis */
  route(app, 'policies.simulate', api.policies.simulate, async (req, reply) => {
    await assertTool(req, 'simulate', 'Policy simulation');
    const tenantId = tenantOf(req);
    const l = await layerOf(req, req.body);
    const candidate = await p.candidate(tenantId, l, req.body.candidate as CandidateRef);
    const targets = await p.replayTargets(tenantId, l, candidate);
    const tools = (buildId: string) => p.buildTools(tenantId, buildId);
    const sim: PolicySimulation = await c.policyTools!.simulate!({ tenantId, layer: l, candidate, environmentIds: targets.map((x) => x.environmentId), targets, tools, days: req.body.days ?? 7, rowCap: req.body.rowCap ?? null, requestedBy: requireUser(req).id });
    reply.status(202);
    return sim;
  });
  route(app, 'policies.simulation', api.policies.simulation, async (req) => {
    await assertTool(req, 'simulate', 'Policy simulation');
    const sim = await c.policyTools!.simulation!({ tenantId: tenantOf(req), id: req.params.simulationId });
    if (!sim) throw AppError.notFound('Policy simulation');
    return sim;
  });
  route(app, 'policies.analyze', api.policies.analyze, async (req) => {
    await assertTool(req, 'analyze', 'Policy analysis');
    const tenantId = tenantOf(req);
    const l = await layerOf(req, req.body);
    const candidate = await p.candidate(tenantId, l, req.body.candidate as CandidateRef);
    const targets = await p.analysisTargets(tenantId, l, candidate);
    const checks = req.body.checks ?? ['equivalent', 'allows_more', 'allows_less', 'never_errors'];
    if (!targets.length) return { status: 'done' as const, message: 'No environment with a successful build to analyze', engine: null, environments: [] };
    return c.policyTools!.analyze!({ tenantId, layer: l, checks, targets });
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
