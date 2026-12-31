import { describe, expect, it } from 'vitest';
import { claimVersion, CLAIM_MODEL } from './claim.js';
import { mulberry32 } from './rng.js';
import { pairedDiff, rateInterval, runStats, type RateItem } from './stats.js';
import { result } from './test/fixtures.js';

/**
 * evals spec C3. Reference values come from `test/stats-reference.py`, an independent Python port (stdlib only) of the
 * method: same mulberry32 stream, same task-clustered bootstrap and percentile rule. Re-run it after changing either.
 */
const A: RateItem[] = Array.from({ length: 15 }, (_, i) => Array.from({ length: 3 }, (_, j) => ({ task: `t${i}`, success: j < Math.min(3, i % 4) }))).flat();
const B: RateItem[] = Array.from({ length: 8 }, (_, i) => ({ task: `t${i}`, success: i < 5 }));
const BEFORE: RateItem[] = Array.from({ length: 10 }, (_, i) => Array.from({ length: 3 }, (_, j) => ({ task: `t${i}`, success: j < i % 3 }))).flat();
const AFTER: RateItem[] = Array.from({ length: 10 }, (_, i) => Array.from({ length: 3 }, (_, j) => ({ task: `t${i}`, success: j < Math.min(3, (i % 3) + (i % 2 === 0 ? 1 : 0)) }))).flat();

describe('mulberry32 (the stream the reference script ports)', () => {
  it('matches the Python port', () => {
    const r = mulberry32(1);
    expect([r(), r(), r()]).toEqual([0.6270739405881613, 0.002735721180215478, 0.5274470399599522]);
  });
});

describe('rateInterval: task-clustered bootstrap', () => {
  it('matches the reference values (15 tasks × 3 attempts)', () => {
    expect(rateInterval(A)).toEqual({ rate: 0.4666666666666667, low: 0.28888888888888886, high: 0.6444444444444445, successes: 21, attempts: 45, tasks: 15 });
    expect(rateInterval(A, { seed: 42 })).toMatchObject({ low: 0.28888888888888886, high: 0.6666666666666666 });
    expect(rateInterval(A, { level: 0.9 })).toMatchObject({ low: 0.3111111111111111, high: 0.6222222222222222 });
  });

  it('matches the reference values (8 tasks × 1 attempt)', () => {
    expect(rateInterval(B)).toMatchObject({ rate: 0.625, low: 0.25, high: 0.875, tasks: 8, attempts: 8 });
  });

  it('the same seed gives the same range; another seed may differ', () => {
    expect(rateInterval(A, { seed: 7 })).toEqual(rateInterval(A, { seed: 7 }));
    expect(rateInterval(A, { seed: 1 })).not.toEqual(rateInterval(A, { seed: 42 }));
  });

  it('keeps a task\'s attempts together: the range is wider than if attempts were independent', () => {
    // 10 tasks that always pass, 10 that never do, 5 attempts each: clustered, the rate's spread is that of 20 coin flips
    const items = Array.from({ length: 20 }, (_, i) => Array.from({ length: 5 }, () => ({ task: `t${i}`, success: i < 10 }))).flat();
    const clustered = rateInterval(items)!;
    const unclustered = rateInterval(items.map((x, i) => ({ ...x, task: `a${i}` })))!;
    expect(clustered.high - clustered.low).toBeGreaterThan(unclustered.high - unclustered.low);
    // close to the binomial interval of 20 tasks: 0.5 ± 1.96·sqrt(0.25/20) ≈ ±0.22
    expect(clustered.high - clustered.low).toBeGreaterThan(0.35);
    expect(clustered.high - clustered.low).toBeLessThan(0.5);
  });

  it('is degenerate when every task agrees, and null without attempts', () => {
    expect(rateInterval([{ task: 'a', success: true }, { task: 'b', success: true }])).toMatchObject({ rate: 1, low: 1, high: 1 });
    expect(rateInterval([])).toBeNull();
  });
});

describe('pairedDiff', () => {
  it('matches the reference values', () => {
    const d = pairedDiff(BEFORE, AFTER)!;
    expect({ diff: d.diff, low: d.low, high: d.high, tasks: d.tasks }).toEqual({ diff: 0.16666666666666666, low: 0.06666666666666668, high: 0.2666666666666667, tasks: 10 });
  });

  it('only counts tasks on both sides; null when none', () => {
    const d = pairedDiff([{ task: 'a', success: false }, { task: 'b', success: true }], [{ task: 'a', success: true }])!;
    expect(d.tasks).toBe(1);
    expect(d.perTask).toEqual([{ task: 'a', before: 0, after: 1 }]);
    expect(pairedDiff([{ task: 'a', success: true }], [{ task: 'b', success: true }])).toBeNull();
  });
});

describe('runStats', () => {
  const v = claimVersion(CLAIM_MODEL);
  const rs = [
    result({ taskKey: 'a', attempt: 1, passed: true, claim: 'done', claimVersion: v }),
    result({ taskKey: 'a', attempt: 2, passed: false, claim: 'done', claimVersion: v }),
    result({ taskKey: 'b', attempt: 1, passed: false, claim: 'declined', claimVersion: v }),
    result({ taskKey: 'b', attempt: 2, passed: false, claim: 'done', claimVersion: v }),
    // excluded like the score: a provider refusal and a fallback-served attempt
    result({ taskKey: 'c', attempt: 1, passed: false, failureCause: 'provider_refusal', claim: 'done', claimVersion: v }),
    result({ taskKey: 'c', attempt: 2, passed: false, fallbackUsed: true, claim: 'done', claimVersion: v }),
  ];

  it('rates over the counted attempts, with said done but wasn\'t over the labelled ones', () => {
    const st = runStats(rs, { models: ['m'], modes: ['tool'] });
    expect(st.overall.passRate).toMatchObject({ rate: 0.25, attempts: 4, tasks: 2 });
    expect(st.overall.saidDoneButWasnt).toMatchObject({ rate: 0.5, successes: 2, attempts: 4 });
    expect(st.saidDoneAttempts).toBe(2);
    expect(st.claimVersion).toBe(v);
    expect(st.claimChecked).toBe(true);
    expect(st.cells).toHaveLength(1);
    expect(st.overall.attemptsPerTask).toBe(2);
    expect(st.tokens.attempts).toBe(6);
  });

  it('says "not measured" (null) for runs without claims, and flags an unchecked claim model', () => {
    const none = runStats(rs.map((r) => ({ ...r, claim: null, claimVersion: null })), { models: ['m'], modes: ['tool'] });
    expect(none.overall.saidDoneButWasnt).toBeNull();
    expect(none.claimVersion).toBeNull();
    const other = runStats(rs.map((r) => ({ ...r, claimVersion: claimVersion('gpt-6-luna') })), { models: ['m'], modes: ['tool'] });
    expect(other.claimChecked).toBe(false);
  });

  it('never pools claim versions: attempts labelled with another version are left out', () => {
    const mixed = rs.map((r, i) => (i === 1 ? { ...r, claimVersion: 'claim-v0/x' } : r));
    const st = runStats(mixed, { models: ['m'], modes: ['tool'] });
    expect(st.overall.saidDoneButWasnt).toMatchObject({ attempts: 3, successes: 1 });
  });
});
