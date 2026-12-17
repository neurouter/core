import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import type { RunningServer } from '../../server.js';
import { compiledFor, withNativeCedar, type EngineSet } from '../../dataplane/pipeline/cedar.js';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor, mcpClient, REPO_ROOT } from '../fakes/server.js';

const FIXTURES = resolve(REPO_ROOT, 'apps/server/src/test/fixtures');
const ALL = ['tools:read', 'tools:write', 'code:run'] as const;
type Env = Record<string, any>;

function config(kind: 'dev' | 'prod' = 'dev'): string {
  const dir = mkdtempSync(join(tmpdir(), 'nr-p4b-'));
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
    exposure: { contract: 2 }
    environments:
      - slug: mock
        kind: ${kind}
        baseUrl: "mock:"
        writes: { enabled: true${kind === 'prod' ? ', confirm: elicit' : ''} }
        codeMode: true`,
  );
  return file;
}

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

async function client(s: RunningServer, key: string, session: string) {
  const c = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: { 'x-neurouter-contract': '2', 'mcp-session-id': session } });
  await c.initialize();
  return { call: async (name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name), raw: c };
}

const POLICY = '@id("update-needs-admin") @approval("role:admin") @message("Order updates need an admin\'s approval.") forbid (principal, action == Action::"update_order", resource);';
const SCRIPT = `orders = acme.list_orders(limit=2)
n = 0
for oid in ["order_1", "order_2"]:
    acme.update_order(order_id=oid, note="checked")
    n += 1
return n`;


const OTHER_ADMIN = { userId: 'u-other-admin', email: 'other@example.test', name: 'Other Admin', role: 'admin' as const, groups: [] as string[] };

async function approvalOf(s: RunningServer, out: Env) {
  expect(out, JSON.stringify(out)).toMatchObject({ ok: false, error: { code: 'approval_pending' } });
  const id = out.data.approval.approval_id as string;
  return (await s.services.approvals.get(DEFAULT_TENANT_ID, id))!;
}
async function approve(s: RunningServer, out: Env): Promise<string> {
  const v = await approvalOf(s, out);
  expect((await s.services.approvals.decide(DEFAULT_TENANT_ID, v.id, OTHER_ADMIN, 'approve', v.planHash)).status).toBe('approved');
  return v.id;
}
const db = (s: RunningServer) => s.services.dbs.main.db;

describe('batch approvals (cedar)', () => {
  let s: RunningServer;
  let key: string;
  let other: string;
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config(), });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
    other = await keyFor(s, 'acme', 'mock', [...ALL]);
    useNative(s, POLICY);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it('approval_pending shape: contract 2 puts the details in `data`; contract 1 keeps them next to `error` (docs/approvals.md)', async () => {
    const k = await keyFor(s, 'acme', 'mock', [...ALL]);
    const v2 = await (await client(s, k, 'ba-shape-2')).call('run_script', { code: SCRIPT });
    expect(v2).toMatchObject({ ok: false, error: { code: 'approval_pending', retry: 'after_wait' }, data: { approval: { approval_id: expect.any(String), link: expect.any(String), expires_at: expect.any(String) }, plan: expect.any(Array) } });
    const c1 = rawMcp(`${s.url}/mcp/acme/mock`, k, { headers: { 'x-neurouter-contract': '1', 'mcp-session-id': 'ba-shape-1' } });
    await c1.initialize();
    const sc = ((await c1.call('run_script', { code: SCRIPT })).result as { structuredContent: Env }).structuredContent;
    expect(sc).toMatchObject({ error: { code: 'approval_pending' }, approval: { approval_id: expect.any(String), link: expect.any(String), expires_at: expect.any(String) }, plan: expect.any(Array) });
    expect(sc.data).toBeUndefined();
  });

  it('suspends at the first write, asks for one approval of the whole plan, resumes once approved', async () => {
    const c = await client(s, key, 'ba-1');
    const out = await c.call('run_script', { code: SCRIPT });
    expect(out.error.next).toEqual([{ tool: 'neurouter_approval_status', args: { approval_id: out.data.approval.approval_id } }, { tool: 'run_script', args: { resume: out.data.approval.approval_id } }]);
    expect(out.data.approval).toMatchObject({ status: 'pending', writes: 2, assurance: 'human', link: expect.stringMatching(/\/approvals\//), policies: [{ policy: 'env:update-needs-admin', approver: 'role:admin' }] });
    expect(out.data.plan.map((p: Env) => [p.tool, p.args.order_id, p.count])).toEqual([['update_order', 'order_1', 1], ['update_order', 'order_2', 1]]);
    const v = await approvalOf(s, out);
    // nothing was written yet: the mock still has no note
    const before = await c.call('run_script', { code: 'return acme.get_order(order_id="order_1").get("note")' });
    expect(before.data).not.toBe('checked');
    // pending: resume answers approval_pending again; the status tool says so
    expect((await c.call('run_script', { resume: v.id })).error.code).toBe('approval_pending');
    expect((await c.call('neurouter_approval_status', { approval_id: v.id })).data).toMatchObject({ status: 'pending', script: 'pending' });
    // the same call again finds the same approval (idempotent retry)
    expect((await c.call('run_script', { code: SCRIPT })).data.approval.approval_id).toBe(v.id);
    await s.services.approvals.decide(DEFAULT_TENANT_ID, v.id, OTHER_ADMIN, 'approve', v.planHash);
    expect((await c.call('neurouter_approval_status', { approval_id: v.id })).data.next).toEqual([{ tool: 'run_script', args: { resume: v.id } }]);
    const run = await c.call('run_script', { resume: v.id });
    expect(run.ok, JSON.stringify(run.error)).toBe(true);
    expect(run.data.result).toBe(2);
    expect(run.data.batch).toMatchObject({ approval_id: v.id, done: [{ tool: 'update_order', args: { order_id: 'order_1' } }, { tool: 'update_order', args: { order_id: 'order_2' } }], failed: [], not_run: [] });
    expect(JSON.stringify(run)).not.toMatch(/atomic|transaction/i);
    // an approval runs once
    const again = await c.call('run_script', { resume: v.id });
    expect(again.error).toMatchObject({ code: 'confirmation_declined', message: expect.stringMatching(/already resumed/) });
    // the approval page record is chained: request hash → decision hash; the audit log has both events
    const after = (await s.services.approvals.get(DEFAULT_TENANT_ID, v.id))!;
    expect(after.decisions[0]!.recordHash).toBe(after.recordHash);
    expect(after.recordHash).not.toBe(v.recordHash);
    await s.services.auditStore.flush();
    const events = await s.services.dbs.audit.db.selectFrom('audit_log').select(['action']).where('target_id', '=', v.id).execute();
    expect(events.map((e) => e.action).sort()).toEqual(['approvals.approve', 'approvals.request']);
  });

  it('refuses self-approval by the key owner; another admin may approve; a viewer may not', async () => {
    const c = await client(s, key, 'ba-self');
    const v = await approvalOf(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_3') }));
    const owner = (await s.services.users.ensureBootstrapAdmin())!;
    const self = { userId: owner.id, email: owner.email, name: owner.name, role: 'admin' as const, groups: [] };
    await expect(s.services.approvals.decide(DEFAULT_TENANT_ID, v.id, self, 'approve', v.planHash)).rejects.toMatchObject({ code: 'self_approval' });
    await expect(s.services.approvals.decide(DEFAULT_TENANT_ID, v.id, { ...OTHER_ADMIN, userId: 'u-viewer', role: 'viewer' }, 'approve', v.planHash)).rejects.toMatchObject({ code: 'not_eligible' });
    await expect(s.services.approvals.decide(DEFAULT_TENANT_ID, v.id, OTHER_ADMIN, 'approve', 'another-plan')).rejects.toMatchObject({ code: 'plan_changed' });
    expect((await s.services.approvals.decide(DEFAULT_TENANT_ID, v.id, OTHER_ADMIN, 'approve', v.planHash)).status).toBe('approved');
  });

  it('a declined batch never runs', async () => {
    const c = await client(s, key, 'ba-decline');
    const v = await approvalOf(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_4') }));
    await s.services.approvals.decide(DEFAULT_TENANT_ID, v.id, OTHER_ADMIN, 'decline', v.planHash);
    const r = await c.call('run_script', { resume: v.id });
    expect(r.error).toMatchObject({ code: 'confirmation_declined', message: expect.stringMatching(/declined/) });
  });

  it('another credential cannot resume (or even see) the approval', async () => {
    const c = await client(s, key, 'ba-cred');
    const id = await approve(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_7') }));
    const o = await client(s, other, 'ba-cred-2');
    expect((await o.call('run_script', { resume: id })).error.code).toBe('not_found');
    expect((await o.call('neurouter_approval_status', { approval_id: id })).error.code).toBe('not_found');
    // still resumable by its own credential
    expect((await c.call('run_script', { resume: id })).ok).toBe(true);
  });

  it('a tampered snapshot is refused (AES-GCM), and the batch is closed', async () => {
    const c = await client(s, key, 'ba-tamper');
    const id = await approve(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_8') }));
    const row = await db(s).selectFrom('script_suspensions').select(['id', 'sealed']).where('approval_id', '=', id).executeTakeFirstOrThrow();
    const bad = Buffer.from(row.sealed);
    bad[Math.floor(bad.length / 2)]! ^= 0x01;
    await db(s).updateTable('script_suspensions').set({ sealed: bad }).where('id', '=', row.id).execute();
    const r = await c.call('run_script', { resume: id });
    expect(r.error).toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/could not be opened/) });
    expect((await db(s).selectFrom('script_suspensions').select('status').where('id', '=', row.id).executeTakeFirstOrThrow()).status).toBe('refused');
  });

  it('a snapshot moved to another approval (swapped AAD) is refused', async () => {
    const c = await client(s, key, 'ba-swap');
    const a = await approve(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_9') }));
    const b = await approve(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_10') }));
    const ra = await db(s).selectFrom('script_suspensions').select(['sealed', 'kek_id']).where('approval_id', '=', a).executeTakeFirstOrThrow();
    await db(s).updateTable('script_suspensions').set({ sealed: ra.sealed }).where('approval_id', '=', b).execute();
    expect((await c.call('run_script', { resume: b })).error.message).toMatch(/could not be opened/);
  });

  it('an expired approval is not resumed', async () => {
    const c = await client(s, key, 'ba-exp');
    const id = await approve(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_11') }));
    await db(s).updateTable('script_suspensions').set({ expires_at: 1 }).where('approval_id', '=', id).execute();
    await db(s).updateTable('approvals').set({ expires_at: 1 }).where('id', '=', id).execute();
    expect((await c.call('run_script', { resume: id })).error.message).toMatch(/expired/);
  });

  it('a changed executor build (version pin) refuses the resume', async () => {
    const c = await client(s, key, 'ba-ver');
    const id = await approve(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_12') }));
    const row = await db(s).selectFrom('script_suspensions').select(['id', 'binding']).where('approval_id', '=', id).executeTakeFirstOrThrow();
    await db(s).updateTable('script_suspensions').set({ binding: JSON.stringify({ ...JSON.parse(row.binding), montyVersion: '0.0.1' }) }).where('id', '=', row.id).execute();
    expect((await c.call('run_script', { resume: id })).error).toMatchObject({ code: 'unavailable', message: expect.stringMatching(/version pin/) });
  });

  it('a hard forbid added between the approval and the resume refuses it; nothing is written', async () => {
    const c = await client(s, key, 'ba-forbid');
    const id = await approve(s, await c.call('run_script', { code: SCRIPT.replace('order_1', 'order_13') }));
    useNative(s, `${POLICY}\n@id("freeze") @message("Order changes are frozen.") forbid (principal, action == Action::"update_order", resource) when { context.args.order_id == "order_13" };`);
    try {
      const r = await c.call('run_script', { resume: id });
      expect(r.error).toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/frozen/) });
      const after = await c.call('run_script', { mode: 'dry_run', code: 'return acme.get_order(order_id="order_13").get("note")' });
      expect(after.data.result).not.toBe('checked');
    } finally {
      useNative(s, POLICY);
    }
  });

  it('a write outside the approved plan is refused with a catchable ConfirmationRequired; the batch is marked deviated', async () => {
    const c = await client(s, key, 'ba-dev');
    const code = `acme.update_order(order_id="order_15", note="batch-1")
o = acme.get_order(order_id="order_15")
if o.get("note") == "batch-1":
    try:
        acme.update_order(order_id="order_16", note="extra")
    except ConfirmationRequired as e:
        return "refused: " + str(e)
return "no extra write"`;
    const out = await c.call('run_script', { code });
    const id = await approve(s, out);
    expect(out.data.plan).toHaveLength(1);
    const r = await c.call('run_script', { resume: id });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.data.result).toMatch(/^refused: .*not in the approved plan/);
    expect(r.data.batch).toMatchObject({ done: [{ args: { order_id: 'order_15' } }], failed: [{ args: { order_id: 'order_16' } }], deviated: expect.any(String) });
    expect((await db(s).selectFrom('script_suspensions').select('status').where('approval_id', '=', id).executeTakeFirstOrThrow()).status).toBe('deviated');
  });

  it("refuses a write that uses an earlier write's result (dependent writes, v1)", async () => {
    const c = await client(s, key, 'ba-depend');
    const r = await c.call('run_script', { code: 'a = acme.update_order(order_id="order_17", note="x")\nacme.update_order(order_id="order_18", note=str(a))\nreturn 1' });
    expect(r.error).toMatchObject({ code: 'script_error', message: expect.stringMatching(/uses the result of an earlier write/) });
  });

  it('static pre-check: a computed function name is refused before anything runs', async () => {
    const c = await client(s, key, 'ba-dyn');
    const r = await c.call('run_script', { code: 'name = "update_" + "order"\nf = getattr(acme, name)\nf(order_id="order_19", note="x")\nreturn 1' });
    expect(r.error).toMatchObject({ code: 'script_error', message: expect.stringMatching(/name the function literally/) });
  });

  it('static pre-check: a script that is invalid anyway gets its real error first, not the computed-name refusal', async () => {
    const c = await client(s, key, 'ba-dyn-invalid');
    const r = await c.call('run_script', { code: 'r = ops.parallel([lambda: acme.get_order(order_id="order_1"), lambda: acme.get_order(order_id="order_2")])\nreturn r' });
    expect(r.error.code, JSON.stringify(r.error)).toBe('script_error');
    expect(r.error.message).toMatch(/^Type error: .*parallel/);
    expect(r.error.message).not.toMatch(/approval policies|name the function literally/);
    // a valid script that picks a function by a computed name is still refused, and nothing ran
    const ok = await c.call('run_script', { code: 'calls = [("acme.get_order", {"order_id": "order_" + str(i)}) for i in range(2)]\nreturn ops.parallel(calls)' });
    expect(ok.error).toMatchObject({ code: 'script_error', message: expect.stringMatching(/name the function literally/) });
  });

  it('static pre-check: a named write the hard set forbids fails fast', async () => {
    useNative(s, `${POLICY}\n@id("no-cancel") forbid (principal, action == Action::"cancel_order", resource);`);
    try {
      const c = await client(s, key, 'ba-ff');
      const r = await c.call('run_script', { code: 'acme.update_order(order_id="order_20", note="x")\nif False:\n    acme.cancel_order(order_id="order_20", reason="other")\nreturn 1' });
      expect(r.error).toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/cancel_order.*env:no-cancel.*not run/) });
    } finally {
      useNative(s, POLICY);
    }
  });

  it('a direct write an approval policy matches asks for an approval of that call (no run_script needed)', async () => {
    const c = await client(s, key, 'ba-tool');
    const r = await c.call('update_order', { order_id: 'order_21', note: 'x' });
    expect(r).toMatchObject({ ok: false, error: { code: 'approval_pending', retry: 'after_wait' }, data: { approval: { writes: 1, link: expect.stringMatching(/\/approvals\//) } } });
    expect(JSON.stringify(r)).not.toMatch(/run_script/);
  });

  it('lists the approval status tool and run_script resume', async () => {
    const c = await client(s, key, 'ba-list');
    const tools = await c.raw.list();
    expect(tools.map((t) => t.name)).toContain('neurouter_approval_status');
    expect((tools.find((t) => t.name === 'run_script')!.inputSchema as Env).properties.resume).toBeTruthy();
  });

  it('a client with URL elicitation is asked to open the approval page (-32042); its retry finds the approval', async () => {
    const c = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: { 'x-neurouter-contract': '2', 'mcp-session-id': 'ba-url' } });
    await c.initialize({ elicitation: { url: {} } });
    const code = SCRIPT.replace('order_1', 'order_22');
    const r = (await c.call('run_script', { code })) as Env;
    expect(r.error?.code).toBe(-32042);
    const el = r.error.data.elicitations[0];
    expect(el).toMatchObject({ mode: 'url', url: expect.stringMatching(/\/approvals\//) });
    const again = assertEnvelope((await c.call('run_script', { code })).result, 'retry');
    expect(again.data.approval.link).toBe(el.url);
  });

  it('the snapshot of a script holding over 8 MiB at its first write is refused', async () => {
    const c = await client(s, key, 'ba-big');
    const r = await c.call('run_script', { code: 'big = ["x" * 1000 + str(i) for i in range(12000)]\nacme.update_order(order_id="order_23", note="x")\nreturn len(big)' });
    expect(r.error).toMatchObject({ code: 'limit_exceeded', message: expect.stringMatching(/over the 8 MiB/) });
  });
});

describe('batch approvals: client assurance and other engines', () => {
  it('client assurance: the user approves the plan in the MCP client; no suspension', async () => {
    const s = await bootServer({ NEUROUTER_CONFIG: config(), });
    try {
      useNative(s, POLICY.replace('@approval("role:admin")', '@approval("role:admin") @assurance("client")'));
      const key = await keyFor(s, 'acme', 'mock', [...ALL]);
      const asked: string[] = [];
      const cl = await mcpClient(s, 'acme', 'mock', key, { elicitation: true, era: 'modern', headers: { 'x-neurouter-contract': '2' }, onElicit: (m) => (asked.push(m), { approve: true }) });
      const r = assertEnvelope(await cl.callTool({ name: 'run_script', arguments: { code: SCRIPT } }), 'client');
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatch(/Approve this batch/);
      expect(r.data.batch.done).toHaveLength(2);
      expect(await s.services.dbs.main.db.selectFrom('approvals').select('id').execute()).toEqual([]);
      await cl.close();
    } finally {
      await s.close();
    }
  }, 60_000);

  it('NEUROUTER_POLICIES=off: approval policies are not evaluated; the write runs without an approval', async () => {
    const s = await bootServer({ NEUROUTER_CONFIG: config(), NEUROUTER_POLICIES: 'off' });
    try {
      useNative(s, POLICY);
      expect(s.services.policies.enabled).toBe(false);
      const key = await keyFor(s, 'acme', 'mock', [...ALL]);
      const c = await client(s, key, 'ba-off');
      const r = await c.call('run_script', { code: 'acme.update_order(order_id="order_1", note="x")\nreturn "written"' });
      expect(r.ok, JSON.stringify(r.error)).toBe(true);
      expect(r.data).toBe('written');
      expect(await s.services.dbs.main.db.selectFrom('approvals').select('id').execute()).toEqual([]);
    } finally {
      await s.close();
    }
  }, 60_000);
});

/**
 * One-call approvals (docs/approvals.md): in tool mode (no run_script), a write an approval policy matches asks for an
 * approval of exactly that call; the agent repeats the call once it is approved. Same properties as a batch: approved
 * out of band by someone else, bound to the call and the credential, single use, and the hard set decides again.
 */
describe('one-call approvals (tool mode)', () => {
  let s: RunningServer;
  let key: string;
  let other: string;
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config() });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
    other = await keyFor(s, 'acme', 'mock', [...ALL]);
    useNative(s, POLICY);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  async function tools(k: string, session: string, headers: Record<string, string> = {}) {
    const c = rawMcp(`${s.url}/mcp/acme/mock`, k, { headers: { 'x-neurouter-contract': '2', 'x-neurouter-exposure': 'tools', 'mcp-session-id': session, ...headers } });
    await c.initialize();
    return { call: async (name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name), raw: c };
  }
  const note = async (c: Awaited<ReturnType<typeof tools>>, id: string) => { const r = await c.call("get_order", { order_id: id }); if (!r.ok) throw new Error(JSON.stringify(r)); return r.data.note; };

  it('tool mode lists the approval status tool, and no run_script', async () => {
    const names = (await (await tools(key, 'oc-list')).raw.list()).map((t) => t.name);
    expect(names).toContain('neurouter_approval_status');
    expect(names).not.toContain('run_script');
  });

  it('pending → approved by another member → the same call runs once; a second repeat needs a new approval', async () => {
    const c = await tools(key, 'oc-1');
    const args = { order_id: 'order_2', note: 'approved-2' };
    const out = await c.call('update_order', args);
    expect(out, JSON.stringify(out)).toMatchObject({ ok: false, error: { code: 'approval_pending', retry: 'after_wait' }, data: { approval: { status: 'pending', writes: 1, assurance: 'human', policies: [{ policy: 'env:update-needs-admin', approver: 'role:admin' }] } } });
    const id = out.data.approval.approval_id as string;
    expect(out.data.plan).toMatchObject([{ tool: 'update_order', args, count: 1 }]);
    expect(out.error.next).toEqual([{ tool: 'neurouter_approval_status', args: { approval_id: id } }, { tool: 'update_order', args }]);
    expect(out.error.message).not.toMatch(/run_script/);
    expect(await note(c, 'order_2')).not.toBe('approved-2');
    // pending: the same call answers the same approval; other arguments are another approval
    expect((await c.call('update_order', args)).data.approval.approval_id).toBe(id);
    expect((await c.call('update_order', { ...args, note: 'other' })).data.approval.approval_id).not.toBe(id);
    expect((await c.call('neurouter_approval_status', { approval_id: id })).data).toMatchObject({ status: 'pending' });
    // run_script(resume) is not the way on for a one-call approval (and tool mode has no run_script)
    const v = (await s.services.approvals.get(DEFAULT_TENANT_ID, id))!;
    const owner = (await s.services.users.ensureBootstrapAdmin())!;
    await expect(s.services.approvals.decide(DEFAULT_TENANT_ID, id, { userId: owner.id, email: owner.email, name: owner.name, role: 'admin', groups: [] }, 'approve', v.planHash)).rejects.toMatchObject({ code: 'self_approval' });
    expect((await s.services.approvals.decide(DEFAULT_TENANT_ID, id, OTHER_ADMIN, 'approve', v.planHash)).status).toBe('approved');
    expect((await c.call('neurouter_approval_status', { approval_id: id })).data.next).toEqual([{ tool: 'update_order', args }]);
    const run = await c.call('update_order', args);
    expect(run.ok, JSON.stringify(run.error)).toBe(true);
    expect(await note(c, 'order_2')).toBe('approved-2');
    expect((await db(s).selectFrom('script_suspensions').select(['status', 'resumed_run_id']).where('approval_id', '=', id).executeTakeFirstOrThrow())).toMatchObject({ status: 'resumed', resumed_run_id: expect.any(String) });
    // single use: the same call again asks for a new approval
    const again = await c.call('update_order', args);
    expect(again.error.code).toBe('approval_pending');
    expect(again.data.approval.approval_id).not.toBe(id);
  });

  it('call_tool (search discovery) gets the same one-call approval', async () => {
    const c = await tools(key, 'oc-calltool');
    const out = await c.call('call_tool', { name: 'update_order', arguments: { order_id: 'order_3', note: 'x' } });
    expect(out).toMatchObject({ ok: false, error: { code: 'approval_pending' }, data: { approval: { writes: 1 } } });
  });

  it('another credential never uses the approval: its repeat is a new approval', async () => {
    const c = await tools(key, 'oc-cred');
    const args = { order_id: 'order_4', note: 'mine' };
    const id = await approve(s, await c.call('update_order', args));
    const o = await tools(other, 'oc-cred-2');
    const theirs = await o.call('update_order', args);
    expect(theirs.error.code).toBe('approval_pending');
    expect(theirs.data.approval.approval_id).not.toBe(id);
    expect((await o.call('neurouter_approval_status', { approval_id: id })).error.code).toBe('not_found');
    expect(await note(c, 'order_4')).not.toBe('mine');
  });

  it('a hard forbid added after the approval refuses the repeat; nothing is written and the approval is not used', async () => {
    const c = await tools(key, 'oc-forbid');
    const args = { order_id: 'order_5', note: 'frozen?' };
    const id = await approve(s, await c.call('update_order', args));
    useNative(s, `${POLICY}\n@id("freeze") @message("Order changes are frozen.") forbid (principal, action == Action::"update_order", resource) when { context.args.order_id == "order_5" };`);
    try {
      expect((await c.call('update_order', args)).error).toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/frozen/) });
    } finally {
      useNative(s, POLICY);
    }
    expect(await note(c, 'order_5')).not.toBe('frozen?');
    // the forbid decides before any approval is looked at: the approval stays unused (a forbid always wins)
    expect((await db(s).selectFrom('script_suspensions').select('status').where('approval_id', '=', id).executeTakeFirstOrThrow()).status).toBe('approved');
  });

  it('a tampered sealed call is refused, and a declined approval never runs', async () => {
    const c = await tools(key, 'oc-tamper');
    const args = { order_id: 'order_6', note: 'tampered' };
    const id = await approve(s, await c.call('update_order', args));
    const row = await db(s).selectFrom('script_suspensions').select(['id', 'sealed']).where('approval_id', '=', id).executeTakeFirstOrThrow();
    const bad = Buffer.from(row.sealed);
    bad[Math.floor(bad.length / 2)]! ^= 0x01;
    await db(s).updateTable('script_suspensions').set({ sealed: bad }).where('id', '=', row.id).execute();
    expect((await c.call('update_order', args)).error).toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/could not be opened/) });
    expect(await note(c, 'order_6')).not.toBe('tampered');
    const d = { order_id: 'order_7', note: 'declined' };
    const v = await approvalOf(s, await c.call('update_order', d));
    await s.services.approvals.decide(DEFAULT_TENANT_ID, v.id, OTHER_ADMIN, 'decline', v.planHash);
    // a declined approval is closed: the repeat asks again, it never runs
    expect((await c.call('update_order', d)).error.code).toBe('approval_pending');
    expect(await note(c, 'order_7')).not.toBe('declined');
  });

  it('run_script(resume) on a one-call approval points back to the call', async () => {
    const c = await client(s, key, 'oc-resume');
    const out = await c.call('update_order', { order_id: 'order_8', note: 'x' });
    const r = await c.call('run_script', { resume: out.data.approval.approval_id });
    expect(r.error).toMatchObject({ code: 'invalid_args', message: expect.stringMatching(/for one call.*update_order/) });
  });

  it('a read an approval policy matches is still refused (approvals apply to writes)', async () => {
    useNative(s, `${POLICY}\n@id("read-needs-admin") @approval("role:admin") forbid (principal, action == Action::"get_order", resource);`);
    try {
      const c = await tools(key, 'oc-read');
      expect((await c.call('get_order', { order_id: 'order_1' })).error).toMatchObject({ code: 'policy_denied', message: expect.stringMatching(/a read can't wait/) });
    } finally {
      useNative(s, POLICY);
    }
  });
});
