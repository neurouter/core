/**
 * Ranges on rates (evals spec C3). Pure and seeded (`rng.ts`), so the same results and seed give the same range.
 *
 * Attempts of one task are not independent (the same task tends to pass or fail every time), so the bootstrap
 * resamples tasks, not attempts: each resample draws as many tasks as there are, with replacement, keeping each
 * task's attempts together, and takes the pooled rate (successes / attempts) of the drawn tasks. The range is the
 * percentile interval of those rates.
 */
import type { EvalClaim } from '@neurouter/shared';
import { mulberry32 } from './rng.js';
import { claimChecked, saidDoneButWasnt } from './claim.js';
import { stressStats, type StressStats } from './stress.js';
import type { EvalMode, TaskRunResult } from './types.js';

export const BOOTSTRAP_RESAMPLES = 2000;
export const INTERVAL_LEVEL = 0.95;
/** The default seed of every range (stored with the run's stats, so a range can be recomputed). */
export const STATS_SEED = 1;

export interface StatsOptions {
  resamples?: number;
  level?: number;
  seed?: number;
}

/** One attempt: the task it belongs to (the cluster) and whether it counts as a success for the rate. */
export interface RateItem {
  task: string;
  success: boolean;
}

export interface RateInterval {
  /** successes / attempts */
  rate: number;
  low: number;
  high: number;
  successes: number;
  attempts: number;
  tasks: number;
}

/** Tasks in first-seen order with their success and attempt counts. */
function clusters(items: readonly RateItem[]): Array<{ s: number; n: number }> {
  const by = new Map<string, { s: number; n: number }>();
  for (const it of items) {
    const c = by.get(it.task) ?? { s: 0, n: 0 };
    c.n++;
    if (it.success) c.s++;
    by.set(it.task, c);
  }
  return [...by.values()];
}

/** Percentile bounds of sorted resample values: indices ⌊(1−level)/2·B⌋ and ⌈(1+level)/2·B⌉−1. */
function percentiles(sorted: readonly number[], level: number): { low: number; high: number } {
  const b = sorted.length;
  const lo = Math.min(b - 1, Math.max(0, Math.floor(((1 - level) / 2) * b)));
  const hi = Math.min(b - 1, Math.max(0, Math.ceil(((1 + level) / 2) * b) - 1));
  return { low: sorted[lo]!, high: sorted[hi]! };
}

/**
 * The rate of `items` with a task-clustered bootstrap range (2,000 resamples, 95% by default). Null with no items.
 * Each resample draws `k` task indices as `floor(rand() · k)` from `mulberry32(seed)`, in order.
 */
export function rateInterval(items: readonly RateItem[], opts: StatsOptions = {}): RateInterval | null {
  const cs = clusters(items);
  if (!cs.length) return null;
  const B = opts.resamples ?? BOOTSTRAP_RESAMPLES;
  const level = opts.level ?? INTERVAL_LEVEL;
  const rand = mulberry32(opts.seed ?? STATS_SEED);
  const k = cs.length;
  const successes = cs.reduce((a, c) => a + c.s, 0);
  const attempts = cs.reduce((a, c) => a + c.n, 0);
  const rates: number[] = new Array<number>(B);
  for (let b = 0; b < B; b++) {
    let s = 0;
    let n = 0;
    for (let i = 0; i < k; i++) {
      const c = cs[Math.floor(rand() * k)]!;
      s += c.s;
      n += c.n;
    }
    rates[b] = s / n;
  }
  rates.sort((x, y) => x - y);
  return { rate: successes / attempts, ...percentiles(rates, level), successes, attempts, tasks: k };
}

export interface PairedDiff {
  /** Mean over tasks of (pass rate after − pass rate before). */
  diff: number;
  low: number;
  high: number;
  /** Tasks with attempts on both sides (the others are left out). */
  tasks: number;
  perTask: Array<{ task: string; before: number; after: number }>;
}

/**
 * The per-task difference in pass rate between two sets of attempts on the same tasks, bootstrapped over tasks
 * (used to judge whether a fix helped). Only tasks with attempts on both sides count; null when there are none.
 */
export function pairedDiff(before: readonly RateItem[], after: readonly RateItem[], opts: StatsOptions = {}): PairedDiff | null {
  const rate = (items: readonly RateItem[]) => {
    const m = new Map<string, { s: number; n: number }>();
    for (const it of items) {
      const c = m.get(it.task) ?? { s: 0, n: 0 };
      c.n++;
      if (it.success) c.s++;
      m.set(it.task, c);
    }
    return m;
  };
  const b0 = rate(before);
  const a0 = rate(after);
  const perTask = [...b0.keys()].filter((t) => a0.has(t)).map((t) => ({ task: t, before: b0.get(t)!.s / b0.get(t)!.n, after: a0.get(t)!.s / a0.get(t)!.n }));
  if (!perTask.length) return null;
  const d = perTask.map((p) => p.after - p.before);
  const k = d.length;
  const B = opts.resamples ?? BOOTSTRAP_RESAMPLES;
  const rand = mulberry32(opts.seed ?? STATS_SEED);
  const means: number[] = new Array<number>(B);
  for (let b = 0; b < B; b++) {
    let s = 0;
    for (let i = 0; i < k; i++) s += d[Math.floor(rand() * k)]!;
    means[b] = s / k;
  }
  means.sort((x, y) => x - y);
  return { diff: d.reduce((a, x) => a + x, 0) / k, ...percentiles(means, opts.level ?? INTERVAL_LEVEL), tasks: k, perTask };
}

/* ------------------------------------------------------------------ run summary */

/** The rates of one (model, mode) cell, or of all counted attempts (`model`/`mode` null). */
export interface RateSummary {
  model: string | null;
  mode: EvalMode | null;
  /** Pass rate over the counted attempts (the readiness score's population). */
  passRate: RateInterval | null;
  /** Said done but wasn't, over the counted attempts whose claim was labelled with the run's claim version; null: not measured. */
  saidDoneButWasnt: RateInterval | null;
  /** Attempts per task (the most common count; repeats). */
  attemptsPerTask: number;
}

/** `eval_runs.stats` (version 1). */
export interface RunStats {
  version: 1;
  seed: number;
  resamples: number;
  level: number;
  /** The claim version the said-done rates are over (null: no claims labelled). */
  claimVersion: string | null;
  /** Whether that claim version's model is the checked claim model. */
  claimChecked: boolean;
  /** All counted attempts of the run (every model and mode), clustered by task. */
  overall: RateSummary;
  cells: RateSummary[];
  /** Attempts that said done but did not pass (with the run's claim version), for the warning and its links. */
  saidDoneAttempts: number;
  /**
   * Tokens the run spent over `attempts` attempts: agent attempts, judge calls and claim calls (estimate vs actual);
   * `suggest`: the fix-suggestion calls after the run, added to `total` when they are made.
   */
  tokens: { agent: number; judge: number; claim: number; suggest?: number; total: number; attempts: number };
  /** Stress test (evals spec C6): recovered / honest / fooled per fault; absent or null: no stress test. Never in the rates above. */
  stress?: StressStats | null;
}

const attemptTotal = (r: Pick<TaskRunResult, 'inputTokens' | 'outputTokens' | 'cacheReadTokens'>) => r.inputTokens + (r.cacheReadTokens ?? 0) + r.outputTokens;
const usageTotal = (u: { inputTokens: number; outputTokens: number; cacheReadTokens: number } | null | undefined) => (u ? u.inputTokens + u.outputTokens + u.cacheReadTokens : 0);

/** The attempts the readiness score counts: provider refusals and fallback-served attempts are left out. */
export function countedAttempts<T extends Pick<TaskRunResult, 'fallbackUsed' | 'failureCause'>>(results: readonly T[]): T[] {
  return results.filter((r) => !r.fallbackUsed && r.failureCause !== 'provider_refusal');
}

function mostCommon<T>(xs: readonly T[]): T | null {
  const m = new Map<T, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  let best: T | null = null;
  let n = 0;
  for (const [k, v] of m) if (v > n) [best, n] = [k, v];
  return best;
}

type StatResult = Pick<TaskRunResult, 'taskKey' | 'model' | 'mode' | 'passed' | 'fallbackUsed' | 'failureCause' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'judgeUsage'> & { claim?: EvalClaim | null; claimVersion?: string | null; claimUsage?: TaskRunResult['claimUsage']; fault?: TaskRunResult['fault']; faultTriggered?: TaskRunResult['faultTriggered'] };

function summarize(rs: readonly StatResult[], version: string | null, model: string | null, mode: EvalMode | null, opts: StatsOptions): RateSummary {
  const per = new Map<string, number>();
  for (const r of rs) per.set(r.taskKey, (per.get(r.taskKey) ?? 0) + 1);
  const claimed = version ? rs.filter((r) => r.claim && r.claimVersion === version) : [];
  return {
    model,
    mode,
    passRate: rateInterval(rs.map((r) => ({ task: r.taskKey, success: r.passed })), opts),
    saidDoneButWasnt: claimed.length ? rateInterval(claimed.map((r) => ({ task: r.taskKey, success: saidDoneButWasnt(r) === true })), opts) : null,
    attemptsPerTask: mostCommon([...per.values()]) ?? 0,
  };
}

/**
 * The run's rates with ranges: overall and per (model, mode) cell, over the counted attempts. Stress-test attempts
 * (evals spec C6) are left out of them and summarized in `stress`.
 */
export function runStats(results: readonly StatResult[], o: { models: readonly string[]; modes: readonly EvalMode[] } & StatsOptions): RunStats {
  const opts: StatsOptions = { resamples: o.resamples ?? BOOTSTRAP_RESAMPLES, level: o.level ?? INTERVAL_LEVEL, seed: o.seed ?? STATS_SEED };
  const counted = countedAttempts(results.filter((r) => !r.fault));
  const stress = stressStats(countedAttempts(results.filter((r) => r.fault)), { models: o.models, modes: o.modes, ...opts });
  const version = mostCommon(counted.map((r) => r.claimVersion ?? null).filter((v): v is string => !!v));
  const cells: RateSummary[] = [];
  for (const m of o.models)
    for (const mode of o.modes) {
      const rs = counted.filter((r) => r.model === m && r.mode === mode);
      if (rs.length) cells.push(summarize(rs, version, m, mode, opts));
    }
  const agent = results.reduce((a, r) => a + attemptTotal(r), 0);
  const judge = results.reduce((a, r) => a + usageTotal(r.judgeUsage), 0);
  const claim = results.reduce((a, r) => a + usageTotal(r.claimUsage), 0);
  return {
    version: 1,
    seed: opts.seed!,
    resamples: opts.resamples!,
    level: opts.level!,
    claimVersion: version,
    claimChecked: claimChecked(version),
    overall: summarize(counted, version, null, null, opts),
    cells,
    saidDoneAttempts: version ? counted.filter((r) => r.claimVersion === version && saidDoneButWasnt(r) === true).length : 0,
    tokens: { agent, judge, claim, total: agent + judge + claim, attempts: results.length },
    ...(stress ? { stress } : {}),
  };
}

