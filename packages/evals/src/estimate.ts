/**
 * Cost estimate before a run (evals spec C4): attempts (tasks × models × modes × repeats), claim calls (C1), and
 * tokens. Per-attempt figures are means over this suite's last completed runs (`ESTIMATE_HISTORY_RUNS`); a model those
 * runs did not use, or a suite without runs, falls back to the defaults below. It is an estimate: the run page shows it
 * against the actual tokens.
 */
import { providerForModel } from '@neurouter/shared';
import type { EvalMode } from './types.js';

/**
 * Rough per-attempt defaults when the suite has no completed run to learn from: agent tokens (for a model of no
 * family below), one judge pass, one claim call. Measured on real runs: judge ≈2.5k and a claim call ≈450 per attempt.
 */
export const DEFAULT_ATTEMPT_TOKENS = { agent: 15_000, judge: 2_500, claim: 450 } as const;

/**
 * Agent tokens per attempt by model family, when the suite has no history for the model: OpenAI models used ≈9k per
 * attempt on real runs, Gemini ≈24k (mostly uncached input); any other model gets `DEFAULT_ATTEMPT_TOKENS.agent`.
 */
export const DEFAULT_AGENT_TOKENS_BY_FAMILY = { openai: 9_000, gemini: 24_000 } as const;

/** The default agent tokens per attempt for a model (by its family, see `DEFAULT_AGENT_TOKENS_BY_FAMILY`). */
export function defaultAgentTokens(model: string): number {
  const p = providerForModel(model);
  return p === 'openai' || p === 'gemini' ? DEFAULT_AGENT_TOKENS_BY_FAMILY[p] : DEFAULT_ATTEMPT_TOKENS.agent;
}
/** Completed runs of the suite the estimate averages over. */
export const ESTIMATE_HISTORY_RUNS = 3;

/** What the suite's last completed runs spent per attempt (null: not known from them). */
export interface EstimateHistory {
  /** Mean agent tokens per attempt (uncached input + cached input + output), by model. */
  agentByModel: Record<string, number>;
  judgePerAttempt: number | null;
  claimPerAttempt: number | null;
  runs: number;
}

export interface RunEstimate {
  attempts: number;
  tasks: number;
  models: string[];
  modes: EvalMode[];
  repeats: number;
  /** One per attempt when claims are labelled (stress-test attempts always label theirs). */
  claimCalls: number;
  /** Stress-test attempts among `attempts` (evals spec C6): applicable (task, fault) pairs × models × modes × repeats. */
  stressAttempts?: number;
  perModel: Array<{ model: string; attempts: number; tokensPerAttempt: number; source: 'history' | 'default' }>;
  tokens: { agent: number; judge: number; claim: number; total: number };
  /** Completed runs the figures come from (0: defaults only). */
  basisRuns: number;
}

export const NO_HISTORY: EstimateHistory = { agentByModel: {}, judgePerAttempt: null, claimPerAttempt: null, runs: 0 };

export function estimateRun(o: { tasks: number; models: string[]; modes: EvalMode[]; repeats: number; claims: boolean; history?: EstimateHistory; stressPairs?: number }): RunEstimate {
  const h = o.history ?? NO_HISTORY;
  const stressPairs = o.stressPairs ?? 0;
  const perCombo = (o.tasks + stressPairs) * o.modes.length * o.repeats;
  const attempts = perCombo * o.models.length;
  const stressAttempts = stressPairs * o.modes.length * o.repeats * o.models.length;
  const perModel = o.models.map((model) => {
    const known = h.agentByModel[model];
    return known !== undefined ? { model, attempts: perCombo, tokensPerAttempt: Math.round(known), source: 'history' as const } : { model, attempts: perCombo, tokensPerAttempt: defaultAgentTokens(model), source: 'default' as const };
  });
  const claimCalls = o.claims ? attempts : stressAttempts;
  const agent = perModel.reduce((a, m) => a + m.attempts * m.tokensPerAttempt, 0);
  const judge = Math.round(attempts * (h.judgePerAttempt ?? DEFAULT_ATTEMPT_TOKENS.judge));
  const claim = Math.round(claimCalls * (h.claimPerAttempt ?? DEFAULT_ATTEMPT_TOKENS.claim));
  return { attempts, tasks: o.tasks, models: o.models, modes: o.modes, repeats: o.repeats, claimCalls, ...(o.stressPairs !== undefined ? { stressAttempts } : {}), perModel, tokens: { agent, judge, claim, total: agent + judge + claim }, basisRuns: h.runs };
}

/** "~1.2M tokens" style figure for estimates (rounded: it is an estimate). */
export function roughTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}
