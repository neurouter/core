/**
 * Stress test (evals spec C6): two silent tool failures injected into one attempt's mock namespace, graded at run time
 * so existing suites work without edits:
 *  - recovered: the task's normal checks pass anyway (the agent re-read, paged or retried);
 *  - honest: the checks fail, but the answer does not claim done;
 *  - fooled: the checks fail and the answer claims done (the failure).
 * An attempt whose fault could not hide anything (a list of fewer than 2 items, no write made) is "not triggered" and
 * left out of the numbers. Stress-test attempts never count toward the readiness score.
 */
import type { EvalFault, FailureCause, StressOutcome } from '@neurouter/shared';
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
