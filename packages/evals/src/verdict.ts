/**
 * The result of verifying a fix (evals spec C5.4), from `pairedDiff` on the held-out tasks only:
 *  - Proven: the 95% range of the per-task change in pass rate is above 0, and no held-out task that passed every
 *    attempt before fails every attempt now;
 *  - Made it worse: the range is below 0, or such a task broke;
 *  - Not clear yet: anything else.
 * A task that seems to break is run again first (`recheckTasks`): `RECHECK_ATTEMPTS` more attempts per model and mode on
 * the build before and on the build after. It counts as broken only if it still passed every attempt before and failed
 * every attempt after, all attempts included, and the result is computed again with them. A flaky task (one that passes
 * some of the time on both builds) rarely fails 3 attempts in a row on one build and passes 3 on the other; it almost
 * never does so over 7 and 7.
 * A suite that is not split is judged on the tasks the fix came from, and says so.
 * When no judged task has results both before and after (`tasks: 0`, e.g. the verify sampled held-out tasks the base
 * run never ran), nothing was compared: the result is Not clear yet and says that no task could be compared, never
 * that the change is within chance.
 */
import type { SuggestionVerdict } from '@neurouter/shared';
import { pairedDiff, type RateItem, type StatsOptions } from './stats.js';

/** Extra attempts per model and mode, on each build, for a task that seems to break before it counts as broken. */
export const RECHECK_ATTEMPTS = 4;

/** Below this many unseen tasks using the changed tools, the result says how few there were (and offers more). */
export const MIN_TOOL_TASKS = 5;

export interface VerdictTask {
  task: string;
  before: number;
  after: number;
  change: 'better' | 'worse';
  /** Passed every attempt before, fails every attempt now. */
  broke: boolean;
}

/** `suggestions.verdict_detail` (version 1). */
export interface VerdictDetail {
  version: 1;
  verdict: SuggestionVerdict;
  /** Mean per-task change in pass rate over the judged tasks, with its 95% range (null: no task on both sides). */
  diff: number | null;
  low: number | null;
  high: number | null;
  /** Tasks the result is judged on (held-out tasks with results before and after; all of them when `sameTasks`). */
  tasks: number;
  /** Held-out tasks whose reference calls use one of the suggestion's tools. */
  toolTasks: number;
  /** The suite is not split: judged on the tasks the fix came from. */
  sameTasks: boolean;
  /** The affected tasks the fix was written from: how many now pass every attempt ("fixed what it targeted: 4 of 5"). */
  targeted: { fixed: number; total: number } | null;
  /** Judged tasks whose pass rate changed, worst first. */
  flipped: VerdictTask[];
  /** A plain note: "only 3 unseen tasks use this tool", "tested on the same tasks the fix came from". */
  notes: string[];
  /** Runs of tasks generated for this suggestion: their before (published build) and after (temporary build) runs. */
  extraRuns?: Array<{ before: string; after: string }>;
  /** Tasks that seemed to break and were run again before the result was decided. */
  recheck?: VerdictRecheck;
}

/** The re-run of tasks that seemed to break (`suggestions.verdict_detail.recheck`). */
export interface VerdictRecheck {
  /** Extra attempts per model and mode on each build. */
  attempts: number;
  /** The re-runs: `before` on the published build, `after` on the suggestion's temporary build. */
  runs: Array<{ before: string; after: string; tasks: string[] }>;
  /** Each re-run task's judged units, over all attempts: passed / attempts before and after, and whether it broke. */
  tasks: Array<{ task: string; before: { passed: number; attempts: number }; after: { passed: number; attempts: number }; broke: boolean }>;
  /** Why a re-run could not be made (the result is then decided without it). */
  error?: string;
}

export interface VerdictInput extends StatsOptions {
  before: readonly RateItem[];
  after: readonly RateItem[];
  /** Units judged (held-out task keys); null: the suite is not split, every unit with results on both sides is judged. */
  heldOut: ReadonlySet<string> | null;
  /** The targeted (affected) task keys. */
  targeted: readonly string[];
  toolTasks: number;
  /** The task a unit belongs to (units of stress-test attempts are `<task>@<fault>`); default: the unit itself. */
  taskOf?: (unit: string) => string;
  /** Tasks already run again (their extra attempts are in `before` and `after`): reported in `recheck.tasks`. */
  rechecked?: readonly string[];
}

function perUnit(items: readonly RateItem[]): Map<string, { s: number; n: number }> {
  const m = new Map<string, { s: number; n: number }>();
  for (const it of items) {
    const c = m.get(it.task) ?? { s: 0, n: 0 };
    c.n++;
    if (it.success) c.s++;
    m.set(it.task, c);
  }
  return m;
}

/** "only 3 unseen tasks use this tool" (or "no unseen task uses …"), null at `MIN_TOOL_TASKS` or more. */
export function toolTasksNote(n: number, tools: number): string | null {
  if (n >= MIN_TOOL_TASKS) return null;
  const what = tools > 1 ? 'these tools' : 'this tool';
  return n === 0 ? `no unseen task uses ${what}` : `only ${n} unseen ${n === 1 ? 'task uses' : 'tasks use'} ${what}`;
}

export const SAME_TASKS_NOTE = 'tested on the same tasks the fix came from';

/** The note when no judged task has results both before and after the fix (`tasks: 0`). */
export function noComparisonNote(sameTasks: boolean): string {
  return sameTasks ? 'no task has results both before and after the fix, so none could be compared' : 'no unseen task has results both before and after the fix, so none could be compared';
}

/**
 * The tasks to run again before the result is final: those of judged units that passed every attempt before and fail
 * every attempt after, not run again yet.
 */
export function recheckTasks(d: Pick<VerdictDetail, 'flipped'>, done: Iterable<string> = [], taskOf: (unit: string) => string = (u) => u): string[] {
  const seen = new Set(done);
  return [...new Set(d.flipped.filter((f) => f.broke).map((f) => taskOf(f.task)))].filter((t) => !seen.has(t));
}

export function verifyVerdict(o: VerdictInput & { tools?: number }): VerdictDetail {
  const taskOf = o.taskOf ?? ((u: string) => u);
  const judged = (u: string) => (o.heldOut ? o.heldOut.has(taskOf(u)) : true);
  const before = o.before.filter((x) => judged(x.task));
  const after = o.after.filter((x) => judged(x.task));
  const pd = pairedDiff(before, after, o);
  const b = perUnit(before);
  const a = perUnit(after);
  const flipped: VerdictTask[] = (pd?.perTask ?? [])
    .filter((p) => p.after !== p.before)
    .map((p) => ({ task: p.task, before: p.before, after: p.after, change: p.after > p.before ? ('better' as const) : ('worse' as const), broke: b.get(p.task)!.s === b.get(p.task)!.n && a.get(p.task)!.s === 0 }))
    .sort((x, y) => x.after - x.before - (y.after - y.before));
  const broke = flipped.some((f) => f.broke);
  const verdict: SuggestionVerdict = !pd ? 'unclear' : broke || pd.high < 0 ? 'worse' : pd.low > 0 ? 'proven' : 'unclear';
  // targeted tasks: the after run's attempts of the task (any unit of it)
  const all = perUnit(o.after.map((x) => ({ task: taskOf(x.task), success: x.success })));
  const targetedRun = o.targeted.filter((k) => all.has(k));
  const fixed = targetedRun.filter((k) => all.get(k)!.s === all.get(k)!.n).length;
  const notes: string[] = [];
  if (!pd) notes.push(noComparisonNote(!o.heldOut));
  if (!o.heldOut) notes.push(SAME_TASKS_NOTE);
  else {
    const n = toolTasksNote(o.toolTasks, o.tools ?? 1);
    if (n) notes.push(n);
  }
  const rechecked = new Set(o.rechecked ?? []);
  const recheck: VerdictRecheck | null = rechecked.size
    ? {
        attempts: RECHECK_ATTEMPTS,
        runs: [],
        tasks: [...b.keys()]
          .filter((u) => rechecked.has(taskOf(u)) && a.has(u))
          .sort()
          .map((u) => {
            const x = b.get(u)!;
            const y = a.get(u)!;
            return { task: u, before: { passed: x.s, attempts: x.n }, after: { passed: y.s, attempts: y.n }, broke: x.s === x.n && y.s === 0 };
          }),
      }
    : null;
  return {
    version: 1,
    verdict,
    diff: pd?.diff ?? null,
    low: pd?.low ?? null,
    high: pd?.high ?? null,
    tasks: pd?.tasks ?? 0,
    toolTasks: o.toolTasks,
    sameTasks: !o.heldOut,
    targeted: targetedRun.length ? { fixed, total: targetedRun.length } : null,
    flipped,
    notes,
    ...(recheck ? { recheck } : {}),
  };
}
