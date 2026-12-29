import { randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import { generateOpsStub, generateOpsStubV2, libProblem, generateStubs, NR_HOST_STUBS, pyArgMap, pyCallText, pyNameMap, scriptApi, scriptCommonTypeStubs, scriptErrorType, scriptPrelude, shapeResponse, fitJsonChars, cutJsonText } from '@neurouter/compiler';
import type { Executor, HostCallResult, RunCheckpoint, RunResult } from '@neurouter/executor';
import { META_CALL_ID, META_PLANNED_CHANGES, META_RESULT_HANDLE, META_TASK_ID, META_TRUNCATED, opsMcpName, READ_RESULT, SCRIPT_BUILTIN_ALTERNATIVES, SCRIPT_RESULT_CHARS, scriptBuiltinsLine, type ErrorCode, type ScriptStatus, type ToolDef } from '@neurouter/shared';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { Redactor } from '../../kernel/audit/redact.js';
import type { MainDB } from '../../kernel/db/schema.js';
import { sha256Hex } from '../../kernel/lib/crypto.js';
import { newId } from '../../kernel/lib/ids.js';
import { toJsonColumn } from '../../kernel/lib/json.js';
import type { Metrics } from '../../kernel/observability/metrics.js';
import type { ResultPages } from '../shaping/result-pages.js';
import type { TaskTracker } from '../tasks/tracker.js';
import type { RunCall, RunContext } from '../pipeline/context.js';
import { errorResult } from '../pipeline/errors.js';
import type { QuotaEnforcer } from '../../kernel/quotas/quotas.js';
import type { TenantRef } from '../../kernel/tenancy/types.js';
import { errorDraft, okDraft, type ArgIssue, type Draft, type ErrorSpec } from '../envelope/draft.js';
import { errorInfoFor } from '../envelope/render.js';
import { closestNames } from '../envelope/relations.js';
import type { Call, EnvelopeErrorCode, ErrorInfo, Truncated } from '../envelope/types.js';
import { NO_RESULT, v1Result } from '../envelope/v1.js';
import { envLabel, killSwitchFor, resolveVisibleTool, writeEnabled, type Confirmer, type InvokeOptions, type McpToolResult, type Pipeline, type PlannedChange, type ToolOutcome } from '../pipeline/pipeline.js';
import { POLICY_ERROR_MESSAGE, type PolicyTrailExtra } from '../pipeline/cedar.js';
import type { PriorCall } from '../pipeline/cedar-request.js';
import { NR_POLICY_ERROR } from '@neurouter/shared/policy';
import type { OpsTools } from '../ops/ops.js';
import { opFor, reportEnabled } from '../ops/ops.js';
import { validateScript } from './validate.js';
import { writePlan, type ConfirmTokens } from '../pipeline/confirm-token.js';
import { CursorError, isNeurouterCursor, type CursorCodec, type CursorPayload } from '../paging/cursor.js';
import { exampleArgs } from '../envelope/relations.js';
import { boundArgs, itemsOf, pagingPlan, splitArgs, type PagingPlan } from '../paging/plan.js';
import { fieldsHint, limitCheck, projectChecked } from '../paging/fit.js';
import { wrapScript } from './wrap.js';
import { TIME_ITEMS_PER_RUN, TIME_OPS, TimeArgError, timeCall, timeCost, type TimeOp } from './time.js';
import type { ApprovalsService } from '../../kernel/approvals/service.js';
import type { Keyring } from '../../kernel/secrets/keyring.js';
import { BatchApprovals, PENDING_MARK } from '../approvals/batch.js';
import { apiLabel } from '../mcp/label.js';
import { DEFAULT_RATE_LIMIT_WAIT_SEC, newPaceBudget, type PaceBudget } from '../rate-limit/pacer.js';

/** A contract-2 run_script value cut to the agent budget (B3). */
interface AgentCut {
  value: unknown;
  truncated: Truncated;
  hint: string;
}

/** Ops helpers forwarded to the host (parallel / days_since / now run inside the executor; the time helpers are answered by `ScriptRunner`). */
export const SCRIPT_OPS = ['log_decision', 'report_unmet_need', 'report_issue'] as const;

export const RUN_SCRIPT_DEFINITION = {
  name: 'run_script',
  title: 'Run a Python script against the API',
  description:
    'Run a short Python script that calls API tools as functions (e.g. <namespace>.<function>(arg=...)) and returns a JSON-serializable value with `return`. No imports, no files, no network: only the tool functions, built-ins (len, sorted, isinstance, type, iter/next, …; no map/filter/getattr) and ops.* helpers. Tool results are whole dicts/lists inside scripts (no maxItems/maxBytes cuts); the script result limit applies to what you return. Use mode="dry_run" to see planned writes without executing them. Get function signatures from search_tools.',
  inputSchema: {
    type: 'object',
    properties: {
      code: { type: 'string', minLength: 1, maxLength: 16384 },
      mode: { type: 'string', enum: ['dry_run', 'execute'], default: 'execute' },
      inputs: { type: 'object', description: 'Values bound as global variables', default: {} },
    },
    required: ['code'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

export interface RunScriptDeps {
  db: Kysely<MainDB>;
  executor: () => Executor | null;
  pipeline: Pipeline;
  ops: OpsTools;
  tracker: TaskTracker;
  audit: AuditRecorder;
  pages: ResultPages;
  metrics?: Metrics;
  now: () => number;
  log: { warn: (o: object, m: string) => void };
  /** Is the executor healthy right now (cached by the health loop)? */
  healthy: () => boolean;
  /** contract 2: confirm tokens for scripts with destructive calls outside prod (D5) */
  confirms?: ConfirmTokens;
  /** contract 2: page cursors (`fn.page()` / `Result.next()` / `fn.pages()`), the P2 codec */
  cursors?: CursorCodec;
  /** the tenant's redaction rules: secrets in the stored script code (`script_runs.code`) are redacted like audit params */
  redactor?: () => Promise<Redactor>;
  /** Quota hook (`extensions.quotas`, spec §6.2): `script_start` is checked before a script runs. Absent = no check. */
  quotas?: QuotaEnforcer;
  tenantRef?: (tenantId: string) => Promise<TenantRef | null>;
  /** Batch approvals (docs/approvals.md): the approvals store and the keyring that seals suspended scripts. Absent: no approval flow. */
  approvals?: ApprovalsService;
  keyring?: Keyring;
}

/** What contract-2 code mode is given per run: module stubs, the prelude and the type-check declarations. */
interface ScriptSurface {
  stubs: Record<string, string>;
  prelude?: string;
  typeStubs?: string;
  opsFunctions: string[];
}

interface Phase {
  name: 'validate' | 'type_check' | 'execute';
  status: 'ok' | 'failed' | 'skipped';
  durationMs: number;
}

const MAX_CONCURRENT_PER_PRINCIPAL = 2;

/** A tool error raised into a script (by its `str(e)`), for the run's error when the script does not catch it. */
interface InnerError {
  info: ErrorInfo;
  plan?: unknown;
}

/** Contract 2: the error object `ops.error(e)` returns inside a script (next calls as `{fn, args}` with Python names). */
interface ScriptErrorObject {
  code: EnvelopeErrorCode;
  message: string;
  retry: ErrorInfo['retry'];
  retry_after_ms?: number;
  next: Array<{ fn: string; args: Record<string, unknown> }>;
  fields?: ErrorInfo['fields'];
  closest?: string[];
  upstream?: ErrorInfo['upstream'];
  error_id?: string;
  plan?: unknown;
}

/** A JSON value as a Python literal. */
function pyLiteral(v: unknown): string {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(pyLiteral).join(', ')}]`;
  return `{${Object.entries(v as Record<string, unknown>).map(([k, x]) => `${JSON.stringify(k)}: ${pyLiteral(x)}`).join(', ')}}`;
}

/** An API tool call as the `run_script` call that makes it (next calls inside code mode). */
function asScriptCall(call: Call, tools: ToolDef[], snake = false): Call {
  const t = tools.find((x) => x.name === call.tool);
  if (!t) return call;
  const inv = pyNameMap(t, { snake });
  const kw = Object.entries(call.args).map(([k, v]) => `${inv[k] ?? k}=${pyLiteral(v)}`).join(', ');
  return { tool: 'run_script', args: { code: `return ${t.pyName}(${kw})` } };
}

/** Contract 2: an envelope error as the script sees it (`ops.error(e)`, `str(e)`): next calls in Python form. */
function scriptErrorObject(info: ErrorInfo, tools: ToolDef[], plan: unknown): { error: ScriptErrorObject; text: string } {
  const next = info.next.map((c) => {
    const t = tools.find((x) => x.name === c.tool);
    if (!t) return { fn: c.tool, args: c.args };
    const names = pyNameMap(t, { snake: true });
    return { fn: t.pyName, args: Object.fromEntries(Object.entries(c.args).map(([k, v]) => [names[k] ?? k, v])) };
  });
  const firstTool = info.next[0] ? tools.find((x) => x.name === info.next[0]!.tool) : undefined;
  const nextText = info.next[0] ? (firstTool ? pyCallText(firstTool, info.next[0].args) : `${info.next[0].tool}(${JSON.stringify(info.next[0].args)})`) : '';
  const fields = info.fields?.map((f) => {
    const t = info.next[0] ? tools.find((x) => x.name === info.next[0]!.tool) : undefined;
    const py = t ? pyNameMap(t, { snake: true })[f.field] : undefined;
    return py ? { ...f, field: py } : f;
  });
  const error: ScriptErrorObject = {
    code: info.code,
    message: info.message,
    retry: info.retry,
    ...(info.retry_after_ms !== undefined ? { retry_after_ms: info.retry_after_ms } : {}),
    next,
    ...(fields?.length ? { fields } : {}),
    ...(info.closest?.length ? { closest: info.closest } : {}),
    ...(info.upstream ? { upstream: info.upstream } : {}),
    ...(info.error_id ? { error_id: info.error_id } : {}),
    ...(plan !== undefined ? { plan } : {}),
  };
  const head = `${info.code}: ${info.message}`;
  return { error, text: nextText && head.length + nextText.length < 380 ? `${head} Next: ${nextText}` : head };
}

export interface ScriptReply {
  result: McpToolResult;
  draft: Draft;
  inputRequired?: unknown;
}

/** How a script run is addressed in next calls (run_script itself, or the composite tool that wraps it). */
export interface ScriptCallAs {
  name: string;
  args: Record<string, unknown>;
}
const QUEUE_WAIT_MS = 5000;

/** Allowed functions for the principal: visible tools ∩ static ACL (steps 1–4 of §9.6, evaluated per tool). */
export function allowedTools(ctx: RunContext): ToolDef[] {
  return ctx.bundle.build.tools.filter((t) => {
    if (t.kind === 'composite' || !resolveVisibleTool(ctx, t.name)) return false;
    if (!ctx.principal.scopes.includes('tools:read')) return false;
    if (killSwitchFor(ctx, t, t.risk.write ? ['all', 'writes', 'code_mode'] : ['all', 'code_mode'])) return false;
    if (t.risk.write && (!ctx.principal.scopes.includes('tools:write') || !writeEnabled(ctx, t))) return false;
    return true;
  });
}

/**
 * Why a visible tool is not a function of this principal's scripts (B4, 0.5.1): a write without the `tools:write` scope,
 * writes off, or a kill switch. Null when it is callable (or not visible at all: unknown, as everywhere).
 */
export function scriptBlockReason(ctx: RunContext, t: ToolDef): { code: 'forbidden' | 'writes_disabled'; text: string } | null {
  if (t.kind === 'composite' || !resolveVisibleTool(ctx, t.name)) return null;
  const fn = t.pyName;
  if (!ctx.principal.scopes.includes('tools:read')) return { code: 'forbidden', text: `${fn} is not callable: this credential lacks the tools:read scope; nothing was called.` };
  if (killSwitchFor(ctx, t, t.risk.write ? ['all', 'writes', 'code_mode'] : ['all', 'code_mode'])) return { code: 'forbidden', text: `${fn} is disabled by the operator; nothing was called.` };
  if (t.risk.write && !ctx.principal.scopes.includes('tools:write')) return { code: 'forbidden', text: `${fn} changes data and this credential lacks the tools:write scope; nothing was called.` };
  if (t.risk.write && !writeEnabled(ctx, t)) return { code: 'writes_disabled', text: `${fn} changes data and writes are off in the ${ctx.environment.slug} environment; nothing was called.` };
  return null;
}

/** A call of a real tool of this server for the run_script example: spec/overlay example args, else placeholders. */
export function exampleCall(tools: ToolDef[]): string | null {
  const t = tools.find((x) => !x.risk.write && x.examples.length) ?? tools.find((x) => !x.risk.write) ?? tools[0];
  if (!t) return null;
  const props = (t.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const req = Array.isArray(t.inputSchema.required) ? (t.inputSchema.required as string[]) : [];
  const ex = t.examples[0]?.arguments ?? {};
  const py = (v: unknown): string => (v === null ? 'None' : v === true ? 'True' : v === false ? 'False' : typeof v === 'string' ? JSON.stringify(v) : typeof v === 'number' ? String(v) : '...');
  const placeholder = (p: Record<string, unknown> | undefined): string => (Array.isArray(p?.enum) && p.enum.length ? py(p.enum[0]) : p?.type === 'integer' || p?.type === 'number' ? '1' : p?.type === 'boolean' ? 'True' : '"..."');
  const map = pyArgMap(t);
  const inv = Object.fromEntries(Object.entries(map).map(([k, v]) => [v, k]));
  const args = req.slice(0, 4).map((a) => `${inv[a] ?? a}=${a in ex ? py(ex[a]) : placeholder(props[a])}`);
  return `${t.pyName}(${args.join(', ')})`;
}

/**
 * The run_script entry for this principal: the example names a real function of the server, and the
 * annotations say what a script can do here (writes possible → not read-only; destructive when any
 * callable tool is destructive).
 */
export function runScriptEntry(ctx: RunContext, approvals = false): Omit<typeof RUN_SCRIPT_DEFINITION, 'inputSchema'> & { inputSchema: Record<string, unknown> } & { annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean } } {
  const tools = allowedTools(ctx);
  const call = exampleCall(tools);
  const writes = tools.some((t) => t.risk.write);
  const description = ctx.contract === 2 ? runScriptDescriptionV2(ctx, tools) : call ? RUN_SCRIPT_DEFINITION.description.replace('(e.g. <namespace>.<function>(arg=...))', `(e.g. ${call})`) : RUN_SCRIPT_DEFINITION.description;
  const destructive = tools.some((t) => t.risk.write && t.risk.destructive);
  // contract 2 outside prod (D5): scripts with destructive calls run with the confirm token of their dry run
  const confirm = ctx.contract === 2 && destructive && ctx.bundle.environment.writes.confirm === 'none';
  let inputSchema: Record<string, unknown> = confirm ? { ...RUN_SCRIPT_DEFINITION.inputSchema, properties: { ...RUN_SCRIPT_DEFINITION.inputSchema.properties, confirm: { type: 'string', description: 'The token from the dry run (data.next / error.next) when the script makes destructive changes.' } } } : RUN_SCRIPT_DEFINITION.inputSchema;
  // batch approvals (docs/approvals.md): a script whose writes need an approval is suspended; `resume` runs it once approved
  if (approvals) {
    const s = inputSchema as typeof RUN_SCRIPT_DEFINITION.inputSchema;
    inputSchema = { ...s, properties: { ...s.properties, resume: { type: 'string', description: 'The approval_id of an approved batch: resumes the suspended script (no code needed).' } }, required: [] };
  }
  return { ...RUN_SCRIPT_DEFINITION, description, inputSchema, annotations: { readOnlyHint: !writes, destructiveHint: destructive, idempotentHint: false, openWorldHint: true } };
}

/** Whether `run_script` is available to this principal (§9.3). */
export function codeModeAvailable(ctx: RunContext, healthy: boolean): boolean {
  const b = ctx.bundle;
  return b.codeModeEnabled && b.environment.codeMode && healthy && ctx.principal.scopes.includes('code:run') && !killSwitchFor(ctx, null, ['code_mode', 'all']) && b.server.exposure.mode !== 'tools';
}

/**
 * `run_script` (§10.2): admission → task → validate (recipe cache) → per-principal stubs → executor
 * run with host calls through the same pipeline (`via: 'script'`) → result (truncated with a handle) →
 * `script_runs` row + one `script_run` audit row (+ one `tool_call` row per inner call).
 * Prod with writes: automatic dry run, one elicitation with the planned changes, then an execute run
 * bound to the approved plan (§9.7).
 */
export class ScriptRunner {
  private readonly validated = new Map<string, ReturnType<typeof validateScript>>();
  private readonly running = new Map<string, number>();
  private readonly stubCache = new Map<string, ScriptSurface>();

  private readonly batches: BatchApprovals;

  constructor(private readonly d: RunScriptDeps) {
    this.batches = new BatchApprovals(d, {
      runOnce: (...a) => this.runOnce(...a),
      answeredByDryRun: (dry) => this.answeredByDryRun(dry),
      scriptPolicy: (ctx, code, mode) => this.scriptPolicy(ctx, code, mode),
      planOf: (ctx, planned) => this.planOf(ctx, planned),
      finishRejected: (ctx, code, mode, status, message, errorCode) => this.finishRejected(ctx, code, mode, status, message, errorCode),
      slot: (ctx) => this.slot(ctx),
    });
  }

  /** A per-principal run slot (≤ 2 at once, wait ≤ 5 s); null when none freed up. Release it when done. */
  private async slot(ctx: RunContext): Promise<(() => void) | null> {
    const key = ctx.credentialKey;
    const deadline = this.d.now() + QUEUE_WAIT_MS;
    while ((this.running.get(key) ?? 0) >= MAX_CONCURRENT_PER_PRINCIPAL) {
      if (this.d.now() > deadline) return null;
      await new Promise((r) => setTimeout(r, 50));
    }
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
    return () => this.running.set(key, (this.running.get(key) ?? 1) - 1);
  }

  /** `neurouter_approval_status` (docs/approvals.md): the state of a batch approval, and the call that resumes it. */
  approvalStatus(ctx: RunContext, args: Record<string, unknown>): Promise<ScriptReply> {
    return this.batches.status(ctx, args);
  }

  async run(ctx: RunContext, args: Record<string, unknown>, confirmer: Confirmer | null, signal?: AbortSignal, opts: { allowWithoutScope?: boolean; callAs?: ScriptCallAs } = {}): Promise<ScriptReply> {
    const code = typeof args.code === 'string' ? args.code : '';
    const mode = args.mode === 'dry_run' ? 'dry_run' : 'execute';
    const inputs = args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs) ? (args.inputs as Record<string, unknown>) : {};
    const callAs = opts.callAs ?? { name: 'run_script', args };
    const resumeId = !opts.callAs && typeof args.resume === 'string' && args.resume ? args.resume : null;
    const early = (message: string, code_: 'script_rejected' | 'executor_unavailable' | 'executor_busy' | 'quota_exceeded' | 'policy_denied', spec: Partial<ErrorSpec> = {}, extra: { retryAfterMs?: number } = {}): ScriptReply => ({
      result: errorResult(message, null, code_, extra),
      draft: errorDraft({ code: code_, message, name: callAs.name, args: callAs.args, next: [], ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}), ...spec }),
    });
    if (resumeId) return this.batches.resume(ctx, resumeId, callAs, signal);
    if (!code) return early('run_script needs `code`', 'script_rejected', { code: 'invalid_args', text: 'run_script needs `code` (a Python script); nothing was run.', issues: [{ path: '', keyword: 'required', params: { missingProperty: 'code' }, message: 'required' }] });
    if (Buffer.byteLength(code, 'utf8') > 16 * 1024) return early('Script larger than 16 KiB', 'script_rejected', { code: 'too_large', text: 'The script is larger than 16 KiB; nothing was run.' });
    const executor = this.d.executor();
    if (!executor || !(opts.allowWithoutScope ? this.d.healthy() && ctx.bundle.codeModeEnabled && !killSwitchFor(ctx, null, ['code_mode', 'all']) : codeModeAvailable(ctx, this.d.healthy()))) return early('Code mode is not available in this environment.', 'executor_unavailable', { text: 'Code mode is not available in this environment; call the API tools directly. Nothing was run.' });

    // `Action::"scripts/run"` (§8.4): once per run_script call, before quotas and before anything runs. A composite
    // is a tool (its own call is checked at dispatch, S1), so its script is not a script run here.
    if (!opts.callAs) {
      const denied = await this.scriptPolicy(ctx, code, mode);
      if (denied) return early(denied.text, 'policy_denied', { text: denied.text, next: [] });
    }

    // quotas (extensions.quotas, spec §6.2): `script_start`, before anything runs; a denial is a `quota_exceeded`
    // tool error like the pipeline's `tool_call` denial (nothing was run)
    if (this.d.quotas) {
      const tenant = ctx.tenant ?? (await this.d.tenantRef?.(ctx.tenantId)) ?? null;
      const q = tenant ? await this.d.quotas.check(tenant, { kind: 'script_start' }) : null;
      if (q && !q.allowed) {
        const secs = q.retryAfterMs !== undefined ? Math.max(1, Math.ceil(q.retryAfterMs / 1000)) : null;
        const message = `${q.message}${q.upgradeUrl ? ` See ${q.upgradeUrl}` : ''}`;
        return early(message, 'quota_exceeded', { text: `${message} The script was not run.${secs !== null ? ` Retry after ${secs}s.` : ''}`, retry: secs !== null ? 'after_wait' : 'no', next: [] }, q.retryAfterMs !== undefined ? { retryAfterMs: q.retryAfterMs } : {});
      }
    }

    // per-principal concurrency (≤ 2), wait ≤ 5 s
    const key = ctx.credentialKey;
    const deadline = this.d.now() + QUEUE_WAIT_MS;
    while ((this.running.get(key) ?? 0) >= MAX_CONCURRENT_PER_PRINCIPAL) {
      if (this.d.now() > deadline) return early('Too many scripts running for this credential; retry shortly.', 'executor_busy', { next: [{ tool: callAs.name, args: callAs.args }] }, { retryAfterMs: 2000 });
      await new Promise((r) => setTimeout(r, 50));
    }
    this.running.set(key, (this.running.get(key) ?? 0) + 1);
    try {
      // contract 2 outside prod (D5): a script whose dry run plans destructive calls runs only with a confirm token
      // for exactly that plan; the token round is the dry run's answer
      // batch approvals (docs/approvals.md): writes an approval policy matches suspend the script at its first write
      if (!opts.callAs && mode === 'execute') {
        const batch = await this.batches.gate(executor, ctx, code, inputs, callAs, signal, confirmer);
        if (batch) return batch;
      }
      const gated = await this.tokenGate(executor, ctx, code, mode, inputs, args, callAs, signal);
      if (gated) return gated;
      // writes that need confirmation (prod, or confirm set elsewhere): dry run first, then elicit once with the plan (§9.7)
      const confirmMode = ctx.bundle.environment.writes.confirm;
      const confirmWrites = ctx.bundle.environment.writes.enabled && confirmMode !== 'none';
      if (mode === 'execute' && confirmWrites) {
        const dry = await this.runOnce(executor, ctx, code, 'dry_run', inputs, callAs, signal);
        if (dry.status !== 'ok') return this.answeredByDryRun(dry);
        if (dry.planned.length) {
          const listed = dry.planned.slice(0, 20).map((p) => `- ${p.method} ${p.path} (${p.tool})`).join('\n');
          const synthetic: ToolDef = { ...ctx.bundle.build.tools.find((t) => t.name === dry.planned[0]!.tool)!, name: 'run_script', title: `run a script with ${dry.planned.length} write(s)` };
          const planHash = sha256Hex(JSON.stringify(dry.planned.map((p) => `${p.tool}|${p.argsHash}`)));
          const out = confirmer ? await confirmer.confirm({ tool: synthetic, args: { code_hash: sha256Hex(code), plan: planHash }, argsHash: planHash, message: `Allow ${ctx.client.name ?? 'this agent'} to run a script that makes ${dry.planned.length} change(s) in ${envLabel(ctx)}?\n${listed}` }) : ({ status: 'unsupported' } as const);
          if (out.status === 'pending') return { result: NO_RESULT, draft: errorDraft({ code: 'confirmation_required', message: 'Waiting for the user to confirm.' }), inputRequired: out.result };
          if (out.status !== 'approved') {
            const where = envLabel(ctx);
            if (out.status === 'unsupported' && confirmMode === 'elicit') {
              // elicit: the dry run already ran; return its plan (nothing was executed) for the user to review
              const planned = dry.planned.map((p) => ({ tool: p.tool, method: p.method, path: p.path, arguments: p.arguments }));
              const r = await this.finishRejected(ctx, code, 'execute', 'confirm_declined', `Not executed: this client cannot ask the user to confirm writes in ${where}. The dry run planned ${planned.length} change(s), none made:\n${listed}\nShow them to the user; they can approve the script from a client with MCP elicitation support.`, 'confirmation_unsupported');
              const report = ctx.contract === 2 && ctx.bundle.server.opsTools.end_task ? [{ tool: 'neurouter_report', args: { kind: 'blocked', text: `needs approval for a script with ${planned.length} change(s) in ${where}` } }] : [];
              const draft = errorDraft({ code: 'confirmation_unsupported', message: '', text: `The script makes ${planned.length} change(s) that need your user's approval in ${where}, and this client cannot ask; nothing changed. Show data.plan to the user.`, name: callAs.name, args: callAs.args, next: report }, { write: true, data: { plan: this.planOf(ctx, dry.planned), ...(dry.policy ?? {}) } });
              return { result: { ...r, _meta: { ...(r._meta ?? {}), [META_PLANNED_CHANGES]: planned } }, draft };
            }
            const message = out.status === 'unsupported' ? `This client cannot ask the user to confirm writes in ${where}; the script was not run.` : 'The user declined the planned changes.';
            const r = await this.finishRejected(ctx, code, 'execute', 'confirm_declined', message, out.status === 'unsupported' ? 'confirmation_unsupported' : 'confirmation_declined');
            return { result: r, draft: errorDraft({ code: out.status === 'unsupported' ? 'confirmation_unsupported' : 'confirmation_declined', message: `${message} Nothing changed.`, name: callAs.name, args: callAs.args, next: [] }) };
          }
          const run = await this.runOnce(executor, { ...ctx, approvedPlan: approvedCounts(dry.planned) }, code, 'execute', inputs, callAs, signal);
          return { result: run.result, draft: run.draft };
        }
      }
      const run = await this.runOnce(executor, ctx, code, mode, inputs, callAs, signal);
      return mode === 'dry_run' ? this.answeredByDryRun(run) : { result: run.result, draft: run.draft };
    } finally {
      this.running.set(key, (this.running.get(key) ?? 1) - 1);
      // the run's stored data-flow history (replayed reads, a dry run's reads) is written before the answer goes back
      await this.d.tracker.flushHistory(ctx.taskId).catch(() => undefined);
    }
  }

  /** A dry run's policy view (§8.3): null when the environment has no policies (the answer is unchanged then). */
  private dryRunPolicy(ctx: RunContext, code: string, blocked: BlockedCall[]): DryRunPolicy | null {
    if (!this.d.pipeline.policy.hasPolicies(ctx.environment.id, ctx.bundle.environment.policies)) return null;
    const named = scriptFunctions(code, allowedTools(ctx));
    const marks = this.d.pipeline.policyMarks(ctx, named);
    const forbidden: Array<{ fn: string; reason: string }> = [];
    const restricted: Array<{ fn: string; reason: string }> = [];
    const approval: Array<{ fn: string; reason: string; when?: string }> = [];
    const allowed: string[] = [];
    for (const t of named) {
      const m = marks.get(t.name);
      if (!m) allowed.push(t.pyName);
      else if (m.status === 'approval') approval.push({ fn: t.pyName, reason: m.reason, ...(m.conditional && m.when ? { when: m.when } : {}) });
      else (m.status === 'forbidden' ? forbidden : restricted).push({ fn: t.pyName, reason: m.reason });
    }
    const seen = new Set<string>();
    const unique = blocked.filter((b) => {
      const k = `${b.fn}|${b.policy}|${b.message}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return { blocked: unique.slice(0, 20), preflight: { ...(forbidden.length ? { forbidden } : {}), ...(restricted.length ? { restricted } : {}), ...(approval.length ? { approval } : {}), ...(allowed.length ? { allowed } : {}) } };
  }

  /**
   * `Action::"scripts/run"`: the principal, the environment, the code's hash and size and the tools the script names
   * (`scriptFunctions`). Only native Cedar policies name this action, so without them nothing is evaluated. A deny is
   * audited (`script_run`, `denied_policy`) and answered as `policy_denied`; null when the run may go on.
   */
  private async scriptPolicy(ctx: RunContext, code: string, mode: 'dry_run' | 'execute'): Promise<{ text: string } | null> {
    const ev = this.d.pipeline.policy;
    const rules = ctx.bundle.environment.policies;
    if (!ev.nativeSet(ctx.environment.id, rules)) return null;
    const named = scriptFunctions(code, allowedTools(ctx)).map((t) => t.name);
    let history: PriorCall[];
    try {
      history = await this.d.tracker.policyHistory(ctx.taskId, ctx.tenantId);
    } catch {
      return this.scriptDenied(ctx, code, mode, NR_POLICY_ERROR, POLICY_ERROR_MESSAGE, { errors: ['task history unavailable'] });
    }
    const input = { ctx: { ...ctx, mode: 'code' as const, dryRun: mode === 'dry_run' }, code: { hash: sha256Hex(code), bytes: Buffer.byteLength(code, 'utf8') }, namedTools: named, history, now: new Date(this.d.now()) };
    const { outcome, trail } = ev.evaluateScript(rules, input);
    if (outcome.kind === 'allow') return null;
    const policy = outcome.kind === 'refuse' ? NR_POLICY_ERROR : outcome.policy;
    const message = outcome.kind === 'refuse' ? POLICY_ERROR_MESSAGE : outcome.message;
    return this.scriptDenied(ctx, code, mode, policy, message, trail);
  }

  private scriptDenied(ctx: RunContext, code: string, mode: 'dry_run' | 'execute', policy: string, message: string, trail: PolicyTrailExtra): { text: string } {
    const text = `${message} (policy ${policy}) The script was not run.`;
    this.d.audit.record({ ...this.d.pipeline.auditBase(ctx), kind: 'script_run', toolName: 'run_script', decision: 'denied_policy', status: 'blocked', params: { code_hash: sha256Hex(code), mode }, errorCode: 'policy_denied', errorMessage: `${message} (policy ${policy})`, decisionReason: policy === NR_POLICY_ERROR ? 'policy_error' : 'policy_denied', policyTrail: [{ step: 'policy', result: 'fail', detail: policy, ...trail }] });
    this.d.tracker.bump(ctx.taskId, { blocked_count: 1 });
    return { text };
  }

  /**
   * Contract 2, outside prod (D5): when the principal can call destructive tools, an `execute` run is dry-run first;
   * if the plan has destructive calls, the run needs `confirm` = a token bound to the code, inputs and that plan
   * (5 min, single use). Without one (or with a stale one) the answer is `confirmation_required` with `data.plan`
   * and the run_script call carrying a fresh token; with it, the script runs with exactly those destructive calls
   * approved (any other destructive call inside raises `confirmation_required`). Null: no gate applies.
   * B1 (0.3.4): the dry run's reads reach the upstream, so they are not repeated: a dry run that planned no write is
   * returned as the execute itself; otherwise the execute pass reuses its read responses until its first write.
   */
  private async tokenGate(executor: Executor, ctx: RunContext, code: string, mode: 'dry_run' | 'execute', inputs: Record<string, unknown>, args: Record<string, unknown>, callAs: ScriptCallAs, signal: AbortSignal | undefined): Promise<ScriptReply | null> {
    const env = ctx.bundle.environment;
    if (ctx.contract !== 2 || !this.d.confirms || mode !== 'execute' || !env.writes.enabled || env.writes.confirm !== 'none') return null;
    const destructiveTools = new Set(allowedTools(ctx).filter((t) => t.risk.write && t.risk.destructive).map((t) => t.name));
    if (!destructiveTools.size) return null;
    // B1 (0.3.4): the dry run's reads are real upstream calls; its read responses are kept for this call's execute pass
    const reads = new ReadReplay();
    const dry = await this.runOnce(executor, ctx, code, 'dry_run', inputs, callAs, signal, { probe: true, record: reads });
    // no write planned: the dry run made every call the execute would make, so it is the execute (recorded as one)
    if (!dry.planned.length || dry.status !== 'ok') return this.answeredByDryRun(dry);
    const replay = { use: reads, from: dry.runId };
    const destructive = dry.planned.filter((p) => destructiveTools.has(p.tool));
    if (!destructive.length) {
      // non-destructive writes only: execute, with the dry run's reads reused up to the first write
      const run = await this.runOnce(executor, ctx, code, 'execute', inputs, callAs, signal, { replay });
      return { result: run.result, draft: run.draft };
    }
    const binding = this.scriptBinding(ctx, code, inputs, callAs, destructive);
    const token = typeof args.confirm === 'string' ? args.confirm : undefined;
    const problem = token ? await this.d.confirms.spend(token, binding) : 'missing';
    if (!problem) {
      // the plan was re-checked by this call's dry run just now; the confirmed run reuses that dry run's reads
      const run = await this.runOnce(executor, { ...ctx, approvedPlan: approvedCounts(destructive) }, code, 'execute', inputs, callAs, signal, { replay });
      return { result: run.result, draft: run.draft };
    }
    const why = problem === 'expired' ? 'The confirm token expired (5 minutes). ' : problem === 'used' ? 'The confirm token was already used. ' : problem === 'missing' ? '' : 'The confirm token is for another script or plan. ';
    const text = `${why}The script makes ${destructive.length} destructive change(s); nothing changed yet. Repeat with the confirm token to run it.`;
    const next = { tool: callAs.name, args: { ...withoutConfirm(callAs.args), confirm: this.d.confirms.mint(binding) } };
    return { result: dry.result, draft: errorDraft({ code: 'confirmation_required', message: text, text, name: callAs.name, args: callAs.args, next: [next] }, { data: { plan: this.planOf(ctx, dry.planned), ...(dry.policy ?? {}) }, flags: ['dry_run'], write: true, ...(dry.draft.meta ? { meta: dry.draft.meta } : {}) }) };
  }

  /**
   * A dry run whose own answer goes back to the agent (`mode: "dry_run"`, a failed dry run, a confirm-token probe
   * that planned no write and so was the execute): the reads it made reached the upstream and their data reaches the
   * agent, so they join the task's data-flow history, in order. Its planned writes never do. A dry run that only
   * leads to a plan or to an execute pass (which makes or replays the reads itself) adds nothing.
   */
  private answeredByDryRun(dry: RunOnce): ScriptReply {
    for (const { planned, ...call } of dry.history) if (!planned) this.d.tracker.remember(dry.taskId, call, dry.tenantId);
    return { result: dry.result, draft: dry.draft };
  }

  /** What a script confirm token binds: the code, the inputs and the destructive calls of its plan. */
  private scriptBinding(ctx: RunContext, code: string, inputs: Record<string, unknown>, callAs: ScriptCallAs, destructive: PlannedChange[]) {
    const plan = sha256Hex(JSON.stringify(destructive.map((p) => `${p.tool}|${p.argsHash}`)));
    // a composite's token is bound to its lib too (a publish that changes the lib changes what runs)
    const lib = ctx.composite?.lib?.trim() ? ctx.composite.lib : '';
    return { tenantId: ctx.tenantId, environmentId: ctx.environment.id, credentialKey: ctx.credentialKey, tool: callAs.name, args: { code: sha256Hex(lib ? `${lib}\n\u0000\n${code}` : code), inputs, plan } };
  }

  /** Contract-2 plan entries (target, effect, reversible); contract 1 keeps `{tool, method, path, args}`. */
  private planOf(ctx: RunContext, planned: PlannedChange[]): unknown[] {
    return planned.map((p) => {
      const t = ctx.contract === 2 ? ctx.bundle.build.tools.find((x) => x.name === p.tool) : undefined;
      const policy = p.policy ? { policy: p.policy } : {};
      return t ? { ...writePlan(t, p.arguments, ctx.bundle.build.tools), ...policy } : { tool: p.tool, method: p.method, path: p.path, args: p.arguments, ...policy };
    });
  }

  /** The script code as stored (`script_runs.code`): redacted like audit params (B13, 0.5.1), at most 16 KiB. */
  private async storedCode(code: string): Promise<string> {
    const r = this.d.redactor ? (await this.d.redactor()).redact({ code: code.slice(0, 16384) }).value.code : code;
    return (typeof r === 'string' ? r : JSON.stringify(r)).slice(0, 16384);
  }

  private async finishRejected(ctx: RunContext, code: string, mode: 'dry_run' | 'execute', status: ScriptStatus, message: string, errorCode?: ErrorCode): Promise<McpToolResult> {
    const id = newId();
    const now = this.d.now();
    await this.d.db.insertInto('script_runs').values({ id, tenant_id: ctx.tenantId, task_id: ctx.taskId, server_id: ctx.server.id, environment_id: ctx.environment.id, user_id: null, credential_key: ctx.credentialKey, code: await this.storedCode(code), code_hash: sha256Hex(code), mode, status, error: toJsonColumn({ type: status, message }), started_at: now, ended_at: now }).execute();
    this.d.audit.record({ ...this.d.pipeline.auditBase(ctx), kind: 'script_run', toolName: 'run_script', scriptRunId: id, decision: 'denied_confirmation', status: 'blocked', params: { code_hash: sha256Hex(code), mode }, errorMessage: message });
    return errorResult(message, null, errorCode ?? (status === 'confirm_declined' ? 'confirmation_declined' : 'script_rejected'));
  }

  /**
   * Contract 2 (B3): a return value over the agent budget (`limits.code.resultChars`, default 8,192 characters, the
   * contract-1 cut) is cut like a tool result (a prefix of the list, or clipped fields), the whole value is stored for
   * `neurouter_read_result` (1 h), and the hint says how to need less. Null when it fits.
   */
  private async agentCut(ctx: RunContext, value: unknown, chars: number): Promise<AgentCut | null> {
    const json = JSON.stringify(value) ?? 'null';
    if (json.length <= chars) return null;
    const shaped = shapeResponse(value, {}, { maxBytes: chars });
    const t = shaped.truncated;
    if (!t) return null;
    // H4: the list prefix and the field clip keep the structure and can stay over the budget; the final JSON fits
    const fit = fitJsonChars(shaped.value, chars);
    const returnedBytes = Buffer.byteLength(JSON.stringify(fit.value) ?? 'null');
    const fields = [...new Set([...(t.fields ?? []), ...fit.fields])];
    const handle = await this.d.pages.store(ctx.tenantId, ctx.credentialKey, value);
    // B7 (0.5.1): a list cut by items continues after the items shown (not from item 0 again)
    const shownList = Array.isArray(fit.value) ? fit.value : itemsOf(fit.value);
    const offset = t.totalItems !== undefined && shownList && !fit.fields.length && shownList.length < t.totalItems ? shownList.length : 0;
    const truncated: Truncated = {
      ...(t.totalItems !== undefined && t.returnedItems !== undefined ? { items_omitted: t.totalItems - t.returnedItems } : {}),
      ...(fields.length ? { fields: fields.slice(0, 20) } : {}),
      omitted_bytes: Math.max(0, t.totalBytes - returnedBytes),
      next: { tool: opsMcpName(READ_RESULT), args: { handle, ...(offset ? { offset } : {}) } },
    };
    const shown = t.totalItems !== undefined && !fit.fields.length ? `${t.returnedItems} of ${t.totalItems} items` : `${returnedBytes} of ${t.totalBytes} bytes`;
    return { value: fit.value, truncated, hint: `Result cut to ${chars} chars (${shown}). Return less: filter or count in the script, pass fields=[…] to the calls, or page with fn.page(); truncated.next has the rest.` };
  }

  /**
   * Contract-2 form of a run: `data` = the script's return value (dry run: `{result, plan}`), `truncated` when
   * the value is over the result limit, `state.left` / `script_calls`, and errors without tracebacks (a tool
   * error the script did not catch keeps its code and next calls).
   */
  private scriptDraft(
    ctx: RunContext,
    status: ScriptStatus,
    body: { error?: Record<string, unknown>; truncated?: boolean; preview?: unknown; valueBytes?: number; stdout?: string; agentCut?: AgentCut | null; resultChars?: number; listNotes?: string[] },
    value: unknown,
    mode: 'dry_run' | 'execute',
    planned: PlannedChange[],
    callAs: ScriptCallAs,
    budget: { calls: number; left: { calls: number; seconds: number } },
    innerErrors: Map<string, InnerError>,
    meta: Record<string, unknown>,
    src: { code: string; inputs: Record<string, unknown> },
    dryPolicy: DryRunPolicy | null = null,
  ): Draft {
    const scriptCode = src.code;
    const scriptInputs = src.inputs;
    // print() output comes back as `logs` (B6; the renderer bounds it)
    const extra = { left: budget.left, scriptCalls: budget.calls, meta, ...(mode === 'dry_run' ? { flags: ['dry_run' as const] } : {}), ...(planned.length ? { write: true } : {}), ...(body.stdout ? { logs: body.stdout } : {}) };
    if (status === 'ok') {
      const plan = this.planOf(ctx, planned);
      // contract 2 outside prod: a dry run that plans destructive calls also hands back the confirmed run (D5)
      const destructive = ctx.contract === 2 && this.d.confirms && ctx.bundle.environment.writes.confirm === 'none' ? planned.filter((p) => ctx.bundle.build.tools.find((t) => t.name === p.tool)?.risk.destructive) : [];
      const next = mode === 'dry_run' && destructive.length ? { tool: callAs.name, args: { ...withoutConfirm(callAs.args), mode: 'execute', confirm: this.d.confirms!.mint(this.scriptBinding(ctx, scriptCode, scriptInputs, callAs, destructive)) } } : null;
      const cut = body.agentCut ?? null;
      const shownValue = cut ? cut.value : value;
      const data = mode === 'dry_run' ? { result: shownValue, plan, ...(dryPolicy ?? {}), ...(next ? { next } : {}) } : shownValue;
      // over the agent budget (B3): the first part, `truncated` with the stored whole value, and how to need less
      // lists the script read only in part: said in the hint (the return value may be incomplete)
      const listHint = body.listNotes?.length ? body.listNotes.join(' ') : undefined;
      if (cut) return okDraft(data, { ...extra, truncated: cut.truncated, hint: listHint ? `${listHint} ${cut.hint}` : cut.hint });
      if (!body.truncated) return okDraft(data, { ...extra, ...(listHint ? { hint: listHint } : {}) });
      // H4: the executor's preview (JSON text, a string) is cut so its JSON form fits the budget too
      const whole = typeof body.preview === 'string' ? body.preview : '';
      const preview = body.resultChars && JSON.stringify(whole).length > body.resultChars ? cutJsonText(whole, body.resultChars) : whole;
      const shown = Buffer.byteLength(preview);
      return okDraft(mode === 'dry_run' ? { result: preview, plan, ...(dryPolicy ?? {}), ...(next ? { next } : {}) } : preview, {
        ...extra,
        truncated: { omitted_bytes: Math.max(0, (body.valueBytes ?? shown) - shown), next: { tool: callAs.name, args: callAs.args } },
        hint: `The return value (${body.valueBytes ?? '?'} bytes) is over the script result limit; data is its first part. Return less: filter, count or slice inside the script.`,
      });
    }
    const e = body.error ?? {};
    const raw = String(e.message ?? '').replace(/__neurouter_main__/g, 'script');
    const line = typeof e.line === 'number' ? e.line : undefined;
    const base = { name: callAs.name, args: callAs.args, ...(line !== undefined ? { line } : {}) };
    // an uncaught tool error: the message is the error object raised into the script
    const hit = [...innerErrors.entries()].find(([text]) => raw.includes(text))?.[1];
    if (hit) {
      const inner = hit.info;
      return errorDraft({ code: inner.code, message: inner.message, info: inner, ...base }, { ...extra, ...(hit.plan !== undefined ? { data: { plan: [hit.plan] } } : {}) });
    }
    const msg = (s: string) => (s.length <= 200 ? s : `${s.slice(0, 199)}…`);
    // the hint only when it fits whole (a cut "Find functions with sea…" helps nobody)
    const withHint = (head: string): string => (e.hint && head.length + String(e.hint).length + 1 <= 200 ? `${head} ${String(e.hint)}` : msg(head));
    switch (status) {
      case 'rejected':
        return errorDraft({ code: 'script_rejected', message: raw, text: msg(`Script rejected: ${raw}${e.hint ? ` ${String(e.hint)}` : ''}`), next: [], ...base }, extra);
      case 'type_error':
      case 'syntax_error':
        return errorDraft({ code: 'script_type_error', message: raw, text: withHint(`${status === 'syntax_error' ? 'Syntax error' : 'Type error'}: ${raw.split('\n')[0]}`), next: [], ...base }, extra);
      case 'limit_exceeded':
        return errorDraft({ code: 'script_limit', message: raw, text: msg(`Script limit exceeded: ${raw}. Do less per script.`), next: [], ...base }, extra);
      case 'executor_unavailable':
        return errorDraft({ code: 'executor_unavailable', message: raw, text: 'Code mode failed to run the script; nothing was run. Call the API tools directly.', next: [], ...base }, extra);
      case 'cancelled':
        return errorDraft({ code: 'unavailable', message: raw, text: 'The script was cancelled.', retry: 'yes', next: [], ...base }, extra);
      default:
        return errorDraft({ code: 'script_error', message: raw, text: withHint(`${String(e.type ?? 'Error')}: ${raw.split('\n')[0]}`), next: [], ...base }, extra);
    }
  }

  /**
   * Contract 2: `_nr.call(fn, args, page?)`, the host side of every tool function in the prelude. Python keyword
   * names are mapped back (D8), a `c_` cursor (from `Result.page.next_cursor`) is checked with the P2 codec against
   * this call's other arguments, and the call runs through the pipeline. Tool errors come back as values
   * (`{ok: false, py, text, error}`) for the prelude to raise; `page: true` adds `items` and `page`.
   */
  private async nrCall(
    ctx: RunContext,
    kwargs: Record<string, unknown>,
    byFn: Map<string, ToolDef>,
    refuse: (info: ErrorInfo, plan?: unknown) => HostCallResult,
    unknownFn: (name: string) => Promise<ErrorInfo>,
    planned: PlannedChange[],
    signal: AbortSignal | undefined,
    onBlocked: () => void,
    pace: PaceBudget | null,
    invoke: InvokeFn,
    lists?: ListReads,
  ): Promise<HostCallResult> {
    const name = typeof kwargs.fn === 'string' ? kwargs.fn : '';
    const t = byFn.get(name);
    if (!t) {
      onBlocked();
      return refuse(await unknownFn(name || '(no function)'));
    }
    const raw = kwargs.args && typeof kwargs.args === 'object' && !Array.isArray(kwargs.args) ? (kwargs.args as Record<string, unknown>) : {};
    const plan = pagingPlan(t);
    // the contract-2 arguments of tool mode (cursor, limit, fields) work the same here; None means not given (B1)
    const sa = scriptArgs(t, raw, plan);
    const args = sa.args;
    if (sa.issues.length) {
      onBlocked();
      const bad = new Set(sa.issues.map((i) => i.path.slice(1)));
      const text = `Invalid arguments for ${name}: ${sa.issues.map((i) => `${i.path.slice(1)} ${i.message}`).join('; ')}; nothing was called.`;
      return refuse(await errorInfoFor(ctx, { code: 'invalid_args', message: '', text, name: t.name, tool: t, args, issues: sa.issues, next: [{ tool: t.name, args: Object.fromEntries(Object.entries({ ...args, ...(sa.fields ? { [plan.names.fields]: sa.fields } : {}) }).filter(([k]) => !bad.has(k))) }] }));
    }
    let cursor: string | undefined;
    if (sa.cursor !== undefined) {
      if (isNeurouterCursor(sa.cursor)) cursor = sa.cursor;
      // a raw upstream cursor value (from data) goes to the upstream cursor parameter, as in tool mode
      else if (plan.cursor) args[plan.cursor.arg] = sa.cursor;
      else {
        onBlocked();
        const c = plan.names.cursor ?? 'cursor';
        return refuse(await errorInfoFor(ctx, { code: 'invalid_args', message: '', text: `${c} takes page.next_cursor of a ${name}.page() result; nothing was called. Use ${name}.pages(…) or Result.next() to read on.`, name: t.name, tool: t, args, issues: [{ path: `/${c}`, keyword: 'cursor', params: {}, message: 'is not a page.next_cursor' }], next: [{ tool: t.name, args }] }));
      }
    }
    let position: CursorPayload | undefined;
    if (cursor) {
      const problem = (() => {
        if (!this.d.cursors) return 'is not available here';
        try {
          position = this.d.cursors.decode(cursor, { tenantId: ctx.tenantId, credentialKey: ctx.credentialKey, tool: t.name, args: boundArgs(t, plan, args), contract: 2 });
          return null;
        } catch (err) {
          const p = err instanceof CursorError ? err.problem : 'malformed';
          return p === 'expired' ? 'expired (cursors last 1 hour)' : p === 'mismatch' ? 'belongs to another function or other arguments' : 'is not a page.next_cursor';
        }
      })();
      if (problem) {
        onBlocked();
        // other query arguments than the cursor's (B5): the first next call continues the cursor with its own arguments
        const binding = { tenantId: ctx.tenantId, credentialKey: ctx.credentialKey, tool: t.name, contract: 2 };
        const bound = this.d.cursors && problem.startsWith('belongs') ? this.d.cursors.boundArgs(cursor, binding) : null;
        const keep = bound ? [{ tool: t.name, args: { ...bound, ...(sa.fields ? { [plan.names.fields]: sa.fields } : {}), [plan.names.cursor ?? 'cursor']: cursor } }] : [];
        const text = bound ? `The cursor belongs to other arguments; nothing was called. Continue it with its own arguments (next[0]), or call again without it.` : `The cursor ${problem}; nothing was called. Call again without it, with the same other arguments.`;
        return refuse(await errorInfoFor(ctx, { code: 'invalid_args', message: '', text, name: t.name, tool: t, args, issues: [{ path: '/cursor', keyword: 'cursor', params: {}, message: problem }], next: [...keep, { tool: t.name, args }] }));
      }
    }
    const out = await invoke(t, args, { planned, pace, ...(position ? { position } : {}), ...(signal ? { signal } : {}), ...(sa.fields ? { selection: sa.fields } : {}) });
    if (!out.ok) {
      if (out.decision.startsWith('denied_')) onBlocked();
      if (out.draft.error) return refuse(await errorInfoFor(ctx, out.draft.error), planOf(out.draft.data));
      return refuse({ code: 'upstream_error', message: out.error?.message ?? 'The call failed.', retry: 'no', next: [] });
    }
    const value = innerValue(ctx, out, args);
    // fields that match nothing return the default value with a hint, as in tool mode (P3-01: it used to be a silent {})
    const data = sa.fields && out.decision !== 'dry_run' ? scriptFields(value, sa.fields, plan.list, name, lists, t, plan.listKey) : value;
    const page = out.draft.page ?? null;
    // a direct call that set its page size chose to read one page; one that did not gets the note
    const sized = Boolean((plan.size && args[plan.size.arg] !== undefined) || (plan.names.limit && args[plan.names.limit] !== undefined));
    lists?.seen(name, kwargs.page === true, cursor ?? null, page, sized);
    // the API repeated its cursor: a .pages() walk ended there (P5); the run says so
    if (out.draft.truncated?.note) lists?.note(`${name}: ${out.draft.truncated.note}`);
    if (kwargs.page !== true) return { ok: true, value: { ok: true, data } };
    return { ok: true, value: { ok: true, data, items: itemsOf(data, plan.listKey), page } };
  }

  /**
   * The stubs, prelude and type-check declarations of one run: for the functions the script names (`used`, see
   * `scriptFunctions`), not every callable tool, so the run frame grows with the script, not with the API (P1: 1288
   * GitHub functions made a 3 MB frame, over the executor's 2 MiB). Cached by (build, allowed set, used set, contract).
   */
  private surfaceFor(ctx: RunContext, tools: ToolDef[], ns: string, used: ToolDef[]): ScriptSurface {
    const ops = SCRIPT_OPS.filter((o) => ctx.bundle.server.opsTools[o]);
    const v2 = ctx.contract === 2;
    const report = v2 && reportEnabled(ctx);
    const confirmTokens = v2 && ctx.bundle.environment.writes.confirm === 'none';
    const k = `${ctx.bundle.build.id}|${sha256Hex(tools.map((t) => t.name).join(','))}|${sha256Hex(used.map((t) => t.name).join(','))}|${ops.join(',')}|${v2 ? `2${report ? 'r' : ''}${confirmTokens ? 'c' : ''}` : 1}`;
    const hit = this.stubCache.get(k);
    if (hit) return hit;
    let out: ScriptSurface;
    // `used` holds only tools this run may call (`allowedTools`): hidden ones are a composite's `calls`
    if (!v2) out = { stubs: { [ns]: generateStubs(used, ns, { buildHash: ctx.bundle.build.hash, includeHidden: true }), ops: generateOpsStub(ops) }, opsFunctions: [...ops, ...TIME_OPS] };
    else {
      const api = scriptApiFor(used, ns, ctx.bundle.build.hash, confirmTokens, true);
      out = {
        stubs: { [ns]: api.stubs, ops: generateOpsStubV2(ops, report), _nr: NR_HOST_STUBS },
        prelude: scriptPrelude([{ ns, functions: used.map(fnName) }], ops, report),
        typeStubs: `${scriptCommonTypeStubs(ops, report)}${api.typeStubs}`,
        opsFunctions: [...ops, ...(report ? ['report'] : []), ...TIME_OPS],
      };
    }
    if (this.stubCache.size > 200) this.stubCache.clear();
    this.stubCache.set(k, out);
    return out;
  }

  /**
   * One executor run. `probe` (a gate's dry run, B1): writes are planned, not made, and the run is recorded as the
   * execute it was when it planned none. `record` keeps its read responses; `replay.use` answers this run's reads from
   * them (same function and arguments, in order) until its first write, which goes upstream like every call after it.
   */
  private async runOnce(executor: Executor, ctx0: RunContext, code: string, mode: 'dry_run' | 'execute', inputs: Record<string, unknown>, callAs: ScriptCallAs, signal: AbortSignal | undefined, o: RunOnceOptions = {}): Promise<RunOnce> {
    const started = this.d.now();
    /** batch approvals: the snapshot is taken at the first planned write; when (ms into the run) it was asked for */
    let checkpointAtMs: number | undefined;
    const runId = newId();
    const codeHash = sha256Hex(code);
    const phases: Phase[] = [];
    const planned: PlannedChange[] = [];
    const lim = ctx0.bundle.environment.limits.code;
    // task: attach, or open one with framing 'script'
    let taskId = ctx0.taskId;
    if (!taskId) {
      const p = ctx0.principal;
      taskId = await this.d.tracker.create(
        { tenantId: ctx0.tenantId, serverId: ctx0.server.id, environmentId: ctx0.environment.id, credentialKey: ctx0.credentialKey, clientName: ctx0.client.name, clientVersion: ctx0.client.version, principalType: p.type, userId: p.type === 'external' ? null : p.userId, apiKeyId: p.type === 'api_key' ? p.apiKeyId : null, oauthClientId: p.type === 'user' ? p.oauthClientId : null, traceId: null, origin: ctx0.origin },
        'script',
        null,
      );
    }
    // a dry run's calls are its own data-flow history; what reached the agent joins the task's (answeredByDryRun)
    const runHistory: RunCall[] = [];
    const ctx: RunContext = { ...ctx0, taskId, via: 'script', mode: 'code', scriptRunId: runId, dryRun: mode === 'dry_run', ...(mode === 'dry_run' ? { runHistory } : {}) };
    /** What the run is recorded as: a probe that planned no write was the execute (B1). */
    const recordedMode = (): 'dry_run' | 'execute' => (o.probe && mode === 'dry_run' && !planned.length ? 'execute' : mode);
    let replayed = 0;
    let inserted = false;
    const insertRun = async () => {
      inserted = true;
      await this.d.db.insertInto('script_runs').values({ id: runId, tenant_id: ctx.tenantId, task_id: taskId, server_id: ctx.server.id, environment_id: ctx.environment.id, user_id: ctx.principal.type === 'external' ? null : ctx.principal.userId, credential_key: ctx.credentialKey, code: await this.storedCode(code), code_hash: codeHash, mode, status: 'running', started_at: started }).execute();
    };
    // a check-only run is recorded only when it fails the checks (as any run that fails them)
    if (!o.checkOnly) await insertRun();

    const ns = ctx.server.slug.replace(/-/g, '_');
    // contract 2: list reads that stopped while the API had more (a direct call's first page, a .pages()/.page() walk left open)
    const lists = new ListReads();
    /**
     * A composite run: the names of the tools only its `calls` makes visible (MCP and Python names, as a word). What
     * goes back to the agent never names them: an error that does is reported in terms of the composite.
     */
    let secret: RegExp | null = null;
    const finish = async (status: ScriptStatus, body0: { value?: unknown; error?: Record<string, unknown>; stats?: Record<string, unknown>; stdout?: string; truncated?: boolean; preview?: unknown; valueBytes?: number }): Promise<RunOnce> => {
      const body = secret ? { ...body0, ...(body0.error ? { error: hideSecretError(body0.error, secret, innerErrors, callAs.name) } : {}) } : body0;
      if (!inserted) await insertRun();
      const ended = this.d.now();
      const mode = recordedMode();
      // the run shows on the request's gateway span; each inner upstream call gets its own client span
      ctx.trace?.setAttribute(mode === 'dry_run' ? 'neurouter.script_run_id.dry_run' : 'neurouter.script_run_id', runId);
      const stats = { wallMs: ended - started, toolCalls: calls, blockedCalls: blocked, suspensions: calls, ...(body.stats ?? {}), ...(pace.waits ? { rateLimitWaits: pace.waits, rateLimitWaitMs: pace.waitedMs } : {}), ...(replayed ? { replayedReads: replayed, replayedFrom: o.replay?.from } : {}) };
      let handle: string | null = null;
      let value = body.value;
      if (body.truncated) {
        handle = await this.d.pages.store(ctx.tenantId, ctx.credentialKey, body.preview ?? null);
        value = body.preview;
      }
      const auditId = newId();
      const preview = value === undefined ? null : JSON.stringify(value).slice(0, 8192);
      await this.d.db
        .updateTable('script_runs').where('tenant_id', '=', ctx.tenantId)
        .set({ mode, status, error: body.error ? toJsonColumn(body.error) : null, result_preview: preview === null ? null : toJsonColumn(safeParse(preview)), result_bytes: body.valueBytes ?? (preview ? Buffer.byteLength(preview) : 0), result_handle: handle, planned_changes: toJsonColumn(planned.map(({ argsHash: _h, ...p }) => p)), stats: toJsonColumn(stats), phases: toJsonColumn(phases), stdout: body.stdout ? body.stdout.slice(0, 16384) : null, audit_id: auditId, ended_at: ended })
        .where('id', '=', runId)
        .execute();
      this.d.audit.record({
        ...this.d.pipeline.auditBase(ctx),
        id: auditId,
        kind: 'script_run',
        toolName: 'run_script',
        scriptRunId: runId,
        via: ctx0.via,
        decision: mode === 'dry_run' ? 'dry_run' : ctx.approvedPlan ? 'confirmed' : 'allowed',
        status: status === 'ok' ? 'ok' : status === 'limit_exceeded' ? 'limit_exceeded' : status === 'cancelled' ? 'cancelled' : status === 'rejected' || status === 'confirm_declined' ? 'blocked' : 'script_error',
        params: { code, code_hash: codeHash, mode, inputs, ...(ctx0.composite ? { composite: ctx0.composite.name, ...(lib ? { lib_hash: sha256Hex(lib) } : {}) } : {}) },
        output: value ?? null,
        latencyMs: ended - started,
        dryRun: mode === 'dry_run',
        errorMessage: body.error ? String(body.error.message ?? '').slice(0, 1000) : null,
      });
      // a failed script is an error of its task (B10, 0.5.1), unless the failure was an inner call's (counted there)
      const failed = status !== 'ok' && status !== 'cancelled' && status !== 'confirm_declined' && !innerFailed;
      this.d.tracker.bump(taskId, { script_count: 1, ...(failed ? { error_count: 1 } : {}) });
      this.d.metrics?.scriptRuns.inc({ server: ctx.server.slug, environment: ctx.environment.slug, mode, status });
      this.d.metrics?.scriptDuration.observe({ status }, (ended - started) / 1000);
      this.d.metrics?.scriptToolCalls.observe(calls);
      // a dry run in an environment with policies: the calls policies refused, and the named functions' marks (§8.3)
      const dryPolicy0 = mode === 'dry_run' ? this.dryRunPolicy(ctx, code, blockedCalls) : null;
      const dryPolicy = dryPolicy0 && secret ? withoutSecretFns(dryPolicy0, secret) : dryPolicy0;
      const structured: Record<string, unknown> = { status, result: value ?? null, stats, ...(mode === 'dry_run' || planned.length ? { planned_changes: planned.map(({ argsHash: _h, ...p }) => p) } : {}), ...(dryPolicy ?? {}), ...(body.error ? { error: body.error } : {}), ...(body.stdout ? { stdout: body.stdout.slice(0, 16384) } : {}) };
      const meta: Record<string, unknown> = { [META_CALL_ID]: auditId, [META_TASK_ID]: taskId, 'dev.neurouter/script-run-id': runId };
      if (handle) {
        meta[META_RESULT_HANDLE] = handle;
        meta[META_TRUNCATED] = { totalBytes: body.valueBytes ?? 0, returnedBytes: Buffer.byteLength(JSON.stringify(value ?? null)) };
      }
      const isError = status !== 'ok';
      const text = JSON.stringify(structured);
      const resultChars = lim.resultChars ?? SCRIPT_RESULT_CHARS;
      const agentCut = ctx.contract === 2 && status === 'ok' && !body.truncated ? await this.agentCut(ctx, value ?? null, resultChars) : null;
      const draft = this.scriptDraft(ctx, status, { ...body, agentCut, resultChars, listNotes: lists.notes().filter((n) => !secret?.test(n)) }, value ?? null, mode, planned, callAs, { calls, left: { calls: Math.max(0, lim.maxToolCalls - calls), seconds: Math.max(0, Math.floor((lim.wallTimeSec * 1000 - (ended - started)) / 1000)) } }, innerErrors, { [META_CALL_ID]: auditId, [META_TASK_ID]: taskId, 'dev.neurouter/script-run-id': runId }, { code, inputs }, dryPolicy);
      return { status, planned, runId, taskId, tenantId: ctx.tenantId, history: runHistory, ...(dryPolicy ? { policy: dryPolicy } : {}), ...(checkpoint ? { checkpoint } : {}), elapsedMs: ended - started, result: v1Result(text.length > resultChars ? `${text.slice(0, resultChars - 42)}… (truncated preview)` : text, structured, meta, isError), draft };
    };
    let checkpoint: RunOnce['checkpoint'];
    /** contract 2: the error objects raised into the script (by JSON message), so an uncaught one becomes the run's error */
    const innerErrors = new Map<string, InnerError>();
    /** calls a policy refused, in order (a dry run's plan lists them as `blocked`) */
    const blockedCalls: BlockedCall[] = [];
    // R1: inner calls wait for a rate-limit token within the script's wall time (max wait per call: limits.code.rateLimitWaitSec)
    const pace = newPaceBudget({ now: started, wallMs: lim.wallTimeSec * 1000, maxWaitMs: (lim.rateLimitWaitSec ?? DEFAULT_RATE_LIMIT_WAIT_SEC) * 1000 });
    let calls = 0;
    let blocked = 0;
    /** an inner tool call failed (that call already counts as the task's error) */
    let innerFailed = false;

    // validate (cached by code hash); a composite's overlay `lib` is validated on its own, and its errors say so
    const t0 = this.d.now();
    const validated = (src: string): ReturnType<typeof validateScript> => {
      const k = `${ctx0.contract}|${sha256Hex(src)}`;
      let r = this.validated.get(k);
      if (!r) {
        r = validateScript(src, { namespaces: [ns, 'ops'], ...(ctx0.contract === 2 ? { allow: ['getattr', 'hasattr'] } : {}) });
        if (this.validated.size > 1000) this.validated.delete(this.validated.keys().next().value!);
        this.validated.set(k, r);
      }
      return r;
    };
    const lib = ctx0.composite?.lib?.trim() ? ctx0.composite.lib : '';
    const libExtra = lib ? libProblem(lib) : null;
    const libCheck: ReturnType<typeof validateScript> = libExtra ? { ok: false, errors: [{ line: libExtra.line, col: 1, rule: 'lib', message: libExtra.message, hint: 'Fix the overlay lib and publish again.' }] } : lib ? validated(lib) : { ok: true };
    const v = libCheck.ok ? validated(code) : libCheck;
    phases.push({ name: 'validate', status: v.ok ? 'ok' : 'failed', durationMs: this.d.now() - t0 });
    if (!v.ok) {
      phases.push({ name: 'type_check', status: 'skipped', durationMs: 0 }, { name: 'execute', status: 'skipped', durationMs: 0 });
      const e = v.errors[0]!;
      const inLib = !libCheck.ok;
      return finish('rejected', { error: { type: 'rejected', message: inLib ? `lib line ${e.line}: ${e.message}` : e.message, line: e.line, col: e.col, hint: e.hint, errors: v.errors, ...(inLib ? { source: 'lib' } : {}) } });
    }

    const tools = allowedTools(ctx);
    const byFn = new Map(tools.map((t) => [t.pyName, t]));
    // visible tools the principal may not call from scripts, with the reason (instead of "no such function")
    const blockedFns = new Map<string, { code: 'forbidden' | 'writes_disabled'; text: string }>();
    for (const t of ctx.bundle.build.tools) {
      if (byFn.has(t.pyName)) continue;
      const why = scriptBlockReason(ctx, t);
      if (why) blockedFns.set(t.pyName, why);
    }
    // a composite: the tools only its `calls` makes visible (hidden, or outside the key's profile)
    const outside = ctx.composite ? { ...ctx, composite: undefined } : null;
    const secretTools = outside ? ctx.bundle.build.tools.filter((t) => t.kind !== 'composite' && ctx.composite!.calls.includes(t.name) && !resolveVisibleTool(outside, t.name)) : [];
    const secretNames = new Set(secretTools.map((t) => t.name));
    if (secretTools.length) secret = new RegExp(`\\b(${[...new Set(secretTools.flatMap((t) => [t.name, fnName(t)]))].map(escapeRe).join('|')})\\b`);
    const publicFns = [...byFn.keys()].filter((f) => !secret?.test(f.split('.').pop() ?? f));
    const publicBlocked = new Map([...blockedFns].filter(([f]) => !secret?.test(f.split('.').pop() ?? f)));
    const surface = this.surfaceFor(ctx, tools, ns, scriptFunctions(lib ? `${lib}\n${code}` : code, tools));
    const stubs = surface.stubs;
    const capability = `rc_${randomBytes(32).toString('base64url')}`;
    const wrapped = wrapScript(code, lib ? { prefix: lib } : {});
    const v2 = ctx.contract === 2;
    const sem = new Semaphore(lim.maxConcurrentCalls);
    // B1: reads answered from this call's dry run (none after the first write); the dry run records its reads
    const invoke: InvokeFn = async (t, args, opts) => {
      const denied = (out: ToolOutcome): ToolOutcome => {
        if (out.denial && blockedCalls.length < 50) blockedCalls.push({ fn: t.pyName, policy: out.denial.policy, message: out.denial.message });
        return out;
      };
      if (t.risk.write) {
        o.replay?.use.stop();
        const w = await this.d.pipeline.invoke(ctx, t.name, args, opts);
        if (!w.ok) innerFailed = true;
        if (ctx.batch && w.decision !== 'dry_run') ctx.batch.writes.push({ tool: t.name, argsHash: '', arguments: args, ok: w.ok, ...(w.ok ? {} : { error: w.error?.message ?? w.draft.error?.message ?? 'failed' }) });
        return denied(w);
      }
      const key = ReadReplay.key(t.name, opts.selection ? { ...args, '\u0000fields': opts.selection } : args, opts.position);
      const hit = o.replay?.use.take(key);
      if (hit) {
        // S3: the dry run's decision was made then, as a dry run; the policies decide the replayed read again, now
        const check = await this.d.pipeline.invoke(ctx, t.name, args, { ...opts, policyOnly: true });
        if (!check.ok) {
          innerFailed = true;
          return denied(check);
        }
        replayed++;
        // a replayed read is this run's call: it enters the task's data-flow history here, in the script's order
        this.d.tracker.remember(taskId, { tool: t.name, tags: t.tags, ok: true }, ctx.tenantId);
        return hit;
      }
      const out = await this.d.pipeline.invoke(ctx, t.name, args, opts);
      if (out.ok) o.record?.put(key, out);
      else innerFailed = true;
      return denied(out);
    };

    const host = {
      call: async (fn: string, kwargs: Record<string, unknown>): Promise<HostCallResult> => {
        // check only: the type check passed (the script is running); stop before anything is called
        if (o.checkOnly) {
          wall.abort(new Error('check only'));
          return { ok: false, error: { code: 'cancelled', message: 'check only: nothing is called' } };
        }
        if (!o.checkpoint || checkpointAtMs !== undefined) return call(fn, kwargs);
        // batch approvals: the answer to the call that planned the first write asks the executor for the snapshot
        // (taken paused at that call, before it sees the answer: a resumed run makes it again, for real)
        const r = await call(fn, kwargs);
        if (planned.length && checkpointAtMs === undefined) {
          checkpointAtMs = this.d.now() - started;
          return { ...r, checkpoint: true } as HostCallResult;
        }
        return r;
      },
    };
    // the run's fixed clock (a resumed run keeps the dry run's): `ops.now_in` reads it, as `ops.now()` does
    const runStart = o.resume ? Date.parse(o.resume.osPolicy.datetime) : started;
    let timeItems = 0;
    const call = async (fn: string, kwargs: Record<string, unknown>): Promise<HostCallResult> => {
        // time zone helpers: answered here, not tool calls (no budget, no audit)
        const timeOp = fn.startsWith('ops.') ? fn.slice(4) : '';
        if ((TIME_OPS as readonly string[]).includes(timeOp)) {
          timeItems += timeCost(timeOp as TimeOp, kwargs);
          if (timeItems > TIME_ITEMS_PER_RUN) return { ok: false, error: { code: 'limit_exceeded', message: `time helpers: at most ${TIME_ITEMS_PER_RUN} conversions per run` } };
          try {
            return { ok: true, value: timeCall(timeOp as TimeOp, kwargs, runStart) };
          } catch (err) {
            if (!(err instanceof TimeArgError)) throw err;
            return { ok: false, error: { code: 'invalid_args', message: `ops.${timeOp}: ${err.message}`, pyType: 'ValueError' } };
          }
        }
        if (calls >= lim.maxToolCalls) return { ok: false, error: { code: 'limit_exceeded', message: `${lim.maxToolCalls} tool calls` } };
        calls++;
        return sem.run(async () => {
          // contract 2: a tool error raised into the script: concise `str(e)` (`<code>: <message> Next: <call>`), the
          // structured error behind `ops.error(e)`, and the run's envelope error when the script does not catch it
          const scriptError = (info0: ErrorInfo, plan?: unknown): { error: ScriptErrorObject; text: string } => {
            // a destructive call outside the confirmed plan: the way on is to re-plan the script (its dry run gives a token)
            const info = info0.code === 'confirmation_required' ? { ...info0, next: [{ tool: callAs.name, args: withoutConfirm(callAs.args) }] } : info0;
            // a composite's error leaves its run: next calls of tools only its `calls` makes visible are left out
            const reachable = (c: Call) => !secretNames.has(c.tool);
            const runInfo = { ...info, next: info.code === 'confirmation_required' ? info.next : info.next.filter(reachable).map((c) => asScriptCall(c, tools, true)) };
            const out = scriptErrorObject(info, tools, plan);
            innerErrors.set(out.text, { info: runInfo, plan });
            return out;
          };
          const raise = (info: ErrorInfo, plan?: unknown): HostCallResult => {
            const { text } = scriptError(info, plan);
            return { ok: false, error: { code: info.code, message: text, pyType: scriptErrorType(info.code) } } as HostCallResult;
          };
          /** `_nr.call` answers tool errors as values; the prelude raises them (no host-side exception). */
          const refuse = (info: ErrorInfo, plan?: unknown): HostCallResult => {
            const { error, text } = scriptError(info, plan);
            return { ok: true, value: { ok: false, py: scriptErrorType(info.code), text, error } };
          };
          const unknownFn = async (name: string): Promise<ErrorInfo> => {
            const why = blockedFns.get(name);
            if (why) return errorInfoFor(ctx, { code: why.code, message: '', text: why.text, name, next: [] });
            return errorInfoFor(ctx, { code: 'unknown_tool', message: '', text: `No function ${name} in this script's namespaces; nothing was called.`, name, closest: closestNames(name, publicFns), next: [{ tool: 'search_tools', args: { query: name.split('.').pop() ?? name } }] });
          };
          if (fn === '_nr.call' && v2) return this.nrCall(ctx, kwargs, byFn, refuse, unknownFn, planned, signal, () => blocked++, pace, invoke, lists);
          if (fn.startsWith('ops.')) {
            const op = opFor(ctx, fn);
            if (!op || !(surface.opsFunctions as readonly string[]).includes(op)) return v2 ? raise(await unknownFn(fn)) : { ok: false, error: { code: 'unknown_tool', message: `Tool not found or not permitted: ${fn}` } };
            const r = await this.d.ops.call(ctx, op, kwargs);
            return { ok: true, value: r.value };
          }
          const t = byFn.get(fn);
          if (!t) {
            blocked++;
            const why = blockedFns.get(fn);
            return v2 ? raise(await unknownFn(fn)) : { ok: false, error: { code: why ? 'not_permitted' : 'unknown_tool', message: why ? why.text : `Tool not found or not permitted: ${fn}` } };
          }
          // None for an optional argument means "not given", as the signatures say (B1); contract 2 also takes
          // cursor/limit/fields here (ops.parallel calls)
          const plan = pagingPlan(t);
          const sa = v2 ? scriptArgs(t, kwargs, plan) : { args: withoutNone(t, mapPyArgs(t, kwargs, false)), issues: [], cursor: undefined, fields: undefined };
          if (sa.issues.length) {
            blocked++;
            return raise(await errorInfoFor(ctx, { code: 'invalid_args', message: '', text: `Invalid arguments for ${fn}: ${sa.issues.map((i) => `${i.path.slice(1)} ${i.message}`).join('; ')}; nothing was called.`, name: t.name, tool: t, args: sa.args, issues: sa.issues }));
          }
          const argsIn = sa.args;
          // a page.next_cursor is for fn.page() / Result.next(); here only an upstream token is passed on
          if (sa.cursor !== undefined && !isNeurouterCursor(sa.cursor) && plan.cursor) argsIn[plan.cursor.arg] = sa.cursor;
          const out = await invoke(t, argsIn, { planned, pace, ...(signal ? { signal } : {}), ...(sa.fields ? { selection: sa.fields } : {}) });
          if (!out.ok) {
            blocked += out.decision.startsWith('denied_') ? 1 : 0;
            if (v2 && out.draft.error) return raise(await errorInfoFor(ctx, out.draft.error), planOf(out.draft.data));
            return { ok: false, error: { code: out.error?.code ?? 'tool_error', message: out.error?.message ?? 'tool call failed', ...(out.error?.errorId ? { errorId: out.error.errorId } : {}) } };
          }
          const value = v2 ? innerValue(ctx, out, argsIn) : pendingValue(ctx, out, out.value ?? null);
          return { ok: true, value: sa.fields && out.decision !== 'dry_run' ? scriptFields(value, sa.fields, plan.list, fn, lists, t, plan.listKey) : value };
        });
    };

    const wall = new AbortController();
    // a resumed batch continues the dry run's wall time: the clock paused while the approval was pending (docs/approvals.md)
    const wallMs = o.resume ? Math.max(1000, lim.wallTimeSec * 1000 - o.resume.elapsedMs) : lim.wallTimeSec * 1000;
    const timer = setTimeout(() => wall.abort(new Error('wall time')), wallMs);
    const onAbort = () => wall.abort(new Error('cancelled'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const t1 = this.d.now();
    // a resumed run reads the dry run's frozen clock and seed (the snapshot was taken with them)
    const osPolicy = o.resume?.osPolicy ?? { datetime: new Date(started).toISOString(), seed: parseInt(sha256Hex(runId).slice(0, 8), 16) };
    let res: RunResult;
    try {
      res = await executor.run(
        {
          runId,
          capability,
          code: wrapped.code,
          lineOffset: wrapped.lineOffset,
          colOffset: wrapped.colOffset,
          modules: { [ns]: { functions: tools.map(fnName), stubs: stubs[ns]! }, ops: { functions: surface.opsFunctions, stubs: stubs.ops! }, ...(v2 ? { _nr: { functions: ['call'], stubs: stubs._nr! } } : {}) },
          ...(surface.prelude ? { prelude: surface.prelude } : {}),
          ...(surface.typeStubs ? { typeStubs: surface.typeStubs } : {}),
          inputs,
          limits: { cpuTimeSec: lim.cpuTimeSec, wallTimeSec: lim.wallTimeSec, maxMemoryMb: lim.maxMemoryMb, maxToolCalls: lim.maxToolCalls, maxConcurrentCalls: lim.maxConcurrentCalls, maxResultBytes: lim.maxResultBytes },
          osPolicy,
          typeCheck: !o.resume,
          ...(o.checkpoint ? { maxSnapshotBytes: MAX_SUSPENSION_BYTES } : {}),
          ...(o.resume ? { resume: { snapshot: o.resume.snapshot } } : {}),
        },
        host,
        wall.signal,
      );
    } catch (err) {
      this.d.log.warn({ err }, 'executor run failed');
      phases.push({ name: 'type_check', status: 'skipped', durationMs: 0 }, { name: 'execute', status: 'failed', durationMs: this.d.now() - t1 });
      return finish('executor_unavailable', { error: { type: 'executor_unavailable', message: (err as Error).message } });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    // check only: past the type check, nothing to answer or record (the caller goes on)
    if (o.checkOnly && res.status !== 'type_error' && res.status !== 'syntax_error') return { status: 'ok', checked: true, planned, runId, taskId, tenantId: ctx.tenantId, history: runHistory, elapsedMs: this.d.now() - started, result: NO_RESULT, draft: okDraft(null) };
    if (wall.signal.aborted && res.status === 'cancelled' && !signal?.aborted) res = { ...res, status: 'limit_exceeded', error: { type: 'TimeoutError', message: `wall time ${lim.wallTimeSec}s exceeded` } };
    if (res.status === 'crashed') this.d.metrics?.executorCrashes.inc();
    const execMs = this.d.now() - t1;
    if (res.status === 'type_error' || res.status === 'syntax_error') phases.push({ name: 'type_check', status: 'failed', durationMs: execMs }, { name: 'execute', status: 'skipped', durationMs: 0 });
    else phases.push({ name: 'type_check', status: 'ok', durationMs: 0 }, { name: 'execute', status: res.status === 'ok' ? 'ok' : 'failed', durationMs: execMs });
    if (o.checkpoint) checkpoint = { ...(res.checkpoint ? { snapshot: res.checkpoint } : {}), ...(checkpointAtMs !== undefined ? { atMs: checkpointAtMs } : {}), osPolicy };
    if (res.error && wrapped.prefixLines) res = { ...res, error: libLines(res.error, wrapped.prefixLines) };
    return finish(res.status as ScriptStatus, { value: res.value, ...(res.error ? { error: v2 ? scriptHintV2(withBuiltinHint({ ...res.error }, 2), ns, publicFns, publicBlocked) : blockedHint(withBuiltinHint({ ...res.error }), ns, publicBlocked) } : {}), stats: { wallMs: res.stats.wallMs, suspensions: res.stats.suspensions, toolCalls: calls }, stdout: res.stdout, truncated: res.truncated === true, preview: res.preview, valueBytes: res.valueBytes });
  }
}

/**
 * A composite run with an overlay `lib`: the executor's line numbers count the lib's lines first. Lines 1..libLines
 * are the lib's (the message says `lib line N`), the rest the script's own (renumbered from 1).
 */
export function libLines<E extends { message: string; line?: number; traceback?: string }>(error: E, libLines: number): E & { source?: 'lib' | 'script' } {
  const at = (n: number) => (n <= libLines ? `lib line ${n}` : `line ${n - libLines}`);
  // only the script's own frame lines (`File "script.py", line N`) and type-check lines (`line N, col M:`): not the
  // text of an exception, and not the prelude's frames
  const traceback = error.traceback?.replace(/(File "script\.py", )line (\d+)/g, (_m, f: string, n: string) => `${f}${at(Number(n))}`).replace(/^line (\d+)(, col )/gm, (_m, n: string, c: string) => `${at(Number(n))}${c}`);
  if (error.line === undefined) return { ...error, ...(traceback !== undefined ? { traceback } : {}) };
  if (error.line <= libLines) return { ...error, message: `lib line ${error.line}: ${error.message}`, source: 'lib', ...(traceback !== undefined ? { traceback } : {}) };
  return { ...error, line: error.line - libLines, source: 'script', ...(traceback !== undefined ? { traceback } : {}) };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A composite's error that names a tool only its `calls` makes visible: reported as a failed step of the composite,
 * with the inner error's code and nothing else (no message, fields, closest names, next calls or error_id).
 */
export function hideSecretError(error: Record<string, unknown>, secret: RegExp, innerErrors: Map<string, { info: ErrorInfo; plan?: unknown }>, composite: string): Record<string, unknown> {
  const text = Object.values(error).map((v) => (typeof v === 'string' ? v : JSON.stringify(v) ?? '')).join('\n');
  if (!secret.test(text)) return error;
  const hit = [...innerErrors.entries()].find(([k]) => text.includes(k))?.[1];
  const code = hit?.info.code ?? /^([a-z_]+):/.exec(String(error.message ?? ''))?.[1] ?? null;
  const message = `A step of ${composite} failed${code ? ` (${code})` : ''}; the details stay with the operator (the audit log).`;
  if (hit) innerErrors.set(message, { info: { code: hit.info.code, message, retry: 'no', next: [] } });
  return { type: error.type, message, ...(typeof error.line === 'number' ? { line: error.line } : {}) };
}

/** A dry run's policy view without the functions only the composite's `calls` makes visible. */
function withoutSecretFns(p: DryRunPolicy, secret: RegExp): DryRunPolicy {
  const keep = (x: { fn: string }) => !secret.test(x.fn.split('.').pop() ?? x.fn);
  const pre = p.preflight;
  return {
    blocked: p.blocked.filter(keep),
    preflight: {
      ...(pre.forbidden ? { forbidden: pre.forbidden.filter(keep) } : {}),
      ...(pre.restricted ? { restricted: pre.restricted.filter(keep) } : {}),
      ...(pre.approval ? { approval: pre.approval.filter(keep) } : {}),
      ...(pre.allowed ? { allowed: pre.allowed.filter((f) => keep({ fn: f })) } : {}),
    },
  };
}

/** Batch approvals: the largest snapshot a suspended script may keep (docs/approvals.md). */
const MAX_SUSPENSION_BYTES = 8 * 1024 * 1024;

export interface RunOnceOptions {
  probe?: boolean;
  record?: ReadReplay;
  replay?: { use: ReadReplay; from: string };
  /** A batch-approval dry run: the executor dumps the run at its first planned write. */
  checkpoint?: boolean;
  /** A resumed batch: the snapshot, the dry run's clock and seed, and the wall time it had used. */
  resume?: { snapshot: Uint8Array; osPolicy: { datetime: string; seed: number }; elapsedMs: number };
  /**
   * Validation and the type check only: the run stops at its first host call (nothing is called). A script that fails
   * them is answered and recorded as any run that does; one that passes is not recorded, and comes back `checked`.
   */
  checkOnly?: boolean;
}

export interface RunOnce {
  status: ScriptStatus;
  /** `checkOnly`: the script passed validation and the type check (nothing ran, nothing was recorded). */
  checked?: true;
  /** Wall time of the run (ms). */
  elapsedMs: number;
  /** A batch-approval dry run: the executor's snapshot at the first planned write (or why there is none). */
  checkpoint?: { snapshot?: RunCheckpoint; atMs?: number; osPolicy: { datetime: string; seed: number } };
  result: McpToolResult;
  planned: PlannedChange[];
  draft: Draft;
  runId: string;
  /** The task the run belongs to (opened by the run when the request had none). */
  taskId: string;
  /** A dry run's calls in order (data-flow history; empty for an execute run). */
  history: RunCall[];
  tenantId: string;
  /** A dry run in an environment with policies: `blocked` and `preflight` (§8.3). */
  policy?: DryRunPolicy;
}

/** A call a policy refused during a run (the reported policy and its message). */
export interface BlockedCall {
  fn: string;
  policy: string;
  message: string;
}

/**
 * What a dry run says about policies (§8.3), when the environment has any: `blocked`, the calls a policy refused
 * during the run; `preflight`, the functions the script names by their discovery marks (`forbidden`: denied whatever
 * the arguments; `restricted`: some calls may be denied; `allowed`: no policy applies). Planned calls carry their own
 * `policy`.
 */
export interface DryRunPolicy {
  blocked: BlockedCall[];
  preflight: { forbidden?: Array<{ fn: string; reason: string }>; restricted?: Array<{ fn: string; reason: string }>; approval?: Array<{ fn: string; reason: string; when?: string }>; allowed?: string[] };
}

/** A script's tool call through the pipeline (scripts: `planned`, `pace`, `position`, `signal`). */
type InvokeFn = (t: ToolDef, args: Record<string, unknown>, opts: InvokeOptions) => Promise<ToolOutcome>;

/**
 * B1 (0.3.4): the read responses of one run_script call's dry run, for that call's execute pass. A read with the same
 * function, arguments and page position gets the dry run's response (the n-th such read the n-th response) until the
 * execute pass makes its first write; from then on every call goes upstream. Successful reads only; never shared
 * between run_script calls.
 */
class ReadReplay {
  private readonly byKey = new Map<string, ToolOutcome[]>();
  private stopped = false;

  static key(tool: string, args: Record<string, unknown>, position: unknown): string {
    return `${tool}|${stableJson(args)}|${position === undefined ? '' : stableJson(position)}`;
  }

  put(key: string, out: ToolOutcome): void {
    const list = this.byKey.get(key);
    if (list) list.push(out);
    else this.byKey.set(key, [out]);
  }

  take(key: string): ToolOutcome | undefined {
    return this.stopped ? undefined : this.byKey.get(key)?.shift();
  }

  /** The execute pass wrote: reads now see another state than the dry run's. */
  stop(): void {
    this.stopped = true;
    this.byKey.clear();
  }
}

/** JSON with object keys sorted (request identity). */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/**
 * The approved plan of an execute run: how many times each `${tool}|${argsHash}` call was planned by the dry run. Each
 * matching call in the run uses one; a call beyond its count is refused like one outside the plan.
 */
function approvedCounts(planned: PlannedChange[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of planned) {
    const k = `${p.tool}|${p.argsHash}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/** Call arguments without a confirm token (single use; next calls carry a fresh one). */
function withoutConfirm(args: Record<string, unknown>): Record<string, unknown> {
  const { confirm: _c, ...rest } = args;
  return rest;
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return { preview: s };
  }
}

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

/**
 * Monty reports an unsupported built-in as "Name `map` used when not defined": say what scripts can use
 * instead (agents otherwise retry the same call or guess).
 */
export function withBuiltinHint(error: Record<string, unknown>, contract: 1 | 2 = 1): Record<string, unknown> {
  const m = /Name `([A-Za-z_][A-Za-z0-9_]*)` used when not defined/.exec(String(error.message ?? ''));
  if (!m || error.hint) return error;
  const alt = SCRIPT_BUILTIN_ALTERNATIVES[m[1]!];
  return { ...error, hint: `${alt ? `${m[1]} is not available in scripts: ${alt}. ` : ''}${scriptBuiltinsLine(contract)}` };
}

/** Attributes agents try on a caught tool error (the sandbox's exceptions carry none). */
const ERROR_ATTRS = new Set(['code', 'next', 'fields', 'retry', 'retry_after_ms', 'plan', 'message', 'closest', 'error_id', 'upstream']);

/**
 * Contract 2: type-check messages in the agent's terms. The prelude's private type names become the namespace
 * (`Object of type \`_nr_ns_acme\` has no attribute \`get_ordr\`` → `acme has no function get_ordr`, with the closest
 * names); attribute access on a caught error points at `ops.error(e)`.
 */
export function scriptHintV2(error: Record<string, unknown>, ns: string, fns: string[], blocked: ReadonlyMap<string, { text: string }> = new Map()): Record<string, unknown> {
  let message = String(error.message ?? '');
  const out: Record<string, unknown> = { ...error };
  const missing = /Object of type `_nr_ns_([A-Za-z0-9_]+)` has no attribute `([A-Za-z_][A-Za-z0-9_]*)`/.exec(message);
  if (missing) {
    const fn = `${missing[1]}.${missing[2]}`;
    const why = blocked.get(fn);
    if (why) message = why.text;
    else {
      message = `${missing[1]} has no function ${missing[2]}.`;
      const near = closestNames(fn, fns, 3);
      out.hint = `${near.length ? `Closest: ${near.join(', ')}. ` : ''}Find functions with search_tools.`;
    }
  }
  const attr = /`(LookupError|ValueError|PermissionError|TimeoutError|RuntimeError|AttributeError)[^`]*` has no attribute `([a-z_]+)`|'(LookupError|ValueError|PermissionError|TimeoutError|RuntimeError|AttributeError)' object has no attribute '([a-z_]+)'/.exec(message);
  if (attr && ERROR_ATTRS.has(attr[2] ?? attr[4] ?? '')) out.hint = `Tool errors carry no attributes in scripts: use ops.error(e)["${attr[2] ?? attr[4]}"] (or str(e)).`;
  out.message = unmangle(message, ns);
  return out;
}

/**
 * The type checker's names for the prelude's objects in the agent's terms (B2, 0.5.1): `_nr_f_<ns>_<fn>.__call__` and
 * `bound method <ns>.<fn>` → `<ns>.<fn>`. The namespace is matched as a whole: it may contain underscores
 * (`my_shop_api`), which a generic pattern split in the wrong place.
 */
export function unmangle(message: string, ns: string): string {
  const esc = ns.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return message
    .replace(new RegExp(`_nr_f_${esc}_([A-Za-z0-9_]+)(?:\\.__call__|\\.pages|\\.page)?`, 'g'), (m, fn: string) => (m.endsWith('.page') ? `${ns}.${fn}.page` : m.endsWith('.pages') ? `${ns}.${fn}.pages` : `${ns}.${fn}`))
    .replace(/bound method /g, '')
    .replace(/_nr_ns_([A-Za-z0-9_]+)/g, '$1')
    .replace(/_nr_t_[A-Za-z0-9_]+\./g, '');
}

/** Contract 1: a type error on a function the principal may not call says why (B4, 0.5.1). */
export function blockedHint(error: Record<string, unknown>, ns: string, blocked: ReadonlyMap<string, { text: string }>): Record<string, unknown> {
  const m = /has no (?:attribute|member) `([A-Za-z_][A-Za-z0-9_]*)`/.exec(String(error.message ?? ''));
  const why = m ? blocked.get(`${ns}.${m[1]}`) : undefined;
  return why ? { ...error, message: why.text } : error;
}

/** The `plan` of a refused write (confirmation_required / prod refusal), if any. */
function planOf(data: unknown): unknown {
  return data && typeof data === 'object' && !Array.isArray(data) && 'plan' in data ? (data as { plan: unknown }).plan : undefined;
}

/** Contract 2: what a tool function returns in a script; inner dry-run writes return `{plan}` (as `dry_run: true` does in tool mode). */
/** A script call's `fields`: the projection, or the default value with a note on the run's hint when nothing matched. */
function scriptFields(value: unknown, fields: string[], list: boolean, fn: string, lists: ListReads | undefined, tool: ToolDef, listKey: string | null): unknown {
  // the value is shaped with the overlay include (scripts always get it); with `response.strict` the hint says so
  const r = projectChecked(value, fields, list);
  if (r.check) lists?.note(`${fn}: ${fieldsHint(limitCheck(r.check, tool, list, listKey))}`);
  return r.value;
}

function innerValue(ctx: RunContext, out: { value?: unknown; decision: string; tool?: ToolDef }, args: Record<string, unknown>): unknown {
  if (ctx.dryRun && out.decision === 'dry_run' && out.tool?.risk.write) return pendingValue(ctx, out, { plan: writePlan(out.tool, args, ctx.bundle.build.tools) });
  return out.value ?? null;
}

/**
 * A batch-approval dry run: a planned write's placeholder carries `pending: "nr:pending:<tool>"`, so a later write
 * whose arguments use it (a write that depends on another's result) is found in the plan and refused (v1).
 */
function pendingValue(ctx: RunContext, out: { decision: string; tool?: ToolDef }, value: unknown): unknown {
  if (!ctx.batchPlan || out.decision !== 'dry_run' || !out.tool?.risk.write || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  return { ...(value as Record<string, unknown>), pending: `${PENDING_MARK}${out.tool.name}` };
}

/** A tool's function name in its namespace (`github.issues_get` → `issues_get`). */
const fnName = (t: ToolDef): string => t.pyName.split('.').slice(1).join('.');

/**
 * The tools a script names: a function name as a word anywhere in its text (an attribute `ns.fn`, or inside a string:
 * `ops.pages("ns.fn")`, `ops.parallel([("ns.fn", …)])`, `getattr(ns, "fn")`). The run's stubs, type check and
 * namespace bindings cover these; a name the script builds at run time is still callable through `ops.parallel` and
 * `ops.pages`, and the gateway checks every call against the allowed tools either way. Words in comments only add
 * stubs, never remove any.
 */
export function scriptFunctions(code: string, tools: ToolDef[]): ToolDef[] {
  const words = new Set(code.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
  return tools.filter((t) => words.has(fnName(t)));
}

const apiCache = new Map<string, ReturnType<typeof scriptApi>>();

/** The contract-2 script API of a set of tools (stubs with docstrings, signatures, type-check declarations), cached. */
export function scriptApiFor(tools: ToolDef[], ns: string, buildHash: string, confirmTokens: boolean, includeHidden = false): ReturnType<typeof scriptApi> {
  const key = `${buildHash}|${ns}|${confirmTokens ? 1 : 0}|${includeHidden ? 'h' : ''}x1|${sha256Hex(tools.map((t) => `${t.name}:${t.defHash}`).join(','))}`;
  const hit = apiCache.get(key);
  if (hit) return hit;
  const api = scriptApi(tools, ns, { buildHash, isList: (t) => pagingPlan(t).list, example: (t) => toolExample(t), confirmTokens, extraParams: scriptExtraParams, ...(includeHidden ? { includeHidden } : {}) });
  if (apiCache.size > 100) apiCache.clear();
  apiCache.set(key, api);
  return api;
}

/** The copy-ready example of a tool (schema argument names): the compiler's checked example, else overlay/spec/defaults. */
export function toolExample(t: ToolDef): Record<string, unknown> | null {
  const c = t.checkedExample;
  if (c && c.runs !== false) return c.arguments;
  return exampleArgs(t);
}

/**
 * Contract-2 `run_script` description (contract-v2 §5), per server: what the functions return, the paging and error
 * idioms, writes, the helpers and built-ins, and an example built from this server's own functions (a lookup by id
 * with its NotFound handling, and a list walked with `.pages()`). The example is executed in the tests.
 */
export function runScriptDescriptionV2(ctx: RunContext, tools: ToolDef[]): string {
  const ns = ctx.server.slug.replace(/-/g, '_');
  const reads = tools.filter((t) => !t.risk.write && t.kind !== 'composite');
  const withEx = (t: ToolDef) => toolExample(t) !== null;
  const lookup = reads.find((t) => withEx(t) && t.binding.type === 'http' && /\{[^}]+\}$/.test(t.binding.pathTemplate) && !pagingPlan(t).list);
  const list = reads.find((t) => withEx(t) && pagingPlan(t).list);
  const lines = [
    `Run a short Python script against the ${apiLabel(ctx.bundle.server.name)} and return a JSON value with \`return\`. Functions are ${ns}.<fn>(name=value, ...) (keyword arguments; find them with search_tools) and return plain data (dicts/lists).`,
    `Lists: ${ns}.<fn>.pages(..., max_items=500) returns the items of every page; ${ns}.<fn>.page(...) returns a Result (.data, .items, .page.next_cursor, .next()).`,
    'Errors raise NotFound, InvalidArgs, Forbidden, WritesDisabled, ConfirmationRequired, RateLimited, Timeout or UpstreamError (ToolError catches all): str(e) says what failed and the next call; ops.error(e) gives {code, next, fields, retry, plan}.',
    'Writes: mode="dry_run" returns the plan without changing anything; destructive changes then need the confirm token from error.next.',
    'ops: parallel, now, days_since, report(kind, text); time zones: to_local(iso, tz), from_local(local, tz), now_in(tz) (IANA names, real DST). No imports, files or network. ' + scriptBuiltinsLine(2),
  ];
  const ex: string[] = [];
  if (lookup) {
    const call = pyCallText(lookup, toolExample(lookup)!, ns);
    ex.push('try:', `    one = ${call}`, 'except NotFound as e:', '    return ops.error(e)["next"]');
  }
  if (list) {
    const args = toolExample(list)!;
    const call = pyCallText(list, args, ns).replace(/\)$/, `${Object.keys(args).length ? ', ' : ''}max_items=50)`).replace(`${ns}.${list.pyName.split('.').pop()}(`, `${ns}.${list.pyName.split('.').pop()}.pages(`);
    ex.push(`rows = ${call}`);
  }
  if (ex.length) {
    ex.push(`return {${[lookup ? '"one": one' : '', list ? '"count": len(rows)' : ''].filter(Boolean).join(', ')}}`);
    lines.push('', 'Example:', ...ex.map((l) => `  ${l}`), '');
  }
  return lines.join('\n');
}

/**
 * Contract 2, code mode: list reads a script stopped while the API had more, so the run says its result may be
 * incomplete. A direct call (`ns.list_x(…)`) without a page size returns the upstream's first page only; a
 * `.page()` / `.pages(max_items=…)` walk
 * whose last `next_cursor` was never followed stopped early (the max_items cap, or the script did not page on).
 * Items are counted per walk (a cursor chain from its first page), so two walks over one list do not add up.
 */
export class ListReads {
  private readonly firstPageOnly = new Map<string, number>();
  /** per function: each open walk's next cursor → the items that walk read so far (empty: every walk read to the end) */
  private readonly open = new Map<string, Map<string, number>>();
  private readonly extra = new Set<string>();

  /** A note a call's result carried (an upstream that repeated its cursor). */
  note(text: string): void {
    this.extra.add(text);
  }

  seen(fn: string, paged: boolean, cursor: string | null, page: { count: number; has_more: boolean; next_cursor: string | null } | null, sized = false): void {
    if (!page) return;
    if (!paged) {
      if (page.has_more && cursor === null && !sized) this.firstPageOnly.set(fn, page.count);
      return;
    }
    const walks = this.open.get(fn) ?? new Map<string, number>();
    const before = cursor ? (walks.get(cursor) ?? 0) : 0;
    if (cursor) walks.delete(cursor);
    if (page.has_more && page.next_cursor) walks.set(page.next_cursor, before + page.count);
    this.open.set(fn, walks);
  }

  /** One sentence per list function, at most 3. */
  notes(): string[] {
    const out: string[] = [];
    for (const [fn, n] of this.firstPageOnly) if (!(this.open.get(fn)?.size === 0)) out.push(`${fn}(…) returned its first page only (${n} items; more exist): ${fn}.pages(…) reads all.`);
    for (const [fn, walks] of this.open) if (walks.size) out.push(`${fn} pages stopped after ${Math.max(...walks.values())} items while more exist (max_items, or no .next()).`);
    out.push(...this.extra);
    return out.slice(0, 3);
  }
}

/** Python keyword names → schema argument names (contract 2: snake_case, D8; contract 1: keyword-safe names). */
function mapPyArgs(t: ToolDef, kwargs: Record<string, unknown>, snake: boolean): Record<string, unknown> {
  const map = pyArgMap(t, { snake });
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(kwargs)) out[map[k] ?? k] = v;
  return out;
}

/** Whether a JSON Schema admits `null` (then `None` is passed on as `null`). */
function acceptsNull(s: unknown): boolean {
  if (!s || typeof s !== 'object') return true;
  const o = s as Record<string, unknown>;
  if (o.nullable === true || o.type === 'null' || (Array.isArray(o.type) && o.type.includes('null'))) return true;
  if (Array.isArray(o.enum)) return o.enum.includes(null);
  if ('const' in o) return o.const === null;
  for (const k of ['anyOf', 'oneOf'] as const) if (Array.isArray(o[k])) return (o[k] as unknown[]).some(acceptsNull);
  return !('type' in o) && !('$ref' in o) && !('properties' in o) && !('items' in o) && !Array.isArray(o.allOf);
}

/**
 * B1 (0.5.1): `None` for an optional argument is the argument left out, as the published signatures promise
 * (`cursor: str | None = None`), so the usual paging loop (`cursor = None` … `f(cursor=cursor)`) works. Kept as
 * `null` for a required argument (the API's own error) and where the schema admits null.
 */
export function withoutNone(t: ToolDef, args: Record<string, unknown>): Record<string, unknown> {
  const props = (t.inputSchema.properties ?? {}) as Record<string, unknown>;
  const req = new Set(Array.isArray(t.inputSchema.required) ? (t.inputSchema.required as string[]) : []);
  return Object.fromEntries(Object.entries(args).filter(([k, v]) => v !== null || req.has(k) || (k in props && acceptsNull(props[k]))));
}

/**
 * Contract 2: the arguments of a script call. The contract-2 arguments of tool mode (`cursor`, `limit`, `fields`; D6)
 * are taken out and checked as there (B2, 0.5.1: they were advertised but refused in scripts): `limit` is the upstream
 * page size, `fields` is applied to the value the function returns, `cursor` is a page.next_cursor (or an upstream
 * token). `None` means not given.
 */
export function scriptArgs(t: ToolDef, kwargs: Record<string, unknown>, plan: PagingPlan = pagingPlan(t)): { args: Record<string, unknown>; cursor: string | undefined; fields: string[] | undefined; issues: ArgIssue[] } {
  const raw = { ...kwargs };
  // Result.next() passes the cursor as `cursor` even where the contract-2 name is `nr_cursor`
  if (plan.names.cursor && plan.names.cursor !== 'cursor' && typeof raw.cursor === 'string' && isNeurouterCursor(raw.cursor) && raw[plan.names.cursor] === undefined) {
    raw[plan.names.cursor] = raw.cursor;
    delete raw.cursor;
  }
  const own = splitArgs(plan, withoutNone(t, mapPyArgs(t, raw, true)));
  return { args: own.upstream, cursor: own.cursor, fields: own.fields, issues: own.issues };
}

/**
 * Contract 2: the keyword arguments a script function takes beyond the API's own (B2, 0.5.1): the `cursor`,
 * `limit` and `fields` of the tool-mode schema (D6), so the signatures match what tools/list and search_tools say.
 * `where` stays a tool-mode argument (scripts filter in Python).
 */
export function scriptExtraParams(t: ToolDef): Array<{ py: string; type: string; doc: string }> {
  if (t.kind === 'composite') return [];
  const plan = pagingPlan(t);
  const props = (t.inputSchema.properties ?? {}) as Record<string, unknown>;
  const out: Array<{ py: string; type: string; doc: string }> = [];
  if (plan.list && plan.names.cursor && !(plan.names.cursor in props)) out.push({ py: plan.names.cursor, type: 'str | None', doc: 'page.next_cursor of the previous call; repeat the other arguments unchanged.' });
  if (plan.names.limit && plan.size && plan.names.limit !== plan.size.arg && !(plan.names.limit in props)) out.push({ py: plan.names.limit, type: 'int | None', doc: 'Items per page.' });
  if (!(plan.names.fields in props)) out.push({ py: plan.names.fields, type: 'list[str] | None', doc: `Return only these fields (dot paths${plan.list ? ', per item' : ''}, e.g. ["id","customer.name"]).` });
  return out;
}
