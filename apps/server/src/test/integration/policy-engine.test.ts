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
 * T4: one scenario through `Pipeline.invoke` with policies loaded through the config file: direct calls (contract 1
 * and 2), `call_tool` batches, script inner calls (dry run and execute), a composite (its own call is checked) and the
 * data-flow rule. Run with policies on (the Cedar engine), with an extra empty-list rule (it names no tool, so nothing
 * changes), and with `NEUROUTER_POLICIES=off` (only the built-in no-raw-urls guard refuses anything).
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

describe('T4: the pipeline under the Cedar engine, and with policies off', () => {
  const runs: Record<'on' | 'empty' | 'off', { answers: Step[]; trails: Step[] }> = {} as never;
  const servers: RunningServer[] = [];
  beforeAll(async () => {
    const cases = [
      ['on', config(), {}],
      ['empty', config('\n          - { name: empty-list, deny: { tools: [] } }'), {}],
      ['off', config(), { NEUROUTER_POLICIES: 'off' }],
    ] as const;
    for (const [name, file, env] of cases) {
      const s = await bootServer({ NEUROUTER_CONFIG: file, ...env });
      servers.push(s);
      runs[name] = await scenario(s);
    }
  }, 180_000);
  afterAll(async () => {
    for (const s of servers) await s.close();
  });

  const by = (run: 'on' | 'empty' | 'off', label: string) => runs[run].answers.find((x) => x.label === label)!;

  it('answers are what the policies say (the scenario is not vacuous)', () => {
    expect(by('on', 'v1 get_order {"order_id":"order_1"}').isError).toBe(false);
    expect(by('on', 'v1 get_order {"order_id":"order_12"}').text).toMatch(/Blocked by the "no-high-orders" policy\. \(policy no-high-orders\)/);
    expect(by('on', 'v1 get_order {"order_id":"https://evil.example/x"}').text).toMatch(/\(policy no-raw-urls\)/);
    expect(by('on', 'v1 cancel_order {"order_id":"order_2"}').text).toMatch(/Cancelling orders is off\. \(policy no-cancel\)/);
    expect(by('on', 'v1 update_order {"order_id":"order_3","note":"hold"}').text).toMatch(/no-updates-ever/);
    // passes the policy step (it stops later, at the destructive-write confirmation)
    expect(by('on', 'refund before read')).toMatchObject({ code: 'confirmation_required' });
    expect(by('on', 'refund after read')).toMatchObject({ ok: false, code: 'policy_denied' });
    expect(JSON.stringify(by('on', 'script execute').data)).toMatch(/no-high-orders/);
    expect(JSON.stringify(by('on', 'script dry run').data)).toMatch(/Cancelling orders is off/);
    expect(runs.on.trails.filter((t) => (t.policy as Step | null)?.result === 'fail').length).toBeGreaterThanOrEqual(10);
    expect(runs.on.trails.some((t) => t.via === 'script')).toBe(true);
    expect(runs.on.trails.some((t) => t.via === 'call_tool')).toBe(true);
  });

  it('S1: the composite named by a policy is denied, and audited as a call of the composite', () => {
    expect(by('on', 'v2 count_orders (composite, Q5)')).toMatchObject({ ok: false, code: 'policy_denied', message: expect.stringContaining('no-count') });
    expect(runs.on.trails.find((t) => t.tool === 'count_orders')).toMatchObject({ decision: 'denied_policy', policy: { result: 'fail', detail: 'no-count' } });
  });

  it('policy trails carry the determining ids; rows only the default allow decided carry none', () => {
    const denied = runs.on.trails.find((t) => (t.policy as Step | null)?.detail === 'no-cancel')!;
    expect(denied.policy).toMatchObject({ result: 'fail', detail: 'no-cancel', policies: ['env:no-cancel'] });
    const allowed = runs.on.trails.find((t) => (t.policy as Step | null)?.result === 'pass')!;
    expect(allowed.policy).toEqual({ step: 'policy', result: 'pass' });
  });

  it('an empty tools list names no tool: the rule never fires and every answer is unchanged', () => {
    expect(runs.empty.answers).toEqual(runs.on.answers);
    expect(strip(runs.empty.trails)).toEqual(strip(runs.on.trails));
  });

  it('policies off: no policy decides (only the built-in no-raw-urls guard), and the trails have no policy step', () => {
    const denied = runs.off.answers.filter((a) => a.code === 'policy_denied' || /\(policy /.test(String(a.text ?? '')) || /\(policy /.test(JSON.stringify(a.data ?? '')));
    expect(denied.map((a) => a.label)).toEqual(['v1 get_order {"order_id":"https://evil.example/x"}', 'v1 get_order {"order_id":"../order_1"}']);
    expect(by('off', 'v1 get_order {"order_id":"order_12"}').isError).toBe(false);
    expect(by('off', 'v2 count_orders (composite, Q5)')).toMatchObject({ ok: true });
    expect(by('off', 'refund after read')).toMatchObject({ code: 'confirmation_required' });
    // the guard's refusals are the only policy steps on the trails
    const steps = runs.off.trails.filter((t) => t.policy !== null);
    expect(steps.length).toBe(2);
    for (const t of steps) expect(t).toMatchObject({ decision: 'denied_policy', policy: { step: 'policy', result: 'fail', detail: 'no-raw-urls' } });
  });
});
