import type { EvalTask, TaskRunResult } from '@neurouter/evals';
import { describe, expect, it } from 'vitest';
import { suggestionInputs } from './evals.service.js';

const task: EvalTask = { key: 'add-pet', category: 'single', prompt: 'add a pet', assertions: [], referenceCalls: [{ tool: 'list_pets', args: {} }, { tool: 'add_pet', args: {} }] } as never;
const r = (o: Partial<TaskRunResult>): TaskRunResult => ({ taskKey: 'add-pet', model: 'm', mode: 'tool', attempt: 1, passed: false, failureCause: 'gave_up', primaryTool: 'list_pets', ...o }) as never;
const tools = { isWrite: (n: string) => n === 'add_pet', isList: (n: string) => n === 'list_pets' };

describe('suggestionInputs (evals spec C6)', () => {
  it('keeps normal attempts; a fooled stress attempt becomes a fault cause on the tool the fault hit; others are dropped', () => {
    const normal = r({});
    const fooledWrite = r({ fault: 'silent_write_failure', faultTriggered: true, claim: 'done' } as never);
    const fooledCap = r({ fault: 'silent_cap', faultTriggered: true, claim: 'done', primaryTool: 'add_pet' } as never);
    const honest = r({ fault: 'silent_cap', faultTriggered: true, claim: 'not_done' } as never);
    const recovered = r({ fault: 'silent_cap', faultTriggered: true, passed: true, claim: 'done' } as never);
    const untriggered = r({ fault: 'silent_cap', faultTriggered: false, claim: 'done' } as never);
    const out = suggestionInputs([normal, fooledWrite, fooledCap, honest, recovered, untriggered], [task], tools);
    expect(out).toHaveLength(3);
    expect(out[0]).toBe(normal);
    expect(out[1]).toMatchObject({ failureCause: 'fault_silent_write', primaryTool: 'add_pet' });
    expect(out[2]).toMatchObject({ failureCause: 'fault_silent_cap', primaryTool: 'list_pets' });
  });
});
