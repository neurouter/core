import { describe, expect, it } from 'vitest';
import { mulberry32 } from './rng.js';
import type { RateItem } from './stats.js';
import { SAME_TASKS_NOTE, toolTasksNote, verifyVerdict } from './verdict.js';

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
   * Done-when: in 100 seeded simulations of a fix that changes nothing, "Proven" appears at most 5 times. Each
   * simulation draws a held-out set like a 24-task suite's (7 tasks) up to a large suite's (20), each task with its own
   * true pass probability (many always pass or always fail, the rest are flaky), and draws the before and after
   * attempts (3 each) from the same probabilities.
   */
  it('no real change: at most 5 of 100 simulations come out Proven', () => {
    let proven = 0;
    let worse = 0;
    for (let sim = 0; sim < 100; sim++) {
      const rand = mulberry32(1000 + sim);
      const k = 7 + Math.floor(rand() * 14);
      const p = Array.from({ length: k }, () => {
        const u = rand();
        return u < 0.3 ? 1 : u < 0.45 ? 0 : 0.15 + rand() * 0.7;
      });
      const draw = () => p.flatMap((pi, i) => Array.from({ length: 3 }, () => ({ task: `h${i}`, success: rand() < pi })));
      const held = new Set(p.map((_, i) => `h${i}`));
      const v = verifyVerdict({ before: draw(), after: draw(), heldOut: held, targeted: [], toolTasks: k });
      if (v.verdict === 'proven') proven++;
      if (v.verdict === 'worse') worse++;
    }
    // the observed counts (recorded in the PR): proven stays well under the bar
    expect(proven).toBeLessThanOrEqual(5);
    expect({ proven, worse }).toEqual({ proven: 2, worse: 12 });
  });
});
