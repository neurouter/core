import { describe, expect, it } from 'vitest';
import { readCallShape } from './call-shape.js';

describe('call_tool shapes (contract 2)', () => {
  it('the well-formed call, with or without arguments', () => {
    expect(readCallShape({ name: 'get_topups', arguments: { limit: 5 } })).toEqual({ kind: 'call', name: 'get_topups', arguments: { limit: 5 }, misplaced: false });
    expect(readCallShape({ name: 'get_topups' })).toEqual({ kind: 'call', name: 'get_topups', arguments: {}, misplaced: false });
  });

  it('reads the unambiguous misplaced shapes agents sent as the call they mean', () => {
    // the call nested one level down
    expect(readCallShape({ arguments: { name: 'get_topups' } })).toEqual({ kind: 'call', name: 'get_topups', arguments: {}, misplaced: true });
    expect(readCallShape({ arguments: { name: 'get_topups', arguments: { status: 'failed' } } })).toEqual({ kind: 'call', name: 'get_topups', arguments: { status: 'failed' }, misplaced: true });
    expect(readCallShape({ arguments: { name: 'get_topups', status: 'failed' } })).toEqual({ kind: 'call', name: 'get_topups', arguments: { status: 'failed' }, misplaced: true });
    // the arguments next to the name
    expect(readCallShape({ name: 'get_topups', status: 'failed', limit: 3 })).toEqual({ kind: 'call', name: 'get_topups', arguments: { status: 'failed', limit: 3 }, misplaced: true });
    // aliases
    expect(readCallShape({ tool: 'get_topups', args: { limit: 3 } })).toEqual({ kind: 'call', name: 'get_topups', arguments: { limit: 3 }, misplaced: true });
    expect(readCallShape({ tool_name: 'get_topups', parameters: { limit: 3 } })).toEqual({ kind: 'call', name: 'get_topups', arguments: { limit: 3 }, misplaced: true });
    expect(readCallShape({ name: 'get_topups', input: { limit: 3 } })).toEqual({ kind: 'call', name: 'get_topups', arguments: { limit: 3 }, misplaced: true });
  });

  it('ambiguous shapes stay invalid, naming the tool when one is clear', () => {
    expect(readCallShape({ arguments: { name: 'get_topups' }, arguments_dict: { arguments: { limit: 10 } } })).toMatchObject({ kind: 'invalid', name: 'get_topups' });
    expect(readCallShape({ arguments: { name: 'x', arguments: 'nope' } })).toMatchObject({ kind: 'invalid', name: 'x' });
    expect(readCallShape({ arguments: { name: 'x', arguments: {}, limit: 1 } })).toMatchObject({ kind: 'invalid', name: 'x', problem: 'the nested call has both arguments and other keys' });
    expect(readCallShape({ name: 'a', tool: 'b' })).toMatchObject({ kind: 'invalid', problem: 'several tool names (name, tool)' });
    expect(readCallShape({ name: 'a', arguments: {}, limit: 1 })).toMatchObject({ kind: 'invalid', name: 'a', problem: 'unexpected limit next to arguments' });
    expect(readCallShape({ name: 'a', arguments: [1] })).toMatchObject({ kind: 'invalid', path: '/arguments' });
    expect(readCallShape({ arguments: { status: 'failed' } })).toMatchObject({ kind: 'invalid', problem: 'name is required' });
    expect(readCallShape({})).toMatchObject({ kind: 'invalid', problem: 'name is required' });
  });

  it('a batch: 1–10 calls, each read like a single call; never mixed with name', () => {
    expect(readCallShape({ calls: [{ name: 'a', arguments: { id: 1 } }, { name: 'b' }] })).toEqual({ kind: 'batch', calls: [{ name: 'a', arguments: { id: 1 } }, { name: 'b', arguments: {} }] });
    expect(readCallShape({ calls: [] })).toMatchObject({ kind: 'invalid', path: '/calls' });
    expect(readCallShape({ calls: Array.from({ length: 11 }, () => ({ name: 'a' })) })).toMatchObject({ kind: 'invalid', problem: 'calls must be an array of 1–10 {name, arguments}' });
    expect(readCallShape({ calls: [{ name: 'a' }, { arguments: {} }] })).toMatchObject({ kind: 'invalid', path: '/calls/1', problem: 'calls[1]: name is required' });
    expect(readCallShape({ calls: [{ name: 'a' }], name: 'b' })).toMatchObject({ kind: 'invalid', path: '/calls' });
    expect(readCallShape({ calls: [{ calls: [] }] })).toMatchObject({ kind: 'invalid', path: '/calls/0' });
  });
});
