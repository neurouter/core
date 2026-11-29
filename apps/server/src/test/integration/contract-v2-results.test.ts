import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const SPEC = resolve(import.meta.dirname, '../fixtures/results.openapi.yaml');
type Env = Record<string, any>;

/** 25 top-ups (each with a ~1.3 KB `source`), 300 long log lines, a wrapped list whose items are `{id}` only. */
function fakeUpstream(): Promise<{ server: Server; port: number; seen: string[] }> {
  const seen: string[] = [];
  const topups = Array.from({ length: 25 }, (_, i) => ({
    id: `tu_${String(i + 1).padStart(2, '0')}`,
    amount: 1000 + i,
    status: i % 3 ? 'succeeded' : 'failed',
    initiated_by: i % 2 ? 'user' : 'platform',
    source: { id: `src_${i}`, object: 'source', owner: { name: 'A Person', address: { line1: 'x'.repeat(400), city: 'Helsinki' } }, statement: 'y'.repeat(700) },
  }));
  const logs = Array.from({ length: 300 }, (_, i) => ({ id: `l${i}`, line: `${i} ${'z'.repeat(500)}` }));
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    seen.push(`${u.pathname}${u.search}`);
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/api/topups') {
      const limit = Number(u.searchParams.get('limit') ?? 10);
      const after = u.searchParams.get('starting_after');
      const from = after ? topups.findIndex((t) => t.id === after) + 1 : 0;
      const data = topups.slice(from, from + limit);
      res.end(JSON.stringify({ object: 'list', data, has_more: from + limit < topups.length }));
    } else if (u.pathname === '/api/logs') {
      const limit = Number(u.searchParams.get('limit') ?? 100);
      const offset = Number(u.searchParams.get('offset') ?? 0);
      res.end(JSON.stringify({ items: logs.slice(offset, offset + limit), total_count: logs.length }));
    } else if (u.pathname === '/api/repos') {
      res.end(JSON.stringify({ total_count: 3, repositories: [{ id: 1 }, { id: 2 }, { id: 3 }] }));
    } else if (u.pathname === '/api/account') {
      res.end(JSON.stringify({ id: 'acct_1', name: 'Acme' }));
    } else {
      res.statusCode = 404;
      res.end('{"message":"not found"}');
    }
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: (server.address() as { port: number }).port, seen })));
}

/**
 * Contract 2, tool mode: list results without silent cuts (the agent's limit over the overlay cap, 64 KB without an
 * overlay maxBytes and a 24 KB floor under one,
 * nested values dropped before items, every cut marked with counts and one call for the rest, the short default
 * page named), `fields` on wrapped lists and fields that match nothing; code mode marks list reads that stopped early.
 */
describe('contract 2: list results say what they left out', () => {
  let s: RunningServer;
  let api: Awaited<ReturnType<typeof fakeUpstream>>;
  let c: ReturnType<typeof rawMcp>;
  let v1: ReturnType<typeof rawMcp>;

  beforeAll(async () => {
    api = await fakeUpstream();
    const dir = mkdtempSync(join(tmpdir(), 'nr-results-'));
    writeFileSync(
      join(dir, 'results.overlay.yaml'),
      `overlay: 1
tools:
  operationId:listTopups:
    response: { maxItems: 20, maxBytes: 8192 }
`,
    );
    const server = (slug: string, contract: number) => `  - slug: ${slug}
    name: Results
    spec: { path: ${SPEC} }
    overlay: ${join(dir, 'results.overlay.yaml')}
    exposure: { contract: ${contract}, discovery: search }
    environments:
      - { slug: live, kind: dev, baseUrl: "http://127.0.0.1:${api.port}/api", allowHttp: true, codeMode: true }
`;
    writeFileSync(join(dir, 'neurouter.yaml'), `version: 1\nsettings: { codeMode: { enabled: true } }\nservers:\n${server('results', 2)}${server('results1', 1)}`);
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    c = rawMcp(`${s.url}/mcp/results/live`, await keyFor(s, 'results', 'live', ['tools:read', 'code:run']), { headers: { 'x-neurouter-contract': '2' } });
    await c.initialize();
    v1 = rawMcp(`${s.url}/mcp/results1/live`, await keyFor(s, 'results1', 'live', ['tools:read']), { headers: { 'x-neurouter-contract': '1' } });
    await v1.initialize();
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    api?.server.close();
  });

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name);
  const items = (env: Env): Env[] => (Array.isArray(env.data) ? env.data : (Object.values(env.data).find(Array.isArray) as Env[]));

  it("the agent's limit wins over the overlay cap; large nested values go before items, marked with the call that returns them", async () => {
    // 0.4.1: 5 of 25 (an 8 KB overlay budget), no truncated, no hint
    const env = await call('list_topups', { limit: 25 });
    expect(items(env)).toHaveLength(25);
    expect(items(env)[0]).toEqual({ id: 'tu_01', amount: 1000, status: 'failed', initiated_by: 'platform' });
    expect(env.page).toMatchObject({ count: 25, has_more: false });
    expect(env.truncated).toMatchObject({ fields: ['source'], next: { tool: 'list_topups', args: { limit: 25, fields: ['id', 'source'] } } });
    expect(env.truncated.omitted_bytes).toBeGreaterThan(20_000);
    expect(env.hint).toBe('All 25 items; large fields left out to fit: source. truncated.next returns them.');
    expect(JSON.stringify(env.data).length).toBeLessThanOrEqual(24 * 1024);
    // the one call for the rest returns every source
    const rest = await call('list_topups', env.truncated.next.args);
    expect(items(rest)).toHaveLength(25);
    expect(items(rest).every((t) => t.source && t.id)).toBe(true);
    expect(rest.truncated).toBeNull();
  });

  it('the upstream default page stopped short: the hint says limit can go higher', async () => {
    const env = await call('list_topups');
    expect(items(env)).toHaveLength(10);
    expect(env.page).toMatchObject({ count: 10, has_more: true });
    expect(env.truncated).toBeNull();
    expect(env.hint).toBe('The API returned its default page (10 items) and has more: pass limit (up to 100) for more per call.');
  });

  it('a limit over the ceiling: 100 items per call, the cut marked, the rest one cursor away', async () => {
    const env = await call('list_logs', { limit: 500 });
    expect(items(env).length).toBe(100);
    expect(env.page).toMatchObject({ count: 100, total: 300, has_more: true });
    expect(env.truncated).toMatchObject({ items_omitted: 200, next: { tool: 'list_logs', args: { limit: 500, cursor: env.page.next_cursor } } });
    expect(env.hint).toMatch(/^Showing 100 of 300 items \(limit is at most 100\)/);
    // no overlay maxBytes: the 64 KB budget of 0.4.1, so 100 lines of ~500 chars fit whole
    expect(items(env).every((l) => typeof l.line === 'string' && l.line.endsWith('z'.repeat(500)))).toBe(true);
    expect(env.truncated.fields).toBeUndefined();
    expect(JSON.stringify(env.data).length).toBeGreaterThan(24 * 1024);
    expect(JSON.stringify(env.data).length).toBeLessThanOrEqual(64 * 1024);
  });

  it('fields on a wrapped list: the wrapper prefix is read per item, and fields no item has are named', async () => {
    const env = await call('list_installation_repos', { fields: ['repositories[].id', 'repositories[].full_name'] });
    expect(env.data.repositories).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(env.hint).toBe('fields: no item has full_name. Item fields: id.');
    // none matches: the default fields, said so (0.4.1: [{}, {}, {}])
    const none = await call('list_installation_repos', { fields: ['name'] });
    expect(none.data.repositories).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(none.hint).toBe('fields: no item has name; showing the default fields. Item fields: id.');
    const obj = await call('get_account', { fields: ['plan'] });
    expect(obj.data).toEqual({ id: 'acct_1', name: 'Acme' });
    expect(obj.hint).toMatch(/^fields: none of plan exists; showing the default fields/);
  });

  it('contract 1 is unchanged: the overlay byte budget still cuts the list', async () => {
    const r = (await v1.call('list_topups', { limit: 25 })).result as Env;
    const sc = r.structuredContent as Env;
    const list = Array.isArray(sc) ? sc : (sc.data ?? sc.result?.data ?? Object.values(sc).find(Array.isArray));
    expect(r.content[0].text).toMatch(/^Showing \d+ of 25 items\./);
    expect((list as unknown[]).length).toBeLessThan(25);
  });

  it('call_tool lists a batch form with a copy-ready example from the API', async () => {
    const t = ((await c.list()) as Env[]).find((x) => x.name === 'call_tool')!;
    expect(t.inputSchema.properties.calls).toMatchObject({ type: 'array', minItems: 1, maxItems: 10 });
    expect(t.inputSchema.required).toBeUndefined();
    expect(t.description).toContain('e.g. call_tool({"name":"list_topups","arguments":{"limit":5}}).');
    expect(t.description).toMatch(/call_tool\(\{"calls":\[\{"name":"list_topups","arguments":\{"limit":5\}\},\{"name":"(?!list_topups)\w+","arguments":\{.*\}\}\]\}\)/);
  });

  it('a batch runs every call, in order, each with its own result; over the batch budget the largest data is left out, marked', async () => {
    const env = await call('call_tool', { calls: [{ name: 'get_account' }, { name: 'list_logs', arguments: { limit: 100 } }, { name: 'list_logs', arguments: { limit: 100, offset: 100 } }, { name: 'list_logs', arguments: { limit: 100, offset: 200 } }, { name: 'no_such_tool' }] });
    const r = env.data.results as Env[];
    expect(r.map((x) => [x.name, x.ok])).toEqual([['get_account', true], ['list_logs', true], ['list_logs', true], ['list_logs', true], ['no_such_tool', false]]);
    expect(r[0]!.data).toEqual({ id: 'acct_1', name: 'Acme' });
    expect(r[4]!.error).toMatchObject({ code: 'unknown_tool' });
    // three ~52 KB lists are over the 64 KB batch budget: the largest lose their data, each with the call that returns it
    const left = r.filter((x) => x.ok && x.data === null);
    expect(left).toHaveLength(2);
    for (const x of left) expect(x.truncated).toMatchObject({ next: { tool: 'list_logs' } });
    expect(env.truncated).toMatchObject({ items_omitted: 2, next: { tool: 'list_logs' } });
    expect(env.hint).toBe('4 of 5 calls ok; 1 failed: see results[i].error. 2 result(s) left out to fit (results[i].truncated.next).');
    expect(JSON.stringify(env.data).length).toBeLessThanOrEqual(64 * 1024);
  });

  it('contract 1 call_tool is unchanged: no batch, no shape recovery', async () => {
    for (const args of [{ calls: [{ name: 'get_account' }] }, { arguments: { name: 'get_account' } }]) {
      const r = (await v1.call('call_tool', args)).result as Env;
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain('call_tool needs { name: string, arguments?: object }');
    }
    const t = ((await v1.list()) as Env[]).find((x) => x.name === 'call_tool')!;
    expect(t.inputSchema.properties.calls).toBeUndefined();
  });

  it('code mode: a direct list call (first page only) and a pages() walk cut by max_items are named in the hint', async () => {
    const direct = await call('run_script', { code: 'return len(results.list_topups()["data"])' });
    expect(direct.data).toBe(10);
    expect(direct.hint).toBe('results.list_topups(…) returned its first page only (10 items; more exist): results.list_topups.pages(…) reads all.');
    // a direct call that sets its page size chose one page: no note
    const sized = await call('run_script', { code: 'return len(results.list_topups(limit=5)["data"])' });
    expect(sized.data).toBe(5);
    expect(sized.hint).toBeUndefined();
    const capped = await call('run_script', { code: 'return len(results.list_topups.pages(limit=5, max_items=12))' });
    expect(capped.data).toBe(12);
    expect(capped.hint).toBe('results.list_topups pages stopped after 15 items while more exist (max_items, or no .next()).');
    const all = await call('run_script', { code: 'return len(results.list_topups.pages(limit=10))' });
    expect(all.data).toBe(25);
    expect(all.hint).toBeUndefined();
  });
});
