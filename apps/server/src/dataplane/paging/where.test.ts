import { describe, expect, it } from 'vitest';
import { argSignature } from '../mcp/dispatch.js';
import { applyWhere, matches, pageFilter, parseWhere, valuesAt, whereHint, whereSchema, WHERE_MAX_FIELDS, WHERE_SCHEMA_MAX_BYTES } from './where.js';

describe('parseWhere', () => {
  it('a value is eq; one operator object per field; ranges combine', () => {
    expect(parseWhere({ status: 'failed', n: 3, ok: true, gone: null })).toEqual({ where: { status: { eq: 'failed' }, n: { eq: 3 }, ok: { eq: true }, gone: { eq: null } }, issue: null });
    expect(parseWhere({ a: { in: ['x', 1] }, b: { ne: 'y' }, c: { contains: 'z' }, d: { exists: false }, e: { gte: 10, lt: '2026-01-01' }, f: { eq: 'v' } }).where).toEqual({
      a: { in: ['x', 1] },
      b: { ne: 'y' },
      c: { contains: 'z' },
      d: { exists: false },
      e: { gte: 10, lt: '2026-01-01' },
      f: { eq: 'v' },
    });
  });

  it('absent or empty is no filter', () => {
    expect(parseWhere(undefined)).toEqual({ where: null, issue: null });
    expect(parseWhere(null)).toEqual({ where: null, issue: null });
    expect(parseWhere({})).toEqual({ where: null, issue: null });
  });

  it('malformed parts are one issue naming the field and the allowed shapes', () => {
    expect(parseWhere('status=failed').issue).toMatch(/^must be an object/);
    expect(parseWhere([1]).issue).toMatch(/^must be an object/);
    expect(parseWhere({ amount: { between: [1, 2] } }).issue).toMatch(/^amount: use a value, or one of/);
    expect(parseWhere({ amount: { gt: 1, in: [2] } }).issue).toMatch(/^amount:/);
    expect(parseWhere({ a: { in: 'x' } }).issue).toMatch(/^a:/);
    expect(parseWhere({ a: { contains: 3 } }).issue).toMatch(/^a:/);
    expect(parseWhere({ a: { exists: 'yes' } }).issue).toMatch(/^a:/);
    expect(parseWhere({ a: { gt: {} } }).issue).toMatch(/^a:/);
    expect(parseWhere({ a: [1, 2] }).issue).toMatch(/^a:/);
    expect(parseWhere({ ' ': 1 }).issue).toMatch(/^invalid field/);
    expect(parseWhere(Object.fromEntries(Array.from({ length: WHERE_MAX_FIELDS + 1 }, (_, i) => [`f${i}`, 1]))).issue).toBe(`at most ${WHERE_MAX_FIELDS} fields`);
  });
});

describe('matches', () => {
  const item = { id: 'tu_1', status: 'Failed', amount: 1500, cents: '250', live: false, created: '2026-11-02T10:00:00Z', owner: { login: 'octocat' }, labels: [{ name: 'bug' }, { name: 'ui' }], tags: ['a', 'b'], note: null };
  const m = (w: Record<string, unknown>) => matches(item, parseWhere(w).where!);

  it('eq: strings case-insensitive, numbers and numeric strings as numbers, booleans by value, null', () => {
    expect(m({ status: 'failed' })).toBe(true);
    expect(m({ status: 'succeeded' })).toBe(false);
    expect(m({ amount: '1500' })).toBe(true);
    expect(m({ cents: 250 })).toBe(true);
    expect(m({ live: 'false' })).toBe(true);
    expect(m({ note: null })).toBe(true);
    expect(m({ status: null })).toBe(false);
  });

  it('in, ne, contains, exists', () => {
    expect(m({ status: { in: ['succeeded', 'FAILED'] } })).toBe(true);
    expect(m({ status: { in: ['succeeded'] } })).toBe(false);
    expect(m({ status: { ne: 'failed' } })).toBe(false);
    expect(m({ status: { ne: 'pending' } })).toBe(true);
    expect(m({ 'owner.login': { contains: 'CTO' } })).toBe(true);
    expect(m({ amount: { contains: '50' } })).toBe(true);
    expect(m({ note: { exists: false } })).toBe(true);
    expect(m({ missing: { exists: false } })).toBe(true);
    expect(m({ 'owner.login': { exists: true } })).toBe(true);
  });

  it('ranges: numbers, numeric strings and ISO dates; a value that cannot compare does not match', () => {
    expect(m({ amount: { gte: 1500, lt: 2000 } })).toBe(true);
    expect(m({ amount: { gt: 1500 } })).toBe(false);
    expect(m({ cents: { lte: 250 } })).toBe(true);
    expect(m({ created: { gte: '2026-11-01', lt: '2026-11-03' } })).toBe(true);
    expect(m({ created: { lt: '2026-11-01' } })).toBe(false);
    expect(m({ status: { gt: 1 } })).toBe(false);
  });

  it('paths through arrays match any element; every condition must hold', () => {
    expect(m({ 'labels.name': 'bug' })).toBe(true);
    expect(m({ 'labels[].name': 'ui' })).toBe(true);
    expect(m({ 'labels.name': 'docs' })).toBe(false);
    expect(m({ tags: 'b' })).toBe(true);
    expect(m({ status: 'failed', 'labels.name': 'docs' })).toBe(false);
    expect(valuesAt(item, 'labels.name')).toEqual(['bug', 'ui']);
    expect(valuesAt(item, 'nope.x')).toEqual([]);
  });
});

describe('applyWhere', () => {
  const view = { object: 'list', data: [{ id: 'a', s: 'x' }, { id: 'b', s: 'y' }, { id: 'c', s: 'x' }], has_more: false };
  const raw = { object: 'list', data: [{ id: 'a', s: 'x', big: 1 }, { id: 'b', s: 'y', big: 2 }, { id: 'c', s: 'x', big: 3 }], has_more: false };

  it('tests the view, keeps the same items of the raw value, counts them', () => {
    const r = applyWhere(raw, view, parseWhere({ s: 'x' }).where!)!;
    expect(r.body).toEqual({ object: 'list', data: [raw.data[0], raw.data[2]], has_more: false });
    expect(r.view).toEqual({ object: 'list', data: [view.data[0], view.data[2]], has_more: false });
    expect(r).toMatchObject({ matched: 2, scanned: 3, unknown: [], available: ['id', 's'] });
    expect(pageFilter(r, false)).toEqual({ matched: 2, scanned: 3, more_upstream: false });
    expect(whereHint(r, false)).toBe('where: 2 of 3 items match (all items scanned).');
  });

  it('a field no item has is reported (only when there were items to scan)', () => {
    const r = applyWhere(raw, view, parseWhere({ colour: 'red', s: 'x' }).where!)!;
    expect(r).toMatchObject({ matched: 0, scanned: 3, unknown: ['colour'] });
    expect(pageFilter(r, true)).toEqual({ matched: 0, scanned: 3, more_upstream: true, unknown_fields: ['colour'] });
    expect(whereHint(r, true)).toBe('where: 0 of 3 items match; the API has more items: page.next_cursor (same where) filters the next page. No item has colour. Item fields: id, s.');
    const empty = applyWhere([], [], parseWhere({ colour: 'red' }).where!)!;
    expect(empty).toMatchObject({ matched: 0, scanned: 0, unknown: [] });
  });

  it('root arrays work; a value without a list is null', () => {
    expect(applyWhere([{ n: 1 }, { n: 2 }], [{ n: 1 }, { n: 2 }], parseWhere({ n: { gt: 1 } }).where!)).toMatchObject({ body: [{ n: 2 }], matched: 1, scanned: 2 });
    expect(applyWhere({ id: 1 }, { id: 1 }, parseWhere({ id: 1 }).where!)).toBeNull();
  });
});

describe('where in schemas and signatures', () => {
  it('the schema is typed (no open additionalProperties) and carries one example', () => {
    const s = whereSchema() as Record<string, any>;
    expect(s.additionalProperties).not.toBe(true);
    expect(Object.keys(s.additionalProperties.properties)).toEqual(['in', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists', 'eq']);
    expect(s.additionalProperties.additionalProperties).toBe(false);
    expect(s.description.match(/e\.g\./g)).toHaveLength(1);
    // it is on every list tool: small
    expect(JSON.stringify(s).length).toBeLessThanOrEqual(WHERE_SCHEMA_MAX_BYTES);
  });

  it('search hits show where? by name only, even past the argument cap', () => {
    const props = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`p${i}`, { type: 'string' }]));
    const sig = argSignature({ properties: { ...props, where: whereSchema() }, required: ['p0'] }, 12, ['where']);
    expect(sig.startsWith('p0*: string, p1?: string')).toBe(true);
    expect(sig).toContain(', where?, … 3 more');
    expect(argSignature({ properties: { status: { type: 'string' }, where: whereSchema() } }, 12, ['where'])).toBe('status?: string, where?');
    expect(argSignature({ properties: { status: { type: 'string' }, where: whereSchema() } })).toBe('status?: string, where?: object');
  });
});
