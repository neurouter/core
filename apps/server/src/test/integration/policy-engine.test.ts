import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor, REPO_ROOT } from '../fakes/server.js';

/**
 * T4: the same calls through `Pipeline.invoke` under `NEUROUTER_POLICY_ENGINE=legacy`, `cedar` and `shadow`, with
 * policies loaded through the config file: direct calls (contract 1 and 2), `call_tool` batches, script inner calls
 * (dry run and execute), a composite (Q5: a deny naming it never fires) and the data-flow rule. Agent-visible outcomes
 * (ok, error code, message) and the audit `policy_trail` policy steps must be identical; shadow records no mismatch,
 * counts every evaluation as `agree`, and puts Cedar's policy ids on the trail as cedar mode does.
 */
const FIXTURES = resolve(REPO_ROOT, 'apps/server/src/test/fixtures');
const POLICIES = `
        policies:
          - { name: no-cancel, deny: { tools: [cancel_order] }, message: "Cancelling orders is off." }
          - { name: no-high-orders, deny: { tools: [get_order], when: { argMatches: { order_id: "^order_1\\\\d$" } } } }
          - { name: no-refunded-lists, deny: { tools: [list_orders], when: { argMatches: { status: "^refunded$" } } } }
          - { name: no-count, deny: { tools: [count_orders] } }
          - { name: no-updates-ever, deny: { tools: [update_order], when: { outsideHours: "00:00-00:00 UTC" } } }
          - { name: no-refund-after-customer-read, deny: { sequence: { first: { tools: [get_customer] }, then: { tools: [create_refund] }, within: task } } }
`;

/** The phase-4 fix flags, all off (0.6.16 behaviour, the bug-compatible equivalence) or all on. */
const FIXES = (on: boolean): Record<string, string> => Object.fromEntries(['COMPOSITES', 'REPLAY_CHECK', 'PERSIST_HISTORY', 'EMPTY_LISTS'].map((f) => [`NEUROUTER_POLICY_${f}`, String(on)]));

function config(extra = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'nr-policy-'));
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
        codeMode: true${POLICIES}${extra}`,
  );
  return file;
}

type Step = Record<string, unknown>;
const V2 = { 'x-neurouter-contract': '2' };

/** The scenario: every answer normalized to what an agent sees (ok, code, message, data for scripts). */
async function scenario(s: RunningServer): Promise<{ answers: Step[]; trails: Step[] }> {
  const key = await keyFor(s, 'acme', 'mock', ['tools:read', 'tools:write', 'code:run']);
  const answers: Step[] = [];
  const v1 = rawMcp(`${s.url}/mcp/acme/mock`, key);
  await v1.initialize();
  const v2 = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: V2 });
  await v2.initialize();
  const one = (label: string, r: Record<string, unknown>) => {
    const res = r.result as { isError?: boolean; content?: Array<{ text?: string }> };
    answers.push({ label, isError: Boolean(res?.isError), text: res?.isError ? res.content?.[0]?.text?.replace(/err_[0-9a-z]+/gi, 'err_x') : undefined, rpcError: (r.error as { message?: string } | undefined)?.message });
  };
  const two = (label: string, r: Record<string, unknown>) => {
    const env = assertEnvelope(r.result, label);
    const data = label.startsWith('script') || label.startsWith('batch') ? JSON.parse(JSON.stringify(env.data ?? null).replace(/(err|call|aud|tsk|task)_[0-9A-Za-z]+/g, '$1_x')) : undefined;
    answers.push({ label, ok: env.ok, code: env.error?.code, message: env.error?.message, ...(data !== undefined ? { data } : {}) });
  };
  // contract 1, tool mode
  for (const [tool, args] of [
    ['get_order', { order_id: 'order_1' }],
    ['get_order', { order_id: 'order_12' }],
    ['get_order', { order_id: 'https://evil.example/x' }],
    ['get_order', { order_id: '../order_1' }],
    ['cancel_order', { order_id: 'order_2' }],
    ['list_orders', { status: 'refunded' }],
    ['list_orders', { status: 'paid' }],
    ['update_order', { order_id: 'order_3', note: 'hold' }],
  ] as const) one(`v1 ${tool} ${JSON.stringify(args)}`, await v1.call(tool, args));
  // contract 2: direct, call_tool batch, composite
  two('v2 get_order order_15', await v2.call('get_order', { order_id: 'order_15' }));
  two('v2 count_orders (composite, Q5)', await v2.call('count_orders', { status: 'paid' }));
  two('batch', await v2.call('call_tool', { calls: [{ name: 'get_order', arguments: { order_id: 'order_2' } }, { name: 'get_order', arguments: { order_id: 'order_11' } }, { name: 'cancel_order', arguments: { order_id: 'order_4' } }] }));
  // the data-flow rule inside one task
  two('task begin', await v2.call('neurouter_begin_task', { goal: 'refund a customer order' }));
  two('refund before read', await v2.call('create_refund', { order_id: 'order_5', amount: 1, reason: 'goodwill' }));
  const customers = assertEnvelope((await v2.call('list_customers', {})).result, 'customers').data as { items: Array<{ id: string }> } | null;
  const firstCustomer = customers?.items?.[0]?.id ?? 'cus_1';
  two('customer read', await v2.call('get_customer', { customer_id: firstCustomer }));
  two('refund after read', await v2.call('create_refund', { order_id: 'order_5', amount: 1, reason: 'goodwill' }));
  // scripts: inner calls in dry run and execute
  const code = [
    'out = []',
    'for oid in ["order_1", "order_13"]:',
    '    try:',
    '        out.append(acme.get_order(order_id=oid)["id"])',
    '    except Exception as e:',
    '        out.append(str(e))',
    'try:',
    '    acme.cancel_order(order_id="order_6")',
    'except Exception as e:',
    '    out.append("raised: " + str(e))',
    'return out',
  ].join('\n');
  two('script dry run', await v2.call('run_script', { code, mode: 'dry_run' }));
  two('script execute', await v2.call('run_script', { code }));
  // trails: the policy step of every tool call, in order
  await s.services.auditStore.flush();
  const rows = await s.services.dbs.audit.db.selectFrom('audit_log').select(['tool_name', 'decision', 'decision_reason', 'policy_trail', 'via']).where('tenant_id', '=', DEFAULT_TENANT_ID).where('kind', '=', 'tool_call').orderBy('ts').orderBy('id').execute();
  // batch items run in parallel: compare the rows as a sorted multiset
  const trails = rows
    .map((r) => {
      const trail = (typeof r.policy_trail === 'string' ? JSON.parse(r.policy_trail) : r.policy_trail) as Step[] | null;
      return { tool: r.tool_name, via: r.via, decision: r.decision, reason: r.decision_reason, policy: trail?.find((x) => x.step === 'policy') ?? null };
    })
    .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  return { answers, trails };
}

const strip = (t: Step[]) => t.map((x) => ({ ...x, policy: x.policy ? { step: (x.policy as Step).step, result: (x.policy as Step).result, detail: (x.policy as Step).detail } : null })).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

describe('T4: the pipeline answers the same under legacy, cedar and shadow', () => {
  const runs: Record<string, { answers: Step[]; trails: Step[]; mismatches: number; evaluations: Record<string, number> }> = {};
  const servers: RunningServer[] = [];
  beforeAll(async () => {
    const file = config();
    for (const engine of ['legacy', 'cedar', 'shadow']) {
      const s = await bootServer({ NEUROUTER_CONFIG: file, NEUROUTER_POLICY_ENGINE: engine, ...FIXES(false) });
      servers.push(s);
      const out = await scenario(s);
      const metrics = await (await fetch(`${s.url}/metrics`)).text();
      const mismatches = metrics.split('\n').filter((l) => l.startsWith('neurouter_policy_shadow_mismatch_total')).reduce((n, l) => n + Number(l.split(' ').pop()), 0);
      const evaluations = Object.fromEntries([...metrics.matchAll(/^neurouter_policy_shadow_evaluations_total\{outcome="(\w+)"\} (\d+)$/gm)].map((m) => [m[1]!, Number(m[2])]));
      runs[engine] = { ...out, mismatches, evaluations };
    }
  }, 180_000);
  afterAll(async () => {
    for (const s of servers) await s.close();
  });

  it('legacy answers are what the policies say (the scenario is not vacuous)', () => {
    const a = runs.legacy!.answers;
    const by = (label: string) => a.find((x) => x.label === label)!;
    expect(by('v1 get_order {"order_id":"order_1"}').isError).toBe(false);
    expect(by('v1 get_order {"order_id":"order_12"}').text).toMatch(/Blocked by the "no-high-orders" policy\. \(policy no-high-orders\)/);
    expect(by('v1 get_order {"order_id":"https://evil.example/x"}').text).toMatch(/\(policy no-raw-urls\)/);
    expect(by('v1 cancel_order {"order_id":"order_2"}').text).toMatch(/Cancelling orders is off\. \(policy no-cancel\)/);
    expect(by('v1 update_order {"order_id":"order_3","note":"hold"}').text).toMatch(/no-updates-ever/);
    expect(by('v2 count_orders (composite, Q5)')).toMatchObject({ ok: true });
    // passes the policy step (it stops later, at the destructive-write confirmation)
    expect(by('refund before read')).toMatchObject({ code: 'confirmation_required' });
    expect(by('refund after read')).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(JSON.stringify(by('script execute').data)).toMatch(/no-high-orders/);
    expect(JSON.stringify(by('script dry run').data)).toMatch(/Cancelling orders is off/);
    expect(runs.legacy!.trails.filter((t) => (t.policy as Step | null)?.result === 'fail').length).toBeGreaterThanOrEqual(10);
    expect(runs.legacy!.trails.some((t) => t.via === 'script')).toBe(true);
    expect(runs.legacy!.trails.some((t) => t.via === 'call_tool')).toBe(true);
  });

  it('cedar: identical answers and policy trails (plus the determining ids)', () => {
    expect(runs.cedar!.answers).toEqual(runs.legacy!.answers);
    expect(strip(runs.cedar!.trails)).toEqual(strip(runs.legacy!.trails));
    const denied = runs.cedar!.trails.find((t) => (t.policy as Step | null)?.detail === 'no-cancel')!;
    expect(denied.policy).toMatchObject({ result: 'fail', detail: 'no-cancel', policies: ['env:no-cancel'] });
    // legacy-equivalent rows carry no new keys when only the default allow decided
    const allowed = runs.cedar!.trails.find((t) => (t.policy as Step | null)?.result === 'pass')!;
    expect(allowed.policy).toEqual({ step: 'policy', result: 'pass' });
  });

  it('shadow: legacy decides, no mismatch; the trails carry the ids Cedar determined, as in cedar mode', () => {
    expect(runs.shadow!.answers).toEqual(runs.legacy!.answers);
    expect(strip(runs.shadow!.trails)).toEqual(strip(runs.legacy!.trails));
    expect(runs.shadow!.trails).toEqual(runs.cedar!.trails);
    expect(runs.shadow!.mismatches).toBe(0);
    // every evaluation is counted, so a quiet shadow run still shows that Cedar ran
    expect(runs.shadow!.evaluations.agree).toBeGreaterThanOrEqual(15);
    expect(runs.shadow!.evaluations).toMatchObject({ mismatch: 0, error: 0 });
    // the series exist (at 0) in every mode
    expect(runs.legacy!.evaluations).toEqual({ agree: 0, mismatch: 0, error: 0 });
  });
});

/**
 * T4 with every phase-4 fix on (each fix is implemented by both evaluators, so the engines still agree): the composite's
 * own call is checked (S1: `no-count` names it), and an empty `tools: []` rule names no tool (Q1: without the fix it
 * would deny every call). Every other answer is the same as with the fixes off.
 */
describe('T4 with the phase-4 fixes on: the engines still agree', () => {
  const runs: Record<string, { answers: Step[]; trails: Step[]; mismatches: number }> = {};
  let off: Step[] = [];
  const servers: RunningServer[] = [];
  beforeAll(async () => {
    const file = config('\n          - { name: empty-list, deny: { tools: [] } }');
    for (const engine of ['legacy', 'cedar', 'shadow']) {
      const s = await bootServer({ NEUROUTER_CONFIG: file, NEUROUTER_POLICY_ENGINE: engine, ...FIXES(true) });
      servers.push(s);
      const out = await scenario(s);
      const metrics = await (await fetch(`${s.url}/metrics`)).text();
      const mismatches = metrics.split('\n').filter((l) => l.startsWith('neurouter_policy_shadow_mismatch_total')).reduce((n, l) => n + Number(l.split(' ').pop()), 0);
      runs[engine] = { ...out, mismatches };
    }
    const s = await bootServer({ NEUROUTER_CONFIG: config(), NEUROUTER_POLICY_ENGINE: 'legacy', ...FIXES(false) });
    servers.push(s);
    off = (await scenario(s)).answers;
  }, 240_000);
  afterAll(async () => {
    for (const s of servers) await s.close();
  });

  it('S1: the composite named by a policy is denied, and audited as a call of the composite', () => {
    const by = (label: string) => runs.legacy!.answers.find((x) => x.label === label)!;
    expect(by('v2 count_orders (composite, Q5)')).toMatchObject({ ok: false, code: 'policy_denied', message: expect.stringContaining('no-count') });
    expect(runs.legacy!.trails.find((t) => t.tool === 'count_orders')).toMatchObject({ decision: 'denied_policy', policy: { result: 'fail', detail: 'no-count' } });
  });

  it('Q1: the empty-list rule never fires; every other answer is unchanged', () => {
    const changed = runs.legacy!.answers.filter((a, i) => JSON.stringify(a) !== JSON.stringify(off[i])).map((a) => a.label);
    expect(changed).toEqual(['v2 count_orders (composite, Q5)']);
  });

  it('cedar and shadow answer as legacy', () => {
    expect(runs.cedar!.answers).toEqual(runs.legacy!.answers);
    expect(strip(runs.cedar!.trails)).toEqual(strip(runs.legacy!.trails));
    expect(runs.shadow!.answers).toEqual(runs.legacy!.answers);
    expect(runs.shadow!.mismatches).toBe(0);
  });
});
