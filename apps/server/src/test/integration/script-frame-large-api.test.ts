import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const V2 = { 'x-neurouter-contract': '2' };
type Env = Record<string, any>;

/**
 * An API the size of GitHub's: 1288 operations, half of them writes (322 resources × list, create, get, update), with
 * enough parameters and fields that the stubs of every function come to about 2.8 MB (every write-capable function)
 * and 1.8 MB (the reads alone), about what GitHub's 1288 tools give.
 */
function largeSpec(resources = 322): string {
  const props = (p: string) => Object.fromEntries(Array.from({ length: 24 }, (_, j) => [`${p}_field_${j}`, { type: j % 3 ? 'string' : 'integer', description: `The ${p} field number ${j} of this object, as the API returns it.` }]));
  const options = Array.from({ length: 5 }, (_, j) => ({ name: `option_${j}`, in: 'query', schema: { type: 'string' }, description: `Option ${j}: narrows what the call returns to the widgets that match it.` }));
  const id = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
  const ok = (schema: unknown) => ({ '200': { description: 'ok', content: { 'application/json': { schema } } } });
  const paths: Record<string, unknown> = {};
  for (let i = 0; i < resources; i++) {
    const item = { type: 'object', properties: { id: { type: 'string' }, ...props(`w${i}`) } };
    const body = { content: { 'application/json': { schema: { type: 'object', properties: props(`in${i}`) } } } };
    paths[`/widgets${i}`] = {
      get: { operationId: `listWidgets${i}`, summary: `List widgets of kind ${i}`, parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }, ...options], responses: ok({ type: 'array', items: item }) },
      post: { operationId: `createWidget${i}`, summary: `Create a widget of kind ${i}`, requestBody: body, responses: ok(item) },
    };
    paths[`/widgets${i}/{id}`] = {
      get: { operationId: `getWidget${i}`, summary: `Get a widget of kind ${i}`, parameters: [id, ...options], responses: ok(item) },
      patch: { operationId: `updateWidget${i}`, summary: `Update a widget of kind ${i}`, parameters: [id, ...options], requestBody: body, responses: ok(item) },
    };
  }
  return JSON.stringify({ openapi: '3.0.3', info: { title: 'Big', version: '1' }, servers: [{ url: 'https://big.example.test' }], paths });
}

/**
 * P1 (phase 2 probe, 0.6.10): run_script sent the stubs of every callable function in one executor frame. On a
 * 1288-tool API a key that can write got "executor_error: frame too large: 2995017 > 2097152 bytes" for every script,
 * even `return 1`. The frame now carries the stubs of the functions the script names, so its size follows the script.
 * Runs on the embedded executor (a child process behind the socket frame protocol), as in production.
 */
describe('run_script on a 1288-tool API (P1: executor frame size)', () => {
  let s: RunningServer;
  let dir: string;
  const keys: Record<'rw' | 'ro', string> = { rw: '', ro: '' };
  const run = async (key: 'rw' | 'ro', code: string): Promise<Env> => {
    const c = rawMcp(`${s.url}/mcp/big/mock`, keys[key], { headers: V2 });
    await c.initialize();
    return assertEnvelope((await c.call('run_script', { code })).result, 'run_script');
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nr-p1-'));
    writeFileSync(join(dir, 'big.json'), largeSpec());
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      ['version: 1', 'instance:', '  name: P1', 'settings:', '  codeMode: { enabled: true }', 'servers:', '  - slug: big', '    name: Big', '    spec:', '      path: big.json', '    exposure:', '      contract: 2', '    environments:', '      - slug: mock', '        kind: dev', '        baseUrl: "mock:"', '        writes: { enabled: true }', '        codeMode: true', ''].join('\n'),
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), NEUROUTER_EXECUTOR_MODE: 'embedded', NEUROUTER_EXECUTOR_POOL_MAX: '2' });
    keys.rw = await keyFor(s, 'big', 'mock', ['tools:read', 'tools:write', 'code:run']);
    keys.ro = await keyFor(s, 'big', 'mock', ['tools:read', 'code:run']);
  }, 180_000);
  afterAll(async () => {
    await s?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const key of ['rw', 'ro'] as const) {
    it(`${key === 'rw' ? 'a key that can write' : 'a read-only key'}: scripts run (return 1, a call, a write's dry run)`, async () => {
      const one = await run(key, 'return 1');
      expect(one.ok, JSON.stringify(one.error)).toBe(true);
      expect(one.data).toBe(1);
      const listed = await run(key, 'return len(big.list_widgets7(limit=3))');
      expect(listed.ok, JSON.stringify(listed.error)).toBe(true);
      expect(listed.data).toBe(3);
      const write = await run(key, 'w = big.list_widgets9(limit=1)[0]\nreturn big.update_widget9(id=w["id"], body={"in9_field_1": "x"})["id"] == w["id"]');
      if (key === 'rw') {
        expect(write.ok, JSON.stringify(write.error)).toBe(true);
        expect(write.data).toBe(true);
      } else {
        expect(write.ok).toBe(false);
        expect(JSON.stringify(write.error)).toMatch(/tools:write/);
      }
    }, 60_000);
  }

  it('the type check still covers the functions a script names', async () => {
    const bad = await run('rw', 'return big.get_widget3(idd="x")');
    expect(bad.ok).toBe(false);
    expect(bad.error.message).toMatch(/^Type error: .*`id` of `big.get_widget3`/);
    const typo = await run('rw', 'return big.get_widgett3(id="x")');
    expect(typo.ok).toBe(false);
    expect(JSON.stringify(typo.error)).toMatch(/get_widgett3/);
  }, 60_000);

  it('functions named at run time stay callable through ops.pages and ops.parallel', async () => {
    const pages = await run('rw', 'n = "big.list_widgets" + str(4)\nreturn len(ops.pages(n, {"limit": 2}, max_items=3))');
    expect(pages.ok, JSON.stringify(pages.error)).toBe(true);
    expect(pages.data).toBe(2);
    const par = await run('rw', 'fn = "big.list_widgets" + str(5)\nr = ops.parallel([(fn, {"limit": 2})])\nreturn [r[0]["ok"], len(r[0]["value"])]');
    expect(par.ok, JSON.stringify(par.error)).toBe(true);
    expect(par.data).toEqual([true, 2]);
    const unknown = await run('rw', 'return ops.pages("big.no_" + "such", {})');
    expect(unknown.ok).toBe(false);
    expect(JSON.stringify(unknown.error)).toMatch(/no_such/);
  }, 60_000);
});
