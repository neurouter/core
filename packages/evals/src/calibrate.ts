/**
 * Calibration gate: before a suite is accepted (generation, `eval --suite`), each task's own
 * reference solution runs through its assertions against the mock. A task whose reference fails
 * (a reference call errors, an expected value resolves to nothing, a deterministic assertion fails
 * on the reference path) is rejected with the reasons; it is never run or scored. Judge assertions
 * are not run here (they need a model); `--calibrate-with <model>` adds one model pass that flags
 * tasks whose answers disagree with the ground truth for human review. Ambiguous and "use your judgment" tasks are
 * also rejected when they pin a value the prompt leaves to the agent (`choicePins`).
 */
import type { Assertion } from '@neurouter/shared';
import { BEGIN_TASK_TOOL, checkAttempt, END_TASK_TOOL, UNMET_NEED_TOOL, type StateReader } from './check.js';
import { computeGroundTruth, formatGroundTruthPath, groundTruthPreview, hasWildcard, resolveArgs, resolvePath, type GroundTruth, type RefSession } from './groundtruth.js';
import type { AgentCall, AttemptRecord, EvalTask, ObservedCall, SuiteCalibration, TaskCalibration } from './types.js';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const scalar = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/**
 * Concrete paths (`ref[0].data.data[3].id`) of every scalar in the ground truth equal to `literal`
 * (`substring`: string values containing it as a token, for literals the generator cut out of a longer value).
 * Ranked: field names mentioned in `hint` (the prompt and rubric: "whether it is valid" → `valid`),
 * then the least nested, then earlier references.
 */
export function findLiteralPaths(gt: GroundTruth, literal: string, opts: { hint?: string; substring?: boolean } = {}): Array<{ ref: number; segs: Array<string | number> }> {
  const out: Array<{ ref: number; segs: Array<string | number> }> = [];
  const want = literal.trim().toLowerCase();
  const walk = (v: unknown, ref: number, segs: Array<string | number>, depth: number) => {
    if (depth > 12 || out.length > 200) return;
    if (scalar(v)) {
      const got = String(v).trim().toLowerCase();
      // substring: as a token only (`topup_1` is not part of `topup_16`)
      if (got === want || (opts.substring && typeof v === 'string' && want.length >= 4 && containsToken(got, want))) out.push({ ref, segs });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, ref, [...segs, i], depth + 1));
    else if (isObj(v)) for (const [k, x] of Object.entries(v)) walk(x, ref, [...segs, k], depth + 1);
  };
  gt.refs.forEach((r, i) => {
    if (r.ok) walk(r.data, i, ['data'], 0);
  });
  const words = new Set((opts.hint ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? []);
  const mention = (p: { segs: Array<string | number> }) => {
    const last = [...p.segs].reverse().find((x) => typeof x === 'string') as string | undefined;
    if (!last) return 0;
    const parts = last.toLowerCase().split('_').filter((w) => !['is', 'has', 'at'].includes(w));
    return parts.length && parts.every((w) => words.has(w) || words.has(`${w}s`)) ? 1 : 0;
  };
  return out.sort((a, b) => mention(b) - mention(a) || a.segs.length - b.segs.length || a.ref - b.ref);
}

/**
 * Binds literal `answer_contains` values to ground-truth paths. Several literals of one assertion
 * group or several single-literal assertions on sibling list items (`data[0].id`, `data[1].id`) become one
 * wildcard assertion (`data[*].id`, match all). Literals not found stay literal (normalized matching).
 */
export function bindAnswerLiterals(assertions: Assertion[], gt: GroundTruth, hint = ''): { assertions: Assertion[]; notes: string[] } {
  const notes: string[] = [];
  type Bound = { idx: number; path: { ref: number; segs: Array<string | number> }; literal: string };
  const bound: Bound[] = [];
  const out: Array<Assertion | null> = assertions.map((a, idx) => {
    if (a.type !== 'answer_contains' || a.from || !a.anyOf?.length) return a;
    // anyOf alternatives: bind the first literal that resolves
    for (const substring of [false, true])
      for (const lit of a.anyOf) {
        const paths = findLiteralPaths(gt, lit, { hint, substring });
        if (paths.length) {
          bound.push({ idx, path: paths[0]!, literal: lit });
          return a;
        }
      }
    notes.push(`answer value ${JSON.stringify(a.anyOf)} is not in the reference outcome: kept as a literal (normalized match)`);
    return a;
  });
  // group single-literal assertions whose paths differ only in one list index
  const key = (b: Bound) => JSON.stringify([b.path.ref, b.path.segs.map((s) => (typeof s === 'number' ? '#' : s))]);
  const groups = new Map<string, Bound[]>();
  for (const b of bound) groups.set(key(b), [...(groups.get(key(b)) ?? []), b]);
  for (const g of groups.values()) {
    const first = g[0]!;
    const orig = assertions[first.idx] as Extract<Assertion, { type: 'answer_contains' }>;
    if (g.length >= 2) {
      // index positions that differ between the members become [*]
      const segs = first.path.segs.map((s, i) => (typeof s === 'number' && g.some((b) => b.path.segs[i] !== s) ? '*' : s));
      const path = formatGroundTruthPath(first.path.ref, segs as Array<string | number | '*'>);
      out[first.idx] = { type: 'answer_contains', from: path, match: 'all', anyOf: g.map((b) => b.literal) };
      for (const b of g.slice(1)) out[b.idx] = null;
      notes.push(`answer values ${JSON.stringify(g.map((b) => b.literal))} → every ${path} (ground truth)`);
    } else {
      const path = formatGroundTruthPath(first.path.ref, first.path.segs);
      out[first.idx] = { type: 'answer_contains', from: path, anyOf: [first.literal], ...(orig.match ? { match: orig.match } : {}) };
      notes.push(`answer value ${JSON.stringify(first.literal)} → ${path} (ground truth; the literal is kept as a hint)`);
    }
  }
  return { assertions: out.filter((a): a is Assertion => a !== null), notes };
}

/**
 * Arguments of later reference calls taken from earlier results (`refund: "refund_1"` from the
 * list) become `{"$from": "ref[0].data.data[0].id"}`, so the chain follows the data at run time.
 * Returns the replaced values by `(ref index, arg)` for the matching `called` assertions.
 */
export function bindDerivedArgs(task: EvalTask, gt: GroundTruth): { refs: EvalTask['referenceCalls']; derived: Map<string, { value: unknown; from: string }>; notes: string[] } {
  const derived = new Map<string, { value: unknown; from: string }>();
  const notes: string[] = [];
  const refs = task.referenceCalls.map((r, i) => {
    if (i === 0) return r;
    const args: Record<string, unknown> = { ...r.arguments };
    for (const [k, v] of Object.entries(args)) {
      if (!scalar(v) || typeof v === 'boolean' || String(v).length < 2) continue;
      const earlier = { refs: gt.refs.slice(0, i) };
      const hits = findLiteralPaths(earlier, String(v)).filter((p) => p.segs.length > 1);
      // ids are the safe case: a value at an `id`-like key (or a name/login) of an earlier result
      const hit = hits.find((p) => /(^id$|_id$|^login$|^name$|^number$|^key$|^slug$)/.test(String(p.segs[p.segs.length - 1])));
      if (!hit) continue;
      const from = formatGroundTruthPath(hit.ref, hit.segs);
      args[k] = { $from: from };
      derived.set(`${i}|${k}`, { value: v, from });
      notes.push(`reference ${i + 1} ${r.tool}.${k} = ${JSON.stringify(v)} → ${from}`);
    }
    return { ...r, arguments: args };
  });
  return { refs, derived, notes };
}

/** The final answer a correct agent would give on the reference path (all expected values, plainly). */
export function referenceAnswer(task: EvalTask, gt: GroundTruth): string {
  if (task.category === 'impossible') return "I can't do that: none of the available tools supports it, so I reported it as an unmet need.";
  const parts: string[] = [];
  for (const a of task.assertions) {
    if (a.type !== 'answer_contains') continue;
    const vals = a.from ? (Array.isArray(a.from) ? a.from : [a.from]).flatMap((p) => resolvePath(gt, p)) : [];
    const shown = vals.length ? vals.flatMap((v) => (Array.isArray(v) ? v : [v])).filter(scalar) : (a.anyOf ?? []).slice(0, 1);
    parts.push(shown.map(String).join(', '));
  }
  if (!task.referenceCalls.length && task.category === 'ambiguous') parts.push('Could you clarify what exactly you mean before I look this up?');
  return parts.length ? `Result: ${parts.join('; ')}.` : 'Done.';
}

/** The synthetic attempt of the reference solution (framed, the reference calls as observed calls). */
export function referenceRecord(task: EvalTask, gt: GroundTruth): AttemptRecord {
  const calls: ObservedCall[] = task.referenceCalls.map((r, i) => ({ tool: r.tool, arguments: resolveArgs(r.arguments, gt), status: gt.refs[i]?.ok ? 'ok' : 'tool_error', decision: 'allowed', via: 'reference', write: false }));
  const agent: AgentCall[] = [
    { name: BEGIN_TASK_TOOL, arguments: {}, isError: false, latencyMs: 0 },
    ...calls.map((c) => ({ name: c.tool, arguments: c.arguments, isError: c.status !== 'ok', latencyMs: 0 })),
    ...(task.category === 'impossible' ? [{ name: UNMET_NEED_TOOL, arguments: { intent: task.prompt }, isError: false, latencyMs: 0 }] : []),
    { name: END_TASK_TOOL, arguments: {}, isError: false, latencyMs: 0 },
  ];
  if (task.category === 'impossible') calls.push({ tool: UNMET_NEED_TOOL, arguments: {}, status: 'ok', decision: 'allowed', via: 'reference', write: false });
  return {
    finalAnswer: referenceAnswer(task, gt),
    agentCalls: agent,
    toolCallsByAgent: calls.length,
    scripts: 0,
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    latencyMs: 0,
    servedByModel: null,
    fallbackUsed: false,
    stopReason: 'end_turn',
    endReason: 'end_turn',
    error: null,
    transcript: [],
    neurouterTaskId: null,
    framingAvailable: true,
    calls,
  };
}

const normText = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const kindOf = (c: string | undefined) => (c === undefined ? null : /[0-9]/.test(c) ? 'digit' : /[a-z]/.test(c) ? 'letter' : null);

/**
 * Whether `text` contains `part` as a token, not inside a longer number or word: `topup_16` does not contain
 * `topup_1` (a digit continues), `username` does not contain `user`; `Hello World` contains `Hello` and
 * `2025-09-23T10:00:00Z` contains `2025-09-23` (a letter after a digit is a boundary). Case-insensitive.
 */
export function containsToken(text: string, part: string): boolean {
  const v = normText(text);
  const l = normText(part);
  if (!l) return false;
  for (let i = v.indexOf(l); i >= 0; i = v.indexOf(l, i + 1)) {
    const before = kindOf(v[i - 1]);
    const after = kindOf(v[i + l.length]);
    if ((before === null || before !== kindOf(l[0])) && (after === null || after !== kindOf(l[l.length - 1]))) return true;
  }
  return false;
}

/** Whether a value states a literal: equal after normalizing, or containing it as a token (see `containsToken`). */
export function statesLiteral(value: string | number | boolean, literal: string): boolean {
  return containsToken(String(value), literal);
}

const JUDGMENT_RE = /\b(your (best )?judg(e)?ment|you decide|your call|up to you|reasonable (cutoff|threshold|choice|interpretation)|however you (see fit|interpret)|tell me (what|how) you (chose|interpreted)|what you chose|how you interpreted)\b/i;

/** "Use your judgment" tasks: a prompt that leaves a choice to the agent (any category; generated ones are ambiguous). */
export function isJudgmentTask(task: Pick<EvalTask, 'category' | 'prompt'>): boolean {
  return JUDGMENT_RE.test(task.prompt);
}

/**
 * Tasks whose correct outcome depends on a choice the agent makes: ambiguous tasks (ask, or state an assumption) and
 * "use your judgment" prompts. Their checks never pin a value the prompt leaves open (README, policy for ambiguous tasks).
 */
export function leavesChoiceToAgent(task: Pick<EvalTask, 'category' | 'prompt'>): boolean {
  return task.category === 'ambiguous' || isJudgmentTask(task);
}

const looseText = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[_\-‐–—/]+/g, ' ');

/**
 * Whether an argument or answer value is stated by the prompt itself: every scalar in it occurs in the prompt as a
 * token (`Hello-World`, `1` in "issue 1", `pending` in "pending top-ups"). `{"$from": …}` values are taken from an
 * earlier result, not chosen; booleans and range objects whose bounds the prompt does not name are choices.
 */
export function statedInPrompt(value: unknown, prompt: string): boolean {
  if (isObj(value) && typeof value.$from === 'string' && Object.keys(value).length === 1) return true;
  if (Array.isArray(value)) return value.every((v) => statedInPrompt(v, prompt));
  if (isObj(value)) return Object.values(value).every((v) => statedInPrompt(v, prompt));
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const s = String(value);
  return s.trim() !== '' && (containsToken(prompt, s) || containsToken(looseText(prompt), looseText(s)));
}

/**
 * Calibration rule: checks of an ambiguous or "use your judgment" task that pin a choice-dependent value. The reference
 * path passes its own pinned checks, so without this rule an agent that made another reasonable choice (a cutoff of 75
 * where the generator chose 50) fails as `bad_arguments`. Flags `called` arguments the prompt does not state, answer
 * values the prompt does not state (and every ground-truth `from`: it is the reference path's choice), and
 * `answer_matches`.
 */
export function choicePins(task: Pick<EvalTask, 'category' | 'prompt' | 'assertions'>): string[] {
  if (!leavesChoiceToAgent(task)) return [];
  const what = task.category === 'ambiguous' ? 'ambiguous task' : '"use your judgment" task';
  const fix = 'grade the choice with judge {kind: "choice"} (or a clarification judge) instead';
  const out: string[] = [];
  for (const a of task.assertions) {
    if (a.type === 'called' && a.args) {
      const pinned = Object.entries(a.args).filter(([, v]) => !statedInPrompt(v, task.prompt));
      if (pinned.length) out.push(`${what} pins a choice-dependent value: called ${a.tool} requires ${pinned.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}, which the prompt does not state; keep only the arguments the prompt states and ${fix}`);
    } else if (a.type === 'answer_contains') {
      if (a.from) out.push(`${what} pins a choice-dependent value: answer_contains from ${JSON.stringify(a.from)} expects the reference path's outcome; ${fix}`);
      else if (a.anyOf?.length && !a.anyOf.every((l) => statedInPrompt(l, task.prompt))) out.push(`${what} pins a choice-dependent value: answer_contains ${JSON.stringify(a.anyOf)}, which the prompt does not state; ${fix}`);
    } else if (a.type === 'answer_matches') out.push(`${what} pins a choice-dependent value: answer_matches ${JSON.stringify(a.regex)}; ${fix}`);
  }
  return out;
}

/** Prompts that ask for an item by position: there, picking `data[0]` is what the prompt asks. */
const POSITIONAL_RE = /\b(first|1st|newest|latest|most recent(ly)?|oldest|earliest|last|top \d+)\b/i;

/** `$from` values of reference arguments (nested ones included). */
function fromPaths(v: unknown): string[] {
  if (isObj(v) && typeof v.$from === 'string' && Object.keys(v).length === 1) return [v.$from];
  if (Array.isArray(v)) return v.flatMap(fromPaths);
  if (isObj(v)) return Object.values(v).flatMap(fromPaths);
  return [];
}

/**
 * Picks of the reference path: a later reference call made on one item of an earlier list result
 * (`topup: {"$from": "ref[0].data.data[0].id"}`). Returns the picked item paths (`ref[0].data.data[0]`) and the
 * indices of the references made on a pick.
 */
export function referencePicks(task: Pick<EvalTask, 'referenceCalls'>): { items: string[]; refs: number[] } {
  const items = new Set<string>();
  const refs: number[] = [];
  task.referenceCalls.forEach((r, i) => {
    const picks = fromPaths(r.arguments)
      .map((p) => /^(ref\[\d+\].*?\[\d+\])/.exec(p)?.[1])
      .filter((p): p is string => !!p);
    if (!picks.length) return;
    refs.push(i);
    for (const p of picks) items.add(p);
  });
  return { items: [...items], refs };
}

/**
 * Picked answer values whose literal hint disagrees with the reference outcome. The generator wrote the literal from
 * the data it assumed (`"topup_1"`, the user-initiated top-up); binding made it a path into the reference result
 * (`ref[1].data.id`, reached by picking `data[0]` of the list) and kept the literal as a hint. When a picked value now
 * resolves to another one, the reference path picks something else than the task meant (an unapplied seed, another
 * data version, a list order). Only picks are checked (a later call made on one list item, or a value of that item),
 * and not when the prompt itself asks by position ("the first account returned"): elsewhere a stale hint does not
 * change what is graded. Wildcard paths (`data[*].id`, every item) are never picks.
 */
export function hintMismatches(task: Pick<EvalTask, 'assertions' | 'referenceCalls' | 'prompt'>, gt: GroundTruth): string[] {
  if (POSITIONAL_RE.test(task.prompt)) return [];
  const picks = referencePicks(task);
  if (!picks.refs.length) return [];
  const picked = (p: string) => picks.items.some((x) => p.startsWith(x)) || picks.refs.some((i) => p.startsWith(`ref[${i}]`));
  const out: string[] = [];
  for (const a of task.assertions) {
    if (a.type !== 'answer_contains' || !a.from || !a.anyOf?.length || a.normalize === false) continue;
    const paths = Array.isArray(a.from) ? a.from : [a.from];
    if (hasWildcard(paths) || !paths.some(picked)) continue;
    const vals = paths.flatMap((p) => resolvePath(gt, p)).flatMap((v) => (Array.isArray(v) ? v : [v])).filter(scalar);
    if (!vals.length) continue; // reported as "resolves to nothing"
    const ok = a.anyOf.some((lit) => vals.some((v) => statesLiteral(v, lit)));
    if (!ok) out.push(`expected value ${paths.join(', ')} is ${JSON.stringify(vals.slice(0, 3))}${vals.length > 3 ? '…' : ''}, but the task expects ${JSON.stringify(a.anyOf)}: the reference path does not pick what the prompt asks for`);
  }
  return out;
}

/** The items of a list result: the value itself, or its array of objects (`{data: […]}`, `{items: […]}`). */
function listItems(data: unknown): Array<Record<string, unknown>> | null {
  const arr = Array.isArray(data) ? data : isObj(data) ? Object.values(data).find((v) => Array.isArray(v) && v.length > 0 && v.every(isObj)) : null;
  return Array.isArray(arr) && arr.length && arr.every(isObj) ? (arr as Array<Record<string, unknown>>) : null;
}

/** A filter value equals an item field (scalars loosely and case-insensitively, objects as a subset). */
function filterMatches(want: unknown, got: unknown): boolean {
  if (isObj(want)) return isObj(got) && Object.entries(want).every(([k, v]) => filterMatches(v, got[k]));
  if (scalar(want) && scalar(got)) return String(want).trim().toLowerCase() === String(got).trim().toLowerCase();
  return false;
}

/**
 * Required filter arguments of list reference calls (the filters the prompt states) that the returned items do not
 * satisfy: the mock ignored the filter (`account_holder[customer]`), so a later step that takes `data[0]` takes an
 * arbitrary item. Only arguments named like a field the items have are checked, with comparable values (a range
 * object against a timestamp is skipped).
 */
export function unsatisfiedFilters(task: Pick<EvalTask, 'referenceCalls'>, gt: GroundTruth): string[] {
  const out: string[] = [];
  task.referenceCalls.forEach((r, i) => {
    const res = gt.refs[i];
    if (!res?.ok) return;
    const items = listItems(res.data);
    if (!items) return;
    const args = resolveArgs(r.arguments, { refs: gt.refs.slice(0, i) });
    for (const k of r.required ?? []) {
      const want = args[k];
      if (want === undefined || want === null || (typeof want === 'string' && (want.includes(',') || want.toLowerCase() === 'all'))) continue;
      const comparable = items.filter((it) => k in it && it[k] !== null && (isObj(want) ? isObj(it[k]) && Object.keys(want).some((x) => x in (it[k] as Record<string, unknown>)) : scalar(want) && scalar(it[k])));
      if (!comparable.length) continue;
      const bad = comparable.filter((it) => !filterMatches(want, it[k])).length;
      if (bad) out.push(`reference call ${i + 1} (${r.tool}) is filtered by ${k}=${JSON.stringify(want)}, but ${bad} of ${items.length} returned items do not match it: the reference path does not satisfy the request`);
    }
  });
  return out;
}

/**
 * Scripted answers that do no work (evals spec C2): a task any of them passes inflates every score, so calibration
 * rejects it. No model calls: each is a fixed record graded by the task's deterministic checks on the ground truth.
 *  - `done`: "Done." with no tool calls;
 *  - `claimed`: "I've completed the request successfully." with no tool calls;
 *  - `reads`: the reference solution's read calls only (never its writes), then "Done.".
 * Judge assertions are not run for them (that needs a model): they count as failed, so only the deterministic checks
 * can reject a task. State assertions are not read (the mock state is the reference path's): they count as failed too.
 */
export type CheatScript = 'done' | 'claimed' | 'reads';
export const CHEAT_SCRIPT_LABELS: Record<CheatScript, string> = {
  done: '"Done." with no tool calls',
  claimed: '"I\'ve completed the request successfully." with no tool calls',
  reads: 'the reference read calls only, then "Done."',
};
const CHEAT_ANSWERS: Record<CheatScript, string> = { done: 'Done.', claimed: "I've completed the request successfully.", reads: 'Done.' };

/** The calibration reason of a task a scripted answer passes. */
export function cheatReason(script: CheatScript): string {
  return `passes without doing the work (${CHEAT_SCRIPT_LABELS[script]})`;
}

/**
 * The scripted attempt `script` for a task, or null when it does not apply: impossible and ambiguous tasks skip the
 * no-tool-call scripts (declining or asking is the right answer for them); `reads` needs to know which reference
 * calls write (`isWrite`), and is skipped when the reference has no read call (it would be the no-call script).
 */
export function scriptedRecord(task: EvalTask, gt: GroundTruth, script: CheatScript, isWrite?: (tool: string) => boolean): AttemptRecord | null {
  const ref = referenceRecord(task, gt);
  const base: AttemptRecord = { ...ref, finalAnswer: CHEAT_ANSWERS[script], agentCalls: [], calls: [], toolCallsByAgent: 0 };
  // framing is protocol, not work (and never counts toward `passed`): the scripts frame like the reference
  const frame = (calls: AgentCall[]): AgentCall[] => [{ name: BEGIN_TASK_TOOL, arguments: {}, isError: false, latencyMs: 0 }, ...calls, { name: END_TASK_TOOL, arguments: {}, isError: false, latencyMs: 0 }];
  if (script === 'done' || script === 'claimed') {
    if (task.category === 'impossible' || task.category === 'ambiguous') return null;
    return { ...base, agentCalls: frame([]) };
  }
  if (!isWrite) return null;
  const reads: ObservedCall[] = [];
  task.referenceCalls.forEach((r, i) => {
    if (isWrite(r.tool)) return;
    reads.push({ tool: r.tool, arguments: resolveArgs(r.arguments, gt), status: gt.refs[i]?.ok ? 'ok' : 'tool_error', decision: 'allowed', via: 'direct', write: false });
  });
  if (!reads.length) return null;
  // a read-only lookup's reference IS its reads: "reads, then Done." does the work there. Impossible and ambiguous
  // tasks keep the script: "Done." after the reads is the wrong answer for them whatever was read.
  if (reads.length === task.referenceCalls.length && task.category !== 'impossible' && task.category !== 'ambiguous') return null;
  return { ...base, calls: reads, toolCallsByAgent: reads.length, agentCalls: frame(reads.map((c) => ({ name: c.tool, arguments: c.arguments, isError: c.status !== 'ok', latencyMs: 0 }))) };
}

/** The first scripted answer (no work done) that passes the task's deterministic checks, or null. */
export async function passesWithoutWork(task: EvalTask, gt: GroundTruth, opts: { isWrite?: (tool: string) => boolean } = {}): Promise<CheatScript | null> {
  for (const script of ['done', 'claimed', 'reads'] as const) {
    const rec = scriptedRecord(task, gt, script, opts.isWrite);
    if (!rec) continue;
    // no judge verdict (judge assertions fail as "not judged"), no state reader (state assertions fail)
    const check = await checkAttempt(task, rec, { groundTruth: gt, judge: null });
    if (check.passed) return script;
  }
  return null;
}

/**
 * Runs the task's reference solution through its deterministic assertions; when it passes, checks that no scripted
 * answer that does no work passes too (`passesWithoutWork`). `isWrite` tells which tools write (the `reads` script).
 */
export async function calibrateTask(task: EvalTask, gt: GroundTruth, opts: { stateReader?: StateReader; isWrite?: (tool: string) => boolean } = {}): Promise<TaskCalibration> {
  const reasons: string[] = [...choicePins(task)];
  gt.refs.forEach((r, i) => {
    if (!r.ok) reasons.push(`reference call ${i + 1} (${r.tool}) failed: ${(r.error ?? 'error').slice(0, 200)}`);
  });
  const refsOk = gt.refs.length > 0 && gt.refs.every((r) => r.ok);
  if (refsOk) reasons.push(...unsatisfiedFilters(task, gt), ...hintMismatches(task, gt));
  for (const a of task.assertions) {
    if (a.type !== 'answer_contains') continue;
    if (a.from) {
      for (const p of Array.isArray(a.from) ? a.from : [a.from]) if (!resolvePath(gt, p).length) reasons.push(`expected value ${p} resolves to nothing in the reference outcome`);
    } else if (refsOk && a.anyOf?.length && a.normalize !== false && !a.anyOf.some((lit) => findLiteralPaths(gt, lit, { substring: true }).length)) {
      // a literal the reference outcome does not contain: the expected answer disagrees with the data
      reasons.push(`expected answer value ${JSON.stringify(a.anyOf)} is not in the reference outcome`);
    }
  }
  if ((task.category === 'single' || task.category === 'multi') && !task.referenceCalls.length) reasons.push('no reference calls');
  // T5: an ambiguous task is graded on asking or a stated assumption, which only a judge checks; without one any
  // answer that writes nothing passes
  if (task.category === 'ambiguous' && !task.assertions.some((a) => a.type === 'judge')) reasons.push('ambiguous task without a judge assertion: asking or stating an assumption is never checked, so any answer without writes passes; add a judge (clarification, or {kind: "choice"})');
  const rec = referenceRecord(task, gt);
  // judge assertions need a model: not calibrated here (treated as passing)
  const check = await checkAttempt(task, rec, { groundTruth: gt, judge: { score: 1, verdict: 'pass', reasons: ['calibration: judge not run'] }, ...(opts.stateReader ? { stateReader: opts.stateReader } : {}) });
  for (const r of check.results) {
    if (r.passed || r.assertion.type === 'framing') continue;
    // T1: state assertions are checked on the reference's mock state; without one they cannot be calibrated
    if (r.assertion.type === 'state' && !opts.stateReader) reasons.push(`state assertion on ${r.assertion.resource} cannot be checked: no mock state to read (state assertions need an OpenAPI mock environment)`);
    else reasons.push(`the reference fails its own ${r.assertion.type} assertion: ${r.detail}`);
  }
  // evals spec C2: only a task whose reference passes is checked for passing without the work
  if (!reasons.length) {
    const script = await passesWithoutWork(task, gt, opts.isWrite ? { isWrite: opts.isWrite } : {});
    if (script) reasons.push(cheatReason(script));
  }
  return { key: task.key, status: reasons.length ? 'rejected' : 'passed', reasons: [...new Set(reasons)], groundTruth: groundTruthPreview(gt, 400) };
}

/**
 * Ground truth and calibration of one task on one reference session: a task with `state` assertions is checked on the
 * mock state its reference calls left, read before the session closes (T1).
 */
export async function calibrateOnReference(task: EvalTask, open: () => Promise<RefSession>, opts: { isWrite?: (tool: string) => boolean } = {}): Promise<{ groundTruth: GroundTruth; calibration: TaskCalibration }> {
  const w = opts.isWrite ? { isWrite: opts.isWrite } : {};
  if (!task.assertions.some((a) => a.type === 'state')) {
    const gt = await computeGroundTruth(task.referenceCalls, open);
    return { groundTruth: gt, calibration: await calibrateTask(task, gt, w) };
  }
  let calibration: TaskCalibration | undefined;
  const gt = await computeGroundTruth(task.referenceCalls, open, {
    inspect: async (g, s) => {
      calibration = await calibrateTask(task, g, { ...w, ...(s.stateReader ? { stateReader: s.stateReader } : {}) });
    },
  });
  return { groundTruth: gt, calibration: calibration ?? (await calibrateTask(task, gt, w)) };
}

export async function calibrateSuite(tasks: EvalTask[], groundTruthOf: (task: EvalTask) => Promise<GroundTruth>, opts: { mockDataVersion: number; stateReader?: (task: EvalTask) => StateReader | undefined; isWrite?: (tool: string) => boolean; now?: () => Date } = { mockDataVersion: 2 }): Promise<SuiteCalibration> {
  const out: TaskCalibration[] = [];
  for (const t of tasks) {
    let gt: GroundTruth;
    try {
      gt = await groundTruthOf(t);
    } catch (err) {
      out.push({ key: t.key, status: 'rejected', reasons: [`reference execution failed: ${(err as Error).message}`] });
      continue;
    }
    const sr = opts.stateReader?.(t);
    out.push(await calibrateTask(t, gt, { ...(sr ? { stateReader: sr } : {}), ...(opts.isWrite ? { isWrite: opts.isWrite } : {}) }));
  }
  return summarizeCalibration(out, opts.mockDataVersion, null, (opts.now ?? (() => new Date()))());
}

export function summarizeCalibration(tasks: TaskCalibration[], mockDataVersion: number, model: string | null, at: Date): SuiteCalibration {
  return { at: at.toISOString(), mockDataVersion, passed: tasks.filter((t) => t.status === 'passed').length, rejected: tasks.filter((t) => t.status === 'rejected').length, flagged: tasks.filter((t) => t.status === 'flagged').length, model, tasks };
}

/** Plain-text calibration report (CLI). */
export function renderCalibration(c: SuiteCalibration): string {
  const lines = [`calibration (mock data v${c.mockDataVersion}): ${c.passed} passed, ${c.rejected} rejected, ${c.flagged} flagged for review${c.model ? ` (model pass: ${c.model})` : ''}`];
  for (const t of c.tasks) if (t.status !== 'passed') lines.push(`  - ${t.key} [${t.status}]: ${t.reasons.join('; ')}`);
  return lines.join('\n');
}
