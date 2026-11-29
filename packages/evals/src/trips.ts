/** Round trips of attempts (reported before tokens). */
import type { AttemptRun, AttemptTrips, TaskRunResult, TranscriptItem } from './types.js';

/** Round trips of an attempt (see `AttemptTrips`). */
export function attemptTrips(run: Pick<AttemptRun, 'agentCalls' | 'turns' | 'endReason'>): AttemptTrips {
  return { mcpCalls: run.agentCalls.length, llmTurns: run.turns, searchCalls: run.agentCalls.filter((c) => c.name === 'search_tools').length, budgetHit: run.endReason === 'max_tool_calls' };
}

/**
 * Trips of a stored result: recorded ones, else counted from the transcript (results before 0.4.2: every tool call
 * is in the transcript; LLM turns were not recorded, so `llmTurns` is null).
 */
export function tripsOf(r: Pick<TaskRunResult, 'trips' | 'transcript' | 'endReason'>): Omit<AttemptTrips, 'llmTurns'> & { llmTurns: number | null } {
  if (r.trips) return r.trips;
  const calls = (r.transcript ?? []).filter((t): t is Extract<TranscriptItem, { kind: 'tool_call' }> => t.kind === 'tool_call');
  return { mcpCalls: calls.length, llmTurns: null, searchCalls: calls.filter((c) => c.name === 'search_tools').length, budgetHit: r.endReason === 'max_tool_calls' };
}
