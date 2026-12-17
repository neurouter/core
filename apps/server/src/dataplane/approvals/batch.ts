import type { Executor } from '@neurouter/executor';
import { opsMcpName, type ErrorCode, type ScriptStatus } from '@neurouter/shared';
import { requirementsOf } from '../pipeline/cedar.js';
import { sha256Hex } from '../../kernel/lib/crypto.js';
import { canonicalJson, hashCanonical } from '../../kernel/lib/jcs.js';
import { newId } from '../../kernel/lib/ids.js';
import { errorDraft, okDraft, type ErrorSpec } from '../envelope/draft.js';
import type { EnvelopeErrorCode } from '../envelope/types.js';
import { errorResult, NO_RESULT, v1Result, withStructured } from '../envelope/v1.js';
import { principalId, principalUserId, type BatchRun, type RunContext } from '../pipeline/context.js';
import { writePlan } from '../pipeline/confirm-token.js';
import { envLabel, type Confirmer, type McpToolResult, type PlannedChange } from '../pipeline/pipeline.js';
import type { RunOnce, RunOnceOptions, RunScriptDeps, ScriptCallAs, ScriptReply } from '../code/run-script.js';
import { allowedTools, scriptFunctions } from '../code/run-script.js';
import { openSuspension, sealSuspension, SuspensionSealError, type SealedWrite, type SuspensionBinding } from '../../kernel/approvals/seal.js';
import type { ApprovalPlanItem, ApprovalView } from '../../kernel/approvals/service.js';
import { literalNames } from './static-check.js';

/** The mark a planned write's placeholder carries in a batch-approval dry run (`nr:pending:<tool>`). */
export const PENDING_MARK = 'nr:pending:';

/** The ops tool that tells an approval's state (listed when the environment has approval policies). */
export const APPROVAL_STATUS_TOOL = opsMcpName('approval_status');

export const APPROVAL_STATUS_DEFINITION = {
  name: APPROVAL_STATUS_TOOL,
  title: 'Approval status',
  description: 'The state of an approval a write asked for (pending, approved, declined, expired) and the call that goes on once it is approved: the same call again, or run_script(resume) for a script.',
  inputSchema: { type: 'object', properties: { approval_id: { type: 'string', minLength: 1, maxLength: 64 } }, required: ['approval_id'], additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

/** What the batch flow needs from the script runner. */
export interface RunnerHooks {
  runOnce(executor: Executor, ctx: RunContext, code: string, mode: 'dry_run' | 'execute', inputs: Record<string, unknown>, callAs: ScriptCallAs, signal: AbortSignal | undefined, o?: RunOnceOptions): Promise<RunOnce>;
  answeredByDryRun(dry: RunOnce): ScriptReply;
  scriptPolicy(ctx: RunContext, code: string, mode: 'dry_run' | 'execute'): Promise<{ text: string } | null>;
  planOf(ctx: RunContext, planned: PlannedChange[]): unknown[];
  finishRejected(ctx: RunContext, code: string, mode: 'dry_run' | 'execute', status: ScriptStatus, message: string, errorCode?: ErrorCode): Promise<McpToolResult>;
  slot(ctx: RunContext): Promise<(() => void) | null>;
}

/** The plan's identity: the multiset of its writes (`tool|argsHash`), order-free. */
export function planHashOf(writes: ReadonlyArray<{ tool: string; argsHash: string }>): string {
  return sha256Hex(canonicalJson(writes.map((w) => `${w.tool}|${w.argsHash}`).sort()));
}

function counts(writes: readonly SealedWrite[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const w of writes) m.set(`${w.tool}|${w.argsHash}`, (m.get(`${w.tool}|${w.argsHash}`) ?? 0) + 1);
  return m;
}

/**
 * Batch approvals in code mode (docs/approvals.md). In an environment whose Cedar policies have `@approval` rules (cedar engine), an
 * `execute` run_script:
 * 1. passes the static pre-check (every function named literally; a named write the hard set forbids fails fast);
 * 2. is dry-run with the executor asked to snapshot it at its first planned write; the dry run goes on to the end, so
 *    the plan lists every write with its multiplicity and the approval it needs;
 * 3. when a write needs a `human` approval: the snapshot is sealed and stored, the approval is created, and the agent
 *    gets `approval_pending` with the approval link (also by URL elicitation where the client supports it);
 *    `client` assurance only: the user confirms the plan in the MCP client (elicitation), as prod confirmation does;
 * 4. `run_script(resume=<approval_id>)` (same credential) re-checks the plan against the policies of now, loads the
 *    snapshot and runs from the first write with exactly the approved writes allowed.
 */
export class BatchApprovals {
  constructor(
    private readonly d: RunScriptDeps,
    private readonly r: RunnerHooks,
  ) {}

  private refuse(ctx: RunContext, callAs: ScriptCallAs, v1: ErrorCode, code: EnvelopeErrorCode | ErrorCode, text: string, spec: Partial<ErrorSpec> = {}, data?: unknown): ScriptReply {
    return { result: errorResult(text, null, v1), draft: errorDraft({ code, message: text, text: text.length <= 200 ? text : `${text.slice(0, 199)}…`, name: callAs.name, args: callAs.args, next: [], ...spec }, data === undefined ? {} : { data }) };
  }

  /** Null: the run needs no batch approval (the usual flow goes on). */
  async gate(executor: Executor, ctx: RunContext, code: string, inputs: Record<string, unknown>, callAs: ScriptCallAs, signal: AbortSignal | undefined, confirmer: Confirmer | null): Promise<ScriptReply | null> {
    const approvals = this.d.approvals;
    const ev = this.d.pipeline.policy;
    const rules = ctx.bundle.environment.policies;
    const sets = ev.approvalSets(ctx.environment.id, rules);
    if (!sets) return null;

    // 1. static pre-check: literal names, then each named write by partial evaluation
    const names = literalNames(code);
    const dyn = names.dynamic[0];
    if (dyn) {
      // a script that is invalid anyway (syntax, validation, the type check) gets that error first: the computed name
      // may only be a wrong call form (`ops.parallel([lambda: …])`), not a way around the approval
      const check = await this.r.runOnce(executor, ctx, code, 'execute', inputs, callAs, signal, { checkOnly: true });
      if (!check.checked) return { result: check.result, draft: check.draft };
      const text = `Line ${dyn.line}: ${dyn.call}(…) picks a function by a computed name. This environment has approval policies: name the function literally (ns.fn, or a string literal). Nothing was run.`;
      return { result: await this.r.finishRejected(ctx, code, 'execute', 'rejected', text, 'script_rejected'), draft: errorDraft({ code: 'script_rejected', message: text, text: text.slice(0, 200), name: callAs.name, args: callAs.args, line: dyn.line, next: [] }) };
    }
    const writes = scriptFunctions(code, allowedTools(ctx)).filter((t) => t.risk.write);
    let possible = false;
    for (const t of writes) {
      const pc = this.d.pipeline.approvalPrecheck(ctx, t);
      if (pc.outcome === 'forbid') return this.refuse(ctx, callAs, 'policy_denied', 'policy_denied', `${t.pyName}: ${pc.reason} (policy ${pc.policy}) The script names it, so it was not run; nothing changed.`);
      if (pc.outcome === 'approval') possible = true;
    }
    if (!possible) return null;
    if (!approvals || !this.d.keyring) return this.refuse(ctx, callAs, 'executor_unavailable', 'unavailable', 'This environment has approval policies, and batch approvals are not available on this deployment. Nothing was run.');

    // an MCP client retrying the same call (after the approval link) finds its approval
    const codeHash = sha256Hex(code);
    const inputsHash = hashCanonical(inputs);
    const open = await approvals.findOpen(ctx.tenantId, ctx.environment.id, ctx.credentialKey, codeHash, inputsHash);
    if (open) {
      const v = await approvals.get(ctx.tenantId, open);
      if (v?.status === 'approved') return this.resumeHeld(ctx, open, { name: callAs.name, args: { resume: open } }, signal);
      if (v?.status === 'pending') return this.pending(ctx, v, callAs);
    }

    const ident = executor.identity ? await executor.identity() : null;
    if (!ident?.snapshots) return this.refuse(ctx, callAs, 'executor_unavailable', 'unavailable', 'Some writes of this script need a batch approval, and this script executor cannot suspend scripts (it needs executor 0.2.0 or later). Nothing was run.');

    // 2. the dry run, snapshotted at its first planned write
    const dry = await this.r.runOnce(executor, { ...ctx, batchPlan: true }, code, 'dry_run', inputs, callAs, signal, { probe: true, checkpoint: true });
    // no write: the dry run was the execute (B1); failed: its answer is the run's
    if (dry.status !== 'ok' || !dry.planned.length) return this.r.answeredByDryRun(dry);
    const needing = dry.planned.filter((p) => p.policy?.decision === 'approval');
    if (!needing.length) return null;
    const plan = { plan: this.r.planOf(ctx, dry.planned), ...(dry.policy ?? {}) };

    const dependent = dry.planned.find((p) => JSON.stringify(p.arguments).includes(PENDING_MARK));
    if (dependent) return this.refuse(ctx, callAs, 'script_rejected', 'script_error', `${dependent.tool} uses the result of an earlier write of this script. A batch approval covers writes whose arguments are known before any write runs; split the script (the first write, then the rest). Nothing changed.`, {}, plan);
    const ids = [...new Set(needing.flatMap((p) => p.policy?.policies ?? []))];
    const reqs = requirementsOf(sets.full, ids);
    const unsupported = approvals.unsupported(reqs);
    if (unsupported) return this.refuse(ctx, callAs, 'policy_denied', 'policy_denied', `${unsupported} Nothing was run.`, {}, plan);

    // `client` assurance only: the user confirms the plan in the MCP client (no suspension: the confirmed run executes)
    if (reqs.every((r) => r.assurance === 'client')) return this.clientApproval(executor, ctx, code, inputs, callAs, signal, confirmer, dry, ids);

    const cp = dry.checkpoint?.snapshot;
    if (!cp || !('snapshot' in cp)) {
      if (cp && 'tooLarge' in cp) return this.refuse(ctx, callAs, 'script_limit', 'limit_exceeded', `The script's state at its first write is ${(cp.bytes / 1048576).toFixed(1)} MiB, over the 8 MiB a suspended script may keep. Keep less in variables before the first write (filter or count while reading). Nothing changed.`, {}, plan);
      return this.refuse(ctx, callAs, 'executor_unavailable', 'unavailable', `The script could not be suspended at its first write${cp && 'failed' in cp ? ` (${cp.failed})` : ''}. Nothing changed.`, {}, plan);
    }

    // 3. seal, store, ask
    const sealedWrites: SealedWrite[] = dry.planned.map((p) => ({ tool: p.tool, argsHash: p.argsHash, arguments: p.arguments, approval: p.policy?.decision === 'approval' ? (p.policy.policies ?? []) : [] }));
    const now = this.d.now();
    const approvalId = newId();
    const binding: SuspensionBinding = {
      v: 1,
      approvalId,
      runId: dry.runId,
      tenantId: ctx.tenantId,
      envId: ctx.environment.id,
      codeHash,
      inputsHash,
      planHash: planHashOf(sealedWrites),
      credentialKey: ctx.credentialKey,
      principalId: principalId(ctx.principal),
      buildHash: ctx.bundle.build.hash,
      policyRev: { org: null, env: sets.full.hash },
      montyVersion: ident.montyVersion,
      executorVersion: ident.executorVersion,
      executorBinarySha256: ident.montyBinarySha256,
      exp: now + Math.min(...reqs.map((r) => r.ttlMs)),
    };
    const contract = ctx.contract === 2 ? 2 : 1;
    const { kekId, sealed } = sealSuspension(this.d.keyring, binding, { code, inputs, osPolicy: dry.checkpoint!.osPolicy, elapsedMs: dry.checkpoint!.atMs ?? dry.elapsedMs, contract, writes: sealedWrites, snapshot: Buffer.from(cp.snapshot) });
    const p = ctx.principal;
    const view = await approvals.create({
      tenantId: ctx.tenantId,
      serverId: ctx.server.id,
      environmentId: ctx.environment.id,
      approvalId,
      binding,
      kekId,
      sealed,
      snapshotBytes: cp.bytes,
      taskId: dry.taskId,
      dryRunId: dry.runId,
      requirements: reqs,
      plan: planItems(ctx, sealedWrites),
      writeCount: sealedWrites.length,
      requestedBy: { principalType: p.type, principalId: principalId(p), userId: principalUserId(p), name: p.name, credentialKey: ctx.credentialKey, client: ctx.client.name },
      ttlMs: binding.exp - now,
    });
    if (ctx.approvalLink) {
      ctx.approvalLink.url = approvals.link(view.id);
      ctx.approvalLink.message = `${ctx.client.name ?? 'An agent'} asks to make ${view.writeCount} change(s) in ${envLabel(ctx)}. Open the page to review and approve them.`;
    }
    return this.pending(ctx, view, callAs);
  }

  /** `client` assurance: the in-client confirmation of the whole plan (§9.7), then the confirmed run. */
  private async clientApproval(executor: Executor, ctx: RunContext, code: string, inputs: Record<string, unknown>, callAs: ScriptCallAs, signal: AbortSignal | undefined, confirmer: Confirmer | null, dry: RunOnce, ids: string[]): Promise<ScriptReply> {
    const listed = dry.planned.slice(0, 20).map((p) => `- ${p.method} ${p.path} (${p.tool})`).join('\n');
    const synthetic = { ...ctx.bundle.build.tools.find((t) => t.name === dry.planned[0]!.tool)!, name: 'run_script', title: `run a script with ${dry.planned.length} write(s)` };
    const planHash = planHashOf(dry.planned);
    const out = confirmer ? await confirmer.confirm({ tool: synthetic, args: { code_hash: sha256Hex(code), plan: planHash }, argsHash: planHash, message: `Approve this batch: ${ctx.client.name ?? 'this agent'} runs a script that makes ${dry.planned.length} change(s) in ${envLabel(ctx)}.\n${listed}` }) : ({ status: 'unsupported' } as const);
    if (out.status === 'pending') return { result: NO_RESULT, draft: errorDraft({ code: 'confirmation_required', message: 'Waiting for the user to approve the batch.' }), inputRequired: out.result };
    if (out.status !== 'approved') {
      const message = out.status === 'unsupported' ? 'The script\'s writes need the user\'s approval in the MCP client, and this client cannot ask; nothing was run.' : 'The user declined the batch; nothing changed.';
      const code_ = out.status === 'unsupported' ? 'confirmation_unsupported' : 'confirmation_declined';
      const r = await this.r.finishRejected(ctx, code, 'execute', 'confirm_declined', message, code_);
      return { result: r, draft: errorDraft({ code: code_, message, name: callAs.name, args: callAs.args, next: [] }, { data: { plan: this.r.planOf(ctx, dry.planned) } }) };
    }
    const writes: SealedWrite[] = dry.planned.map((p) => ({ tool: p.tool, argsHash: p.argsHash, arguments: p.arguments, approval: [] }));
    const batch: BatchRun = { approvalId: 'client', approved: new Set(ids), writes: [] };
    const plan = counts(writes);
    const run = await this.r.runOnce(executor, { ...ctx, approvedPlan: plan, batch }, code, 'execute', inputs, callAs, signal);
    return withBatch(run, batchReport(ctx, writes, batch, plan, null));
  }

  /** The `approval_pending` answer: the link, the plan, and the calls that follow. */
  pending(ctx: RunContext, v: ApprovalView, callAs: ScriptCallAs): ScriptReply {
    const link = this.d.approvals!.link(v.id);
    const approval = { approval_id: v.id, status: v.status, link, expires_at: new Date(v.expiresAt).toISOString(), writes: v.writeCount, assurance: v.assurance, policies: v.requirements.map((r) => ({ policy: r.name, approver: r.approver, message: r.message })) };
    const plan = v.plan.map((i) => ({ tool: i.tool, ...(i.target ? { target: i.target } : {}), method: i.method, path: i.path, args: i.arguments, count: i.count, reversible: i.reversible, ...(i.approval.length ? { approval: i.approval } : {}) }));
    const text = `${v.writeCount} write(s) need a batch approval; nothing changed yet. Give the user the link; once approved, call run_script(resume="${v.id}").`;
    const resume = { tool: callAs.name === 'run_script' ? callAs.name : 'run_script', args: { resume: v.id } };
    const next = [{ tool: APPROVAL_STATUS_TOOL, args: { approval_id: v.id } }, resume];
    const long = `${text}\nApproval link: ${link} (expires ${approval.expires_at}).`;
    const r = errorResult(long, null, 'approval_pending', { nextTools: [APPROVAL_STATUS_TOOL] });
    const result = withStructured(r, { approval, plan });
    return { result, draft: errorDraft({ code: 'approval_pending', message: long, text, name: callAs.name, args: callAs.args, retry: 'after_wait', next }, { data: { approval, plan }, write: true }) };
  }

  /** `run_script(resume=<approval_id>)`. */
  async resume(ctx: RunContext, id: string, callAs: ScriptCallAs, signal: AbortSignal | undefined): Promise<ScriptReply> {
    const release = await this.r.slot(ctx);
    if (!release) return this.refuse(ctx, callAs, 'executor_busy', 'unavailable', 'Too many scripts running for this credential; retry shortly.', { retry: 'after_wait', next: [{ tool: callAs.name, args: callAs.args }] });
    try {
      return await this.resumeHeld(ctx, id, callAs, signal);
    } finally {
      release();
      await this.d.tracker.flushHistory(ctx.taskId).catch(() => undefined);
    }
  }

  private async resumeHeld(ctx0: RunContext, id: string, callAs: ScriptCallAs, signal: AbortSignal | undefined): Promise<ScriptReply> {
    const approvals = this.d.approvals;
    const executor = this.d.executor();
    if (!approvals || !this.d.keyring) return this.refuse(ctx0, callAs, 'invalid_args', 'not_found', `No batch approval ${id} here.`);
    if (!executor || !this.d.healthy()) return this.refuse(ctx0, callAs, 'executor_unavailable', 'unavailable', 'Code mode is not available right now; the approved script was not resumed (it stays approved until it expires). Retry later.', { retry: 'after_wait', next: [{ tool: callAs.name, args: callAs.args }] });
    const peek = await approvals.peek(ctx0.tenantId, id, ctx0.credentialKey);
    if (!peek.ok) return this.refuse(ctx0, callAs, 'invalid_args', 'not_found', `No batch approval ${id} for this credential.`);
    const { view, row } = peek;
    // a one-call approval (a direct tool call) has no script to resume: the call itself is repeated
    const call = oneCall(view, row.binding);
    if (call) return this.refuse(ctx0, callAs, 'invalid_args', 'invalid_args', `Approval ${id} is for one call, not a script: call ${call.tool} again with the same arguments${view.status === 'pending' ? ' once it is approved' : ''}. Nothing was run.`, { next: [call] });
    if (view.status === 'pending') return this.pending(ctx0, view, callAs);
    if (view.status !== 'approved' || row.status !== 'approved') return this.refuse(ctx0, callAs, 'confirmation_declined', 'confirmation_declined', finalText(view, row.status, row.reason));
    const ctx: RunContext = { ...ctx0, taskId: row.task_id ?? ctx0.taskId };
    const refused = async (reason: string, v1: ErrorCode = 'policy_denied', code: EnvelopeErrorCode | ErrorCode = 'policy_denied'): Promise<ScriptReply> => {
      await approvals.finish(ctx.tenantId, row.id, 'refused', { reason });
      return this.refuse(ctx, callAs, v1, code, `${reason} The batch was not resumed; nothing changed. Run the script again for a new approval.`);
    };

    // version pins: a snapshot resumes only on the executor build that took it
    const stored = JSON.parse(row.binding) as SuspensionBinding;
    const ident = executor.identity ? await executor.identity() : null;
    if (!ident?.snapshots || ident.montyVersion !== stored.montyVersion || ident.executorVersion !== stored.executorVersion || ident.montyBinarySha256 !== stored.executorBinarySha256) return refused('The script executor changed since the script was suspended (version pin).', 'executor_unavailable', 'unavailable');
    // the binding of now: this credential, this environment, the approved plan, these versions (any difference: no open)
    const binding: SuspensionBinding = { ...stored, approvalId: id, tenantId: ctx.tenantId, envId: ctx.environment.id, credentialKey: ctx.credentialKey, principalId: principalId(ctx.principal), planHash: view.planHash, codeHash: row.code_hash, inputsHash: row.inputs_hash, montyVersion: ident.montyVersion, executorVersion: ident.executorVersion, executorBinarySha256: ident.montyBinarySha256, exp: Number(row.expires_at) };
    if (binding.exp <= this.d.now()) return refused('The approval expired.', 'confirmation_declined', 'confirmation_declined');
    let payload;
    try {
      payload = openSuspension(this.d.keyring, row.kek_id, Buffer.from(row.sealed), binding);
    } catch (err) {
      return refused(err instanceof SuspensionSealError ? `The suspended script could not be opened: ${err.message}.` : 'The suspended script could not be opened.');
    }
    if (sha256Hex(payload.code) !== row.code_hash || planHashOf(payload.writes) !== view.planHash) return refused('The suspended script does not match its approval.');
    const denied = await this.r.scriptPolicy(ctx, payload.code, 'execute');
    if (denied) return refused(denied.text);
    if (!(await approvals.claim(ctx.tenantId, row.id, ctx.credentialKey))) {
      const again = await approvals.get(ctx.tenantId, id);
      return this.refuse(ctx, callAs, 'confirmation_declined', 'confirmation_declined', again ? finalText(again, again.suspension.status, again.suspension.reason) : 'The batch can no longer be resumed.');
    }

    // the plan against the policies of now (a new hard forbid, a changed build or another approval policy refuses it)
    const approved = new Set(view.policyIds);
    const checkCtx: RunContext = { ...ctx, via: 'script', mode: 'code', dryRun: false, batch: { approvalId: id, approved, writes: [] } };
    const seen = new Set<string>();
    for (const w of payload.writes) {
      if (seen.has(`${w.tool}|${w.argsHash}`)) continue;
      seen.add(`${w.tool}|${w.argsHash}`);
      if (!ctx.bundle.build.tools.some((t) => t.name === w.tool)) return refused(`${w.tool} is no longer a tool of this server (the build changed).`);
      const out = await this.d.pipeline.invoke(checkCtx, w.tool, w.arguments, { policyOnly: true });
      if (!out.ok) return refused(`The plan was checked again: ${w.tool}: ${out.error?.message ?? out.draft.error?.message ?? 'refused'}`);
    }

    // 4. the run, from the first write, with exactly the approved writes
    const batch: BatchRun = { approvalId: id, approved, writes: [] };
    const plan = counts(payload.writes);
    const run = await this.r.runOnce(executor, { ...ctx, approvedPlan: plan, batch }, payload.code, 'execute', payload.inputs, callAs, signal, { resume: { snapshot: payload.snapshot, osPolicy: payload.osPolicy, elapsedMs: payload.elapsedMs } });
    await approvals.finish(ctx.tenantId, row.id, batch.deviated ? 'deviated' : 'resumed', { runId: run.runId, ...(batch.deviated ? { reason: batch.deviated.reason } : {}) });
    return withBatch(run, batchReport(ctx, payload.writes, batch, plan, id));
  }

  /** `neurouter_approval_status`. */
  async status(ctx: RunContext, args: Record<string, unknown>): Promise<ScriptReply> {
    const id = typeof args.approval_id === 'string' ? args.approval_id : '';
    const callAs = { name: APPROVAL_STATUS_TOOL, args };
    const peek = id && this.d.approvals ? await this.d.approvals.peek(ctx.tenantId, id, ctx.credentialKey) : null;
    if (!peek?.ok) return this.refuse(ctx, callAs, 'invalid_args', 'not_found', `No batch approval ${id || '(no approval_id)'} for this credential.`);
    const { view, row } = peek;
    const data = { approval_id: view.id, status: view.status, script: row.status, link: this.d.approvals!.link(view.id), expires_at: new Date(view.expiresAt).toISOString(), writes: view.writeCount, approvals: view.decisions.filter((x) => x.decision === 'approve').length, quorum: view.quorum, ...(row.reason ? { reason: row.reason } : {}) };
    const ready = view.status === 'approved' && row.status === 'approved';
    const call = oneCall(view, row.binding);
    const go = call ? { tool: call.tool, args: call.args } : { tool: 'run_script', args: { resume: view.id } };
    const hint = ready ? (call ? `Approved: make the call now, with the same arguments (${call.tool}).` : `Approved: resume it with run_script(resume="${view.id}").`) : view.status === 'pending' ? 'Still waiting for the approver; nothing changed yet.' : finalText(view, row.status, row.reason);
    const next = ready ? [go] : view.status === 'pending' ? [{ tool: APPROVAL_STATUS_TOOL, args: { approval_id: view.id } }] : [];
    return { result: v1Result(`${hint}\n${JSON.stringify(data)}`, data), draft: okDraft({ ...data, next }, { hint }) };
  }
}

/** The call a one-call approval covers (docs/approvals.md), or null for a batch (a suspended script). */
function oneCall(v: ApprovalView, binding: unknown): { tool: string; args: Record<string, unknown> } | null {
  const b = (typeof binding === 'string' ? JSON.parse(binding) : binding) as Partial<SuspensionBinding> | null;
  if (b?.kind !== 'call') return null;
  const item = v.plan[0];
  return item ? { tool: item.tool, args: item.arguments } : null;
}

function finalText(v: ApprovalView, script: string, reason: string | null): string {
  if (v.status === 'declined') return `The batch approval was declined${reason ? ` (${reason})` : ''}; nothing changed.`;
  if (v.status === 'expired' || script === 'expired') return 'The batch approval expired before the script was resumed; nothing changed. Run the script again for a new approval.';
  if (script === 'resumed' || script === 'deviated') return `This batch was already resumed${v.suspension.resumedRunId ? ` (script run ${v.suspension.resumedRunId})` : ''}; an approval runs once.`;
  if (script === 'refused') return `The batch was refused when it was resumed${reason ? `: ${reason}` : ''}.`;
  return `The batch approval is ${v.status}.`;
}

/** The approval page's view of the plan: identical writes merged with their count. */
export function planItems(ctx: RunContext, writes: readonly SealedWrite[]): ApprovalPlanItem[] {
  const out: ApprovalPlanItem[] = [];
  const at = new Map<string, ApprovalPlanItem>();
  for (const w of writes) {
    const key = `${w.tool}|${w.argsHash}`;
    const hit = at.get(key);
    if (hit) {
      hit.count++;
      continue;
    }
    const t = ctx.bundle.build.tools.find((x) => x.name === w.tool);
    const p = t ? writePlan(t, w.arguments, ctx.bundle.build.tools) : null;
    const item: ApprovalPlanItem = { n: out.length + 1, tool: w.tool, method: p?.method ?? '', path: p?.path ?? '', ...(p?.target ? { target: p.target } : {}), ...(p?.effect ? { effect: p.effect } : {}), reversible: p?.reversible ?? false, arguments: w.arguments, count: 1, approval: w.approval };
    at.set(key, item);
    out.push(item);
  }
  return out;
}

export interface BatchReport {
  approval_id: string | null;
  done: Array<{ tool: string; args: Record<string, unknown> }>;
  failed: Array<{ tool: string; args: Record<string, unknown>; error: string }>;
  not_run: Array<{ tool: string; args: Record<string, unknown> }>;
  /** Writes outside the approved plan were refused (the script went on or stopped; see the result). */
  deviated?: string;
  /** Reversible writes this batch made: undoing them is a new batch with its own approval, never automatic. */
  undo?: { note: string; writes: Array<{ tool: string; target?: string; args: Record<string, unknown> }> };
}

/** What a batch did: `done`, `failed` and `not_run` (approved writes the script did not reach). Never "all or nothing". */
export function batchReport(ctx: RunContext, writes: readonly SealedWrite[], batch: BatchRun, left: ReadonlyMap<string, number>, approvalId: string | null): BatchReport {
  const done = batch.writes.filter((w) => w.ok).map((w) => ({ tool: w.tool, args: w.arguments }));
  const failed = batch.writes.filter((w) => !w.ok).map((w) => ({ tool: w.tool, args: w.arguments, error: w.error ?? 'failed' }));
  const remaining = new Map(left);
  const notRun: BatchReport['not_run'] = [];
  for (const w of writes) {
    const k = `${w.tool}|${w.argsHash}`;
    const n = remaining.get(k) ?? 0;
    if (n > 0) {
      notRun.push({ tool: w.tool, args: w.arguments });
      remaining.set(k, n - 1);
    }
  }
  const tools = ctx.bundle.build.tools;
  const undoable = batch.writes
    .filter((w) => w.ok)
    .map((w) => {
      const t = tools.find((x) => x.name === w.tool);
      const p = t ? writePlan(t, w.arguments, tools) : null;
      return p?.reversible ? { tool: w.tool, ...(p.target ? { target: p.target } : {}), args: w.arguments } : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  return {
    approval_id: approvalId,
    done,
    failed,
    not_run: notRun,
    ...(batch.deviated ? { deviated: batch.deviated.reason } : {}),
    ...(undoable.length ? { undo: { note: 'Suggested only: to undo these writes, write a script that reverses them. It is a new batch, needs its own approval, and nothing runs automatically.', writes: undoable } } : {}),
  };
}

/** The run's answer with its batch report (`data.batch`; contract 1: `structuredContent.batch`). */
function withBatch(run: RunOnce, batch: BatchReport): ScriptReply {
  const draft = { ...run.draft };
  if (draft.ok) draft.data = { result: draft.data, batch };
  else draft.data = { ...(draft.data && typeof draft.data === 'object' && !Array.isArray(draft.data) ? (draft.data as Record<string, unknown>) : {}), batch };
  const result = withStructured(run.result, { batch });
  return { result, draft };
}
