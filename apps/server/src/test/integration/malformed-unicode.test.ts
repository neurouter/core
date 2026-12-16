/**
 * A malformed-Unicode argument (a lone UTF-16 surrogate, `"\ud800"` in JSON) must never stall the audit writer.
 * It used to: RFC 8785 canonicalization threw while the row was hashed, the error had no code, so the writer took
 * it for a transient failure and re-queued the batch forever (every tenant's audit stopped, /readyz failed, and in
 * fail-closed mode calls were refused once the queue filled); the caller got JSON-RPC -32603.
 *
 * Now: MCP arguments are refused at the boundary (`invalid_args` naming the path), data that can't be refused
 * (upstream responses) is stored and hashed well-formed, console bodies are refused with 422, and the audit keeps
 * flowing. Also `/metrics` with NEUROUTER_METRICS_TOKEN.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { consoleOn, createTestContext, PETSTORE, type TestContext } from '../fakes/app-context.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const ACME = resolve(import.meta.dirname, '../fixtures/acme.neurouter.yaml');
const PAGING = resolve(import.meta.dirname, '../fixtures/paging.openapi.yaml');
const V2 = { 'x-neurouter-contract': '2' };
const LONE = 'cus_\ud800';
type Env = Record<string, any>;

async function auditFlows(s: RunningServer): Promise<void> {
  await s.services.auditStore.flush();
  expect(s.services.auditStore.stats()).toMatchObject({ state: 'ok', queueDepth: 0, quarantined: 0, lastError: null });
  expect((await s.app.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
  expect(await s.services.auditStore.verify(DEFAULT_TENANT_ID, {})).toMatchObject({ ok: true });
}

describe('malformed Unicode in MCP arguments (acme, mock)', () => {
  let s: RunningServer;
  let key: string;
  let roKey: string;
  const v1 = (k = key, env = 'mock') => rawMcp(`${s.url}/mcp/acme/${env}`, k);
  const v2 = (k = key, env = 'mock') => rawMcp(`${s.url}/mcp/acme/${env}`, k, { headers: V2 });

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: ACME });
    key = await keyFor(s, 'acme', 'mock', ['tools:read', 'tools:write', 'code:run']);
    roKey = await keyFor(s, 'acme', 'ro', ['tools:read', 'code:run']);
  }, 90_000);
  afterAll(async () => {
    await s?.close();
  });

  it('call_tool with a lone surrogate in an argument is invalid_args naming the path (contract 2); the audit keeps flowing', async () => {
    const c = v2();
    await c.initialize();
    const res = await c.call('call_tool', { name: 'get_customer', arguments: { customer_id: LONE } });
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    const env = assertEnvelope(res.result, 'get_customer') as Env;
    expect(env.ok).toBe(false);
    expect(env.error.code).toBe('invalid_args');
    expect(env.error.message).toContain('/customer_id');
    expect(env.error.message).toContain('lone UTF-16 surrogate');
    await auditFlows(s);
  });

  it('contract 1: a direct call and call_tool answer invalid_args (a tool error, not JSON-RPC -32603)', async () => {
    const c = v1();
    await c.initialize();
    const direct = await c.call('get_customer', { customer_id: LONE });
    expect(direct.error, JSON.stringify(direct.error)).toBeUndefined();
    const r = direct.result as Env;
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('invalid_args');
    expect(r.content[0].text).toContain('/customer_id');
    const ro = v1(roKey, 'ro');
    await ro.initialize();
    const viaCallTool = await ro.call('call_tool', { name: 'get_customer', arguments: { customer_id: LONE } });
    expect(viaCallTool.error, JSON.stringify(viaCallTool.error)).toBeUndefined();
    expect((viaCallTool.result as Env).isError).toBe(true);
    expect((viaCallTool.result as Env).content[0].text).toContain('/arguments/customer_id');
    await auditFlows(s);
  });

  it('run_script inputs, search_tools queries, a key and a tool name are refused the same way', async () => {
    const c = v2();
    await c.initialize();
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['run_script', { code: 'return inputs', inputs: { q: LONE } }, '/inputs/q'],
      ['search_tools', { query: `charges ${LONE}` }, '/query'],
      ['get_customer', { ['customer_id\udc00']: 'x' }, '/customer_id\\udc00'],
      ['get_customer\ud800', {}, 'tool name'],
    ];
    for (const [name, args, at] of cases) {
      const res = await c.call(name, args);
      expect(res.error, `${at}: ${JSON.stringify(res.error)}`).toBeUndefined();
      const env = (res.result as Env).structuredContent as Env;
      expect(env.ok, at).toBe(false);
      expect(env.error.code, at).toBe('invalid_args');
      expect(env.error.message, at).toContain(at);
    }
    await auditFlows(s);
  });

  it('a lone surrogate spelled inside a script reaches the API as U+FFFD and never stalls the audit', async () => {
    const c = v2();
    await c.initialize();
    const res = await c.call('run_script', { code: 'r = acme.get_customer(customer_id="cus_\\ud800")\nreturn r' });
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    // the sandbox hands strings over as UTF-8: the call is made (and refused by the mock), not malformed
    expect(((res.result as Env).structuredContent as Env).error.message).toContain('cus_\ufffd');
    await auditFlows(s);
  });
});

describe('malformed Unicode from an upstream API (real HTTP upstream)', () => {
  let s: RunningServer;
  let api: Server;
  let live: ReturnType<typeof rawMcp>;

  beforeAll(async () => {
    // JSON text that spells lone surrogates (valid JSON; JSON.parse yields strings that are not well-formed)
    api = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/api/notes/n_1') return res.end('{"id":"n_1","title":"caf\\ud800","tags":{"k\\udc00":"v"}}');
      if (u.pathname === '/api/notes/n_2') {
        res.statusCode = 400;
        return res.end('{"message":"bad note \\ud83d"}');
      }
      res.statusCode = 404;
      res.end('{"message":"not found"}');
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    const port = (api.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'nr-unicode-'));
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      `version: 1
servers:
  - slug: paging
    name: Paging
    spec: { path: ${PAGING} }
    exposure: { contract: 2 }
    environments:
      - slug: live
        kind: dev
        baseUrl: http://127.0.0.1:${port}/api
        allowHttp: true
`,
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    // full outputs are part of the hash chain
    await s.services.settings.set('auditStoreFullOutput', true, null, DEFAULT_TENANT_ID);
    live = rawMcp(`${s.url}/mcp/paging/live`, await keyFor(s, 'paging', 'live', ['tools:read']), { headers: V2 });
    await live.initialize();
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    api?.close();
  });

  it('a response holding lone surrogates is answered and audited (stored and hashed as U+FFFD); an error body too', async () => {
    const ok = await live.call('get_note', { note_id: 'n_1' });
    expect(ok.error, JSON.stringify(ok.error)).toBeUndefined();
    const env = assertEnvelope(ok.result, 'get_note') as Env;
    expect(env.ok, JSON.stringify(env.error)).toBe(true);
    expect(env.data).toMatchObject({ id: 'n_1' });
    const bad = await live.call('get_note', { note_id: 'n_2' });
    expect(bad.error, JSON.stringify(bad.error)).toBeUndefined();
    await auditFlows(s);
    const rows = await s.services.dbs.audit.db.selectFrom('audit_log').select(['tool_name', 'output_full', 'status']).where('tool_name', '=', 'get_note').orderBy('seq').execute();
    expect(rows).toHaveLength(2);
    const full = typeof rows[0]!.output_full === 'string' ? JSON.parse(rows[0]!.output_full) : rows[0]!.output_full;
    expect(JSON.stringify(full)).toContain('caf\ufffd');
  });
});

describe('malformed Unicode in console API bodies, and the /metrics token', () => {
  let s: RunningServer;
  let t: TestContext;
  const TOKEN = 'metrics-token-0123456789abcdef';

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: ACME, NEUROUTER_METRICS_TOKEN: TOKEN });
    t = await consoleOn(s);
  }, 90_000);
  afterAll(async () => {
    await s?.close();
  });

  it('a body with a lone surrogate is refused with 422 naming the field; nothing is stored and the audit keeps flowing', async () => {
    const res = await t.as(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'petstore', name: 'Pet\ud800', source: { content: await readFile(PETSTORE, 'utf8') } } });
    expect(res.statusCode, res.body).toBe(422);
    const problem = JSON.parse(res.body) as { code: string; errors: Array<{ path: string[]; code: string }> };
    expect(problem).toMatchObject({ code: 'validation_failed', errors: [{ path: ['name'], code: 'invalid_unicode' }] });
    expect(await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore')).toBeFalsy();
    await auditFlows(s);
  });

  it('/metrics needs the bearer token when NEUROUTER_METRICS_TOKEN is set', async () => {
    expect((await fetch(`${s.url}/metrics`)).status).toBe(401);
    expect((await fetch(`${s.url}/metrics`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const ok = await fetch(`${s.url}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('# HELP');
  });

  it('/metrics stays open without a token (the default), and the older METRICS_TOKEN still works', async () => {
    const open = await createTestContext();
    try {
      expect((await open.s.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(200);
    } finally {
      await open.close();
    }
    const old = await createTestContext({ METRICS_TOKEN: TOKEN });
    try {
      expect((await old.s.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(401);
      expect((await old.s.app.inject({ method: 'GET', url: '/metrics', headers: { authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(200);
    } finally {
      await old.close();
    }
  });
});
