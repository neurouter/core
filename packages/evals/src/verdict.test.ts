import { describe, expect, it } from 'vitest';
import { mulberry32 } from './rng.js';
import type { RateItem } from './stats.js';
import { noComparisonNote, RECHECK_ATTEMPTS, recheckTasks, SAME_TASKS_NOTE, toolTasksNote, verifyVerdict, type VerdictDetail } from './verdict.js';

const items = (task: string, passes: number, n: number): RateItem[] => Array.from({ length: n }, (_, i) => ({ task, success: i < passes }));
const side = (spec: Record<string, [number, number]>) => Object.entries(spec).flatMap(([t, [p, n]]) => items(t, p, n));

describe('verify verdict (evals spec C5.4)', () => {
  it('Proven when the range is above 0 and nothing broke; judged on held-out tasks only', () => {
    const held = new Set(Array.from({ length: 8 }, (_, i) => `h${i}`));
    const before = side({ ...Object.fromEntries([...held].map((h) => [h, [0, 3]])), t1: [0, 3] });
    const after = side({ ...Object.fromEntries([...held].map((h) => [h, [3, 3]])), t1: [3, 3] });
    const v = verifyVerdict({ before, after, heldOut: held, targeted: ['t1'], toolTasks: 8 });
    expect(v.verdict).toBe('proven');
    expect(v.tasks).toBe(8);
    expect(v.low).toBeGreaterThan(0);
    expect(v.targeted).toEqual({ fixed: 1, total: 1 });
    expect(v.flipped.every((f) => f.change === 'better')).toBe(true);
    expect(v.notes).toEqual([]);
  });

  it('Made it worse when a held-out task that passed every attempt now fails every attempt, even if the rest improved', () => {
    const held = new Set(['a', 'b', 'c', 'd', 'e', 'f']);
    const before = side({ a: [3, 3], b: [0, 3], c: [0, 3], d: [0, 3], e: [0, 3], f: [0, 3] });
    const after = side({ a: [0, 3], b: [3, 3], c: [3, 3], d: [3, 3], e: [3, 3], f: [3, 3] });
    const v = verifyVerdict({ before, after, heldOut: held, targeted: [], toolTasks: 6 });
    expect(v.verdict).toBe('worse');
    expect(v.flipped[0]).toMatchObject({ task: 'a', change: 'worse', broke: true });
  });

  it('Made it worse when the range is below 0; Not clear yet otherwise', () => {
    const held = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    const down = verifyVerdict({ before: side(Object.fromEntries([...held].map((h) => [h, [3, 3]]))), after: side(Object.fromEntries([...held].map((h) => [h, [1, 3]]))), heldOut: held, targeted: [], toolTasks: 8 });
    expect(down.verdict).toBe('worse');
    expect(down.high).toBeLessThan(0);
    const same = verifyVerdict({ before: side({ a: [2, 3], b: [1, 3] }), after: side({ a: [1, 3], b: [2, 3] }), heldOut: new Set(['a', 'b']), targeted: [], toolTasks: 2 });
    expect(same.verdict).toBe('unclear');
    expect(same.notes).toEqual(['only 2 unseen tasks use this tool']);
    expect(verifyVerdict({ before: [], after: [], heldOut: new Set(), targeted: [], toolTasks: 0 }).verdict).toBe('unclear');
  });

  it('no held-out task with results before and after: Not clear yet, and says none could be compared', () => {
    // the verify sampled a held-out task the base run never ran: it has results after only
    const v = verifyVerdict({ before: side({ t1: [0, 1] }), after: side({ t1: [0, 1], h9: [1, 1] }), heldOut: new Set(['h9']), targeted: ['t1'], toolTasks: 0 });
    expect(v).toMatchObject({ verdict: 'unclear', tasks: 0, diff: null, low: null, high: null, flipped: [] });
    expect(v.notes).toEqual(['no unseen task has results both before and after the fix, so none could be compared', 'no unseen task uses this tool']);
    expect(v.notes.join(' ')).not.toMatch(/chance/);
    const unsplit = verifyVerdict({ before: side({ a: [0, 1] }), after: side({ b: [1, 1] }), heldOut: null, targeted: ['b'], toolTasks: 0 });
    expect(unsplit).toMatchObject({ verdict: 'unclear', tasks: 0 });
    expect(unsplit.notes).toEqual([noComparisonNote(true), SAME_TASKS_NOTE]);
  });

  it('a suite that is not split is judged on the same tasks, and says so', () => {
    const v = verifyVerdict({ before: side({ a: [0, 1] }), after: side({ a: [1, 1] }), heldOut: null, targeted: ['a'], toolTasks: 0 });
    expect(v.sameTasks).toBe(true);
    expect(v.notes).toEqual([SAME_TASKS_NOTE]);
  });

  it('the note on how few unseen tasks use the tools', () => {
    expect(toolTasksNote(0, 1)).toBe('no unseen task uses this tool');
    expect(toolTasksNote(1, 2)).toBe('only 1 unseen task uses these tools');
    expect(toolTasksNote(3, 1)).toBe('only 3 unseen tasks use this tool');
    expect(toolTasksNote(5, 1)).toBeNull();
  });

  /**
   * Done-when: in 100 seeded simulations of a fix that changes nothing, "Proven" appears at most 5 times, and so does
   * "Made it worse". Each simulation draws a held-out set like a 24-task suite's (7 tasks) up to a large suite's (20),
   * each task with its own true pass probability (many always pass or always fail, the rest are flaky), and draws the
   * before and after attempts (3 each) from the same probabilities. As verify does, a task that seems to break is run
   * again (`RECHECK_ATTEMPTS` more on each side, from the same probabilities) and the result is computed with every
   * attempt.
   */
  function simulate(sim: number, after: (p: number, i: number) => number = (p) => p, beforeQ: (p: number, i: number) => number = (p) => p) {
    const rand = mulberry32(1000 + sim);
    const k = 7 + Math.floor(rand() * 14);
    const p = Array.from({ length: k }, () => {
      const u = rand();
      return u < 0.3 ? 1 : u < 0.45 ? 0 : 0.15 + rand() * 0.7;
    });
    const draw = (n: number, q: (pi: number, i: number) => number, only?: ReadonlySet<string>) => p.flatMap((pi, i) => (only && !only.has(`h${i}`) ? [] : Array.from({ length: n }, () => ({ task: `h${i}`, success: rand() < q(pi, i) }))));
    const held = new Set(p.map((_, i) => `h${i}`));
    const before = draw(3, beforeQ);
    const afterItems = draw(3, after);
    const first = verifyVerdict({ before, after: afterItems, heldOut: held, targeted: [], toolTasks: k });
    const again = recheckTasks(first);
    if (!again.length) return { first, final: first, rechecked: [] as string[] };
    const only = new Set(again);
    const final = verifyVerdict({ before: [...before, ...draw(RECHECK_ATTEMPTS, beforeQ, only)], after: [...afterItems, ...draw(RECHECK_ATTEMPTS, after, only)], heldOut: held, targeted: [], toolTasks: k, rechecked: again });
    return { first, final, rechecked: again };
  }

  it('no real change: at most 5 of 100 simulations come out Proven, and at most 5 Made it worse (with the re-run)', () => {
    const count = (vs: VerdictDetail[], v: string) => vs.filter((x) => x.verdict === v).length;
    const runs = Array.from({ length: 100 }, (_, sim) => simulate(sim));
    const first = runs.map((r) => r.first);
    const final = runs.map((r) => r.final);
    // without the re-run (the rule alone), flaky tasks made 12 of 100 "worse"
    expect({ proven: count(first, 'proven'), worse: count(first, 'worse') }).toEqual({ proven: 2, worse: 12 });
    // the observed counts with the re-run (recorded in the PR)
    expect(count(final, 'proven')).toBeLessThanOrEqual(5);
    expect(count(final, 'worse')).toBeLessThanOrEqual(5);
    expect({ proven: count(final, 'proven'), worse: count(final, 'worse'), rechecked: runs.filter((r) => r.rechecked.length).length }).toEqual({ proven: 2, worse: 1, rechecked: 11 });
  });

  it('a task that truly broke (passes always before, fails always after) is still caught after the re-run', () => {
    for (let sim = 0; sim < 100; sim++) {
      // one task that always passed now always fails; everything else is unchanged
      const r = simulate(sim, (p, i) => (i === 0 ? 0 : p), (p, i) => (i === 0 ? 1 : p));
      const h0 = r.final.flipped.find((f) => f.task === 'h0');
      expect(r.first.flipped.find((f) => f.task === 'h0')?.broke).toBe(true);
      expect(r.rechecked).toContain('h0');
      expect(h0).toMatchObject({ broke: true, change: 'worse' });
      expect(r.final.verdict).toBe('worse');
      expect(r.final.recheck!.tasks.find((x) => x.task === 'h0')).toEqual({ task: 'h0', before: { passed: 7, attempts: 7 }, after: { passed: 0, attempts: 7 }, broke: true });
    }
  });

  it('a flaky task that failed every attempt after is cleared by the re-run, and the detail records it', () => {
    const held = new Set(['a', 'b', 'c', 'd', 'e', 'f']);
    const steady = { b: [3, 3], c: [3, 3], d: [0, 3], e: [2, 3], f: [1, 3] } as Record<string, [number, number]>;
    const before = side({ a: [3, 3], ...steady });
    const after = side({ a: [0, 3], ...steady });
    const first = verifyVerdict({ before, after, heldOut: held, targeted: [], toolTasks: 6 });
    expect(first.verdict).toBe('worse');
    expect(recheckTasks(first)).toEqual(['a']);
    // the re-run: 3 of 4 pass before, 2 of 4 after
    const final = verifyVerdict({ before: [...before, ...items('a', 3, 4)], after: [...after, ...items('a', 2, 4)], heldOut: held, targeted: [], toolTasks: 6, rechecked: ['a'] });
    expect(final.verdict).toBe('unclear');
    expect(final.flipped.find((f) => f.task === 'a')).toMatchObject({ broke: false, change: 'worse' });
    expect(final.recheck).toEqual({ attempts: RECHECK_ATTEMPTS, runs: [], tasks: [{ task: 'a', before: { passed: 6, attempts: 7 }, after: { passed: 2, attempts: 7 }, broke: false }] });
    // a task already run again is not run again; stress units name their task
    expect(recheckTasks(first, ['a'])).toEqual([]);
    expect(recheckTasks({ flipped: [{ task: 'x@silent_cap', before: 1, after: 0, change: 'worse', broke: true }] }, [], (u) => u.split('@')[0]!)).toEqual(['x']);
  });
});
