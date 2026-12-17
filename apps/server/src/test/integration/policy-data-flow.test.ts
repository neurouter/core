import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor, REPO_ROOT } from '../fakes/server.js';

/**
 * The data-flow history behind `sequence` rules holds a task's executed calls only, in order:
 * - a script's dry run never adds its planned writes (they were not made); its reads are seen by its own later calls,
 *   and join the task's history only when the dry run's answer goes to the agent (`mode: "dry_run"`, a failed run, a
 *   probe that planned no write): a dry run that leads to a plan or an execute pass adds nothing;
 * - a read the execute pass answers from the dry run (B1 replay) counts once, where the script makes it;
 * - a request without an MCP session never joins a session's task, but its data-flow history is every open task of the
 *   credential (it can't say which conversation it belongs to; dropping the session id never escapes a rule);
 * - each 2025-era `initialize` gets its own session id, so separate conversations on one key are separate tasks.
 */
const FIXTURES = resolve(REPO_ROOT, 'apps/server/src/test/fixtures');
const POLICIES = `
        policies:
          - { name: no-update-after-list, deny: { sequence: { first: { tools: [list_orders] }, then: { tools: [update_order] }, within: task } } }
          - { name: no-get-after-update, deny: { sequence: { first: { tools: [update_order] }, then: { tools: [get_order] }, within: task } } }
          - { name: no-customers-after-shipments, deny: { sequence: { first: { tools: [list_shipments] }, then: { tools: [list_customers] }, within: task } } }
`;

function config(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nr-dataflow-'));
  const file = join(dir, 'neurouter.yaml');
  writeFileSync(
    file,
    `version: 1
settings:
  codeMode: { enabled: true }
servers:
  - slug: acme
    name: Acme Orders
    spec: { path: ${JSON.stringify(resolve(REPO_ROOT, 'examples/acme-orders/openapi.yaml'))} }
    overlay: ${JSON.stringify(join(FIXTURES, 'acme.overlay.yaml'))}
    exposure: { contract: 1 }
    environments:
      - slug: mock
        kind: dev
        baseUrl: "mock:"
        writes: { enabled: true }
        codeMode: true${POLICIES}`,
  );
  return file;
}

type Env = Record<string, any>;
const V2 = { 'x-neurouter-contract': '2' };
const ALL = ['tools:read', 'tools:write', 'code:run'] as const;

describe('data-flow history: executed calls only', () => {
  const engine = 'cedar';
  let s: RunningServer;
  let key: string;
  let n = 0;
  /** A contract-2 client in a fresh MCP session (so a fresh inferred task). */
  const session = async () => {
    const sessionKey = `${engine}-${++n}`;
    const c = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: { ...V2, 'mcp-session-id': sessionKey } });
    await c.initialize();
    /** The session's task (its full id; envelopes show a short handle). */
    const task = async () => (await s.services.dbs.main.db.selectFrom('tasks').select('id').where('session_key', '=', sessionKey).executeTakeFirstOrThrow()).id;
    return { c, task, call: async (name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name) };
  };

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config() });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it('the rules fire in tool mode (the scenario is not vacuous)', async () => {
    const t = await session();
    expect((await t.call('update_order', { order_id: 'order_3', note: 'a' })).ok).toBe(true);
    expect((await t.call('list_orders', { status: 'paid' })).ok).toBe(true);
    expect(await t.call('get_order', { order_id: 'order_1' })).toMatchObject({ ok: false, error: { code: 'policy_denied' } });
    const u = await session();
    expect((await u.call('list_orders', { status: 'paid' })).ok).toBe(true);
    expect(await u.call('update_order', { order_id: 'order_3', note: 'b' })).toMatchObject({ ok: false, error: { code: 'policy_denied' } });
  });

  it('a script that writes, then reads: the write is allowed, as in tool mode (the dry run read is not "first")', async () => {
    const t = await session();
    const out = await t.call('run_script', { code: 'acme.update_order(order_id="order_3", note="c")\nr = acme.list_orders(status="paid")\nreturn "done"' });
    expect(out.ok, JSON.stringify(out.error)).toBe(true);
    expect(out.data).toBe('done');
  });

  it('a dry run plans a write without making it: a later call in the task is not checked against it', async () => {
    const t = await session();
    const dry = await t.call('run_script', { code: 'acme.update_order(order_id="order_3", note="d")\nreturn 1', mode: 'dry_run' });
    expect(dry.ok, JSON.stringify(dry.error)).toBe(true);
    expect(await t.call('get_order', { order_id: 'order_1' })).toMatchObject({ ok: true });
    // a tool-mode plan (`dry_run: true`) is not a made write either
    const u = await session();
    expect(await u.call('update_order', { order_id: 'order_3', note: 'd', dry_run: true })).toMatchObject({ ok: true });
    expect(await u.call('get_order', { order_id: 'order_1' })).toMatchObject({ ok: true });
  });

  it('a dry run whose answer the agent gets (mode dry_run) counts its reads: their data reached the agent', async () => {
    const t = await session();
    const dry = await t.call('run_script', { code: 'r = acme.list_orders(status="paid")\nreturn len(r["items"])', mode: 'dry_run' });
    expect(dry.ok, JSON.stringify(dry.error)).toBe(true);
    expect(await t.call('update_order', { order_id: 'order_3', note: 'h' })).toMatchObject({ ok: false, error: { code: 'policy_denied' } });
    expect(s.services.tracker.callHistory(await t.task()).map((h) => `${h.tool}:${h.ok}`)).toEqual(['list_orders:true', 'update_order:false']);
  });

  it('a dry run still sees its own earlier calls (it predicts the execute)', async () => {
    const t = await session();
    const dry = await t.call('run_script', { code: 'acme.update_order(order_id="order_3", note="e")\ntry:\n    acme.get_order(order_id="order_1")\n    return "allowed"\nexcept Exception as e:\n    return str(e)', mode: 'dry_run' });
    expect(dry.data.result).toMatch(/no-get-after-update/);
  });

  it('a read the execute pass replays from the dry run counts once, in the script order', async () => {
    const t = await session();
    const code = [
      'acme.list_shipments()',
      'acme.update_order(order_id="order_4", note="f")',
      'try:',
      '    acme.list_customers()',
      '    return "allowed"',
      'except Exception as e:',
      '    return str(e)',
    ].join('\n');
    const out = await t.call('run_script', { code });
    expect(out.ok, JSON.stringify(out.error)).toBe(true);
    expect(out.data).toMatch(/no-customers-after-shipments/);
    const history = s.services.tracker.callHistory(await t.task()).map((h) => `${h.tool}:${h.ok}`);
    expect(history).toEqual(['list_shipments:true', 'update_order:true', 'list_customers:false']);
  });

  it('a request without a session id does not join a session task, but is checked against every open task of the key', async () => {
    const t = await session();
    expect((await t.call('list_orders', { status: 'paid' })).ok).toBe(true);
    // contract 1, same key and client, no MCP session id: it can't say which conversation it is in, so the session's
    // read counts (dropping the session id is no way around a data-flow rule)
    const v1 = rawMcp(`${s.url}/mcp/acme/mock`, key);
    await v1.initialize();
    const r = (await v1.call('update_order', { order_id: 'order_5', note: 'g' })) as { result: { isError?: boolean; content?: Array<{ text?: string }> } };
    expect(r.result.isError, r.result.content?.[0]?.text).toBe(true);
    expect(r.result.content?.[0]?.text).toMatch(/no-update-after-list/);
    // another client name changes nothing either
    const other = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: V2 });
    await other.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'another-agent', version: '1' } });
    expect(assertEnvelope((await other.call('update_order', { order_id: 'order_5', note: 'h' })).result, 'other')).toMatchObject({ ok: false, error: { code: 'policy_denied' } });
    // and the session task did not get the sessionless calls
    expect((await t.call('get_order', { order_id: 'order_1' })).ok).toBe(true);
    expect(s.services.tracker.callHistory(await t.task()).map((h) => h.tool)).toEqual(['list_orders', 'get_order']);
  });

  it('each initialize gets its own MCP session id: separate conversations on one key do not share data-flow history', async () => {
    // a 2025-era client that echoes the session id it was given (as the MCP SDK does)
    const conversation = async () => {
      const res = await fetch(`${s.url}/mcp/acme/mock`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}`, 'mcp-protocol-version': '2025-11-25', ...V2 }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'golden-agent', version: '1.0.0' } } }) });
      await res.text();
      const sid = res.headers.get('mcp-session-id');
      expect(sid).toMatch(/^nrs_/);
      const c = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: { ...V2, 'mcp-session-id': sid! } });
      return { sid, call: async (name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name) };
    };
    const one = await conversation();
    expect((await one.call('list_orders', { status: 'paid' })).ok).toBe(true);
    const two = await conversation();
    expect(two.sid).not.toBe(one.sid);
    // the second conversation read nothing: its write is allowed; the first one's is not
    expect((await two.call('update_order', { order_id: 'order_6', note: 'i' })).ok).toBe(true);
    expect(await one.call('update_order', { order_id: 'order_6', note: 'j' })).toMatchObject({ ok: false, error: { code: 'policy_denied' } });
  });

  it('contract 1 keys tasks by MCP session too', async () => {
    const c1 = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: { 'mcp-session-id': 'v1-a' } });
    const c2 = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: { 'mcp-session-id': 'v1-b' } });
    await c1.initialize();
    await c2.initialize();
    const isError = async (c: typeof c1, name: string, args: Record<string, unknown>) => Boolean(((await c.call(name, args)) as { result: { isError?: boolean } }).result.isError);
    expect(await isError(c1, 'list_orders', { status: 'paid' })).toBe(false);
    expect(await isError(c2, 'update_order', { order_id: 'order_7', note: 'k' })).toBe(false);
    expect(await isError(c1, 'update_order', { order_id: 'order_7', note: 'l' })).toBe(true);
  });
});
