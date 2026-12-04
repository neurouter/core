import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const V2 = { 'x-neurouter-contract': '2' };
type Env = Record<string, any>;
const json = (schema: unknown) => ({ description: 'ok', content: { 'application/json': { schema } } });

/**
 * Shapes of real APIs (Asana, Twilio) against an upstream on 127.0.0.1 that behaves like them, and against the mock:
 * Asana's `offset` is an opaque token from `next_page.offset` (a computed item count is rejected), single objects
 * come as `{data: {…}}`; Twilio declares `DateSent`, `DateSent<`, `DateSent>` as three parameters and puts `.json`
 * after the id in its paths.
 */
describe('Phase 1b: Asana and Twilio shapes, live and mock', () => {
  let s: RunningServer;
  let api: Server;
  const hits: string[] = [];
  let base = '';
  let live: ReturnType<typeof rawMcp>;
  let mock: ReturnType<typeof rawMcp>;
  const SECTIONS = ['Backlog', 'Doing', 'Review', 'Done', 'Archive'].map((name, i) => ({ gid: String(1200 + i), name, resource_type: 'section' }));
  const token = (n: number) => Buffer.from(JSON.stringify({ at: n, sig: 'x' })).toString('base64url');

  beforeAll(async () => {
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      const u = new URL(req.url ?? '/', 'http://x');
      hits.push(`${req.method} ${u.pathname}${u.search}`);
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/api/1.0/projects/9001/sections') {
        const limit = Number(u.searchParams.get('limit') ?? 100);
        const raw = u.searchParams.get('offset');
        let at = 0;
        if (raw !== null) {
          try {
            at = (JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at: number }).at;
            if (!Number.isInteger(at)) throw new Error('bad');
          } catch {
            res.statusCode = 400;
            return res.end(JSON.stringify({ errors: [{ message: 'offset: Your pagination token is invalid.' }] }));
          }
        }
        const data = SECTIONS.slice(at, at + limit);
        const next = at + limit < SECTIONS.length ? { offset: token(at + limit), path: `/projects/9001/sections?limit=${limit}&offset=${token(at + limit)}`, uri: `${base}/api/1.0/projects/9001/sections?limit=${limit}&offset=${token(at + limit)}` } : null;
        return res.end(JSON.stringify({ data, next_page: next }));
      }
      if (u.pathname === '/api/1.0/users/me') return res.end(JSON.stringify({ data: { gid: '77', name: 'Ada', email: 'ada@example.com', resource_type: 'user' } }));
      if (u.pathname === '/2010-04-01/Accounts/AC1/Messages.json') return res.end(JSON.stringify({ messages: [], next_page_uri: null }));
      res.statusCode = 404;
      res.end('{"message":"not found"}');
    };
    api = createServer(handler);
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
    const dir = mkdtempSync(join(tmpdir(), 'nr-p1b-'));
    const nextPage = { type: 'object', nullable: true, properties: { offset: { type: 'string' }, path: { type: 'string' }, uri: { type: 'string' } } };
    const spec = {
      openapi: '3.0.3',
      info: { title: 'Shapes', version: '1' },
      paths: {
        '/api/1.0/projects/{project_gid}/sections': {
          parameters: [{ name: 'project_gid', in: 'path', required: true, schema: { type: 'string' }, example: '1331' }],
          get: {
            operationId: 'getSectionsForProject',
            summary: 'Get sections in a project',
            parameters: [
              { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
              { name: 'offset', in: 'query', schema: { type: 'string' }, example: 'eyJ0eXAiOJiKV1iQLCJhbGciOiJIUzI1NiJ9' },
            ],
            responses: { '200': json({ type: 'object', properties: { data: { type: 'array', items: { type: 'object', properties: { gid: { type: 'string' }, name: { type: 'string' }, resource_type: { type: 'string' } } } }, next_page: nextPage } }) },
          },
        },
        '/api/1.0/users/{user_gid}': {
          parameters: [{ name: 'user_gid', in: 'path', required: true, schema: { type: 'string' } }],
          get: { operationId: 'getUser', summary: 'Get a user', responses: { '200': json({ type: 'object', properties: { data: { type: 'object', properties: { gid: { type: 'string' }, name: { type: 'string' }, email: { type: 'string' } } } } }) } },
        },
        '/2010-04-01/Accounts/{AccountSid}/Messages.json': {
          parameters: [{ name: 'AccountSid', in: 'path', required: true, schema: { type: 'string' } }],
          get: {
            operationId: 'ListMessage',
            summary: 'List messages',
            parameters: ['DateSent', 'DateSent<', 'DateSent>'].map((name) => ({ name, in: 'query', schema: { type: 'string', format: 'date-time' }, example: '2008-01-02' })),
            responses: { '200': json({ type: 'object', properties: { messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } }, next_page_uri: { type: 'string', nullable: true } } }) },
          },
        },
        '/2010-04-01/Accounts/{AccountSid}/Messages/{Sid}.json': {
          parameters: [
            { name: 'AccountSid', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'Sid', in: 'path', required: true, schema: { type: 'string' } },
          ],
          get: { operationId: 'FetchMessage', summary: 'Fetch a message', responses: { '200': json({ $ref: '#/components/schemas/Message' }) } },
        },
      },
      components: { schemas: { Message: { type: 'object', properties: { sid: { type: 'string' }, body: { type: 'string' } } } } },
    };
    writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec));
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      `version: 1
settings: { codeMode: { enabled: true } }
servers:
  - slug: shapes
    name: Shapes
    spec: { path: ${join(dir, 'spec.json')} }
    exposure: { contract: 2 }
    environments:
      - slug: mock
        kind: dev
        baseUrl: "mock:"
        codeMode: true
      - slug: live
        kind: dev
        baseUrl: ${base}
        allowHttp: true
        codeMode: true
`,
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    live = rawMcp(`${s.url}/mcp/shapes/live`, await keyFor(s, 'shapes', 'live', ['tools:read', 'code:run']), { headers: V2 });
    mock = rawMcp(`${s.url}/mcp/shapes/mock`, await keyFor(s, 'shapes', 'mock', ['tools:read', 'code:run']), { headers: V2 });
    await live.initialize();
    await mock.initialize();
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    api?.close();
  });

  const call = async (c: ReturnType<typeof rawMcp>, name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name);

  it('P1b-01: Asana pages 2 and 3 follow next_page.offset (the token, never an item count); next_page: null ends', async () => {
    hits.length = 0;
    const gids: string[] = [];
    let env = await call(live, 'get_sections_for_project', { project_gid: '9001', limit: 2 });
    for (let i = 0; i < 10; i++) {
      expect(env.ok, JSON.stringify(env.error)).toBe(true);
      gids.push(...env.data.data.map((x: { gid: string }) => x.gid));
      if (!env.page.has_more) break;
      env = await call(live, 'get_sections_for_project', { project_gid: '9001', limit: 2, cursor: env.page.next_cursor });
    }
    expect(gids).toEqual(SECTIONS.map((x) => x.gid));
    expect(hits).toEqual([
      'GET /api/1.0/projects/9001/sections?limit=2',
      `GET /api/1.0/projects/9001/sections?limit=2&offset=${token(2)}`,
      `GET /api/1.0/projects/9001/sections?limit=2&offset=${token(4)}`,
    ]);
    // a full last page with next_page: null has no next page
    const one = await call(live, 'get_sections_for_project', { project_gid: '9001', limit: 5 });
    expect(one.page).toMatchObject({ count: 5, has_more: false, next_cursor: null });
    // in a script, .pages() walks them all
    const run = await call(live, 'run_script', { code: 'return [s["gid"] for s in shapes.get_sections_for_project.pages(project_gid="9001", limit=2)]' });
    expect(run.ok, JSON.stringify(run.error)).toBe(true);
    expect(run.data).toEqual(SECTIONS.map((x) => x.gid));
  });

  it('P1b-06: a rejected page token: next is the caller\'s first page, not the spec example\'s id', async () => {
    const env = await call(live, 'get_sections_for_project', { project_gid: '9001', limit: 2, cursor: '2' });
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe('upstream_rejected');
    expect(env.error.upstream.detail).toContain('pagination token is invalid');
    expect(env.error.next).toEqual([{ tool: 'get_sections_for_project', args: { project_gid: '9001', limit: 2 } }]);
    expect(JSON.stringify(env.error)).not.toContain('1331');
  });

  it('P1b-01 on the mock: the same walk ends, and an item count where the token goes is rejected like the real API', async () => {
    const tokens: string[] = [];
    let env = await call(mock, 'get_sections_for_project', { project_gid: 'p1', limit: 20 });
    let n = 0;
    for (let i = 0; i < 20; i++) {
      expect(env.ok, JSON.stringify(env.error)).toBe(true);
      n += env.data.data.length;
      if (env.data.next_page) tokens.push(env.data.next_page.offset);
      if (!env.page.has_more) break;
      env = await call(mock, 'get_sections_for_project', { project_gid: 'p1', limit: 20, cursor: env.page.next_cursor });
    }
    expect(env.page.has_more).toBe(false);
    expect(n).toBeGreaterThan(20);
    for (const t of tokens) expect(t).not.toMatch(/^\d+$/);
    const bad = await call(mock, 'get_sections_for_project', { project_gid: 'p1', limit: 20, cursor: '20' });
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe('upstream_rejected');
    expect(bad.error.upstream.detail).toContain('pagination token is invalid');
  });

  it('P1b-09: fields apply to the object inside Asana\'s {data: {…}}', async () => {
    const env = await call(live, 'get_user', { user_gid: 'me', fields: ['gid', 'name'] });
    expect(env.ok, JSON.stringify(env.error)).toBe(true);
    expect(env.data).toEqual({ data: { gid: '77', name: 'Ada' } });
    expect(env.hint ?? '').not.toContain('none of');
  });

  it('P1b-03 + P1b-08: a Twilio date range goes out as DateSent< and DateSent> (not one value to all three), dates as YYYY-MM-DD', async () => {
    hits.length = 0;
    const env = await call(live, 'list_message', { account_sid: 'AC1', date_sent_after: '2026-11-01', date_sent_before: '2026-11-30' });
    expect(env.ok, JSON.stringify(env.error)).toBe(true);
    expect(hits).toHaveLength(1);
    const q = new URL(hits[0]!.slice(4), 'http://x').searchParams;
    expect([...q.entries()]).toEqual([
      ['DateSent<', '2026-11-30'],
      ['DateSent>', '2026-11-01'],
    ]);
  });

  it('P1b-05: the mock answers a fetch of `/Messages/{Sid}.json` (it was a 404)', async () => {
    const list = await call(mock, 'list_message', { account_sid: 'AC1' });
    expect(list.ok, JSON.stringify(list.error)).toBe(true);
    const sid = list.data.messages[0].sid as string;
    const one = await call(mock, 'fetch_message', { account_sid: 'AC1', sid });
    expect(one.ok, JSON.stringify(one.error)).toBe(true);
    expect(one.data.sid).toBe(sid);
  });
});
