/**
 * Composites that call hidden tools, the shared `lib` and the time helpers (docs/overlays.md, "Composites"), end to
 * end. An Admin MCP agent hides `get_customer`, adds a composite that lists it in `calls` and a `lib`, and publishes;
 * an agent then finds the composite works while `get_customer` stays unknown to tools/list, search_tools, call_tool,
 * run_script, another composite and a direct call. With a file overlay: a policy still refuses the inner call, a
 * profile that admits the composite admits what it calls, and lib/script error lines are told apart.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/client';
import type { RunningServer } from '../../server.js';
import { consoleOn, type TestContext } from '../fakes/app-context.js';
import { bootServer, keyFor, REPO_ROOT } from '../fakes/server.js';
import { adminClient, call } from '../fakes/admin-mcp.js';
import { rawMcp } from '../fakes/golden.js';
import { CLASSIFICATION } from '../../kernel/admin-mcp/classification.js';
import { compiledFor, withNativeCedar, type EngineSet } from '../../dataplane/pipeline/cedar.js';
import type { PolicySpec } from '../../kernel/runtime-config.js';

type Env = Record<string, any>;
const ACME = resolve(REPO_ROOT, 'examples/acme-orders/openapi.yaml');

const LIB = `def customer_label(c):
    return c["name"] + " <" + c["email"] + ">"
`;
const SCRIPT = `o = shop.get_order(order_id=order_id)
c = shop.get_customer(customer_id=o["customerId"])
return {"order": o["id"], "customer": customer_label(c), "at": ops.to_local("2026-03-29T01:30:00Z", "Europe/Berlin")}
`;

const contract2Data = (r: { env: Env }) => r.env.data;

/** Native Cedar policies for every environment of a server, appended after the YAML rules. */
function useNative(s: RunningServer, text: string): void {
  const ev = s.services.policies;
  const cache = new WeakMap<readonly PolicySpec[], EngineSet>();
  ev.native = (_env, rules) => {
    let set = cache.get(rules);
    if (!set) {
      set = withNativeCedar(compiledFor(rules), text, ev.engine!.host.cedar);
      cache.set(rules, set);
    }
    return set;
  };
}

async function agentClient(s: RunningServer, server: string, env: string, key: string, contract: 1 | 2, session: string) {
  const c = rawMcp(`${s.url}/mcp/${server}/${env}`, key, { headers: { 'x-neurouter-contract': String(contract), 'mcp-session-id': session } });
  await c.initialize();
  return c;
}

/** A tools/call answer: the JSON-RPC error, or the result with its envelope (contract 2) / structured content. */
async function callTool(c: Awaited<ReturnType<typeof agentClient>>, name: string, args: Record<string, unknown>): Promise<{ rpcError?: { code: number; message: string }; isError: boolean; env: Env; text: string }> {
  const r = (await c.call(name, args)) as { error?: { code: number; message: string }; result?: { isError?: boolean; structuredContent?: Env; content?: Array<{ text?: string }> } };
  if (r.error) return { rpcError: r.error, isError: true, env: {}, text: r.error.message };
  const text = (r.result?.content ?? []).map((x) => x.text ?? '').join('\n');
  return { isError: Boolean(r.result?.isError), env: r.result?.structuredContent ?? {}, text };
}

describe('composites calling hidden tools, set up through the Admin MCP', () => {
  let s: RunningServer;
  let t: TestContext;
  let agent: Client;
  let serverId: string;
  let key: string;

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_CONFIG: '' });
    t = await consoleOn(s);
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true, maxScopes: ['read', 'write'] } }, 200);
    const k = await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'composite agent', scopes: ['admin:read', 'admin:write'] } }, 200);
    agent = await adminClient(s, k.token);
    const created = await call(agent, 'create_server', { body: { slug: 'shop', name: 'Shop', source: { content: await readFile(ACME, 'utf8') }, environments: [{ slug: 'dev', kind: 'dev', baseUrl: 'mock:' }] } });
    expect(created.r.isError, created.text).toBeFalsy();
    await s.services.jobs.idle();
    serverId = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'shop'))!.id;

    const ops = [
      { op: 'set', selector: 'operationId:getCustomer', field: 'hidden', value: true },
      { op: 'set_lib', value: LIB },
      { op: 'set_composite', name: 'order_customer', value: { description: 'Show who placed an order.', inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] }, calls: ['get_order', 'get_customer'], script: SCRIPT } },
      // a composite that does not list it: get_customer is unknown to its script too
      { op: 'set_composite', name: 'sneaky', value: { description: 'Try a hidden tool without listing it.', script: 'return shop.get_customer(customer_id="cus_1")' } },
    ];
    const edit = await call(agent, 'edit_overlay_draft', { id: serverId, body: { ops } });
    expect(edit.r.isError, edit.text).toBeFalsy();
    const draft = await t.json(t.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    expect(draft.yaml).toContain('calls:');
    expect(draft.yaml).toContain('lib: |');
    const pub = await call(agent, 'publish_overlay', { id: serverId, message: 'composite with a hidden tool' });
    expect(pub.r.isError, pub.text).toBeFalsy();
    await s.services.jobs.idle();
    key = await keyFor(s, 'shop', 'dev', ['tools:read', 'code:run']);
  }, 180_000);
  afterAll(async () => {
    await agent?.close().catch(() => {});
    await s?.close();
  });

  it('the edit_overlay_draft description names composites calls and lib', () => {
    const c = CLASSIFICATION['overlays.updateDraft'] as { description?: string };
    expect(c.description).toMatch(/calls.*hidden tool.*set_lib \/ unset_lib/s);
  });

  it.each([1, 2] as const)('contract %i: the composite calls the hidden tool, with the lib and a time helper', async (contract) => {
    const c = await agentClient(s, 'shop', 'dev', key, contract, `cc-ok-${contract}`);
    const r = await callTool(c, 'order_customer', { order_id: 'order_1' });
    expect(r.isError, r.text).toBe(false);
    const data = contract === 2 ? r.env.data : r.env.result;
    expect(data).toMatchObject({ order: 'order_1', customer: expect.stringMatching(/^.+ <.+@.+>$/), at: '2026-03-29T03:30:00+02:00' });
  });

  it.each([1, 2] as const)('contract %i: get_customer stays unknown everywhere else', async (contract) => {
    const c = await agentClient(s, 'shop', 'dev', key, contract, `cc-hidden-${contract}`);
    const listed = (await c.list()).map((x) => x.name);
    expect(listed).toContain('order_customer');
    expect(listed).not.toContain('get_customer');
    const search = await callTool(c, 'search_tools', { query: 'get customer by id' });
    expect(search.text).not.toContain('get_customer');
    const direct = await callTool(c, 'get_customer', { customer_id: 'cus_1' });
    expect(direct.isError).toBe(true);
    expect(direct.text).toMatch(/not found|unknown/i);
    const viaCallTool = await callTool(c, 'call_tool', { name: 'get_customer', arguments: { customer_id: 'cus_1' } });
    expect(viaCallTool.isError).toBe(true);
    const script = await callTool(c, 'run_script', { code: 'return shop.get_customer(customer_id="cus_1")' });
    expect(script.isError).toBe(true);
    expect(script.text).toMatch(/unknown_tool|No function|no function|not found|has no attribute|has no member/i);
    const other = await callTool(c, 'sneaky', {});
    expect(other.isError).toBe(true);
    expect(other.text).toMatch(/unknown_tool|No function|no function|not found|has no attribute|has no member/i);
  });

  it('hidden tools leave no traffic examples, and get_examples treats them as unknown', async () => {
    const c = await agentClient(s, 'shop', 'dev', key, 2, 'cc-examples');
    expect((await callTool(c, 'order_customer', { order_id: 'order_2' })).isError).toBe(false);
    const rows = await s.services.dbs.main.db.selectFrom('examples').select(['tool_name']).where('tool_name', '=', 'get_customer').execute();
    expect(rows).toEqual([]);
    const ex = await callTool(c, 'neurouter_get_examples', { tool: 'get_customer' });
    expect(ex.isError, ex.text).toBe(false);
    expect(contract2Data(ex)).toMatchObject({ examples: [], source: 'none' });
  });

  it('audits the inner call of the hidden tool under the composite run', async () => {
    await s.services.auditStore.flush();
    const rows = await s.services.dbs.audit.db.selectFrom('audit_log').select(['kind', 'tool_name', 'decision', 'script_run_id', 'params_redacted']).where('tenant_id', '=', DEFAULT_TENANT_ID).orderBy('ts').execute();
    const inner = rows.filter((r) => r.kind === 'tool_call' && r.tool_name === 'get_customer' && r.decision === 'allowed');
    expect(inner.length).toBeGreaterThan(0);
    const runs = rows.filter((r) => r.kind === 'script_run' && inner.some((i) => i.script_run_id === r.script_run_id));
    expect(runs.length).toBeGreaterThan(0);
    const params = JSON.parse(runs[0]!.params_redacted ?? '{}') as Env;
    expect(params).toMatchObject({ composite: 'order_customer', lib_hash: expect.any(String) });
  });
});

/* ------------------------------------------------------------------ file overlay: policies, profiles, error lines */

const OVERLAY = `overlay: 1
tools:
  operationId:getCustomer: { hidden: true }
lib: |
  def label(c):
      return c["name"]

  def broken():
      return {}["missing"]
composites:
  order_customer:
    description: Show who placed an order.
    inputSchema: { type: object, properties: { order_id: { type: string } }, required: [order_id] }
    calls: [get_order, get_customer]
    script: |
      o = acme.get_order(order_id=order_id)
      return label(acme.get_customer(customer_id=o["customerId"]))
  lib_error:
    description: Fails inside the lib.
    script: |
      x = 1
      return broken()
  script_error:
    description: Fails in its own script.
    script: |
      x = 1
      return {}["nope"]
  local_times:
    description: Convert times.
    script: |
      return {"one": ops.to_local("2026-10-25T00:30:00Z", "Europe/Berlin"), "many": ops.to_local(iso=["2026-01-01T12:00:00Z", "2026-07-01T12:00:00Z"], tz="America/New_York"), "utc": ops.from_local("2026-03-29T02:30:00", "Europe/Berlin"), "now": ops.now_in("UTC")[:4]}
  bad_zone:
    description: An unknown zone.
    script: |
      try:
          ops.to_local("2026-01-01T00:00:00Z", "Mars/Base")
      except ValueError as e:
          return str(e)
  pages_unknown:
    description: Reads a function that does not exist.
    script: |
      return ops.pages("acme.nope_tool")
  time_flood:
    description: Converts without end.
    script: |
      while True:
          ops.from_local(["2026-01-01T00:00:00"] * 1000, "UTC")
  note_order:
    description: Note an order.
    write: true
    inputSchema: { type: object, properties: { order_id: { type: string } }, required: [order_id] }
    calls: [update_order]
    script: |
      return acme.update_order(order_id=order_id, note="checked")
profiles:
  narrow: { tools: [order_customer] }
`;

function config(policies: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'nr-cc-'));
  writeFileSync(join(dir, 'acme.overlay.yaml'), OVERLAY);
  const file = join(dir, 'neurouter.yaml');
  writeFileSync(
    file,
    `version: 1
settings:
  codeMode: { enabled: true }
servers:
  - slug: acme
    name: Acme Orders
    spec: { path: ${JSON.stringify(ACME)} }
    overlay: ${JSON.stringify(join(dir, 'acme.overlay.yaml'))}
    environments:
      - slug: mock
        kind: dev
        baseUrl: "mock:"
        codeMode: true
${policies ? `        policies:\n${policies}\n` : ''}      - slug: open
        kind: dev
        baseUrl: "mock:"
        codeMode: true
      - slug: writes
        kind: dev
        baseUrl: "mock:"
        writes: { enabled: true }
        codeMode: true`,
  );
  return file;
}

describe.each([1, 2] as const)('composites with a file overlay (contract %i)', (contract) => {
  let s: RunningServer;
  let key: string;
  let openKey: string;
  let narrowKey: string;
  let writeKey: string;
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config('          - { name: no-customers, deny: { tools: [get_customer] }, message: "Customer records are off." }') });
    key = await keyFor(s, 'acme', 'mock', ['tools:read', 'code:run']);
    openKey = await keyFor(s, 'acme', 'open', ['tools:read', 'code:run']);
    narrowKey = await keyFor(s, 'acme', 'open', ['tools:read', 'code:run'], { profile: 'narrow' });
    writeKey = await keyFor(s, 'acme', 'writes', ['tools:read', 'tools:write', 'code:run']);
    useNative(s, '@id("update-needs-admin") @approval("role:admin") @message("Order updates need an admin\'s approval.") forbid (principal, action == Action::"update_order", resource);');
  }, 120_000);
  afterAll(async () => {
    await s?.close();
  });

  it('a policy still refuses the hidden inner call', async () => {
    const c = await agentClient(s, 'acme', 'mock', key, contract, `fo-policy-${contract}`);
    const r = await callTool(c, 'order_customer', { order_id: 'order_1' });
    expect(r.isError).toBe(true);
    // reported as a failed step of the composite: its code, no hidden name, message, fields or error id
    expect(r.text).toMatch(/A step of order_customer failed \(policy_denied\)/);
    expect(r.text).not.toMatch(/get_customer|Customer records are off|error_id/);
    if (contract === 2) expect(r.env.error).toMatchObject({ code: 'policy_denied', next: [] });
    if (contract === 2) expect(r.env.error.error_id).toBeUndefined();
    // the inner call's error event is unknown to the agent's explain_error
    const ev = await s.services.dbs.main.db.selectFrom('error_events').select(['error_id']).where('tool_name', '=', 'get_customer').executeTakeFirst();
    expect(ev).toBeTruthy();
    const explained = await callTool(c, 'neurouter_explain_error', { error_id: ev!.error_id });
    expect(explained.text, explained.text).toMatch(/Unknown error id|No error err_\w+ is known/);
    expect(explained.text).not.toContain('get_customer');
  });

  it('keeps next calls of built-in tools (search_tools) in a composite error', async () => {
    if (contract !== 2) return;
    const c = await agentClient(s, 'acme', 'open', openKey, contract, `fo-next-${contract}`);
    const r = await callTool(c, 'pages_unknown', {});
    expect(r.isError).toBe(true);
    expect(r.env.error.next.map((n: { tool: string }) => n.tool)).toContain('search_tools');
  });

  it('time helpers have a per-run budget: an endless loop stops with a limit error', async () => {
    const c = await agentClient(s, 'acme', 'open', openKey, contract, `fo-flood-${contract}`);
    const t0 = Date.now();
    const r = await callTool(c, 'time_flood', {});
    expect(r.isError).toBe(true);
    expect(r.text, r.text).toMatch(/at most 5000 conversions per run/);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('an inner write that needs an approval is refused with a hint that fits composites', async () => {
    const c = await agentClient(s, 'acme', 'writes', writeKey, contract, `fo-approval-${contract}`);
    const r = await callTool(c, 'note_order', { order_id: 'order_1' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/note_order is a composite tool, and a composite can't wait for an approval; make this write directly or with run_script/);
    expect(r.text).not.toMatch(/run the script again/);
  });

  it('a profile that admits the composite admits its calls; the tool stays out of the profile elsewhere', async () => {
    const c = await agentClient(s, 'acme', 'open', narrowKey, contract, `fo-profile-${contract}`);
    expect((await c.list()).map((x) => x.name)).toEqual(expect.arrayContaining(['order_customer']));
    expect((await c.list()).map((x) => x.name)).not.toContain('get_order');
    const ok = await callTool(c, 'order_customer', { order_id: 'order_1' });
    expect(ok.isError, ok.text).toBe(false);
    expect((await callTool(c, 'get_order', { order_id: 'order_1' })).isError).toBe(true);
  });

  it('error lines say lib or script', async () => {
    const c = await agentClient(s, 'acme', 'open', openKey, contract, `fo-lines-${contract}`);
    const inLib = await callTool(c, 'lib_error', {});
    expect(inLib.isError).toBe(true);
    expect(inLib.text).toMatch(/lib line 5/);
    const inScript = await callTool(c, 'script_error', {});
    expect(inScript.isError).toBe(true);
    expect(inScript.text).not.toMatch(/lib line/);
    if (contract === 2) expect(inScript.env.error).toMatchObject({ line: 2 });
    else expect(inScript.env.error).toMatchObject({ line: 2 });
  });

  it('time helpers: DST-correct conversions, lists, and a clear error for an unknown zone', async () => {
    const c = await agentClient(s, 'acme', 'open', openKey, contract, `fo-time-${contract}`);
    const r = await callTool(c, 'local_times', {});
    expect(r.isError, r.text).toBe(false);
    expect(contract === 2 ? r.env.data : r.env.result).toEqual({ one: '2026-10-25T02:30:00+02:00', many: ['2026-01-01T07:00:00-05:00', '2026-07-01T08:00:00-04:00'], utc: '2026-03-29T01:30:00Z', now: expect.stringMatching(/^\d{4}$/) });
    const bad = await callTool(c, 'bad_zone', {});
    expect(contract === 2 ? bad.env.data : bad.env.result).toMatch(/unknown time zone "Mars\/Base"/);
    const script = await callTool(c, 'run_script', { code: 'return ops.now_in("America/New_York")' });
    expect(script.isError, script.text).toBe(false);
    expect(contract === 2 ? script.env.data : script.env.result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-0[45]:00$/);
  });
});
