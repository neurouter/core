/**
 * Keeping tasks back from fix suggestions (evals spec C5). A suite's tasks are split 70/30 per category into `dev`
 * (fix suggestions are written from these) and `heldout` (only verify sees these), seeded by the suite id, so the same
 * suite always splits the same way. Suites with fewer than `MIN_SPLIT_TASKS` enabled tasks are not split: their verify
 * results say they were tested on the same tasks the fix came from.
 *
 * Migration 0030 splits existing suites with `assignSplits`: changing how it splits changes how those suites were split.
 */
import type { EvalCategory, EvalTaskSplit } from '@neurouter/shared';
import { mulberry32, shuffle } from './rng.js';
import type { EvalTask, TaskRunResult } from './types.js';

/** Share of each category kept back. */
export const HELDOUT_SHARE = 0.3;
/** Suites with fewer enabled tasks are not split. */
export const MIN_SPLIT_TASKS = 10;

/** FNV-1a (32 bit) of a string: a seed from an id. */
export function seedFromId(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Each task's split: per category, the keys in sorted order are shuffled with a seed from the suite id and the
 * category, and the first `round(30%)` are held out. Null when the suite has fewer than `MIN_SPLIT_TASKS` enabled tasks
 * (not split). Disabled tasks are split too, so enabling one later keeps the split.
 */
export function assignSplits(suiteId: string, tasks: ReadonlyArray<{ key: string; category: EvalCategory; enabled: boolean }>): Map<string, EvalTaskSplit> | null {
  if (tasks.filter((t) => t.enabled).length < MIN_SPLIT_TASKS) return null;
  const out = new Map<string, EvalTaskSplit>();
  const cats = [...new Set(tasks.map((t) => t.category))].sort();
  for (const c of cats) {
    const keys = tasks.filter((t) => t.category === c).map((t) => t.key).sort();
    const order = shuffle(keys, mulberry32(seedFromId(`${suiteId}:${c}`)));
    const held = Math.round(keys.length * HELDOUT_SHARE);
    order.forEach((k, i) => out.set(k, i < held ? 'heldout' : 'dev'));
  }
  return out;
}

/** Whether a suite's tasks are split (any task held out). */
export function isSplit(tasks: ReadonlyArray<Pick<EvalTask, 'split'>>): boolean {
  return tasks.some((t) => t.split === 'heldout');
}

/**
 * What fix suggestions may see (evals spec C5): the results and tasks of `dev` tasks (and of tasks never split). Held-out
 * tasks and every result of theirs are left out, so no held-out prompt, call or answer reaches the suggestion prompt.
 */
export function devOnly<R extends Pick<TaskRunResult, 'taskKey'>, T extends Pick<EvalTask, 'key' | 'split'>>(results: readonly R[], tasks: readonly T[]): { results: R[]; tasks: T[] } {
  const held = new Set(tasks.filter((t) => t.split === 'heldout').map((t) => t.key));
  return { results: results.filter((r) => !held.has(r.taskKey)), tasks: tasks.filter((t) => !held.has(t.key)) };
}

/** The tools a task's reference solution calls (names). */
export function referenceTools(task: Pick<EvalTask, 'referenceCalls'>): string[] {
  return [...new Set(task.referenceCalls.flatMap((r) => [r.tool, ...(r.alternatives ?? []).map((a) => a.tool)]))];
}

export interface VerifySelection {
  /** Every task key the verify run runs. */
  keys: string[];
  /** The affected tasks the suggestion was written from (dev, or every affected task on a suite that is not split). */
  targeted: string[];
  /** Held-out tasks whose reference calls use one of the suggestion's tools. */
  toolHeldOut: string[];
  /** The seeded sample of the other held-out tasks (regressions). */
  otherHeldOut: string[];
  /** The suite is not split: verify runs the old set (affected + 20% of passing) and says so. */
  sameTasks: boolean;
}

/**
 * The verify set (evals spec C5.3): the affected dev tasks, the held-out tasks that use one of the suggestion's tools,
 * and a seeded 20% of the other held-out tasks. On a suite that is not split: the affected tasks and a seeded 20% of
 * the passing ones, as before.
 */
export function selectVerifySet(o: { affected: string[]; tasks: ReadonlyArray<Pick<EvalTask, 'key' | 'split' | 'referenceCalls' | 'enabled'>>; tools: string[]; passing: string[]; ratio?: number; seed?: number }): VerifySelection {
  const ratio = o.ratio ?? 0.2;
  const seed = o.seed ?? 7;
  const enabled = o.tasks.filter((t) => t.enabled !== false);
  if (!isSplit(enabled)) {
    const rest = o.passing.filter((k) => !o.affected.includes(k));
    const n = Math.ceil(rest.length * ratio);
    const sample = shuffle(rest, mulberry32(seed)).slice(0, n);
    return { keys: [...o.affected, ...sample], targeted: [...o.affected], toolHeldOut: [], otherHeldOut: [], sameTasks: true };
  }
  const held = enabled.filter((t) => t.split === 'heldout');
  const tools = new Set(o.tools);
  const targeted = o.affected.filter((k) => !held.some((t) => t.key === k));
  const toolHeldOut = held.filter((t) => referenceTools(t).some((x) => tools.has(x))).map((t) => t.key);
  const others = held.map((t) => t.key).filter((k) => !toolHeldOut.includes(k));
  const otherHeldOut = shuffle(others, mulberry32(seed)).slice(0, Math.ceil(others.length * ratio));
  return { keys: [...new Set([...targeted, ...toolHeldOut, ...otherHeldOut])], targeted, toolHeldOut, otherHeldOut, sameTasks: false };
}
