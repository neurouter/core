import { describe, expect, it } from 'vitest';
import type { HttpBinding, ToolDef } from '@neurouter/shared';
import { compileText, spec31 } from './test/fixtures.js';
import { detectErrorBody, errorRuleProblem, matchErrorBody, parseErrorWhen, statusOfErrorCode } from './error-body.js';
import { buildMockModel } from './mock/model.js';
import { handleMockRequest } from './mock/handler.js';
import { MockStore } from './mock/store.js';

const http = (t: ToolDef | undefined) => t!.binding as HttpBinding;
const byName = (tools: ToolDef[], name: string) => tools.find((t) => t.name === name);

/** Swagger 2.0 in Slack's style: `items: [A, B]` meaning "one of", and `{ok, error}` errors with HTTP 200. */
const SLACK_LIKE = JSON.stringify({
  swagger: '2.0',
  info: { title: 'Chat API', version: '1' },
  host: 'chat.example.com',
  basePath: '/api',
  schemes: ['https'],
  produces: ['application/json'],
  definitions: {
    objs_channel: {
      items: [
        { type: 'object', title: 'channel', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id', 'name'] },
        { type: 'object', title: 'direct message', properties: { id: { type: 'string' }, user: { type: 'string' } }, required: ['id', 'user'] },
      ],
    },
    ok_true: { type: 'boolean', enum: [true] },
    ok_false: { type: 'boolean', enum: [false] },
  },
  paths: {
    '/channels.list': {
      get: {
        operationId: 'channels_list',
        summary: 'List channels',
        parameters: [{ name: 'limit', in: 'query', type: 'integer' }],
        responses: {
          '200': { description: 'ok', schema: { type: 'object', properties: { ok: { $ref: '#/definitions/ok_true' }, channels: { type: 'array', items: { $ref: '#/definitions/objs_channel' } } }, required: ['ok', 'channels'] } },
          default: { description: 'error', schema: { type: 'object', properties: { ok: { $ref: '#/definitions/ok_false' }, error: { type: 'string', enum: ['missing_scope', 'not_authed'] }, needed: { type: 'string' } }, required: ['ok', 'error'] } },
        },
      },
    },
  },
});

describe('Swagger 2.0 tuple items (P1-05)', () => {
  it('reads `items: [A, B]` without an array type as anyOf of the members (Slack objs_*), keeping the object schemas', async () => {
    const r = await compileText(SLACK_LIKE);
    const t = byName(r.tools, 'channels_list')!;
    const items = ((t.outputSchema!.properties as Record<string, { items: Record<string, unknown> }>).channels!).items;
    expect(items.items).toBeUndefined();
    expect(items.anyOf).toHaveLength(2);
    expect((items.anyOf as Array<{ properties: object }>)[0]!.properties).toEqual({ id: { type: 'string' }, name: { type: 'string' } });
  });

  it('reads an array with tuple items as a list of the members, and as prefixItems when its length is fixed', async () => {
    const r = await compileText(
      spec31({
        '/a': { get: { operationId: 'a', summary: 'A', responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { list: { type: 'array', items: [{ type: 'object', properties: { x: { type: 'integer' } } }] }, pair: { type: 'array', minItems: 2, maxItems: 2, items: [{ type: 'number' }, { type: 'string' }] } } } } } } } } },
      }),
    );
    const props = r.tools[0]!.outputSchema!.properties as Record<string, Record<string, unknown>>;
    expect(props.list).toEqual({ type: 'array', items: { type: 'object', properties: { x: { type: 'integer' } } } });
    expect(props.pair).toEqual({ type: 'array', minItems: 2, maxItems: 2, prefixItems: [{ type: 'number' }, { type: 'string' }], items: { not: {} } });
  });

  it('the mock answers objects for those items, not lists', async () => {
    const r = await compileText(SLACK_LIKE);
    const model = buildMockModel(r.tools);
    const res = await handleMockRequest(model, new MockStore(), 'tuple', { method: 'GET', path: '/channels.list' });
    const channels = (res.body as { channels: unknown[] }).channels;
    expect(channels.length).toBeGreaterThan(0);
    for (const c of channels) expect(c !== null && typeof c === 'object' && !Array.isArray(c)).toBe(true);
  });
});

describe('errors in 2xx bodies (P1-04)', () => {
  it('detects Slack\'s {ok, error} pattern at compile time, with an info diagnostic', async () => {
    const r = await compileText(SLACK_LIKE);
    expect(http(byName(r.tools, 'channels_list')).errorBody).toEqual({ when: 'ok == false', code: 'error', source: 'detected' });
    expect(r.diagnostics.find((d) => d.code === 'error_body_detected')?.message).toContain('GET /channels.list');
  });

  it('detects nothing without a boolean ok next to a string error', async () => {
    expect(detectErrorBody({ type: 'object', properties: { ok: { type: 'boolean' }, data: {} } }, [])).toBeNull();
    expect(detectErrorBody({ type: 'object', properties: { ok: { type: 'string' }, error: { type: 'string' } } }, [])).toBeNull();
    expect(detectErrorBody({ type: 'object', properties: { status: { type: 'string' }, error: { type: 'string' } } }, [])).toBeNull();
    expect(detectErrorBody({ type: 'object', properties: { ok: { type: 'boolean' }, error: { type: 'string' } } }, [])).toEqual({ when: 'ok == false', code: 'error', source: 'detected' });
    // an error response whose ok can only be false (Slack methods that do not declare `error`)
    const okTrue = { type: 'object', properties: { ok: { type: 'boolean', enum: [true] }, items: {} } };
    expect(detectErrorBody(okTrue, [{ type: 'object', properties: { ok: { type: 'boolean', enum: [false] } } }])).toEqual({ when: 'ok == false', code: 'error', source: 'detected' });
    expect(detectErrorBody(okTrue, [{ type: 'object', properties: { ok: { type: 'boolean' } } }])).toBeNull();
    expect(detectErrorBody({ type: 'object', properties: { ok: { type: 'boolean', enum: [false] }, error: { type: 'string' } } }, [])).toBeNull();
  });

  it('an overlay rule sets, replaces or turns off the rule; a bad rule is an overlay error', async () => {
    const spec = spec31({ '/jobs': { get: { operationId: 'listJobs', summary: 'List jobs', responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { status: { type: 'string' }, jobs: { type: 'array', items: { type: 'object' } } } } } } } } } } });
    const set = await compileText(spec, 'overlay: 1\ntools:\n  "operationId:listJobs":\n    response:\n      maxItems: 5\n      error: { when: "status == failed", code: "$.error.code", message: "error.message", status: { quota: 429 } }\n');
    const t = set.tools[0]!;
    expect(http(t).errorBody).toEqual({ when: 'status == failed', code: '$.error.code', message: 'error.message', status: { quota: 429 }, source: 'overlay' });
    expect(t.shaping).toEqual({ maxItems: 5 });
    const off = await compileText(SLACK_LIKE, 'overlay: 1\ntools:\n  "operationId:channels_list": { response: { error: false } }\n');
    expect(http(off.tools[0]).errorBody).toBeUndefined();
    expect(off.tools[0]!.shaping).toBeUndefined();
    const bad = await compileText(spec, 'overlay: 1\ntools:\n  "operationId:listJobs": { response: { error: { when: "status === {}" } } }\n');
    expect(bad.diagnostics.find((d) => d.code === 'overlay_error_rule')?.severity).toBe('error');
  });

  it('matches bodies: code, message, details and the status the code means', () => {
    const rule = { when: 'ok == false', code: 'error', source: 'detected' as const };
    expect(matchErrorBody(rule, { ok: true, channels: [] })).toBeNull();
    expect(matchErrorBody(rule, [1, 2])).toBeNull();
    expect(matchErrorBody(rule, { ok: false, error: 'missing_scope', needed: 'channels:read', provided: 'users:read' })).toEqual({ code: 'missing_scope', message: 'missing_scope', details: ['needed: channels:read', 'provided: users:read'], status: 403 });
    const nested = { when: '$.meta.status != ok', code: 'meta.code', message: 'meta.text', status: { E42: 404 }, source: 'overlay' as const };
    expect(matchErrorBody(nested, { meta: { status: 'ok' } })).toBeNull();
    expect(matchErrorBody(nested, { meta: { status: 'failed', code: 'E42', text: 'No such job' } })).toMatchObject({ code: 'E42', message: 'No such job', status: 404 });
    expect(matchErrorBody({ when: 'errors', code: 'errors.0.code', source: 'overlay' }, { errors: [{ code: 'ratelimited' }] })).toMatchObject({ code: 'ratelimited', status: 429 });
    expect(matchErrorBody({ when: 'errors', source: 'overlay' }, { errors: '' })).toBeNull();
  });

  it('parses the three forms of `when` and rejects others', () => {
    expect(parseErrorWhen('ok == false')).toEqual({ path: ['ok'], op: '==', value: false });
    expect(parseErrorWhen("$.status != 'ok'")).toEqual({ path: ['status'], op: '!=', value: 'ok' });
    expect(parseErrorWhen('result.code == 0')).toEqual({ path: ['result', 'code'], op: '==', value: 0 });
    expect(parseErrorWhen('error')).toEqual({ path: ['error'], op: 'truthy' });
    expect(parseErrorWhen('ok == {"a":1}')).toBeNull();
    expect(parseErrorWhen('ok && error')).toBeNull();
    expect(errorRuleProblem({ when: 'ok == false', code: 'a b' })).toContain('not a dot path');
  });

  it('maps error codes to statuses by their wording', () => {
    expect([statusOfErrorCode('not_authed'), statusOfErrorCode('invalid_auth'), statusOfErrorCode('missing_scope'), statusOfErrorCode('channel_not_found'), statusOfErrorCode('ratelimited'), statusOfErrorCode('already_reacted'), statusOfErrorCode('internal_error'), statusOfErrorCode('invalid_arguments'), statusOfErrorCode(null)]).toEqual([401, 401, 403, 404, 429, 409, 500, 400, 400]);
  });
});

describe('request bodies on GET/HEAD/DELETE (P1-19)', () => {
  const empty = { content: { 'application/x-www-form-urlencoded': { schema: { type: 'object', properties: {}, additionalProperties: false } } } };
  const spec = spec31({
    '/v1/customers': { get: { operationId: 'GetCustomers', summary: 'List customers', requestBody: empty, responses: { '200': { description: 'ok' } } } },
    '/v1/customers/{id}': {
      delete: { operationId: 'DeleteCustomer', summary: 'Delete a customer', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: empty, responses: { '200': { description: 'ok' } } },
      head: { operationId: 'HeadCustomer', summary: 'Check a customer', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { expand: { type: 'array', items: { type: 'string' } } } } } } }, responses: { '200': { description: 'ok' } } },
      post: { operationId: 'PostCustomer', summary: 'Update a customer', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: empty, responses: { '200': { description: 'ok' } } },
    },
  });

  it('drops a body with no fields on GET and DELETE (no `body` argument), with one info diagnostic; keeps bodies with fields and POST bodies', async () => {
    const r = await compileText(spec);
    for (const n of ['get_customers', 'delete_customer']) {
      const t = byName(r.tools, n)!;
      expect(http(t).body).toBeUndefined();
      expect(Object.keys(t.inputSchema.properties as object)).not.toContain('body');
    }
    expect(http(byName(r.tools, 'head_customer')).body).toMatchObject({ spread: true, properties: ['expand'] });
    expect(http(byName(r.tools, 'post_customer')).body).toBeDefined();
    const d = r.diagnostics.filter((x) => x.code === 'empty_body_dropped');
    expect(d).toHaveLength(1);
    expect(d[0]!.message).toMatch(/^2 GET\/HEAD\/DELETE operation\(s\).*GET \/v1\/customers, DELETE \/v1\/customers\/\{id\}$/);
  });
});

describe('path- and operation-level servers (P1-15)', () => {
  it('without document servers, the server the paths declare is the API\'s (environment hint); an operation with another server keeps it', async () => {
    const r = await compileText(
      spec31({
        '/v1/forecast': { servers: [{ url: 'https://api.weather.example/' }, { url: 'https://customer-api.weather.example' }], get: { operationId: 'forecast', summary: 'Forecast', responses: { '200': { description: 'ok' } } } },
        '/v1/archive': { servers: [{ url: 'https://api.weather.example' }], get: { operationId: 'archive', summary: 'Archive', responses: { '200': { description: 'ok' } } } },
        '/v1/air': { get: { operationId: 'air', summary: 'Air quality', servers: [{ url: 'https://air.weather.example' }], responses: { '200': { description: 'ok' } } } },
        '/v1/templated': { get: { operationId: 'templated', summary: 'Templated', servers: [{ url: 'https://{region}.weather.example' }], responses: { '200': { description: 'ok' } } } },
      }),
    );
    expect(r.serverUrl).toBe('https://api.weather.example');
    expect(http(byName(r.tools, 'forecast')).server).toBeUndefined();
    expect(http(byName(r.tools, 'air')).server).toEqual({ url: 'https://air.weather.example', base: 'https://api.weather.example' });
    expect(http(byName(r.tools, 'templated')).server).toBeUndefined();
    expect(r.diagnostics.find((d) => d.code === 'operation_server')?.message).toContain('GET /v1/air → https://air.weather.example');
  });

  it('document servers stay the API\'s server; a path server that differs is kept per operation', async () => {
    const r = await compileText(spec31({ '/files': { servers: [{ url: 'https://uploads.example.com' }], post: { operationId: 'upload', summary: 'Upload', responses: { '200': { description: 'ok' } } } }, '/repos': { get: { operationId: 'repos', summary: 'Repos', responses: { '200': { description: 'ok' } } } } }, {}, { servers: [{ url: 'https://api.example.com' }] }));
    expect(r.serverUrl).toBe('https://api.example.com');
    expect(http(byName(r.tools, 'upload')).server).toEqual({ url: 'https://uploads.example.com', base: 'https://api.example.com' });
    expect(http(byName(r.tools, 'repos')).server).toBeUndefined();
  });
});

describe('mock array filters (P1-18)', () => {
  it('a list filter on an array field (GitHub `labels`) keeps the items that have every value', async () => {
    const label = { oneOf: [{ type: 'string' }, { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } }] };
    const issue = { type: 'object', properties: { id: { type: 'integer' }, title: { type: 'string' }, labels: { type: 'array', items: label } }, required: ['id', 'title', 'labels'] };
    const r = await compileText(
      spec31({
        '/issues': {
          get: { operationId: 'listIssues', summary: 'List issues', parameters: [{ name: 'labels', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: issue } } } } } },
          post: { operationId: 'createIssue', summary: 'Create an issue', requestBody: { required: true, content: { 'application/json': { schema: issue } } }, responses: { '201': { description: 'ok', content: { 'application/json': { schema: issue } } } } },
        },
      }),
    );
    const model = buildMockModel(r.tools);
    expect(model.kind === 'openapi' && model.operations.find((o) => o.method === 'GET')?.arrayFilters).toEqual({ labels: 'labels' });
    const store = new MockStore();
    for (const [title, labels] of [['a', ['bug', 'ui']], ['b', [{ id: 1, name: 'bug' }]], ['c', ['docs']]] as const) await handleMockRequest(model, store, 'labels', { method: 'POST', path: '/issues', body: { id: 0, title, labels } });
    const titles = async (q: string) => ((await handleMockRequest(model, store, 'labels', { method: 'GET', path: `/issues?${q}` })).body as Array<{ title: string }>).map((i) => i.title).filter((t) => ['a', 'b', 'c'].includes(t)).sort();
    expect(await titles('labels=bug')).toEqual(['a', 'b']);
    expect(await titles('labels=BUG,ui')).toEqual(['a']);
    expect(await titles('labels=nothing')).toEqual([]);
  });
});
