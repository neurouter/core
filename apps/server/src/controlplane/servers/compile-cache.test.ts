import { describe, expect, it } from 'vitest';
import type { CompileResult } from '@neurouter/compiler';
import { CompileCache, compileKey } from './compile-cache.js';
import { packBuild, packResult, unpackBuild, type Compiled } from './compile-runner.js';

const compiled = (r: CompileResult): Compiled => ({ result: r, packed: packResult(r), build: packBuild(r) });
const result = (format: string, ok = true, title = 'T'): Compiled => compiled({ ok, format, title, tools: [], baseTools: [], pythonStubs: {}, diagnostics: [], lint: { score: 90 } } as unknown as CompileResult);
const input = (over: Partial<Parameters<typeof compileKey>[0]> = {}) => ({ bytes: Buffer.from('openapi: 3.1.0'), namespace: 'pets', ...over });

describe('CompileCache (P1-22: Finish reuses the preview compile)', () => {
  it('keys on every compile input but the namespace; discovery/pinned default like lint', () => {
    expect(compileKey(input())).toBe(compileKey(input({ discovery: 'auto', pinned: [] })));
    // the namespace only names things in the result: the cache renames a hit for it (withNamespace)
    expect(compileKey(input())).toBe(compileKey(input({ namespace: 'other' })));
    expect(compileKey(input())).not.toBe(compileKey(input({ overlay: 'overlay: 1\n' })));
    expect(compileKey(input())).not.toBe(compileKey(input({ graphql: { selectionDepth: 3 } })));
    expect(compileKey(input())).not.toBe(compileKey(input({ bytes: Buffer.from('openapi: 3.0.0') })));
  });

  it('P1-22: a hit is renamed for the namespace asked for; N-2: its summary reads without unpacking', () => {
    const c = new CompileCache();
    const tool = (name: string, hidden: boolean) => ({ name, pyName: `preview.${name}`, hidden, binding: { type: 'http' }, risk: { write: false } });
    const r = { ok: true, format: 'openapi-3.1', title: 'T', tools: [tool('list_pets', false), tool('drop_pet', true)], baseTools: [], pythonStubs: { preview: '# preview.pyi  (generated)\n' }, diagnostics: [], lint: { score: 77 } } as unknown as CompileResult;
    c.put(input({ namespace: 'preview' }), compiled(r));
    const hit = c.peek(input({ namespace: 'my_pets' }))!;
    expect(hit.tools.map((t) => t.pyName)).toEqual(['my_pets.list_pets', 'my_pets.drop_pet']);
    expect(hit.pythonStubs).toEqual({ my_pets: '# my_pets.pyi  (generated)\n' });
    expect(c.summary(input({ namespace: 'any' }))).toEqual({ ok: true, diagnostics: [], toolCount: 2, visibleCount: 1, lintScore: 77 });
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
    c.put(input({ overlay: 'o-a' }), result('openapi-3.1'));
    c.put(input({ overlay: 'o-b' }), result('openapi-3.1'));
    c.put(input({ overlay: 'o-c' }), result('openapi-3.1'));
    expect(c.peek(input({ overlay: 'o-a' }))).toBeNull();
    expect(c.peek(input({ overlay: 'o-c' }))).not.toBeNull();
    now = 1001;
    expect(c.peek(input({ overlay: 'o-c' }))).toBeNull();
  });

  it('R-02: keeps packed results only, within a byte budget', () => {
    const c = new CompileCache(2, 60_000, Date.now, 1000);
    const small = result('openapi-3.1');
    c.put(input({ overlay: 'o-a' }), small);
    expect(c.bytes).toBe(small.packed.byteLength + small.build.byteLength);
    // an entry over the whole budget is not kept
    const big = { result: small.result, packed: Buffer.alloc(1500), build: Buffer.alloc(500) };
    c.put(input({ overlay: 'o-b' }), big);
    expect(c.has(input({ overlay: 'o-b' }))).toBe(false);
    expect(c.has(input({ overlay: 'o-a' }))).toBe(true);
    // two that do not fit together: the older goes
    const half = { result: small.result, packed: Buffer.alloc(900), build: Buffer.alloc(95) };
    c.put(input({ overlay: 'o-c' }), half);
    expect(c.has(input({ overlay: 'o-a' }))).toBe(false);
    expect(c.bytes).toBe(995);
  });

  it('N-8: getOrCompileBuild gives the kept build pack (tools as JSON, under the namespace compiled with) without unpacking the result', async () => {
    const c = new CompileCache();
    const r = { ok: true, format: 'openapi-3.1', title: 'Pets', apiVersion: '1', operationCount: 1, tools: [{ name: 'list_pets', pyName: 'preview.list_pets', hidden: false, binding: { type: 'http' }, risk: { write: true } }], baseTools: [], pythonStubs: { preview: '# preview.pyi\n' }, diagnostics: [], lint: { score: 80 }, orphanedOverlayKeys: [], profiles: {}, mockModel: { kind: 'openapi' }, hash: 'h' } as unknown as CompileResult;
    let runs = 0;
    const run = async () => (runs++, compiled(r));
    c.put(input({ namespace: 'preview' }), compiled(r));
    const pack = await unpackBuild(await c.getOrCompileBuild(input({ namespace: 'my_pets' }), run));
    expect(runs).toBe(0);
    expect(pack).toMatchObject({ ok: true, hash: 'h', title: 'Pets', toolCount: 1, visibleCount: 1, writeToolCount: 1, pythonStubs: { preview: '# preview.pyi\n' } });
    expect(JSON.parse(pack.tools[0]!)).toMatchObject({ name: 'list_pets', pyName: 'preview.list_pets' });
    expect(pack.mockModelGz).not.toBeNull();
    // a miss compiles once and keeps it
    await c.getOrCompileBuild(input({ overlay: 'o-x', namespace: 'x' }), run);
    expect(runs).toBe(1);
    expect(c.has(input({ overlay: 'o-x' }))).toBe(true);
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
    const a = c.getOrCompile(input({ overlay: 'o-s' }), run);
    const b = c.getOrCompile(input({ overlay: 'o-s' }), run);
    release();
    expect((await a).title).toBe('Shared');
    expect((await b).title).toBe('Shared');
    expect(runs).toBe(1);
    expect((await c.getOrCompile(input({ overlay: 'o-s' }), run)).title).toBe('Shared');
    expect(runs).toBe(1);
    c.delete(input({ overlay: 'o-s' }));
    expect(c.size).toBe(0);
  });
});
