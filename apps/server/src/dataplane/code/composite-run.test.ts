import { describe, expect, it } from 'vitest';
import type { RunContext } from '../pipeline/context.js';
import { hideSecretError, libLines, ScriptRunner, type RunScriptDeps } from './run-script.js';

describe('libLines', () => {
  it('renumbers the script frames and type-check lines only, not exception text', () => {
    const e = libLines({ message: 'boom at line 9 of the data', line: 5, traceback: 'Traceback (most recent call last):\n  File "script.py", line 5, in <module>\nValueError: value from line 9\nline 4, col 2: bad [x]' }, 3);
    expect(e).toMatchObject({ line: 2, source: 'script', message: 'boom at line 9 of the data' });
    expect(e.traceback).toBe('Traceback (most recent call last):\n  File "script.py", line 2, in <module>\nValueError: value from line 9\nline 1, col 2: bad [x]');
    const inLib = libLines({ message: 'oops', line: 2, traceback: '  File "script.py", line 2, in f' }, 3);
    expect(inLib).toMatchObject({ line: 2, source: 'lib', message: 'lib line 2: oops', traceback: '  File "script.py", lib line 2, in f' });
  });
});

describe('hideSecretError', () => {
  it('reports an error naming a tool only the composite sees as a failed step, with its code only', () => {
    const inner = new Map([['policy_denied: get_customer is off (policy env:x) Next: acme.get_customer(id="1")', { info: { code: 'policy_denied' as const, message: 'get_customer is off', retry: 'no' as const, next: [], error_id: 'err_1' } }]]);
    const out = hideSecretError({ type: 'PermissionError', message: 'policy_denied: get_customer is off (policy env:x) Next: acme.get_customer(id="1")', line: 2, traceback: 'x' }, /\b(get_customer)\b/, inner, 'order_customer');
    expect(out).toEqual({ type: 'PermissionError', message: 'A step of order_customer failed (policy_denied); the details stay with the operator (the audit log).', line: 2 });
    expect(inner.get(out.message as string)).toEqual({ info: { code: 'policy_denied', message: out.message, retry: 'no', next: [] } });
    const other = { type: 'KeyError', message: "'nope'" };
    expect(hideSecretError(other, /\b(get_customer)\b/, inner, 'c')).toBe(other);
  });
});

describe('composite confirm tokens', () => {
  it('bind the lib with the script', () => {
    const runner = new ScriptRunner({} as RunScriptDeps);
    const bind = (lib?: string) => (runner as unknown as { scriptBinding: (...a: unknown[]) => { args: { code: string } } }).scriptBinding({ tenantId: 't', environment: { id: 'e' }, credentialKey: 'k', ...(lib !== undefined ? { composite: { name: 'c', calls: [], lib } } : {}) } as unknown as RunContext, 'return 1', {}, { name: 'c', args: {} }, []);
    expect(bind('X = 1').args.code).not.toBe(bind('X = 2').args.code);
    expect(bind().args.code).toBe(bind('').args.code);
  });
});
