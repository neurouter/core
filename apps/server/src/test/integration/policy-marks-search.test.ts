import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { demoteForbidden } from '../../dataplane/mcp/dispatch.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor, REPO_ROOT } from '../fakes/server.js';

/**
 * Policy marks in tool discovery: `search_tools` marks forbidden and restricted tools (contract 1 and 2, JSON and
 * Python formats), never hides them, and leaves the output byte-identical when the environment has no policies or
 * policies are off (`NEUROUTER_POLICIES=off`). Composite tools are marked like any tool (their own call is checked).
 */
const FIXTURES = resolve(REPO_ROOT, 'apps/server/src/test/fixtures');
const BASE = readFileSync(join(FIXTURES, 'acme.neurouter.yaml'), 'utf8')
  .replace('path: ../../../../../examples/acme-orders/openapi.yaml', `path: ${JSON.stringify(resolve(REPO_ROOT, 'examples/acme-orders/openapi.yaml'))}`)
  .replace('overlay: acme.overlay.yaml', `overlay: ${JSON.stringify(join(FIXTURES, 'acme.overlay.yaml'))}`);
const POLICIES = `
        policies:
          - { name: no-cancel, deny: { tools: [cancel_order] }, message: "Cancelling orders is off." }
          - { name: no-high-orders, deny: { tools: [get_order], when: { argMatches: { order_id: "^order_1\\\\d$" } } }, message: "Only orders 1-9." }
          - { name: no-count, deny: { tools: [count_orders] } }
          - { name: no-refunds, deny: { tools: [create_refund] } }
          - { name: few-customers, deny: { tools: [list_customers], when: { argMatches: { limit: "^[0-9]{3,}$" } } } }
`;

function configFile(withPolicies: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'nr-marks-'));
  const file = join(dir, 'neurouter.yaml');
  // policies on the mock environment (its block ends at `codeMode: true` before the prod environment)
  const text = withPolicies ? BASE.replace(/(- slug: mock\n(?:\s+.*\n)*?\s+codeMode: true)\n/, `$1${POLICIES}`) : BASE;
  if (withPolicies && !text.includes('no-cancel')) throw new Error('policies not inserted');
  writeFileSync(file, text);
  return file;
}

const SEARCHES: Array<[string, Record<string, string>, Record<string, unknown>]> = [
  ['v1 json', {}, { query: 'cancel an order', format: 'json' }],
  ['v1 python', {}, { query: 'cancel an order', format: 'python' }],
  ['v2 tool', { 'x-neurouter-contract': '2' }, { query: 'cancel an order' }],
  ['v2 python full', { 'x-neurouter-contract': '2' }, { query: 'get an order', format: 'python', detail: 'full' }],
  ['v2 batch', { 'x-neurouter-contract': '2' }, { queries: ['cancel an order', 'count orders by status'] }],
  ['v1 json default message', {}, { query: 'refund an order', format: 'json' }],
  ['v1 json default restricted', {}, { query: 'list customers', format: 'json' }],
];

async function searches(s: RunningServer): Promise<Record<string, unknown>> {
  const key = await keyFor(s, 'acme', 'mock', ['tools:read', 'tools:write', 'code:run']);
  const out: Record<string, unknown> = {};
  for (const [label, headers, args] of SEARCHES) {
    const c = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers });
    await c.initialize();
    const r = (await c.call('search_tools', args)) as { result: Record<string, unknown> };
    out[label] = JSON.parse(JSON.stringify(r.result).replace(/\b(aud|call|tsk|task|t)_[0-9A-Za-z]{6,}/g, '$1_xxxx').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'uuid'));
  }
  return out;
}

describe('search_tools policy marks', () => {
  const servers: RunningServer[] = [];
  const res: Record<string, Record<string, unknown>> = {};
  beforeAll(async () => {
    const plain = configFile(false);
    const marked = configFile(true);
    for (const [name, file, policies] of [['plain', plain, 'on'], ['plain-off', plain, 'off'], ['marked', marked, 'on'], ['marked-off', marked, 'off']] as const) {
      const s = await bootServer({ NEUROUTER_CONFIG: file, NEUROUTER_POLICIES: policies });
      servers.push(s);
      res[name] = await searches(s);
    }
  }, 180_000);
  afterAll(async () => {
    for (const s of servers) await s.close();
  });

  it('no policies: the output carries no mark, and is byte-identical with policies off', () => {
    expect(JSON.stringify(res.plain)).not.toMatch(/"policy"|blocked by policy/i);
    expect(JSON.stringify(res['plain-off'])).toBe(JSON.stringify(res.plain));
  });

  it('policies off: the marks disappear (the output is that of an environment without policies)', () => {
    expect(JSON.stringify(res['marked-off'])).not.toMatch(/"policy"|blocked by policy/i);
    expect(JSON.stringify(res['marked-off'])).toBe(JSON.stringify(res.plain));
  });

  it('contract 2: a compact policy field on marked hits; unaffected tools unmarked', () => {
    const env = assertEnvelope(res.marked!['v2 tool'], 'v2 tool');
    const tools = env.data.tools as Array<Record<string, unknown>>;
    expect(tools.find((t) => t.name === 'cancel_order')).toMatchObject({ policy: { status: 'forbidden', reason: 'Cancelling orders is off.' } });
    for (const t of tools.filter((x) => !['cancel_order', 'get_order', 'create_refund', 'list_customers'].includes(String(x.name)))) expect(t.policy, String(t.name)).toBeUndefined();
    const batch = assertEnvelope(res.marked!['v2 batch'], 'v2 batch');
    const count = (batch.data.results as Array<{ tools: Array<Record<string, unknown>> }>).flatMap((r) => r.tools).find((t) => t.name === 'count_orders');
    // composites are not listed by a tool-mode search (their marks are checked in cedar.test.ts, S1)
    expect(count).toBeUndefined();
  });

  it('code mode (python, full detail): the docstring gets one line, the hit the policy field', () => {
    const env = assertEnvelope(res.marked!['v2 python full'], 'v2 python full');
    const get = (env.data.tools as Array<Record<string, unknown>>).find((t) => t.name === 'get_order')!;
    expect(get.policy).toEqual({ status: 'restricted', reason: 'May be blocked by policy: Only orders 1-9.' });
    expect(String(get.doc)).toMatch(/\nMay be blocked by policy: Only orders 1-9\.$/);
  });

  it('contract 1: structured hits and the text say it', () => {
    const json = res.marked!['v1 json'] as { structuredContent: { tools: Array<Record<string, unknown>> }; content: Array<{ text: string }> };
    expect(json.structuredContent.tools.find((t) => t.name === 'cancel_order')?.policy).toEqual({ status: 'forbidden', reason: 'Cancelling orders is off.' });
    expect(json.content[0]!.text).toMatch(/cancel_order\(.*\[Blocked by policy for you: Cancelling orders is off\.\]/);
    const py = res.marked!['v1 python'] as { content: Array<{ text: string }> };
    expect(py.content[0]!.text).toMatch(/Blocked by policy for you: Cancelling orders is off\./);
  });

  it('a policy without a message of its own: the reason is its name, said once', () => {
    const forbidden = res.marked!['v1 json default message'] as { structuredContent: { tools: Array<Record<string, unknown>> }; content: Array<{ text: string }> };
    expect(forbidden.structuredContent.tools.find((t) => t.name === 'create_refund')?.policy).toEqual({ status: 'forbidden', reason: 'no-refunds' });
    expect(forbidden.content[0]!.text).toMatch(/create_refund\(.*\[Blocked by policy for you: no-refunds\]/);
    const restricted = res.marked!['v1 json default restricted'] as { structuredContent: { tools: Array<Record<string, unknown>> }; content: Array<{ text: string }> };
    expect(restricted.structuredContent.tools.find((t) => t.name === 'list_customers')?.policy).toEqual({ status: 'restricted', reason: 'May be blocked by policy: few-customers' });
    expect(restricted.content[0]!.text).toMatch(/list_customers\(.*\[May be blocked by policy: few-customers\]/);
    for (const r of [forbidden, restricted]) expect(r.content[0]!.text).not.toMatch(/blocked by policy[^\]]*blocked by the/i);
  });

  it('a forbidden tool keeps its place among the hits (marked, not hidden)', () => {
    const names = (r: unknown) => (assertEnvelope(r, 'x').data.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names(res.marked!['v2 tool'])).toContain('cancel_order');
    expect(new Set(names(res.marked!['v2 tool']))).toEqual(new Set(names(res.plain!['v2 tool'])));
  });
});

describe('demotion of forbidden hits', () => {
  const h = (name: string, score: number, status?: 'forbidden' | 'restricted') => ({ name, score, ...(status ? { policy: { status, reason: 'r' } } : {}) });
  const names = (xs: Array<{ name: string }>) => xs.map((x) => x.name);
  it('drops a forbidden hit below usable hits that match about as well (within the band), not below worse ones', () => {
    const out = demoteForbidden([h('get_forbidden', 0.033, 'forbidden'), h('get_close', 0.0315), h('get_restricted', 0.031, 'restricted'), h('get_far', 0.03)], 'fetch the thing');
    expect(names(out)).toEqual(['get_close', 'get_restricted', 'get_forbidden', 'get_far']);
  });
  it('a forbidden tool the query names keeps its place above tools that are not substitutes', () => {
    // the live case: `repos_delete` (forbidden) fell from 1st to 4th below other repos_delete_* tools
    const hits = [h('repos_delete', 0.045, 'forbidden'), h('repos_delete_deployment', 0.0445), h('repos_delete_webhook', 0.044), h('repos_delete_repo_ruleset', 0.0435)];
    expect(names(demoteForbidden(hits, 'delete a repository'))).toEqual(['repos_delete', 'repos_delete_deployment', 'repos_delete_webhook', 'repos_delete_repo_ruleset']);
    // the same hits for a query that does not name it: the usable near-ties go first
    expect(names(demoteForbidden(hits, 'remove a repo webhook'))[0]).toBe('repos_delete_deployment');
  });
  it('an HTTP-verb name is named by its intent verb: "create a customer" keeps a forbidden post_customers first', () => {
    // F5: `post` was never asked for, so the forbidden create tool fell below the update tools, and the agent
    // tried those instead of learning that creating customers is blocked
    const hits = [h('post_customers', 0.045, 'forbidden'), h('post_customers_customer_cards', 0.0445), h('post_customers_customer', 0.044)];
    expect(names(demoteForbidden(hits, 'create a new Stripe customer with name and email'))[0]).toBe('post_customers');
    // a query that names another tool (an update is not `post`'s intent): the usable near-ties go first
    expect(names(demoteForbidden(hits, 'update the card of a customer'))[0]).toBe('post_customers_customer_cards');
  });
  it('an exact-name match stays first; restricted hits are not demoted; order is stable', () => {
    expect(names(demoteForbidden([h('exact', 1.03, 'forbidden'), h('b', 0.033), h('c', 0.033)], 'exact'))).toEqual(['exact', 'b', 'c']);
    expect(names(demoteForbidden([h('r', 0.033, 'restricted'), h('b', 0.032)], 'q'))).toEqual(['r', 'b']);
  });
});
