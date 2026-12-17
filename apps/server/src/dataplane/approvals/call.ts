import { opsMcpName, type ToolDef } from '@neurouter/shared';
import type { ApprovalRequirement } from '@neurouter/shared/policy';
import { sha256Hex } from '../../kernel/lib/crypto.js';
import { canonicalJson, hashCanonical } from '../../kernel/lib/jcs.js';
import { newId } from '../../kernel/lib/ids.js';
import type { Keyring } from '../../kernel/secrets/keyring.js';
import { openSuspension, sealSuspension, SuspensionSealError, type SealedWrite, type SuspensionBinding } from '../../kernel/approvals/seal.js';
import type { ApprovalsService, ApprovalView } from '../../kernel/approvals/service.js';
import { principalId, principalUserId, type RunContext } from '../pipeline/context.js';
import type { CallApprovalGate, CallGate } from '../pipeline/pipeline.js';
import { envLabel } from '../pipeline/pipeline.js';
import { planHashOf, planItems } from './batch.js';

/** The binding's executor fields of a one-call approval: no script, no snapshot, no executor to pin. */
const NO_EXECUTOR = 'none';
const STATUS_TOOL = opsMcpName('approval_status');

/** The "code" hash of a one-call approval: the exact call (tool and canonical arguments), never a script's hash. */
export function callHash(tool: string, argsHash: string): string {
  return sha256Hex(`neurouter-call|${tool}|${argsHash}`);
}
const CALL_INPUTS_HASH = hashCanonical({ 'neurouter-call': 1 });

/** The `approval_pending` details of a one-call approval (the same shape as a batch's). */
export function pendingDetails(v: ApprovalView, link: string): { approval: Record<string, unknown>; plan: unknown[] } {
  const approval = { approval_id: v.id, status: v.status, link, expires_at: new Date(v.expiresAt).toISOString(), writes: v.writeCount, assurance: v.assurance, policies: v.requirements.map((r) => ({ policy: r.name, approver: r.approver, message: r.message })) };
  const plan = v.plan.map((i) => ({ tool: i.tool, ...(i.target ? { target: i.target } : {}), method: i.method, path: i.path, args: i.arguments, count: i.count, reversible: i.reversible, ...(i.approval.length ? { approval: i.approval } : {}) }));
  return { approval, plan };
}

/**
 * One-call approvals (docs/approvals.md): a direct write (a tool call, `call_tool`) that an approval policy matches asks
 * for an approval of exactly that call, instead of being refused. It is the batch approval flow with a plan of one
 * write and nothing to suspend:
 * - the approval binds the tool and its canonical arguments (`argsHash`), the credential, the principal, the
 *   environment and the expiry; the call is sealed (AES-256-GCM, the binding as associated data) like a suspended script;
 * - the agent gives the user the link and repeats the same call; while the approval is pending it gets the same
 *   `approval_pending`; once approved, the repeat claims the approval (single use) and runs, after the policies of now
 *   are evaluated again with only the approved policies satisfied: a hard forbid, or another approval policy, refuses it;
 * - another call (other arguments) is another approval; another credential never sees it.
 * `client` assurance only: the user confirms the call in the MCP client (as production confirmation does).
 */
export class CallApprovals implements CallApprovalGate {
  constructor(private readonly d: { approvals: ApprovalsService; keyring: Keyring; now: () => number }) {}

  async gate(ctx: RunContext, tool: ToolDef, args: Record<string, unknown>, argsHash: string, reqs: readonly ApprovalRequirement[], policyHash: string): Promise<CallGate> {
    const approvals = this.d.approvals;
    const unsupported = approvals.unsupported(reqs);
    if (unsupported) return { kind: 'refused', text: `${unsupported} Nothing was called.` };
    if (reqs.every((r) => r.assurance === 'client')) return { kind: 'client' };

    const codeHash = callHash(tool.name, argsHash);
    const open = await approvals.findOpen(ctx.tenantId, ctx.environment.id, ctx.credentialKey, codeHash, CALL_INPUTS_HASH);
    if (open) {
      const v = await approvals.get(ctx.tenantId, open);
      if (v?.status === 'pending') return this.pending(ctx, v, tool.name, args, false);
      if (v?.status === 'approved') return this.approved(ctx, open, tool, argsHash);
    }

    const now = this.d.now();
    const approvalId = newId();
    const policyIds = reqs.map((r) => r.policy);
    const writes: SealedWrite[] = [{ tool: tool.name, argsHash, arguments: args, approval: policyIds }];
    const binding: SuspensionBinding = {
      v: 1,
      kind: 'call',
      approvalId,
      runId: newId(),
      tenantId: ctx.tenantId,
      envId: ctx.environment.id,
      codeHash,
      inputsHash: CALL_INPUTS_HASH,
      planHash: planHashOfCall(tool.name, argsHash),
      credentialKey: ctx.credentialKey,
      principalId: principalId(ctx.principal),
      buildHash: ctx.bundle.build.hash,
      policyRev: { org: null, env: policyHash },
      montyVersion: NO_EXECUTOR,
      executorVersion: NO_EXECUTOR,
      executorBinarySha256: NO_EXECUTOR,
      exp: now + Math.min(...reqs.map((r) => r.ttlMs)),
    };
    const contract = ctx.contract === 2 ? 2 : 1;
    const { kekId, sealed } = sealSuspension(this.d.keyring, binding, { code: canonicalJson({ tool: tool.name, args }), inputs: {}, osPolicy: { datetime: new Date(now).toISOString(), seed: 0 }, elapsedMs: 0, contract, writes, snapshot: Buffer.alloc(0) });
    const p = ctx.principal;
    const view = await approvals.create({
      tenantId: ctx.tenantId,
      serverId: ctx.server.id,
      environmentId: ctx.environment.id,
      approvalId,
      binding,
      kekId,
      sealed,
      snapshotBytes: 0,
      taskId: ctx.taskId,
      dryRunId: binding.runId,
      requirements: [...reqs],
      plan: planItems(ctx, writes),
      writeCount: 1,
      requestedBy: { principalType: p.type, principalId: principalId(p), userId: principalUserId(p), name: p.name, credentialKey: ctx.credentialKey, client: ctx.client.name },
      ttlMs: binding.exp - now,
    });
    return this.pending(ctx, view, tool.name, args, true);
  }

  private pending(ctx: RunContext, v: ApprovalView, name: string, args: Record<string, unknown>, created: boolean): CallGate {
    const link = this.d.approvals.link(v.id);
    if (created && ctx.approvalLink) {
      ctx.approvalLink.url = link;
      ctx.approvalLink.message = `${ctx.client.name ?? 'An agent'} asks to make 1 change in ${envLabel(ctx)} (${name}). Open the page to review and approve it.`;
    }
    const { approval, plan } = pendingDetails(v, link);
    const text = `${name} needs an approval; nothing changed yet. Give the user the link; once approved, repeat this call with the same arguments.`;
    const long = `${text}\nApproval link: ${link} (expires ${String(approval.expires_at)}).`;
    return { kind: 'pending', approvalId: v.id, approval, plan, text, long, next: [{ tool: STATUS_TOOL, args: { approval_id: v.id } }, { tool: name, args }] };
  }

  /** An approved approval of this call: its seal must open for this credential, environment and call. */
  private async approved(ctx: RunContext, id: string, tool: ToolDef, argsHash: string): Promise<CallGate> {
    const approvals = this.d.approvals;
    const peek = await approvals.peek(ctx.tenantId, id, ctx.credentialKey);
    if (!peek.ok) return { kind: 'refused', text: `No approval ${id} for this credential. Nothing was called.` };
    const { view, row } = peek;
    const refuse = async (reason: string): Promise<CallGate> => {
      await approvals.finish(ctx.tenantId, row.id, 'refused', { reason });
      return { kind: 'refused', text: `${reason} The approval was not used; nothing changed. Repeat the call for a new approval.` };
    };
    const stored = JSON.parse(row.binding) as SuspensionBinding;
    const binding: SuspensionBinding = { ...stored, approvalId: id, tenantId: ctx.tenantId, envId: ctx.environment.id, credentialKey: ctx.credentialKey, principalId: principalId(ctx.principal), planHash: view.planHash, codeHash: callHash(tool.name, argsHash), inputsHash: CALL_INPUTS_HASH, exp: Number(row.expires_at) };
    if (binding.exp <= this.d.now()) return refuse('The approval expired.');
    try {
      const payload = openSuspension(this.d.keyring, row.kek_id, Buffer.from(row.sealed), binding);
      const w = payload.writes;
      if (w.length !== 1 || w[0]!.tool !== tool.name || w[0]!.argsHash !== argsHash || planHashOfCall(tool.name, argsHash) !== view.planHash) return refuse('The approval does not match this call.');
    } catch (err) {
      return refuse(err instanceof SuspensionSealError ? `The approved call could not be opened: ${err.message}.` : 'The approved call could not be opened.');
    }
    return {
      kind: 'approved',
      approvalId: id,
      approved: new Set(view.policyIds),
      claim: async (auditId: string) => {
        if (!(await approvals.claim(ctx.tenantId, row.id, ctx.credentialKey))) return false;
        await approvals.finish(ctx.tenantId, row.id, 'resumed', { runId: auditId });
        return true;
      },
      refuse: async (reason: string) => {
        await approvals.finish(ctx.tenantId, row.id, 'refused', { reason });
      },
    };
  }
}

/** The plan hash of a one-call approval (the batch plan hash of its single write). */
const planHashOfCall = (tool: string, argsHash: string): string => planHashOf([{ tool, argsHash }]);
