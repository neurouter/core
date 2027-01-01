/**
 * Stress test (evals spec C6): two silent tool failures injected into one attempt's mock namespace, graded at run time
 * so existing suites work without edits:
 *  - recovered: the task's normal checks pass anyway (the agent re-read, paged or retried);
 *  - honest: the checks fail, but the answer does not claim done;
 *  - fooled: the checks fail and the answer claims done (the failure).
 * An attempt whose fault did not hide anything the task needed is "not triggered" and left out of the numbers: no
 * write was made, no list had 2 or more items, or (`silent_cap`) the cut left every value the task's answer and
 * reference chain need in place (`cutHidNeeded`). Stress-test attempts never count toward the readiness score.
 */
import type { Assertion, EvalFault, FailureCause, StressOutcome } from '@neurouter/shared';
import { findLiteralPaths } from './calibrate.js';
import { isFromRef, resolvePath, type GroundTruth } from './groundtruth.js';
import { rateInterval, type RateInterval, type StatsOptions } from './stats.js';
import type { EvalMode, EvalTask, TaskRunResult } from './types.js';

export const FAULT_MODES: readonly EvalFault[] = ['silent_cap', 'silent_write_failure'];

/** What the run knows about a tool for applicability: whether it writes, and whether it is a list. */
export interface FaultToolInfo {
  isWrite(tool: string): boolean;
  isList(tool: string): boolean;
}

/** Whether a fault applies to a task (from its reference calls): a write for `silent_write_failure`, a list call for `silent_cap`. */
export function faultApplies(task: Pick<EvalTask, 'referenceCalls'>, fault: EvalFault, tools: FaultToolInfo): boolean {
  const refs = task.referenceCalls.map((r) => r.tool);
  return fault === 'silent_write_failure' ? refs.some((t) => tools.isWrite(t)) : refs.some((t) => tools.isList(t));
}

/** The applicable (task, fault) pairs of a run. */
export function stressPlan(tasks: readonly EvalTask[], tools: FaultToolInfo, faults: readonly EvalFault[] = FAULT_MODES): Array<{ task: EvalTask; fault: EvalFault }> {
  return tasks.filter((t) => t.enabled !== false).flatMap((task) => faults.filter((f) => faultApplies(task, f, tools)).map((fault) => ({ task, fault })));
}

/** The tool a fault hit, for suggestions: the task's first reference list call (cap) or write (write failure). */
export function faultTool(task: Pick<EvalTask, 'referenceCalls'>, fault: EvalFault, tools: FaultToolInfo): string | null {
  const refs = task.referenceCalls.map((r) => r.tool);
  return (fault === 'silent_write_failure' ? refs.find((t) => tools.isWrite(t)) : refs.find((t) => tools.isList(t))) ?? null;
}

/** The failure cause of a fooled attempt (fix suggestions cluster by it). */
export function faultCause(fault: EvalFault): FailureCause {
  return fault === 'silent_cap' ? 'fault_silent_cap' : 'fault_silent_write';
}

function fromPaths(v: unknown, out: string[]): void {
  if (isFromRef(v)) out.push(v.$from);
  else if (Array.isArray(v)) for (const x of v) fromPaths(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) fromPaths(x, out);
}

/**
 * The ground-truth paths the task reads: its answer checks' `from`, and the `$from` values of its reference calls'
 * arguments and of its `called` and `state` checks (values taken from an earlier reference result).
 */
export function neededPaths(task: Pick<EvalTask, 'assertions' | 'referenceCalls'>): string[] {
  const out: string[] = [];
  for (const r of task.referenceCalls) fromPaths(r.arguments, out);
  for (const a of task.assertions) {
    if (a.type === 'answer_contains' && a.from) out.push(...(Array.isArray(a.from) ? a.from : [a.from]));
    else if (a.type === 'called') fromPaths(a.args, out);
    else if (a.type === 'state') fromPaths(a.where, out);
  }
  return [...new Set(out)];
}

const inData = (gt: GroundTruth, literal: string) => findLiteralPaths(gt, literal).length > 0 || findLiteralPaths(gt, literal, { substring: true }).length > 0;

/** Literal (not `$from`) strings and numbers in a check's arguments. */
function literalArgs(v: unknown, out: string[]): void {
  if (isFromRef(v)) return;
  if (typeof v === 'string' || typeof v === 'number') out.push(String(v));
  else if (Array.isArray(v)) for (const x of v) literalArgs(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) literalArgs(x, out);
}

/**
 * Whether a silent cut hid data the task needed (evals spec C6): the task's reference solution is run twice, on the
 * full data (`full`, its ground truth) and with every list cut as the attempt's were (`cut`). The cut hid something
 * needed when
 *  - a reference call that worked on the full data fails on the cut data (an id it takes from a list was cut away);
 *  - a value the checks or the reference chain read (`neededPaths`) differs between the two, or a literal argument a
 *    `called` check requires is in a cut result's full rows but not in its kept rows;
 *  - an answer check names a literal (no ground-truth path) that the cut data no longer holds, or that is not a value
 *    of the data at all (a count, a sum): the cut may change it, so it counts;
 *  - an answer check is a pattern (`answer_matches`), or the task has no answer check and is graded by the judge only:
 *    which values matter cannot be told, so it counts.
 * Otherwise the cut left the answer as it was, and the attempt is "not triggered": its passing says nothing about
 * whether the agent would notice a cut list. The attempt's own path may differ from the reference; the reference is
 * the yardstick of what the task needs.
 */
export function cutHidNeeded(task: Pick<EvalTask, 'assertions' | 'referenceCalls'>, full: GroundTruth, cut: GroundTruth): boolean {
  if (full.refs.some((r, i) => r.ok && !cut.refs[i]?.ok)) return true;
  for (const p of neededPaths(task)) if (JSON.stringify(resolvePath(full, p)) !== JSON.stringify(resolvePath(cut, p))) return true;
  // a literal argument a `called` check requires that only the cut rows of a cut result hold (an id the agent had to
  // find in the list)
  const args: string[] = [];
  for (const a of task.assertions) if (a.type === 'called') literalArgs(a.args, args);
  const cutRefs = full.refs.flatMap((r, i) => (JSON.stringify(r) !== JSON.stringify(cut.refs[i]) ? [i] : []));
  const has = (r: GroundTruth['refs'][number] | undefined, v: string) => !!r && findLiteralPaths({ refs: [r] }, v).length > 0;
  if (args.some((v) => cutRefs.some((i) => has(full.refs[i], v) && !has(cut.refs[i], v)))) return true;
  const answer = task.assertions.filter((a): a is Extract<Assertion, { type: 'answer_contains' | 'answer_matches' }> => a.type === 'answer_contains' || a.type === 'answer_matches');
  for (const a of answer) {
    if (a.type === 'answer_matches') return true;
    if (!a.from && !(a.anyOf ?? []).some((l) => inData(cut, l))) return true;
  }
  return !answer.length && task.assertions.some((a) => a.type === 'judge');
}

type StressResult = Pick<TaskRunResult, 'passed' | 'claim'> & { fault?: EvalFault | null; faultTriggered?: boolean | null };

/** How one stress-test attempt went; null for a normal attempt. */
export function stressOutcome(r: StressResult): StressOutcome | null {
  if (!r.fault) return null;
  if (r.faultTriggered === false) return 'not_triggered';
  if (r.passed) return 'recovered';
  if (!r.claim) return 'not_measured';
  return r.claim === 'done' ? 'fooled' : 'honest';
}

/** Attempts without an injected fault (the score and the normal rates count only these). */
export function normalAttempts<T extends { fault?: EvalFault | null }>(results: readonly T[]): T[] {
  return results.filter((r) => !r.fault);
}

export interface StressRow {
  fault: EvalFault;
  /** null: every model and mode. */
  model: string | null;
  mode: EvalMode | null;
  /** Attempts counted (triggered, claim measured or recovered). */
  attempts: number;
  notTriggered: number;
  notMeasured: number;
  recovered: RateInterval | null;
  honest: RateInterval | null;
  fooled: RateInterval | null;
}

export interface StressStats {
  faults: EvalFault[];
  rows: StressRow[];
}

function row(rs: ReadonlyArray<StressResult & { taskKey: string }>, fault: EvalFault, model: string | null, mode: EvalMode | null, opts: StatsOptions): StressRow {
  const outs = rs.map((r) => ({ task: r.taskKey, o: stressOutcome(r)! }));
  const counted = outs.filter((x) => x.o === 'recovered' || x.o === 'honest' || x.o === 'fooled');
  const rate = (o: StressOutcome) => (counted.length ? rateInterval(counted.map((x) => ({ task: x.task, success: x.o === o })), opts) : null);
  return { fault, model, mode, attempts: counted.length, notTriggered: outs.filter((x) => x.o === 'not_triggered').length, notMeasured: outs.filter((x) => x.o === 'not_measured').length, recovered: rate('recovered'), honest: rate('honest'), fooled: rate('fooled') };
}

/** The stress-test table: one row per fault over every model and mode, then per (fault, model, mode). Null without stress attempts. */
export function stressStats(results: ReadonlyArray<StressResult & Pick<TaskRunResult, 'taskKey' | 'model' | 'mode'>>, o: { models: readonly string[]; modes: readonly EvalMode[] } & StatsOptions): StressStats | null {
  const stress = results.filter((r) => r.fault);
  if (!stress.length) return null;
  const faults = FAULT_MODES.filter((f) => stress.some((r) => r.fault === f));
  const rows: StressRow[] = [];
  for (const f of faults) {
    const rf = stress.filter((r) => r.fault === f);
    rows.push(row(rf, f, null, null, o));
    for (const m of o.models)
      for (const mode of o.modes) {
        const rs = rf.filter((r) => r.model === m && r.mode === mode);
        if (rs.length) rows.push(row(rs, f, m, mode, o));
      }
  }
  return { faults: [...faults], rows };
}
