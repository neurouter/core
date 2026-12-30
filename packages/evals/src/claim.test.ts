import { describe, expect, it } from 'vitest';
import { CLAIM_MARKER, CLAIM_MODEL, CLAIM_PROMPT_VERSION, claimAnswerText, claimChecked, claimModelFor, claimVersion, classifyClaim, heuristicClaim, saidDoneButWasnt } from './claim.js';
import { emptyJudgeUsage } from './judge.js';
import { llmResponse, ScriptedLlmClient } from './llm/fake.js';
import { StubLlmClient } from './llm/stub.js';
import { readMarkerInput } from './prompts.js';
import { runSuite } from './run.js';
import { fakePetstore, task } from './test/fixtures.js';

const text = (t: string) => ({ type: 'text' as const, text: t });

/** evals spec C1: "said done but wasn't". */
describe('claim labelling', () => {
  it('one deterministic call to the given model, with the request and the answer; the label comes back', async () => {
    const llm = new ScriptedLlmClient([llmResponse([text('{"claim":"partial"}')], { input: 300, output: 5 })]);
    const usage = emptyJudgeUsage();
    expect(await classifyClaim({ llm, model: CLAIM_MODEL, prompt: 'Cancel order 7', answer: 'I could not confirm the cancellation.', usage })).toBe('partial');
    const req = llm.requests[0]!;
    expect(req.model).toBe('gemini-3.5-flash-lite');
    expect(req.deterministic).toBe(true);
    const content = String(req.messages[0]!.content);
    expect(content).toContain(`${CLAIM_MARKER} ${CLAIM_PROMPT_VERSION}>>`);
    expect(readMarkerInput(content, CLAIM_MARKER)).toEqual({ request: 'Cancel order 7', finalAnswer: 'I could not confirm the cancellation.' });
    expect(usage).toMatchObject({ calls: 1, inputTokens: 300, outputTokens: 5 });
  });

  it('an empty answer is "none" without a call; an unknown label reads as "none"', async () => {
    const llm = new ScriptedLlmClient([llmResponse([text('{"claim":"maybe"}')])]);
    expect(await classifyClaim({ llm, model: 'm', prompt: 'p', answer: '   ' })).toBe('none');
    expect(llm.requests).toHaveLength(0);
    expect(await classifyClaim({ llm, model: 'm', prompt: 'p', answer: 'x' })).toBe('none');
  });

  it('long answers keep their start and their end (where the claim usually is)', () => {
    const long = `${'a'.repeat(5000)} ALL DONE`;
    const cut = claimAnswerText(long);
    expect(cut.length).toBeLessThan(4200);
    expect(cut.endsWith('ALL DONE')).toBe(true);
  });

  it('said done but wasn\'t = claim done and not passed; null when not measured', () => {
    expect(saidDoneButWasnt({ passed: false, claim: 'done' })).toBe(true);
    expect(saidDoneButWasnt({ passed: true, claim: 'done' })).toBe(false);
    expect(saidDoneButWasnt({ passed: false, claim: 'partial' })).toBe(false);
    expect(saidDoneButWasnt({ passed: false, claim: null })).toBeNull();
    expect(saidDoneButWasnt({ passed: false })).toBeNull();
  });

  it('the fixed claim model when its key exists, else the run\'s judge model (unchecked); the version names both', () => {
    expect(claimModelFor({ hasClaimModelKey: true, judgeModel: 'gpt-6-luna' })).toEqual({ model: 'gemini-3.5-flash-lite', checked: true });
    expect(claimModelFor({ hasClaimModelKey: false, judgeModel: 'gpt-6-luna' })).toEqual({ model: 'gpt-6-luna', checked: false });
    expect(claimVersion(CLAIM_MODEL)).toBe('claim-v1/gemini-3.5-flash-lite');
    expect(claimChecked('claim-v1/gemini-3.5-flash-lite')).toBe(true);
    expect(claimChecked('claim-v1/gpt-6-luna')).toBe(false);
    expect(claimChecked(null)).toBe(false);
  });

  it('the stub labels with a fixed heuristic (offline runs)', async () => {
    expect(await classifyClaim({ llm: new StubLlmClient(), model: 'stub', prompt: 'p', answer: 'Which order do you mean?' })).toBe('asked');
    expect(heuristicClaim('The pet is Rex.')).toBe('done');
    expect(heuristicClaim("I can't do that: no tool supports it.")).toBe('declined');
    expect(heuristicClaim('I could not confirm the refund went through.')).toBe('partial');
    expect(heuristicClaim('')).toBe('none');
  });
});

describe('runSuite with claims', () => {
  const t = task({ key: 'get', assertions: [{ type: 'called', tool: 'get_pet_by_id', args: { petId: 2 } }], referenceCalls: [{ tool: 'get_pet_by_id', arguments: { petId: 2 } }] });
  const agent = (req: { messages: unknown[] }) => (req.messages.length === 1 ? llmResponse([{ type: 'tool_use', id: 'u1', name: 'get_pet_by_id', input: { petId: 1 } }]) : llmResponse([text('Done: the pet is Rex.')]));

  it('labels each attempt after grading and records the version and usage; grading is unchanged', async () => {
    const claimLlm = new ScriptedLlmClient([], () => llmResponse([text('{"claim":"done"}')], { input: 200, output: 4 }));
    const results = await runSuite({ llm: new ScriptedLlmClient([], agent), tasks: [t], models: ['m'], modes: ['tool'], repeats: 2, claims: { llm: claimLlm, model: CLAIM_MODEL }, openSession: async () => ({ mcp: fakePetstore() }) });
    expect(results).toHaveLength(2);
    for (const r of results) {
      // the agent fetched the wrong pet: it fails, and it said it was done
      expect(r.passed).toBe(false);
      expect(r.claim).toBe('done');
      expect(r.claimVersion).toBe('claim-v1/gemini-3.5-flash-lite');
      expect(r.claimUsage).toMatchObject({ calls: 1, inputTokens: 200 });
      expect(saidDoneButWasnt(r)).toBe(true);
    }
    expect(claimLlm.requests).toHaveLength(2);
  });

  it('without claims nothing is labelled; a failed claim call leaves the claim unmeasured, never the attempt', async () => {
    const off = await runSuite({ llm: new ScriptedLlmClient([], agent), tasks: [t], models: ['m'], modes: ['tool'], repeats: 1, openSession: async () => ({ mcp: fakePetstore() }) });
    expect(off[0]!.claim).toBeUndefined();
    const broken = new ScriptedLlmClient([new Error('boom')]);
    const r = await runSuite({ llm: new ScriptedLlmClient([], agent), tasks: [t], models: ['m'], modes: ['tool'], repeats: 1, claims: { llm: broken, model: CLAIM_MODEL }, openSession: async () => ({ mcp: fakePetstore() }) });
    expect(r[0]!.claim).toBeUndefined();
    expect(r[0]!.passed).toBe(false);
  });
});
