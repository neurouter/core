import { Ajv2020 } from 'ajv/dist/2020.js';
import { buildSchema, execute, introspectionFromSchema, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { GraphqlBinding, ToolDef } from '@neurouter/shared';
import { compileGraphql, documentForFields, isListWrapper, loadGraphqlSchema, pruneDocument } from './graphql/compile-graphql.js';
import { GRAPHQL_MOCK_LIST_TOTAL } from './mock/graphql.js';
import { handleMockRequest } from './mock/handler.js';
import { MockStore } from './mock/store.js';
import { OMITTED_KEY } from './openapi/schema.js';
import { schemaListKey } from './list-shape.js';
import { compileText } from './test/fixtures.js';

/**
 * A schema shaped like the generated GraphQL backends seen in the wild (Hot Chocolate): it declares the incremental
 * delivery directives, pages lists with `skip`/`take`, has Relay connections, entities with nested list relations,
 * and filter inputs that link to each other.
 */
export const RUNTIME_SDL = `
directive @defer(label: String, if: Boolean! = true) on FRAGMENT_SPREAD | INLINE_FRAGMENT
directive @stream(label: String, if: Boolean! = true, initialCount: Int! = 0) on FIELD
type Query {
  "List stations."
  stations(skip: Int, take: Int, where: StationWhere): [Station!]!
  "List users."
  users(first: Int, after: String): UserConnection!
  "One page of stations with a count."
  stationPage(take: Int): StationPage!
  "Get a station."
  station(code: String!): Station
}
input StationWhere { code: StringWhere, rows: RowCollectionWhere, and: [StationWhere!], or: [StationWhere!] }
input StringWhere { equals: String, contains: String }
input IntWhere { equals: Int }
input RowCollectionWhere { contains: RowWhere }
input RowWhere { time: StringWhere, train: TrainWhere }
input TrainWhere { number: IntWhere, operator: OperatorWhere, rows: RowCollectionWhere }
input OperatorWhere { name: StringWhere }
type Station { code: String! name: String! location: Location messages: [String!] rows: [Row!]! }
type Location { lat: Float lon: Float }
type Row { time: String! train: Int! }
type StationPage { totalCount: Int! items: [Station!]! }
type UserConnection { edges: [UserEdge!]! pageInfo: PageInfo! totalCount: Int! }
type UserEdge { cursor: String! node: User! }
type User { id: ID! name: String! friends(first: Int): UserConnection }
type PageInfo { hasNextPage: Boolean! endCursor: String }
`;

const doc = (t: ToolDef) => (t.binding as GraphqlBinding).document;
const byName = (tools: ToolDef[], n: string) => tools.find((t) => t.name === n)!;

describe('a schema that declares @defer/@stream (P1-01)', () => {
  it('graphql-js refuses to execute it as is (the cause of the mock failure)', () => {
    const schema = buildSchema(RUNTIME_SDL);
    expect(() => execute({ schema, document: parse('{ station(code: "A") { code } }') })).toThrow(/experimental directives \(@defer or @stream\)/);
  });

  it.each([
    ['SDL', RUNTIME_SDL],
    ['introspection JSON', JSON.stringify({ data: introspectionFromSchema(buildSchema(RUNTIME_SDL)) })],
  ])('the mock answers every generated query (%s)', async (_label, text) => {
    const r = await compileText(text);
    expect(r.ok).toBe(true);
    // a lookup asks for a station the mock holds (an unknown code is "not found", as on the API)
    const first = (await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query: '{ stations(take: 1) { code } }' } })).body as { data: { stations: Array<{ code: string }> } };
    for (const t of r.tools) {
      const variables = t.name === 'station' ? { code: first.data.stations[0]!.code } : {};
      const res = await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query: doc(t), variables } });
      expect(res.status).toBe(200);
      const body = res.body as { data?: Record<string, unknown>; errors?: unknown[] };
      expect(body.errors, `${t.name}: ${JSON.stringify(body.errors)}`).toBeUndefined();
      expect(body.data?.[(t.binding as GraphqlBinding).resultPath[0]!]).toBeTruthy();
    }
  });

  it('the mock runs a query that uses @defer and @stream, in one response', async () => {
    const r = await compileText(RUNTIME_SDL);
    const query = 'query { stations(take: 2) @stream(initialCount: 1) { code ... @defer { name } } }';
    const res = await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query } });
    const data = (res.body as { data: { stations: Array<{ code: string; name: string }> } }).data;
    expect(data.stations).toHaveLength(2);
    expect(typeof data.stations[0]!.name).toBe('string');
    const bad = await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query: '{ nope }' } });
    expect((bad.body as { errors: Array<{ message: string }> }).errors[0]!.message).toMatch(/nope/);
  });
});

describe('mock paging on skip/take (P1-08)', () => {
  it('a paged root list holds a fixed number of items and the last page ends it', async () => {
    const r = await compileText(RUNTIME_SDL);
    const stations = byName(r.tools, 'stations');
    const page = async (variables: Record<string, unknown>) => {
      const res = await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query: doc(stations), variables } });
      return (res.body as { data: { stations: Array<{ code: string }> } }).data.stations;
    };
    expect(await page({ take: 5 })).toHaveLength(5);
    expect(await page({ skip: 10, take: 5 })).toHaveLength(GRAPHQL_MOCK_LIST_TOTAL - 10);
    expect(await page({ skip: GRAPHQL_MOCK_LIST_TOTAL, take: 5 })).toHaveLength(0);
    expect(await page({ skip: 5, take: 5 })).not.toEqual(await page({ take: 5 }));
    expect(await page({})).toHaveLength(GRAPHQL_MOCK_LIST_TOTAL); // no page size: the whole list
  });
});

describe('default selection sets leave nested lists out (P1-09)', () => {
  it('selects scalars, scalar lists and small nested objects; not lists of objects or nested connections', async () => {
    const r = await compileText(RUNTIME_SDL);
    const stations = doc(byName(r.tools, 'stations'));
    expect(stations).toContain('code');
    expect(stations).toContain('messages');
    expect(stations).toMatch(/location \{\s+lat\s+lon\s+\}/);
    expect(stations).not.toContain('rows');
    const users = doc(byName(r.tools, 'users'));
    expect(users).toMatch(/edges \{\s+cursor\s+node \{\s+id\s+name\s+\}\s+\}/);
    expect(users).toContain('pageInfo { hasNextPage endCursor }');
    expect(users).toContain('totalCount');
    expect(users).not.toContain('friends');
    // a root that wraps one list: the list is the result (its items' nested lists are still left out)
    const page = doc(byName(r.tools, 'station_page'));
    expect(page).toMatch(/items \{\s+code/);
    expect(page).not.toContain('rows');
    const schema = loadGraphqlSchema(RUNTIME_SDL, 'graphql-sdl');
    for (const t of r.tools) expect(validate(schema, parse(doc(t)))).toEqual([]);
    expect(byName(r.tools, 'stations').outputSchema).toMatchObject({ properties: { items: { type: 'array', items: { properties: { code: { type: 'string' } } } } } });
  });

  it('list wrappers: connections and one list with counts; not an entity with a list relation', () => {
    const schema = loadGraphqlSchema(RUNTIME_SDL, 'graphql-sdl');
    expect(isListWrapper(schema.getType('UserConnection')!)).toBe(true);
    expect(isListWrapper(schema.getType('StationPage')!)).toBe(true);
    expect(isListWrapper(schema.getType('Station')!)).toBe(false);
  });
});

describe('fields narrow the selection set sent upstream (P1-09)', () => {
  const schema = loadGraphqlSchema(RUNTIME_SDL, 'graphql-sdl');
  const out = compileGraphql(schema, { selectionDepth: 2, endpointPath: '/graphql', maxTools: 50 });
  const binding = (n: string) => byName(out.tools, n).binding as GraphqlBinding;

  it('per item on a list: only the asked fields, nested lists by path, an object path selects its scalars', () => {
    const r = documentForFields(schema, binding('stations'), 'stations', ['code', 'rows.time', 'location'])!;
    expect(r.unknown).toEqual([]);
    expect(validate(schema, parse(r.document))).toEqual([]);
    expect(r.document).toBe(
      'query stations($skip: Int, $take: Int, $where: StationWhere) {\n  stations(skip: $skip, take: $take, where: $where) {\n    code\n    rows {\n      time\n    }\n    location {\n      lat\n      lon\n    }\n  }\n}',
    );
    expect(r.document).not.toContain('name');
  });

  it('on a connection: paths per edge (node.name, or name for node.name); page info and counts stay', () => {
    for (const fields of [['node.name'], ['name']]) {
      const r = documentForFields(schema, binding('users'), 'users', fields)!;
      expect(validate(schema, parse(r.document))).toEqual([]);
      expect(r.document).toMatch(/edges \{\s+node \{\s+name\s+\}\s+\}/);
      expect(r.document).toMatch(/pageInfo \{\s+hasNextPage\s+endCursor\s+\}/);
      expect(r.document).toContain('totalCount');
      expect(r.document).not.toMatch(/\bid\b/);
    }
    const page = documentForFields(schema, binding('station_page'), 'station_page', ['name'])!;
    expect(page.document).toMatch(/totalCount\s+items \{\s+name\s+\}/);
  });

  it('paths that name no field are reported; none at all keeps the default document (null)', () => {
    const r = documentForFields(schema, binding('station'), 'station', ['name', 'nope', 'location.nope', 'code.x'])!;
    expect(r.unknown).toEqual(['nope', 'location.nope', 'code.x']);
    expect(r.document).toMatch(/station\(code: \$code\) \{\s+name\s+\}/);
    expect(documentForFields(schema, binding('station'), 'station', ['nope'])).toBeNull();
  });

  it('never selects excluded or redacted paths (overlay limits); a selection left empty keeps the default document', () => {
    const r = documentForFields(schema, binding('stations'), 'stations', ['code', 'name', 'location', 'rows.time', 'rows.train'], { omit: ['name', '[].location.lat', 'rows[].train'] })!;
    expect(validate(schema, parse(r.document))).toEqual([]);
    expect(r.document).toMatch(/code\s+location \{\s+lon\s+\}\s+rows \{\s+time\s+\}/);
    expect(r.document).not.toMatch(/\bname\b|\blat\b|\btrain\b/);
    // an object whose fields are all omitted is dropped (a selection set cannot be empty)
    const o = documentForFields(schema, binding('stations'), 'stations', ['code', 'location'], { omit: ['location.lat', 'location.lon'] })!;
    expect(o.document).not.toContain('location');
    expect(validate(schema, parse(o.document))).toEqual([]);
    // on a connection: the paths are the result's own (edges[].node.name); page info stays
    const u = documentForFields(schema, binding('users'), 'users', ['id', 'name'], { omit: ['edges[].node.name'] })!;
    expect(u.document).toMatch(/edges \{\s+node \{\s+id\s+\}\s+\}/);
    expect(u.document).toContain('pageInfo');
    expect(documentForFields(schema, binding('stations'), 'stations', ['name'], { omit: ['name'] })).toBeNull();
    expect(documentForFields(schema, binding('users'), 'users', ['name'], { omit: ['edges.node.name'] })).toBeNull();
  });

  it('pruneDocument: the default document without excluded/redacted paths (lists transparent); nothing left keeps it', () => {
    const d = doc(byName(out.tools, 'stations'));
    expect(d).toMatch(/\bname\b/);
    const p = pruneDocument(d, ['name', '[].location.lat', 'location.lon']);
    expect(validate(schema, parse(p))).toEqual([]);
    expect(p).not.toMatch(/\bname\b|\blocation\b|\blat\b/);
    expect(p).toMatch(/code/);
    const u = pruneDocument(doc(byName(out.tools, 'users')), ['edges[].node.name']);
    expect(u).toMatch(/node \{\s+id\s+\}/);
    expect(validate(schema, parse(u))).toEqual([]);
    expect(pruneDocument(d, ['nope'])).toBe(d);
    expect(pruneDocument('not graphql {', ['x'])).toBe('not graphql {');
  });

  it('strict: the rows select only fields inside include (counts and page info stay); nothing inside keeps the default document', () => {
    const r = documentForFields(schema, binding('stations'), 'stations', ['code', 'name', 'location', 'rows.time'], { within: ['[].code', 'location.lat', 'rows'] })!;
    expect(validate(schema, parse(r.document))).toEqual([]);
    expect(r.document).toMatch(/code\s+location \{\s+lat\s+\}\s+rows \{\s+time\s+\}/);
    expect(r.document).not.toMatch(/\bname\b|\blon\b/);
    expect(documentForFields(schema, binding('stations'), 'stations', ['name'], { within: ['code'] })).toBeNull();
    const u = documentForFields(schema, binding('users'), 'users', ['id', 'name'], { within: ['edges[].node.id'] })!;
    expect(u.document).toMatch(/edges \{\s+node \{\s+id\s+\}\s+\}/);
    expect(u.document).toMatch(/pageInfo \{\s+hasNextPage\s+endCursor\s+\}/);
    expect(u.document).toContain('totalCount');
    // include on the wrapper only (no rows): no row may be selected
    expect(documentForFields(schema, binding('users'), 'users', ['id'], { within: ['totalCount'] })).toBeNull();
    const page = documentForFields(schema, binding('station_page'), 'station_page', ['name', 'code'], { within: ['items[].code', 'totalCount'], omit: ['totalCount'] })!;
    expect(page.document).toMatch(/items \{\s+code\s+\}/);
    expect(page.document).not.toContain('totalCount');
  });
});

describe('input schemas: nested filter types past depth 2 are open (P1-20)', () => {
  it('keeps the argument type, its operators and directly linked types; deeper links accept any object', async () => {
    const r = await compileText(RUNTIME_SDL);
    const t = byName(r.tools, 'stations');
    const defs = t.inputSchema.$defs as Record<string, Record<string, unknown>>;
    // StationWhere (0) → StringWhere, RowCollectionWhere (1) → RowWhere (2) → TrainWhere (3, open)
    expect(defs.RowWhere).toMatchObject({ type: 'object', additionalProperties: false, properties: { time: { $ref: '#/$defs/StringWhere' } } });
    expect(defs.TrainWhere).toMatchObject({ type: 'object', title: 'TrainWhere', [OMITTED_KEY]: 'TrainWhere', description: 'A TrainWhere object (schema omitted: nested too deep to include; the API checks it)' });
    expect(defs.OperatorWhere).toBeUndefined();
    expect(defs.IntWhere).toBeUndefined();
    const check = new Ajv2020({ strict: false }).compile(t.inputSchema);
    expect(check({ where: { or: [{ rows: { contains: { time: { equals: '10:00' }, train: { operator: { name: { equals: 'x' } } } } } }] } })).toBe(true);
    expect(check({ where: { rows: { contains: { time: { equals: 10 } } } } })).toBe(false);
    expect(check({ where: { rows: { contains: { nope: 1 } } } })).toBe(false);
    expect(r.diagnostics.find((d) => d.code === 'input_schema_trimmed')?.message).toContain('Query.stations');
  });
});

/** Linear-like: every connection has `edges { node }`, `nodes` and `pageInfo`; filters are nested `*Filter` inputs. */
const LINEAR_SDL = `
type Query {
  "All issues."
  issues(first: Int, after: String, last: Int, before: String, filter: IssueFilter): IssueConnection!
  "One team."
  team(id: String!): Team!
}
input IssueFilter { title: StringComparator, team: TeamFilter, and: [IssueFilter!] }
input StringComparator { eq: String, contains: String }
input TeamFilter { key: StringComparator }
type IssueConnection { edges: [IssueEdge!]! nodes: [Issue!]! pageInfo: PageInfo! }
type IssueEdge { cursor: String! node: Issue! }
type Issue { id: ID! identifier: String! title: String! state: WorkflowState! labels(first: Int): LabelConnection! }
type WorkflowState { id: ID! name: String! }
type LabelConnection { edges: [LabelEdge!]! nodes: [Label!]! pageInfo: PageInfo! }
type LabelEdge { cursor: String! node: Label! }
type Label { id: ID! name: String! }
type Team { id: ID! key: String! issues(first: Int): IssueConnection! }
type PageInfo { hasNextPage: Boolean! hasPreviousPage: Boolean! startCursor: String endCursor: String }
`;

describe('Relay connections with both edges and nodes (Linear-like, P1b-02)', () => {
  it('selects nodes (not edges too) with page info; the output schema is a list with key nodes', async () => {
    const r = await compileText(LINEAR_SDL);
    const issues = byName(r.tools, 'issues');
    const d = doc(issues);
    expect(d).toMatch(/nodes \{\s+id\s+identifier\s+title\s+state \{\s+id\s+name\s+\}\s+\}/);
    expect(d).not.toContain('edges');
    expect(d).toContain('pageInfo { hasNextPage endCursor }');
    expect(d).not.toContain('labels'); // a nested connection is a list relation
    expect(validate(loadGraphqlSchema(LINEAR_SDL, 'graphql-sdl'), parse(d))).toEqual([]);
    expect(schemaListKey(issues.outputSchema)).toEqual({ key: 'nodes' });
    // an entity holding a connection is not a list, and leaves the connection out
    expect(doc(byName(r.tools, 'team'))).not.toContain('issues');
    expect(schemaListKey(byName(r.tools, 'team').outputSchema)).toBe(false);
  });

  it('fields are per node (node.x is accepted too) and keep page info', () => {
    const schema = loadGraphqlSchema(LINEAR_SDL, 'graphql-sdl');
    const out = compileGraphql(schema, { selectionDepth: 2, endpointPath: '/graphql', maxTools: 10 });
    const b = byName(out.tools, 'issues').binding as GraphqlBinding;
    const r = documentForFields(schema, b, 'issues', ['identifier', 'node.title', 'labels.name'])!;
    expect(r.unknown).toEqual([]);
    expect(validate(schema, parse(r.document))).toEqual([]);
    expect(r.document).toMatch(/nodes \{\s+identifier\s+title\s+labels \{\s+nodes \{\s+name\s+\}\s+\}\s+\}/);
    expect(r.document).toMatch(/pageInfo \{\s+hasNextPage\s+endCursor\s+\}/);
    expect(r.document).not.toContain('edges');
  });

  it('the mock pages a connection: first/after, consistent nodes and pageInfo, and the last page ends', async () => {
    const r = await compileText(LINEAR_SDL);
    const issues = byName(r.tools, 'issues');
    const page = async (variables: Record<string, unknown>) => {
      const res = await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query: doc(issues), variables } });
      return (res.body as { data: { issues: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } }).data.issues;
    };
    const seen: number[] = [];
    let p = await page({ first: 5 });
    for (let i = 0; i < 5; i++) {
      seen.push(p.nodes.length);
      if (!p.pageInfo.hasNextPage) break;
      p = await page({ first: 5, after: p.pageInfo.endCursor });
    }
    expect(seen).toEqual([5, 5, GRAPHQL_MOCK_LIST_TOTAL - 10]);
  });
});

describe('a wide connection keeps its page info whatever the selection budget spends (R-03, P1b-02)', () => {
  // Linear's Issue has hundreds of fields, nested objects first: the generated selection reached the field budget
  // inside `nodes` and never selected `pageInfo`, so `issues {first: 7}` said has_more false and a script got 7 of 60
  const objects = Array.from({ length: 40 }, (_, i) => `a${String(i).padStart(2, '0')}: Detail`).join(' ');
  const WIDE_SDL = `
type Query {
  "All issues."
  issues(first: Int, after: String): IssueConnection!
}
type IssueConnection { edges: [IssueEdge!]! nodes: [Issue!]! pageInfo: PageInfo! totalCount: Int! }
type IssueEdge { cursor: String! node: Issue! }
type Issue { ${objects} id: ID! identifier: String! title: String! }
type Detail { ${Array.from({ length: 12 }, (_, i) => `d${i}: String`).join(' ')} }
type PageInfo { hasNextPage: Boolean! endCursor: String }
`;

  it('selects pageInfo, the counts and the item scalars; the cut is said in the description', async () => {
    const r = await compileText(WIDE_SDL);
    const issues = byName(r.tools, 'issues');
    const d = doc(issues);
    expect(r.diagnostics.find((x) => x.code === 'selection_trimmed')?.message).toContain('Query.issues');
    expect(d).toContain('pageInfo { hasNextPage endCursor }');
    expect(d).toMatch(/\n {4}totalCount\n/);
    expect(d).toMatch(/\n {6}id\n {6}identifier\n {6}title\n/);
    expect(validate(loadGraphqlSchema(WIDE_SDL, 'graphql-sdl'), parse(d))).toEqual([]);
    expect(Object.keys((issues.outputSchema as { properties: Record<string, unknown> }).properties)).toEqual(['nodes', 'pageInfo', 'totalCount']);
    expect(issues.description).toMatch(/name the ones you need in `fields`\.$/);
  });

  it('the mock pages it to the end, so a script reads every item', async () => {
    const r = await compileText(WIDE_SDL);
    const issues = byName(r.tools, 'issues');
    const store = new MockStore();
    let after: string | null = null;
    let n = 0;
    for (let i = 0; i < 10; i++) {
      const res = await handleMockRequest(r.mockModel!, store, 'ns', { method: 'POST', path: '/graphql', body: { query: doc(issues), variables: { first: 7, ...(after ? { after } : {}) } } });
      const page = (res.body as { data: { issues: { nodes: unknown[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } }).data.issues;
      n += page.nodes.length;
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor;
    }
    expect(n).toBe(GRAPHQL_MOCK_LIST_TOTAL);
  });

  it('a selection the budget does not reach is unchanged (schema order, nothing added)', async () => {
    const r = await compileText(LINEAR_SDL);
    expect(doc(byName(r.tools, 'issues'))).toMatch(/nodes \{\s+id\s+identifier\s+title\s+state \{\s+id\s+name\s+\}\s+\}\s+pageInfo \{ hasNextPage endCursor \}/);
    expect(byName(r.tools, 'issues').description).toBe('All issues.');
  });
});
