import type { ToolDef } from '@neurouter/shared';
import { describe, expect, it } from 'vitest';
import { buildError } from './envelope/errors.js';
import { applyPosition, nextSignals, pagingPlan, v2InputSchema } from './paging/plan.js';
import { checkFields } from './paging/fit.js';
import { projectFields } from './paging/fields.js';
import { ArgValidator } from './pipeline/arg-validate.js';

type P = { name: string; in?: 'query' | 'path'; schema?: Record<string, unknown> };

function tool(name: string, path: string, params: P[], outputSchema: Record<string, unknown>, extra: Partial<ToolDef> = {}): ToolDef {
  return {
    name,
    pyName: `t.${name}`,
    title: name,
    description: name,
    kind: 'operation' as ToolDef['kind'],
    inputSchema: { type: 'object', additionalProperties: false, properties: Object.fromEntries(params.map((p) => [p.name, p.schema ?? { type: 'string' }])), required: params.filter((p) => p.in === 'path').map((p) => p.name) },
    outputSchema,
    binding: { type: 'http', method: 'GET', pathTemplate: path, params: params.map((p) => ({ arg: p.name, in: p.in ?? 'query', name: p.name, required: p.in === 'path' })), successStatuses: [200], responseContentType: 'application/json', security: [] },
    risk: { readOnly: true, destructive: false, idempotent: true, openWorld: true, write: false },
    tags: [],
    hidden: false,
    pinned: false,
    deprecated: false,
    examples: [],
    pySignature: '',
    sourceRef: { pointer: '' },
    overlayApplied: [],
    key: name,
    defHash: `h-${name}`,
    ...extra,
  };
}

const NEXT_PAGE = { type: ['object', 'null'], properties: { offset: { type: 'string' }, path: { type: 'string' }, uri: { type: 'string' } } };
const SECTIONS_OUT = { type: 'object', properties: { data: { type: 'array', items: { type: 'object' } }, next_page: NEXT_PAGE } };
/** Asana `get_sections_for_project`: `offset` is a string token the response returns in `next_page.offset`. */
const sections = tool('get_sections_for_project', '/projects/{project_gid}/sections', [{ name: 'project_gid', in: 'path' }, { name: 'limit', schema: { type: 'integer' } }, { name: 'offset', schema: { type: 'string' } }], SECTIONS_OUT, { examples: [{ arguments: { project_gid: '1331' } }] });
/** The same API, with `offset` declared without a string type: the response's `next_page.offset` still makes it a token. */
const untyped = tool('get_tags', '/tags', [{ name: 'limit', schema: { type: 'integer' } }, { name: 'offset', schema: {} }], SECTIONS_OUT);
/** PokeAPI / PRH: a numeric offset, item arithmetic. */
const numeric = tool('list_pokemon', '/pokemon', [{ name: 'limit', schema: { type: 'integer', default: 20 } }, { name: 'offset', schema: { type: 'integer' } }], { type: 'object', properties: { count: { type: 'integer' }, results: { type: 'array', items: { type: 'object' } } } });

const page = (n: number, next: unknown) => ({ data: Array.from({ length: n }, (_, i) => ({ gid: String(100 + i) })), next_page: next });
const BASE = 'https://app.example.com/api/1.0';

describe('P1b-01: a string offset is a page token, not an item count', () => {
  it('classifies a string-typed `offset` (or one the response returns in next_page) as the cursor, not an offset', () => {
    for (const t of [sections, untyped]) {
      const plan = pagingPlan(t);
      expect(plan.cursor, t.name).toMatchObject({ arg: 'offset', name: 'offset' });
      expect(plan.offset, t.name).toBeUndefined();
      expect(plan.replaced).toEqual(['offset']);
      expect(Object.keys(v2InputSchema(t).properties as object)).toContain('cursor');
    }
    expect(pagingPlan(numeric)).toMatchObject({ offset: { arg: 'offset' } });
    expect(pagingPlan(numeric).cursor).toBeUndefined();
  });

  it('takes the next token from next_page.offset and puts it back as `offset` (no arithmetic)', () => {
    const plan = pagingPlan(sections);
    const s = nextSignals(plan, { project_gid: 'p', limit: 2 }, page(2, { offset: 'eyJ0b2tlbiI6Mn0', path: '/projects/p/sections?limit=2&offset=eyJ0b2tlbiI6Mn0', uri: `${BASE}/projects/p/sections?limit=2&offset=eyJ0b2tlbiI6Mn0` }), {}, BASE, undefined);
    expect(s).toMatchObject({ more: true, next: { k: 'u', v: 'eyJ0b2tlbiI6Mn0' }, first: true });
    const args: Record<string, unknown> = { project_gid: 'p', limit: 2 };
    applyPosition(sections, plan, args, s.next!);
    expect(args).toEqual({ project_gid: 'p', limit: 2, offset: 'eyJ0b2tlbiI6Mn0' });
  });

  it('`next_page: null` is the last page, even when the page is full', () => {
    const s = nextSignals(pagingPlan(sections), { project_gid: 'p', limit: 1, offset: 'eyJ0b2tlbiI6MX0' }, page(1, null), {}, BASE, undefined);
    expect(s).toMatchObject({ more: false, next: null, first: false });
  });

  it('numeric offsets keep their arithmetic (PokeAPI, PRH)', () => {
    const plan = pagingPlan(numeric);
    const body = { count: 45, results: Array.from({ length: 20 }, () => ({})) };
    expect(nextSignals(plan, { limit: 20, offset: 20 }, body, {}, BASE, 20)).toMatchObject({ more: true, next: { k: 'o', n: 40 } });
    expect(nextSignals(plan, { limit: 20, offset: 40 }, { count: 45, results: [{}, {}, {}, {}, {}] }, {}, BASE, 20)).toMatchObject({ more: false });
  });
});

describe('P1b-06 / P1b-07: error.next never invents ids and never repeats the failing call', () => {
  const EC = { env: 'live', tools: [sections] };

  it('a rejected page restarts the same query on page 1 with the caller\'s arguments, not the spec example', () => {
    const args = { project_gid: '4400000000000001', limit: 1, cursor: 'c_expired' };
    const e = buildError({ code: 'upstream_validation', message: 'x', tool: sections, name: sections.name, args, upstream: { status: 400, body: { errors: [{ message: 'offset: Your pagination token is invalid.' }] } } }, EC);
    expect(e.code).toBe('upstream_rejected');
    expect(e.next).toEqual([{ tool: 'get_sections_for_project', args: { project_gid: '4400000000000001', limit: 1 } }]);
    expect(JSON.stringify(e.next)).not.toContain('1331');
  });

  it('any other rejection: no next call (the fix is in upstream.detail), never the example', () => {
    const e = buildError({ code: 'upstream_validation', message: 'x', tool: sections, name: sections.name, args: { project_gid: '42' }, upstream: { status: 400, body: { errors: [{ message: 'project: Not a recognized ID' }] } } }, EC);
    expect(e.next).toEqual([]);
  });

  it('invalid_args: no corrected call that is the same call (a nested issue) or that fails the same pattern', () => {
    const nested = tool('list_states', '/states', [{ name: 'filter', schema: { type: 'object', properties: { priority: { type: 'object', properties: { lte: { type: 'integer' } } } } } }], { type: 'array' });
    const v = new ArgValidator();
    const a = { filter: { priority: { lte: 'high' } } };
    const c = v.check(nested.defHash, nested.inputSchema, a);
    expect(c.ok).toBe(false);
    const e = buildError({ code: 'invalid_args', message: 'x', tool: nested, name: nested.name, args: a, issues: c.ok ? [] : c.issues }, { env: 'live', tools: [nested] });
    expect(e.next).toEqual([]);
    // the example fails the pattern the value failed: not offered
    const patterned = tool('list_calls', '/calls', [{ name: 'status', schema: { type: 'string', pattern: '^[a-z]+$', examples: ['NOT-OK'] } }], { type: 'array' });
    const b = { status: 'BAD' };
    const cb = v.check(patterned.defHash, patterned.inputSchema, b);
    const eb = buildError({ code: 'invalid_args', message: 'x', tool: patterned, name: patterned.name, args: b, issues: cb.ok ? [] : cb.issues }, { env: 'live', tools: [patterned] });
    expect(eb.next).toEqual([{ tool: 'list_calls', args: {} }]);
  });

  it('invalid_args: the page size keeps the name the agent uses (`limit`, not the upstream `page_size`)', () => {
    const t = tool('list_message', '/Messages.json', [{ name: 'page_size', schema: { type: 'integer', minimum: 1, maximum: 1000 } }, { name: 'page_token' }, { name: 'status', schema: { type: 'string', enum: ['sent', 'failed'] } }], { type: 'object', properties: { messages: { type: 'array', items: { type: 'object' } } } });
    expect(pagingPlan(t).names.limit).toBe('limit');
    const a = { page_size: 5, status: 'sant' };
    const c = new ArgValidator().check(t.defHash, t.inputSchema, a);
    const e = buildError({ code: 'invalid_args', message: 'x', tool: t, name: t.name, args: a, issues: c.ok ? [] : c.issues }, { env: 'live', tools: [t] });
    expect(e.next).toEqual([{ tool: 'list_message', args: { limit: 5, status: 'sent' } }]);
  });

  it('P1b-12: a 403 says access was denied, not that the credential was refused', () => {
    const e = buildError({ code: 'upstream_auth', message: 'x', tool: sections, name: sections.name, args: { project_gid: '1' }, upstream: { status: 403, body: { message: 'Resource not accessible with Test Account Credentials' } } }, EC);
    expect(e.message).toBe('The API denied access (403) to get_sections_for_project for this credential; nothing changed. See upstream.');
    expect(e.upstream?.detail).toContain('Test Account Credentials');
  });
});

describe('P1b-08: a `format` does not block a call', () => {
  it('`YYYY-MM-DD` for a date-time and `now` pass; types and patterns still fail', () => {
    const v = new ArgValidator();
    const s = { type: 'object', additionalProperties: false, properties: { date_sent: { type: 'string', format: 'date-time' }, completed_since: { type: 'string', format: 'date-time' }, sid: { type: 'string', pattern: '^SM' } } };
    expect(v.check('h-fmt', s, { date_sent: '2026-12-01', completed_since: 'now' })).toEqual({ ok: true });
    const bad = v.check('h-fmt', s, { date_sent: '2026-12-01', sid: 'XX' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues.map((i) => i.keyword)).toEqual(['pattern']);
  });
});

describe('P1b-09: `fields` reads inside a one-key envelope (Asana `{data: {…}}`)', () => {
  const user = { data: { gid: '1', name: 'Ada', email: 'ada@example.com', workspaces: [{ gid: 'w' }] } };
  it('projects `name` as `data.name` and reports nothing missing', () => {
    const c = checkFields(['gid', 'name'], user, false);
    expect(c.missing).toEqual([]);
    expect(projectFields(user, c.fields, false)).toEqual({ data: { gid: '1', name: 'Ada' } });
    expect(projectFields(user, ['name'], false)).toEqual({ data: { name: 'Ada' } });
    // paths that name the envelope are unchanged
    expect(projectFields(user, ['data.email'], false)).toEqual({ data: { email: 'ada@example.com' } });
    // P3-01: a payload with one object field next to scalars reads inside it too; with two object fields nothing is guessed
    expect(projectFields({ id: 1, data: { name: 'x' } }, ['name'], false)).toEqual({ data: { name: 'x' } });
    expect(projectFields({ id: 1, data: { name: 'x' } }, ['id', 'name'], false)).toEqual({ id: 1, data: { name: 'x' } });
    expect(projectFields({ a: { name: 'x' }, b: { name: 'y' } }, ['name'], false)).toEqual({});
  });
});
