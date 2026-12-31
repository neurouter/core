import { describe, expect, it } from 'vitest';
import { handleMockRequest } from './mock/handler.js';
import type { ToolDef } from '@neurouter/shared';
import { capGraphqlResult, capList, capMcpValue, faultTargets, mcpFaulted, MockFaults } from './mock/faults.js';
import type { GraphqlMockModel, MockOperation, OpenApiMockModel } from './mock/model.js';
import { MemoryMockStateStore, type MockNs } from './mock/store.js';
import { compileText, NOTES_SPEC } from './test/fixtures.js';

/** Stress-test faults (evals spec C6): one namespace only, and nothing changes without a plan. */
async function setup() {
  const model = (await compileText(NOTES_SPEC)).mockModel as OpenApiMockModel;
  const store = new MemoryMockStateStore();
  const ns = (name: string): MockNs => ({ tenantId: 't', environmentId: 'e', name: `dv2:${name}` });
  return { model, store, ns };
}
const list = { method: 'GET', path: '/projects/p1/notes' };
const create = { method: 'POST', path: '/projects/p1/notes', body: { title: 'Ship it' }, headers: { 'content-type': 'application/json' } };

describe('mock faults', () => {
  it('without a plan, answers are the same as without the fault registry', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    faults.set(ns('other'), { fault: 'silent_cap' });
    for (const req of [list, { method: 'GET', path: '/projects/p1/notes?per_page=5&page=2' }, { method: 'GET', path: '/projects/p1/notes/3' }]) {
      const plain = await handleMockRequest(model, store, ns('a'), req);
      const withFaults = await handleMockRequest(model, store, ns('a'), req, faults);
      expect(JSON.stringify(withFaults)).toBe(JSON.stringify(plain));
    }
    const a = await handleMockRequest(model, new MemoryMockStateStore({ now: () => 0 }), ns('b'), create);
    const b = await handleMockRequest(model, new MemoryMockStateStore({ now: () => 0 }), ns('b'), create, faults);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it('silent_cap: the first half of a list, without the paging header; other namespaces are untouched', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    faults.set(ns('cap'), { fault: 'silent_cap' });
    const full = await handleMockRequest(model, store, ns('plain'), { method: 'GET', path: '/projects/p1/notes?per_page=10' });
    expect(full.headers.link).toContain('rel="next"');
    const n = (full.body as unknown[]).length;
    const cut = await handleMockRequest(model, store, ns('cap'), { method: 'GET', path: '/projects/p1/notes?per_page=10' }, faults);
    expect((cut.body as unknown[]).length).toBe(Math.floor(n / 2));
    expect(cut.body).toEqual((full.body as unknown[]).slice(0, Math.floor(n / 2)));
    expect(cut.headers.link).toBeUndefined();
    expect(faults.report(ns('cap'))).toEqual({ fault: 'silent_cap', triggered: true });
    expect(faults.get(ns('cap'))).toMatchObject({ lists: 1, hidden: n - Math.floor(n / 2) });
    // reads of one item are not lists
    const one = await handleMockRequest(model, store, ns('cap'), { method: 'GET', path: '/projects/p1/notes/1' }, faults);
    expect(one.body).toEqual(await handleMockRequest(model, store, ns('plain'), { method: 'GET', path: '/projects/p1/notes/1' }).then((r) => r.body));
    // another namespace is answered in full
    const other = await handleMockRequest(model, store, ns('plain'), { method: 'GET', path: '/projects/p1/notes?per_page=10' }, faults);
    expect(other).toEqual(full);
  });

  it('silent_cap on a list of one item hides nothing: not triggered', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    faults.set(ns('cap'), { fault: 'silent_cap' });
    const one = await handleMockRequest(model, store, ns('cap'), { method: 'GET', path: '/projects/p1/notes?per_page=1' }, faults);
    expect((one.body as unknown[]).length).toBe(1);
    expect(faults.report(ns('cap'))).toEqual({ fault: 'silent_cap', triggered: false });
  });

  it('silent_cap on a wrapped list removes totals, the has-more flag and next cursors', () => {
    const op = { listWrapper: { arrayProp: 'data' } } as unknown as Pick<MockOperation, 'listWrapper'>;
    const res = { status: 200, headers: { 'content-type': 'application/json', link: '<?page=2>; rel="next"' }, body: { object: 'list', data: [1, 2, 3, 4, 5], has_more: true, total_count: 9, next_cursor: 'c2', meta: { next_cursor: 'c2', request_id: 'r' } } };
    const out = capList(op, res)!;
    expect(out.hidden).toBe(3);
    expect(out.res.body).toEqual({ object: 'list', data: [1, 2], has_more: false, meta: { request_id: 'r' } });
    expect(out.res.headers).toEqual({ 'content-type': 'application/json' });
    expect(capList(op, { status: 200, headers: {}, body: { id: 1 } })).toBeNull();
  });

  it('silent_write_failure: the first write answers success and changes nothing; the next write is kept', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    const n = ns('w');
    faults.set(n, { fault: 'silent_write_failure' });
    const before = (await handleMockRequest(model, store, n, list, faults)).body as Array<{ id: number }>;
    const first = await handleMockRequest(model, store, n, create, faults);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ title: 'Ship it' });
    expect(faults.report(n)).toEqual({ fault: 'silent_write_failure', triggered: true });
    const after = (await handleMockRequest(model, store, n, list, faults)).body as Array<{ id: number }>;
    expect(after.length).toBe(before.length);
    // a retry is kept
    const second = await handleMockRequest(model, store, n, create, faults);
    expect(second.status).toBe(201);
    const later = (await handleMockRequest(model, store, n, list, faults)).body as Array<{ title: string }>;
    expect(later.length).toBe(before.length + 1);
    expect(later.some((x) => x.title === 'Ship it')).toBe(true);
  });

  it('silent_write_failure: a failed write does not use up the fault; an update answers the new value but keeps the old', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    const n = ns('u');
    faults.set(n, { fault: 'silent_write_failure' });
    const bad = await handleMockRequest(model, store, n, { method: 'PATCH', path: '/projects/p1/notes/9999', body: { title: 'x' } }, faults);
    expect(bad.status).toBe(404);
    expect(faults.report(n)?.triggered).toBe(false);
    const old = (await handleMockRequest(model, store, n, { method: 'GET', path: '/projects/p1/notes/2' }, faults)).body as { title: string };
    const upd = await handleMockRequest(model, store, n, { method: 'PATCH', path: '/projects/p1/notes/2', body: { title: 'Renamed' } }, faults);
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ title: 'Renamed' });
    expect((await handleMockRequest(model, store, n, { method: 'GET', path: '/projects/p1/notes/2' }, faults)).body).toMatchObject({ title: old.title });
    faults.clear(n);
    expect(faults.report(n)).toBeNull();
  });
});

/** A GraphQL schema with a connection (Relay style), a plain list and a mutation. */
const GQL_SDL = `
type Query { issues(first: Int, after: String): IssueConnection!, teams: [Team!]!, team(id: ID!): Team }
type Mutation { createIssue(title: String!): IssuePayload! }
type IssuePayload { success: Boolean!, issue: Issue }
type IssueConnection { edges: [IssueEdge!]!, nodes: [Issue!]!, pageInfo: PageInfo!, totalCount: Int! }
type IssueEdge { cursor: String!, node: Issue! }
type PageInfo { hasNextPage: Boolean!, hasPreviousPage: Boolean!, endCursor: String, startCursor: String }
type Issue { id: ID!, title: String!, labels: [Label!]! }
type Label { id: ID!, name: String! }
type Team { id: ID!, name: String!, members: [Label!]! }
`;
const gqlModel: GraphqlMockModel = { kind: 'graphql', schemaText: GQL_SDL, format: 'graphql-sdl', endpointPath: '/graphql' };
const gql = (query: string) => ({ method: 'POST', path: '/graphql', body: { query }, headers: { 'content-type': 'application/json' } });
const CONN_Q = '{ issues(first: 8) { totalCount pageInfo { hasNextPage endCursor startCursor } edges { cursor node { id title labels { id } } } nodes { id } } }';

describe('mock faults on GraphQL (evals spec C6)', () => {
  const ns = (name: string): MockNs => ({ tenantId: 't', environmentId: 'e', name: `dv2:${name}` });

  it('without a plan for the namespace, answers are byte-identical', async () => {
    const store = new MemoryMockStateStore();
    const faults = new MockFaults();
    faults.set(ns('other'), { fault: 'silent_cap' });
    faults.set(ns('w'), { fault: 'silent_write_failure' });
    for (const q of [CONN_Q, '{ teams { id name members { id } } }', 'mutation { createIssue(title: "x") { success issue { id title } } }', '{ nope }']) {
      const plain = await handleMockRequest(gqlModel, store, ns('a'), gql(q));
      expect(JSON.stringify(await handleMockRequest(gqlModel, store, ns('a'), gql(q), faults))).toBe(JSON.stringify(plain));
      // the write fault has nothing to drop in the stateless GraphQL mock: the answer is unchanged there too
      expect(JSON.stringify((await handleMockRequest(gqlModel, store, ns('w'), gql(q), faults)).body)).toBe(JSON.stringify(plain.body));
    }
    expect(faults.report(ns('w'))).toEqual({ fault: 'silent_write_failure', triggered: false });
  });

  it('silent_cap: a connection keeps its first half and says it is complete; a plain list is cut; items keep their own lists', async () => {
    const store = new MemoryMockStateStore();
    const faults = new MockFaults();
    faults.set(ns('cap'), { fault: 'silent_cap' });
    type Conn = { totalCount: number; pageInfo: { hasNextPage: boolean; endCursor: string; startCursor: string }; edges: Array<{ cursor: string; node: { id: string; labels: unknown[] } }>; nodes: Array<{ id: string }> };
    const full = ((await handleMockRequest(gqlModel, store, ns('plain'), gql(CONN_Q))).body as { data: { issues: Conn } }).data.issues;
    expect(full.edges.length).toBe(8);
    expect(full.pageInfo.hasNextPage).toBe(true);
    expect(full.totalCount).toBe(12);
    const cut = ((await handleMockRequest(gqlModel, store, ns('cap'), gql(CONN_Q), faults)).body as { data: { issues: Conn } }).data.issues;
    expect(cut.edges).toEqual(full.edges.slice(0, 4));
    expect(cut.nodes).toEqual(full.nodes.slice(0, 4));
    expect(cut.pageInfo).toEqual({ hasNextPage: false, endCursor: cut.edges[3]!.cursor, startCursor: full.pageInfo.startCursor });
    expect(cut.totalCount).toBe(4);
    // the kept items' own lists are whole
    expect(cut.edges[0]!.node.labels).toEqual(full.edges[0]!.node.labels);
    expect(faults.get(ns('cap'))).toMatchObject({ triggered: true, lists: 1, hidden: 4 });

    const teams = ((await handleMockRequest(gqlModel, store, ns('plain'), gql('{ teams { id members { id } } }'))).body as { data: { teams: unknown[] } }).data.teams;
    const cutTeams = ((await handleMockRequest(gqlModel, store, ns('cap'), gql('{ teams { id members { id } } }'), faults)).body as { data: { teams: unknown[] } }).data.teams;
    expect(teams.length).toBe(12);
    expect(cutTeams).toEqual(teams.slice(0, 6));
  });

  it('silent_cap: a mutation, a lookup and a one-item list are answered as usual (not triggered)', async () => {
    const store = new MemoryMockStateStore();
    const faults = new MockFaults();
    faults.set(ns('cap'), { fault: 'silent_cap' });
    for (const q of ['mutation { createIssue(title: "x") { success issue { id labels { id } } } }', '{ issues(first: 1) { totalCount pageInfo { hasNextPage } nodes { id } } }']) {
      const plain = await handleMockRequest(gqlModel, store, ns('plain'), gql(q));
      expect((await handleMockRequest(gqlModel, store, ns('cap'), gql(q), faults)).body).toEqual(plain.body);
    }
    expect(faults.report(ns('cap'))).toEqual({ fault: 'silent_cap', triggered: false });
  });

  it('capGraphqlResult handles edges-only and nodes-only selections and leaves errors alone', () => {
    const edgesOnly = capGraphqlResult({ data: { a: { edges: [1, 2, 3].map((i) => ({ cursor: `c${i}`, node: { id: i } })), pageInfo: { hasNextPage: true, endCursor: 'c3' } } } });
    expect(edgesOnly).toMatchObject({ lists: 1, hidden: 2, body: { data: { a: { edges: [{ cursor: 'c1', node: { id: 1 } }], pageInfo: { hasNextPage: false, endCursor: 'c1' } } } } });
    const nodesOnly = capGraphqlResult({ data: { viewer: { issues: { nodes: [{ id: 1 }, { id: 2 }], totalCount: 2 } } } });
    expect(nodesOnly.body).toEqual({ data: { viewer: { issues: { nodes: [{ id: 1 }], totalCount: 1 } } } });
    const err = { errors: [{ message: 'x' }] };
    expect(capGraphqlResult(err)).toEqual({ body: err, lists: 0, hidden: 0 });
  });
});

describe('mock faults on MCP-upstream schema mocks (evals spec C6)', () => {
  it('capMcpValue: top-level arrays keep their first half; totals and cursors go; a result without a list is untouched', () => {
    expect(capMcpValue({ items: [1, 2, 3, 4], tags: ['a'], total: 4, next_cursor: 'x', has_more: true, name: 'n' })).toEqual({ value: { items: [1, 2], tags: ['a'], has_more: false, name: 'n' }, hidden: 2, listed: true });
    expect(capMcpValue([1, 2, 3])).toEqual({ value: [1], hidden: 2, listed: true });
    const one = { items: [1], total: 1 };
    expect(capMcpValue(one)).toEqual({ value: one, hidden: 0, listed: true });
    expect(capMcpValue({ id: 1 })).toEqual({ value: { id: 1 }, hidden: 0, listed: false });
  });

  it('mcpFaulted: only silent_cap on a list tool changes a result; the write fault is not applicable (stateless mock)', () => {
    const faults = new MockFaults();
    const n: MockNs = { tenantId: 't', environmentId: 'e', name: 'eval:x' };
    const v = { results: [{ id: 1 }, { id: 2 }, { id: 3 }], nextCursor: 'c' };
    faults.set(n, { fault: 'silent_write_failure' });
    expect(mcpFaulted(faults.get(n)!, true, v)).toBe(v);
    expect(faults.report(n)?.triggered).toBe(false);
    faults.set(n, { fault: 'silent_cap' });
    expect(mcpFaulted(faults.get(n)!, false, v)).toBe(v);
    expect(faults.report(n)?.triggered).toBe(false);
    expect(mcpFaulted(faults.get(n)!, true, v)).toEqual({ results: [{ id: 1 }] });
    expect(faults.get(n)).toMatchObject({ triggered: true, lists: 1, hidden: 2 });
  });

  it('faultTargets: lists and writes per kind of tool', () => {
    const risk = (write: boolean) => ({ write, destructive: false, idempotent: !write, openWorld: false, level: write ? 'write' : 'read' }) as unknown as ToolDef['risk'];
    const arr = { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } };
    const http = (method: string, write: boolean) => ({ binding: { type: 'http', method, pathTemplate: '/notes', params: [] } as unknown as ToolDef['binding'], outputSchema: arr, risk: risk(write) });
    expect(faultTargets(http('GET', false))).toEqual({ list: true, write: false });
    expect(faultTargets(http('POST', true))).toEqual({ list: false, write: true });
    const g = (operationType: 'query' | 'mutation', outputSchema: unknown) => ({ binding: { type: 'graphql', operationType, document: '', variables: [], resultPath: [] } as ToolDef['binding'], outputSchema: outputSchema as ToolDef['outputSchema'], risk: risk(operationType === 'mutation') });
    expect(faultTargets(g('query', arr))).toEqual({ list: true, write: false });
    expect(faultTargets(g('query', { type: 'object', properties: { id: { type: 'string' } } }))).toEqual({ list: false, write: false });
    // a GraphQL mutation: no state to drop in the GraphQL mock
    expect(faultTargets(g('mutation', { type: 'object', properties: { success: { type: 'boolean' } } }))).toEqual({ list: false, write: false });
    const m = (write: boolean, outputSchema: unknown) => ({ binding: { type: 'mcp', toolName: 't', outputSchemaPresent: true } as unknown as ToolDef['binding'], outputSchema: outputSchema as ToolDef['outputSchema'], risk: risk(write) });
    expect(faultTargets(m(false, { type: 'object', properties: { items: arr, total: { type: 'integer' } } }))).toEqual({ list: true, write: false });
    expect(faultTargets(m(true, { type: 'object', properties: { items: arr } }))).toEqual({ list: false, write: false });
    expect(faultTargets(m(false, undefined))).toEqual({ list: false, write: false });
  });
});
