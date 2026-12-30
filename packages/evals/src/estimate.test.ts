import { describe, expect, it } from 'vitest';
import { DEFAULT_ATTEMPT_TOKENS, estimateRun, roughTokens } from './estimate.js';

/** evals spec C4: the estimate before a run. */
describe('estimateRun', () => {
  it('attempts = tasks × models × modes × repeats, plus one claim call each; defaults without history', () => {
    const e = estimateRun({ tasks: 15, models: ['a', 'b'], modes: ['tool', 'code'], repeats: 3, claims: true });
    expect(e.attempts).toBe(180);
    expect(e.claimCalls).toBe(180);
    expect(e.perModel).toEqual([
      { model: 'a', attempts: 90, tokensPerAttempt: DEFAULT_ATTEMPT_TOKENS.agent, source: 'default' },
      { model: 'b', attempts: 90, tokensPerAttempt: DEFAULT_ATTEMPT_TOKENS.agent, source: 'default' },
    ]);
    expect(e.tokens).toEqual({ agent: 180 * 15_000, judge: 180 * 1_500, claim: 180 * 700, total: 180 * (15_000 + 1_500 + 700) });
    expect(e.basisRuns).toBe(0);
  });

  it('uses the suite\'s past runs per model, and defaults for a model they did not run', () => {
    const e = estimateRun({ tasks: 10, models: ['a', 'new'], modes: ['tool'], repeats: 2, claims: false, history: { agentByModel: { a: 8_000.4 }, judgePerAttempt: 900, claimPerAttempt: 500, runs: 3 } });
    expect(e.perModel).toEqual([
      { model: 'a', attempts: 20, tokensPerAttempt: 8_000, source: 'history' },
      { model: 'new', attempts: 20, tokensPerAttempt: 15_000, source: 'default' },
    ]);
    expect(e.claimCalls).toBe(0);
    expect(e.tokens).toEqual({ agent: 20 * 8_000 + 20 * 15_000, judge: 40 * 900, claim: 0, total: 460_000 + 36_000 });
    expect(e.basisRuns).toBe(3);
  });

  it('rough token figures', () => {
    expect(roughTokens(950)).toBe('950');
    expect(roughTokens(12_400)).toBe('12k');
    expect(roughTokens(3_090_000)).toBe('3.1M');
  });
});
