import { describe, expect, it } from 'vitest';
import type { CompileResult } from '@neurouter/compiler';
import { CompileCache, compileKey } from './compile-cache.js';

const result = (format: string, ok = true) => ({ ok, format, tools: [] }) as unknown as CompileResult;
const input = (over: Partial<Parameters<typeof compileKey>[0]> = {}) => ({ bytes: Buffer.from('openapi: 3.1.0'), namespace: 'pets', ...over });

describe('CompileCache (P1-22: Finish reuses the preview compile)', () => {
  it('keys on every compile input; discovery/pinned default like lint', () => {
    expect(compileKey(input())).toBe(compileKey(input({ discovery: 'auto', pinned: [] })));
    expect(compileKey(input())).not.toBe(compileKey(input({ namespace: 'other' })));
    expect(compileKey(input())).not.toBe(compileKey(input({ overlay: 'overlay: 1\n' })));
    expect(compileKey(input())).not.toBe(compileKey(input({ graphql: { selectionDepth: 3 } })));
    expect(compileKey(input())).not.toBe(compileKey(input({ bytes: Buffer.from('openapi: 3.0.0') })));
  });

  it('finds a result by the hint it was compiled with and by the detected format; take consumes both', () => {
    const c = new CompileCache();
    const r = result('openapi-3.1');
    c.put(input(), r);
    expect(c.peek(input())).toBe(r);
    expect(c.peek(input({ format: 'openapi-3.1' }))).toBe(r);
    expect(c.take(input({ format: 'openapi-3.1' }))).toBe(r);
    expect(c.peek(input())).toBeNull();
    expect(c.size).toBe(0);
  });

  it('keeps only ok results, at most `max` of them, for `ttlMs`', () => {
    let now = 0;
    const c = new CompileCache(2, 1000, () => now);
    c.put(input(), result('openapi-3.1', false));
    expect(c.size).toBe(0);
    c.put(input({ namespace: 'a' }), result('openapi-3.1'));
    c.put(input({ namespace: 'b' }), result('openapi-3.1'));
    c.put(input({ namespace: 'c' }), result('openapi-3.1'));
    expect(c.peek(input({ namespace: 'a' }))).toBeNull();
    expect(c.peek(input({ namespace: 'c' }))).not.toBeNull();
    now = 1001;
    expect(c.peek(input({ namespace: 'c' }))).toBeNull();
  });
});
