import { APPROVAL_STATUS_TOOL } from '../approvals/batch.js';
import { CALL_TOOL, META_CALL_ID, META_NEXT_TOOLS, META_TASK_ID, META_TOOL_NAMES, OPS_TOOLS, opsMcpName, READ_RESULT, REPORT, RUN_SCRIPT, scriptBuiltinsLine, SEARCH_RESULT_CHARS, SEARCH_TOOLS, type OpsTool, type ToolDef } from '@neurouter/shared';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import { newId } from '../../kernel/lib/ids.js';
import type { RunContext } from '../pipeline/context.js';
import { errorResult } from '../pipeline/errors.js';
import type { ArgValidator } from '../pipeline/arg-validate.js';
import { resolveVisibleTool } from '../pipeline/pipeline.js';
import { applyArgTransforms } from '../http/request-builder.js';
import type { Confirmer, McpToolResult, Pipeline } from '../pipeline/pipeline.js';
import { nameCoverage, stemWords, type ToolSearchService } from '../search/search.service.js';
import { APPROVAL_WHEN_DEFAULT, type PolicyMarkStatus } from '../pipeline/policy-marks.js';
import { scriptApiFor, toolExample, type ScriptRunner } from '../code/run-script.js';
import { firstSentence, pyCallText } from '@neurouter/compiler';
import { opFor, opsDefinition, reportEnabled, type OpsOp, type OpsTools } from '../ops/ops.js';
import type { TaskTracker } from '../tasks/tracker.js';
import { errorDraft, okDraft, type ArgIssue, type Draft } from '../envelope/draft.js';
import { EnvelopeRenderer, errorInfoFor, TypedSchemaIssues } from '../envelope/render.js';
import { closestNames, exampleArgs } from '../envelope/relations.js';
import { TaskStateSource } from '../envelope/state.js';
import { BUDGET } from '../envelope/types.js';
import { v1Result, withExtraText } from '../envelope/v1.js';
import { agentInputSchema, listedTools, visibleTools, type Surface } from './surface.js';
import { BATCH_MAX, readCallShape } from './call-shape.js';
import type { ErrorInfo } from '../envelope/types.js';
import { ARG_LIMITS, cutWellFormed, findIllFormed, illFormedText, pointerOf, printable } from '../../kernel/lib/well-formed.js';
import { joinHints } from '../envelope/hint.js';
import { ADAPTIVE_GAP, adaptiveCount, coverage, matchCount, matchLabel, parseSearchArgs, scopeTie, SEARCH_DEPTH, searchPageTotal, SEARCH_MAX_LIMIT, serverWords, WEAK_COVERAGE, type MatchLabel } from './search-answer.js';
import { pagingPlan } from '../paging/plan.js';
import type { ErrorEvents } from '../pipeline/errors.js';
import { listFiltersOn } from '../paging/where.js';
import { LIST_BUDGET_FLOOR } from '../paging/fit.js';

export interface DispatchDeps {
  pipeline: Pipeline;
  ops: OpsTools;
  scripts: ScriptRunner;
  search: ToolSearchService;
  tracker: TaskTracker;
  audit: AuditRecorder;
  args: ArgValidator;
  now: () => number;
  /** contract 2: typed outputSchema mismatches (shared with tools/list) */
  typedIssues?: TypedSchemaIssues;
  /** tools/list changed (a typed outputSchema was dropped): notify open streams */
  onToolsChanged?: () => void;
  log?: { warn: (o: object, m: string) => void };
  /** contract 2: throw on envelopes that fail the envelope schema or a budget (tests) */
  strictEnvelopes?: boolean;
  /** error ids for invalid `search_tools` / `call_tool` requests (neurouter_explain_error), like tool errors */
  errors?: ErrorEvents;
}

export type DispatchResult =
  | { kind: 'result'; result: McpToolResult }
  | { kind: 'input_required'; result: unknown }
  /** Unknown tool on a direct call: JSON-RPC -32602 in contract 1 (Hub behaviour); an envelope in contract 2. */
  | { kind: 'unknown'; message: string };

export interface SearchItem {
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  write: boolean;
  destructive?: boolean;
  inputSchema?: Record<string, unknown>;
  /** Compact arguments (`owner*: string, state?: "open"|"closed"`), json format. */
  args?: string;
  pySignature?: string;
  pyName?: string;
  score: number;
  /** cosine similarity from the vector index (null: keyword-only, or an ops tool); contract-2 structuredContent only */
  similarity?: number | null;
  /** the API tool behind the hit (absent for ops tools) */
  tool?: ToolDef;
  /** Policies deny this tool for the caller (`forbidden`) or some of its calls (`restricted`); absent: no policy applies. */
  /** A policy mark; `conditional` approvals only apply to some calls (`when` says which). */
  policy?: { status: PolicyMarkStatus; reason: string; conditional?: true; when?: string };
}

/**
 * A forbidden hit ranks as if its fused score were this much lower: below usable tools that match about as well (a
 * near-tie, half the adaptive cut's gap), never below clearly worse ones. Chosen on the 127-query labelled set with
 * random policy sets: it never pushed a hit out of the top 8, where a factor of 0.9 did.
 */
export const FORBIDDEN_RANK_PENALTY = ADAPTIVE_GAP / 2;
/** Longest policy reason shown in a search hit. */
const POLICY_REASON_CHARS = 200;

/**
 * Ranked hits with forbidden ones scored `FORBIDDEN_RANK_PENALTY` lower (stable otherwise). A forbidden hit the query
 * names (every word of its name asked for, `delete a repository` → `repos_delete`) keeps its place: the agent asked
 * for that tool, and the tools that would pass it are not substitutes.
 */
export function demoteForbidden<T extends Pick<SearchItem, 'name' | 'score' | 'policy'>>(items: readonly T[], query: string): T[] {
  const words = new Set(stemWords(query));
  const rank = (h: T) => (h.policy?.status === 'forbidden' && nameCoverage(words, h.name) < 1 ? h.score - FORBIDDEN_RANK_PENALTY : h.score);
  return items.map((h, i) => ({ h, i })).sort((a, b) => rank(b.h) - rank(a.h) || a.i - b.i).map((x) => x.h);
}

/** The one-line note a search hit carries for a policy mark (text renderings and docstrings). */
export function policyNote(p: NonNullable<SearchItem['policy']>): string {
  if (p.status === 'forbidden') return `Blocked by policy for you: ${p.reason}`;
  if (p.status !== 'approval') return p.reason;
  return p.conditional ? `May need approval ${p.when ?? APPROVAL_WHEN_DEFAULT} (the call then returns an approval link): ${p.reason}` : `Needs approval (the call returns an approval link): ${p.reason}`;
}

/**
 * The MCP boundary check (every `tools/call`: API tools, `call_tool` and its batches, `run_script` code and inputs,
 * `search_tools` queries, ops tools): a tool name or argument that is not well-formed Unicode (a lone UTF-16
 * surrogate, which JSON can spell as `"\ud800"`), or arguments nested or sized past `ARG_LIMITS`, is `invalid_args`
 * naming the path; nothing runs. Such a string has no UTF-8 form: it cannot be hashed (RFC 8785), audited as sent
 * or passed upstream faithfully. Null when the call is fine.
 */
export function illFormedCall(name: string, args: Record<string, unknown>): { name: string; out: Routed } | null {
  const shown = printable(name);
  let at: string;
  let why: string;
  let issue: ArgIssue;
  if (!name.isWellFormed()) {
    at = 'the tool name';
    why = 'is not valid Unicode text (it contains a lone UTF-16 surrogate)';
    issue = { path: '', keyword: 'wellFormed', params: { field: 'name', problem: 'lone_surrogate' }, message: `the tool name ${why}` };
  } else {
    const f = findIllFormed(args, ARG_LIMITS);
    if (!f) return null;
    at = pointerOf(f.path) || 'the arguments';
    why = illFormedText(f);
    issue = { path: pointerOf(f.path), keyword: 'wellFormed', params: { problem: f.problem }, message: why };
  }
  const message = `Invalid arguments for ${shown}: ${at} ${why}`;
  const text = `${message}; nothing was called. Send text as valid UTF-8 (in JSON, a \\uD800-\\uDFFF escape must be half of a surrogate pair).`;
  const safe = name.toWellFormed();
  return { name: safe, out: { kind: 'reply', result: errorResult(text, null, 'invalid_args'), draft: errorDraft({ code: 'invalid_args', message, text: text.length <= BUDGET.messageChars ? text : cutWellFormed(`${message}; nothing was called.`, BUDGET.messageChars), name: safe, args: {}, issues: [issue], next: [] }) } };
}

/** What a route produced before rendering: both renderings, or a protocol-level answer. */
type Routed =
  | {
      kind: 'reply';
      result: McpToolResult;
      draft: Draft;
      /** the API tool behind the answer (typed outputSchema, write state) */
      tool?: ToolDef | null;
      /** contract 2 renders `call_tool` as the inner call */
      as?: { name: string; args: Record<string, unknown> };
      /** v1: may carry the one-time begin_task tip */
      tip?: boolean;
    }
  | { kind: 'input_required'; result: unknown }
  | { kind: 'unknown'; message: string };

/**
 * `tools/call` router: meta-tools (`search_tools`, `call_tool`, `run_script`), ops tools
 * (`neurouter_*`) and API tools (the pipeline). Also used by the console's test-search box.
 *
 * Every route answers in both renderings (v1 result + contract-neutral draft); `finish` is the single place
 * that picks the session's contract: the v1 result as is, or the contract-2 envelope from the renderer.
 */
export class Dispatcher {
  readonly typedIssues: TypedSchemaIssues;
  private readonly renderer: EnvelopeRenderer;

  constructor(private readonly d: DispatchDeps) {
    this.typedIssues = d.typedIssues ?? new TypedSchemaIssues();
    this.renderer = new EnvelopeRenderer({
      // the state block is counted in the task row (works across instances); calls without a task use memory
      state: new TaskStateSource(d.tracker),
      typed: this.typedIssues,
      closest: (ctx, name) => this.closest(ctx, name),
      onSchemaMismatch: (ctx, tool, errors) => {
        void d.ops.recordToolIssue(ctx, tool.name, `The response does not match the typed outputSchema; the tool is now listed without it. ${errors.slice(0, 3).join('; ')}`.slice(0, 500), { errors }).catch(() => {});
        d.onToolsChanged?.();
      },
      log: d.log ?? { warn: () => {} },
      now: d.now,
      strict: d.strictEnvelopes ?? false,
    });
  }

  async call(ctx: RunContext, name: string, args: Record<string, unknown>, surface: Surface, confirmer: Confirmer | null, signal?: AbortSignal): Promise<DispatchResult> {
    const refused = illFormedCall(name, args);
    if (refused) return this.finish(ctx, refused.name, {}, refused.out);
    return this.finish(ctx, name, args, await this.route(ctx, name, args, surface, confirmer, signal));
  }

  /** The one exit of every tools/call answer: contract 1 → the v1 result; contract 2 → the envelope. */
  private async finish(ctx: RunContext, name: string, args: Record<string, unknown>, out: Routed): Promise<DispatchResult> {
    if (out.kind === 'input_required') return out;
    if (ctx.contract === 2 && out.kind === 'reply') await this.withErrorId(ctx, name, out);
    if (ctx.contract === 2) {
      // contract 2: unknown tools are an envelope (`unknown_tool` + closest + next), never a JSON-RPC error
      const reply = out.kind === 'unknown' ? { draft: errorDraft({ code: 'unknown_tool', message: out.message, name, args }), tool: null, as: undefined } : out;
      const target = reply.as ?? { name, args };
      const result = await this.renderer.render(ctx, { name: target.name, args: target.args, tool: reply.tool ?? null, draft: reply.draft }, ctx.outputSchema ?? 'envelope');
      this.labelTask(ctx, target.name, target.args, reply.tool ?? null, result);
      return { kind: 'result', result };
    }
    if (out.kind === 'unknown') return out;
    return { kind: 'result', result: out.tip ? await this.tip(ctx, name, out.result) : out.result };
  }

  /**
   * An invalid `search_tools` / `call_tool` request (the envelope, before any tool runs) gets an error id like a tool
   * error, so `neurouter_explain_error` works on it too (0.5.1).
   */
  private async withErrorId(ctx: RunContext, name: string, out: Extract<Routed, { kind: 'reply' }>): Promise<void> {
    const e = out.draft.error;
    if (!e || e.errorId || e.code !== 'invalid_args' || !this.d.errors || (name !== SEARCH_TOOLS && name !== CALL_TOOL)) return;
    if (out.as && out.as.name !== CALL_TOOL) return; // an inner call's own error (the pipeline gave it its id)
    try {
      e.errorId = await this.d.errors.record({ tenantId: ctx.tenantId, taskId: ctx.taskId, auditId: null, toolName: name, code: 'invalid_args', detail: { tool: name, environment: ctx.environment.slug, errors: (e.text ?? e.message).slice(0, 500) }, scope: { serverId: ctx.server.id, environmentId: ctx.environment.id, credentialKey: ctx.credentialKey } });
    } catch {
      // the answer does not depend on it
    }
  }

  /**
   * Contract 2 (D1): without begin_task, an inferred task is labelled from its first calls: the first search
   * query (`Find: …`), else the first API tool's title. Only while the task has neither goal nor label.
   */
  private labelTask(ctx: RunContext, name: string, args: Record<string, unknown>, tool: ToolDef | null, result: McpToolResult): void {
    if (!ctx.taskId || ctx.framing === 'explicit') return;
    const call = ((result.structuredContent as { state?: { call?: number } } | undefined)?.state?.call ?? 99) as number;
    if (call > 3) return;
    const queries = name === SEARCH_TOOLS ? (typeof args.query === 'string' ? [args.query] : Array.isArray(args.queries) ? args.queries.filter((q): q is string => typeof q === 'string') : []) : [];
    const goal = queries.length ? `Find: ${queries.join('; ')}` : tool && tool.kind !== 'composite' ? tool.title || tool.name : null;
    if (goal) void this.d.tracker.labelOnce(ctx.taskId, ctx.tenantId, goal).catch(() => {});
  }

  /** v1: first call in an inferred task gets a one-time begin_task tip (§11.3). */
  private async tip(ctx: RunContext, name: string, r: McpToolResult): Promise<McpToolResult> {
    if (!ctx.taskId || name === opsMcpName('begin_task')) return r;
    const t = ctx.framing === 'inferred' && (await this.d.tracker.takeHint(ctx.taskId));
    if (!t) return r;
    const meta = { ...(r._meta ?? {}) };
    meta[META_NEXT_TOOLS] = [...new Set([...((meta[META_NEXT_TOOLS] as string[] | undefined) ?? []), 'neurouter_begin_task'])];
    return withExtraText(r, 'Tip: call neurouter_begin_task(goal) so this work is tracked as one task.', meta);
  }

  private async route(ctx: RunContext, name: string, args: Record<string, unknown>, surface: Surface, confirmer: Confirmer | null, signal?: AbortSignal): Promise<Routed> {
    if (name === SEARCH_TOOLS) return { kind: 'reply', ...(await this.searchReply(ctx, args, surface)), tip: true };
    if (name === RUN_SCRIPT) {
      if (!surface.code) return { kind: 'unknown', message: `Unknown tool: ${name}` };
      const r = await this.d.scripts.run({ ...ctx, mode: 'code' }, args, confirmer, signal);
      if (r.inputRequired) return { kind: 'input_required', result: r.inputRequired };
      return { kind: 'reply', result: r.result, draft: r.draft };
    }
    if (name === APPROVAL_STATUS_TOOL && surface.tools.some((t) => t.name === APPROVAL_STATUS_TOOL)) {
      const r = await this.d.scripts.approvalStatus(ctx, args);
      return { kind: 'reply', result: r.result, draft: r.draft };
    }
    if (name === CALL_TOOL) {
      if (surface.discovery !== 'search' && surface.mode === 'code') return { kind: 'unknown', message: `Unknown tool: ${name}` };
      if (ctx.contract === 2) return this.callToolV2(ctx, args, surface, confirmer, signal);
      const inner = typeof args.name === 'string' ? args.name : '';
      const innerArgs = args.arguments === undefined ? {} : args.arguments;
      if (!inner || typeof innerArgs !== 'object' || innerArgs === null || Array.isArray(innerArgs)) {
        const message = 'call_tool needs { name: string, arguments?: object }';
        const issues = !inner ? [{ path: '', keyword: 'required', params: { missingProperty: 'name' }, message: 'required' }] : [{ path: '/arguments', keyword: 'type', params: { type: 'object' }, message: 'must be object' }];
        return { kind: 'reply', result: errorResult(message, null, 'invalid_args'), draft: errorDraft({ code: 'invalid_args', message, text: `${message}; nothing was called.`, name: CALL_TOOL, args, issues, next: inner ? [{ tool: CALL_TOOL, args: { name: inner, arguments: {} } }] : [] }) };
      }
      return this.callOne(ctx, inner, innerArgs as Record<string, unknown>, confirmer, signal);
    }
    const op = opFor(ctx, name);
    // contract 2 also answers the unlisted v1 names (begin/end_task, whoami, explain_error, get_examples, read_result; contract-v2 §1)
    if (op) {
      const r = await this.d.ops.call(ctx, op, args);
      return { kind: 'reply', result: r.result, draft: r.draft, tip: true };
    }
    const composite = await this.composite(ctx, name, args, confirmer, signal);
    if (composite) return composite;
    // a tool that is not on the surface is still callable directly when visible (clients may cache lists)
    const out = await this.d.pipeline.invoke(ctx, name, args, { confirmer, ...(signal ? { signal } : {}) });
    if (out.unknown && ctx.contract !== 2) return { kind: 'unknown', message: `Unknown tool: ${name}` };
    if (out.inputRequired) return { kind: 'input_required', result: out.inputRequired };
    return { kind: 'reply', result: out.result, draft: out.draft, tool: out.tool ?? null, tip: true };
  }

  /** One `call_tool` call (both contracts): meta tools refused, ops tools, composites, then the pipeline. */
  private async callOne(ctx: RunContext, inner: string, innerArgs: Record<string, unknown>, confirmer: Confirmer | null, signal?: AbortSignal): Promise<Routed> {
    if ((META_TOOL_NAMES as readonly string[]).includes(inner)) {
      const message = `call_tool cannot call ${inner}`;
      return { kind: 'reply', result: errorResult(message, null, 'invalid_args'), draft: errorDraft({ code: 'invalid_args', message, text: `call_tool cannot call ${inner}; call ${inner} directly. Nothing was called.`, name: CALL_TOOL, args: { name: inner, arguments: innerArgs }, next: [{ tool: inner, args: innerArgs }] }) };
    }
    const as = { name: inner, args: innerArgs };
    const op = opFor(ctx, inner);
    if (op) {
      const r = await this.d.ops.call(ctx, op, innerArgs);
      return { kind: 'reply', result: r.result, draft: r.draft, as, tip: true };
    }
    const composite = await this.composite(ctx, inner, innerArgs, confirmer, signal);
    if (composite) return composite.kind === 'reply' ? { ...composite, as } : composite;
    const out = await this.d.pipeline.invoke({ ...ctx, via: ctx.via === 'eval' ? 'eval' : 'call_tool' }, inner, innerArgs, { confirmer, ...(signal ? { signal } : {}) });
    if (out.inputRequired) return { kind: 'input_required', result: out.inputRequired };
    return { kind: 'reply', result: out.result, draft: out.draft, tool: out.tool ?? null, as, tip: true };
  }

  /**
   * Contract 2 `call_tool`: `{name, arguments}`; an unambiguous misplaced shape read as the call it means (the hint
   * says so); `{calls: […]}` a batch. Anything else is `invalid_args` with one valid call.
   */
  private async callToolV2(ctx: RunContext, args: Record<string, unknown>, surface: Surface, confirmer: Confirmer | null, signal?: AbortSignal): Promise<Routed> {
    void surface;
    const shape = readCallShape(args);
    if (shape.kind === 'batch') return this.batch(ctx, args, shape.calls, confirmer, signal);
    if (shape.kind === 'invalid') {
      const message = `call_tool: ${shape.problem}`;
      const known = shape.name ? visibleTools(ctx).find((t) => t.name === shape.name) : undefined;
      const sample = known ?? visibleTools(ctx).find((t) => !t.risk.write && t.kind !== 'composite' && toolExample(t));
      const over = Array.isArray(args.calls) && args.calls.length > BATCH_MAX;
      const next = callToolRepair(args) ?? (over ? [] : shape.name && !known ? [{ tool: CALL_TOOL, args: { name: shape.name, arguments: {} } }] : sample ? [{ tool: CALL_TOOL, args: { name: sample.name, arguments: toolExample(sample) ?? {} } }] : []);
      const text = over ? `call_tool takes at most ${BATCH_MAX} calls (got ${(args.calls as unknown[]).length}); nothing was called. Send the first ${BATCH_MAX}, then the rest.` : `${message}. Pass {"name": "<tool>", "arguments": {…}} or {"calls": [{"name", "arguments"}, …]}; nothing was called.`;
      return { kind: 'reply', result: errorResult(message, null, 'invalid_args'), draft: errorDraft({ code: 'invalid_args', message, text: text.length <= BUDGET.messageChars ? text : `${message}; nothing was called.`.slice(0, BUDGET.messageChars), name: CALL_TOOL, args, issues: [{ path: shape.path, keyword: 'shape', params: {}, message: shape.problem }], next }) };
    }
    const out = await this.callOne(ctx, shape.name, shape.arguments, confirmer, signal);
    if (!shape.misplaced || out.kind !== 'reply') return out;
    // read as the call it means: say so, so the next call can use the right shape
    const read = `Read as call_tool({"name":${JSON.stringify(shape.name)},"arguments":{…}}); pass name and arguments at the top level.`;
    const hint = out.draft.hint ? `${read} ${out.draft.hint}` : read;
    return { ...out, draft: { ...out.draft, hint: hint.length <= BUDGET.hintChars ? hint : read } };
  }

  /**
   * Contract 2 `call_tool({calls})`: 1–10 calls, each through the same route as a single call (policy pipeline,
   * audit, write and confirm rules per item). Reads run concurrently; writes run one at a time, in order. Results come
   * back in order, each `{name, ok, data, page, truncated, error[, hint]}`; a batch over BATCH_CHARS leaves the data
   * of its largest items out (marked, with the call that returns each).
   */
  private async batch(ctx: RunContext, args: Record<string, unknown>, calls: Array<{ name: string; arguments: Record<string, unknown> }>, confirmer: Confirmer | null, signal?: AbortSignal): Promise<Routed> {
    const outs: Routed[] = new Array(calls.length);
    const isWrite = (n: string) => Boolean(resolveVisibleTool(ctx, n)?.risk.write);
    // a one-call approval inside a batch answers its item (approval_pending); the batch is not turned into an elicitation
    const { approvalLink: _link, ...itemCtx } = ctx;
    const run = async (i: number) => {
      outs[i] = await this.callOne(itemCtx, calls[i]!.name, calls[i]!.arguments, confirmer, signal);
    };
    const writes = calls.map((c, i) => (isWrite(c.name) ? i : -1)).filter((i) => i >= 0);
    const reads = calls.map((_, i) => i).filter((i) => !writes.includes(i));
    await Promise.all([...reads.map(run), (async () => {
      for (const i of writes) await run(i);
    })()]);
    type Item = { name: string; ok: boolean; data: unknown; page: unknown; truncated: unknown; error: ErrorInfo | null; hint?: string };
    const results: Item[] = [];
    const wrote: string[] = [];
    for (let i = 0; i < outs.length; i++) {
      const o = outs[i]!;
      const c = calls[i]!;
      if (o.kind === 'reply' && o.draft.ok) {
        results.push({ name: c.name, ok: true, data: o.draft.data ?? null, page: o.draft.page ?? null, truncated: o.draft.truncated ?? null, error: null, ...(o.draft.hint ? { hint: o.draft.hint } : {}) });
        if (o.draft.wrote) wrote.push(o.draft.wrote);
      } else if (o.kind === 'reply') {
        const error = await errorInfoFor(ctx, o.draft.error ?? { code: 'unavailable', message: `${c.name} failed.` }, (x, n) => this.closest(x, n));
        results.push({ name: c.name, ok: false, data: o.draft.data ?? null, page: null, truncated: null, error });
      } else {
        // an approval the client must give (elicitation) cannot be asked for inside a batch
        const error: ErrorInfo = o.kind === 'unknown'
          ? await errorInfoFor(ctx, { code: 'unknown_tool', message: o.message, name: c.name, args: c.arguments }, (x, n) => this.closest(x, n))
          : { code: 'confirmation_required', message: `${c.name} needs your user's approval, which a batch cannot ask for; nothing changed. Call it alone.`, retry: 'after_fix', next: [{ tool: c.name, args: c.arguments }] };
        results.push({ name: c.name, ok: false, data: null, page: null, truncated: null, error });
      }
    }
    // the batch's size budget: the largest successful items lose their data (one call returns each)
    let truncated: Draft['truncated'] = null;
    const size = () => JSON.stringify(results).length;
    const omitted: number[] = [];
    let omittedBytes = 0;
    while (size() > BATCH_CHARS) {
      const i = results.map((r, k) => ({ k, n: r.ok && r.data !== null ? JSON.stringify(r.data).length : 0 })).sort((a, b) => b.n - a.n)[0];
      if (!i || i.n === 0) break;
      const r = results[i.k]!;
      omittedBytes += i.n;
      results[i.k] = { ...r, data: null, page: null, truncated: { omitted_bytes: i.n, next: { tool: r.name, args: calls[i.k]!.arguments } }, hint: 'Left out to fit the batch; truncated.next returns it.' };
      omitted.push(i.k);
    }
    if (omitted.length) truncated = { items_omitted: omitted.length, omitted_bytes: omittedBytes, next: { tool: results[omitted[0]!]!.name, args: calls[omitted[0]!]!.arguments } };
    const ok = results.filter((r) => r.ok).length;
    const notFound = results.filter((r) => r.error?.code === 'not_found').length;
    const failed = results.length - ok;
    const hint = `${ok} of ${results.length} calls ok${failed ? `; ${failed} failed${notFound ? ` (${notFound} not found)` : ''}: see results[i].error` : ''}.${omitted.length ? ` ${omitted.length} result(s) left out to fit (results[i].truncated.next).` : ''}`;
    const draft = okDraft({ results }, { ...(truncated ? { truncated } : {}), hint, ...(calls.some((c) => isWrite(c.name)) ? { write: true } : {}), ...(wrote.length ? { wrote: wrote.join('; ').slice(0, 120) } : {}) });
    return { kind: 'reply', result: v1Result(JSON.stringify({ results }), { results }, {}), draft, as: { name: CALL_TOOL, args } };
  }

  /**
   * Composite tools (§8.4): the overlay script runs through code mode with the composite's arguments
   * bound as globals; every inner call goes through the pipeline under the caller's policy. The composite's own call
   * is checked first (S1): its tool kill switch and the policies on its name, tags and arguments (pipeline steps 1–6;
   * a refusal is audited as a call of the composite). The tools its overlay `calls` lists are functions of its run even
   * when hidden or outside the key's profile (docs/overlays.md, "Composites"); nowhere else.
   */
  private async composite(ctx: RunContext, name: string, args: Record<string, unknown>, confirmer: Confirmer | null, signal?: AbortSignal): Promise<Routed | null> {
    const t = resolveVisibleTool(ctx, name);
    if (!t || t.binding.type !== 'composite') return null;
    // contract 2 (D5): a composite with destructive calls takes the confirm token like run_script
    const confirm = ctx.contract === 2 && typeof args.confirm === 'string' && !('confirm' in ((t.inputSchema.properties as object | undefined) ?? {})) ? args.confirm : undefined;
    if (confirm !== undefined) args = Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'confirm'));
    const check = this.d.args.check(t.defHash, t.inputSchema, applyArgTransforms(t, args));
    if (!check.ok) {
      const message = `Invalid arguments for ${t.name}:\n- ${check.errors.join('\n- ')}`;
      return { kind: 'reply', result: errorResult(message, null, 'invalid_args'), draft: errorDraft({ code: 'invalid_args', message, tool: t, name: t.name, args, issues: check.issues }), tool: t };
    }
    const own = await this.d.pipeline.invoke(ctx, t.name, args, { policyOnly: true, ...(signal ? { signal } : {}) });
    if (!own.ok) return { kind: 'reply', result: own.result, draft: own.draft, tool: t };
    const inputs = check.value ?? applyArgTransforms(t, args);
    for (const [k, v] of Object.entries((t.inputSchema.properties ?? {}) as Record<string, { default?: unknown }>)) if (inputs[k] === undefined && v?.default !== undefined) inputs[k] = v.default;
    // the run sees the tools the overlay's `calls` lists (even hidden ones) and starts with the overlay `lib`
    const composite = { name: t.name, calls: t.binding.calls ?? [], ...(t.binding.lib ? { lib: t.binding.lib } : {}) };
    const r = await this.d.scripts.run({ ...ctx, mode: 'code', composite }, { code: t.binding.script, mode: 'execute', inputs, ...(confirm ? { confirm } : {}) }, confirmer, signal, { allowWithoutScope: true, callAs: { name: t.name, args } });
    if (r.inputRequired) return { kind: 'input_required', result: r.inputRequired };
    return { kind: 'reply', result: r.result, draft: r.draft, tool: t };
  }

  /** Nearest visible tool names for an unknown name: the search index (top 3), else name similarity. */
  async closest(ctx: RunContext, name: string): Promise<string[]> {
    const names = visibleTools(ctx).map((t) => t.name);
    const similar = closestNames(name, names, 3);
    if (similar.length) return similar;
    try {
      const res = await this.search(ctx, name.replace(/[_.-]+/g, ' '), 3, 'json', false);
      return res.tools.filter((t) => names.includes(t.name)).map((t) => t.name).slice(0, 3);
    } catch {
      return [];
    }
  }

  /** `search_tools` (§9.4): ACL before ranking (only the principal's visible tools are scored). v1 result + contract-2 draft. */
  private async searchReply(ctx: RunContext, args: Record<string, unknown>, surface: Surface): Promise<{ result: McpToolResult; draft: Draft }> {
    const start = this.d.now();
    if (ctx.contract === 2) return this.searchReplyV2(ctx, args, surface, start);
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query || query.length > 500) {
      const message = 'search_tools needs a query of 1–500 characters';
      return {
        result: errorResult(message, null, 'invalid_args'),
        draft: errorDraft({ code: 'invalid_args', message, text: `${message}; nothing was searched.`, name: SEARCH_TOOLS, args, issues: [{ path: '/query', keyword: query ? 'maxLength' : 'minLength', params: {}, message: 'must be 1–500 characters' }], next: [] }),
      };
    }
    const limit = Number.isInteger(args.limit) ? Math.min(25, Math.max(1, args.limit as number)) : 8;
    const format = args.format === 'json' || args.format === 'python' ? args.format : surface.code ? 'python' : 'json';
    const includeSchemas = args.include_schemas !== false;
    const res = await this.hits(ctx, query, limit, format, includeSchemas, false);
    const auditId = newId();
    this.d.audit.record({ ...this.d.pipeline.auditBase(ctx), id: auditId, kind: 'tool_search', toolName: SEARCH_TOOLS, decision: 'allowed', status: 'ok', decisionReason: `search:${res.mode}`, params: { query, limit, format }, output: { names: res.tools.map((t) => t.name) }, latencyMs: this.d.now() - start });
    this.d.tracker.bump(ctx.taskId, { ops_count: 0 });
    const meta: Record<string, unknown> = { [META_CALL_ID]: auditId, ...(ctx.taskId ? { [META_TASK_ID]: ctx.taskId } : {}) };
    const structured: Record<string, unknown> = { tools: res.tools.map(({ tool: _t, destructive: _d, similarity: _s, ...x }) => x), totalVisible: res.totalVisible };
    let text: string;
    if (!res.tools.length) {
      structured.hint = 'No tool matches. If the user needs something this API cannot do, call neurouter_report_unmet_need.';
      meta[META_NEXT_TOOLS] = ['neurouter_report_unmet_need'];
      text = String(structured.hint);
    } else if (format === 'python') {
      // the stubs are bare `def`s; say how to call them (gemini-3.5-flash-lite called `find_pets_by_status(...)` without the namespace)
      const ns = ctx.server.slug.replace(/-/g, '_');
      const how = surface.code ? `# In run_script call these as ${ns}.<name>(...), e.g. ${res.tools.find((t) => t.pyName && !t.pyName.startsWith('ops.'))?.pyName ?? `${ns}.<name>`}(...); helpers as ops.<name>(...).\n# ${scriptBuiltinsLine()}\n\n` : '';
      text = how + res.tools.map((t) => (t.pySignature ? `${t.pySignature}\n    """${t.description.split('\n')[0]!.slice(0, 300)}${t.policy ? `\n    ${policyNote(t.policy)}` : ''}"""` : `${t.name} — ${t.description.split('\n')[0]!.slice(0, 200)}`)).join('\n\n');
    } else {
      // the text is what most clients give the model: each hit with its arguments (required ones marked)
      text = res.tools.map((t) => `${t.name}(${t.args ?? ''}) — ${t.description.split('\n')[0]!.slice(0, 200)}${t.write ? ' (write)' : ''}${t.policy ? ` [${policyNote(t.policy)}]` : ''}`).join('\n');
      text += `\n\nArguments: name: type; "*" = required.${includeSchemas ? ' Full JSON Schemas are in structuredContent.tools[].inputSchema.' : ''}`;
    }
    return { result: v1Result(text, structured, meta), draft: okDraft(structured) };
  }

  /**
   * Contract-2 search answer (contract-v2 §4.4). `query` (one operation) answers `{tools, shown, total_matches, match,
   * near_tie?, more?}`; `queries` (1–5, one per operation) answers `{results: [{query, …the same}]}`. Each list is cut
   * at a score gap (1 to `limit` hits) unless `limit` is given; `total_matches` and `more.next` say what was left out;
   * `match` is `weak` when no hit fits the query well (cosine similarity against the embedder's calibrated floor, else
   * keyword coverage); `near_tie` names top hits that differ only by scope. Each hit: purpose, signature (Python with
   * the namespace in code mode), a copy-ready example; `detail: "full"` adds the input schema and result keys.
   * `similarity` is in structuredContent only, not in the text item (showing it to agents is untested).
   */
  private async searchReplyV2(ctx: RunContext, args: Record<string, unknown>, surface: Surface, start: number): Promise<{ result: McpToolResult; draft: Draft }> {
    const parsed = parseSearchArgs(args, SEARCH_TOOLS);
    if (!parsed.ok) {
      return {
        result: errorResult(parsed.message, null, 'invalid_args'),
        draft: errorDraft({ code: 'invalid_args', message: parsed.message, text: `${parsed.message}; nothing was searched.`, name: SEARCH_TOOLS, args, issues: parsed.issues, next: parsed.next }),
      };
    }
    const { queries, batch, limit, explicit } = parsed.req;
    const format = args.format === 'json' || args.format === 'python' ? args.format : surface.mode === 'code' ? 'python' : 'json';
    const full = args.detail === 'full';
    const groups = await Promise.all(queries.map((q) => this.hits(ctx, q, SEARCH_DEPTH, format, full, true)));
    const floor = this.d.search.weakSimilarity();
    const ignore = serverWords(ctx.server.slug, ctx.bundle.server.name ?? '');
    const budget = Math.floor((ctx.bundle.environment.limits.searchResultChars ?? SEARCH_RESULT_CHARS) / queries.length);
    const report = reportEnabled(ctx) && ctx.bundle.server.opsTools.report_unmet_need;
    const urgent: string[] = [];
    const notes: string[] = [];
    const outs = groups.map((res, i) => {
      const q = queries[i]!;
      const label = batch ? `queries[${i}]` : 'the query';
      const hits = res.tools;
      const shownN = !hits.length ? 0 : explicit ? Math.min(limit, hits.length) : adaptiveCount(hits, limit);
      const rendered = this.renderHits(ctx, hits.slice(0, shownN), format, full);
      // the group's other keys (counts, match, more) and each hit's similarity count against the budget too
      const overhead = 160 + q.length + 22 * rendered.length;
      // one tool asked for in full (not in a batch) gets the one-tool budget (P3b-03)
      const fit = fitSearchHits(rendered, Math.max(1000, budget - overhead), full, batch ? undefined : SEARCH_ONE_TOOL_CHARS - overhead);
      const shown = fit.tools.length;
      const match: MatchLabel = matchLabel(q, hits, { mode: res.mode, floor, ignore });
      // B11 (0.5.1): a weak answer counts only the hits over the same floor as the weak flag (a nonsense query matched
      // "every tool" before: the ranking always returns all of them, close together)
      const fits = (h: (typeof hits)[number]) => (res.mode === 'hybrid' && floor !== null ? (h.similarity ?? 0) >= floor : coverage(q, h, ignore) >= WEAK_COVERAGE);
      const total = !hits.length ? 0 : match === 'strong' ? Math.max(matchCount(hits), shownN) : hits.filter((h) => !h.tool || fits(h)).length;
      const more = Math.max(0, total - shown);
      const tie = match === 'strong' ? scopeTie(hits.slice(0, shownN)) : null;
      const next = { tool: SEARCH_TOOLS, args: { query: q, limit: Math.min(SEARCH_MAX_LIMIT, total), ...(full ? { detail: 'full' } : {}) } };
      if (match === 'none') {
        const near = closestNames(q.replace(/\s+/g, '_'), visibleTools(ctx).map((t) => t.name), 3);
        urgent.push(batch ? `No tool matches ${label}.` : `No tool matches.${near.length ? ` Closest: ${near.join(', ')}.` : ' Try other words.'}`);
      } else if (match === 'weak') urgent.push(`No strong match for ${label}.`);
      if (tie) notes.push(`Top hits for ${label} differ only by scope (near_tie): pick the one the user means.`);
      // a weak list keeps its counts in data; the hint does not invite paging through it
      if (more && match === 'strong') notes.push(batch ? `${label}: ${shown} of ${total} matches shown (results[${i}].more.next).` : `Showing ${shown} of ${total} matches; more: search_tools(${JSON.stringify(next.args)}).`);
      const group: Record<string, unknown> = { ...(batch ? { query: q } : {}), tools: fit.tools, shown, total_matches: total, match, ...(tie ? { near_tie: tie } : {}), ...(more ? { more: { count: more, next } } : {}) };
      const similarity = new Map(hits.slice(0, shownN).map((h) => [h.name, h.similarity ?? null]));
      return { group, fit, total, more, similarity };
    });
    const auditId = newId();
    this.d.audit.record({ ...this.d.pipeline.auditBase(ctx), id: auditId, kind: 'tool_search', toolName: SEARCH_TOOLS, decision: 'allowed', status: 'ok', decisionReason: `search:${groups[0]!.mode}`, params: { query: queries.join(' | '), ...(batch ? { queries } : {}), limit, format }, output: { names: outs.flatMap((o) => (o.group.tools as Array<{ name: string }>).map((t) => t.name)), match: outs.map((o) => o.group.match) }, latencyMs: this.d.now() - start });
    this.d.tracker.bump(ctx.taskId, { ops_count: 0 });
    const meta: Record<string, unknown> = { [META_CALL_ID]: auditId, ...(ctx.taskId ? { [META_TASK_ID]: ctx.taskId } : {}) };
    if (urgent.length) urgent.push(report ? 'If no tool fits, call neurouter_report({"kind":"unmet_need","text":"…"}).' : 'If no tool fits, tell the user.');
    // a group over its share of the character budget: the dropped detail of one hit is one exact call away
    const cut = outs.find((o) => o.fit.cut);
    let truncated: Draft['truncated'] = null;
    if (cut?.fit.single) {
      // one tool in full, cut to the one-tool budget: no other call shows more of it, so nothing points back here
      const { compact, nested, lost } = cut.fit.single;
      const name = cut.fit.tools[0]!.name;
      const left = [...(compact ? ['parameter descriptions'] : []), ...(nested ? [`fields nested below level ${nested}`] : []), ...(cut.fit.fields.some((f) => f.endsWith('doc (shortened)')) ? ['the whole docstring'] : []), ...lost.filter((k) => k !== 'input_schema' && k !== 'types')];
      urgent.push(lost.includes('input_schema') || lost.includes('types') ? `${name} is too large to show in full (${Math.max(budget, SEARCH_ONE_TOOL_CHARS)} chars); its signature lists the arguments.` : `${name} fit to ${Math.max(budget, SEARCH_ONE_TOOL_CHARS)} chars${left.length ? ` without ${left.join(', ')}` : ''}; ${nested ? 'every top-level' : 'every'} parameter is shown.`);
    } else if (cut) {
      const f = cut.fit;
      const next = { tool: SEARCH_TOOLS, args: { query: f.cut!.name, limit: 1, ...(full ? { detail: 'full' } : {}) } };
      truncated = { ...(f.omitted ? { items_omitted: f.omitted } : {}), ...(f.fields.length ? { fields: f.fields } : {}), omitted_bytes: Math.max(0, f.fullChars - JSON.stringify({ tools: f.tools, total_matches: null }).length), next };
      urgent.push(`Cut to ${budget} chars: ${f.detailed < f.tools.length ? `full detail for the top ${f.detailed} only` : 'shorter docs or schemas'}${f.omitted ? `, ${f.omitted} more hits omitted` : ''}. Use a narrower query or a smaller limit; truncated.next shows one tool in full.`);
    }
    const count = outs.reduce((n, o) => n + (o.group.shown as number), 0);
    const capped = outs.some((o) => o.total >= SEARCH_DEPTH);
    // no cursor continues a search answer (more.next does): has_more stays false so it never points at a null cursor
    const page: NonNullable<Draft['page']> = { count, total: searchPageTotal(outs.map((o) => ({ total: o.total, shown: o.group.shown as number, more: o.more })), capped), has_more: false, next_cursor: null };
    if (!count) page.scope = batch ? { queries, limit } : { query: queries[0], limit };
    // similarity: structuredContent only (the text item, which most clients give the model, leaves it out)
    const withSimilarity = (o: (typeof outs)[number]) => ({ ...o.group, tools: (o.group.tools as Array<Record<string, unknown>>).map((t) => ({ ...t, similarity: o.similarity.get(t.name as string) ?? null })) });
    const data = batch ? { results: outs.map(withSimilarity) } : withSimilarity(outs[0]!);
    const textData = batch ? { results: outs.map((o) => o.group) } : outs[0]!.group;
    const hint = joinHints([...urgent, ...notes], BUDGET.hintChars);
    return { result: v1Result('', {}, meta), draft: okDraft(data, { page, ...(truncated ? { truncated } : {}), ...(hint ? { hint } : {}), meta, textData }) };
  }

  /** Contract-2 search entries for ranked hits: purpose, signature, a copy-ready example; `full` adds schema, result keys and doc. */
  private renderHits(ctx: RunContext, shown: SearchItem[], format: 'json' | 'python', full: boolean) {
    const ns = ctx.server.slug.replace(/-/g, '_');
    // python: contract-2 signatures (snake_case keywords, D8) and docstrings, as run_script sees them
    const apiTools = shown.map((h) => h.tool).filter((t): t is ToolDef => Boolean(t) && t!.kind !== 'composite');
    const api = format === 'python' && apiTools.length ? scriptApiFor(apiTools, ns, ctx.bundle.build.hash, ctx.bundle.environment.writes.confirm === 'none') : null;
    const tools = shown.map((h) => {
      // the effect sentence (a compiled description starts with the spec summary title)
      // a fragment that is no sentence (table cells, a bare heading) gives way to the operation summary (P7)
      const effect = h.tool ? firstSentence(h.description) : '';
      const purpose = (effect && (/[.!?)]$/.test(effect) || !h.title) ? effect : '') || h.title || effect || (h.description.split('\n').find((l) => l.trim())?.trim().slice(0, 200) ?? '');
      const ex = h.tool ? (toolExample(h.tool) ?? exampleArgs(h.tool)) : null;
      const sig = h.tool && api?.signatures[h.tool.name] ? api.signatures[h.tool.name] : h.pySignature;
      const python = format === 'python' && sig;
      const signature = python ? pySignatureLine(sig!, h.pyName ?? `${ns}.${h.name}`) : `${h.name}(${h.args ?? ''})`;
      const example = ex ? (python && h.tool ? (h.tool.kind === 'composite' ? pyCall(h.pyName ?? h.tool.pyName, ex, h.tool) : pyCallText(h.tool, ex, ns)) : `${h.name}(${JSON.stringify(ex)})`) : undefined;
      const apiDoc = full && python && h.tool ? api?.docs[h.tool.name] : undefined;
      const doc = apiDoc && h.policy ? `${apiDoc}\n${policyNote(h.policy)}` : apiDoc;
      // the TypedDicts the signature names (a form or JSON body's fields; P3b-03: `body: CreateMessageRequest` alone
      // said nothing about the fields to send)
      const types = full && python && api ? usedTypes(sig!, api.types) : undefined;
      const returns = full && h.tool?.outputSchema ? topKeys(h.tool.outputSchema) : undefined;
      return {
        name: h.name,
        purpose,
        signature,
        ...(example && example.length <= 300 ? { example } : {}),
        read_only: h.readOnly,
        destructive: Boolean(h.destructive),
        ...(h.policy ? { policy: h.policy } : {}),
        ...(full && h.inputSchema ? { input_schema: h.inputSchema } : {}),
        ...(returns ? { returns } : {}),
        ...(doc ? { doc } : {}),
        ...(types ? { types } : {}),
      };
    });
    return tools;
  }

  /** Ranked search hits as the console and contract 1 show them. */
  async search(ctx: RunContext, query: string, limit: number, format: 'json' | 'python', includeSchemas: boolean): Promise<{ tools: SearchItem[]; totalVisible: number; mode: string }> {
    const r = await this.hits(ctx, query, limit, format, includeSchemas, false);
    return { ...r, tools: r.tools.map(({ tool: _t, destructive: _d, similarity: _s, ...x }) => x) };
  }

  /** Ranked hits with the API tool behind each (internal: contract-2 search entries need examples and schemas). */
  private async hits(ctx: RunContext, query: string, limit: number, format: 'json' | 'python', includeSchemas: boolean, v2: boolean): Promise<{ tools: SearchItem[]; totalVisible: number; mode: string }> {
    // contract 2 list tools show `where` only when the server turns list filters on
    const where = v2 && listFiltersOn(ctx);
    // the listed tools only: writes a credential without tools:write cannot call are not offered (B4, 0.5.1)
    const visible = listedTools(ctx).filter((t) => t.kind !== 'composite' || ctx.mode === 'code');
    const rowIds = ctx.bundle.build.toolRowIds;
    const allowed = new Map<string, string>();
    for (const t of visible) {
      const id = rowIds[t.name];
      if (id) allowed.set(id, t.name);
    }
    const { ranked, mode } = await this.d.search.search(query, allowed, limit);
    const byName = new Map(visible.map((t) => [t.name, t]));
    let items: SearchItem[] = [];
    for (const r of ranked) {
      const t = byName.get(r.name);
      if (!t) continue;
      items.push({
        name: t.name,
        title: t.title,
        description: t.description,
        readOnly: t.risk.readOnly,
        write: t.risk.write,
        destructive: t.risk.destructive,
        ...(includeSchemas && format === 'json' ? { inputSchema: v2 ? agentInputSchema(t, { where }) : t.inputSchema } : {}),
        ...(format === 'json' ? { args: argSignature(v2 ? agentInputSchema(t, { where }) : t.inputSchema, 12, where && t.kind !== 'composite' && pagingPlan(t).names.where ? [pagingPlan(t).names.where!] : []) } : {}),
        ...(format === 'python' ? { pySignature: t.pySignature, pyName: t.pyName } : {}),
        score: r.score,
        similarity: r.similarity,
        tool: t,
      });
    }
    // policy marks: forbidden and restricted tools stay listed, marked; a forbidden one drops below usable tools that
    // match about as well, so the agent sees the alternative first
    const marks = await this.d.pipeline.searchMarks(ctx, items.map((h) => h.tool!));
    if (marks.size) {
      for (const h of items) {
        const m = marks.get(h.name);
        if (m) h.policy = { status: m.status, reason: m.reason.length > POLICY_REASON_CHARS ? `${m.reason.slice(0, POLICY_REASON_CHARS - 1)}…` : m.reason, ...(m.conditional ? { conditional: true as const, when: m.when ?? APPROVAL_WHEN_DEFAULT } : {}) };
      }
      items = demoteForbidden(items, query);
    }
    // ops tools are searchable too ("neurouter" finds them all); contract 2 only finds the listed ones
    const q = query.toLowerCase();
    const words = q.match(/[a-z0-9]+/g) ?? [];
    // B11 (0.5.1): content words only ("delete a user" matched neurouter_report on "a" and "user"); an ops tool goes
    // first only when it covers the query better than the best API hit
    const content = words.filter((w) => w.length > 2);
    const bestApi = items.length ? Math.max(...items.slice(0, 3).map((h) => coverage(query, h))) : 0;
    // read_result is always available (truncated tool results point at it), so it is searchable too (contract 1)
    const searchable: OpsOp[] = v2 ? (reportEnabled(ctx) ? [REPORT] : []) : [...OPS_TOOLS.filter((o) => ctx.bundle.server.opsTools[o as OpsTool]), READ_RESULT];
    for (const op of searchable) {
      const d = opsDefinition(op);
      const hay = `${d.name} ${d.title} ${d.description}`.toLowerCase();
      const hayWords = new Set(hay.match(/[a-z0-9]+/g) ?? []);
      const matched = content.filter((w) => hayWords.has(w)).length;
      const hit = q.includes('neurouter') || (content.length > 0 && content.filter((w) => w.length > 3).some((w) => hayWords.has(w)) && matched >= Math.min(2, content.length));
      // a strong match (most query words) ranks before the API tools, so the limit does not cut it
      const strong = q.includes('neurouter') || (content.length >= 2 && matched >= Math.ceil(content.length * 0.6) && coverage(query, d) > bestApi);
      if (hit && items.length < limit + 8) items[strong ? 'unshift' : 'push']({ name: d.name, title: d.title, description: d.description, readOnly: Boolean(d.annotations.readOnlyHint), write: false, ...(includeSchemas && format === 'json' ? { inputSchema: d.inputSchema } : {}), ...(format === 'json' ? { args: argSignature(d.inputSchema) } : {}), ...(format === 'python' && d.pyName ? { pySignature: `ops.${op}(...)`, pyName: d.pyName } : {}), score: 0, similarity: null });
    }
    return { tools: items.slice(0, Math.max(limit, q.includes('neurouter') ? limit + 8 : limit)), totalVisible: visible.length, mode };
  }
}

/**
 * B6 (0.5.1): the next call for a malformed `call_tool` that keeps the agent's own calls: a batch over 10 calls is
 * split into batches of 10 (in order), and arguments written next to `arguments` (`limit`, `fields`, …) are moved into
 * it. Null when neither applies (the caller offers a sample call).
 */
export function callToolRepair(args: Record<string, unknown>): Array<{ tool: string; args: Record<string, unknown> }> | null {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (Array.isArray(args.calls) && args.calls.length > BATCH_MAX && Object.keys(args).length === 1) {
    const calls = args.calls as unknown[];
    const head = readCallShape({ calls: calls.slice(0, BATCH_MAX) });
    if (head.kind !== 'batch') return null;
    const out = [];
    for (let i = 0; i < calls.length && out.length < 3; i += BATCH_MAX) out.push({ tool: CALL_TOOL, args: { calls: calls.slice(i, i + BATCH_MAX) } });
    return out;
  }
  if (typeof args.name === 'string' && args.name && isObj(args.arguments)) {
    const extra = Object.keys(args).filter((k) => k !== 'name' && k !== 'arguments');
    if (extra.length && !extra.some((k) => k in (args.arguments as object))) return [{ tool: CALL_TOOL, args: { name: args.name, arguments: { ...(args.arguments as object), ...Object.fromEntries(extra.map((k) => [k, args[k]])) } } }];
  }
  return null;
}

/** A batch answer over this many characters leaves out the data of its largest items (~16k tokens). */
const BATCH_CHARS = 64 * 1024;

/** Hits that keep their full detail (`doc`, `input_schema`, `types`, `returns`) and example when a search result is cut. */
const SEARCH_TOP_HITS = 3;
/** A top hit's docstring is cut to this many characters when the result is still over its budget. */
const SEARCH_DOC_SHORT = 600;
/**
 * P3b-03: the budget of a search that shows one tool in full (`limit: 1`, `detail: "full"`, the `truncated.next` of a
 * cut search): a tool result's least budget (`LIST_BUDGET_FLOOR`, ~6k tokens), so a large form or JSON body
 * still shows every parameter. Before, such a tool lost its whole schema to the 8,192-char search budget, and the
 * "show it in full" call was the same call.
 */
export const SEARCH_ONE_TOOL_CHARS = LIST_BUDGET_FLOOR;
/** Parameter descriptions are cut to this many characters in a compact input schema (then dropped). */
const SCHEMA_DESC_SHORT = 80;
/** Enums longer than this are cut in a compact input schema (with a last `"…"` value). */
const SCHEMA_ENUM_MAX = 24;
/** The TypedDicts a code-mode hit shows (the ones its signature uses, then the ones those use). */
const SEARCH_TYPES_MAX = 12;

type SearchHitOut = { name: string; example?: string; doc?: string; input_schema?: unknown; types?: string; returns?: unknown } & Record<string, unknown>;

/** Keywords a compact input schema keeps: names, types, required, enums and structure (no prose, no examples). */
const SCHEMA_KEEP = new Set(['type', 'properties', 'required', 'items', 'enum', 'const', 'anyOf', 'oneOf', 'allOf', '$ref', '$defs', 'additionalProperties', 'format', 'nullable', 'default', 'description']);

/**
 * An input schema without what a call does not need: every parameter keeps its name, type, required flag and enum;
 * descriptions are cut to `desc` characters (0 drops them), examples, titles, patterns and lengths go. Objects nested
 * deeper than `depth` levels of properties are collapsed to `{type: "object", description: "N fields: …"}`.
 */
export function compactSchema(schema: unknown, desc: number, depth = Infinity): unknown {
  const walk = (x: unknown, level: number): unknown => {
    if (Array.isArray(x)) return x.map((y) => walk(y, level));
    if (!x || typeof x !== 'object') return x;
    const o = x as Record<string, unknown>;
    if (level > depth && o.properties && typeof o.properties === 'object') {
      const names = Object.keys(o.properties);
      return { type: 'object', description: `${names.length} fields: ${names.slice(0, 6).join(', ')}${names.length > 6 ? ', …' : ''}` };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (!SCHEMA_KEEP.has(k)) continue;
      if (k === 'description') {
        if (desc > 0 && typeof v === 'string' && v.trim()) out[k] = v.length <= desc ? v : `${v.slice(0, desc - 1)}…`;
      } else if (k === 'properties' || k === '$defs') {
        out[k] = v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([n, p]) => [n, walk(p, k === 'properties' ? level + 1 : level)])) : v;
      } else if (k === 'enum' && Array.isArray(v) && v.length > SCHEMA_ENUM_MAX) {
        out[k] = [...v.slice(0, SCHEMA_ENUM_MAX), '…'];
      } else if (k === 'default' && typeof v === 'string' && v.length > 40) {
        continue;
      } else out[k] = k === 'enum' || k === 'const' || k === 'required' || k === 'default' ? v : walk(v, level);
    }
    return out;
  };
  return walk(schema, 0);
}

export interface SearchFit<T> {
  tools: T[];
  omitted: number;
  fields: string[];
  detailed: number;
  fullChars: number;
  /** the best-ranked hit that lost detail (or the first dropped one): the subject of the "show one tool in full" next call */
  cut: { name: string } | null;
  /** a single hit in full was cut: whether its schema lost descriptions, and the keys it lost (no other call shows more) */
  single: { compact: boolean; nested: number | null; lost: string[] } | null;
}

/**
 * H5: fits contract-2 search hits into `budget` characters (the JSON of `{tools, total_matches}`), degrading in order:
 * hits after the top 3 lose their full detail, then their examples; the top hits' docstrings are shortened and their
 * input schemas compacted (descriptions shortened, then dropped, then deep nesting collapsed: every top-level
 * parameter stays with its type and required flag); then hits are dropped from
 * the end. At least one stays; it loses its example, result keys, docstring, types and schema in that order while it
 * alone is over. A single hit asked for in full (`oneTool`, P3b-03) is fit into the larger of `budget` and `oneTool`
 * the same way, and `single` says what it lost (there is no bigger view to point at).
 */
export function fitSearchHits<T extends SearchHitOut>(input: T[], budget0: number, full: boolean, oneTool?: number): SearchFit<T> {
  const size = (ts: T[]) => JSON.stringify({ tools: ts, total_matches: null }).length;
  const fullChars = size(input);
  const one = full && input.length === 1 && oneTool !== undefined;
  const budget = one ? Math.max(budget0, oneTool) : budget0;
  if (fullChars <= budget) return { tools: input, omitted: 0, fields: [], detailed: input.length, fullChars, cut: null, single: null };
  const tools = input.map((t) => ({ ...t }));
  const fields: string[] = [];
  const lost: string[] = [];
  let compact = false;
  let nested: number | null = null;
  // the best-ranked hit that lost detail (or was dropped): the subject of the "show one tool in full" next call
  let cutAt = Infinity;
  const mark = (i: number) => {
    cutAt = Math.min(cutAt, i);
  };
  const range = (from: number, to: number) => (to - from > 1 ? `tools[${from}-${to - 1}]` : `tools[${from}]`);
  const strip = (from: number, keys: Array<keyof SearchHitOut>, label: string) => {
    let hit = false;
    tools.slice(from).forEach((t, j) => {
      for (const k of keys) if (t[k] !== undefined) {
        delete t[k];
        hit = true;
        if (from === 0) lost.push(k as string);
        mark(from + j);
      }
    });
    if (hit) fields.push(`${range(from, tools.length)}.${label}`);
  };
  if (full) strip(SEARCH_TOP_HITS, ['doc', 'input_schema', 'types', 'returns'], 'doc');
  if (size(tools) > budget) strip(SEARCH_TOP_HITS, ['example'], 'example');
  if (size(tools) > budget) {
    let hit = false;
    tools.slice(0, SEARCH_TOP_HITS).forEach((t, j) => {
      if (typeof t.doc !== 'string' || t.doc.length <= SEARCH_DOC_SHORT) return;
      t.doc = `${t.doc.slice(0, SEARCH_DOC_SHORT)}…`;
      hit = true;
      mark(j);
    });
    if (hit) fields.push(`${range(0, Math.min(SEARCH_TOP_HITS, tools.length))}.doc (shortened)`);
  }
  // the top hits' input schemas: shorter descriptions, then none; every parameter's name, type and required flag stay
  // (a huge body, P3b-03: nested objects collapse level by level, the top-level parameters stay)
  for (const [desc, depth] of [[SCHEMA_DESC_SHORT, Infinity], [0, Infinity], [0, 4], [0, 3], [0, 2], [0, 1]] as const) {
    if (size(tools) <= budget) break;
    let hit = false;
    tools.slice(0, SEARCH_TOP_HITS).forEach((t, j) => {
      if (t.input_schema === undefined) return;
      const c = compactSchema(t.input_schema, desc, depth);
      if (JSON.stringify(c).length >= JSON.stringify(t.input_schema).length) return;
      t.input_schema = c;
      hit = true;
      compact = true;
      mark(j);
    });
    if (hit) {
      if (depth !== Infinity) nested = depth;
      fields.push(`${range(0, Math.min(SEARCH_TOP_HITS, tools.length))}.input_schema (${desc ? 'descriptions shortened' : depth === Infinity ? 'no descriptions' : `fields below level ${depth} collapsed`})`);
    }
  }
  let omitted = 0;
  while (tools.length > 1 && size(tools) > budget) {
    tools.pop();
    omitted++;
    mark(tools.length);
  }
  // one hit left and still over: the least useful detail first, the parameters last
  for (const keys of [['example', 'returns'], ['doc'], ['types'], ['input_schema']] as Array<Array<keyof SearchHitOut>>) {
    if (size(tools) <= budget) break;
    strip(0, keys, keys.join('/'));
  }
  const cut = cutAt === Infinity ? null : { name: input[cutAt]!.name };
  const detailed = full ? tools.filter((t) => t.doc !== undefined || t.input_schema !== undefined || t.types !== undefined).length : tools.length;
  return { tools, omitted, fields, detailed, fullChars, cut, single: one && cut ? { compact, nested, lost } : null };
}

/** The TypedDict declarations a signature uses, then the ones those use (breadth first, at most `SEARCH_TYPES_MAX`). */
export function usedTypes(sig: string, types: Record<string, string>): string | undefined {
  const names = (text: string) => (text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).filter((w) => Object.hasOwn(types, w));
  const seen = new Set<string>();
  const queue = names(sig.split('->')[0]!);
  while (queue.length && seen.size < SEARCH_TYPES_MAX) {
    const n = queue.shift()!;
    if (seen.has(n)) continue;
    seen.add(n);
    queue.push(...names(types[n]!.split('\n').slice(1).join('\n')));
  }
  return seen.size ? [...seen].map((n) => types[n]).join('\n') : undefined;
}

function pySignatureLine(sig: string, pyName: string): string {
  const first = sig.split('\n').find((l) => l.trim().startsWith('def ')) ?? sig.split('\n')[0]!;
  const m = /^\s*def\s+[A-Za-z_][A-Za-z0-9_]*\s*(\(.*)$/.exec(first);
  const out = m ? `${pyName}${m[1]!.replace(/:\s*$/, '')}` : first.trim();
  return out.length <= 400 ? out : `${out.slice(0, 399)}…`;
}

function pyCall(pyName: string, args: Record<string, unknown>, t: ToolDef): string {
  void t;
  const lit = (v: unknown): string => (v === null ? 'None' : v === true ? 'True' : v === false ? 'False' : typeof v === 'string' ? JSON.stringify(v) : typeof v === 'number' ? String(v) : JSON.stringify(v));
  return `${pyName}(${Object.entries(args).map(([k, v]) => `${k}=${lit(v)}`).join(', ')})`;
}

/** Top-level keys of a (shaped) success schema, `[]` wrapped for lists. */
function topKeys(s: Record<string, unknown>): string[] | undefined {
  const props = (x: Record<string, unknown>): string[] | undefined => (x.properties && typeof x.properties === 'object' ? Object.keys(x.properties as object).slice(0, 30) : undefined);
  if (s.type === 'array' && s.items && typeof s.items === 'object') return props(s.items as Record<string, unknown>)?.map((k) => `[].${k}`);
  return props(s);
}

/** Compact argument list of an input schema: `owner*: string, state?: "open"|"closed", labels?: string[]`. */
/**
 * The brief argument list of a search hit (`name*: type, name?: type`). `bare` arguments are shown by name only
 * (`where?`: its shape is in its description) and always, even past `max`.
 */
export function argSignature(schema: Record<string, unknown>, max = 12, bare: readonly string[] = []): string {
  const props = schema.properties && typeof schema.properties === 'object' ? (schema.properties as Record<string, Record<string, unknown>>) : {};
  const req = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const typeOf = (p: Record<string, unknown>, depth = 0): string => {
    if (!p || typeof p !== 'object' || depth > 2) return 'any';
    if (Array.isArray(p.enum) && p.enum.length && p.enum.length <= 6) return p.enum.map((e) => JSON.stringify(e)).join('|');
    for (const k of ['anyOf', 'oneOf'] as const) if (Array.isArray(p[k])) return [...new Set((p[k] as Array<Record<string, unknown>>).map((x) => typeOf(x, depth + 1)))].filter((x) => x !== 'null').join('|') || 'any';
    const t = Array.isArray(p.type) ? (p.type as string[]).filter((x) => x !== 'null').join('|') : typeof p.type === 'string' ? p.type : p.properties ? 'object' : typeof p.$ref === 'string' ? 'object' : 'any';
    if (t === 'array') return `${typeOf((p.items ?? {}) as Record<string, unknown>, depth + 1)}[]`;
    return t;
  };
  const always = new Set(bare.filter((k) => k in props));
  const names = Object.keys(props).filter((k) => !always.has(k)).sort((a, b) => Number(req.has(b)) - Number(req.has(a)));
  const room = Math.max(0, max - always.size);
  const parts = names.slice(0, room).map((k) => `${k}${req.has(k) ? '*' : '?'}: ${typeOf(props[k]!)}`);
  parts.push(...[...always].map((k) => `${k}${req.has(k) ? '*' : '?'}`));
  if (names.length > room) parts.push(`… ${names.length - room} more`);
  return parts.join(', ');
}
