import { describe, expect, it } from 'vitest';
import { DEFAULT_ATTEMPT_TOKENS, defaultAgentTokens, estimateRun, roughTokens } from './estimate.js';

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
    expect(e.tokens).toEqual({ agent: 180 * 15_000, judge: 180 * 2_500, claim: 180 * 450, total: 180 * (15_000 + 2_500 + 450) });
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

  it('defaults by model family: OpenAI 9k, Gemini 24k, any other 15k agent tokens; judge 2.5k; claim 450', () => {
    expect(DEFAULT_ATTEMPT_TOKENS).toEqual({ agent: 15_000, judge: 2_500, claim: 450 });
    expect(defaultAgentTokens('gpt-6-luna')).toBe(9_000);
    expect(defaultAgentTokens('openai:my-finetune')).toBe(9_000);
    expect(defaultAgentTokens('gemini-3.5-flash-lite')).toBe(24_000);
    expect(defaultAgentTokens('claude-sonnet-5')).toBe(15_000);
    expect(defaultAgentTokens('llama-local')).toBe(15_000);
    const e = estimateRun({ tasks: 6, models: ['gpt-6-luna', 'gemini-3.5-flash-lite', 'claude-sonnet-5'], modes: ['tool'], repeats: 2, claims: true });
    expect(e.perModel.map((m) => [m.model, m.tokensPerAttempt, m.source])).toEqual([
      ['gpt-6-luna', 9_000, 'default'],
      ['gemini-3.5-flash-lite', 24_000, 'default'],
      ['claude-sonnet-5', 15_000, 'default'],
    ]);
    expect(e.tokens).toEqual({ agent: 12 * (9_000 + 24_000 + 15_000), judge: 36 * 2_500, claim: 36 * 450, total: 12 * 48_000 + 36 * 2_950 });
    // history for a model still wins over its family default
    const h = estimateRun({ tasks: 1, models: ['gemini-3.5-flash-lite'], modes: ['tool'], repeats: 1, claims: false, history: { agentByModel: { 'gemini-3.5-flash-lite': 20_000 }, judgePerAttempt: null, claimPerAttempt: null, runs: 1 } });
    expect(h.perModel[0]).toMatchObject({ tokensPerAttempt: 20_000, source: 'history' });
  });

  it('rough token figures', () => {
    expect(roughTokens(950)).toBe('950');
    expect(roughTokens(12_400)).toBe('12k');
    expect(roughTokens(3_090_000)).toBe('3.1M');
  });
});
