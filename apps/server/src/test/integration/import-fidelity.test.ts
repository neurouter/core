import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const V2 = { 'x-neurouter-contract': '2' };
type Env = Record<string, any>;

const okSchema = (extra: Record<string, unknown>) => ({ description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' }, error: { type: 'string' }, ...extra } } } } });

/**
 * Runtime fidelity against real HTTP upstreams on 127.0.0.1: errors in HTTP 200 bodies (Slack's `{"ok": false}`)
 * become error envelopes audited as failed; numbers for string query parameters are sent as text (Open-Meteo);
 * an operation's own server is called while the environment points at the API's server, and an environment
 * pointing elsewhere wins.
 */
describe('import fidelity at runtime (real upstream)', () => {
  let s: RunningServer;
  let api: Server;
  let other: Server;
  const hits: string[] = [];
  let live: ReturnType<typeof rawMcp>;
  let proxied: ReturnType<typeof rawMcp>;

  beforeAll(async () => {
    const handler = (name: string) => (req: IncomingMessage, res: ServerResponse) => {
      const u = new URL(req.url ?? '/', 'http://x');
      hits.push(`${name} ${req.method} ${u.pathname}${u.search}`);
      res.setHeader('content-type', 'application/json');
      if (u.pathname.endsWith('/conversations.list')) return res.end('{"ok":false,"error":"missing_scope","needed":"channels:read","provided":"users:read"}');
      if (u.pathname.endsWith('/chat.unknown')) return res.end('{"ok":false,"error":"channel_not_found"}');
      if (u.pathname.endsWith('/users.list')) return res.end('{"ok":true,"members":[{"id":"U1","name":"ada"}]}');
      if (u.pathname.endsWith('/v1/forecast')) return res.end(JSON.stringify({ latitude: u.searchParams.get('latitude'), longitude: u.searchParams.get('longitude'), days: u.searchParams.get('forecast_days') }));
      if (u.pathname.endsWith('/v1/air')) return res.end(JSON.stringify({ served_by: name }));
      res.statusCode = 404;
      res.end('{"message":"not found"}');
    };
    api = createServer(handler('api'));
    other = createServer(handler('other'));
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
    const otherBase = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
    const dir = mkdtempSync(join(tmpdir(), 'nr-fidelity-'));
    const spec = {
      openapi: '3.1.0',
      info: { title: 'Fidelity', version: '1' },
      servers: [{ url: `${base}/api` }],
      paths: {
        '/conversations.list': { get: { operationId: 'conversations_list', summary: 'List conversations', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }], responses: { '200': okSchema({ channels: { type: 'array', items: { type: 'object' } } }) } } },
        '/chat.unknown': { get: { operationId: 'chat_unknown', summary: 'Look up a chat', responses: { '200': okSchema({ chat: { type: 'object' } }) } } },
        '/users.list': { get: { operationId: 'users_list', summary: 'List users', responses: { '200': okSchema({ members: { type: 'array', items: { type: 'object' } } }) } } },
        '/v1/forecast': {
          get: {
            operationId: 'forecast',
            summary: 'Weather forecast',
            parameters: [
              { name: 'latitude', in: 'query', required: true, schema: { type: 'string' } },
              { name: 'longitude', in: 'query', required: true, schema: { type: 'string' } },
              { name: 'forecast_days', in: 'query', schema: { type: 'integer' } },
            ],
            responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } },
          },
        },
        '/v1/air': { servers: [{ url: `${otherBase}/api` }], get: { operationId: 'air', summary: 'Air quality', responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } } } },
      },
    };
    writeFileSync(join(dir, 'spec.json'), JSON.stringify(spec));
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      `version: 1
servers:
  - slug: fidelity
    name: Fidelity
    spec: { path: ${join(dir, 'spec.json')} }
    exposure: { contract: 2 }
    environments:
      - slug: live
        kind: dev
        baseUrl: ${base}/api
        allowHttp: true
      - slug: proxied
        kind: dev
        baseUrl: ${base}/proxy/api
        allowHttp: true
`,
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    live = rawMcp(`${s.url}/mcp/fidelity/live`, await keyFor(s, 'fidelity', 'live', ['tools:read', 'code:run']), { headers: V2 });
    proxied = rawMcp(`${s.url}/mcp/fidelity/proxied`, await keyFor(s, 'fidelity', 'proxied', ['tools:read']), { headers: V2 });
    await live.initialize();
    await proxied.initialize();
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    api?.close();
    other?.close();
  });

  const auditOf = async (tool: string) => {
    await s.services.auditStore.flush();
    return s.services.dbs.audit.db.selectFrom('audit_log').select(['status', 'error_code', 'upstream_status']).where('tool_name', '=', tool).orderBy('seq', 'desc').executeTakeFirst();
  };

  it('a 200 `{"ok": false, "error": "missing_scope"}` is an error envelope (a scope error is upstream_auth, with `needed`) and is audited as failed', async () => {
    const env = assertEnvelope((await live.call('conversations_list', { limit: 3 })).result, 'conversations_list') as Env;
    expect(env.ok).toBe(false);
    expect(env.data).toBeNull();
    expect(env.error.message).toContain('missing_scope');
    expect(env.error.message).toContain('needed: channels:read');
    expect(env.error).toMatchObject({ code: 'upstream_auth', retry: 'no' });
    expect(env.error.message).toBe('The API answered 200 but reported missing_scope (needed: channels:read; provided: users:read) for conversations_list.');
    const row = await auditOf('conversations_list');
    expect(row).toMatchObject({ error_code: 'upstream_auth', upstream_status: 200 });
    expect(row!.status).not.toBe('ok');
  });

  it('a not-found code in a 200 body is not_found; `{"ok": true}` stays a success', async () => {
    const nf = assertEnvelope((await live.call('chat_unknown', {})).result, 'chat_unknown') as Env;
    expect(nf.ok).toBe(false);
    expect(nf.error.code).toBe('not_found');
    expect((await auditOf('chat_unknown'))?.error_code).toBe('upstream_not_found');
    const ok = assertEnvelope((await live.call('users_list', {})).result, 'users_list') as Env;
    expect(ok.ok, JSON.stringify(ok.error)).toBe(true);
    expect(ok.data).toMatchObject({ ok: true });
    expect((await auditOf('users_list'))?.status).toBe('ok');
  });

  it('numbers for string query parameters are sent as text; numeric strings for integers as numbers', async () => {
    hits.length = 0;
    const env = assertEnvelope((await live.call('forecast', { latitude: 60.17, longitude: 24.94, forecast_days: '2' })).result, 'forecast') as Env;
    expect(env.ok, JSON.stringify(env.error)).toBe(true);
    expect(env.data).toEqual({ latitude: '60.17', longitude: '24.94', days: '2' });
    expect(hits[0]).toBe('api GET /api/v1/forecast?latitude=60.17&longitude=24.94&forecast_days=2');
    // in a script too: the type check takes the float, the gateway sends it as text
    const run = assertEnvelope((await live.call('run_script', { code: 'r = fidelity.forecast(latitude=60.17, longitude=24.94)\nreturn r["latitude"]' })).result, 'run_script') as Env;
    expect(run.ok, JSON.stringify(run.error)).toBe(true);
    expect(run.data).toBe('60.17');
    // an object is never coerced
    const bad = assertEnvelope((await live.call('forecast', { latitude: { a: 1 }, longitude: 24.94 })).result, 'forecast') as Env;
    expect(bad.error.code).toBe('invalid_args');
  });

  it('an operation with its own server is called there; an environment pointing elsewhere wins', async () => {
    hits.length = 0;
    const env = assertEnvelope((await live.call('air', {})).result, 'air') as Env;
    expect(env.ok, JSON.stringify(env.error)).toBe(true);
    expect(env.data).toEqual({ served_by: 'other' });
    const via = assertEnvelope((await proxied.call('air', {})).result, 'air') as Env;
    expect(via.data).toEqual({ served_by: 'api' });
    expect(hits).toEqual(['other GET /api/v1/air', 'api GET /proxy/api/v1/air']);
  });
});
