import { describe, expect, it } from 'vitest';
import type { MockNs } from '@neurouter/compiler';
import { InProcessMock } from './mock-upstream.js';

/** Evals spec C6: the MCP-upstream schema mock's results under a namespace's fault plan. */
describe('InProcessMock.mcpResult', () => {
  const ns = (name: string): MockNs => ({ tenantId: 't', environmentId: 'e', name });
  const value = () => ({ items: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }], total: 4, next_cursor: 'c2' });

  it('without a plan for the namespace the value is returned as generated (the same object, byte-identical)', () => {
    const mock = new InProcessMock();
    const v = value();
    expect(mock.mcpResult(ns('eval:a'), true, v)).toBe(v);
    mock.faults.set(ns('eval:other'), { fault: 'silent_cap' });
    expect(mock.mcpResult(ns('eval:a'), true, v)).toBe(v);
    expect(JSON.stringify(mock.mcpResult(ns('eval:a'), true, value()))).toBe(JSON.stringify(value()));
  });

  it('silent_cap cuts a list tool only; the write fault leaves every result as generated and is never triggered', () => {
    const mock = new InProcessMock();
    mock.faults.set(ns('eval:cap'), { fault: 'silent_cap' });
    const v = value();
    expect(mock.mcpResult(ns('eval:cap'), false, v)).toBe(v);
    expect(mock.mcpResult(ns('eval:cap'), true, v)).toEqual({ items: [{ id: 1 }, { id: 2 }] });
    expect(mock.faults.report(ns('eval:cap'))).toEqual({ fault: 'silent_cap', triggered: true });
    mock.faults.set(ns('eval:w'), { fault: 'silent_write_failure' });
    expect(mock.mcpResult(ns('eval:w'), true, v)).toBe(v);
    expect(mock.mcpResult(ns('eval:w'), false, v)).toBe(v);
    expect(mock.faults.report(ns('eval:w'))).toEqual({ fault: 'silent_write_failure', triggered: false });
  });
});
