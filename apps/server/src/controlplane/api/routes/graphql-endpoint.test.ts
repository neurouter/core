import { buildSchema, introspectionFromSchema } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createTestContext, type TestContext } from '../../../test/fakes/app-context.js';
import { injectFetch } from '../../../test/fakes/inject-fetch.js';
import { keyFor } from '../../../test/fakes/server.js';

/** A synthetic schema the size of a real business API: 120 queries, 240 mutations, nested inputs, enums, connections. */
function bigSchemaSdl(): string {
  const parts: string[] = ['enum Status { ACTIVE ARCHIVED DRAFT }', 'type PageInfo { hasNextPage: Boolean! endCursor: String }'];
  const q: string[] = [];
  const m: string[] = [];
  for (let i = 0; i < 120; i++) {
    parts.push(`"Entity ${i}" type Entity${i} { id: ID! name: String status: Status createdAt: String owner: Entity${(i + 1) % 120} tags: [String!] }`);
    parts.push(`type Entity${i}Edge { node: Entity${i} cursor: String! } type Entity${i}Connection { edges: [Entity${i}Edge!]! pageInfo: PageInfo! }`);
    parts.push(`input Entity${i}Input { name: String! status: Status meta: Meta${i}Input }`, `input Meta${i}Input { key: String! value: String }`);
    q.push(`"Get entity ${i}" entity${i}(id: ID!): Entity${i}`, `"List entities ${i}" entities${i}(first: Int, after: String): Entity${i}Connection!`);
    m.push(`"Create entity ${i}" createEntity${i}(input: Entity${i}Input!): Entity${i}`, `deleteEntity${i}(id: ID!): Boolean`);
  }
  return `${parts.join('\n')}\ntype Query { ${q.join('\n')} }\ntype Mutation { ${m.join('\n')} }`;
}

const INTROSPECTION = JSON.stringify({ data: introspectionFromSchema(buildSchema(bigSchemaSdl())) });

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

describe('console GraphQL endpoint import (specs.preview { graphqlEndpoint })', () => {
  let t: TestContext;
  const seen: Seen[] = [];
  /** Tool calls to the real upstream (environments other than mock). */
  const upstream: Seen[] = [];
  beforeAll(async () => {
    const fake = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const url = String(input);
      seen.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers), body: String(init.body ?? '') });
      if (url.startsWith('https://down.test')) throw new Error('getaddrinfo ENOTFOUND down.test');
      if (url.startsWith('https://blocked.test')) throw new Error('Blocked: blocked.test resolves to a forbidden address');
      if (url.startsWith('https://locked.test')) return new Response('{"errors":[{"message":"GraphQL introspection is not allowed"}]}', { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.startsWith('https://auth.test')) {
        if (new Headers(init.headers).get('authorization') !== 'Bearer t0ken') return new Response('{"errors":[{"message":"unauthorized"}]}', { status: 401 });
      }
      // some servers answer 406 unless the Accept list has a wildcard (seen in production)
      if (url.startsWith('https://strict.test') && !new Headers(init.headers).get('accept')?.includes('*/*')) return new Response('{"errors":[{"message":"406 Unsupported API version"}]}', { status: 406 });
      if (url.startsWith('https://gone.test')) return new Response('{"errors":[{"message":"no such route"}]}', { status: 404 });
      if (url.startsWith('https://html.test')) return new Response('<html>hi</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      return new Response(INTROSPECTION, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    process.env.GQL_TOKEN = 'Bearer t0ken'; // env:NAME references read the process env (like upstream credentials)
    const up = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      upstream.push({ url: String(input), method: init.method ?? 'GET', headers: new Headers(init.headers), body: String(init.body ?? '') });
      // a server that only answers on its endpoint path (like a GraphQL route on a larger app)
      if (String(input).startsWith('https://route.test') && new URL(String(input)).pathname !== '/api/graphql') return new Response('{"message":"Route not found"}', { status: 404, headers: { 'content-type': 'application/json' } });
      if (String(input).startsWith('https://nopost.test')) return new Response('', { status: 405 });
      if (String(input).startsWith('https://locked-gql.test')) return new Response('{"errors":[{"message":"unauthorized"}]}', { status: 401, headers: { 'content-type': 'application/json' } });
      return new Response('{"data":{"entity0":{"id":"1","name":"one"}}}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    t = await createTestContext({}, { outboundFetch: fake as never, upstreamFetch: up as never });
  }, 60_000);
  afterAll(async () => {
    delete process.env.GQL_TOKEN;
    await t?.close();
  });

  // a large schema compiles after the 202 (P1-22): wait for it, as the wizard does by polling
  const preview = async (source: Record<string, unknown>) => {
    const r = await t.as(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source } });
    await t.s.services.jobs.idle();
    return r;
  };

  it('introspects with one POST, compiles the schema and creates a server with a mock environment', async () => {
    const r = await preview({ graphqlEndpoint: 'https://api.example.test/graphql' });
    expect(r.statusCode).toBe(202);
    const call = seen.at(-1)!;
    expect(call).toMatchObject({ url: 'https://api.example.test/graphql', method: 'POST' });
    expect(JSON.parse(call.body).query).toContain('__schema');
    const p = await t.json(t.admin, { url: `/api/spec-previews/${JSON.parse(r.body).previewId}` }, 200);
    expect(p).toMatchObject({ status: 'ready', kind: 'graphql', format: 'graphql-introspection', operationCount: 480, counts: { tools: 480, writeTools: 240 } });
    expect(p.name).toBe('api.example.test GraphQL');
    expect(p.slug).toBe('api-example-test-graphql');
    expect(p.diagnostics.filter((d: { severity: string }) => d.severity === 'error')).toEqual([]);
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId: p.id, slug: 'gql-big', name: 'Big GraphQL' } }, 201);
    expect(created).toMatchObject({ kind: 'graphql', specFormat: 'graphql-introspection', visibleToolCount: 480 });
    expect(created.environments.map((e: { slug: string }) => e.slug)).toEqual(['mock']);
    expect(created.specSource.url).toBe('https://api.example.test/graphql');
  });

  const draftOf = async (r: { body: string }) => {
    await t.s.services.jobs.idle();
    return t.json(t.admin, { url: `/api/spec-previews/${JSON.parse(r.body).previewId}` }, 200);
  };
  const callTool = async (server: string, env: string, name: string, args: Record<string, unknown>) => {
    const token = await keyFor(t.s, server, env, ['tools:read']);
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://console.test/mcp/${server}/${env}`), { fetch: injectFetch(t.s.app) as never, requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      // 480 tools: the server lists the discovery tools, so go through call_tool
      return await client.callTool({ name: 'call_tool', arguments: { name, arguments: args } });
    } finally {
      await client.close();
    }
  };

  it('the preview suggests the endpoint as the environment: origin as base URL, its path as the GraphQL endpointPath', async () => {
    const p = await draftOf(await preview({ graphqlEndpoint: 'https://api.example.test/api/graphql' }));
    expect(p.environmentHint).toEqual({ source: 'graphql_endpoint', baseUrl: 'https://api.example.test', endpointPath: '/api/graphql', auth: null });
    // the wizard's environment step sends what it prefilled from the hint
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId: p.id, slug: 'gql-path', name: 'Path GraphQL', environments: [{ slug: 'dev', kind: 'dev', baseUrl: p.environmentHint.baseUrl, auth: { type: 'none' } }] } }, 201);
    expect(created.environments.map((e: { slug: string }) => e.slug).sort()).toEqual(['dev', 'mock']);
    const row = await t.s.services.dbs.main.db.selectFrom('servers').select(['spec_source']).where('id', '=', created.id).executeTakeFirstOrThrow();
    expect(JSON.parse(String(row.spec_source))).toMatchObject({ graphqlEndpoint: 'https://api.example.test/api/graphql', graphql: { endpointPath: '/api/graphql' } });
    // a tool call on dev goes to the endpoint the schema came from, not <origin>/graphql
    const r = await callTool('gql-path', 'dev', 'entity0', { id: '1' });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(upstream.at(-1)).toMatchObject({ url: 'https://api.example.test/api/graphql', method: 'POST' });
    // and the mock answers on the same path
    const m = await callTool('gql-path', 'mock', 'entity0', { id: '1' });
    expect(m.isError, JSON.stringify(m.content)).toBeFalsy();
  });

  it('a base URL that is already the full endpoint is not given the endpoint path twice, and Test connection probes the URL calls use', async () => {
    const p = await draftOf(await preview({ graphqlEndpoint: 'https://route.test/api/graphql' }));
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId: p.id, slug: 'gql-full', name: 'Full URL GraphQL', environments: [{ slug: 'next', kind: 'dev', baseUrl: 'https://route.test/api/graphql', auth: { type: 'none' } }] } }, 201);
    const r = await callTool('gql-full', 'next', 'entity0', { id: '1' });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(upstream.at(-1)).toMatchObject({ url: 'https://route.test/api/graphql', method: 'POST' });
    const next = created.environments.find((e: { slug: string }) => e.slug === 'next');
    const ok = await t.json(t.admin, { method: 'POST', url: `/api/environments/${next.id}/test`, payload: {} });
    expect(ok).toMatchObject({ ok: true, status: 200 });
    expect(upstream.at(-1)).toMatchObject({ url: 'https://route.test/api/graphql', method: 'POST' });
    // a base URL that sends calls to a path with no GraphQL route fails the test, and says where calls go
    const bad = await t.json(t.admin, { method: 'POST', url: `/api/servers/${created.id}/environments`, payload: { slug: 'wrong', kind: 'dev', baseUrl: 'https://route.test/v2', auth: { type: 'none' } } }, 201);
    const fail = await t.json(t.admin, { method: 'POST', url: `/api/environments/${bad.id}/test`, payload: {} });
    expect(fail).toMatchObject({ ok: false, status: 404 });
    expect(fail.detail).toContain('https://route.test/v2/api/graphql');
  });

  it('Test connection on GraphQL: the unsaved base URL is probed at its call URL, 404/405 fail naming it, 401 is reachable without rejecting the credential', async () => {
    const p = await draftOf(await preview({ graphqlEndpoint: 'https://route.test/api/graphql' }));
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId: p.id, slug: 'gql-probe', name: 'Probe GraphQL', environments: [{ slug: 'dev', kind: 'dev', baseUrl: 'https://route.test/v2', auth: { type: 'none' } }] } }, 201);
    const dev = created.environments.find((e: { slug: string }) => e.slug === 'dev');
    const test = (baseUrl?: string) => t.json(t.admin, { method: 'POST', url: `/api/environments/${dev.id}/test`, payload: baseUrl ? { baseUrl } : {} }, 200);
    // the saved base URL posts to /v2/api/graphql: no route there
    const saved = await test();
    expect(saved).toMatchObject({ ok: false, status: 404 });
    expect(saved.detail).toContain('POST { __typename } to https://route.test/v2/api/graphql answered 404');
    // the form's unsaved full-endpoint URL: probed as is (no doubled path), OK
    const draft = await test('https://route.test/api/graphql');
    expect(draft).toMatchObject({ ok: true, status: 200 });
    expect(draft.detail).toContain('https://route.test/api/graphql answered 200');
    expect(upstream.at(-1)).toMatchObject({ url: 'https://route.test/api/graphql', method: 'POST' });
    expect(JSON.parse(upstream.at(-1)!.body)).toEqual({ query: '{ __typename }' });
    const nopost = await test('https://nopost.test');
    expect(nopost).toMatchObject({ ok: false, status: 405 });
    expect(nopost.detail).toContain('no GraphQL endpoint at https://nopost.test/api/graphql');
    const locked = await test('https://locked-gql.test');
    expect(locked).toMatchObject({ ok: true, status: 401 });
    expect(locked.credential).not.toBe('rejected');
    // the saved environment is unchanged
    const env = await t.json(t.admin, { url: `/api/servers/${created.id}/environments` }, 200);
    expect(JSON.stringify(env)).toContain('https://route.test/v2');
  });

  it('an explicit graphql.endpointPath wins over the endpoint URL path', async () => {
    const r = await t.as(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { graphqlEndpoint: 'https://api.example.test/api/graphql' }, graphql: { endpointPath: '/v1/gql' } } });
    const p = await draftOf(r);
    expect(p.environmentHint).toMatchObject({ baseUrl: 'https://api.example.test', endpointPath: '/v1/gql' });
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId: p.id, slug: 'gql-explicit', name: 'Explicit GraphQL' } }, 201);
    const row = await t.s.services.dbs.main.db.selectFrom('servers').select(['spec_source']).where('id', '=', created.id).executeTakeFirstOrThrow();
    expect(JSON.parse(String(row.spec_source)).graphql).toEqual({ endpointPath: '/v1/gql' });
  });

  it('the preview suggests the introspection header as the environment credential (references only, never a literal value)', async () => {
    const ref = await draftOf(await preview({ graphqlEndpoint: 'https://auth.test/v2/graphql', headerRef: { name: 'Authorization', secretRef: 'env:GQL_TOKEN' } }));
    expect(ref.environmentHint).toEqual({ source: 'graphql_endpoint', baseUrl: 'https://auth.test', endpointPath: '/v2/graphql', auth: { type: 'header', headerName: 'Authorization', secretRef: 'env:GQL_TOKEN' } });
    const bearer = await draftOf(await preview({ graphqlEndpoint: 'https://auth.test/graphql', headers: [{ name: 'Authorization', value: 'Bearer t0ken' }] }));
    expect(bearer.environmentHint.auth).toEqual({ type: 'bearer', headerName: 'Authorization', secretRef: null });
    const key = await draftOf(await preview({ graphqlEndpoint: 'https://api.example.test/graphql', headers: [{ name: 'X-Api-Key', value: 'k3y' }] }));
    expect(key.environmentHint.auth).toEqual({ type: 'header', headerName: 'X-Api-Key', secretRef: null });
    expect(JSON.stringify([bearer, key])).not.toMatch(/t0ken|k3y/);
  });

  it('sends an Accept list servers that answer 406 to plain application/json accept', async () => {
    expect((await preview({ graphqlEndpoint: 'https://strict.test/graphql' })).statusCode).toBe(202);
  });

  it('sends one-off headers with the introspection request and never stores them', async () => {
    const r = await preview({ graphqlEndpoint: 'https://auth.test/graphql', headers: [{ name: 'Authorization', value: 'Bearer t0ken' }] });
    expect(r.statusCode).toBe(202);
    expect(seen.at(-1)!.headers.get('authorization')).toBe('Bearer t0ken');
    const p = await t.json(t.admin, { url: `/api/spec-previews/${JSON.parse(r.body).previewId}` }, 200);
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId: p.id, slug: 'gql-auth', name: 'Auth GraphQL' } }, 201);
    const db = t.s.services.dbs.main.db;
    const row = await db.selectFrom('servers').select(['spec_source']).where('id', '=', created.id).executeTakeFirstOrThrow();
    const previews = await db.selectFrom('spec_previews').select(['state']).execute();
    const revs = await db.selectFrom('spec_revisions').select(['source_url']).where('server_id', '=', created.id).execute();
    expect(JSON.stringify([row, previews, revs])).not.toContain('t0ken');
    expect(JSON.parse(String(row.spec_source))).toMatchObject({ graphqlEndpoint: 'https://auth.test/graphql', format: 'graphql-introspection' });
  });

  it('a headerRef (env:NAME) is resolved on the server and kept for re-imports, which introspect again', async () => {
    const r = await preview({ graphqlEndpoint: 'https://auth.test/v2/graphql', headerRef: { name: 'Authorization', secretRef: 'env:GQL_TOKEN' } });
    expect(r.statusCode).toBe(202);
    const p = await t.json(t.admin, { url: `/api/spec-previews/${JSON.parse(r.body).previewId}` }, 200);
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId: p.id, slug: 'gql-ref', name: 'Ref GraphQL' } }, 201);
    const before = seen.length;
    const re = await t.as(t.admin, { method: 'POST', url: `/api/servers/${created.id}/specs`, payload: {} });
    expect(re.statusCode).toBe(202);
    expect(seen.length).toBe(before + 1);
    expect(seen.at(-1)).toMatchObject({ url: 'https://auth.test/v2/graphql', method: 'POST' });
    expect(seen.at(-1)!.headers.get('authorization')).toBe('Bearer t0ken');
    const bad = await preview({ graphqlEndpoint: 'https://auth.test/graphql', headerRef: { name: 'Authorization', secretRef: 'secret:tok' } });
    expect(bad.statusCode).toBe(422);
  });

  it.each([
    ['https://down.test/graphql', 'unreachable'],
    ['https://blocked.test/graphql', 'blocked_host'],
    ['https://locked.test/graphql', 'introspection_disabled'],
    ['https://auth.test/graphql', 'unauthorized'],
    ['https://html.test/graphql', 'not_graphql'],
    ['https://gone.test/graphql', 'upstream_status'],
  ])('%s → 502 spec_fetch_failed (%s) and nothing is stored', async (url, reason) => {
    const n = (await t.s.services.dbs.main.db.selectFrom('spec_previews').select('id').execute()).length;
    const r = await preview({ graphqlEndpoint: url });
    expect(r.statusCode).toBe(502);
    expect(JSON.parse(r.body)).toMatchObject({ code: 'spec_fetch_failed', reason });
    expect((await t.s.services.dbs.main.db.selectFrom('spec_previews').select('id').execute()).length).toBe(n);
  });
});
