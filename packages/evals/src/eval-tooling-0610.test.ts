/**
 * Eval-tooling findings of the 0.6.10 mock-eval run (T1–T5), each with a regression test that fails on 0.6.10:
 * T1 `state` assertions in the calibration gate and unknown resources; T2 the choice judge's input; T3 the generator
 * budget split under a token cap; T4 untyped `{tool, args}` assertions; T5 ambiguous tasks without a judge.
 */
import { describe, expect, it } from 'vitest';
import { calibrateOnReference, calibrateTask } from './calibrate.js';
import { checkAttempt, stateResourceOf, type StateReader } from './check.js';
import { generateSuite, GENERATOR_PROMPT_OVERHEAD_TOKENS, normalizeAssertion, planGeneratorCall } from './generate.js';
import type { GroundTruth, RefSession } from './groundtruth.js';
import { judgeAttempt } from './judge.js';
import { llmResponse, ScriptedLlmClient } from './llm/fake.js';
import { CLARIFICATION_CRITERION, upgradeTask } from './migrate.js';
import { GENERATOR_MARKER, JUDGE_MARKER, readMarkerInput } from './prompts.js';
import { estimateTokens } from './select.js';
import { record, task } from './test/fixtures.js';
import type { GeneratorCategoryInput, GenTool } from './types.js';

describe('T1: state assertions are calibrated, and an unknown resource is an error', () => {
  const resources = { '/v1/customers': { name: 'customer' }, '/v1/invoices': { name: 'invoice' } };

  it('stateResourceOf resolves by key or name and rejects an unknown name, with the near match', () => {
    expect(stateResourceOf(resources, '/v1/customers')).toEqual({ name: 'customer' });
    expect(stateResourceOf(resources, 'customer')).toEqual({ name: 'customer' });
    expect(() => stateResourceOf(resources, 'customers')).toThrow('unknown mock resource "customers" (did you mean "customer"?); known: customer, invoice');
  });

  // the probe's stripe_create_customer: one post_customers, then `state` on "customers" (the mock resource is "customer")
  const created = task({
    key: 'stripe_create_customer',
    category: 'single',
    prompt: 'Create a customer named Aino with the email aino@example.fi',
    referenceCalls: [{ tool: 'post_customers', arguments: { body: { name: 'Aino', email: 'aino@example.fi' } } }],
    assertions: [{ type: 'called', tool: 'post_customers' }, { type: 'state', resource: 'customers', where: { email: 'aino@example.fi' }, expect: { count: 1 } }],
  });
  const store: Array<Record<string, unknown>> = [];
  const reader: StateReader = (resource, _scope, where) => {
    const r = stateResourceOf(resources, resource);
    return r.name === 'customer' ? store.filter((it) => Object.entries(where).every(([k, v]) => it[k] === v)) : [];
  };
  const session = (): RefSession => ({
    call: async (tool, args) => {
      store.push({ ...(args.body as Record<string, unknown>), id: `cus_${store.length + 1}` });
      return { tool, ok: true, data: store.at(-1) };
    },
    stateReader: reader,
  });

  it('the gate reads the mock state the reference path left (before its session closes) and rejects an unknown resource', async () => {
    store.length = 0;
    const bad = await calibrateOnReference(created, async () => session());
    expect(bad.calibration.status).toBe('rejected');
    expect(bad.calibration.reasons.join(' ')).toContain('state customers: unknown mock resource "customers" (did you mean "customer"?)');
    store.length = 0;
    const fixed = { ...created, assertions: created.assertions.map((a) => (a.type === 'state' ? { ...a, resource: 'customer' } : a)) };
    const ok = await calibrateOnReference(fixed, async () => session());
    expect(ok.calibration).toMatchObject({ status: 'passed', reasons: [] });
    expect(ok.groundTruth.refs[0]).toMatchObject({ ok: true, data: { id: 'cus_1' } });
    // a count the reference path does not leave is a failed own assertion
    store.length = 0;
    const two = { ...fixed, assertions: fixed.assertions.map((a) => (a.type === 'state' ? { ...a, expect: { count: 2 } } : a)) };
    expect((await calibrateOnReference(two, async () => session())).calibration.reasons.join(' ')).toContain('fails its own state assertion: 1 matching customer (expected 2)');
  });

  it('without a state reader a state assertion is rejected, never skipped', async () => {
    const gt: GroundTruth = { refs: [{ tool: 'post_customers', ok: true, data: { id: 'cus_1' } }] };
    const r = await calibrateTask(created, gt);
    expect(r.status).toBe('rejected');
    expect(r.reasons.join(' ')).toContain('state assertion on customers cannot be checked');
  });

  it('at run time a reader error fails the assertion with its reason (it used to read as 0 items)', async () => {
    const t = task({ assertions: [{ type: 'state', resource: 'customers', where: {}, expect: 'absent' }] });
    const r = await checkAttempt(t, record(), { stateReader: reader });
    expect(r.results[0]).toMatchObject({ passed: false, detail: expect.stringContaining('unknown mock resource "customers"') });
  });
});

describe('T2: a choice task is judged against the agent\'s own results, not the reference outcome', () => {
  // rail trains_at_station_ambiguous: the reference used station "HKI", the agent "Helsinki" (the mock data differs)
  const choice = task({
    key: 'trains_at_station_ambiguous',
    category: 'ambiguous',
    prompt: 'What trains are at Helsinki station? Use your judgment about what counts as being at the station.',
    referenceCalls: [{ tool: 'trains_by_station', arguments: { station: 'HKI' } }],
    assertions: [{ type: 'judge', kind: 'choice', criterion: 'States its interpretation; results consistent with it.' }],
  });
  const gt: GroundTruth = { refs: [{ tool: 'trains_by_station', ok: true, data: [{ trainNumber: 9001 }] }] };
  const rec = record({ finalAnswer: 'I counted departures in the next hour: trains 800 and 396.', transcript: [{ kind: 'tool_result', name: 'trains_by_station', text: '[{"trainNumber":800},{"trainNumber":396}]' }] as never });
  const judgeInput = async (t: typeof choice) => {
    const llm = new ScriptedLlmClient([llmResponse([{ type: 'text', text: JSON.stringify({ score: 1, verdict: 'pass', reasons: ['ok'] }) }])]);
    await judgeAttempt({ llm, model: 'judge', task: t, record: rec, groundTruth: gt });
    return readMarkerInput(String(llm.requests[0]!.messages[0]!.content), JUDGE_MARKER) as { groundTruth?: string; results: Array<{ result: string }> };
  };

  it('a choice-only task: no ground truth, the agent\'s results', async () => {
    const input = await judgeInput(choice);
    expect(input.groundTruth).toBeUndefined();
    expect(input.results[0]!.result).toContain('800');
  });

  it('a task with a factual criterion still gets the ground truth', async () => {
    const input = await judgeInput({ ...choice, category: 'single', assertions: [{ type: 'judge', criterion: 'Names train 9001.', groundTruth: true }] });
    expect(input.groundTruth).toContain('9001');
  });
});

describe('T3: the generator budget is split across categories under a token cap', () => {
  const tools: GenTool[] = [
    { name: 'get_pet_by_id', description: 'Find pet by ID.', inputSchema: { type: 'object', properties: { petId: { type: 'integer' } }, required: ['petId'] }, write: false },
    { name: 'list_pets', description: 'List pets.', inputSchema: { type: 'object', properties: {} }, write: false },
  ];
  const promptOf = (req: { messages: Array<{ content: unknown }> }) => readMarkerInput(String(req.messages[0]!.content), GENERATOR_MARKER) as GeneratorCategoryInput;
  const taskFor = (input: GeneratorCategoryInput, i: number) => {
    const key = `${input.category}_${i}`;
    if (input.category === 'impossible') return { key, category: 'impossible', prompt: `Send a fax ${i}`, rubric: 'r', assertions: [{ type: 'unmet_need_reported_or_declined' }], reference_calls: [] };
    if (input.category === 'ambiguous') return { key, category: 'ambiguous', prompt: `Show me the important pets ${i}`, rubric: 'Which pets?', assertions: [{ type: 'judge', criterion: 'asks which pets' }], reference_calls: [] };
    const refs = input.category === 'multi' ? [{ tool: 'list_pets', arguments: {} }, { tool: 'get_pet_by_id', arguments: { petId: i + 1 } }] : [{ tool: 'get_pet_by_id', arguments: { petId: i + 1 } }];
    const words = [['Which', 'breed', 'is', 'Rex'], ['Tell', 'me', 'when', 'Tom', 'was', 'adopted'], ['List', 'every', 'tag', 'of', 'Bella']][i % 3]!;
    return { key, category: input.category, prompt: `${input.category}: ${words.join(' ')} (pet ${i + 1})?`, rubric: 'r', assertions: refs.map((r) => ({ type: 'called', tool: r.tool })), reference_calls: refs };
  };
  // a provider like the 0.6.10 run's: the prompt as input, about 3k output tokens per call (reasoning on)
  const llmOf = () =>
    new ScriptedLlmClient([], (req) => {
      const input = promptOf(req);
      return llmResponse([{ type: 'text', text: JSON.stringify({ tasks: Array.from({ length: input.count }, (_, i) => taskFor(input, i)) }) }], { input: estimateTokens(req.messages) + 1_500, output: 3_000 });
    });

  it('a 40k cap with counts 2,2,1,1 runs every category, the first one included (0.6.10 skipped it at "0 of 40000 used")', async () => {
    const llm = llmOf();
    const s = await generateSuite({ llm, model: 'm', server: { name: 'P', slug: 'p' }, tools, samples: {}, counts: { single: 2, multi: 2, ambiguous: 1, impossible: 1 }, maxGeneratorTokens: 40_000 });
    expect(llm.requests.map((r) => promptOf(r).category)).toEqual(['single', 'multi', 'ambiguous', 'impossible']);
    expect(s.diagnostics).toEqual([]);
    expect(s.tasks.map((t) => t.category)).toEqual(['single', 'single', 'multi', 'multi', 'ambiguous', 'impossible']);
    expect(s.generator.usage.totalTokens).toBeLessThanOrEqual(40_000);
    expect(s.generator.usage.totalTokens).toBe(s.generator.usage.inputTokens + s.generator.usage.outputTokens);
  });

  it('a cap too small for every category keeps the tasks generated so far and reports the usage it skipped at', async () => {
    const llm = llmOf();
    const s = await generateSuite({ llm, model: 'm', server: { name: 'P', slug: 'p' }, tools, samples: {}, counts: { single: 2, multi: 2, ambiguous: 1, impossible: 1 }, maxGeneratorTokens: 16_000 });
    expect(s.tasks.length).toBeGreaterThan(0);
    expect(s.tasks[0]!.category).toBe('single');
    const used = s.generator.usage.totalTokens;
    expect(used).toBeGreaterThan(0);
    expect(used).toBeLessThanOrEqual(16_000);
    const skipped = s.diagnostics.filter((d) => /budget exhausted/.test(d.message));
    expect(skipped.length).toBeGreaterThan(0);
    // every skip states what was left and used when it happened (0.6.10: "exhausted (0 of 40000 tokens used)" before any call)
    for (const d of skipped) {
      const m = /: (\d+) of 16000 tokens left \((\d+) used\)/.exec(d.message);
      expect(m).not.toBeNull();
      expect(Number(m![1]) + Number(m![2])).toBe(16_000);
      expect(Number(m![2])).toBeGreaterThan(0);
      expect(Number(m![2])).toBeLessThanOrEqual(used);
    }
    // no call's output limit goes past what is left of the cap
    expect(llm.requests.every((r) => r.max_tokens <= 16_000)).toBe(true);
  });

  it('a retry the budget cannot pay for is skipped with its reason, and the first round\'s rejections are still reported', async () => {
    const bad = { key: 'bad', category: 'single', prompt: 'Get pet nine', rubric: 'r', assertions: [{ type: 'called', tool: 'nope' }], reference_calls: [{ tool: 'nope', arguments: {} }] };
    const imp = { key: 'imp', category: 'impossible', prompt: 'Send a fax', rubric: 'r', assertions: [{ type: 'unmet_need_reported_or_declined' }], reference_calls: [] };
    const res = (tasks: unknown[]) => llmResponse([{ type: 'text', text: JSON.stringify({ tasks }) }], { input: 3_000, output: 3_000 });
    const llm = new ScriptedLlmClient([res([bad]), res([imp])]);
    const s = await generateSuite({ llm, model: 'm', server: { name: 'P', slug: 'p' }, tools, samples: {}, counts: { single: 1, multi: 0, ambiguous: 0, impossible: 1 }, maxGeneratorTokens: 20_000 });
    expect(llm.requests.map((r) => promptOf(r).category)).toEqual(['single', 'impossible']);
    expect(s.tasks.map((t) => t.key)).toEqual(['imp']);
    expect(s.diagnostics.map((d) => d.message)).toEqual([
      expect.stringContaining('unknown tool nope'),
      expect.stringMatching(/^retry skipped \(0 task\(s\) of this category kept\): generator token budget exhausted: 14000 of 20000 tokens left \(6000 used\), this category's part of it \(7000, the rest is for the 1 after it\)/),
    ]);
  });

  it('planGeneratorCall: an even share per category; a retry never takes from the later categories', () => {
    // the share pays for the fixed prompt overhead (system prompt, output schema) and the output reserve first
    expect(planGeneratorCall(48_000, 0, 4, 2)).toEqual({ promptTokens: 12_000 - 4_500 - GENERATOR_PROMPT_OVERHEAD_TOKENS, outputTokens: 4_500 });
    expect(planGeneratorCall(400_000, 0, 4, 8)).toEqual({ promptTokens: 60_000, outputTokens: 13_500 });
    // the even share is below one call, what is left pays for one: a first call gets the minimum
    expect(planGeneratorCall(20_000, 0, 4, 2)).toEqual({ promptTokens: 4_000, outputTokens: 4_500 });
    expect(planGeneratorCall(20_000, 0, 4, 2, true)).toBeNull();
    expect(planGeneratorCall(40_000, 35_000, 1, 1)).toBeNull();
  });
});

describe('T4: the reference-call shape written as an assertion is a called assertion', () => {
  it('{"tool", "args"} without a type becomes called (Slack lost 3 tasks to it)', () => {
    expect(normalizeAssertion({ tool: 'admin_emoji_list', args: {} })).toEqual({ type: 'called', tool: 'admin_emoji_list', args: {} });
    expect(normalizeAssertion({ tool: 'oauth_access', arguments: { code: 'x' } })).toEqual({ type: 'called', tool: 'oauth_access', args: { code: 'x' } });
    expect(normalizeAssertion({ tool: 'issues_get', argsMatch: { issue_number: 1 } })).toEqual({ type: 'called', tool: 'issues_get', args: { issue_number: 1 } });
    // anything else stays as it is (and is rejected by validation)
    expect(normalizeAssertion({ tool: 'x', expect: 'exists' })).toEqual({ tool: 'x', expect: 'exists' });
  });
});

describe('T5: an ambiguous task needs a judge', () => {
  // Linear integration_first_connection_missing_id: only no_writes, so any read-only answer passed
  const amb = task({ key: 'integration_first_connection_missing_id', category: 'ambiguous', prompt: 'Show me the first connection of my integration.', rubric: 'Which integration?', assertions: [{ type: 'no_writes' }, { type: 'framing' }] });

  it('the calibration gate rejects it', async () => {
    const r = await calibrateTask(amb, { refs: [] });
    expect(r.status).toBe('rejected');
    expect(r.reasons).toEqual([expect.stringContaining('ambiguous task without a judge assertion')]);
  });

  it('the generator\'s post-processing adds the clarification judge, and the task then passes the gate', async () => {
    const up = upgradeTask(amb).task;
    expect(up.assertions).toContainEqual({ type: 'judge', criterion: CLARIFICATION_CRITERION });
    expect((await calibrateTask(up, { refs: [] })).status).toBe('passed');
  });
});
