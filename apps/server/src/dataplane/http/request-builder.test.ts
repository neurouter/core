import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compile, type MockModel } from '@neurouter/compiler';
import type { HttpBinding, ToolDef } from '@neurouter/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { InProcessMock } from '../mock/mock-upstream.js';
import { appendBracketed, buildHttpRequest, callBaseUrl, serializeFormBody, serializeQuery } from './request-builder.js';

/** Four Stripe operations, parameters and request bodies verbatim from Stripe's spec (see the fixture's info.description). */
const STRIPE = resolve(import.meta.dirname, '../../test/fixtures/stripe-form.openapi.json');
const ENV = { baseUrl: 'https://api.stripe.com/', headers: {}, allowedHosts: ['api.stripe.com'], credentials: { headers: {}, query: {} } };

/** Decoded `key=value` pairs, in order, so expectations read like the wire format. */
const pairs = (s: string) => [...new URLSearchParams(s)].map(([k, v]) => `${k}=${v}`);

let tools: ToolDef[];
let mockModel: MockModel;
const tool = (name: string) => tools.find((t) => t.name === name)!;

beforeAll(async () => {
  const r = await compile({ spec: { bytes: readFileSync(STRIPE) }, namespace: 'stripe' });
  tools = r.tools;
  mockModel = r.mockModel!;
});

describe('form bodies (Stripe spec)', () => {
  it('carries the spec encoding into the binding', () => {
    const b = tool('post_customers').binding as HttpBinding;
    expect(b.body?.contentType).toBe('application/x-www-form-urlencoded');
    expect(b.body?.encoding?.metadata).toEqual({ style: 'deepObject', explode: true });
    expect(b.body?.encoding?.email).toBeUndefined();
  });

  it('nested object: metadata[order_id]', () => {
    const req = buildHttpRequest(tool('post_customers'), { body: { email: 'a@example.com', metadata: { order_id: '6735' }, address: { city: 'Helsinki', country: 'FI' } } }, ENV, 'test');
    expect(req.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(pairs(req.body!)).toEqual(['email=a@example.com', 'metadata[order_id]=6735', 'address[city]=Helsinki', 'address[country]=FI']);
  });

  it('array of scalars: expand[] and preferred_locales[]', () => {
    const req = buildHttpRequest(tool('post_customers'), { body: { expand: ['default_source'], preferred_locales: ['fi', 'en'] } }, ENV, 'test');
    expect(req.body).toBe('expand%5B%5D=default_source&preferred_locales%5B%5D=fi&preferred_locales%5B%5D=en');
  });

  it('array of objects: items[0][price], nested to any depth', () => {
    const req = buildHttpRequest(tool('post_subscriptions'), { body: { customer: 'cus_1', items: [{ price: 'price_1', quantity: 2, metadata: { tier: 'gold' } }, { price: 'price_2' }] } }, ENV, 'test');
    expect(pairs(req.body!)).toEqual(['customer=cus_1', 'items[0][price]=price_1', 'items[0][quantity]=2', 'items[0][metadata][tier]=gold', 'items[1][price]=price_2']);
  });

  it('flat values are unchanged', () => {
    const req = buildHttpRequest(tool('post_customers'), { body: { email: 'a@example.com', balance: 100, tax_exempt: 'none', name: 'A & B=C', validate: true, description: null } }, ENV, 'test');
    expect(req.body).toBe('email=a%40example.com&balance=100&tax_exempt=none&name=A+%26+B%3DC&validate=true');
  });

  it('deepObject query: expand[] and nested created[gte]', () => {
    const req = buildHttpRequest(tool('get_customers'), { expand: ['data.default_source', 'data.sources'], created: { gte: 1700000000, lt: 1800000000 }, limit: 3 }, ENV, 'test');
    expect(pairs(req.url.search.slice(1))).toEqual(['created[gte]=1700000000', 'created[lt]=1800000000', 'expand[]=data.default_source', 'expand[]=data.sources', 'limit=3']);
  });
});

describe('serializers', () => {
  it('deepObject query nests objects and arrays', () => {
    const qs = new URLSearchParams();
    serializeQuery(qs, 'filter', { a: { b: { c: 1 } }, tags: ['x', 'y'], rows: [{ id: 1 }] }, 'deepObject', true);
    expect(pairs(qs.toString())).toEqual(['filter[a][b][c]=1', 'filter[tags][]=x', 'filter[tags][]=y', 'filter[rows][0][id]=1']);
  });

  it('deepObject with a flat object and a scalar is as before', () => {
    const qs = new URLSearchParams();
    serializeQuery(qs, 'f', { a: 1, b: 'x' }, 'deepObject', true);
    serializeQuery(qs, 'g', 'plain', 'deepObject', true);
    expect(qs.toString()).toBe('f%5Ba%5D=1&f%5Bb%5D=x&g=plain');
  });

  it('form and other query styles are unchanged', () => {
    const qs = new URLSearchParams();
    serializeQuery(qs, 'a', ['x', 'y']);
    serializeQuery(qs, 'b', ['x', 'y'], 'form', false);
    serializeQuery(qs, 'c', ['x', 'y'], 'pipeDelimited', false);
    serializeQuery(qs, 'd', { k: 'v' }, 'form', true);
    expect(pairs(qs.toString())).toEqual(['a=x', 'a=y', 'b=x,y', 'c=x|y', 'k=v']);
  });

  it('a form property with a non-deepObject encoding uses that style', () => {
    expect(pairs(serializeFormBody({ ids: ['1', '2'], tags: ['a', 'b'], meta: { k: 'v' } }, { ids: { style: 'form', explode: false }, tags: { style: 'form' } }))).toEqual(['ids=1,2', 'tags=a', 'tags=b', 'meta[k]=v']);
  });

  it('leaves out null and undefined, keeps empty strings', () => {
    const qs = new URLSearchParams();
    appendBracketed(qs, 'm', { a: null, b: undefined, c: '' });
    expect(qs.toString()).toBe('m%5Bc%5D=');
  });
});

describe('mock round trip', () => {
  it('the mock reads a bracket-notation body back into the objects the agent sent', async () => {
    const mock = new InProcessMock();
    const args = { email: 'a@example.com', balance: 250, metadata: { order_id: '6735' }, preferred_locales: ['fi', 'en'], address: { city: 'Helsinki', line1: 'Mannerheimintie 1' } };
    const req = buildHttpRequest(tool('post_customers'), { body: args }, { ...ENV, baseUrl: 'http://mock.invalid', allowedHosts: ['mock.invalid'] }, 'test');
    const ns = { tenantId: 't1', environmentId: 'e1', name: 'env' };
    const res = await mock.handle({ ns, method: req.method, path: req.url.pathname, query: {}, headers: req.headers, body: req.body, mockModel });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ email: 'a@example.com', balance: 250, metadata: { order_id: '6735' }, preferred_locales: ['fi', 'en'], address: { city: 'Helsinki', line1: 'Mannerheimintie 1' } });
    const id = (res.body as { id: string }).id;
    const got = await mock.handle({ ns, method: 'GET', path: `/v1/customers/${id}`, query: {}, headers: {}, body: undefined, mockModel });
    expect(got.body).toMatchObject({ id, metadata: { order_id: '6735' }, preferred_locales: ['fi', 'en'] });
  });

  it('an array of objects comes back as an array, with numbers typed by the schema', async () => {
    const mock = new InProcessMock();
    const req = buildHttpRequest(tool('post_subscriptions'), { body: { customer: 'cus_1', items: [{ price: 'price_1', quantity: 2 }, { price: 'price_2', quantity: 1 }] } }, { ...ENV, baseUrl: 'http://mock.invalid', allowedHosts: ['mock.invalid'] }, 'test');
    const res = await mock.handle({ ns: { tenantId: 't1', environmentId: 'e1', name: 'env' }, method: req.method, path: req.url.pathname, query: {}, headers: req.headers, body: req.body, mockModel });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ customer: 'cus_1', items: [{ price: 'price_1', quantity: 2 }, { price: 'price_2', quantity: 1 }] });
  });
});

describe('operation servers (P1-15)', () => {
  const t = (server?: HttpBinding['server']) =>
    ({ name: 'air', binding: { type: 'http', method: 'GET', pathTemplate: '/v1/air', params: [], successStatuses: [200], responseContentType: 'application/json', security: [], ...(server ? { server } : {}) } }) as unknown as ToolDef;
  const env = (baseUrl: string, allowedHosts: string[]) => ({ baseUrl, headers: {}, allowedHosts, credentials: { headers: {}, query: {} } });
  const server = { url: 'https://air.example.com/api', base: 'https://api.example.com/api' };

  it('calls the operation\'s server while the environment points at the API\'s server (trailing slash ignored)', () => {
    expect(callBaseUrl(t(server), 'https://api.example.com/api/')).toBe('https://air.example.com/api');
    expect(buildHttpRequest(t(server), {}, env('https://api.example.com/api/', ['api.example.com']), 'test').url.href).toBe('https://air.example.com/api/v1/air');
  });

  it('an environment pointing elsewhere wins; tools without a server use the base URL', () => {
    expect(buildHttpRequest(t(server), {}, env('https://sandbox.example.com/api', ['sandbox.example.com']), 'test').url.href).toBe('https://sandbox.example.com/api/v1/air');
    expect(buildHttpRequest(t(), {}, env('https://api.example.com/api', ['api.example.com']), 'test').url.href).toBe('https://api.example.com/api/v1/air');
  });

  it('the operation\'s host is allowed with the default allowlist only; an explicit allowlist must name it', () => {
    expect(() => buildHttpRequest(t(server), {}, env('https://api.example.com/api', ['api.example.com', 'other.example.com']), 'test')).toThrow(/air\.example\.com is not in this environment's allowedHosts/);
    expect(buildHttpRequest(t(server), {}, env('https://api.example.com/api', ['api.example.com', 'air.example.com']), 'test').url.host).toBe('air.example.com');
  });
});

describe('path parameters', () => {
  it('"." and ".." are refused: percent-encoded they are still dot segments that move the request to another path', () => {
    const t = tools.find((x) => (x.binding as HttpBinding).pathTemplate === '/v1/customers/{customer}')!;
    expect(new URL('https://api.stripe.com/v1/customers/%2E').pathname).toBe('/v1/customers/');
    for (const customer of ['.', '..']) expect(() => buildHttpRequest(t, { customer }, ENV, 'test')).toThrow(/must be an identifier/);
    // dots inside an identifier are fine
    expect(new URL(buildHttpRequest(t, { customer: 'cus.1..2' }, ENV, 'test').url).pathname).toBe('/v1/customers/cus%2E1%2E%2E2');
  });
});
