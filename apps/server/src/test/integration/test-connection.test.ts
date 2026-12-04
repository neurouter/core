import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../fakes/app-context.js';

const ok200 = { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } };
const spec = (title: string, paths: Record<string, unknown>) => JSON.stringify({ openapi: '3.0.3', info: { title, version: '1' }, paths });

/** Petstore v3-like: the base path answers 404; findByStatus needs a query param, getPetById a path param. */
const PETSTORE = spec('Petstore probe', {
  '/pet': { post: { operationId: 'addPet', requestBody: { content: { 'application/json': { schema: { type: 'object' } } } }, responses: { 200: ok200 } } },
  '/pet/findByStatus': { get: { operationId: 'findPetsByStatus', parameters: [{ name: 'status', in: 'query', required: true, schema: { type: 'string' } }], responses: { 200: ok200 } } },
  '/pet/{petId}': { get: { operationId: 'getPetById', parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'integer' } }], responses: { 200: ok200 } } },
  '/user/logout': { get: { operationId: 'logoutUser', responses: { 200: ok200 } } },
  '/store/inventory': { get: { operationId: 'getInventory', responses: { 200: ok200 } } },
});
/** Stripe-like (a spec whose paths start after /v1): the base path answers 404, a list answers 401 without a key. */
const STRIPE = spec('Stripe probe', {
  '/customers': { get: { operationId: 'GetCustomers', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }], responses: { 200: ok200 } } },
  '/customers/{customer}': { get: { operationId: 'GetCustomersCustomer', parameters: [{ name: 'customer', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: ok200 } } },
  '/balance': { get: { operationId: 'GetBalance', parameters: [{ name: 'expand', in: 'query', schema: { type: 'string' } }], responses: { 200: ok200 } } },
});
/** PRH-like: a bulk zip of every company (no parameters) next to a JSON search; the probe must not download the zip. */
const BULK = spec('Bulk probe', {
  '/all_companies': { get: { operationId: 'GetAllCompanies', responses: { 200: { description: 'zip', content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } } } } },
  '/exports': { get: { operationId: 'listExports', responses: { 200: ok200 } } },
  '/companies': { get: { operationId: 'GetCompanies', parameters: [{ name: 'name', in: 'query', schema: { type: 'string' } }], responses: { 200: ok200 } } },
});
/** Slack-like: errors come as HTTP 200 `{"ok": false, "error": …}`. */
const OK_FALSE = spec('Ok-false probe', {
  '/users.list': {
    get: {
      operationId: 'users_list',
      responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { ok: { type: 'boolean' }, error: { type: 'string' }, members: { type: 'array', items: { type: 'object' } } } } } } } },
    },
  },
});
/** No GET the probe can call: a write and a read by id. */
const NO_READ = spec('No read probe', {
  '/things': { post: { operationId: 'createThing', requestBody: { content: { 'application/json': { schema: { type: 'object' } } } }, responses: { 200: ok200 } } },
  '/things/{id}': { get: { operationId: 'getThing', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: ok200 } } },
});

/**
 * REST "Test connection" (0.5.2) against a real HTTP upstream on 127.0.0.1: it probes a real read operation of the
 * spec at its call URL; a base path that answers 404 is only a warning when the spec has no read to try.
 */
describe('REST Test connection (real upstream)', () => {
  let t: TestContext;
  let api: Server;
  let base: string;
  let closedPort: number;
  const hits: string[] = [];
  const auths: Array<string | null> = [];

  beforeAll(async () => {
    api = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      hits.push(`${req.method} ${path}`);
      res.setHeader('content-type', 'application/json');
      if (path.startsWith('/broken/')) {
        res.statusCode = 503;
        return res.end('{"error":"down"}');
      }
      if (req.method === 'GET' && path === '/api/v3/store/inventory') return res.end('{"available":3}');
      if (req.method === 'GET' && path === '/prh/companies') return res.end('{"totalResults":0,"companies":[]}');
      if (req.method === 'GET' && path === '/slack/users.list') return res.end('{"ok":false,"error":"not_authed"}');
      if (req.method === 'GET' && path === '/slack-bad/users.list') return res.end('{"ok":false,"error":"invalid_cursor","needed":"x"}');
      if (req.method === 'GET' && (path === '/v1/customers' || path === '/draft/v1/customers')) {
        auths.push(req.headers.authorization ?? null);
        const good = req.headers.authorization === 'Bearer sk_test_probe';
        res.statusCode = good ? 200 : 401;
        return res.end(good ? '{"data":[]}' : `{"error":{"message":"${req.headers.authorization ? 'Invalid API Key provided.' : 'You did not provide an API key.'}"}}`);
      }
      res.statusCode = 404;
      res.end('{"error":"not found"}');
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', () => r()));
    closedPort = (closed.address() as { port: number }).port;
    await new Promise<void>((r) => closed.close(() => r()));
    process.env.PROBE_STRIPE_KEY = 'sk_test_probe';
    process.env.PROBE_STRIPE_BAD_KEY = 'sk_test_wrong';
    t = await createTestContext({ UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
  }, 60_000);
  afterAll(async () => {
    delete process.env.PROBE_STRIPE_KEY;
    delete process.env.PROBE_STRIPE_BAD_KEY;
    await t?.close();
    await new Promise<void>((r) => api.close(() => r()));
  });

  const server = async (slug: string, content: string) => {
    const out = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug, name: slug, source: { content } } }, 202);
    await t.s.services.jobs.idle();
    return out.server.id as string;
  };
  const env = async (serverId: string, baseUrl: string, auth: Record<string, unknown> = { type: 'none' }) =>
    t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/environments`, payload: { slug: 'dev', kind: 'dev', baseUrl, auth, allowHttp: true } }, 201);
  const test = (envId: string, payload: Record<string, unknown> = {}) => t.json(t.admin, { method: 'POST', url: `/api/environments/${envId}/test`, payload }, 200);

  it('petstore-like: probes GET /store/inventory (not findByStatus, which needs a query param), not the 404 base path', async () => {
    const e = await env(await server('petstore-probe', PETSTORE), `${base}/api/v3`);
    hits.length = 0;
    const r = await test(e.id);
    expect(hits).toEqual(['GET /api/v3/store/inventory']);
    expect(r).toMatchObject({ ok: true, outcome: 'ok', status: 200, credential: 'not_required' });
    expect(r.detail).toBe(`GET ${base}/api/v3/store/inventory (getInventory) answered 200: the API is reachable.`);
    const saved = await t.json(t.admin, { url: `/api/environments/${e.id}` }, 200);
    expect(saved.health.status).toBe('up');

    // an unsaved wrong base URL is honoured: the real operation 404s there, so it fails and names the probed URL
    hits.length = 0;
    const wrong = await test(e.id, { baseUrl: `${base}/wrong` });
    expect(hits).toEqual(['GET /wrong/store/inventory']);
    expect(wrong).toMatchObject({ ok: false, outcome: 'fail', status: 404 });
    expect(wrong.detail).toContain(`GET ${base}/wrong/store/inventory (getInventory) answered 404`);
    expect(wrong.detail).toContain('Check the base URL');
    expect((await t.json(t.admin, { url: `/api/environments/${e.id}` }, 200)).health.status).toBe('up');
  });

  it('stripe-like: the saved base URL is probed with the configured credential; a key the API accepts is ok', async () => {
    const e = await env(await server('stripe-probe', STRIPE), `${base}/v1`, { type: 'bearer', secretRef: 'env:PROBE_STRIPE_KEY' });
    hits.length = 0;
    auths.length = 0;
    const r = await test(e.id);
    expect(hits).toEqual(['GET /v1/customers']);
    expect(auths).toEqual(['Bearer sk_test_probe']);
    expect(r).toMatchObject({ ok: true, outcome: 'ok', status: 200, credential: 'ok' });
    expect(r.detail).toBe(`GET ${base}/v1/customers (GetCustomers) answered 200 with the configured credential: the API is reachable and accepts the credential.`);

    // an unsaved base URL never gets the stored credential: a 401 there only shows the API is there
    auths.length = 0;
    const draft = await test(e.id, { baseUrl: `${base}/draft/v1` });
    expect(auths).toEqual([null]);
    expect(draft).toMatchObject({ ok: true, outcome: 'ok', status: 401, credential: 'ok' });
    expect(draft.detail).toMatch(new RegExp(`^GET ${base}/draft/v1/customers \\(GetCustomers\\) answered 401: the API is reachable and asks for a credential`));

    // 5xx from the operation fails (an unsaved base URL)
    hits.length = 0;
    const down = await test(e.id, { baseUrl: `${base}/broken/v1` });
    expect(hits).toEqual(['GET /broken/v1/customers']);
    expect(down).toMatchObject({ ok: false, outcome: 'fail', status: 503 });
    expect(down.detail).toContain(`GET ${base}/broken/v1/customers (GetCustomers) answered 503: the API failed.`);

    // connection refused fails
    const refused = await test(e.id, { baseUrl: `http://127.0.0.1:${closedPort}/v1` });
    expect(refused).toMatchObject({ ok: false, outcome: 'fail', latencyMs: null });
    expect(refused.detail).toBeTruthy();
  });

  it('a key the API rejects (401) is reported as rejected, and the test fails (P1b-15)', async () => {
    const e = await env(await server('stripe-probe-bad', STRIPE), `${base}/v1`, { type: 'bearer', secretRef: 'env:PROBE_STRIPE_BAD_KEY' });
    auths.length = 0;
    const r = await test(e.id);
    expect(auths).toEqual(['Bearer sk_test_wrong']);
    expect(r).toMatchObject({ ok: false, outcome: 'fail', status: 401, credential: 'rejected' });
    expect(r.detail).toBe(`GET ${base}/v1/customers (GetCustomers) answered 401 with the configured credential: the API rejected the configured credential. Check the secret (and the username for Basic auth).`);
    expect((await t.json(t.admin, { url: `/api/environments/${e.id}` }, 200)).health.status).toBe('down');
  });

  it('skips a bulk download (zip response, an export by name) and probes a JSON read', async () => {
    const e = await env(await server('bulk-probe', BULK), `${base}/prh`);
    hits.length = 0;
    const r = await test(e.id);
    expect(hits).toEqual(['GET /prh/companies']);
    expect(r).toMatchObject({ ok: true, outcome: 'ok', status: 200 });
    expect(r.detail).toContain('(GetCompanies) answered 200');
  });

  it('an error in a 200 body: an auth error is expected (no credential sent); another error is a warning that names it', async () => {
    const id = await server('okfalse-probe', OK_FALSE);
    const e = await env(id, `${base}/slack`);
    hits.length = 0;
    const r = await test(e.id);
    expect(hits).toEqual(['GET /slack/users.list']);
    expect(r).toMatchObject({ ok: true, outcome: 'ok', status: 200 });
    expect(r.detail).toBe(`GET ${base}/slack/users.list (users_list) answered 200 with the error not_authed: the API is reachable and asks for a credential (the probe sends none, so this says nothing about the configured one).`);
    const bad = await test(e.id, { baseUrl: `${base}/slack-bad` });
    expect(bad).toMatchObject({ ok: true, outcome: 'warning', status: 200 });
    expect(bad.detail).toContain('answered 200 with the error invalid_cursor');
  });

  it('no GET the probe can call: HEAD of the base URL, where a 404 is a warning (reachable) that says what was probed', async () => {
    const e = await env(await server('noread-probe', NO_READ), `${base}/noread`);
    hits.length = 0;
    const r = await test(e.id);
    expect(hits).toEqual(['HEAD /noread']);
    expect(r).toMatchObject({ ok: true, outcome: 'warning', status: 404 });
    expect(r.detail).toMatch(new RegExp(`^HEAD ${base}/noread answered 404: reachable; the base path itself answers 404`));
    // a 5xx at the base fails
    const down = await test(e.id, { baseUrl: `${base}/broken/x` });
    expect(down).toMatchObject({ ok: false, outcome: 'fail', status: 503 });
  });

  it('the mock environment is OK as before', async () => {
    const list = await t.json(t.admin, { url: `/api/servers/${await server('mock-probe', STRIPE)}/environments` }, 200);
    const mock = list.items.find((x: { slug: string }) => x.slug === 'mock');
    hits.length = 0;
    expect(await test(mock.id)).toMatchObject({ ok: true, outcome: 'ok', latencyMs: 0, credential: 'not_required' });
    expect(hits).toEqual([]);
  });

  it('wizard (testDraft): probes a real operation of the previewed spec at the unsaved base URL', async () => {
    const preview = async (content: string) => {
      const r = await t.json(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content } } }, 202);
      await t.s.services.jobs.idle();
      return r.previewId as string;
    };
    const stripe = await preview(STRIPE);
    hits.length = 0;
    const r = await t.json(t.admin, { method: 'POST', url: `/api/spec-previews/${stripe}/test-connection`, payload: { baseUrl: `${base}/v1`, auth: { type: 'bearer', secretRef: 'env:PROBE_STRIPE_KEY' } } }, 200);
    expect(hits).toEqual(['GET /v1/customers']);
    expect(r).toMatchObject({ ok: true, outcome: 'ok', status: 401, credential: 'ok' });
    expect(r.detail).toContain(`GET ${base}/v1/customers (GetCustomers) answered 401`);

    const noread = await preview(NO_READ);
    hits.length = 0;
    const w = await t.json(t.admin, { method: 'POST', url: `/api/spec-previews/${noread}/test-connection`, payload: { baseUrl: `${base}/noread`, auth: { type: 'none' } } }, 200);
    expect(hits).toEqual(['HEAD /noread']);
    expect(w).toMatchObject({ ok: true, outcome: 'warning', status: 404, credential: 'not_required' });
    expect(await t.json(t.admin, { method: 'POST', url: `/api/spec-previews/${noread}/test-connection`, payload: { baseUrl: 'mock:', auth: { type: 'none' } } }, 200)).toMatchObject({ ok: true, outcome: 'ok' });
  });
});
