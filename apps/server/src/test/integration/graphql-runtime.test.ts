import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchema, graphql } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const V2 = { 'x-neurouter-contract': '2' };
type Env = Record<string, any>;

/** Declares @defer/@stream (as Hot Chocolate and Apollo servers do), pages with skip/take and Relay, nests lists. */
const DIRECTIVES = `directive @defer(label: String, if: Boolean! = true) on FRAGMENT_SPREAD | INLINE_FRAGMENT
directive @stream(label: String, if: Boolean! = true, initialCount: Int! = 0) on FIELD
`;
const TYPES = `type Query {
  "List stations."
  stations(skip: Int, take: Int): [Station!]!
  "List users."
  users(first: Int, after: String): UserConnection!
  "List issues."
  issues(first: Int, after: String): IssueConnection!
}
type IssueConnection { edges: [IssueEdge!]! nodes: [Issue!]! pageInfo: PageInfo! }
type IssueEdge { cursor: String! node: Issue! }
type Issue { id: ID! identifier: String! title: String! }
type Station { code: String! name: String! location: Location rows: [Row!]! }
type Location { lat: Float lon: Float }
type Row { time: String! train: Int! }
type UserConnection { edges: [UserEdge!]! pageInfo: PageInfo! totalCount: Int! }
type UserEdge { cursor: String! node: User! }
type User { id: ID! name: String! }
type PageInfo { hasNextPage: Boolean! endCursor: String }
`;

const STATIONS = Array.from({ length: 12 }, (_, i) => ({ code: `S${String(i).padStart(2, '0')}`, name: `Station ${i}`, location: { lat: 60 + i / 10, lon: 24 }, rows: [{ time: '10:00', train: i }] }));
const USERS = Array.from({ length: 7 }, (_, i) => ({ id: String(i), name: `User ${i}` }));
const ISSUES = Array.from({ length: 5 }, (_, i) => ({ id: `i${i}`, identifier: `PRS-${i + 1}`, title: `Issue ${i + 1}` }));

/**
 * GraphQL at runtime (P1-01, P1-08, P1-09): the mock of a schema that declares @defer answers; a failure inside
 * Neurouter is an internal error, not "the API is unreachable"; skip/take and Relay first/after page; `fields`
 * changes the query sent upstream.
 */
describe('GraphQL runtime: @defer schemas, paging, fields', () => {
  let s: RunningServer;
  let api: Server;
  let dir: string;
  let mock: ReturnType<typeof rawMcp>;
  let live: ReturnType<typeof rawMcp>;
  const queries: string[] = [];

  beforeAll(async () => {
    // the upstream itself: graphql-js over the same types (without the directives, which it would refuse)
    const schema = buildSchema(TYPES);
    const rootValue = {
      stations: ({ skip = 0, take }: { skip?: number; take?: number }) => STATIONS.slice(skip, take === undefined ? undefined : skip + take),
      users: ({ first = 10, after }: { first?: number; after?: string }) => {
        const from = after ? Number(after.slice(1)) + 1 : 0;
        const page = USERS.slice(from, from + first);
        return { edges: page.map((u, i) => ({ cursor: `c${from + i}`, node: u })), pageInfo: { hasNextPage: from + first < USERS.length, endCursor: page.length ? `c${from + page.length - 1}` : null }, totalCount: USERS.length };
      },
      issues: ({ first = 50, after }: { first?: number; after?: string }) => {
        const from = after ? Number(after.slice(1)) + 1 : 0;
        const page = ISSUES.slice(from, from + first);
        return { nodes: page, edges: page.map((n, i) => ({ cursor: `c${from + i}`, node: n })), pageInfo: { hasNextPage: from + first < ISSUES.length, endCursor: page.length ? `c${from + page.length - 1}` : null } };
      },
    };
    api = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { query: string; variables?: Record<string, unknown> };
        queries.push(body.query);
        void graphql({ schema, source: body.query, rootValue, ...(body.variables ? { variableValues: body.variables } : {}) }).then((r) => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(r));
        });
      });
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    const port = (api.address() as { port: number }).port;
    dir = mkdtempSync(join(tmpdir(), 'nr-gql-runtime-'));
    writeFileSync(join(dir, 'schema.graphql'), DIRECTIVES + TYPES);
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      [
        'version: 1',
        'servers:',
        '  - slug: rail',
        '    name: Rail',
        `    spec: { path: ${JSON.stringify(join(dir, 'schema.graphql'))}, format: graphql-sdl }`,
        '    exposure: { contract: 2 }',
        '    environments:',
        '      - { slug: mock, kind: dev, baseUrl: "mock:" }',
        `      - { slug: live, kind: dev, baseUrl: "http://127.0.0.1:${port}/graphql", allowHttp: true }`,
        // client-credentials environments whose token endpoint fails in each way (see upstreamFetch below)
        ...['reset', 'abort', 'bad'].map((k) => `      - { slug: cc-${k}, kind: dev, baseUrl: "https://api.test/graphql", auth: { type: oauth_client_credentials, oauth_client_credentials: { tokenUrl: "https://auth.test/${k}", clientId: app, clientSecret: "env:NR_GQL_RUNTIME_CC_SECRET" } } }`),
      ].join('\n'),
    );
    process.env.NR_GQL_RUNTIME_CC_SECRET = 'cc-secret';
    // the upstream fetch: token endpoints fail (connection reset, abort, 400); everything else goes to the network
    const upstreamFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === 'https://auth.test/reset') throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
      if (url === 'https://auth.test/abort') throw new DOMException('This operation was aborted', 'AbortError');
      if (url === 'https://auth.test/bad') return new Response(JSON.stringify({ error: 'invalid_client' }), { status: 400, headers: { 'content-type': 'application/json' } });
      return fetch(input, init);
    };
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), NEUROUTER_EXECUTOR_MODE: 'off', UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' }, undefined, { upstreamFetch });
    mock = rawMcp(`${s.url}/mcp/rail/mock`, await keyFor(s, 'rail', 'mock', ['tools:read']), { headers: V2 });
    await mock.initialize();
    live = rawMcp(`${s.url}/mcp/rail/live`, await keyFor(s, 'rail', 'live', ['tools:read']), { headers: V2 });
    await live.initialize();
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    api?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (c: ReturnType<typeof rawMcp>, name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name);
  const items = (d: any): any[] => (Array.isArray(d) ? d : (Object.values(d).find(Array.isArray) as any[]));
  /** Follows next_cursor to the last page; returns every page. */
  const walk = async (c: ReturnType<typeof rawMcp>, name: string, args: Record<string, unknown>) => {
    const pages: Env[] = [];
    let env = await call(c, name, args);
    for (let i = 0; i < 10; i++) {
      expect(env.ok, JSON.stringify(env.error)).toBe(true);
      pages.push(env);
      if (!env.page.has_more) break;
      env = await call(c, name, { ...args, cursor: env.page.next_cursor });
    }
    return pages;
  };

  it('the mock answers on a schema that declares @defer/@stream, and pages skip/take to the end', async () => {
    const first = await call(mock, 'stations', { limit: 5 });
    expect(first.ok, JSON.stringify(first.error)).toBe(true);
    expect(first.page).toMatchObject({ count: 5, has_more: true });
    const pages = await walk(mock, 'stations', { limit: 5 });
    expect(pages.map((p) => p.page.count)).toEqual([5, 5, 2]);
    expect(pages.at(-1)!.page).toMatchObject({ has_more: false, next_cursor: null });
  });

  it('an exception inside Neurouter (here the mock) is an internal error, never "the API is unreachable"', async () => {
    const m = s.services.mock as { handle: (...a: unknown[]) => Promise<unknown> };
    const original = m.handle;
    m.handle = () => Promise.reject(new Error('mock exploded'));
    try {
      const env = await call(mock, 'stations', { limit: 2 });
      expect(env.ok).toBe(false);
      expect(env.error.code).toBe('unavailable');
      expect(env.error.message).toContain('Neurouter failed while calling the mock of stations (an internal error, not the API): mock exploded');
      expect(JSON.stringify(env)).not.toMatch(/unreachable|transport/);
    } finally {
      m.handle = original;
    }
  });

  it('token endpoint failures: a reset connection or an abort is a transport error to retry; a 400 is an auth error', async () => {
    for (const k of ['reset', 'abort']) {
      const c = rawMcp(`${s.url}/mcp/rail/cc-${k}`, await keyFor(s, 'rail', `cc-${k}`, ['tools:read']), { headers: V2 });
      await c.initialize();
      const env = await call(c, 'stations', { limit: 2 });
      expect(env.ok).toBe(false);
      expect(env.error, k).toMatchObject({ code: 'upstream_error', retry: 'yes', message: 'The API is unreachable (transport).' });
    }
    const c = rawMcp(`${s.url}/mcp/rail/cc-bad`, await keyFor(s, 'rail', 'cc-bad', ['tools:read']), { headers: V2 });
    await c.initialize();
    const env = await call(c, 'stations', { limit: 2 });
    expect(env.error).toMatchObject({ code: 'upstream_auth', retry: 'no' });
    expect(env.error.message).toContain('refused its client credentials (token endpoint answered 400 (invalid_client)); stations was not called');
  });

  it('live: limit maps to take, the cursor to skip; Relay first/after follows pageInfo.endCursor', async () => {
    const stations = await walk(live, 'stations', { limit: 5 });
    expect(stations.map((p) => items(p.data).map((x: any) => x.code)).flat()).toEqual(STATIONS.map((x) => x.code));
    expect(stations.map((p) => p.page.count)).toEqual([5, 5, 2]);
    const users = await walk(live, 'users', { limit: 3 });
    expect(users.map((p) => items(p.data).map((e: any) => e.node.id)).flat()).toEqual(USERS.map((u) => u.id));
    expect(users.at(-1)!.page).toMatchObject({ has_more: false });
  });

  it('Relay connections with edges and nodes (Linear-like): a list of nodes that pages, takes fields, and is sent once', async () => {
    queries.length = 0;
    const pages = await walk(live, 'issues', { limit: 2 });
    expect(pages.map((p) => p.page.count)).toEqual([2, 2, 1]);
    expect(pages.flatMap((p) => items(p.data).map((x: any) => x.identifier))).toEqual(ISSUES.map((x) => x.identifier));
    expect(Object.keys(pages[0]!.data)).not.toContain('edges');
    expect(queries[0]).toContain('nodes {');
    expect(queries[0]).not.toContain('edges');
    queries.length = 0;
    const narrowed = await call(live, 'issues', { limit: 2, fields: ['identifier'] });
    expect(narrowed.ok, JSON.stringify(narrowed.error)).toBe(true);
    expect(items(narrowed.data)).toEqual([{ identifier: 'PRS-1' }, { identifier: 'PRS-2' }]);
    expect(queries[0]).toMatch(/nodes \{\s+identifier\s+\}/);
    // the mock pages the connection to its end too
    const mockPages = await walk(mock, 'issues', { limit: 5 });
    expect(mockPages.map((p) => p.page.count)).toEqual([5, 5, 2]);
  });

  it('live: the default query leaves nested lists out; fields narrows the query sent upstream (and can reach a nested list)', async () => {
    queries.length = 0;
    const plain = await call(live, 'stations', { limit: 2 });
    expect(plain.ok).toBe(true);
    expect(queries[0]).not.toContain('rows');
    expect(queries[0]).toContain('location');
    expect(items(plain.data)[0]).not.toHaveProperty('rows');

    queries.length = 0;
    const narrowed = await call(live, 'stations', { limit: 2, fields: ['code', 'rows.time'] });
    expect(narrowed.ok, JSON.stringify(narrowed.error)).toBe(true);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/stations\(skip: \$skip, take: \$take\) \{\s+code\s+rows \{\s+time\s+\}\s+\}/);
    expect(queries[0]).not.toContain('name');
    expect(queries[0]).not.toContain('location');
    expect(items(narrowed.data)).toEqual([
      { code: 'S00', rows: [{ time: '10:00' }] },
      { code: 'S01', rows: [{ time: '10:00' }] },
    ]);

    // on the mock too: the narrowed query is the one executed
    const m = await call(mock, 'stations', { limit: 2, fields: ['code', 'rows.time'] });
    expect(m.ok, JSON.stringify(m.error)).toBe(true);
    expect(Object.keys(items(m.data)[0]).sort()).toEqual(['code', 'rows']);
  });
});
