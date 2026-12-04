import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const SPEC = resolve(import.meta.dirname, '../fixtures/list-shapes.openapi.yaml');
const V2 = { 'x-neurouter-contract': '2' };
type Env = Record<string, any>;

const feature = (i: number) => ({ type: 'Feature', id: `C${String(i).padStart(5, '0')}`, geometry: { type: 'Point', coordinates: [24 + i / 1000, 60 + i / 1000, 0] }, properties: { id: `C${String(i).padStart(5, '0')}`, name: `station_${i}`, collectionStatus: 'GATHERING' } });

/**
 * A fake upstream whose responses are shaped like real public APIs (synthetic values): a GeoJSON FeatureCollection of
 * 800 stations (~130 KB, over the 64 KB tool-mode budget), a chat API's `{ok, members, response_metadata}` with a
 * cursor, a search API's `{resultCount, records, status}`, a page-number search without a page size whose pages differ
 * in length, a repository with `*_count` keys and `topics`, and an object endpoint that answers with an array.
 */
function fakeUpstream(): Promise<{ server: Server; port: number; seen: string[] }> {
  const seen: string[] = [];
  const members = Array.from({ length: 7 }, (_, i) => ({ id: `U${i + 1}`, name: `user${i + 1}`, real_name: `User ${i + 1}` }));
  const records = Array.from({ length: 45 }, (_, i) => ({ id: `rec.${i + 1}`, title: `Record ${i + 1}` }));
  // pages of 3, 4 and 5 companies (12 in all): the API takes a page number and no page size
  const companyPages = [3, 4, 5].map((n, p) => Array.from({ length: n }, (_, i) => ({ businessId: `${p + 1}-${i + 1}`, name: `Company ${p + 1}.${i + 1}` })));
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    seen.push(`${u.pathname}${u.search}`);
    res.setHeader('content-type', 'application/json');
    const q = (k: string) => u.searchParams.get(k);
    switch (u.pathname) {
      case '/api/stations':
        res.end(JSON.stringify({ type: 'FeatureCollection', dataUpdatedTime: '2026-12-01T00:00:00Z', features: Array.from({ length: 800 }, (_, i) => feature(i + 1)) }));
        return;
      case '/api/traffic-messages':
        // over the environment's 200 KB response limit
        res.end(JSON.stringify({ type: 'FeatureCollection', features: Array.from({ length: 2000 }, (_, i) => feature(i + 1)) }));
        return;
      case '/api/users.list': {
        const from = q('cursor') ? Number(Buffer.from(q('cursor')!, 'base64url').toString().split(':')[1]) : 0;
        const n = Number(q('limit') ?? 100);
        const next = from + n < members.length ? Buffer.from(`user:${from + n}`).toString('base64url') : '';
        res.end(JSON.stringify({ ok: true, members: members.slice(from, from + n), cache_ts: 1764547200, response_metadata: { next_cursor: next } }));
        return;
      }
      case '/api/search': {
        const page = Number(q('page') ?? 1);
        const n = Number(q('limit') ?? 20);
        res.end(JSON.stringify({ resultCount: records.length, records: records.slice((page - 1) * n, page * n), status: 'OK' }));
        return;
      }
      case '/api/library/search': {
        const page = Number(q('page') ?? 1);
        const n = Number(q('limit') ?? 20);
        res.end(JSON.stringify({ resultCount: records.length, records: records.slice((page - 1) * n, page * n), status: 'OK' }));
        return;
      }
      case '/api/git/trees/abc123':
        res.end(JSON.stringify({ sha: 'abc123', url: 'https://example.test/trees/abc123', truncated: false, tree: [{ path: 'README.md', type: 'blob' }, { path: 'src', type: 'tree' }] }));
        return;
      case '/api/description':
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end('AY\t5\tPartnership\nOY\t16\tLimited company');
        return;
      case '/api/companies': {
        const page = Number(q('page') ?? 1);
        res.end(JSON.stringify({ totalResults: 12, companies: companyPages[page - 1] ?? [] }));
        return;
      }
      case '/api/repos/octo/hello':
        res.end(JSON.stringify({ id: 1296269, name: 'hello', full_name: 'octo/hello', forks_count: 9, stargazers_count: 80, open_issues_count: 0, topics: ['demo', 'example', 'test'] }));
        return;
      case '/api/vessels/230000001':
        res.end(JSON.stringify([{ mmsi: 230000001, name: 'VESSEL ONE' }]));
        return;
    }
    res.statusCode = 404;
    res.end('{"message":"not found"}');
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: (server.address() as { port: number }).port, seen })));
}

/**
 * List detection and truncation on responses shaped like real APIs (robustness run, 0.6.7): one list rule (schema
 * first, a conservative value fallback), every cut signalled, page-number paging past page 2.
 */
describe('contract 2: list shapes and cuts (real upstream)', () => {
  let s: RunningServer;
  let api: Awaited<ReturnType<typeof fakeUpstream>>;
  let live: ReturnType<typeof rawMcp>;
  let mock: ReturnType<typeof rawMcp>;

  beforeAll(async () => {
    api = await fakeUpstream();
    const dir = mkdtempSync(join(tmpdir(), 'nr-shapes-'));
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      `version: 1
settings: { codeMode: { enabled: true } }
servers:
  - slug: shapes
    name: Shapes
    spec: { path: ${SPEC} }
    exposure: { contract: 2 }
    environments:
      - slug: live
        kind: dev
        baseUrl: http://127.0.0.1:${api.port}/api
        allowHttp: true
        codeMode: true
        limits: { maxResponseBytes: 204800 }
      - { slug: mock, kind: dev, baseUrl: "mock:", codeMode: true }
`,
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    live = rawMcp(`${s.url}/mcp/shapes/live`, await keyFor(s, 'shapes', 'live', ['tools:read', 'code:run']), { headers: V2 });
    await live.initialize();
    mock = rawMcp(`${s.url}/mcp/shapes/mock`, await keyFor(s, 'shapes', 'mock', ['tools:read', 'code:run']), { headers: V2 });
    await mock.initialize();
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    api?.server.close();
  });

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await live.call(name, args)).result, name);

  it('P1-02: a FeatureCollection cut to the size budget says so: truncated with the count left out and one call for the rest', async () => {
    const env = await call('stations');
    expect(env.ok).toBe(true);
    const shown = env.data.features.length;
    expect(shown).toBeLessThan(800);
    expect(env.truncated).not.toBeNull();
    expect(env.truncated.items_omitted).toBe(800 - shown);
    expect(env.page).toMatchObject({ count: shown, total: 800, has_more: true });
    // R-09: the features shown are whole (items are cut anyway, so none loses its properties)
    expect(env.data.features[0]).toEqual(feature(1));
    expect(env.truncated.fields).toBeUndefined();
    // the rest: the cursor into the stored result, which serves the next features
    expect(env.truncated.next).toMatchObject({ tool: 'stations', args: { cursor: env.page.next_cursor } });
    const next = await call('stations', env.truncated.next.args);
    expect(next.ok).toBe(true);
    expect(next.data.features[0].id).toBe(feature(shown + 1).id);
  });

  it('P1-03: a FeatureCollection is a list: fields are per feature', async () => {
    const env = await call('stations', { fields: ['properties.name'] });
    expect(env.ok).toBe(true);
    expect(env.data.features).toHaveLength(800);
    expect(env.data.features[0]).toEqual({ properties: { name: 'station_1' } });
    expect(env.truncated).toBeNull();
    expect(env.hint ?? '').not.toMatch(/none of|not found/);
  });

  it('P1-03: a chat API {ok, members, response_metadata.next_cursor} pages with its cursor', async () => {
    const first = await call('users_list', { limit: 3 });
    expect(first.page).toMatchObject({ count: 3, has_more: true });
    expect(first.page.next_cursor).toEqual(expect.any(String));
    expect(first.hint ?? '').not.toMatch(/0 items|0 matches/);
    const ids: string[] = first.data.members.map((m: any) => m.id);
    let env = first;
    for (let i = 0; i < 5 && env.page.has_more; i++) {
      env = await call('users_list', { limit: 3, cursor: env.page.next_cursor });
      ids.push(...env.data.members.map((m: any) => m.id));
    }
    expect(ids).toEqual(['U1', 'U2', 'U3', 'U4', 'U5', 'U6', 'U7']);
    expect(env.page).toMatchObject({ has_more: false, next_cursor: null });
  });

  it('P1-03: a search API {resultCount, records, status} is a list: total, has_more, per-item fields', async () => {
    const env = await call('search_records', { lookfor: 'x', limit: 20, fields: ['title'] });
    expect(env.page).toMatchObject({ count: 20, total: 45, has_more: true });
    expect(env.data.records[0]).toEqual({ title: 'Record 1' });
    const p2 = await call('search_records', { lookfor: 'x', limit: 20, cursor: env.page.next_cursor });
    expect(p2.data.records[0].id).toBe('rec.21');
  });

  it('P1-03: a search whose schema also declares facets {resultCount, records, facets, status} is a list of its records', async () => {
    const env = await call('library_search', { lookfor: 'x', limit: 20, fields: ['title'] });
    expect(env.ok).toBe(true);
    expect(env.page).toMatchObject({ count: 20, total: 45, has_more: true });
    expect(env.data.records[0]).toEqual({ title: 'Record 1' });
    const p2 = await call('library_search', { lookfor: 'x', limit: 20, cursor: env.page.next_cursor });
    expect(p2.data.records[0].id).toBe('rec.21');
    const script = await call('run_script', { code: 'items = shapes.library_search.pages(lookfor="x", limit=20, max_items=45)\nreturn len(items)' });
    expect(script.data).toBe(45);
  });

  it('P1-03: an object a URL names (GET …/{tree_sha}, no paging) is no list, though it has one array of objects', async () => {
    const env = await call('git_get_tree', { tree_sha: 'abc123' });
    expect(env.ok).toBe(true);
    expect(env.page).toBeNull();
    expect(env.data).toMatchObject({ sha: 'abc123', tree: [{ path: 'README.md' }, { path: 'src' }] });
  });

  it('P1-18: a text/plain answer reads as {text} on the mock as on the live API (the mock gave {})', async () => {
    const real = await call('get_description', { code: 'AY' });
    expect(real.data).toEqual({ text: 'AY\t5\tPartnership\nOY\t16\tLimited company' });
    const fake = assertEnvelope((await mock.call('get_description', { code: 'AY' })).result, 'get_description');
    expect(fake.ok).toBe(true);
    expect(Object.keys(fake.data)).toEqual(['text']);
    expect(fake.data.text).toEqual(expect.stringMatching(/\w+ \w+/));
  });

  it('P1-06: a repository with *_count keys and one array (topics) is an object, not a list of topics', async () => {
    const env = await call('repos_get', { owner: 'octo', repo: 'hello' });
    expect(env.ok).toBe(true);
    expect(env.page).toBeNull();
    expect(env.hint ?? '').not.toMatch(/0 items/);
    expect(env.data).toMatchObject({ name: 'hello', topics: ['demo', 'example', 'test'] });
  });

  it('P1-07: page-number paging without a page size reads past page 2 when the pages differ in length', async () => {
    const counts: number[] = [];
    let env = await call('get_companies', { name: 'co' });
    counts.push(env.page.count);
    for (let i = 0; i < 5 && env.page.has_more; i++) {
      env = await call('get_companies', { name: 'co', cursor: env.page.next_cursor });
      counts.push(env.page.count);
    }
    expect(counts).toEqual([3, 4, 5]);
    expect(env.page).toMatchObject({ has_more: false, next_cursor: null });
  });

  it('P1-11: a response over maxResponseBytes says how to narrow it', async () => {
    const env = await call('traffic_messages', { situation_type: ['ROAD_WORK', 'ACCIDENT'] });
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe('too_large');
    expect(env.error.message).toMatch(/204800-byte limit/);
    expect(env.error.message).toMatch(/inactive_hours/);
    expect(env.error.next).toEqual([{ tool: 'traffic_messages', args: { situation_type: ['ROAD_WORK'] } }]);
    // R-07: the size limit is the gateway's decision, not an upstream failure
    await s.services.auditStore.flush();
    const row = await s.services.dbs.audit.db.selectFrom('audit_log').select(['status', 'error_code']).where('tool_name', '=', 'traffic_messages').orderBy('ts', 'desc').executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'limit_exceeded', error_code: 'response_too_large' });
  });

  it('P1-21: an array where the schema says object: the fields hint names the item fields (never "Fields: .")', async () => {
    const env = await call('find_vessel_details', { mmsi: 230000001, fields: ['callSign'] });
    expect(env.ok).toBe(true);
    expect(env.hint).toMatch(/callSign/);
    expect(env.hint).toMatch(/Fields: mmsi, name\./);
    expect(env.hint).not.toMatch(/Fields: \./);
  });

  it('P1-13: .pages(max_items=N) reads only the pages it needs, and the stop note counts one walk', async () => {
    const before = api.seen.filter((x) => x.startsWith('/api/search')).length;
    const env = await call('run_script', { code: 'items = shapes.search_records.pages(lookfor="x", limit=3, max_items=9)\nreturn len(items)' });
    expect(env.ok, JSON.stringify(env.error)).toBe(true);
    expect(env.data).toBe(9);
    expect(api.seen.filter((x) => x.startsWith('/api/search')).length - before).toBe(3);
    expect(env.hint).toMatch(/stopped after 9 items/);
  });
});
