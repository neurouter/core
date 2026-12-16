import { createHash } from 'node:crypto';
import type { Kysely, Selectable } from 'kysely';
import { parseApprover, strongestAssurance, type ApprovalAssurance, type ApprovalRequirement } from '@neurouter/shared/policy';
import type { AuditRecorder } from '../audit/recorder.js';
import type { MainDB } from '../db/schema.js';
import { scoped } from '../db/tenant-scope.js';
import { canonicalJson } from '../lib/jcs.js';
import { newId } from '../lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../lib/json.js';
import type { SuspensionBinding } from './seal.js';

/**
 * Batch approvals (docs/approvals.md): one approval per suspended script, for its whole write batch. The approver opens the
 * console page `/approvals/<id>` with their own console session (the agent's credential can't reach it), sees the
 * plan, and approves or declines. Every requirement (one per determining approval policy) must be met: by `quorum`
 * distinct approvers who satisfy its `@approval` (an IdP group, or an organization role). The agent's own user (the
 * API key's owner) may not approve unless every requirement has `@self_approve("true")`.
 *
 * Records are chained: `record_hash` starts as the hash of the request (plan hash, policies, requester) and each
 * decision moves it to `sha256(previous ‖ decision)`. Each step is also an audit event (hash-chained itself) that
 * carries both hashes, so the approval row and the audit log vouch for each other.
 */

export type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'cancelled';
export type SuspensionStatus = 'pending' | 'approved' | 'resumed' | 'expired' | 'refused' | 'deviated';

/** One write of the plan as the approval page shows it. */
export interface ApprovalPlanItem {
  n: number;
  tool: string;
  method: string;
  path: string;
  target?: string;
  effect?: string;
  /** False: destructive, or an effect outside the API (a sent message, a payment): it can't be undone. */
  reversible: boolean;
  arguments: Record<string, unknown>;
  /** Times this exact call is in the batch. */
  count: number;
  /** The approval policies this write needs (names); empty: it needs none (it is in the batch, so it is approved too). */
  approval: string[];
}

export interface RequestedBy {
  principalType: 'user' | 'api_key' | 'external';
  principalId: string;
  /** The user behind the agent (an API key's owner); null for an external principal. */
  userId: string | null;
  name: string;
  credentialKey: string;
  client: string | null;
}

export interface ApprovalDecision {
  userId: string;
  email: string;
  name: string;
  decision: 'approve' | 'decline';
  /** Requirement policy ids this approver counts for. */
  counts: string[];
  at: number;
  recordHash: string;
}

export interface ApprovalView {
  id: string;
  tenantId: string;
  status: ApprovalStatus;
  assurance: ApprovalAssurance;
  quorum: number;
  selfApprove: boolean;
  requirements: ApprovalRequirement[];
  policyIds: string[];
  plan: ApprovalPlanItem[];
  planHash: string;
  writeCount: number;
  requestedBy: RequestedBy;
  decisions: ApprovalDecision[];
  recordHash: string;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  serverId: string;
  environmentId: string;
  suspension: { id: string; status: SuspensionStatus; reason: string | null; dryRunId: string; resumedRunId: string | null };
}

/** Who is deciding, from their console session. */
export interface Approver {
  userId: string;
  email: string;
  name: string;
  /** Organization role of the membership (null: not a member). */
  role: 'owner' | 'admin' | 'viewer' | null;
  groups: readonly string[];
  /** The IdP groups are unknown (no recent sign-in): group requirements can't be met. */
  groupsUnknown?: string;
}

export interface ApprovalsOptions {
  db: Kysely<MainDB>;
  audit: AuditRecorder;
  now: () => number;
  publicUrl: string;
  /** Largest quorum this deployment supports (core: 1; quorum > 1 is an extension). */
  maxQuorum?: number;
  /** Delivery of approval links (Slack, email; an extension). Core: the link goes to the agent only. */
  deliver?: (a: ApprovalView, link: string) => Promise<void>;
  /** Step-up assurance is served (an extension verifies each decision); core refuses step-up requirements. */
  stepUp?: boolean;
  log?: { warn(o: object, m: string): void };
}

export class ApprovalError extends Error {
  constructor(
    readonly code: 'not_found' | 'not_pending' | 'expired' | 'not_eligible' | 'self_approval' | 'plan_changed',
    message: string,
  ) {
    super(message);
    this.name = 'ApprovalError';
  }
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Whether an approver satisfies one `@approval` value. */
export function approverMeets(approver: string, a: Approver): { ok: boolean; why?: string } {
  const spec = parseApprover(approver);
  if (!spec) return { ok: false, why: `unknown approver "${approver}"` };
  if (spec.kind === 'principal') return { ok: false, why: 'approved in the MCP client by the agent’s user' };
  if (spec.kind === 'role') {
    const ok = spec.role === 'owner' ? a.role === 'owner' : a.role === 'owner' || a.role === 'admin';
    return ok ? { ok } : { ok, why: `needs the organization role ${spec.role}` };
  }
  if (a.groupsUnknown) return { ok: false, why: `needs the group ${spec.group}, and your groups are unknown (${a.groupsUnknown})` };
  return a.groups.includes(spec.group) ? { ok: true } : { ok: false, why: `needs membership of the group ${spec.group}` };
}

export class ApprovalsService {
  readonly maxQuorum: number;
  constructor(private readonly o: ApprovalsOptions) {
    this.maxQuorum = o.maxQuorum ?? 1;
  }

  link(id: string): string {
    return `${this.o.publicUrl.replace(/\/$/, '')}/approvals/${id}`;
  }

  /** Requirements this deployment can't serve (a quorum over `maxQuorum`, `step_up` assurance): the reason, else null. */
  unsupported(reqs: readonly ApprovalRequirement[]): string | null {
    const q = reqs.find((r) => r.quorum > this.maxQuorum);
    if (q) return `The ${q.name} policy needs ${q.quorum} approvers; this deployment supports ${this.maxQuorum}.`;
    const s = this.o.stepUp ? undefined : reqs.find((r) => r.assurance === 'step_up');
    if (s) return `The ${s.name} policy needs step-up approval (a passkey), which this deployment does not offer.`;
    return null;
  }

  /** Stores the suspension and its approval; returns the approval. */
  async create(input: {
    tenantId: string;
    serverId: string;
    environmentId: string;
    approvalId: string;
    binding: SuspensionBinding;
    kekId: string;
    sealed: Buffer;
    snapshotBytes: number;
    taskId: string | null;
    dryRunId: string;
    requirements: ApprovalRequirement[];
    plan: ApprovalPlanItem[];
    writeCount: number;
    requestedBy: RequestedBy;
    ttlMs: number;
  }): Promise<ApprovalView> {
    const now = this.o.now();
    const exp = input.binding.exp;
    const suspensionId = newId();
    const policyIds = [...new Set(input.requirements.map((r) => r.policy))];
    const quorum = Math.max(1, ...input.requirements.map((r) => r.quorum));
    const selfApprove = input.requirements.length > 0 && input.requirements.every((r) => r.selfApprove);
    const assurance = strongestAssurance(input.requirements.length ? input.requirements : [{ assurance: 'human' }]);
    const recordHash = sha(canonicalJson({ approvalId: input.approvalId, planHash: input.binding.planHash, policyIds, requirements: input.requirements.map((r) => ({ policy: r.policy, approver: r.approver, quorum: r.quorum, assurance: r.assurance, selfApprove: r.selfApprove })), requestedBy: input.requestedBy, createdAt: now, expiresAt: exp }));
    await this.o.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('script_suspensions')
        .values({
          id: suspensionId,
          tenant_id: input.tenantId,
          approval_id: input.approvalId,
          server_id: input.serverId,
          environment_id: input.environmentId,
          credential_key: input.binding.credentialKey,
          principal_type: input.requestedBy.principalType,
          principal_id: input.requestedBy.principalId,
          task_id: input.taskId,
          dry_run_id: input.dryRunId,
          resumed_run_id: null,
          code_hash: input.binding.codeHash,
          inputs_hash: input.binding.inputsHash,
          plan_hash: input.binding.planHash,
          binding: toJsonColumn(input.binding),
          kek_id: input.kekId,
          sealed: input.sealed,
          sealed_bytes: input.sealed.length,
          snapshot_bytes: input.snapshotBytes,
          status: 'pending',
          reason: null,
          created_at: now,
          expires_at: exp,
          updated_at: now,
        })
        .execute();
      await trx
        .insertInto('approvals')
        .values({
          id: input.approvalId,
          tenant_id: input.tenantId,
          suspension_id: suspensionId,
          server_id: input.serverId,
          environment_id: input.environmentId,
          status: 'pending',
          assurance,
          quorum,
          self_approve: selfApprove ? 1 : 0,
          requirements: toJsonColumn(input.requirements),
          policy_ids: toJsonColumn(policyIds),
          plan: toJsonColumn(input.plan),
          plan_hash: input.binding.planHash,
          write_count: input.writeCount,
          requested_by: toJsonColumn(input.requestedBy),
          decisions: toJsonColumn([]),
          record_hash: recordHash,
          created_at: now,
          expires_at: exp,
          decided_at: null,
        })
        .execute();
    });
    const view = (await this.get(input.tenantId, input.approvalId))!;
    this.o.audit.record({ id: newId(), ts: now, kind: 'admin_action', tenantId: input.tenantId, userId: input.requestedBy.userId, credentialKey: input.requestedBy.credentialKey, principalType: input.requestedBy.principalType, serverId: input.serverId, environmentId: input.environmentId, action: 'approvals.request', targetType: 'approval', targetId: input.approvalId, decision: 'allowed', status: 'ok', params: { approval_id: input.approvalId, plan_hash: input.binding.planHash, policies: policyIds, writes: input.writeCount, assurance, record_hash: recordHash, expires_at: exp } });
    if (this.o.deliver) void this.o.deliver(view, this.link(view.id)).catch((err) => this.o.log?.warn({ err }, 'approval link delivery failed'));
    return view;
  }

  /** The approval (with its suspension); an expired pending one is marked expired on read. */
  async get(tenantId: string, id: string): Promise<ApprovalView | null> {
    const sc = scoped(this.o.db, tenantId);
    let a = await sc.selectFrom('approvals').selectAll().where('id', '=', id).executeTakeFirst();
    if (!a) return null;
    let sus = await sc.selectFrom('script_suspensions').select(['id', 'status', 'reason', 'dry_run_id', 'resumed_run_id', 'expires_at']).where('approval_id', '=', id).executeTakeFirst();
    if (!sus) return null;
    const now = this.o.now();
    if ((a.status === 'pending' || a.status === 'approved') && Number(a.expires_at) <= now && (sus.status === 'pending' || sus.status === 'approved')) {
      await this.expire(tenantId, id);
      a = (await sc.selectFrom('approvals').selectAll().where('id', '=', id).executeTakeFirst())!;
      sus = (await sc.selectFrom('script_suspensions').select(['id', 'status', 'reason', 'dry_run_id', 'resumed_run_id', 'expires_at']).where('approval_id', '=', id).executeTakeFirst())!;
    }
    return {
      id: a.id,
      tenantId: a.tenant_id,
      status: a.status,
      assurance: a.assurance,
      quorum: Number(a.quorum),
      selfApprove: Number(a.self_approve) === 1,
      requirements: parseJsonColumn<ApprovalRequirement[]>(a.requirements) ?? [],
      policyIds: parseJsonColumn<string[]>(a.policy_ids) ?? [],
      plan: parseJsonColumn<ApprovalPlanItem[]>(a.plan) ?? [],
      planHash: a.plan_hash,
      writeCount: Number(a.write_count),
      requestedBy: parseJsonColumn<RequestedBy>(a.requested_by)!,
      decisions: parseJsonColumn<ApprovalDecision[]>(a.decisions) ?? [],
      recordHash: a.record_hash,
      createdAt: Number(a.created_at),
      expiresAt: Number(a.expires_at),
      decidedAt: a.decided_at === null ? null : Number(a.decided_at),
      serverId: a.server_id,
      environmentId: a.environment_id,
      suspension: { id: sus.id, status: sus.status, reason: sus.reason, dryRunId: sus.dry_run_id, resumedRunId: sus.resumed_run_id },
    };
  }

  private async expire(tenantId: string, id: string): Promise<void> {
    const sc = scoped(this.o.db, tenantId);
    const now = this.o.now();
    await sc.updateTable('approvals').set({ status: 'expired', decided_at: now }).where('id', '=', id).where('status', 'in', ['pending', 'approved']).execute();
    await sc.updateTable('script_suspensions').set({ status: 'expired', reason: 'the approval and the suspended script expired', updated_at: now }).where('approval_id', '=', id).where('status', 'in', ['pending', 'approved']).execute();
  }

  /**
   * A pending or approved suspension of the same script (code and inputs) for this credential in this environment:
   * an MCP client that retries `run_script` after the approval link (URL elicitation, -32042) lands here.
   */
  async findOpen(tenantId: string, environmentId: string, credentialKey: string, codeHash: string, inputsHash: string): Promise<string | null> {
    const r = await scoped(this.o.db, tenantId)
      .selectFrom('script_suspensions')
      .select(['approval_id'])
      .where('environment_id', '=', environmentId)
      .where('credential_key', '=', credentialKey)
      .where('code_hash', '=', codeHash)
      .where('inputs_hash', '=', inputsHash)
      .where('status', 'in', ['pending', 'approved'])
      .where('expires_at', '>', this.o.now())
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    return r?.approval_id ?? null;
  }

  /** What an approver may do (the page says why not). */
  eligibility(a: ApprovalView, who: Approver): { canDecide: boolean; counts: string[]; why?: string } {
    if (a.status !== 'pending') return { canDecide: false, counts: [], why: `This approval is ${a.status}.` };
    if (a.expiresAt <= this.o.now()) return { canDecide: false, counts: [], why: 'This approval has expired.' };
    if (a.requestedBy.userId && a.requestedBy.userId === who.userId && !a.selfApprove) return { canDecide: false, counts: [], why: 'You started this run (your credential or your API key): someone else must approve it.' };
    if (a.decisions.some((d) => d.userId === who.userId)) return { canDecide: false, counts: [], why: 'You have already decided on this approval.' };
    const counts: string[] = [];
    const whys: string[] = [];
    for (const r of a.requirements) {
      const m = approverMeets(r.approver, who);
      if (m.ok) counts.push(r.policy);
      else if (m.why) whys.push(`${r.name}: ${m.why}`);
    }
    if (!counts.length) return { canDecide: false, counts, why: `You can't approve this: ${whys.join('; ') || 'no requirement applies to you'}.` };
    return { canDecide: true, counts };
  }

  /**
   * Records a decision. `planHash` is the plan the approver saw (a changed plan is refused). A decline ends the
   * approval; an approval completes when every requirement has `quorum` distinct approvers.
   */
  async decide(tenantId: string, id: string, who: Approver, decision: 'approve' | 'decline', planHash: string, meta: { ip?: string | null; userAgent?: string | null } = {}): Promise<ApprovalView> {
    const a = await this.get(tenantId, id);
    if (!a) throw new ApprovalError('not_found', 'Approval not found');
    if (a.planHash !== planHash) throw new ApprovalError('plan_changed', 'The plan you saw is not the plan of this approval; reload the page.');
    if (a.status === 'expired' || a.expiresAt <= this.o.now()) throw new ApprovalError('expired', 'This approval has expired.');
    if (a.status !== 'pending') throw new ApprovalError('not_pending', `This approval is ${a.status}.`);
    const el = this.eligibility(a, who);
    if (!el.canDecide) throw new ApprovalError(el.why?.startsWith('You started') ? 'self_approval' : 'not_eligible', el.why ?? 'not eligible');
    const now = this.o.now();
    const entry = { userId: who.userId, email: who.email, name: who.name, decision, counts: el.counts, at: now };
    const recordHash = sha(`${a.recordHash}\n${canonicalJson(entry)}`);
    const decisions: ApprovalDecision[] = [...a.decisions, { ...entry, recordHash }];
    const met = (policy: string, quorum: number) => decisions.filter((d) => d.decision === 'approve' && d.counts.includes(policy)).length >= quorum;
    const complete = decision === 'approve' && a.requirements.every((r) => met(r.policy, r.quorum));
    const status: ApprovalStatus = decision === 'decline' ? 'declined' : complete ? 'approved' : 'pending';
    const sc = scoped(this.o.db, tenantId);
    // optimistic: only the record this decision was computed on is moved on (two approvers at once: one retries)
    const r = await sc.updateTable('approvals').set({ decisions: toJsonColumn(decisions), record_hash: recordHash, status, ...(status !== 'pending' ? { decided_at: now } : {}) }).where('id', '=', id).where('status', '=', 'pending').where('record_hash', '=', a.recordHash).executeTakeFirst();
    if (Number(r.numUpdatedRows) !== 1) throw new ApprovalError('not_pending', 'The approval changed while you were deciding; reload the page.');
    if (status === 'approved') await sc.updateTable('script_suspensions').set({ status: 'approved', updated_at: now }).where('approval_id', '=', id).where('status', '=', 'pending').execute();
    if (status === 'declined') await sc.updateTable('script_suspensions').set({ status: 'refused', reason: `declined by ${who.email}`, updated_at: now }).where('approval_id', '=', id).where('status', '=', 'pending').execute();
    this.o.audit.record({ id: newId(), ts: now, kind: 'admin_action', tenantId, userId: who.userId, principalType: 'user', serverId: a.serverId, environmentId: a.environmentId, action: decision === 'approve' ? 'approvals.approve' : 'approvals.decline', targetType: 'approval', targetId: id, decision: 'allowed', status: 'ok', ip: meta.ip ?? null, userAgent: meta.userAgent ?? null, params: { approval_id: id, plan_hash: a.planHash, decision, counts: el.counts, assurance: 'human', prev_hash: a.recordHash, record_hash: recordHash, status } });
    return (await this.get(tenantId, id))!;
  }

  /**
   * The suspension behind an approval, for its own credential only (another credential gets `not_found`: the id
   * says nothing to it). Nothing changes; `claim` takes it.
   */
  async peek(tenantId: string, id: string, credentialKey: string): Promise<{ ok: true; view: ApprovalView; row: SuspensionRow } | { ok: false; reason: 'not_found' }> {
    const view = await this.get(tenantId, id);
    if (!view) return { ok: false, reason: 'not_found' };
    const row = await scoped(this.o.db, tenantId).selectFrom('script_suspensions').selectAll().where('approval_id', '=', id).executeTakeFirst();
    if (!row || row.credential_key !== credentialKey) return { ok: false, reason: 'not_found' };
    return { ok: true, view, row };
  }

  /** Takes an approved suspension for its resume, once (`approved` → `resumed`): false when it is not approved, expired, or taken. */
  async claim(tenantId: string, suspensionId: string, credentialKey: string): Promise<boolean> {
    const now = this.o.now();
    const r = await scoped(this.o.db, tenantId).updateTable('script_suspensions').set({ status: 'resumed', updated_at: now }).where('id', '=', suspensionId).where('status', '=', 'approved').where('credential_key', '=', credentialKey).where('expires_at', '>', now).executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** The end of a claimed resume: `refused` (versions, a new forbid), `deviated` (a write outside the plan), or resumed with its run. */
  async finish(tenantId: string, suspensionId: string, status: 'resumed' | 'refused' | 'deviated', o: { reason?: string; runId?: string } = {}): Promise<void> {
    await scoped(this.o.db, tenantId)
      .updateTable('script_suspensions')
      .set({ status, updated_at: this.o.now(), ...(o.reason ? { reason: o.reason.slice(0, 1000) } : {}), ...(o.runId ? { resumed_run_id: o.runId } : {}) })
      .where('id', '=', suspensionId)
      .execute();
  }
}

export type SuspensionRow = Selectable<MainDB['script_suspensions']>;
