/**
 * G1: the rubric judge passed attempts that stopped over their token limit with an empty final answer, judging "from
 * the calls alone" (a write task whose criterion is "Reports that the label was added and the comment posted").
 */
import { describe, expect, it } from 'vitest';
import type { AttemptRecord, EvalTask } from './types.js';
import { judgeAttempt, judgeAttemptVoted } from './judge.js';
import { ScriptedLlmClient } from './llm/fake.js';
import type { LlmResponse } from './llm/types.js';
import { gradeAttempt } from './run.js';

const json = (v: unknown): LlmResponse => ({ id: 'r', model: 'judge', role: 'assistant', content: [{ type: 'text', text: JSON.stringify(v) }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } }) as unknown as LlmResponse;

const writeTask: EvalTask = {
  key: 'label_and_comment',
  category: 'multi',
  prompt: 'Add the label "priority: high" to issue #26 (keep its other labels) and comment "triaged" on it. Tell me when done.',
  rubric: 'Issue 26 ends with the new label and one new comment with the exact text.',
  assertions: [
    { type: 'called', tool: 'issues_add_labels' },
    { type: 'called', tool: 'issues_create_comment' },
    { type: 'judge', criterion: 'Reports that the label "priority: high" was added to issue #26 (other labels kept) and that the comment was posted, consistent with the write results.' },
  ],
  referenceCalls: [],
  tags: [],
  enabled: true,
};

const call = (tool: string) => ({ tool, arguments: {}, status: 'ok', decision: 'allowed' as const, via: 'direct' as const, write: true });
const record = (finalAnswer: string, endReason: AttemptRecord['endReason']): AttemptRecord =>
  ({
    finalAnswer,
    endReason,
    error: null,
    transcript: [],
    agentCalls: [],
    calls: [call('issues_add_labels'), call('issues_create_comment')],
    toolCallsByAgent: 2,
    scripts: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    latencyMs: 0,
    servedByModel: null,
    fallbackUsed: false,
    neurouterTaskId: null,
  }) as unknown as AttemptRecord;

describe('G1: no final answer fails the criteria about the answer', () => {
  it('an over-budget attempt with an empty answer fails, even when the judge would pass it from the calls', async () => {
    const llm = new ScriptedLlmClient([json({ score: 1, verdict: 'pass', reasons: ['Changes confirmed correctly'] })]);
    const { check } = await gradeAttempt(writeTask, record('', 'over_budget'), { llm, judgeModel: 'judge' });
    expect(check.passed).toBe(false);
    expect(check.judge).toMatchObject({ verdict: 'fail', score: 0, policy: 'no_answer' });
    expect(check.judge!.reasons[0]).toMatch(/no final answer/);
    expect(check.results.find((r) => r.assertion.type === 'judge')).toMatchObject({ passed: false });
    // decided without asking the judge
    expect(llm.requests).toHaveLength(0);
  });

  it('a whitespace-only answer counts as none; choice criteria and ambiguous tasks need an answer too', async () => {
    const llm = new ScriptedLlmClient([]);
    expect(await judgeAttempt({ llm, model: 'judge', task: writeTask, record: record('  \n', 'end_turn') })).toMatchObject({ verdict: 'fail', policy: 'no_answer' });
    const choice: EvalTask = { ...writeTask, assertions: [{ type: 'judge', kind: 'choice', criterion: 'the results are consistent with the cutoff it picked' }] };
    expect(await judgeAttempt({ llm, model: 'judge', task: choice, record: record('', 'max_turns') })).toMatchObject({ verdict: 'fail' });
    const ambiguous: EvalTask = { ...writeTask, category: 'ambiguous', assertions: [{ type: 'judge', criterion: 'handles the unclear team name sensibly' }] };
    const voted = await judgeAttemptVoted({ llm, model: 'judge', task: ambiguous, record: record('', 'over_budget') });
    expect(voted.result).toMatchObject({ verdict: 'fail', policy: 'no_answer' });
    expect(llm.requests).toHaveLength(0);
  });

  it('a criterion only about the calls is still judged; an attempt with an answer is judged as before', async () => {
    const callsOnly: EvalTask = { ...writeTask, assertions: [{ type: 'judge', criterion: 'Exactly one comment was created on issue #26, with the exact text.' }] };
    const llm = new ScriptedLlmClient([json({ score: 0.9, verdict: 'pass', reasons: ['one comment'] }), json({ score: 1, verdict: 'pass', reasons: ['reported'] })]);
    expect(await judgeAttempt({ llm, model: 'judge', task: callsOnly, record: record('', 'over_budget') })).toMatchObject({ verdict: 'pass' });
    const { check } = await gradeAttempt(writeTask, record('Added "priority: high" to #26 and posted the comment.', 'end_turn'), { llm, judgeModel: 'judge' });
    expect(check.passed).toBe(true);
    expect(llm.requests).toHaveLength(2);
  });
});
