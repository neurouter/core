import { describe, expect, it } from 'vitest';
import type { EvalCategory } from '@neurouter/shared';
import { assignSplits, devOnly, MIN_SPLIT_TASKS, selectVerifySet, seedFromId } from './split.js';
import { suggestDetailed, type SuggestTool } from './suggest.js';
import { ScriptedLlmClient, llmResponse } from './llm/fake.js';
import { call, result, task } from './test/fixtures.js';
import type { EvalTask } from './types.js';

const mk = (n: Record<EvalCategory, number>) =>
  (Object.entries(n) as Array<[EvalCategory, number]>).flatMap(([category, k]) => Array.from({ length: k }, (_, i) => ({ key: `${category}-${i + 1}`, category, enabled: true })));

describe('task split (evals spec C5.1)', () => {
  it('keeps back 30% of each category, seeded by the suite id', () => {
    const tasks = mk({ single: 8, multi: 8, ambiguous: 4, impossible: 4 });
    const a = assignSplits('suite-1', tasks)!;
    const held = (c: string) => [...a].filter(([k, v]) => k.startsWith(c) && v === 'heldout').length;
    expect([held('single'), held('multi'), held('ambiguous'), held('impossible')]).toEqual([2, 2, 1, 1]);
    expect(a.size).toBe(24);
    // same suite, same split, whatever the order of the tasks; another suite splits differently
    expect([...assignSplits('suite-1', [...tasks].reverse())!].sort()).toEqual([...a].sort());
    const b = assignSplits('suite-2', tasks)!;
    expect([...b].filter(([, v]) => v === 'heldout').map(([k]) => k)).not.toEqual([...a].filter(([, v]) => v === 'heldout').map(([k]) => k));
    expect(seedFromId('suite-1')).toBe(seedFromId('suite-1'));
  });

  it(`does not split a suite under ${MIN_SPLIT_TASKS} enabled tasks`, () => {
    const tasks = mk({ single: 4, multi: 3, ambiguous: 1, impossible: 1 });
    expect(assignSplits('s', tasks)).toBeNull();
    expect(assignSplits('s', [...tasks, { key: 'x', category: 'single', enabled: false }])).toBeNull();
    expect(assignSplits('s', [...tasks, { key: 'x', category: 'single', enabled: true }])).not.toBeNull();
  });

  it('verify runs the affected dev tasks, the held-out tasks that use the tools, and 20% of the other held-out tasks', () => {
    const ref = (tool: string) => [{ tool, arguments: {} }];
    const tasks: Array<Pick<EvalTask, 'key' | 'split' | 'referenceCalls' | 'enabled'>> = [
      { key: 'd1', split: 'dev', referenceCalls: ref('list_orders'), enabled: true },
      { key: 'd2', split: 'dev', referenceCalls: ref('get_order'), enabled: true },
      { key: 'h1', split: 'heldout', referenceCalls: ref('list_orders'), enabled: true },
      { key: 'h2', split: 'heldout', referenceCalls: [{ tool: 'get_order', arguments: {}, alternatives: [{ tool: 'list_orders' }] }], enabled: true },
      ...Array.from({ length: 10 }, (_, i) => ({ key: `o${i}`, split: 'heldout' as const, referenceCalls: ref('get_customer'), enabled: true })),
    ];
    const s = selectVerifySet({ affected: ['d1'], tasks, tools: ['list_orders'], passing: ['d2'] });
    expect(s.sameTasks).toBe(false);
    expect(s.targeted).toEqual(['d1']);
    expect(s.toolHeldOut).toEqual(['h1', 'h2']);
    expect(s.otherHeldOut).toHaveLength(2);
    expect(s.keys).toEqual(['d1', 'h1', 'h2', ...s.otherHeldOut]);
    // a suite that is not split: the affected tasks and 20% of the passing ones, as before
    const flat = selectVerifySet({ affected: ['a'], tasks: tasks.map((t) => ({ ...t, split: null })), tools: ['list_orders'], passing: ['a', 'b', 'c', 'd', 'e', 'f'] });
    expect(flat.sameTasks).toBe(true);
    expect(flat.keys).toHaveLength(2);
    expect(flat.keys[0]).toBe('a');
  });
});

describe('isolation (evals spec C5.2)', () => {
  const tools: SuggestTool[] = [
    { name: 'get_pet_by_id', key: 'operationId:getPetById', description: 'Find pet by ID.', inputSchema: { type: 'object', properties: { petId: { type: 'integer' } } }, hidden: false, tags: [], write: false },
    { name: 'list_pets', key: 'operationId:findPets', description: 'List pets.', inputSchema: { type: 'object', properties: {} }, hidden: false, tags: [], write: false },
    { name: 'update_pet', key: 'operationId:updatePet', description: 'Update a pet.', inputSchema: { type: 'object', properties: { name: { type: 'string' } } }, hidden: false, tags: [], write: true },
  ];
  const SECRET = 'HELD-OUT-ZEBRA-7731';
  const tasks: EvalTask[] = [
    task({ key: 'dev-a', prompt: 'Get pet 1', split: 'dev', assertions: [{ type: 'called', tool: 'get_pet_by_id' }], referenceCalls: [{ tool: 'get_pet_by_id', arguments: { petId: 1 } }] }),
    task({ key: 'dev-b', prompt: 'Rename pet 2', split: 'dev', referenceCalls: [{ tool: 'update_pet', arguments: { name: 'Rex' } }] }),
    task({ key: 'held-x', prompt: `Find the pet called ${SECRET}`, split: 'heldout', assertions: [{ type: 'called', tool: 'get_pet_by_id' }], referenceCalls: [{ tool: 'get_pet_by_id', arguments: { petId: 9 } }] }),
    task({ key: 'held-y', prompt: `Rename ${SECRET} to Bo`, split: 'heldout', referenceCalls: [{ tool: 'update_pet', arguments: { name: SECRET } }] }),
  ];
  const results = [
    result({ taskKey: 'dev-a', passed: false, failureCause: 'wrong_tool', primaryTool: 'get_pet_by_id', calls: [call('list_pets')] }),
    result({ taskKey: 'dev-b', passed: false, failureCause: 'bad_arguments', primaryTool: 'update_pet', calls: [call('update_pet', { name: 'rex' })] }),
    // held-out failures with the same causes and tools, and their own text in calls and transcripts
    result({ taskKey: 'held-x', passed: false, failureCause: 'wrong_tool', primaryTool: 'get_pet_by_id', calls: [call('list_pets', { q: SECRET })], transcript: [{ kind: 'assistant', text: `Looked for ${SECRET}` }] }),
    result({ taskKey: 'held-y', passed: false, failureCause: 'bad_arguments', primaryTool: 'update_pet', calls: [call('update_pet', { name: SECRET })] }),
    result({ taskKey: 'held-y', attempt: 2, passed: false, failureCause: 'gave_up', primaryTool: 'list_pets', calls: [call('list_pets', { q: SECRET })] }),
  ];

  it('no held-out task text or result reaches the suggestion prompt', async () => {
    const llm = new ScriptedLlmClient([], () => llmResponse([{ type: 'text', text: '{}' }]));
    const out = await suggestDetailed({ results, tasks, tools, llm, model: 'm', validatePatch: async () => ({ ok: true, diagnostics: [] }) });
    expect(llm.requests.length).toBeGreaterThan(0);
    const sent = JSON.stringify(llm.requests);
    expect(sent).not.toContain(SECRET);
    expect(sent).not.toContain('held-x');
    expect(sent).not.toContain('held-y');
    for (const s of out.suggestions) {
      expect(s.affectedTaskKeys.every((k) => k.startsWith('dev-'))).toBe(true);
      expect(JSON.stringify(s)).not.toContain(SECRET);
    }
    // the held-out-only cluster (gave_up on list_pets) produces nothing
    expect(out.suggestions.some((s) => s.cause === 'gave_up')).toBe(false);
  });

  it('devOnly (what the service passes) drops held-out tasks and every result of theirs', () => {
    const d = devOnly(results, tasks);
    expect(d.tasks.map((t) => t.key)).toEqual(['dev-a', 'dev-b']);
    expect(d.results.map((r) => r.taskKey)).toEqual(['dev-a', 'dev-b']);
    expect(JSON.stringify(d)).not.toContain(SECRET);
  });
});
