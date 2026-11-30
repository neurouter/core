/**
 * Eval harness fixes: seed state reaches the reference (and the gate rejects
 * reference paths that do not pick what the prompt asks for), the announced and enforced call budget, trips reported
 * before tokens, and the run-cap race.
 */
import { describe, expect, it } from 'vitest';
import { announcedCallBudget } from './budget.js';
import { calibrateTask, containsToken, findLiteralPaths, hintMismatches, unsatisfiedFilters } from './calibrate.js';
import { validateGenerated } from './generate.js';
import type { GroundTruth, RefSession } from './groundtruth.js';
import { ScriptedLlmClient, llmResponse } from './llm/fake.js';
import { callBudgetNotice } from './prompts.js';
import { buildReport, renderMarkdown } from './report.js';
import { attemptLimits, runAttempt, runSuiteDetailed } from './run.js';
import { fakePetstore, result, task } from './test/fixtures.js';
import { tripsOf } from './trips.js';
import type { EvalTask, GenTool } from './types.js';

const use = (id: string, name: string, input: Record<string, unknown>) => ({ type: 'tool_use' as const, id, name, input });
const text = (t: string) => ({ type: 'text' as const, text: t });

/** The mock's default top-ups in data version 1: the failed list starts with a Stripe-initiated one. */
const topups = (items: Array<Record<string, unknown>>) => ({ object: 'list', has_more: false, data: items });
const defaultFailed = topups([
  { id: 'topup_16', amount: 7, status: 'failed', initiated_by: 'stripe' },
  { id: 'topup_18', amount: 42, status: 'failed', initiated_by: 'user' },
]);

/** `failed_user_initiated_topup_details` as the migrated suite has it. */
const topupTask: EvalTask = task({
  key: 'failed_user_initiated_topup_details',
  category: 'multi',
  prompt: 'Find the failed top-up that was initiated by the user, then retrieve that top-up’s full record. Summarize its ID, amount, and status.',
  referenceCalls: [
    { tool: 'get_topups', arguments: { status: 'failed' }, required: ['status'] },
    { tool: 'get_topups_topup', arguments: { topup: { $from: 'ref[0].data.data[0].id' } }, required: ['topup'] },
  ],
  assertions: [
    { type: 'called', tool: 'get_topups', args: { status: 'failed' } },
    { type: 'answer_contains', from: 'ref[1].data.id', anyOf: ['topup_1'] },
    { type: 'answer_contains', from: 'ref[1].data.amount', anyOf: ['11'] },
    { type: 'answer_contains', from: 'ref[1].data.status', anyOf: ['failed'] },
  ],
  seedState: { topups: [{ id: 'topup_1', amount: 11, status: 'failed', initiated_by: 'user' }, { id: 'topup_2', amount: 76, status: 'failed', initiated_by: 'stripe' }] },
});

describe('calibration: the reference path must pick what the prompt asks for', () => {
  it('rejects a reference path that resolves to another item than the task expects (seed state not applied)', async () => {
    const gt: GroundTruth = { refs: [{ tool: 'get_topups', ok: true, data: defaultFailed }, { tool: 'get_topups_topup', ok: true, data: { id: 'topup_16', amount: 7, status: 'failed', initiated_by: 'stripe' } }] };
    const c = await calibrateTask(topupTask, gt);
    expect(c.status).toBe('rejected');
    expect(c.reasons.join('\n')).toContain('expected value ref[1].data.id is ["topup_16"], but the task expects ["topup_1"]');
    expect(c.reasons.join('\n')).toContain('ref[1].data.amount is [7], but the task expects ["11"]');
  });

  it('passes the same task when its seed state is applied (the reference picks topup_1)', async () => {
    const seeded = topups([
      { id: 'topup_1', amount: 11, status: 'failed', initiated_by: 'user' },
      { id: 'topup_2', amount: 76, status: 'failed', initiated_by: 'stripe' },
    ]);
    const gt: GroundTruth = { refs: [{ tool: 'get_topups', ok: true, data: seeded }, { tool: 'get_topups_topup', ok: true, data: seeded.data[0] }] };
    expect(hintMismatches(topupTask, gt)).toEqual([]);
    expect(await calibrateTask({ ...topupTask, assertions: topupTask.assertions.filter((a) => a.type !== 'called') }, gt)).toMatchObject({ status: 'passed' });
  });

  it('checks picks only: not wildcards, not values no later call was made on, not positional prompts', () => {
    const gt: GroundTruth = { refs: [{ tool: 'list_refunds', ok: true, data: { data: [{ id: 'refund_18' }, { id: 'refund_9' }] } }, { tool: 'get_refund', ok: true, data: { id: 'refund_18' } }] };
    const chain = [
      { tool: 'list_refunds', arguments: {} },
      { tool: 'get_refund', arguments: { refund: { $from: 'ref[0].data.data[0].id' } } },
    ];
    const picked = (prompt: string, from: string, anyOf: string[]) => hintMismatches(task({ prompt, referenceCalls: chain, assertions: [{ type: 'answer_contains', from, anyOf }] }), gt);
    // a pick that is not what the generator meant
    expect(picked('Find the refund over 50 and show it', 'ref[1].data.id', ['refund_1'])).toHaveLength(1);
    expect(picked('Find the refund over 50 and show it', 'ref[0].data.data[0].id', ['refund_1'])).toHaveLength(1);
    // every item (list_charge_refunds), another item than the pick, or a prompt that asks by position
    expect(picked('Find the refund over 50 and show it', 'ref[0].data.data[*].id', ['refund_1'])).toEqual([]);
    expect(picked('Find the refund over 50 and show it', 'ref[0].data.data[1].id', ['refund_1'])).toEqual([]);
    expect(picked('Retrieve the first refund returned', 'ref[1].data.id', ['refund_1'])).toEqual([]);
    // no chain (a task that only lists: "give me the logins"): a stale hint does not change what is graded
    expect(hintMismatches(task({ referenceCalls: [chain[0]!], assertions: [{ type: 'answer_contains', from: 'ref[0].data.data[0].id', anyOf: ['refund_1'] }] }), gt)).toEqual([]);
  });

  it('rejects list references whose items ignore a stated filter (financial_connection_account_owners)', async () => {
    const fc = task({
      key: 'financial_connection_account_owners',
      category: 'multi',
      referenceCalls: [{ tool: 'get_financial_connections_accounts', arguments: { account_holder: { customer: '4roBs' } }, required: ['account_holder'] }],
      assertions: [{ type: 'answer_contains', from: 'ref[0].data.data[0].id', anyOf: ['account_1'] }],
    });
    const gt: GroundTruth = { refs: [{ tool: 'get_financial_connections_accounts', ok: true, data: { data: [{ id: 'account_1', account_holder: { customer: 'cus_9', type: 'customer' } }, { id: 'account_2', account_holder: { customer: '4roBs', type: 'customer' } }] } }] };
    expect(unsatisfiedFilters(fc, gt)).toEqual([expect.stringContaining('filtered by account_holder={"customer":"4roBs"}, but 1 of 2 returned items do not match it')]);
    expect((await calibrateTask(fc, gt)).status).toBe('rejected');
    // a satisfied filter, a range object against a timestamp, and incidental arguments are not reasons
    const ok: GroundTruth = { refs: [{ tool: 'get_topups', ok: true, data: defaultFailed }] };
    expect(unsatisfiedFilters(task({ referenceCalls: [{ tool: 'get_topups', arguments: { status: 'failed', created: { gte: 1 }, limit: 3 }, required: ['status', 'created'] }] }), ok)).toEqual([]);
  });

  it('binds literals to values that contain them as a token only (topup_1 is not part of topup_16)', () => {
    expect(containsToken('topup_16', 'topup_1')).toBe(false);
    expect(containsToken('username', 'user')).toBe(false);
    expect(containsToken('Hello World', 'hello')).toBe(true);
    expect(containsToken('2025-09-23T10:00:00Z', '2025-09-23')).toBe(true);
    expect(containsToken('$12.50', '12.50')).toBe(true);
    expect(findLiteralPaths({ refs: [{ tool: 'get_topups', ok: true, data: defaultFailed }] }, 'topup_1', { substring: true })).toEqual([]);
  });
});

describe('generation: the reference runs on the task’s seed state', () => {
  const genTools: GenTool[] = [
    { name: 'get_topups', description: 'List top-ups.', inputSchema: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'integer' } } }, write: false },
    { name: 'get_topups_topup', description: 'Get a top-up.', inputSchema: { type: 'object', properties: { topup: { type: 'string' } }, required: ['topup'] }, write: false },
  ];
  const generated = {
    key: 'failed_user_topup',
    category: 'multi' as const,
    prompt: 'Find the failed top-up initiated by the user and show its record.',
    rubric: 'r',
    assertions: [{ type: 'answer_contains', anyOf: ['topup_1'] }],
    reference_calls: [
      { tool: 'get_topups', arguments: { status: 'failed' }, required_args: ['status'] },
      { tool: 'get_topups_topup', arguments: { topup: 'topup_1' }, required_args: ['topup'] },
    ],
    seed_state: topupTask.seedState!,
  };

  it('opens every reference session with the seed state', async () => {
    const seeds: unknown[] = [];
    const openReference = async (seed?: Record<string, unknown> | null): Promise<RefSession> => {
      seeds.push(seed);
      return {
        call: async (tool, args) =>
          tool === 'get_topups'
            ? { tool, ok: true, data: topups([{ id: 'topup_1', amount: 11, status: 'failed', initiated_by: 'user' }]) }
            : { tool, ok: true, data: { id: String(args.topup), amount: 11, status: 'failed' } },
      };
    };
    const v = await validateGenerated(generated as never, 'multi', { tools: genTools, openReference }, new Set());
    expect(v.ok).toBe(true);
    expect(seeds.length).toBeGreaterThan(0);
    expect(seeds.every((s) => JSON.stringify(s) === JSON.stringify(topupTask.seedState))).toBe(true);
  });

  it('a seed state that cannot be applied rejects the task (no crash)', async () => {
    const openReference = async (): Promise<RefSession> => {
      throw new Error('seed_state key "payouts" names no mock collection');
    };
    const v = await validateGenerated({ ...generated, seed_state: { payouts: [] } } as never, 'multi', { tools: genTools, openReference }, new Set());
    expect(v).toEqual({ ok: false, errors: ['calibration: reference execution failed: seed_state key "payouts" names no mock collection'] });
  });
});

describe('call budget: announced and enforced', () => {
  it('derives the budget from the reference path (+2, +1 per paged call, at least 3)', () => {
    expect(announcedCallBudget({ referenceCalls: [] })).toBe(3);
    expect(announcedCallBudget({ referenceCalls: [{ tool: 'get', arguments: { id: 1 } }] })).toBe(3);
    expect(announcedCallBudget({ referenceCalls: [{ tool: 'list', arguments: { limit: 100 } }] })).toBe(4);
    expect(announcedCallBudget({ referenceCalls: [{ tool: 'list', arguments: { status: 'failed' } }, { tool: 'get', arguments: {} }] })).toBe(4);
  });

  it('an explicit suite or task maxToolCalls wins; off leaves the limits as they are', () => {
    const t = task({ referenceCalls: [{ tool: 'get', arguments: {} }, { tool: 'get', arguments: {} }] });
    expect(attemptLimits({ callBudget: 'announce' }, t).maxToolCalls).toBe(4);
    expect(attemptLimits({ callBudget: 'announce', limits: { maxToolCalls: 7 } }, t).maxToolCalls).toBe(7);
    expect(attemptLimits({ callBudget: 'announce' }, { ...t, limits: { maxToolCalls: 2 } }).maxToolCalls).toBe(2);
    expect(attemptLimits({ callBudget: 'off' }, t).maxToolCalls).toBe(60);
    expect(attemptLimits({}, t).maxToolCalls).toBe(60);
  });

  it('tells the agent the budget in the system prompt only when asked; framing calls do not count', async () => {
    const mk = () =>
      new ScriptedLlmClient([
        llmResponse([use('b', 'neurouter_begin_task', { goal: 'g' })]),
        llmResponse([use('l', 'list_pets', {}), use('g', 'get_pet_by_id', { petId: 1 })]),
        llmResponse([use('e', 'neurouter_end_task', { outcome: 'success' })]),
        llmResponse([text('Rex')]),
      ]);
    const told = mk();
    const r = await runAttempt({ llm: told, mcp: fakePetstore(), prompt: 'p', model: 'm', mode: 'tool', limits: { maxToolCalls: 2 }, announceBudget: true });
    expect(String(told.requests[0]!.system)).toContain(callBudgetNotice(2, true));
    expect(String(told.requests[0]!.system)).toContain('except neurouter_begin_task and neurouter_end_task');
    expect(r.endReason).toBe('end_turn');
    const untold = mk();
    await runAttempt({ llm: untold, mcp: fakePetstore(), prompt: 'p', model: 'm', mode: 'tool', limits: { maxToolCalls: 2 } });
    expect(String(untold.requests[0]!.system)).not.toContain('Budget:');
  });

  it('a suite run with callBudget announce enforces the budget: a third call ends the attempt (budget hit)', async () => {
    const llm = new ScriptedLlmClient([], (req) => (req.messages.length < 8 ? llmResponse([use(`c${req.messages.length}`, 'list_pets', {})]) : llmResponse([text('done')])));
    const t = task({ key: 'b', referenceCalls: [{ tool: 'list_pets', arguments: {} }], assertions: [{ type: 'answer_contains', anyOf: ['Rex'] }] });
    const out = await runSuiteDetailed({ llm, tasks: [t], models: ['m'], modes: ['tool'], repeats: 1, callBudget: 'announce', equivalenceJudge: false, openSession: async () => ({ mcp: fakePetstore() }) });
    const r = out.results[0]!;
    expect(String(llm.requests[0]!.system)).toContain('Budget: at most 3 tool calls');
    expect(r).toMatchObject({ endReason: 'max_tool_calls', announcedBudget: 3, limits: { maxToolCalls: 3 }, trips: { mcpCalls: 3, llmTurns: 4, searchCalls: 0, budgetHit: true } });
    expect(r.passed).toBe(false);
  });
});

describe('reports: trips before tokens', () => {
  const rs = [
    result({ taskKey: 'a', category: 'multi', passed: true, inputTokens: 900, outputTokens: 100, trips: { mcpCalls: 3, llmTurns: 4, searchCalls: 1, budgetHit: false }, announcedBudget: 4 }),
    result({ taskKey: 'a', category: 'multi', attempt: 2, passed: false, endReason: 'max_tool_calls', inputTokens: 1900, outputTokens: 100, trips: { mcpCalls: 5, llmTurns: 6, searchCalls: 2, budgetHit: true }, announcedBudget: 4 }),
  ];
  const score = { headline: 50, band: 'needs_work', recommendedMode: 'tool', recommendationText: 'x', confidence: 'measured', modeScores: {}, cells: [], breakdown: [] } as never;
  const rep = buildReport({ server: { slug: 's', name: 's' }, run: { id: null, models: ['m'], modes: ['tool'], repeats: 2, environment: 'mock', buildHash: null, provider: 'openai', startedAt: 'a', endedAt: 'b', callBudget: 'announced' }, score, suggestions: [], results: rs, prompts: {} });

  it('JSON: per task and per category, MCP calls, LLM turns, search_tools calls and budget hits come before tokens', () => {
    const cell = rep.tasks[0]!.cells[0]!;
    expect(cell).toMatchObject({ mcpCallsPerAttempt: 4, llmTurnsPerAttempt: 5, searchCallsPerAttempt: 1.5, budgetHits: 1, tokensPerAttempt: 1500 });
    const keys = Object.keys(cell);
    for (const k of ['mcpCallsPerAttempt', 'llmTurnsPerAttempt', 'searchCallsPerAttempt', 'budgetHits']) expect(keys.indexOf(k)).toBeLessThan(keys.indexOf('tokensPerAttempt'));
    expect(rep.tasks[0]!.announcedBudget).toBe(4);
    const cat = rep.categories[0]!;
    expect(cat).toMatchObject({ mcpCallsPerAttempt: 4, llmTurnsPerAttempt: 5, searchCallsPerAttempt: 1.5, budgetHits: 1, tokensPerAttempt: 1500 });
    expect(Object.keys(cat).indexOf('budgetHits')).toBeLessThan(Object.keys(cat).indexOf('tokensPerAttempt'));
  });

  it('Markdown: a trips-per-task table with tokens last, before the score table', () => {
    const md = renderMarkdown(rep);
    expect(md).toContain('| Task | Model | Mode | Passed | Budget | MCP calls | LLM turns | search_tools | Budget hits | Tokens / attempt |');
    expect(md).toContain('| `a` | m | tool | 1/2 | 4 | 4.0 | 5.0 | 1.5 | 1 | 1500 |');
    expect(md.indexOf('### Trips per task')).toBeLessThan(md.indexOf('| Model | Mode | Score |'));
    expect(md).toContain('call budget announced');
  });

  it('results stored before trips were recorded: counted from the transcript, turns unknown', () => {
    const old = result({ transcript: [{ kind: 'tool_call', id: '1', name: 'search_tools', arguments: {} }, { kind: 'tool_call', id: '2', name: 'list_pets', arguments: {} }] });
    expect(tripsOf(old)).toEqual({ mcpCalls: 2, llmTurns: null, searchCalls: 1, budgetHit: false });
  });
});

describe('run cap: no race between reservation and start', () => {
  it('a run with budget left keeps starting attempts (before: stopped at cap − used < concurrency × limit)', async () => {
    // each attempt spends ~20k of a 100k per-attempt limit; with a 250k cap all 8 fit (at most 2 in flight)
    const llm = new ScriptedLlmClient([], async (req) => {
      await new Promise((r) => setTimeout(r, 2));
      return req.messages.length === 1 ? llmResponse([use(`h${Math.random()}`, 'get_pet_by_id', { petId: 1 })], { input: 10_000, output: 0 }) : llmResponse([text('Rex')], { input: 10_000, output: 0 });
    });
    const t = task({ key: 'h', referenceCalls: [{ tool: 'get_pet_by_id', arguments: { petId: 1 } }], assertions: [{ type: 'answer_contains', anyOf: ['Rex'] }] });
    const out = await runSuiteDetailed({ llm, tasks: [t], models: ['m'], modes: ['tool'], repeats: 8, concurrency: 4, maxRunTokens: 250_000, limits: { maxTotalTokens: 100_000 }, equivalenceJudge: false, openSession: async () => ({ mcp: fakePetstore() }) });
    expect(out.incomplete).toBeNull();
    expect(out.results).toHaveLength(8);
    expect(out.tokensUsed).toBe(160_000);
  });
});
