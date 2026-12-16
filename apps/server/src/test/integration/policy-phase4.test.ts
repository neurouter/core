import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import type { RunningServer } from '../../server.js';
import { compiledFor, withNativeCedar, type EngineSet } from '../../dataplane/pipeline/cedar.js';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor, REPO_ROOT, resetPg } from '../fakes/server.js';

/**
 * Phase-4 policy fixes and additions, through the MCP endpoint:
 * - `Action::"scripts/run"`: native Cedar policies refuse a script run before it runs (YAML rules never apply);
 * - dry-run plans carry each planned call's `policy`, the `blocked` calls and a `preflight` of the named functions
 *   (contract 1 and 2, legacy and cedar), and nothing new without policies;
 * - S3: a read the execute pass replays from the dry run is checked by the policies again;
 * - the persisted data-flow history: a read on one instance taints the task on another;
 * - `principal.role` / `principal.email_domain` (an API key's owner's).
 * Each case states the flag it needs; the bug-compatible answer (flag off) is asserted beside the fixed one.
 */
const FIXTURES = resolve(REPO_ROOT, 'apps/server/src/test/fixtures');
const PG = process.env.NEUROUTER_TEST_PG_URL;
const ALL = ['tools:read', 'tools:write', 'code:run'] as const;
type Env = Record<string, any>;

function config(policies: string, contract: 1 | 2 = 2): string {
  const dir = mkdtempSync(join(tmpdir(), 'nr-p4-'));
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
    exposure: { contract: ${contract} }
    environments:
      - slug: mock
        kind: dev
        baseUrl: "mock:"
        writes: { enabled: true }
        codeMode: true${policies ? `\n        policies:\n${policies}` : ''}`,
  );
  return file;
}

/** Native Cedar policies for every environment of a server (the P3 storage seam), appended after the YAML rules. */
function useNative(s: RunningServer, text: string): void {
  const ev = s.services.policies;
  const cache = new WeakMap<readonly PolicySpec[], EngineSet>();
  ev.native = (_env, rules) => {
    let set = cache.get(rules);
    if (!set) {
      set = withNativeCedar(compiledFor(rules, { emptyLists: ev.fixes.emptyLists }), text, ev.engine!.host.cedar);
      cache.set(rules, set);
    }
    return set;
  };
}

async function client(s: RunningServer, key: string, session: string, contract: 1 | 2 = 2) {
  const c = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: { 'x-neurouter-contract': String(contract), 'mcp-session-id': session } });
  await c.initialize();
  return {
    call: async (name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name),
    v1: async (name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; structured: Env; text: string }> => {
      const r = (await c.call(name, args)).result as { isError?: boolean; structuredContent?: Env; content?: Array<{ text?: string }> };
      return { isError: Boolean(r.isError), structured: r.structuredContent ?? {}, text: r.content?.[0]?.text ?? '' };
    },
  };
}

async function auditRows(s: RunningServer, kind: 'tool_call' | 'script_run') {
  await s.services.auditStore.flush();
  return s.services.dbs.audit.db.selectFrom('audit_log').select(['tool_name', 'decision', 'decision_reason', 'policy_trail', 'error_message']).where('tenant_id', '=', DEFAULT_TENANT_ID).where('kind', '=', kind).orderBy('ts').execute();
}

/* ------------------------------------------------------------------ scripts/run */

describe.each(['cedar', 'shadow', 'legacy'])('Action::"scripts/run" (engine %s)', (engine) => {
  let s: RunningServer;
  let key: string;
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config('          - { name: no-cancel, deny: { tools: [cancel_order] } }'), NEUROUTER_POLICY_ENGINE: engine });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
    useNative(s, ['@id("no-update-scripts") @message("Scripts may not update orders.") forbid (principal, action == Action::"scripts/run", resource) when { context.named_tools.contains("update_order") };', '@id("no-big-scripts") forbid (principal, action == Action::"scripts/run", resource) when { context.code_bytes > 400 };'].join('\n'));
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it(engine === 'cedar' ? 'refuses a script that names a forbidden tool, before it runs; audited' : 'legacy decides: the script runs (Cedar is only compared)', async () => {
    const c = await client(s, key, `sr-${engine}-1`);
    const out = await c.call('run_script', { code: 'acme.update_order(order_id="order_3", note="x")\nreturn 1' });
    if (engine !== 'cedar') {
      expect(out.ok, JSON.stringify(out.error)).toBe(true);
      return;
    }
    expect(out).toMatchObject({ ok: false, error: { code: 'policy_denied', message: expect.stringMatching(/Scripts may not update orders\. \(policy env:no-update-scripts\)/) } });
    const rows = await auditRows(s, 'script_run');
    expect(rows.at(-1)).toMatchObject({ decision: 'denied_policy', decision_reason: 'policy_denied' });
    // nothing ran: no inner call was audited
    expect((await auditRows(s, 'tool_call')).filter((r) => r.tool_name === 'update_order')).toEqual([]);
  });

  it('decides on the code size; a script that passes runs, and its inner calls are checked as before', async () => {
    const c = await client(s, key, `sr-${engine}-2`);
    const big = await c.call('run_script', { code: `# ${'x'.repeat(420)}\nreturn 1` });
    expect(big.ok).toBe(engine !== 'cedar');
    const ok = await c.call('run_script', { code: 'try:\n    acme.cancel_order(order_id="order_2", reason="other")\nexcept Exception as e:\n    return str(e)\nreturn "ran"' });
    expect(ok.ok, JSON.stringify(ok.error)).toBe(true);
    expect(ok.data).toMatch(/no-cancel/);
  });

  it('a composite tool is not a script run (its script names update_order too, nothing refuses it here)', async () => {
    const c = await client(s, key, `sr-${engine}-3`);
    expect((await c.call('count_orders', { status: 'paid' })).ok).toBe(true);
  });

  if (engine === 'shadow')
    it('shadow: the disagreement is counted', async () => {
      const metrics = await (await fetch(`${s.url}/metrics`)).text();
      expect(metrics).toMatch(/neurouter_policy_shadow_mismatch_total\{legacy="allow",cedar="deny"\} [1-9]/);
    });
});

/* ------------------------------------------------------------------ dry-run plan fields */

const PLAN_POLICIES = `          - { name: no-cancel, deny: { tools: [cancel_order] }, message: "Cancelling orders is off." }
          - { name: notes-only, deny: { tools: [update_order], when: { argMatches: { note: "^forbidden" } } } }
          - { name: no-customers, deny: { tools: [get_customer] } }`;
const PLAN_CODE = [
  'try:',
  '    acme.cancel_order(order_id="order_2", reason="other")',
  'except Exception as e:',
  '    pass',
  'acme.update_order(order_id="order_3", note="ok")',
  'r = acme.list_orders(status="paid")',
  'return len(r["items"])',
].join('\n');

describe.each(['legacy', 'cedar'])('dry-run plans show policy outcomes (engine %s)', (engine) => {
  let s: RunningServer;
  let bare: RunningServer;
  let key: string;
  let bareKey: string;
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config(PLAN_POLICIES), NEUROUTER_POLICY_ENGINE: engine });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
    bare = await bootServer({ NEUROUTER_CONFIG: config(''), NEUROUTER_POLICY_ENGINE: engine });
    bareKey = await keyFor(bare, 'acme', 'mock', [...ALL]);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
    await bare?.close();
  });

  it('contract 2: plan[].policy, blocked and preflight', async () => {
    const c = await client(s, key, `plan-${engine}`);
    const out = await c.call('run_script', { code: PLAN_CODE, mode: 'dry_run' });
    expect(out.ok, JSON.stringify(out.error)).toBe(true);
    expect(out.data.plan).toEqual([expect.objectContaining({ tool: 'update_order', policy: { decision: 'restricted', reason: 'notes-only' } })]);
    expect(out.data.blocked).toEqual([{ fn: 'acme.cancel_order', policy: 'no-cancel', message: 'Cancelling orders is off.' }]);
    expect(out.data.preflight).toEqual({ forbidden: [{ fn: 'acme.cancel_order', reason: 'Cancelling orders is off.' }], restricted: [{ fn: 'acme.update_order', reason: 'notes-only' }], allowed: ['acme.list_orders'] });
  });

  it('contract 1: planned_changes[].policy, blocked and preflight in the structured result', async () => {
    const c = await client(s, key, `plan1-${engine}`, 1);
    const out = await c.v1('run_script', { code: PLAN_CODE, mode: 'dry_run' });
    expect(out.isError, out.text).toBe(false);
    expect(out.structured.planned_changes).toEqual([expect.objectContaining({ tool: 'update_order', policy: { decision: 'restricted', reason: 'notes-only' } })]);
    expect(out.structured.blocked).toEqual([{ fn: 'acme.cancel_order', policy: 'no-cancel', message: 'Cancelling orders is off.' }]);
    expect(out.structured.preflight).toMatchObject({ forbidden: [{ fn: 'acme.cancel_order' }], allowed: ['acme.list_orders'] });
  });

  it('a tool-mode dry_run plan carries the policy too', async () => {
    const c = await client(s, key, `plan-tool-${engine}`);
    const out = await c.call('update_order', { order_id: 'order_3', note: 'x', dry_run: true });
    expect(out.data.plan).toMatchObject({ tool: 'update_order', policy: { decision: 'restricted', reason: 'notes-only' } });
  });

  it('no policies: the plan is unchanged (no policy, blocked or preflight keys)', async () => {
    const c = await client(bare, bareKey, `plan-bare-${engine}`);
    const out = await c.call('run_script', { code: PLAN_CODE, mode: 'dry_run' });
    expect(out.ok, JSON.stringify(out.error)).toBe(true);
    // (`next`: the confirm-token run of the destructive cancel, as before)
    expect(Object.keys(out.data).sort()).toEqual(['next', 'plan', 'result']);
    expect(out.data.plan.every((p: Env) => !('policy' in p))).toBe(true);
  });
});

/* ------------------------------------------------------------------ S3: replayed reads are checked again */

describe.each([
  ['cedar, default (on)', 'cedar', {}],
  ['cedar, NEUROUTER_POLICY_REPLAY_CHECK=false (the 0.6.16 gap)', 'cedar', { NEUROUTER_POLICY_REPLAY_CHECK: 'false' }],
  ['shadow, NEUROUTER_POLICY_REPLAY_CHECK=true', 'shadow', { NEUROUTER_POLICY_REPLAY_CHECK: 'true' }],
] as const)('S3: a read replayed from the dry run (%s)', (_label, engine, flags) => {
  let s: RunningServer;
  let key: string;
  const on = !('NEUROUTER_POLICY_REPLAY_CHECK' in flags) || flags.NEUROUTER_POLICY_REPLAY_CHECK === 'true';
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config(''), NEUROUTER_POLICY_ENGINE: engine, ...flags });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
    if (engine === 'cedar') useNative(s, '@id("list-in-dry-runs-only") @message("Listing orders is for dry runs only.") forbid (principal, action == Action::"list_orders", resource) unless { context.dry_run };');
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it(on ? 'is denied when the policies deny it now (the dry run allowed it)' : 'is answered from the dry run without a policy check', async () => {
    const c = await client(s, key, `s3-${engine}-${on}`);
    // the confirm-token gate dry-runs first (cancel_order is destructive); update_order is not, so the execute pass
    // follows at once and replays list_orders from the dry run
    const code = 'r = acme.list_orders(status="paid")\nacme.update_order(order_id="order_3", note="s3")\nreturn len(r["items"])';
    const out = await c.call('run_script', { code });
    if (engine === 'shadow') {
      // legacy decides; nothing in the YAML rules applies: the replayed read passes its check
      expect(out.ok, JSON.stringify(out.error)).toBe(true);
      const checks = (await auditRows(s, 'tool_call')).filter((r) => r.tool_name === 'list_orders');
      expect(checks.length).toBe(1);
      return;
    }
    if (on) {
      expect(out).toMatchObject({ ok: false, error: { code: 'policy_denied', message: expect.stringContaining('list-in-dry-runs-only') } });
      const rows = (await auditRows(s, 'tool_call')).filter((r) => r.tool_name === 'list_orders');
      expect(rows.map((r) => r.decision)).toEqual(['allowed', 'denied_policy']);
    } else {
      expect(out.ok, JSON.stringify(out.error)).toBe(true);
      expect((await auditRows(s, 'tool_call')).filter((r) => r.tool_name === 'list_orders').map((r) => r.decision)).toEqual(['allowed']);
    }
  });
});

/* ------------------------------------------------------------------ persisted data-flow history */

describe.each([['sqlite', ''], ...(PG ? [['postgres', PG]] : [])])('the data-flow history across two instances (%s)', (_d, pgUrl) => {
  const servers: RunningServer[] = [];
  let dir: string | null = null;
  const boot = async (flag: 'true' | 'false', db: string) => {
    let url: string;
    if (pgUrl) url = await resetPg(pgUrl, `nr_it_p4_history_${db}`);
    else {
      dir ??= mkdtempSync(join(tmpdir(), 'nr-p4-history-'));
      url = `sqlite:${join(dir, `${db}.db`)}`;
    }
    const shared = { NEUROUTER_CONFIG: config('          - { name: no-update-after-list, deny: { sequence: { first: { tools: [list_orders] }, then: { tools: [update_order] }, within: task } } }'), DATABASE_URL: url, NEUROUTER_MASTER_KEYS: `k1:${randomBytes(32).toString('base64')}`, HASH_PEPPER: randomBytes(32).toString('base64url'), NEUROUTER_EXECUTOR_MODE: 'off', NEUROUTER_POLICY_ENGINE: 'legacy', NEUROUTER_POLICY_PERSIST_HISTORY: flag };
    const a = await bootServer(shared);
    const b = await bootServer(shared);
    servers.push(a, b);
    return { a, b, key: await keyFor(a, 'acme', 'mock', ['tools:read', 'tools:write']) };
  };
  afterAll(async () => {
    for (const s of servers) await s.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('NEUROUTER_POLICY_PERSIST_HISTORY=true: a read on instance A taints the task on instance B, and after a restart', async () => {
    const { a, b, key } = await boot('true', 'on');
    const ca = await client(a, key, 'taint');
    const cb = await client(b, key, 'taint');
    expect((await ca.call('list_orders', { status: 'paid' })).ok).toBe(true);
    expect(await cb.call('update_order', { order_id: 'order_3', note: 'b' })).toMatchObject({ ok: false, error: { code: 'policy_denied', message: expect.stringContaining('no-update-after-list') } });
    // a restart (A's memory gone): the stored history still applies
    const task = (await a.services.dbs.main.db.selectFrom('tasks').select('id').where('session_key', '=', 'taint').executeTakeFirstOrThrow()).id;
    expect(a.services.tracker.callHistory(task).length).toBeGreaterThan(0);
    (a.services.tracker as unknown as { history: Map<string, unknown> }).history.clear();
    expect(await ca.call('update_order', { order_id: 'order_3', note: 'a' })).toMatchObject({ ok: false, error: { code: 'policy_denied' } });
    // one row per tool; gone with the task
    const rows = await a.services.dbs.main.db.selectFrom('task_policy_history').select(['tool', 'tags']).where('tenant_id', '=', DEFAULT_TENANT_ID).where('task_id', '=', task).execute();
    expect(rows.map((r) => r.tool)).toEqual(['list_orders']);
    await a.services.tracker.close(task, 'success', null);
    expect(await a.services.dbs.main.db.selectFrom('task_policy_history').select('tool').where('tenant_id', '=', DEFAULT_TENANT_ID).where('task_id', '=', task).execute()).toEqual([]);
  });

  it('NEUROUTER_POLICY_PERSIST_HISTORY=false (0.6.16): instance B does not know about the read', async () => {
    const { a, b, key } = await boot('false', 'off');
    const ca = await client(a, key, 'taint');
    const cb = await client(b, key, 'taint');
    expect((await ca.call('list_orders', { status: 'paid' })).ok).toBe(true);
    expect((await cb.call('update_order', { order_id: 'order_3', note: 'b' })).ok).toBe(true);
    // A still knows (its own memory)
    expect(await ca.call('update_order', { order_id: 'order_3', note: 'a' })).toMatchObject({ ok: false, error: { code: 'policy_denied' } });
  });
});

/* ------------------------------------------------------------------ principal role and email_domain */

describe('principal role and email_domain: an API key acts with its owner\'s account', () => {
  let s: RunningServer;
  let key: string;
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config(''), NEUROUTER_POLICY_ENGINE: 'cedar' });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it('the owner\'s organization role and email domain reach the policies', async () => {
    const admin = await s.services.users.ensureBootstrapAdmin();
    const m = await s.services.dbs.main.db.selectFrom('memberships').select('role').where('tenant_id', '=', DEFAULT_TENANT_ID).where('user_id', '=', admin.id).executeTakeFirstOrThrow();
    const domain = admin.email.split('@')[1]!.toLowerCase();
    useNative(s, `@id("owners-domain-no-cancel") forbid (principal is ApiKey, action == Action::"cancel_order", resource) when { principal.owner has role && principal.owner.role == "${m.role}" && principal.owner has email_domain && principal.owner.email_domain == "${domain}" };`);
    const c = await client(s, key, 'acct');
    expect(await c.call('cancel_order', { order_id: 'order_2', reason: 'other' })).toMatchObject({ ok: false, error: { code: 'policy_denied', message: expect.stringContaining('owners-domain-no-cancel') } });
    expect((await c.call('get_order', { order_id: 'order_1' })).ok).toBe(true);
  });
});

/* ------------------------------------------------------------------ S1: a composite's own kill switch */

describe.each([
  ['legacy, NEUROUTER_POLICY_COMPOSITES=true', 'legacy', 'true'],
  ['cedar, default (on)', 'cedar', undefined],
  ['legacy, default (off: the 0.6.16 bypass)', 'legacy', undefined],
] as const)('S1: a tool kill switch on a composite (%s)', (_label, engine, flag) => {
  let s: RunningServer;
  let key: string;
  const on = flag === 'true' || (flag === undefined && engine === 'cedar');
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: config(''), NEUROUTER_POLICY_ENGINE: engine, ...(flag ? { NEUROUTER_POLICY_COMPOSITES: flag } : {}) });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
    await s.services.dbs.main.db.insertInto('kill_switches').values({ tenant_id: DEFAULT_TENANT_ID, scope: 'tool', target: 'acme/mock/count_orders', kind: 'all', reason: 'test', created_by: null, created_at: Date.now() }).execute();
    s.services.runtime.invalidate();
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it(on ? 'stops the composite before its script runs' : 'is not seen: the composite runs', async () => {
    const c = await client(s, key, `ks-${engine}-${flag}`);
    const out = await c.call('count_orders', { status: 'paid' });
    if (on) {
      expect(out).toMatchObject({ ok: false, error: { code: 'unavailable', message: expect.stringContaining('count_orders is disabled by the operator') } });
      expect((await auditRows(s, 'tool_call')).filter((r) => r.tool_name === 'list_orders')).toEqual([]);
    } else expect(out.ok, JSON.stringify(out.error)).toBe(true);
  });
});
