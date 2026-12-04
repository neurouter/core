import { describe, expect, it } from 'vitest';
import type { CompileResult } from '@neurouter/compiler';
import { CompileCache, compileKey } from './compile-cache.js';
import { packResult, type Compiled } from './compile-runner.js';

const result = (format: string, ok = true, title = 'T'): Compiled => {
  const r = { ok, format, title, tools: [], baseTools: [] } as unknown as CompileResult;
  return { result: r, packed: packResult(r) };
};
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
    const r = result('openapi-3.1', true, 'Pets');
    c.put(input(), r);
    expect(c.peek(input())).toMatchObject({ title: 'Pets' });
    expect(c.peek(input({ format: 'openapi-3.1' }))).toMatchObject({ title: 'Pets' });
    expect(c.take(input({ format: 'openapi-3.1' }))).toMatchObject({ title: 'Pets' });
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

  it('R-02: keeps packed results only, within a byte budget', () => {
    const c = new CompileCache(2, 60_000, Date.now, 1000);
    const small = result('openapi-3.1');
    c.put(input({ namespace: 'a' }), small);
    expect(c.bytes).toBe(small.packed.byteLength);
    // an entry over the whole budget is not kept
    const big = { result: small.result, packed: Buffer.alloc(2000) };
    c.put(input({ namespace: 'b' }), big);
    expect(c.has(input({ namespace: 'b' }))).toBe(false);
    expect(c.has(input({ namespace: 'a' }))).toBe(true);
    // two that do not fit together: the older goes
    const half = { result: small.result, packed: Buffer.alloc(995) };
    c.put(input({ namespace: 'c' }), half);
    expect(c.has(input({ namespace: 'a' }))).toBe(false);
    expect(c.bytes).toBe(995);
  });

  it('getOrCompile: a hit, or one shared compile for callers asking at the same time; delete drops it', async () => {
    const c = new CompileCache();
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const run = async () => {
      runs++;
      await gate;
      return result('openapi-3.1', true, 'Shared');
    };
    const a = c.getOrCompile(input({ namespace: 's' }), run);
    const b = c.getOrCompile(input({ namespace: 's' }), run);
    release();
    expect((await a).title).toBe('Shared');
    expect((await b).title).toBe('Shared');
    expect(runs).toBe(1);
    expect((await c.getOrCompile(input({ namespace: 's' }), run)).title).toBe('Shared');
    expect(runs).toBe(1);
    c.delete(input({ namespace: 's' }));
    expect(c.size).toBe(0);
  });
});
