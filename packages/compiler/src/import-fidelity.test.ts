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

describe('errors in 2xx bodies when the success schema is a choice of shapes (P1-04)', () => {
  // Slack's pins.list, users.identity and reactions.get: the success schema is a draft-4 tuple (`items: [A, B]`,
  // read as anyOf), with or without `type: object`; the detector read only a top-level `ok` and skipped them
  const shape = (extra: Record<string, unknown>) => ({ type: 'object', properties: { ok: { $ref: '#/definitions/ok_true' }, ...extra }, required: ['ok'] });
  const errorSchema = { type: 'object', properties: { ok: { $ref: '#/definitions/ok_false' }, error: { type: 'string' } }, required: ['ok', 'error'] };
  const TUPLE_SUCCESS = JSON.stringify({
    swagger: '2.0',
    info: { title: 'Chat API', version: '1' },
    host: 'chat.example.com',
    basePath: '/api',
    schemes: ['https'],
    produces: ['application/json'],
    definitions: { ok_true: { type: 'boolean', enum: [true] }, ok_false: { type: 'boolean', enum: [false] } },
    paths: {
      '/users.identity': {
        get: {
          operationId: 'users_identity',
          responses: {
            '200': { description: 'ok', schema: { description: 'Success', items: [shape({ user: { type: 'object', properties: { id: { type: 'string' } } } }), shape({ user: { type: 'object', properties: { id: { type: 'string' }, email: { type: 'string' } } } })] } },
            default: { description: 'error', schema: errorSchema },
          },
        },
      },
      '/reactions.get': {
        get: {
          operationId: 'reactions_get',
          responses: {
            '200': { description: 'ok', schema: { type: 'object', items: [shape({ type: { type: 'string', enum: ['message'] } }), shape({ type: { type: 'string', enum: ['file'] } })] } },
            default: { description: 'error', schema: errorSchema },
          },
        },
      },
      '/mixed.get': {
        get: {
          operationId: 'mixed_get',
          responses: {
            // one shape has no `ok`: not Slack's pattern, nothing detected
            '200': { description: 'ok', schema: { type: 'object', items: [shape({ a: { type: 'string' } }), { type: 'object', properties: { b: { type: 'string' } } }] } },
            default: { description: 'error', schema: errorSchema },
          },
        },
      },
    },
  });

  it('detects the rule on every shape having the boolean ok, read through the MCP wrapper', async () => {
    const r = await compileText(TUPLE_SUCCESS);
    expect(http(byName(r.tools, 'users_identity')).errorBody).toEqual({ when: 'ok == false', code: 'error', source: 'detected' });
    expect(http(byName(r.tools, 'reactions_get')).errorBody).toEqual({ when: 'ok == false', code: 'error', source: 'detected' });
    expect(http(byName(r.tools, 'mixed_get')).errorBody).toBeUndefined();
    const body = { ok: false, error: 'missing_scope', needed: 'pins:read' };
    expect(matchErrorBody(http(byName(r.tools, 'users_identity')).errorBody!, body)).toMatchObject({ code: 'missing_scope', status: 403 });
  });

  it('detectErrorBody reads anyOf branches and $defs references', () => {
    const okTrue = { type: 'boolean', enum: [true] };
    const anyOf = { anyOf: [{ $ref: '#/$defs/A' }, { type: 'object', properties: { ok: okTrue, b: {} } }], $defs: { A: { type: 'object', properties: { ok: okTrue, a: {} } } } };
    expect(detectErrorBody(anyOf, [{ type: 'object', properties: { ok: { type: 'boolean', enum: [false] }, error: { type: 'string' } } }])).toEqual({ when: 'ok == false', code: 'error', source: 'detected' });
    expect(detectErrorBody({ type: 'object', properties: { data: anyOf }, 'x-neurouter-wrapped': 'data', $defs: anyOf.$defs }, [{ type: 'object', properties: { ok: { type: 'boolean', enum: [false] } } }])).toEqual({ when: 'ok == false', code: 'error', source: 'detected' });
    expect(detectErrorBody({ anyOf: [{ type: 'object', properties: { ok: okTrue } }, { type: 'string' }] }, [{ type: 'object', properties: { ok: { type: 'boolean', enum: [false] } } }])).toBeNull();
  });
});

describe('the Slack mock pages through response_metadata.next_cursor (R-06)', () => {
  const SLACK_PAGED = JSON.stringify({
    swagger: '2.0',
    info: { title: 'Chat API', version: '1' },
    host: 'chat.example.com',
    basePath: '/api',
    schemes: ['https'],
    produces: ['application/json'],
    definitions: {
      ok_true: { type: 'boolean', enum: [true] },
      // Slack's is a draft-4 tuple: one of three shapes, two of them with the cursor
      objs_response_metadata: {
        items: [
          { type: 'object', additionalProperties: false, properties: { next_cursor: { type: 'string' } }, required: ['next_cursor'] },
          { type: 'object', additionalProperties: false, properties: { messages: { type: 'array', items: { type: 'string' } }, warnings: { type: 'array', items: { type: 'string' } } }, required: ['messages', 'warnings'] },
          { type: 'object', additionalProperties: false, properties: { messages: { type: 'array', items: { type: 'string' } }, next_cursor: { type: 'string' }, warnings: { type: 'array', items: { type: 'string' } } }, required: ['messages', 'warnings', 'next_cursor'] },
        ],
      },
    },
    paths: {
      '/users.list': {
        get: {
          operationId: 'users_list',
          parameters: [
            { name: 'limit', in: 'query', type: 'integer' },
            { name: 'cursor', in: 'query', type: 'string' },
          ],
          responses: { '200': { description: 'ok', schema: { type: 'object', properties: { ok: { $ref: '#/definitions/ok_true' }, members: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } } }, cache_ts: { type: 'integer' }, response_metadata: { $ref: '#/definitions/objs_response_metadata' } }, required: ['ok', 'members'] } } },
        },
      },
    },
  });

  it('page 2 follows the cursor of page 1 (it was a generated word, rejected as an invalid cursor); the last page ends with ""', async () => {
    const r = await compileText(SLACK_PAGED);
    const model = buildMockModel(r.tools);
    const store = new MockStore();
    type Page = { ok: boolean; members: Array<{ id: string }>; response_metadata: { next_cursor: string } };
    const ids: string[] = [];
    let cursor = '';
    for (let i = 0; i < 20; i++) {
      const res = await handleMockRequest(model, store, 'sl', { method: 'GET', path: '/users.list', query: { limit: '20', ...(cursor ? { cursor } : {}) } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const page = res.body as Page;
      ids.push(...page.members.map((m) => JSON.stringify(m)));
      cursor = page.response_metadata.next_cursor;
      if (!cursor) break;
    }
    expect(ids.length).toBeGreaterThan(20);
    expect(new Set(ids).size).toBe(ids.length);
    expect(cursor).toBe('');
  });
});

describe('mock fidelity: list/get consistency, expand, text (P1-18)', () => {
  const ok = (schema: unknown, type = 'application/json') => ({ '200': { description: 'ok', content: { [type]: { schema } } } });

  it('a GET at /x/{p} that answers an array lists what {p} scopes: a listed station has trains (it was "No station HKI")', async () => {
    const station = { type: 'object', properties: { stationShortCode: { type: 'string' }, stationName: { type: 'string' } } };
    const train = { type: 'object', properties: { trainNumber: { type: 'integer' }, departureDate: { type: 'string', format: 'date' } } };
    const r = await compileText(
      spec31({
        '/api/v1/metadata/stations': { get: { operationId: 'getStations', summary: 'Stations', responses: ok({ type: 'array', items: station }) } },
        '/api/v1/live-trains/station/{station}': {
          get: { operationId: 'getStationTrains', summary: 'Trains at a station', parameters: [{ name: 'station', in: 'path', required: true, schema: { type: 'string' } }], responses: ok({ type: 'array', items: train }) },
        },
      }),
    );
    const model = buildMockModel(r.tools);
    const store = new MockStore();
    const stations = (await handleMockRequest(model, store, 'rail', { method: 'GET', path: '/api/v1/metadata/stations' })).body as Array<{ stationShortCode: string }>;
    for (const code of [stations[0]!.stationShortCode, 'HKI']) {
      const res = await handleMockRequest(model, store, 'rail', { method: 'GET', path: `/api/v1/live-trains/station/${encodeURIComponent(code)}` });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(Array.isArray(res.body) && (res.body as unknown[]).length).toBeGreaterThan(0);
      expect((res.body as Array<{ trainNumber: unknown }>)[0]!.trainNumber).toBeTypeOf('number');
    }
  });

  it('Stripe expand[]: an id the mock has becomes its object (read and list), an unknown id or path stays as is', async () => {
    const customer = { type: 'object', title: 'Customer', properties: { id: { type: 'string' }, object: { type: 'string' }, email: { type: 'string' } } };
    const charge = { type: 'object', title: 'Charge', properties: { id: { type: 'string' }, amount: { type: 'integer' }, customer: { anyOf: [{ type: 'string' }, customer], nullable: true } } };
    const list = (item: unknown) => ({ type: 'object', properties: { object: { type: 'string' }, data: { type: 'array', items: item }, has_more: { type: 'boolean' }, url: { type: 'string' } } });
    const expand = { name: 'expand', in: 'query', style: 'deepObject', explode: true, schema: { type: 'array', items: { type: 'string' } } };
    const r = await compileText(
      spec31({
        '/v1/customers': { get: { operationId: 'GetCustomers', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }], responses: ok(list(customer)) } },
        '/v1/customers/{customer}': { get: { operationId: 'GetCustomer', parameters: [{ name: 'customer', in: 'path', required: true, schema: { type: 'string' } }, expand], responses: ok(customer) } },
        '/v1/charges': {
          get: { operationId: 'GetCharges', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }, expand], responses: ok(list(charge)) },
          post: { operationId: 'PostCharges', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { amount: { type: 'integer' }, customer: { type: 'string' } } } } } }, responses: ok(charge) },
        },
        '/v1/charges/{charge}': { get: { operationId: 'GetCharge', parameters: [{ name: 'charge', in: 'path', required: true, schema: { type: 'string' } }, expand], responses: ok(charge) } },
      }),
    );
    const model = buildMockModel(r.tools);
    const store = new MockStore();
    const cus = ((await handleMockRequest(model, store, 'st', { method: 'GET', path: '/v1/customers' })).body as { data: Array<{ id: string; email: string }> }).data[2]!;
    const ch = (await handleMockRequest(model, store, 'st', { method: 'POST', path: '/v1/charges', body: { amount: 500, customer: cus.id } })).body as { id: string };
    const one = await handleMockRequest(model, store, 'st', { method: 'GET', path: `/v1/charges/${ch.id}`, query: { 'expand[]': ['customer'] } });
    expect((one.body as { customer: unknown }).customer).toEqual(expect.objectContaining({ id: cus.id, email: cus.email }));
    // without expand, and for paths that name nothing, nothing changes
    expect(((await handleMockRequest(model, store, 'st', { method: 'GET', path: `/v1/charges/${ch.id}` })).body as { customer: unknown }).customer).toBe(cus.id);
    const odd = await handleMockRequest(model, store, 'st', { method: 'GET', path: `/v1/charges/${ch.id}`, query: { 'expand[]': ['nothing.here', 'amount'] } });
    expect(odd.status).toBe(200);
    expect((odd.body as { customer: unknown }).customer).toBe(cus.id);
    // a list expands per item (data.customer)
    const all = (await handleMockRequest(model, store, 'st', { method: 'GET', path: '/v1/charges?limit=100', query: { 'expand[]': ['data.customer'] } })).body as { data: Array<{ id: string; customer: unknown }> };
    expect(all.data.find((c) => c.id === ch.id)!.customer).toEqual(expect.objectContaining({ id: cus.id }));
  });

  it('a text/plain response is text (it was {}); the data plane reads it as {text} like a live answer', async () => {
    const r = await compileText(
      spec31({
        '/description/{code}': { get: { operationId: 'getDescription', parameters: [{ name: 'code', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok', content: { 'text/plain': {} } } } } },
      }),
    );
    const model = buildMockModel(r.tools);
    expect((await handleMockRequest(model, new MockStore(), 'txt', { method: 'GET', path: '/description/AY' })).body).toBeTypeOf('string');
    const res = await handleMockRequest(model, new MockStore(), 'txt', { method: 'GET', path: '/description/YRMU' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/plain');
    expect(typeof res.body === 'string' && res.body.length).toBeGreaterThan(10);
    expect((await handleMockRequest(model, new MockStore(), 'txt', { method: 'GET', path: '/description/YRMU' })).body).toBe(res.body);
  });
});
