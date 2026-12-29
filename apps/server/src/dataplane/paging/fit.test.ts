import type { ToolDef } from '@neurouter/shared';
import { describe, expect, it } from 'vitest';
import { joinHints } from '../envelope/hint.js';
import { checkFields, fitList, idKey, includeAsFields, insideFields, jsonBytes, LIST_BUDGET_FLOOR, LIST_BUDGET_MAX, LIST_ITEMS_CEILING, listMarks, scalarKeys, sizeMaximum } from './fit.js';
import { pagingPlan } from './plan.js';

const item = (i: number, nested = 0, text = 0) => ({ id: `it_${i}`, n: i, ...(nested ? { meta: { blob: 'x'.repeat(nested) } } : {}), ...(text ? { text: 't'.repeat(text) } : {}) });
const list = (n: number, nested = 0, text = 0) => ({ object: 'list', data: Array.from({ length: n }, (_, i) => item(i, nested, text)), has_more: false });

function listTool(params: Array<{ name: string; maximum?: number }> = [{ name: 'limit', maximum: 100 }, { name: 'starting_after' }]): ToolDef {
  return {
    name: 'list_things',
    title: 'List things',
    description: 'List things',
    kind: 'operation',
    inputSchema: { type: 'object', properties: Object.fromEntries(params.map((p) => [p.name, p.name === 'limit' ? { type: 'integer', ...(p.maximum ? { maximum: p.maximum } : {}) } : { type: 'string' }])) },
    outputSchema: { type: 'object', properties: { data: { type: 'array', items: { type: 'object' } }, has_more: { type: 'boolean' } } },
    binding: { type: 'http', method: 'GET', pathTemplate: '/things', params: params.map((p) => ({ arg: p.name, in: 'query', name: p.name, required: false })), successStatuses: [200], responseContentType: 'application/json', security: [] },
    risk: { readOnly: true, destructive: false, idempotent: true, openWorld: true, write: false },
    tags: [],
    hidden: false,
    pinned: false,
    deprecated: false,
    examples: [],
    pySignature: '',
    sourceRef: { pointer: '' },
    overlayApplied: [],
    key: 'list_things',
    defHash: 'h-list_things',
  } as unknown as ToolDef;
}

describe('fitList: no silent cuts', () => {
  it('a list that fits is returned as is', () => {
    const f = fitList(list(5), { projected: false })!;
    expect(f).toMatchObject({ total: 5, shown: 5, cutBy: null, dropped: [], budget: LIST_BUDGET_MAX, overCeiling: false });
    expect(f.value).toEqual(list(5));
  });

  it("the agent's limit wins over the overlay maxItems, up to the ceiling", () => {
    expect(fitList(list(30), { maxItems: 20, projected: false })).toMatchObject({ shown: 20, cap: 20, cutBy: 'cap' });
    expect(fitList(list(30), { maxItems: 20, agentLimit: 30, projected: false })).toMatchObject({ shown: 30, cap: 30, cutBy: null });
    expect(fitList(list(150), { agentLimit: 500, projected: false })).toMatchObject({ shown: LIST_ITEMS_CEILING, cap: LIST_ITEMS_CEILING, cutBy: 'cap', overCeiling: true });
  });

  it('the byte budget is 64 KB without an overlay maxBytes (as in 0.4.1); an overlay maxBytes applies between 24 KB and 64 KB; fields get 64 KB', () => {
    expect(LIST_BUDGET_FLOOR).toBe(24 * 1024);
    expect(LIST_BUDGET_MAX).toBe(64 * 1024);
    expect(fitList(list(1), { projected: false })!.budget).toBe(64 * 1024);
    // a lower overlay maxBytes is raised to the 24 KB floor
    expect(fitList(list(1), { maxBytes: 8192, projected: false })!.budget).toBe(24 * 1024);
    expect(fitList(list(1), { maxBytes: 24 * 1024 - 1, projected: false })!.budget).toBe(24 * 1024);
    expect(fitList(list(1), { maxBytes: 40_000, projected: false })!.budget).toBe(40_000);
    expect(fitList(list(1), { maxBytes: 1_000_000, projected: false })!.budget).toBe(64 * 1024);
    expect(fitList(list(1), { maxBytes: 8192, projected: true })!.budget).toBe(64 * 1024);
  });

  it('large nested values are left out of every item before any item is dropped', () => {
    const full = list(25, 1300);
    const f = fitList(full, { maxBytes: 8192, agentLimit: 25, projected: false })!;
    expect(f).toMatchObject({ total: 25, shown: 25, cutBy: null, dropped: ['meta'] });
    expect((f.value as { data: unknown[] }).data[0]).toEqual({ id: 'it_0', n: 0 });
    expect(jsonBytes(f.value)).toBeLessThanOrEqual(24 * 1024);
    expect(f.totalBytes).toBeGreaterThan(f.returnedBytes);
  });

  it('long strings are clipped; when even that does not fit, the longest prefix of items that fits (at least one)', () => {
    const f = fitList(list(1000, 0, 500), { maxBytes: 8192, projected: false })!;
    expect(f.cutBy).toBe('bytes');
    expect(f.dropped).toEqual(['text']);
    expect(f.shown).toBeGreaterThan(100);
    expect(f.shown).toBeLessThan(1000);
    expect(jsonBytes(f.value)).toBeLessThanOrEqual(24 * 1024);
    const one = fitList([{ id: 1, blob: 'x'.repeat(100_000) }], { projected: false })!;
    // without an overlay maxBytes the same list gets 64 KB
    const wide = fitList(list(1000, 0, 500), { projected: false })!;
    expect(wide.shown).toBeGreaterThan(f.shown);
    expect(jsonBytes(wide.value)).toBeLessThanOrEqual(64 * 1024);
    expect(one.shown).toBe(1);
  });

  it('R-09: when items are cut by size anyway, the items shown keep their nested values (GeoJSON properties)', () => {
    const feature = (i: number) => ({ type: 'Feature', id: i, updated: '2026-12-01T00:00:00Z', source: 'road-weather', geometry: { type: 'Point', coordinates: [24.9, 60.1] }, properties: { id: i, name: `station_${i}`, collectionStatus: 'GATHERING', state: null, dataUpdatedTime: '2026-12-01T00:00:00Z', municipality: 'Helsinki', province: 'Uusimaa', sensors: [1, 2, 3, 4, 5, 6] } });
    const full = { type: 'FeatureCollection', features: Array.from({ length: 800 }, (_, i) => feature(i + 1)) };
    const f = fitList(full, { projected: false })!;
    expect(f.cutBy).toBe('bytes');
    expect(f.dropped).toEqual([]);
    expect(f.shown).toBeGreaterThanOrEqual(10);
    expect((f.value as { features: unknown[] }).features[0]).toEqual(feature(1));
    expect(jsonBytes(f.value)).toBeLessThanOrEqual(64 * 1024);
    // items whose nested values are so large that fewer than 10 would fit keep the compact form
    const huge = fitList(list(400, 9000), { projected: false })!;
    expect(huge.dropped).toEqual(['meta']);
    expect(huge.shown).toBeGreaterThan(10);
  });

  it('values without a list are left to the caller', () => {
    expect(fitList({ id: 1, name: 'x' }, { projected: false })).toBeNull();
  });
});

describe('listMarks: every cut says so, with one call for the rest', () => {
  const tool = listTool();
  const plan = pagingPlan(tool);
  const page = { count: 0, total: null, has_more: false, next_cursor: null };

  it('cut by the item cap: all items in one call with limit lifted', () => {
    const full = list(30);
    const fit = fitList(full, { maxItems: 20, projected: false })!;
    const m = listMarks({ tool, plan, args: {}, fit, full, page: { ...page, count: 20, has_more: true, next_cursor: 'c_x' }, signals: null, shaping: { maxItems: 20 } });
    expect(m.truncated).toEqual({ items_omitted: 10, omitted_bytes: fit.totalBytes - fit.returnedBytes, next: { tool: 'list_things', args: { limit: 30 } } });
    expect(m.hints).toEqual(['Showing 20 of 30 items (20 per call by default). All 30 in one call: truncated.next.']);
  });

  it('cut by bytes: all items with their scalar fields in one call; else the cursor', () => {
    const full = list(400, 0, 300);
    const fit = fitList(full, { agentLimit: 400, projected: false })!;
    const m = listMarks({ tool, plan, args: { limit: 400 }, fit, full, page: { ...page, next_cursor: 'c_x' }, signals: null, agentLimit: 400, shaping: {} });
    expect(fit.overCeiling).toBe(true);
    // over the ceiling: only the cursor reaches the rest
    expect(m.truncated?.next).toEqual({ tool: 'list_things', args: { limit: 400, cursor: 'c_x' } });
    // 40 items of 10 scalar 100-char fields under an 8 KB overlay maxBytes (raised to 24 KB): over 24 KB even clipped, but their scalar projection fits 64 KB
    const wide = (i: number) => ({ id: `w_${i}`, ...Object.fromEntries(Array.from({ length: 10 }, (_, k) => [`f${k}`, 'v'.repeat(100)])) });
    const full2 = { data: Array.from({ length: 40 }, (_, i) => wide(i)) };
    const fit2 = fitList(full2, { maxBytes: 8192, projected: false })!;
    expect(fit2.cutBy).toBe('bytes');
    const m2 = listMarks({ tool, plan, args: { limit: 40 }, fit: fit2, full: full2, page, signals: null, agentLimit: 40, shaping: { maxBytes: 8192 } });
    expect(m2.truncated?.next).toEqual({ tool: 'list_things', args: { limit: 40, fields: ['id', ...Array.from({ length: 10 }, (_, k) => `f${k}`)].slice(0, 12) } });
    expect(m2.hints[0]).toMatch(/^Showing \d+ of 40 items \(size budget\)\. All 40 in one call: truncated\.next\.$/);
    // a stored page: the cursor only
    const m3 = listMarks({ tool, plan, args: { cursor: 'c_old' }, fit: fit2, full: full2, page: { ...page, next_cursor: 'c_new' }, signals: null, shaping: { maxBytes: 8192 }, stored: true });
    expect(m3.truncated?.next).toEqual({ tool: 'list_things', args: { cursor: 'c_new' } });
    expect(m3.hints[0]).toMatch(/^Showing \d+ of the remaining 40 items \(size budget\)\. Next items: truncated\.next/);
  });

  it('only nested fields left out: every item, and the fields call that returns them', () => {
    const full = list(25, 1300);
    const fit = fitList(full, { maxBytes: 8192, agentLimit: 25, projected: false })!;
    const m = listMarks({ tool, plan, args: { limit: 25 }, fit, full, page, signals: null, agentLimit: 25, shaping: { maxBytes: 8192 } });
    expect(m.truncated).toEqual({ fields: ['meta'], omitted_bytes: fit.totalBytes - fit.returnedBytes, next: { tool: 'list_things', args: { limit: 25, fields: ['id', 'meta'] } } });
    expect(m.hints).toEqual(['All 25 items; large fields left out to fit: meta. truncated.next returns them.']);
  });

  it("the upstream's default page stopped short: limit can go higher (only without the agent's limit)", () => {
    const full = list(10);
    const fit = fitList(full, { projected: false })!;
    const signals = { more: true, next: null, total: null, first: true };
    expect(listMarks({ tool, plan, args: {}, fit, full, page, signals, shaping: {} }).hints).toEqual(['The API returned its default page (10 items) and has more: pass limit (up to 100) for more per call.']);
    expect(listMarks({ tool, plan, args: { limit: 10 }, fit, full, page, signals, agentLimit: 10, shaping: {} }).hints).toEqual([]);
    expect(listMarks({ tool, plan, args: {}, fit, full, page, signals: { ...signals, more: false }, shaping: {} }).hints).toEqual([]);
    expect(sizeMaximum(listTool([{ name: 'limit', maximum: 50 }]), pagingPlan(listTool([{ name: 'limit', maximum: 50 }])))).toBe(50);
  });

  it('fields that match nothing are named first', () => {
    const full = list(3);
    const fit = fitList(full, { projected: false })!;
    const m = listMarks({ tool, plan, args: { fields: ['name'] }, fit, full, page, signals: null, shaping: {}, fields: { fields: ['name'], missing: ['name'], available: ['id', 'n'], fellBack: true } });
    expect(m.hints).toEqual(['fields: no item has name; showing the default fields. Item fields: id, n.']);
    expect(m.truncated).toBeNull();
  });
});

describe('fields on lists', () => {
  const wrapped = { total_count: 2, repositories: [{ id: 1, owner: { login: 'a' } }, { id: 2, owner: { login: 'b' } }] };

  it('a wrapper prefix is read per item; paths no item has are named', () => {
    expect(checkFields(['repositories[].id', 'repositories.owner.login', 'repositories[].name'], wrapped, true)).toEqual({ fields: ['id', 'owner.login', 'name'], missing: ['name'], available: ['id', 'owner'] });
    expect(checkFields(['data.0.id'], { data: [{ id: 1 }], has_more: false }, true)).toMatchObject({ fields: ['id'], missing: [] });
    expect(checkFields(['[].id', 'x'], [{ id: 1 }], true)).toEqual({ fields: ['id', 'x'], missing: ['x'], available: ['id'] });
    // an object (not a list)
    expect(checkFields(['plan', 'id'], { id: 1 }, false)).toEqual({ fields: ['plan', 'id'], missing: ['plan'], available: ['id'] });
    // nothing to check against
    expect(checkFields(['a'], { data: [] }, true).missing).toEqual([]);
  });

  it('scalar keys put id first; idKey', () => {
    expect(scalarKeys([{ name: 'a', id: 1, nested: {} }])).toEqual(['id', 'name']);
    expect(idKey({ data: [{ number: 3, title: 'x' }] })).toBe('number');
    expect(idKey({ id: 1 })).toBeNull();
  });

  it('joinHints keeps the first sentence and adds the next ones while they fit', () => {
    expect(joinHints(['a.', undefined, 'b.'], 200)).toBe('a. b.');
    expect(joinHints(['x'.repeat(190), 'b'.repeat(20)], 200)).toBe('x'.repeat(190));
    expect(joinHints([], 200)).toBeUndefined();
  });
});

describe('includeAsFields / insideFields (response.strict)', () => {
  const t = (flatten?: Record<string, string>) => ({ shaping: { include: [], ...(flatten ? { flatten } : {}) } });
  it('names include per item: root lists, wrapper lists (plain key or []), whole items; wrapper fields are left out', () => {
    expect(includeAsFields(t(), ['[].id', 'name', 'address.city'], true, null)).toEqual(['id', 'name', 'address.city']);
    expect(includeAsFields(t(), ['data[].id', 'data.name', 'total'], true, 'data')).toEqual(['id', 'name']);
    expect(includeAsFields(t(), ['data'], true, 'data')).toEqual(['']);
    expect(includeAsFields(t(), ['user.login', 'tags[].name'], false)).toEqual(['user.login', 'tags.name']);
  });
  it('shows flattened names', () => {
    expect(includeAsFields(t({ '[].user.login': 'author' }), ['[].id', '[].user.login'], true, null)).toEqual(['id', 'author']);
    expect(includeAsFields(t({ 'data[].user.login': 'author' }), ['data.user'], true, 'data')).toEqual(['user', 'author']);
  });
  it('a where path is inside when an allowed field covers it (or it covers one); nothing else', () => {
    expect(insideFields('address.city', ['id', 'address.city'])).toBe(true);
    expect(insideFields('address', ['address.city'])).toBe(true);
    expect(insideFields('address.city', ['address'])).toBe(true);
    expect(insideFields('lines[0].sku', ['lines.sku'])).toBe(true);
    expect(insideFields('personalId', ['id', 'name'])).toBe(false);
    expect(insideFields('identity', ['id'])).toBe(false);
    expect(insideFields('anything', [''])).toBe(true);
  });
});
