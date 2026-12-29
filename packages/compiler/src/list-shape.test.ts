import { describe, expect, it } from 'vitest';
import { listSlot, namesOneObject, schemaListKey, toolListKey } from './list-shape.js';

const arr = (items: Record<string, unknown> = { type: 'object' }) => ({ type: 'array', items });
const obj = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: 'object', properties, ...extra });

describe('the list rule: schema first', () => {
  it('P1-03: list wrappers with keys other than totals and cursors (chat, search, GeoJSON)', () => {
    // {ok, members[], cache_ts, response_metadata}
    expect(schemaListKey(obj({ ok: { type: 'boolean' }, members: arr(), cache_ts: { type: 'integer' }, response_metadata: obj({ next_cursor: { type: 'string' } }) }))).toEqual({ key: 'members' });
    // {resultCount, records[], status}
    expect(schemaListKey(obj({ resultCount: { type: 'integer' }, records: arr({ $ref: '#/$defs/Record' }), status: { type: 'string' } }, { $defs: { Record: obj({ id: { type: 'string' } }) } }))).toEqual({ key: 'records' });
    // GeoJSON {type, dataUpdatedTime, features[]}
    expect(schemaListKey(obj({ type: { type: 'string' }, dataUpdatedTime: { type: 'string' }, features: arr() }))).toEqual({ key: 'features' });
    // an item schema the importer could not read (`{items: {}}`) counts as objects
    expect(schemaListKey(obj({ ok: { type: 'boolean' }, channels: { type: 'array', items: { items: {} } } }))).toEqual({ key: 'channels' });
  });

  it('x-neurouter-list: false (an operation that answers one object) is never a list wrapper', () => {
    const draft = obj({ yaml: { type: 'string' }, changeCount: { type: 'integer' }, changes: arr(), etag: { type: 'string' } });
    expect(schemaListKey(draft)).toEqual({ key: 'changes' });
    expect(schemaListKey({ ...draft, 'x-neurouter-list': false })).toBe(false);
    // on a wrapped root (MCP output schemas): the flag is on the outer wrapper
    const wrapped = { type: 'object', properties: { data: { type: 'array', items: { type: 'object' } } }, 'x-neurouter-wrapped': 'data' };
    expect(schemaListKey(wrapped)).toEqual({ key: null });
    expect(schemaListKey({ ...wrapped, 'x-neurouter-list': false })).toBe(false);
  });

  it('keeps the wrappers that worked: Stripe {object, data, has_more, url}, GitHub {total_count, incomplete_results, items}, root arrays', () => {
    expect(schemaListKey(obj({ object: { type: 'string' }, data: arr(), has_more: { type: 'boolean' }, url: { type: 'string' } }))).toEqual({ key: 'data' });
    expect(schemaListKey(obj({ total_count: { type: 'integer' }, incomplete_results: { type: 'boolean' }, items: arr() }))).toEqual({ key: 'items' });
    expect(schemaListKey(obj({ total_count: { type: 'integer' }, repository_selection: { type: 'string' }, repositories: arr() }))).toEqual({ key: 'repositories' });
    expect(schemaListKey(arr())).toEqual({ key: null });
    expect(schemaListKey({ type: ['array', 'null'], items: {} })).toEqual({ key: null });
    // MCP output schemas wrap a root array as {items} (x-neurouter-wrapped)
    expect(schemaListKey({ type: 'object', properties: { items: arr() }, 'x-neurouter-wrapped': 'items' })).toEqual({ key: null });
    // scalar items next to paging keys only: still a list ({ids[], next_cursor})
    expect(schemaListKey(obj({ ids: arr({ type: 'string' }), next_cursor: { type: 'string' } }))).toEqual({ key: 'ids' });
  });

  it('P1-06: an entity with one array field is not a list (identity key, or scalar items)', () => {
    // a repository: id, counts and topics[]
    expect(schemaListKey(obj({ id: { type: 'integer' }, name: { type: 'string' }, forks_count: { type: 'integer' }, open_issues_count: { type: 'integer' }, topics: arr({ type: 'string' }) }))).toBe(false);
    // an order with line items and a total
    expect(schemaListKey(obj({ id: { type: 'string' }, total: { type: 'integer' }, status: { type: 'string' }, items: arr() }))).toBe(false);
    // no id, but the array holds strings next to other fields
    expect(schemaListKey(obj({ name: { type: 'string' }, aliases: arr({ type: 'string' }) }))).toBe(false);
    // two arrays
    expect(schemaListKey(obj({ available: arr(), pending: arr(), livemode: { type: 'boolean' } }))).toBe(false);
  });

  it('no decision without an object or array schema (the value decides)', () => {
    expect(schemaListKey(undefined)).toBeNull();
    expect(schemaListKey({})).toBeNull();
    expect(schemaListKey({ type: 'object' })).toBe(false);
  });
});

describe('the list rule: the value as a fallback', () => {
  const members = Array.from({ length: 3 }, (_, i) => ({ id: `U${i}`, name: `user ${i}`, real_name: `User ${i}` }));
  it('a wrapper whose array is the content', () => {
    expect(listSlot({ ok: true, members, cache_ts: 1, response_metadata: { next_cursor: 'x' } })).toEqual({ items: members, key: 'members' });
    expect(listSlot({ type: 'FeatureCollection', features: members })).toEqual({ items: members, key: 'features' });
    // an empty page with paging keys only
    expect(listSlot({ data: [], has_more: false })).toEqual({ items: [], key: 'data' });
    expect(listSlot([1, 2])).toEqual({ items: [1, 2], key: null });
  });

  it('an entity, or a small array next to larger fields, is not a list', () => {
    expect(listSlot({ id: 1, name: 'hello', forks_count: 9, topics: ['a', 'b', 'c'] })).toBeNull();
    expect(listSlot({ name: 'a long description of the thing '.repeat(5), tags: ['x'] })).toBeNull();
    expect(listSlot({ a: [1], b: [2] })).toBeNull();
    expect(listSlot('x')).toBeNull();
  });

  it("a schema's key finds the items even when the value carries undeclared keys", () => {
    expect(listSlot({ id: 'req_1', members, extra: [1] }, 'members')).toEqual({ items: members, key: 'members' });
  });
});

describe('the list rule with several arrays (P1-03: facets, a count that names its array)', () => {
  const record = obj({ id: { type: 'string' }, title: { type: 'string' } });
  const facet = obj({ value: { type: 'string' }, count: { type: 'integer' } });
  it('a search response {resultCount, records[], facets[], status}: facets describe the results, records are the content', () => {
    // a library search API's schema declares both arrays; its responses carry only records unless facets are asked for
    const search = obj({ resultCount: { type: 'integer' }, records: arr(record), facets: arr(facet), resumptionToken: obj({ token: { type: 'string' } }), status: { type: 'string' } });
    expect(schemaListKey(search)).toEqual({ key: 'records' });
    const records = [{ id: 'a', title: 'Seitsemän veljestä' }, { id: 'b', title: 'Kalevala, a poem compiled from oral folklore' }];
    expect(listSlot({ resultCount: 2, records, facets: [{ value: 'x', count: 1 }], status: 'OK' })).toEqual({ items: records, key: 'records' });
  });

  it('an array a count names is the content (recordCount ↔ records, total_items ↔ items, num_results ↔ results)', () => {
    expect(schemaListKey(obj({ recordCount: { type: 'integer' }, records: arr(record), tags: arr(record) }))).toEqual({ key: 'records' });
    expect(schemaListKey(obj({ total_items: { type: 'integer' }, items: arr(record), related: arr(record) }))).toEqual({ key: 'items' });
    expect(schemaListKey(obj({ num_results: { type: 'integer' }, results: arr(record), warnings: arr(record) }))).toEqual({ key: 'results' });
  });

  it('two content arrays no count tells apart stay no list; an identity key still wins', () => {
    expect(schemaListKey(obj({ available: arr(), pending: arr(), livemode: { type: 'boolean' } }))).toBe(false);
    expect(schemaListKey(obj({ total: { type: 'integer' }, records: arr(), others: arr() }))).toBe(false);
    expect(schemaListKey(obj({ id: { type: 'integer' }, recordCount: { type: 'integer' }, records: arr(record), facets: arr(facet) }))).toBe(false);
    expect(listSlot({ a: [1], b: [2], facets: [] })).toBeNull();
  });
});

describe('a URL that names one object returns that object (toolListKey)', () => {
  const tool = (pathTemplate: string, outputSchema: Record<string, unknown>, query: string[] = []) => ({
    binding: { type: 'http' as const, method: 'GET' as const, pathTemplate, params: query.map((n) => ({ name: n, in: 'query' as const, arg: n, required: false })), successStatuses: [200], responseContentType: 'application/json', security: [] },
    outputSchema,
  });
  // GitHub GET /repos/{owner}/{repo}/git/trees/{tree_sha}: no id key, one array of objects
  const tree = obj({ sha: { type: 'string' }, url: { type: 'string' }, truncated: { type: 'boolean' }, tree: arr(obj({ path: { type: 'string' } })) });
  it('a wrapper-shaped object at …/{param} without paging parameters is no list', () => {
    expect(schemaListKey(tree)).toEqual({ key: 'tree' });
    expect(toolListKey(tool('/repos/{owner}/{repo}/git/trees/{tree_sha}', tree))).toBe(false);
    expect(toolListKey(tool('/2010-04-01/Accounts/{Sid}.json', tree))).toBe(false);
    expect(namesOneObject(tool('/repos/{owner}/{repo}/git/trees/{tree_sha}', tree))).toBe(true);
  });

  it('a bare array, a collection path, or paging parameters keep the list', () => {
    expect(toolListKey(tool('/live-trains/station/{station}', arr()))).toEqual({ key: null });
    expect(toolListKey(tool('/repos/{owner}/{repo}/git/trees', tree))).toEqual({ key: 'tree' });
    expect(toolListKey(tool('/repos/{owner}/{repo}/compare/{basehead}', tree, ['page', 'per_page']))).toEqual({ key: 'tree' });
  });
});
