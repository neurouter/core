import type { FastifyInstance, FastifyRequest } from 'fastify';
import { api, type ApprovalDetail } from '@neurouter/shared';
import { approverMeets, ApprovalError, type ApprovalView, type Approver } from '../../../kernel/approvals/service.js';
import { toIso } from '../../../kernel/lib/clock.js';
import { AppError } from '../../../kernel/lib/errors.js';
import { clientMeta, requireTenant, requireUser } from '../../auth/guards.js';
import type { ApiContext } from '../context.js';
import { route } from '../routes.js';

/**
 * `approvals.*` (docs/approvals.md): the console page of a batch approval. Any signed-in member of the organization
 * may open it; approving needs what the approval policies ask (an IdP group, or an organization role), and the user
 * who started the run (their credential, or their API key) may not approve it unless every policy says
 * `@self_approve("true")`. The agent never reaches this: it has no console session.
 */
export async function approvalRoutes(app: FastifyInstance, c: ApiContext): Promise<void> {
  const svc = c.approvals;
  if (!svc) return;

  const approverOf = async (req: FastifyRequest): Promise<Approver> => {
    const user = requireUser(req);
    const t = requireTenant(req);
    const idp = await c.identity.forUser(t.tenant.id, user.id);
    return { userId: user.id, email: user.email, name: user.name, role: t.role ?? null, groups: idp.groups, ...(idp.groupsUnknown ? { groupsUnknown: idp.unknownReason ?? 'no recent sign-in' } : {}) };
  };

  const detail = async (v: ApprovalView, who: Approver): Promise<ApprovalDetail> => {
    const el = svc.eligibility(v, who);
    const server = await c.servers.get(v.tenantId, v.serverId).catch(() => null);
    const env = server ? (await c.servers.environments(server.id)).find((e) => e.id === v.environmentId) ?? null : null;
    return {
      id: v.id,
      status: v.status,
      script: v.suspension.status,
      reason: v.suspension.reason,
      assurance: v.assurance,
      server: server ? { id: server.id, slug: server.slug, name: server.name } : null,
      environment: env ? { id: env.id, slug: env.slug, kind: env.kind } : null,
      requestedBy: { type: v.requestedBy.principalType, name: v.requestedBy.name, client: v.requestedBy.client, self: v.requestedBy.userId === who.userId },
      createdAt: toIso(v.createdAt),
      expiresAt: toIso(v.expiresAt),
      decidedAt: v.decidedAt === null ? null : toIso(v.decidedAt),
      writeCount: v.writeCount,
      plan: v.plan,
      planHash: v.planHash,
      requirements: v.requirements.map((r) => {
        const m = approverMeets(r.approver, who);
        return { policy: r.name, message: r.message, approver: r.approver, quorum: r.quorum, assurance: r.assurance, approvals: v.decisions.filter((d) => d.decision === 'approve' && d.counts.includes(r.policy)).length, canApprove: m.ok, ...(m.why ? { why: m.why } : {}) };
      }),
      decisions: v.decisions.map((d) => ({ name: d.name, email: d.email, decision: d.decision, at: toIso(d.at), recordHash: d.recordHash })),
      recordHash: v.recordHash,
      canDecide: el.canDecide,
      ...(el.why ? { why: el.why } : {}),
    };
  };

  route(app, 'approvals.get', api.approvals.get, async (req) => {
    const t = requireTenant(req);
    const v = await svc.get(t.tenant.id, req.params.id);
    if (!v) throw AppError.notFound('Approval');
    return detail(v, await approverOf(req));
  });

  route(app, 'approvals.decide', api.approvals.decide, async (req) => {
    const t = requireTenant(req);
    const who = await approverOf(req);
    const v0 = await svc.get(t.tenant.id, req.params.id);
    if (!v0) throw AppError.notFound('Approval');
    // step-up assurance: an extension verifies this approver's fresh proof of presence for this decision
    if (v0.assurance === 'step_up' && req.body.decision === 'approve') {
      const ok = c.approvalsExt?.stepUp ? await c.approvalsExt.stepUp({ tenantId: t.tenant.id, approvalId: v0.id, userId: who.userId, request: req }) : false;
      if (!ok) throw AppError.forbidden('This approval needs step-up verification, which this deployment does not offer or which did not pass.');
    }
    try {
      const v = await svc.decide(t.tenant.id, req.params.id, who, req.body.decision, req.body.planHash, clientMeta(req));
      return detail(v, who);
    } catch (err) {
      if (!(err instanceof ApprovalError)) throw err;
      if (err.code === 'not_found') throw AppError.notFound('Approval');
      if (err.code === 'not_eligible' || err.code === 'self_approval') throw AppError.forbidden(err.message);
      throw AppError.conflict(err.message);
    }
  });
}
