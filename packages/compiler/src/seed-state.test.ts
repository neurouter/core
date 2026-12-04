import { describe, expect, it } from 'vitest';
import { handleMockRequest } from './mock/handler.js';
import { pageSizeFromText, type OpenApiMockModel } from './mock/model.js';
import { applySeedState, planSeedState, SeedStateError } from './mock/seed-state.js';
import { MemoryMockStateStore, toMockNs } from './mock/store.js';
import { compileText } from './test/fixtures.js';

const list = (schema: string) => ({ '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { object: { type: 'string' }, data: { type: 'array', items: { $ref: `#/components/schemas/${schema}` } }, has_more: { type: 'boolean' } } } } } } });
const one = (schema: string) => ({ '200': { description: 'ok', content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } } } });
const paging = [
  // Stripe states its page size only in prose
  { name: 'limit', in: 'query', description: 'A limit on the number of objects to be returned. Limit can range between 1 and 100, and the default is 10.', schema: { type: 'integer' } },
  { name: 'starting_after', in: 'query', schema: { type: 'string' } },
  { name: 'ending_before', in: 'query', schema: { type: 'string' } },
];

/** Stripe-like: top-up list and read, Financial Connections accounts, refunds of a charge (nested). */
const SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Pay', version: '1' },
  paths: {
    '/v1/topups': { get: { operationId: 'GetTopups', parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: ['failed', 'pending', 'succeeded'] } }, ...paging], responses: list('topup') } },
    '/v1/topups/{topup}': { get: { operationId: 'GetTopupsTopup', parameters: [{ name: 'topup', in: 'path', required: true, schema: { type: 'string' } }], responses: one('topup') } },
    '/v1/financial_connections/accounts': { get: { operationId: 'GetFinancialConnectionsAccounts', parameters: paging, responses: list('fc_account') } },
    '/v1/financial_connections/accounts/{account}': { get: { operationId: 'GetFinancialConnectionsAccountsAccount', parameters: [{ name: 'account', in: 'path', required: true, schema: { type: 'string' } }], responses: one('fc_account') } },
    '/v1/charges/{charge}/refunds': { get: { operationId: 'GetChargesChargeRefunds', parameters: [{ name: 'charge', in: 'path', required: true, schema: { type: 'string' } }, ...paging], responses: list('refund') } },
    '/v1/charges/{charge}/refunds/{refund}': { get: { operationId: 'GetChargesChargeRefundsRefund', parameters: [{ name: 'charge', in: 'path', required: true, schema: { type: 'string' } }, { name: 'refund', in: 'path', required: true, schema: { type: 'string' } }], responses: one('refund') } },
  },
  components: {
    schemas: {
      topup: { type: 'object', properties: { id: { type: 'string' }, amount: { type: 'integer' }, created: { type: 'integer' }, status: { type: 'string', enum: ['failed', 'pending', 'succeeded'] }, initiated_by: { type: 'string', enum: ['stripe', 'user'] }, description: { type: 'string' } } },
      fc_account: { type: 'object', properties: { id: { type: 'string' }, display_name: { type: 'string' }, ownership: { type: 'string' }, account_holder: { type: 'object', properties: { customer: { type: 'string' }, type: { type: 'string' } } } } },
      refund: { type: 'object', properties: { id: { type: 'string' }, amount: { type: 'integer' } } },
    },
  },
});

async function setup() {
  const m = (await compileText(SPEC)).mockModel as OpenApiMockModel;
  const store = new MemoryMockStateStore();
  const ns = toMockNs('eval:run:t1');
  const get = async (path: string) => (await handleMockRequest(m, store, ns, { method: 'GET', path })) as { status: number; body: Record<string, unknown> & { data: Array<Record<string, unknown>> } };
  return { m, store, ns, get };
}

const TOPUPS = {
  topups: [
    { id: 'topup_1', amount: 11, status: 'failed', initiated_by: 'user' },
    { id: 'topup_2', amount: 76, status: 'failed', initiated_by: 'stripe' },
    { id: 'topup_3', amount: 32, status: 'pending', initiated_by: 'stripe' },
  ],
};

describe('task seed state (backend spec §15.4)', () => {
  it('resolves keys by collection path, last segment or resource name; settings are not collections', async () => {
    const { m } = await setup();
    for (const key of ['topups', '/v1/topups', 'v1/topups', 'topup']) expect(planSeedState(m, { [key]: [] }).map((e) => e.resource.key)).toEqual(['/v1/topups']);
    expect(planSeedState(m, { financial_connections_accounts: [{ id: 'a' }] })[0]!.resource.key).toBe('/v1/financial_connections/accounts');
    expect(planSeedState(m, { mockScale: { items: 50 } })).toEqual([]);
    expect(planSeedState(m, {})).toEqual([]);
    expect(planSeedState(m, null)).toEqual([]);
  });

  it('rejects what it cannot apply faithfully: unknown collections, non-object items, repeated ids, mixed scopes', async () => {
    const { m } = await setup();
    expect(() => planSeedState(m, { payouts: [] })).toThrow(SeedStateError);
    expect(() => planSeedState(m, { payouts: [] })).toThrow('seed_state key "payouts" names no mock collection');
    expect(() => planSeedState(m, { charge_refunds: [{ id: 'refund_1', charge: 'a' }, { id: 'refund_2', charge: 'b' }] })).toThrow(/mixes charge scopes/);
    expect(() => planSeedState(m, { topups: 'topup_1 is failed' })).toThrow(/list of topup objects/);
    expect(() => planSeedState(m, { topups: [1, 2] })).toThrow(/list of topup objects/);
    expect(() => planSeedState(m, { topups: [{ id: 'topup_1' }, { id: 'topup_1' }] })).toThrow(/repeats an id/);
    expect(() => planSeedState({ kind: 'graphql', schemaText: '', format: 'graphql-sdl', endpointPath: '/graphql' }, { topups: [] })).toThrow(/GraphQL/);
  });

  it('the collection holds exactly the seeded items, generated fields kept under the seeded ones (failed_user_initiated_topup_details)', async () => {
    const { m, store, ns, get } = await setup();
    const before = (await get('/v1/topups?limit=100')).body.data;
    expect(before).toHaveLength(20);
    const wrote = await applySeedState(m, store, ns, TOPUPS);
    expect(wrote).toEqual([{ key: 'topups', collection: '/v1/topups', items: 3 }]);
    // listed in the seed's order (the list sorts by created, newest first: the generated values are redistributed)
    const all = (await get('/v1/topups?limit=100')).body.data;
    expect(all.map((t) => t.id)).toEqual(['topup_1', 'topup_2', 'topup_3']);
    const created = before.filter((t) => ['topup_1', 'topup_2', 'topup_3'].includes(String(t.id))).map((t) => Number(t.created));
    expect(all.map((t) => t.created)).toEqual([...created].sort((a, b) => b - a));
    const t1 = (await get('/v1/topups/topup_1')).body;
    // the seeded fields win; the rest is the generated topup_1
    expect(t1).toMatchObject({ id: 'topup_1', amount: 11, status: 'failed', initiated_by: 'user', description: before.find((t) => t.id === 'topup_1')!.description });
    const failed = (await get('/v1/topups?status=failed')).body.data;
    expect(failed.map((t) => t.id)).toEqual(['topup_1', 'topup_2']);
    expect(failed.filter((t) => t.initiated_by === 'user').map((t) => t.id)).toEqual(['topup_1']);
    expect((await get('/v1/topups/topup_16')).status).toBe(404);
  });

  it('items keyed by id and items without ids are accepted; new ids get generated fields', async () => {
    const { m, store, ns, get } = await setup();
    await applySeedState(m, store, ns, { financial_connections_accounts: { fca_custom: { display_name: 'Main', account_holder: { customer: '4roBs', type: 'customer' } } } });
    const accts = (await get('/v1/financial_connections/accounts')).body.data;
    expect(accts).toHaveLength(1);
    expect(accts[0]).toMatchObject({ id: 'fca_custom', display_name: 'Main', account_holder: { customer: '4roBs', type: 'customer' } });
    expect(typeof accts[0]!.ownership).toBe('string');
    expect((await get('/v1/financial_connections/accounts/fca_custom')).body.id).toBe('fca_custom');
    const { store: s2, ns: ns2, get: get2 } = await setup();
    await applySeedState(m, s2, ns2, { topups: [{ status: 'failed' }, { status: 'pending' }] });
    expect((await get2('/v1/topups')).body.data.map((t) => [t.id, t.status]).sort()).toEqual([
      ['topup_1', 'failed'],
      ['topup_2', 'pending'],
    ]);
  });
});

describe('task seed state: nested collections and explicit order', () => {
  it('seeds a nested collection in the scope its items name (retrieve_first_refund_for_charge); a seeded order field is kept', async () => {
    const { m, store, ns, get } = await setup();
    expect(planSeedState(m, { charge_refunds: [] })[0]!.resource.key).toBe('/v1/charges/{charge}/refunds');
    expect(planSeedState(m, { refunds: [] })[0]!.resource.key).toBe('/v1/charges/{charge}/refunds');
    await applySeedState(m, store, ns, {
      charge_refunds: [
        { id: 'refund_1', charge: 'demo', amount: 17 },
        { id: 'refund_2', charge: 'demo', amount: 76 },
      ],
    });
    expect((await get('/v1/charges/demo/refunds')).body.data.map((x) => [x.id, x.amount])).toEqual([
      ['refund_1', 17],
      ['refund_2', 76],
    ]);
    expect((await get('/v1/charges/demo/refunds/refund_2')).body).toMatchObject({ id: 'refund_2', amount: 76 });
    // `charge` only names the scope here (this refund schema has no such field): it is not written into the items
    expect((await get('/v1/charges/demo/refunds')).body.data.some((x) => 'charge' in x)).toBe(false);
    const { store: s2, ns: ns2, get: get2 } = await setup();
    // the seed sets created: its values decide the order, not the seed's position
    await applySeedState(m, s2, ns2, { topups: [{ id: 'topup_1', created: 5 }, { id: 'topup_2', created: 9 }] });
    expect((await get2('/v1/topups')).body.data.map((t) => t.id)).toEqual(['topup_2', 'topup_1']);
  });
});

describe('seeded scopes match case-insensitively', () => {
  it('reaches items seeded under octocat/Hello-World as Octocat/hello-world (memory store)', async () => {
    const pull = { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' }, state: { type: 'string', enum: ['open', 'closed'] } } };
    const repo = [{ name: 'owner', in: 'path', required: true, schema: { type: 'string' } }, { name: 'repo', in: 'path', required: true, schema: { type: 'string' } }];
    const spec = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Git', version: '1' },
      paths: {
        '/repos/{owner}/{repo}/pulls': { get: { operationId: 'pulls/list', parameters: [...repo, { name: 'state', in: 'query', schema: { type: 'string', enum: ['open', 'closed', 'all'] } }], responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/pull' } } } } } } } },
        '/repos/{owner}/{repo}/pulls/{pull_number}': { get: { operationId: 'pulls/get', parameters: [...repo, { name: 'pull_number', in: 'path', required: true, schema: { type: 'integer' } }], responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/pull' } } } } } } },
      },
      components: { schemas: { pull } },
    });
    const m = (await compileText(spec)).mockModel as OpenApiMockModel;
    const store = new MemoryMockStateStore();
    const ns = toMockNs('eval:run:case');
    await applySeedState(m, store, ns, { '/repos/{owner}/{repo}/pulls': [{ owner: 'octocat', repo: 'Hello-World', number: 1, title: 'Amazing new feature', state: 'open' }] });
    for (const path of ['/repos/octocat/Hello-World/pulls?state=open', '/repos/Octocat/hello-world/pulls?state=open', '/repos/OCTOCAT/HELLO-WORLD/pulls']) {
      const res = await handleMockRequest(m, store, ns, { method: 'GET', path });
      expect((res.body as Array<Record<string, unknown>>).map((p) => [p.number, p.title]), path).toEqual([[1, 'Amazing new feature']]);
    }
    expect((await handleMockRequest(m, store, ns, { method: 'GET', path: '/repos/octocat/hello-world/pulls/1' })).body).toMatchObject({ title: 'Amazing new feature' });
    // a write under one spelling is read under another
    const r = m.resources['/repos/{owner}/{repo}/pulls']!;
    await store.create(ns, r, { owner: 'Octocat', repo: 'HELLO-world' }, () => ({ number: 2, title: 'Second' }));
    expect((await store.list(ns, r, { owner: 'octocat', repo: 'Hello-World' })).map((p) => p.number)).toEqual([1, 2]);
  });
});

describe('default page size from the parameter description (Stripe: "the default is 10")', () => {
  it('reads defaults and maximums stated in prose', () => {
    expect(pageSizeFromText('A limit on the number of objects to be returned. Limit can range between 1 and 100, and the default is 10.')).toEqual({ defaultLimit: 10, maxLimit: 100 });
    expect(pageSizeFromText('The number of results per page (max 100).')).toEqual({ maxLimit: 100 });
    expect(pageSizeFromText('Results per page. Defaults to 30.')).toEqual({ defaultLimit: 30 });
    expect(pageSizeFromText('Page size (default: 25, maximum 50)')).toEqual({ defaultLimit: 25, maxLimit: 50 });
    expect(pageSizeFromText('How many items to return.')).toEqual({});
    expect(pageSizeFromText(undefined)).toEqual({});
    // a default above the stated maximum is not believed
    expect(pageSizeFromText('Up to 50 items; the default is 500.')).toEqual({ maxLimit: 50 });
  });

  it('an unpaged list returns the default page with has_more; limit raises it up to the maximum', async () => {
    const { m, get } = await setup();
    expect(m.operations.find((o) => o.pathTemplate === '/v1/topups' && o.kind === 'list')!.paging).toMatchObject({ defaultLimit: 10, maxLimit: 100 });
    const first = await get('/v1/topups');
    expect(first.body.data).toHaveLength(10);
    expect(first.body.has_more).toBe(true);
    const next = await get(`/v1/topups?starting_after=${String(first.body.data[9]!.id)}`);
    expect(next.body.data).toHaveLength(10);
    expect(next.body.has_more).toBe(false);
    expect((await get('/v1/topups?limit=100')).body.data).toHaveLength(20);
    expect((await get('/v1/topups?limit=500')).body.data).toHaveLength(20);
  });
});
