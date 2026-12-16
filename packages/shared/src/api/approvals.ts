import * as z from 'zod';
import { Id, IdParams, IsoDateTime } from './common.js';
import { endpoint } from './endpoint.js';

/* ------------------------------------------------------------------ batch approvals (docs/approvals.md) */

export const ApprovalStatus = z.enum(['pending', 'approved', 'declined', 'expired', 'cancelled']);
export const ApprovalAssurance = z.enum(['client', 'human', 'step_up']);

export const ApprovalPlanItem = z.object({
  n: z.number().int(),
  tool: z.string(),
  method: z.string(),
  path: z.string(),
  target: z.string().optional(),
  effect: z.string().optional(),
  reversible: z.boolean(),
  arguments: z.record(z.string(), z.unknown()),
  count: z.number().int(),
  /** Approval policies this write needs (empty: it needs none, it is part of the batch). */
  approval: z.array(z.string()),
});
export type ApprovalPlanItem = z.infer<typeof ApprovalPlanItem>;

export const ApprovalRequirementView = z.object({
  policy: z.string(),
  message: z.string(),
  approver: z.string(),
  quorum: z.number().int(),
  assurance: ApprovalAssurance,
  /** Approvers who counted for it so far. */
  approvals: z.number().int(),
  /** Whether the signed-in user can count for it. */
  canApprove: z.boolean(),
  why: z.string().optional(),
});

export const ApprovalDecisionView = z.object({ name: z.string(), email: z.string(), decision: z.enum(['approve', 'decline']), at: IsoDateTime, recordHash: z.string() });

export const ApprovalDetail = z.object({
  id: Id,
  status: ApprovalStatus,
  script: z.enum(['pending', 'approved', 'resumed', 'expired', 'refused', 'deviated']),
  reason: z.string().nullable(),
  assurance: ApprovalAssurance,
  server: z.object({ id: Id, slug: z.string(), name: z.string() }).nullable(),
  environment: z.object({ id: Id, slug: z.string(), kind: z.string() }).nullable(),
  requestedBy: z.object({ type: z.string(), name: z.string(), client: z.string().nullable(), self: z.boolean() }),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  decidedAt: IsoDateTime.nullable(),
  writeCount: z.number().int(),
  plan: z.array(ApprovalPlanItem),
  planHash: z.string(),
  requirements: z.array(ApprovalRequirementView),
  decisions: z.array(ApprovalDecisionView),
  recordHash: z.string(),
  /** The signed-in user may approve or decline now; else `why`. */
  canDecide: z.boolean(),
  why: z.string().optional(),
});
export type ApprovalDetail = z.infer<typeof ApprovalDetail>;

export const ApprovalDecisionBody = z.object({ decision: z.enum(['approve', 'decline']), planHash: z.string().min(1).max(128) });

export const approvalEndpoints = {
  get: endpoint({
    method: 'GET', path: '/api/approvals/:id', kind: 'json', access: ['user'],
    summary: 'A batch approval: the plan, who may approve, the decisions', params: IdParams, response: ApprovalDetail,
  }),
  decide: endpoint({
    method: 'POST', path: '/api/approvals/:id/decision', kind: 'json', access: ['user'],
    summary: 'Approve or decline a batch (the plan hash the approver saw)', params: IdParams, body: ApprovalDecisionBody, response: ApprovalDetail,
  }),
} as const;
