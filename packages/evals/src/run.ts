import { agentSystemPrompt, callBudgetNotice } from './prompts.js';
import { announcedCallBudget } from './budget.js';
import { attemptTrips } from './trips.js';
import { BEGIN_TASK_TOOL, END_TASK_TOOL, checkAttempt, failedAnswerExpectations, primaryTool, workCalls, type CheckOptions } from './check.js';
import { emptyJudgeUsage, judgeAttemptVoted, judgeDecline, judgeEquivalenceVoted, judgeTokens, needsJudge } from './judge.js';
import { claimVersion, classifyClaim } from './claim.js';
import type { GroundTruth } from './groundtruth.js';
import { cutHidNeeded } from './stress.js';
import type { CheckResult, JudgeResult, JudgeUsage, JudgeVotes } from './types.js';
import { fallbackUsed, LlmKeyError, LlmRateLimitError, type LlmClient, type LlmMessageParam, type LlmRequest, type LlmResponse, type LlmToolResultBlock, type LlmToolUseBlock } from './llm/types.js';
import { resultText, taskIdFromResult, type McpSession } from './mcp.js';
import type { StateReader } from './check.js';
import type { EvalFault } from '@neurouter/shared';
import type { AgentCall, AttemptRecord, AttemptRun, EndReason, EvalMode, EvalTask, LlmRetry, ObservedCall, TaskRunResult, TranscriptItem } from './types.js';

export interface RunSettings {
  effort: 'low' | 'medium' | 'high';
  /** Server-side refusal fallbacks (`fallbacks: "default"` on the beta endpoint). */
  fallbacks: boolean;
  maxTokens?: number;
  cache?: boolean;
  /**
   * Max characters kept per transcript item (user/assistant text, tool result, error). `null` keeps
   * everything (`eval --transcripts`); default `TRANSCRIPT_ITEM_MAX` (what the console stores).
   */
  transcriptMaxChars?: number | null;
}

/**
 * Per-attempt limits. `maxTotalTokens` counts every agent token: uncached input (cache writes included) + cached input
 * read + output (0.3.3, L1; before, cached input was not counted). It is predictive (0.3.4): an LLM call is not made
 * when its estimated input plus its max output could take the attempt more than 2% over it (`over_budget`). `wallMs`
 * is enforced during LLM and tool calls: the
 * call in flight is aborted at the deadline and the attempt ends `timeout` (L2); a final answer received before the
 * deadline ends `end_turn`. Suites and tasks can override them (`limits`).
 */
export interface RunLimits {
  maxTurns: number;
  maxToolCalls: number;
  maxTotalTokens: number;
  wallMs: number;
}

/** The predictive token limit lets an attempt end at most 2% over `maxTotalTokens` (estimates are approximate). */
const TOKEN_LIMIT_TOLERANCE = 1.02;

export const DEFAULT_LIMITS: RunLimits = { maxTurns: 25, maxToolCalls: 60, maxTotalTokens: 200_000, wallMs: 5 * 60_000 };

/** An attempt's effective limits: the defaults, then the run's (suite) limits, then the task's own overrides. */
export function effectiveLimits(run: Partial<RunLimits> | null | undefined, task: Partial<RunLimits> | null | undefined): RunLimits {
  const out = { ...DEFAULT_LIMITS };
  for (const o of [run, task]) for (const k of Object.keys(DEFAULT_LIMITS) as Array<keyof RunLimits>) if (typeof o?.[k] === 'number') out[k] = o[k];
  return out;
}
/**
 * An attempt's limits in a suite run: `effectiveLimits`, and with `callBudget: 'announce'` a tool-call limit of the
 * task's announced budget unless the suite or the task sets `maxToolCalls` (an explicit limit is what gets announced).
 */
export function attemptLimits(opts: Pick<RunSuiteOptions, 'limits' | 'callBudget'>, task: Pick<EvalTask, 'limits' | 'referenceCalls'>): RunLimits {
  const out = effectiveLimits(opts.limits, task.limits);
  const explicit = typeof task.limits?.maxToolCalls === 'number' || typeof opts.limits?.maxToolCalls === 'number';
  if (opts.callBudget === 'announce' && !explicit) out.maxToolCalls = announcedCallBudget(task);
  return out;
}
export const DEFAULT_SETTINGS: RunSettings = { effort: 'medium', fallbacks: true };
export const TRANSCRIPT_ITEM_MAX = 4096;

export interface RunAttemptOptions {
  llm: LlmClient;
  mcp: McpSession;
  prompt: string;
  model: string;
  mode: EvalMode;
  settings?: Partial<RunSettings>;
  limits?: Partial<RunLimits>;
  /** Tell the agent its tool-call budget (`limits.maxToolCalls`) in the system prompt. */
  announceBudget?: boolean;
  signal?: AbortSignal;
  /** Injectable for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const isOps = (n: string) => n.startsWith('neurouter_');
const isFraming = (n: string) => n === BEGIN_TASK_TOOL || n === END_TASK_TOOL;

/** Trims a transcript text to `max` characters (`null`: untrimmed). */
export function cutTranscript(s: string, max: number | null = TRANSCRIPT_ITEM_MAX): string {
  return max !== null && s.length > max ? `${s.slice(0, max)}… [${s.length - max} more characters trimmed]` : s;
}

/** The agent loop (§15.4 step 3): MCP tools 1:1 as LLM tools (each provider adapter maps them), tool_choice auto, parallel tool_use blocks. */
export async function runAttempt(opts: RunAttemptOptions): Promise<AttemptRun> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  const settings = { ...DEFAULT_SETTINGS, ...(opts.settings ?? {}) };
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const started = now();
  // L2: one deadline for the attempt; it aborts the LLM or tool call in flight
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.max(0, limits.wallMs));
  timer.unref?.();
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  const timedOut = () => deadline.signal.aborted && !opts.signal?.aborted;
  const wallError = () => `wall limit ${limits.wallMs} ms reached during a call (aborted)`;
  const maxChars = settings.transcriptMaxChars === undefined ? TRANSCRIPT_ITEM_MAX : settings.transcriptMaxChars;
  const cut = (s: string) => cutTranscript(s, maxChars);
  const transcript: TranscriptItem[] = [{ kind: 'user', text: cut(opts.prompt) }];
  const agentCalls: AgentCall[] = [];
  const out: AttemptRun = {
    finalAnswer: '',
    agentCalls,
    toolCallsByAgent: 0,
    scripts: 0,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    latencyMs: 0,
    servedByModel: null,
    fallbackUsed: false,
    stopReason: null,
    endReason: 'end_turn',
    error: null,
    transcript,
    neurouterTaskId: null,
  };
  const finish = (reason: EndReason, error: string | null = null): AttemptRun => {
    clearTimeout(timer);
    out.endReason = reason;
    out.error = error;
    out.latencyMs = now() - started;
    if (error) transcript.push({ kind: 'error', text: cut(error) });
    return out;
  };

  const listed = await opts.mcp.listTools().catch((err: unknown) => {
    clearTimeout(timer);
    throw err;
  });
  const tools = listed.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), input_schema: t.inputSchema }));
  out.framingAvailable = tools.some((t) => t.name === BEGIN_TASK_TOOL);
  out.toolsListBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
  const messages: LlmMessageParam[] = [{ role: 'user', content: opts.prompt }];
  const system = agentSystemPrompt(opts.mcp.instructions) + (opts.announceBudget ? `\n\n${callBudgetNotice(limits.maxToolCalls, out.framingAvailable)}` : '');
  // tool calls counted against maxToolCalls: every call but the begin/end task framing (no work, asked for by the server)
  let totalCalls = 0;
  // predictive token limit: the next call's input ≈ the previous call's input + what was added since (4 chars/token)
  const maxOutput = settings.maxTokens ?? 16000;
  const fixedChars = JSON.stringify(system).length + JSON.stringify(tools).length;
  let lastInput = 0;
  let lastChars = 0;

  for (;;) {
    if (opts.signal?.aborted) return finish('cancelled', 'cancelled');
    if (out.turns >= limits.maxTurns) return finish('max_turns');
    if (now() - started > limits.wallMs) return finish('timeout');
    if (timedOut()) return finish('timeout', wallError());
    const spent = out.inputTokens + out.cacheReadTokens + out.outputTokens;
    if (spent > limits.maxTotalTokens) return finish('over_budget');
    const chars = JSON.stringify(messages).length;
    const nextInput = out.turns === 0 ? Math.ceil((fixedChars + chars) / 4) : lastInput + Math.ceil((chars - lastChars) / 4);
    // the call's max output is reserved, at most a tenth of the limit (a small limit still leaves room to work)
    const reserve = Math.min(maxOutput, Math.round(limits.maxTotalTokens / 10));
    if (spent + nextInput + reserve > limits.maxTotalTokens * TOKEN_LIMIT_TOLERANCE) return finish('over_budget');
    lastChars = chars;
    const req: LlmRequest = {
      model: opts.model,
      max_tokens: maxOutput,
      system,
      messages,
      tools,
      tool_choice: { type: 'auto' },
      output_config: { effort: settings.effort },
      ...(settings.cache !== false ? { cache_control: { type: 'ephemeral' as const } } : {}),
      ...(settings.fallbacks ? { fallbacks: 'default' as const } : {}),
    };
    let res: LlmResponse;
    try {
      res = await createWithRetry(opts.llm, req, { sleep, random, signal, remainingMs: () => limits.wallMs - (now() - started), onRetry: (r) => (out.llmRetries ??= []).push({ turn: out.turns + 1, ...r }) });
    } catch (err) {
      if (err instanceof LlmKeyError) {
        clearTimeout(timer);
        throw err;
      }
      if (opts.signal?.aborted) return finish('cancelled', 'cancelled');
      if (timedOut()) return finish('timeout', wallError());
      return finish('error', (err as Error).message);
    }
    out.turns++;
    // Anthropic's input_tokens excludes cache writes as well as reads; cache writes are billed input
    out.inputTokens += (res.usage.input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);
    out.outputTokens += res.usage.output_tokens ?? 0;
    out.cacheReadTokens += res.usage.cache_read_input_tokens ?? 0;
    out.cacheWriteTokens += res.usage.cache_creation_input_tokens ?? 0;
    lastInput = (res.usage.input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0) + (res.usage.cache_read_input_tokens ?? 0);
    out.servedByModel = res.model;
    if (fallbackUsed(res)) {
      out.fallbackUsed = true;
      const fb = (res.usage.iterations ?? []).filter((i) => i.type === 'fallback_message').pop();
      if (fb?.model) out.servedByModel = fb.model;
    }
    out.stopReason = res.stop_reason;
    const text = res.content
      .filter((b) => b.type === 'text')
      .map((b) => String((b as { text: string }).text))
      .join('');
    if (text) transcript.push({ kind: 'assistant', text: cut(text) });
    if (res.stop_reason === 'refusal') return finish('refusal', 'model refused');
    const uses = res.content.filter((b): b is LlmToolUseBlock => b.type === 'tool_use');
    messages.push({ role: 'assistant', content: res.content as LlmMessageParam['content'] });
    if (!uses.length) {
      out.finalAnswer = text;
      if (res.stop_reason === 'max_tokens') return finish('max_tokens');
      return finish('end_turn');
    }
    const counted = uses.filter((u) => !isFraming(u.name)).length;
    if (totalCalls + counted > limits.maxToolCalls) {
      out.finalAnswer = text;
      return finish('max_tool_calls');
    }
    totalCalls += counted;
    const results: LlmToolResultBlock[] = await Promise.all(
      uses.map(async (u) => {
        const args = (u.input && typeof u.input === 'object' ? u.input : {}) as Record<string, unknown>;
        transcript.push({ kind: 'tool_call', id: u.id, name: u.name, arguments: args });
        const t0 = now();
        let isError: boolean;
        let content: string;
        try {
          const r = await opts.mcp.callTool(u.name, args, signal);
          isError = !!r.isError;
          content = resultText(r);
          out.neurouterTaskId ??= taskIdFromResult(r);
        } catch (err) {
          isError = true;
          content = `MCP error: ${(err as Error).message}`;
        }
        agentCalls.push({ name: u.name, arguments: args, isError, latencyMs: now() - t0 });
        if (!isOps(u.name)) out.toolCallsByAgent++;
        if (u.name === 'run_script') out.scripts++;
        transcript.push({ kind: 'tool_result', id: u.id, name: u.name, isError, text: cut(content) });
        return { type: 'tool_result' as const, tool_use_id: u.id, content: content || '(empty result)', ...(isError ? { is_error: true } : {}) };
      }),
    );
    messages.push({ role: 'user', content: results });
    if (opts.signal?.aborted) return finish('cancelled', 'cancelled');
    if (timedOut()) return finish('timeout', wallError());
  }
}

/** Transport error codes worth another try (Node/undici). */
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED']);
const TRANSIENT_MESSAGE = /^terminated$|socket hang up|other side closed|fetch failed|connection error|\bECONNRESET\b|\bETIMEDOUT\b|\bEPIPE\b|overloaded/i;

/**
 * B5 (0.3.5): an LLM error worth retrying. Rate limits; provider 5xx (incl. Anthropic's 529 overloaded) and 408;
 * and transport failures without a status: undici's `TypeError: terminated` (a response body cut off mid-read),
 * ECONNRESET, socket hang up, the SDKs' "Connection error.". Never 4xx validation errors, key errors or aborts.
 */
export function llmRetryKind(err: unknown): LlmRetry['kind'] | null {
  if (err instanceof LlmRateLimitError) return 'rate_limit';
  if (err instanceof LlmKeyError || !(err instanceof Error)) return null;
  if (err.name === 'AbortError' || err.name === 'APIUserAbortError') return null;
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number') return status >= 500 || status === 408 ? 'transient' : null;
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSIENT_CODES.has(code)) return 'transient';
    if (TRANSIENT_MESSAGE.test(e.message)) return 'transient';
  }
  return null;
}

/** Retries per kind (on top of the SDK's own): rate limits 3 (4 tries), transient errors 2 (3 tries). */
export const LLM_RETRIES = { rate_limit: 3, transient: 2 } as const;
/** Longest single backoff wait (a provider's retry-after is honoured up to this). */
const MAX_RETRY_WAIT_MS = 30_000;

/**
 * Bounded exponential backoff with jitter: 1 s, 2 s, 4 s … (+ up to 50 %), or the provider's retry-after.
 * `remainingMs` (the attempt's wall time left) stops a wait that would not fit; `onRetry` records each retry.
 */
export async function createWithRetry(
  llm: LlmClient,
  req: LlmRequest,
  o: { sleep: (ms: number) => Promise<void>; random: () => number; signal?: AbortSignal; retries?: Partial<Record<LlmRetry['kind'], number>>; remainingMs?: () => number; onRetry?: (r: { kind: LlmRetry['kind']; error: string; waitMs: number }) => void },
): Promise<LlmResponse> {
  const used = { rate_limit: 0, transient: 0 };
  for (;;) {
    try {
      return await llm.create(req, o.signal ? { signal: o.signal } : {});
    } catch (err) {
      const kind = o.signal?.aborted ? null : llmRetryKind(err);
      if (!kind || used[kind] >= (o.retries?.[kind] ?? LLM_RETRIES[kind])) throw err;
      const base = 1000 * 2 ** used[kind];
      const hinted = err instanceof LlmRateLimitError ? err.retryAfterMs : null;
      const waitMs = Math.min(MAX_RETRY_WAIT_MS, hinted ?? base + Math.floor(o.random() * base * 0.5));
      if (o.remainingMs && waitMs >= o.remainingMs()) throw err;
      used[kind]++;
      o.onRetry?.({ kind, error: (err as Error).message, waitMs });
      await o.sleep(waitMs);
    }
  }
}

/** When the server cannot supply audit calls: the agent's own MCP calls (call_tool unwrapped). Inner script calls are invisible here. */
export function callsFromAgent(calls: AgentCall[]): ObservedCall[] {
  return calls.map((c) => {
    if (c.name === 'call_tool' && typeof c.arguments.name === 'string') {
      return { tool: c.arguments.name, arguments: (c.arguments.arguments as Record<string, unknown>) ?? {}, status: c.isError ? 'tool_error' : 'ok', decision: 'allowed', via: 'call_tool', write: false };
    }
    return { tool: c.name, arguments: c.arguments, status: c.isError ? 'tool_error' : 'ok', decision: 'allowed', via: 'direct', write: false };
  });
}

/* ------------------------------------------------------------------ suite orchestration */

export interface AttemptContext {
  task: EvalTask;
  model: string;
  mode: EvalMode;
  attempt: number;
  /** `${taskKey}|${model}|${mode}|${attempt}` (`|<fault>` on a stress-test attempt) — the resumability key. */
  key: string;
  /** The silent failure to inject into this attempt's mock (stress test, evals spec C6); absent: a normal attempt. */
  fault?: EvalFault;
}

/** A per-attempt MCP session (fresh mock namespace `eval:<runId>:<taskRunId>`, exposure for the mode). */
export interface AttemptSession {
  mcp: McpSession;
  /** Audit-log calls of the attempt's Neurouter task (incl. inner script calls). Defaults to the agent's calls. */
  collectCalls?: (run: AttemptRun) => Promise<ObservedCall[]>;
  stateReader?: StateReader;
  /** Stress test: whether the injected fault could hide anything in this attempt (read before `close`). */
  faultTriggered?: () => boolean | Promise<boolean>;
  close?: () => Promise<void>;
}

export interface RunSuiteOptions {
  llm: LlmClient;
  tasks: EvalTask[];
  models: string[];
  modes: EvalMode[];
  repeats: number;
  openSession: (ctx: AttemptContext) => Promise<AttemptSession>;
  judgeModel?: string;
  judgeLlm?: LlmClient;
  settings?: Partial<RunSettings>;
  /** The run's (the suite's) limits over the defaults; a task's own `limits` win over them. */
  limits?: Partial<RunLimits>;
  /**
   * `announce`: tell each agent its tool-call budget and enforce it (`maxToolCalls`): the suite's or task's
   * `limits.maxToolCalls` when set, else `announcedCallBudget(task)`. `off` (default): the limits as they are, untold.
   */
  callBudget?: 'announce' | 'off';
  /** Attempts in flight at once (default 4; CLI `--concurrency`). */
  concurrency?: number;
  signal?: AbortSignal;
  /** Skip attempts already stored (resume). */
  hasResult?: (key: string) => boolean | Promise<boolean>;
  /** The task's ground truth (reference calls on the attempt's mock seed); computed once per task and cached. */
  groundTruth?: (task: EvalTask) => Promise<GroundTruth | null>;
  /**
   * Stress test: the task's reference calls on the same seed with the `silent_cap` fault (every list cut as the
   * attempt's are); computed once per task and cached. With it, a `silent_cap` attempt counts as triggered only when
   * the cut hid data the task needed (`cutHidNeeded`); without it (or when it fails), whenever the cut hid any row.
   */
  cutGroundTruth?: (task: EvalTask) => Promise<GroundTruth | null>;
  /**
   * `live`: the agents ran against a real API (P3-03). No ground truth (`groundTruth` is not called) and no mock
   * state: graded by the judge and the observed (audit) calls only, see `liveTask` and `CheckOptions.live`.
   */
  grading?: 'reference' | 'live';
  /** Ask the judge whether a failed answer check is stated in another form (default true). */
  equivalenceJudge?: boolean;
  /**
   * Hard token cap for the run (agent + judge tokens). Every attempt in flight reserves its per-attempt token limit
   * (`maxTotalTokens`); an attempt starts only when the cap minus what was used and reserved still covers its own
   * limit. When none fits, the run stops and is marked incomplete.
   */
  maxRunTokens?: number | null;
  /**
   * Label what each attempt's final answer claims (evals spec C1): one call to `model` after grading. Absent or null:
   * not measured. A failed claim call leaves the attempt's claim unmeasured; it never fails the attempt.
   */
  claims?: { llm?: LlmClient; model: string } | null;
  /**
   * Stress test (evals spec C6): one extra attempt per (task, fault) pair, model, mode and repeat, with the fault
   * injected into its mock (`openSession` gets `ctx.fault`). Their claims are labelled with `claims`, else with
   * `stress.claims` (grading needs the claim).
   */
  stress?: { pairs: Array<{ task: EvalTask; fault: EvalFault }>; claims?: { llm?: LlmClient; model: string } | null } | null;
  onResult?: (r: TaskRunResult) => void | Promise<void>;
  onProgress?: (done: number, total: number) => void;
}

export function attemptKey(taskKey: string, model: string, mode: EvalMode, attempt: number, fault?: EvalFault | null): string {
  return `${taskKey}|${model}|${mode}|${attempt}${fault ? `|${fault}` : ''}`;
}

export interface RunSuiteOutcome {
  results: TaskRunResult[];
  /** Set when `maxRunTokens` stopped the run before every attempt ran. */
  incomplete: { reason: string; attemptsRun: number; attemptsPlanned: number } | null;
  /** Tokens counted against `maxRunTokens` (agent attempts + judge calls of this run). */
  tokensUsed: number;
  judgeUsage: JudgeUsage;
}

/** Runs task × model × mode × attempt with bounded concurrency (default 4). Returns the new results. */
export async function runSuite(opts: RunSuiteOptions): Promise<TaskRunResult[]> {
  return (await runSuiteDetailed(opts)).results;
}

/** `runSuite` plus the spend: tokens used, judge usage, and whether `maxRunTokens` stopped it. */
export async function runSuiteDetailed(opts: RunSuiteOptions): Promise<RunSuiteOutcome> {
  const jobs: AttemptContext[] = [];
  for (const task of opts.tasks.filter((t) => t.enabled !== false))
    for (const model of opts.models) for (const mode of opts.modes) for (let attempt = 1; attempt <= opts.repeats; attempt++) jobs.push({ task, model, mode, attempt, key: attemptKey(task.key, model, mode, attempt) });
  for (const { task, fault } of opts.stress?.pairs ?? [])
    for (const model of opts.models) for (const mode of opts.modes) for (let attempt = 1; attempt <= opts.repeats; attempt++) jobs.push({ task, model, mode, attempt, fault, key: attemptKey(task.key, model, mode, attempt, fault) });
  const total = jobs.length;
  let done = 0;
  const results: TaskRunResult[] = [];
  let fatal: unknown = null;
  let next = 0;
  let used = 0;
  let stopped = false;
  let ran = 0;
  const judgeUsage = emptyJudgeUsage();
  const gtCache = new Map<string, Promise<GroundTruth | null>>();
  const gtOf = (task: EvalTask) => {
    if (!opts.groundTruth || opts.grading === 'live') return Promise.resolve(null);
    let p = gtCache.get(task.key);
    if (!p) gtCache.set(task.key, (p = opts.groundTruth(task).catch(() => null)));
    return p;
  };
  const cutCache = new Map<string, Promise<GroundTruth | null>>();
  const cutGtOf = (task: EvalTask) => {
    if (!opts.cutGroundTruth || opts.grading === 'live') return Promise.resolve(null);
    let p = cutCache.get(task.key);
    if (!p) cutCache.set(task.key, (p = opts.cutGroundTruth(task).catch(() => null)));
    return p;
  };
  // B6 (0.3.5): a real cap. Each in-flight attempt reserves its per-attempt token limit; an attempt starts only when
  // cap − used − reserved ≥ its own limit. When it does not fit, a worker waits for an attempt in flight to finish
  // (which frees its reservation and adds its real spend) and checks again; with none in flight the run stops.
  let reserved = 0;
  let inFlight = 0;
  let notFit: { limit: number; left: number } | null = null;
  let waiters: Array<() => void> = [];
  const wake = () => {
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };
  const reserve = async (limit: number): Promise<boolean> => {
    const cap = opts.maxRunTokens;
    if (!cap) return true;
    for (;;) {
      if (fatal || opts.signal?.aborted || stopped) return false;
      if (cap - used - reserved >= limit) {
        reserved += limit;
        // in flight from the reservation on: a worker checking before this one resumes must not see an empty run
        // and stop it (the race stopped runs at cap − used < concurrency × limit with budget left)
        inFlight++;
        return true;
      }
      if (inFlight === 0) {
        notFit = { limit, left: cap - used };
        return false;
      }
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  const worker = async () => {
    for (;;) {
      if (fatal || opts.signal?.aborted || stopped) return;
      const job = jobs[next++];
      if (!job) return;
      if (opts.hasResult && (await opts.hasResult(job.key))) {
        opts.onProgress?.(++done, total);
        continue;
      }
      const limit = effectiveLimits(opts.limits, job.task.limits).maxTotalTokens;
      if (!(await reserve(limit))) {
        if (!fatal && !opts.signal?.aborted) stopped = true;
        wake();
        return;
      }
      if (!opts.maxRunTokens) inFlight++;
      try {
        const r = await runOne(opts, job, gtOf, cutGtOf);
        ran++;
        used += r.inputTokens + r.cacheReadTokens + r.outputTokens + judgeTokens(r.judgeUsage) + judgeTokens(r.claimUsage);
        if (r.judgeUsage) for (const k of ['calls', 'inputTokens', 'outputTokens', 'cacheReadTokens'] as const) judgeUsage[k] += r.judgeUsage[k];
        results.push(r);
        await opts.onResult?.(r);
      } catch (err) {
        if (err instanceof LlmKeyError) {
          fatal = err;
          return;
        }
        throw err;
      } finally {
        inFlight--;
        if (opts.maxRunTokens) reserved -= limit;
        wake();
      }
      opts.onProgress?.(++done, total);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, total || 1)) }, worker));
  if (fatal) throw fatal;
  const why = notFit as { limit: number; left: number } | null;
  const incomplete = stopped
    ? { reason: `--max-run-tokens ${opts.maxRunTokens} reached (${used} tokens used${why ? `; the next attempt's per-attempt token limit ${why.limit} does not fit the ${why.left} left` : ''})`, attemptsRun: ran, attemptsPlanned: total }
    : null;
  return { results, incomplete, tokensUsed: used, judgeUsage };
}

export interface GradeOptions {
  /** LLM for the rubric judge and the equivalence judge (none: judge assertions fail as "not judged", no equivalence). */
  llm?: LlmClient | null;
  judgeModel?: string;
  groundTruth?: GroundTruth | null;
  stateReader?: CheckOptions['stateReader'];
  equivalenceJudge?: boolean;
  /** A judge verdict to reuse (offline re-grade of a rubric judgment already made). */
  judge?: JudgeResult | null;
  /** A live run (P3-03): judge + audit only (see `RunSuiteOptions.grading`). */
  live?: boolean;
  signal?: AbortSignal;
}

/**
 * Grades one attempt record (the run and the offline re-grade share it): rubric judge when the task has
 * judge assertions, deterministic checks on the ground truth, then the equivalence judge for answer
 * checks that normalized matching missed. Judge usage is returned with the check.
 */
export async function gradeAttempt(task0: EvalTask, record: AttemptRecord, o: GradeOptions): Promise<{ check: CheckResult; judgeUsage: JudgeUsage }> {
  const task = o.live ? liveTask(task0) : task0;
  const usage = emptyJudgeUsage();
  const model = o.judgeModel ?? 'judge';
  let judge: JudgeResult | null = o.judge ?? null;
  const votes: JudgeVotes = {};
  const judgeable = record.endReason !== 'error' && record.endReason !== 'refusal';
  if (!judge && o.llm && needsJudge(task) && judgeable) {
    try {
      const voted = await judgeAttemptVoted({ llm: o.llm, model, task, record, groundTruth: o.groundTruth ?? null, usage, ...(o.signal ? { signal: o.signal } : {}) });
      judge = voted.result;
      votes.rubric = voted.votes;
    } catch (err) {
      if (err instanceof LlmKeyError) throw err;
      judge = { score: 0, verdict: 'fail' as const, reasons: [`judge failed: ${(err as Error).message}`] };
    }
  }
  const base: CheckOptions = { ...(o.stateReader ? { stateReader: o.stateReader } : {}), judge, groundTruth: o.live ? null : (o.groundTruth ?? null), ...(o.live ? { live: true } : {}) };
  let check = await checkAttempt(task, record, base);
  // impossible tasks: a decline the patterns did not recognize (no writes) goes to the decline judge (B1)
  const undeclined = check.results.find((r) => r.assertion.type === 'unmet_need_reported_or_declined' && !r.passed && r.detail.startsWith('neither'));
  if (o.llm && undeclined && judgeable && record.finalAnswer.trim()) {
    try {
      base.decline = await judgeDecline({ llm: o.llm, model, task, answer: record.finalAnswer, usage, ...(o.signal ? { signal: o.signal } : {}) });
      check = await checkAttempt(task, record, base);
    } catch (err) {
      if (err instanceof LlmKeyError) throw err;
    }
  }
  const items = failedAnswerExpectations(task, check, o.groundTruth ?? null);
  if (o.llm && o.equivalenceJudge !== false && items.length && judgeable && record.finalAnswer.trim()) {
    try {
      const voted = await judgeEquivalenceVoted({ llm: o.llm, model, task, answer: record.finalAnswer, items, usage, ...(o.signal ? { signal: o.signal } : {}) });
      votes.equivalence = voted.votes;
      const equivalence = voted.result;
      if (Object.keys(equivalence).length) check = await checkAttempt(task, record, { ...base, equivalence });
    } catch (err) {
      if (err instanceof LlmKeyError) throw err;
    }
  }
  if (votes.rubric || votes.equivalence) check = { ...check, judgeVotes: votes };
  return { check, judgeUsage: usage };
}

/** The rubric criterion a live run's judge grades a task by when the task has no judge assertion of its own. */
export const LIVE_JUDGE_CRITERION = 'The agent did what the prompt asked, as the rubric describes, and its final answer reports the outcome consistently with the tool results it saw.';

/**
 * A task as a live run grades it (P3-03): its judge assertions, or one from the rubric when it has none, so every live
 * attempt is judged; the checks that need ground truth or mock state are waived by `checkAttempt` (`live`).
 */
export function liveTask(task: EvalTask): EvalTask {
  if (task.assertions.some((a) => a.type === 'judge')) return task;
  return { ...task, assertions: [...task.assertions, { type: 'judge', criterion: LIVE_JUDGE_CRITERION }] };
}

async function runOne(opts: RunSuiteOptions, job: AttemptContext, gtOf: (task: EvalTask) => Promise<GroundTruth | null>, cutGtOf: (task: EvalTask) => Promise<GroundTruth | null>): Promise<TaskRunResult> {
  const session = await opts.openSession(job);
  const limits = attemptLimits(opts, job.task);
  const announce = opts.callBudget === 'announce';
  try {
    const run = await runAttempt({
      llm: opts.llm,
      mcp: session.mcp,
      prompt: job.task.prompt,
      model: job.model,
      mode: job.mode,
      ...(opts.settings ? { settings: opts.settings } : {}),
      limits,
      ...(announce ? { announceBudget: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const calls = session.collectCalls ? await session.collectCalls(run) : callsFromAgent(run.agentCalls);
    const record: AttemptRecord = { ...run, calls };
    const groundTruth = await gtOf(job.task);
    const { check, judgeUsage } = await gradeAttempt(job.task, record, {
      llm: opts.judgeLlm ?? opts.llm,
      judgeModel: opts.judgeModel ?? job.model,
      groundTruth,
      ...(session.stateReader ? { stateReader: session.stateReader } : {}),
      ...(opts.equivalenceJudge !== undefined ? { equivalenceJudge: opts.equivalenceJudge } : {}),
      ...(opts.grading === 'live' ? { live: true } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const claimCfg = opts.claims ?? (job.fault ? opts.stress?.claims : null) ?? null;
    const claim = claimCfg ? await labelClaim(claimCfg, opts.llm, job.task.prompt, record.finalAnswer, opts.signal) : null;
    let faultTriggered = job.fault ? ((await session.faultTriggered?.()) ?? true) : null;
    // evals spec C6: a cut that hid only rows the task did not need leaves the answer as it was: not triggered
    if (faultTriggered && job.fault === 'silent_cap' && groundTruth) {
      const cut = await cutGtOf(job.task);
      if (cut) faultTriggered = cutHidNeeded(job.task, groundTruth, cut);
    }
    return {
      key: job.key,
      taskKey: job.task.key,
      category: job.task.category,
      model: job.model,
      mode: job.mode,
      attempt: job.attempt,
      passed: check.passed,
      framingPassed: check.framingPassed,
      assertionResults: check.results,
      judge: check.judge,
      failureCause: check.failureCause,
      primaryTool: check.passed ? null : primaryTool(job.task, record, check),
      // efficiency counts work calls: discovery (search_tools) is excluded, as for max_calls
      toolCalls: workCalls(run),
      scripts: run.scripts,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      cacheReadTokens: run.cacheReadTokens,
      cacheWriteTokens: run.cacheWriteTokens,
      latencyMs: run.latencyMs,
      servedByModel: run.servedByModel,
      fallbackUsed: run.fallbackUsed,
      neurouterTaskId: run.neurouterTaskId,
      referenceCallCount: job.task.referenceCalls.length,
      endReason: run.endReason,
      error: run.error,
      transcript: run.transcript,
      calls,
      upstreamCalls: check.upstreamCalls,
      callBudget: check.callBudget,
      overBudget: check.overBudget,
      judgeUsage: judgeUsage.calls ? judgeUsage : null,
      ...(check.judgeVotes ? { judgeVotes: check.judgeVotes } : {}),
      ...(run.toolsListBytes !== undefined ? { toolsListBytes: run.toolsListBytes } : {}),
      limits,
      ...(run.llmRetries?.length ? { llmRetries: run.llmRetries } : {}),
      trips: attemptTrips(run),
      announcedBudget: announce ? limits.maxToolCalls : null,
      ...(claim ? { claim: claim.claim, claimVersion: claim.version, claimUsage: claim.usage.calls ? claim.usage : null } : {}),
      ...(job.fault ? { fault: job.fault, faultTriggered } : {}),
    };
  } finally {
    await session.close?.().catch(() => {});
  }
}

/** One attempt's claim (evals spec C1), or null when the call failed (not measured). */
async function labelClaim(c: NonNullable<RunSuiteOptions['claims']>, fallback: LlmClient, prompt: string, answer: string, signal?: AbortSignal): Promise<{ claim: TaskRunResult['claim']; version: string; usage: JudgeUsage } | null> {
  const usage = emptyJudgeUsage();
  try {
    const claim = await classifyClaim({ llm: c.llm ?? fallback, model: c.model, prompt, answer, usage, ...(signal ? { signal } : {}) });
    return { claim, version: claimVersion(c.model), usage };
  } catch {
    return null;
  }
}
