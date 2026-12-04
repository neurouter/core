import { describe, expect, it } from 'vitest';
import type { HttpBinding, ToolDef } from '@neurouter/shared';
import { compileText, spec31 } from './test/fixtures.js';
import { leadSentences } from './describe.js';
import { buildMockModel } from './mock/model.js';
import { handleMockRequest } from './mock/handler.js';
import { MockStore } from './mock/store.js';
import { paramArgName } from './openapi/compile-openapi.js';

const http = (t: ToolDef | undefined) => t!.binding as HttpBinding;
const byName = (tools: ToolDef[], name: string) => tools.find((t) => t.name === name)!;
const json = (schema: unknown) => ({ description: 'ok', content: { 'application/json': { schema } } });

/** Twilio's shape: range bounds declared as their own parameters, and `{Sid}.json` path segments. */
const TWILIO_LIKE = spec31({
  '/2010-04-01/Accounts/{AccountSid}/Messages.json': {
    parameters: [{ name: 'AccountSid', in: 'path', required: true, schema: { type: 'string' } }],
    get: {
      operationId: 'ListMessage',
      summary: 'List messages',
      parameters: [
        { name: 'DateSent', in: 'query', description: 'Filter by Message `sent_date`.', schema: { type: 'string', format: 'date-time' } },
        { name: 'DateSent<', in: 'query', description: 'Filter by Message `sent_date`.', schema: { type: 'string', format: 'date-time' } },
        { name: 'DateSent>', in: 'query', description: 'Filter by Message `sent_date`.', schema: { type: 'string', format: 'date-time' } },
        { name: 'PageSize', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 1000 } },
      ],
      responses: { '200': json({ type: 'object', properties: { messages: { type: 'array', items: { $ref: '#/components/schemas/Message' } }, next_page_uri: { type: ['string', 'null'] } } }) },
    },
  },
  '/2010-04-01/Accounts/{AccountSid}/Messages/{Sid}.json': {
    parameters: [
      { name: 'AccountSid', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'Sid', in: 'path', required: true, schema: { type: 'string' } },
    ],
    get: { operationId: 'FetchMessage', summary: 'Fetch a message', responses: { '200': json({ $ref: '#/components/schemas/Message' }) } },
    delete: { operationId: 'DeleteMessage', summary: 'Delete a message', responses: { '204': { description: 'deleted' } } },
  },
}, { schemas: { Message: { type: 'object', properties: { sid: { type: 'string' }, body: { type: 'string' }, date_sent: { type: 'string' } } } } });

/** Asana's shape: `offset` is an opaque token, returned in `next_page: {offset, path, uri}` (null on the last page). */
const ASANA_LIKE = spec31({
  '/projects/{project_gid}/sections': {
    parameters: [{ name: 'project_gid', in: 'path', required: true, schema: { type: 'string' }, example: '1331' }],
    get: {
      operationId: 'getSectionsForProject',
      summary: 'Get sections in a project',
      description: 'Required scope: projects:read\n\nReturns the compact records for all sections in the specified project.',
      parameters: [
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
        { name: 'offset', in: 'query', description: 'Offset token.', schema: { type: 'string' }, example: 'eyJ0eXAiOJiKV1iQLCJhbGciOiJIUzI1NiJ9' },
      ],
      responses: {
        '200': json({
          type: 'object',
          properties: {
            data: { type: 'array', items: { type: 'object', properties: { gid: { type: 'string' }, name: { type: 'string' }, resource_type: { type: 'string' } } } },
            next_page: { type: 'object', nullable: true, properties: { offset: { type: 'string' }, path: { type: 'string' }, uri: { type: 'string' } } },
          },
        }),
      },
    },
  },
});

describe('P1b-03: range bounds declared as separate parameters stay separate arguments', () => {
  it('`DateSent`, `DateSent<`, `DateSent>` → date_sent, date_sent_before, date_sent_after, each bound to its exact name', async () => {
    const r = await compileText(TWILIO_LIKE);
    const t = byName(r.tools, 'list_message');
    const query = http(t).params.filter((p) => p.in === 'query').map((p) => [p.arg, p.name]);
    expect(query).toEqual([
      ['date_sent', 'DateSent'],
      ['date_sent_before', 'DateSent<'],
      ['date_sent_after', 'DateSent>'],
      ['page_size', 'PageSize'],
    ]);
    const props = t.inputSchema.properties as Record<string, { description?: string }>;
    expect(Object.keys(props)).toEqual(['account_sid', 'date_sent', 'date_sent_before', 'date_sent_after', 'page_size']);
    expect(props.date_sent_before!.description).toMatch(/^Upper bound \(sent as `DateSent<=value`\)/);
    expect(props.date_sent_after!.description).toMatch(/^Lower bound/);
    // no two parameters of any tool share an argument
    for (const tool of r.tools) {
      const args = http(tool).params.map((p) => p.arg);
      expect(new Set(args).size, tool.name).toBe(args.length);
    }
  });

  it('names operator suffixes by meaning: dates before/after, others max/min; plain names unchanged', () => {
    expect(paramArgName('StartTime<', { type: 'string', format: 'date-time' })).toBe('start_time_before');
    expect(paramArgName('Price>', { type: 'number' })).toBe('price_min');
    expect(paramArgName('Price<=', { type: 'number' })).toBe('price_max');
    expect(paramArgName('PageSize', { type: 'integer' })).toBe('page_size');
  });

  it('two names in one location that still snake-case alike get numbered arguments and a warning', async () => {
    const r = await compileText(spec31({ '/x': { get: { operationId: 'x', parameters: [{ name: 'fooBar', in: 'query', schema: { type: 'string' } }, { name: 'foo_bar', in: 'query', schema: { type: 'string' } }], responses: { '200': json({ type: 'object' }) } } } }));
    expect(http(r.tools[0]).params.map((p) => [p.arg, p.name])).toEqual([['query_foo_bar', 'fooBar'], ['query_foo_bar_2', 'foo_bar']]);
    expect(r.diagnostics.filter((d) => d.code === 'param_name_collision')).toHaveLength(1);
  });
});

describe('P1b-05: the mock matches a path parameter with a literal suffix in its segment', () => {
  it('`/Messages/{Sid}.json` answers (it was a 404), reading the item the list holds', async () => {
    const r = await compileText(TWILIO_LIKE);
    const model = buildMockModel(r.tools);
    const store = new MockStore();
    const list = await handleMockRequest(model, store, 'tw', { method: 'GET', path: '/2010-04-01/Accounts/AC123/Messages.json' });
    expect(list.status).toBe(200);
    const first = (list.body as { messages: Array<{ sid: string }> }).messages[0]!;
    const one = await handleMockRequest(model, store, 'tw', { method: 'GET', path: `/2010-04-01/Accounts/AC123/Messages/${first.sid}.json` });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect((one.body as { sid: string }).sid).toBe(first.sid);
    const missing = await handleMockRequest(model, store, 'tw', { method: 'GET', path: '/2010-04-01/Accounts/AC123/Messages/SMnope.json' });
    expect(missing.status).toBe(404);
    expect((missing.body as { detail: string }).detail).not.toMatch(/No mock operation/);
    expect((await handleMockRequest(model, store, 'tw', { method: 'DELETE', path: `/2010-04-01/Accounts/AC123/Messages/${first.sid}.json` })).status).toBe(204);
  });
});

describe('P1b-01: the mock pages a string-typed offset with opaque tokens, like the real API', () => {
  it('issues tokens in next_page.offset, follows them to the last page (next_page: null), and rejects an item count', async () => {
    const r = await compileText(ASANA_LIKE);
    const model = buildMockModel(r.tools);
    const store = new MockStore();
    const ns = 'asana';
    const path = '/projects/p1/sections';
    const seen: string[] = [];
    let token: string | null = null;
    let pages = 0;
    do {
      const res = await handleMockRequest(model, store, ns, { method: 'GET', path: `${path}?limit=2${token ? `&offset=${encodeURIComponent(token)}` : ''}` });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const body = res.body as { data: Array<{ gid: string }>; next_page: { offset: string; path: string } | null };
      seen.push(...body.data.map((d) => d.gid));
      token = body.next_page?.offset ?? null;
      if (token) {
        expect(token).not.toMatch(/^\d+$/);
        expect(body.next_page!.path).toContain(`offset=${encodeURIComponent(token)}`);
      }
      pages++;
    } while (token && pages < 50);
    expect(token).toBeNull();
    // every generated item once, two per page (generated gids may repeat, so count rather than dedupe)
    expect(seen).toHaveLength(50);
    expect(pages).toBe(25);
    // a number where the token goes: rejected as the real API does
    const bad = await handleMockRequest(model, store, ns, { method: 'GET', path: `${path}?limit=2&offset=2` });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('pagination token is invalid');
  });
});

describe('P1b-10: the purpose skips a scope line after the summary', () => {
  it('reads the effect paragraph, not "Required scope: …"', async () => {
    expect(leadSentences('Get tasks from a project\n\nRequired scope: tasks:read\n\nReturns the compact task records for all tasks within the given project.')).toBe('Returns the compact task records for all tasks within the given project.');
    const r = await compileText(ASANA_LIKE);
    expect(leadSentences(byName(r.tools, 'get_sections_for_project').description)).toMatch(/^Returns the compact records/);
  });
});
