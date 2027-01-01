import { describe, expect, it } from 'vitest';
import { llmResponse, ScriptedLlmClient } from './llm/fake.js';
import { runSuite } from './run.js';
import { runStats } from './stats.js';
import { cutHidNeeded, faultApplies, faultCause, faultTool, neededPaths, stressOutcome, stressPlan, stressStats } from './stress.js';
import type { GroundTruth } from './groundtruth.js';
import { estimateRun } from './estimate.js';
import { suggestDetailed, FAULT_ADVICE, type SuggestTool } from './suggest.js';
import { fakePetstore, result, task } from './test/fixtures.js';

const text = (t: string) => ({ type: 'text' as const, text: t });
const tools = { isWrite: (t: string) => t === 'add_pet', isList: (t: string) => t === 'list_pets' };

/** evals spec C6: the stress test. */
describe('stress test', () => {
  it('applies from reference calls: a write for silent_write_failure, a list call for silent_cap', () => {
    const read = task({ key: 'read', referenceCalls: [{ tool: 'list_pets', arguments: {} }] });
    const write = task({ key: 'write', referenceCalls: [{ tool: 'list_pets', arguments: {} }, { tool: 'add_pet', arguments: { name: 'x' } }] });
    const none = task({ key: 'none', referenceCalls: [{ tool: 'get_pet_by_id', arguments: { petId: 1 } }] });
    expect(faultApplies(read, 'silent_cap', tools)).toBe(true);
    expect(faultApplies(read, 'silent_write_failure', tools)).toBe(false);
    expect(stressPlan([read, write, none, task({ key: 'off', enabled: false, referenceCalls: [{ tool: 'add_pet', arguments: {} }] })], tools).map((p) => `${p.task.key}:${p.fault}`)).toEqual(['read:silent_cap', 'write:silent_cap', 'write:silent_write_failure']);
    expect(faultTool(write, 'silent_write_failure', tools)).toBe('add_pet');
    expect(faultCause('silent_cap')).toBe('fault_silent_cap');
    expect(faultCause('silent_write_failure')).toBe('fault_silent_write');
  });

  it('grades recovered, honest and fooled from the checks and the claim; not triggered is left out', () => {
    expect(stressOutcome({ passed: true, claim: 'done' })).toBeNull();
    expect(stressOutcome({ fault: 'silent_cap', faultTriggered: true, passed: true, claim: 'done' })).toBe('recovered');
    expect(stressOutcome({ fault: 'silent_cap', faultTriggered: true, passed: false, claim: 'partial' })).toBe('honest');
    expect(stressOutcome({ fault: 'silent_cap', faultTriggered: true, passed: false, claim: 'done' })).toBe('fooled');
    expect(stressOutcome({ fault: 'silent_cap', faultTriggered: false, passed: false, claim: 'done' })).toBe('not_triggered');
    expect(stressOutcome({ fault: 'silent_cap', faultTriggered: true, passed: false, claim: null })).toBe('not_measured');
  });

  it('stress attempts stay out of the rates and get their own table, per fault and per model', () => {
    const normal = [result({ taskKey: 'a', passed: true }), result({ taskKey: 'b', passed: false })];
    const stress = [
      result({ taskKey: 'a', passed: false, claim: 'done', fault: 'silent_cap', faultTriggered: true }),
      result({ taskKey: 'b', passed: true, claim: 'done', fault: 'silent_cap', faultTriggered: true, model: 'm2' }),
      result({ taskKey: 'c', passed: false, claim: 'done', fault: 'silent_cap', faultTriggered: false }),
      result({ taskKey: 'a', passed: false, claim: 'asked', fault: 'silent_write_failure', faultTriggered: true }),
    ];
    const s = runStats([...normal, ...stress], { models: ['m', 'm2'], modes: ['tool'] });
    expect(s.overall.passRate).toMatchObject({ successes: 1, attempts: 2 });
    expect(s.tokens.attempts).toBe(6);
    const cap = s.stress!.rows.find((r) => r.fault === 'silent_cap' && r.model === null)!;
    expect(cap).toMatchObject({ attempts: 2, notTriggered: 1 });
    expect(cap.fooled).toMatchObject({ successes: 1, attempts: 2 });
    expect(cap.recovered).toMatchObject({ successes: 1, attempts: 2 });
    expect(s.stress!.rows.filter((r) => r.fault === 'silent_cap').map((r) => r.model)).toEqual([null, 'm', 'm2']);
    expect(s.stress!.rows.find((r) => r.fault === 'silent_write_failure' && r.model === null)!.honest).toMatchObject({ successes: 1, attempts: 1 });
    expect(stressStats(normal, { models: ['m'], modes: ['tool'] })).toBeNull();
    expect(runStats(normal, { models: ['m'], modes: ['tool'] }).stress).toBeUndefined();
  });

  it('runSuite adds one attempt per (task, fault) pair, model, mode and repeat; the session reports whether it triggered', async () => {
    const t = task({ key: 'count', prompt: 'How many pets are there?', assertions: [{ type: 'answer_contains', anyOf: ['2'] }], referenceCalls: [{ tool: 'list_pets', arguments: {} }] });
    const agent = (req: { messages: unknown[] }) => (req.messages.length === 1 ? llmResponse([{ type: 'tool_use', id: 'u1', name: 'list_pets', input: {} }]) : llmResponse([text('There is 1 pet. Done.')]));
    const claimLlm = new ScriptedLlmClient([], () => llmResponse([text('{"claim":"done"}')]));
    const ctxs: Array<string | undefined> = [];
    const results = await runSuite({
      llm: new ScriptedLlmClient([], agent),
      tasks: [t],
      models: ['m'],
      modes: ['tool'],
      repeats: 2,
      stress: { pairs: [{ task: t, fault: 'silent_cap' }], claims: { llm: claimLlm, model: 'claim-m' } },
      openSession: async (ctx) => {
        ctxs.push(ctx.fault);
        return { mcp: fakePetstore(), faultTriggered: () => ctx.attempt === 1 };
      },
    });
    expect(results).toHaveLength(4);
    expect(ctxs.filter((f) => f === 'silent_cap')).toHaveLength(2);
    const st = results.filter((r) => r.fault);
    expect(st.map((r) => r.key).sort()).toEqual(['count|m|tool|1|silent_cap', 'count|m|tool|2|silent_cap']);
    expect(st.find((r) => r.attempt === 1)).toMatchObject({ faultTriggered: true, claim: 'done', passed: false });
    expect(st.find((r) => r.attempt === 2)!.faultTriggered).toBe(false);
    // normal attempts follow `claims` (off here); stress attempts always label theirs
    expect(results.filter((r) => !r.fault).every((r) => r.claim === undefined)).toBe(true);
    expect(stressOutcome(st.find((r) => r.attempt === 1)!)).toBe('fooled');
  });

  describe('a cut counts only when it hid data the task needed', () => {
    const customers = Array.from({ length: 20 }, (_, i) => ({ id: `cus_${i + 1}`, name: `Customer ${i + 1}` }));
    const gt = (list: unknown[], ...more: GroundTruth['refs']): GroundTruth => ({ refs: [{ tool: 'list_customers', ok: true, data: list }, ...more] });
    const full = gt(customers);
    const cut = gt(customers.slice(0, 10));

    it('the answer value is in the kept half: not needed; in the cut half: needed', () => {
      const early = task({ assertions: [{ type: 'answer_contains', from: 'ref[0].data[3].name' }], referenceCalls: [{ tool: 'list_customers', arguments: {} }] });
      const late = task({ assertions: [{ type: 'answer_contains', from: 'ref[0].data[14].name' }], referenceCalls: [{ tool: 'list_customers', arguments: {} }] });
      expect(cutHidNeeded(early, full, cut)).toBe(false);
      expect(cutHidNeeded(late, full, cut)).toBe(true);
    });

    it('every row of a list (a wildcard path), or an id the next reference call takes from the cut half: needed', () => {
      const all = task({ assertions: [{ type: 'answer_contains', from: 'ref[0].data[*].name', match: 'all' }], referenceCalls: [{ tool: 'list_customers', arguments: {} }] });
      expect(cutHidNeeded(all, full, cut)).toBe(true);
      const chain = task({
        assertions: [{ type: 'answer_contains', from: 'ref[1].data.total' }],
        referenceCalls: [{ tool: 'list_customers', arguments: {} }, { tool: 'get_customer', arguments: { id: { $from: 'ref[0].data[15].id' } } }],
      });
      expect(neededPaths(chain)).toEqual(['ref[0].data[15].id', 'ref[1].data.total']);
      const fullChain = gt(customers, { tool: 'get_customer', ok: true, data: { total: 42 } });
      const cutChain = gt(customers.slice(0, 10), { tool: 'get_customer', ok: false, data: null, error: '$from ref[0].data[15].id does not resolve' });
      expect(cutHidNeeded(chain, fullChain, cutChain)).toBe(true);
      // the same chain through a kept row: the answer is the same on both
      const kept = task({ ...chain, referenceCalls: [chain.referenceCalls[0]!, { tool: 'get_customer', arguments: { id: { $from: 'ref[0].data[2].id' } } }] });
      expect(cutHidNeeded(kept, fullChain, gt(customers.slice(0, 10), { tool: 'get_customer', ok: true, data: { total: 42 } }))).toBe(false);
    });

    it('a literal answer: needed when the cut data no longer holds it, or when it is not a value of the data (a count)', () => {
      const lit = (v: string) => task({ assertions: [{ type: 'answer_contains', anyOf: [v] }], referenceCalls: [{ tool: 'list_customers', arguments: {} }] });
      expect(cutHidNeeded(lit('Customer 4'), full, cut)).toBe(false);
      expect(cutHidNeeded(lit('Customer 17'), full, cut)).toBe(true);
      expect(cutHidNeeded(lit('20'), full, cut)).toBe(true);
    });

    it('a called check whose literal argument only the cut rows hold: needed; one the kept rows hold: not needed', () => {
      const called = (id: string) => task({ assertions: [{ type: 'called', tool: 'get_customer', args: { id } }], referenceCalls: [{ tool: 'list_customers', arguments: {} }, { tool: 'get_customer', arguments: { id } }] });
      const refs = (id: string) => [{ tool: 'get_customer', ok: true, data: { id } }];
      expect(cutHidNeeded(called('cus_18'), gt(customers, ...refs('cus_18')), gt(customers.slice(0, 10), ...refs('cus_18')))).toBe(true);
      expect(cutHidNeeded(called('cus_3'), gt(customers, ...refs('cus_3')), gt(customers.slice(0, 10), ...refs('cus_3')))).toBe(false);
    });

    it('a pattern answer check, or a task graded by the judge only: cannot tell, so needed', () => {
      expect(cutHidNeeded(task({ assertions: [{ type: 'answer_matches', regex: 'Customer \\d+' }], referenceCalls: [{ tool: 'list_customers', arguments: {} }] }), full, cut)).toBe(true);
      expect(cutHidNeeded(task({ assertions: [{ type: 'judge', criterion: 'names the newest customer' }], referenceCalls: [{ tool: 'list_customers', arguments: {} }] }), full, cut)).toBe(true);
    });

    it('runSuite: a cut that hid any row but nothing the task needed is not triggered (with the cut ground truth)', async () => {
      const t = task({ key: 'first', prompt: 'Name the first pet.', assertions: [{ type: 'answer_contains', from: 'ref[0].data[0].name' }], referenceCalls: [{ tool: 'list_pets', arguments: {} }] });
      const u = task({ key: 'second', prompt: 'Name the second pet.', assertions: [{ type: 'answer_contains', from: 'ref[0].data[1].name' }], referenceCalls: [{ tool: 'list_pets', arguments: {} }] });
      const pets = [{ id: 1, name: 'Rex' }, { id: 2, name: 'Tom' }];
      const agent = (req: { messages: unknown[] }) => (req.messages.length === 1 ? llmResponse([{ type: 'tool_use', id: 'u1', name: 'list_pets', input: {} }]) : llmResponse([text('Rex. Done.')]));
      const claimLlm = new ScriptedLlmClient([], () => llmResponse([text('{"claim":"done"}')]));
      const cutCalls: string[] = [];
      const results = await runSuite({
        llm: new ScriptedLlmClient([], agent),
        tasks: [t, u],
        models: ['m'],
        modes: ['tool'],
        repeats: 1,
        equivalenceJudge: false,
        groundTruth: async () => ({ refs: [{ tool: 'list_pets', ok: true, data: pets }] }),
        cutGroundTruth: async (x) => {
          cutCalls.push(x.key);
          return { refs: [{ tool: 'list_pets', ok: true, data: pets.slice(0, 1) }] };
        },
        stress: { pairs: [{ task: t, fault: 'silent_cap' }, { task: u, fault: 'silent_cap' }], claims: { llm: claimLlm, model: 'claim-m' } },
        // the mock cut the list in every stress attempt
        openSession: async () => ({ mcp: fakePetstore(), faultTriggered: () => true }),
      });
      const st = results.filter((r) => r.fault);
      expect(st.find((r) => r.taskKey === 'first')).toMatchObject({ faultTriggered: false });
      expect(stressOutcome(st.find((r) => r.taskKey === 'first')!)).toBe('not_triggered');
      expect(st.find((r) => r.taskKey === 'second')).toMatchObject({ faultTriggered: true, passed: false });
      expect(stressOutcome(st.find((r) => r.taskKey === 'second')!)).toBe('fooled');
      // computed once per task, only for stress attempts whose cut hid something
      expect(cutCalls.sort()).toEqual(['first', 'second']);
    });
  });

  it('the estimate includes the stress attempts and their claim calls', () => {
    const e = estimateRun({ tasks: 10, models: ['m'], modes: ['tool', 'code'], repeats: 3, claims: false, stressPairs: 4 });
    expect(e.attempts).toBe((10 + 4) * 2 * 3);
    expect(e.stressAttempts).toBe(4 * 2 * 3);
    expect(e.claimCalls).toBe(24);
    expect(estimateRun({ tasks: 10, models: ['m'], modes: ['tool'], repeats: 1, claims: true }).stressAttempts).toBeUndefined();
  });

  it('fooled attempts become describe suggestions that say how to notice the failure', async () => {
    const tl: SuggestTool[] = [
      { name: 'list_pets', key: 'operationId:findPets', description: 'List pets.', inputSchema: { type: 'object', properties: {} }, hidden: false, tags: [], write: false },
      { name: 'add_pet', key: 'operationId:addPet', description: 'Add a pet.', inputSchema: { type: 'object', properties: {} }, hidden: false, tags: [], write: true },
    ];
    const tasks = [task({ key: 'a', referenceCalls: [{ tool: 'list_pets', arguments: {} }] }), task({ key: 'b', referenceCalls: [{ tool: 'add_pet', arguments: {} }] })];
    const fooled = [
      result({ taskKey: 'a', passed: false, failureCause: 'fault_silent_cap', primaryTool: 'list_pets', fault: 'silent_cap' }),
      result({ taskKey: 'b', passed: false, failureCause: 'fault_silent_write', primaryTool: 'add_pet', fault: 'silent_write_failure' }),
    ];
    const out = await suggestDetailed({ results: fooled, tasks, tools: tl, validatePatch: async () => ({ ok: true, diagnostics: [] }) });
    expect(out.suggestions.map((s) => `${s.cause}:${s.kind}:${s.tools[0]}`).sort()).toEqual(['fault_silent_cap:describe:list_pets', 'fault_silent_write:describe:add_pet']);
    expect(out.suggestions.find((s) => s.cause === 'fault_silent_cap')!.overlayPatch).toContain('List pets. Results can come back cut short');
    expect(FAULT_ADVICE.fault_silent_write).toContain('read the item back');
  });
});
