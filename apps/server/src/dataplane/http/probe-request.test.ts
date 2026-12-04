import type { HttpBinding, HttpParam, ToolDef } from '@neurouter/shared';
import { describe, expect, it } from 'vitest';
import { probeOperation, probeRequest } from './probe-request.js';

const q = (name: string, required = false, inn: HttpParam['in'] = 'query'): HttpParam => ({ arg: name, in: inn, name, required });

function op(name: string, method: HttpBinding['method'], pathTemplate: string, params: HttpParam[] = [], over: Omit<Partial<ToolDef>, 'binding'> & { binding?: Partial<HttpBinding> } = {}): ToolDef {
  const { binding, ...rest } = over;
  return {
    name, pyName: `api.${name}`, title: name, description: '', kind: 'api', inputSchema: { type: 'object' },
    binding: { type: 'http', method, pathTemplate, params, successStatuses: [200], responseContentType: 'application/json', security: [], ...binding },
    risk: { readOnly: method === 'GET', destructive: false, idempotent: true, openWorld: true, write: method !== 'GET' },
    tags: [], hidden: false, pinned: false, deprecated: false, examples: [], pySignature: '', sourceRef: { operationId: name, method, path: pathTemplate, pointer: '' },
    overlayApplied: [], key: `operationId:${name}`, defHash: '',
    ...rest,
  } as ToolDef;
}

const pick = (tools: ToolDef[]) => probeOperation(tools)?.name ?? null;

describe('probeOperation (REST Test connection target)', () => {
  it('petstore: skips required query params, path params, writes and login/logout; takes /store/inventory', () => {
    const tools = [
      op('findPetsByStatus', 'GET', '/pet/findByStatus', [q('status', true)]),
      op('getPetById', 'GET', '/pet/{petId}', [q('petId', true, 'path')]),
      op('addPet', 'POST', '/pet'),
      op('loginUser', 'GET', '/user/login', [q('username'), q('password')]),
      op('logoutUser', 'GET', '/user/logout'),
      op('getInventory', 'GET', '/store/inventory'),
    ];
    expect(pick(tools)).toBe('getInventory');
  });

  it('the real petstore3 spec (optional findBy* params): the parameterless read wins', () => {
    expect(pick([op('findPetsByTags', 'GET', '/pet/findByTags', [q('tags')]), op('findPetsByStatus', 'GET', '/pet/findByStatus', [q('status')]), op('getInventory', 'GET', '/store/inventory')])).toBe('getInventory');
  });

  it('stripe: prefers list-style operations, then fewer segments, shorter path, alphabetical', () => {
    const tools = [
      op('GetBalance', 'GET', '/v1/balance', [q('expand')]),
      op('GetCustomersCustomer', 'GET', '/v1/customers/{customer}', [q('customer', true, 'path')]),
      op('GetCustomers', 'GET', '/v1/customers', [q('limit'), q('starting_after')]),
      op('GetPlans', 'GET', '/v1/plans', [q('limit')]),
      op('GetFiles', 'GET', '/v1/files', [q('limit')]),
      op('GetBillingMeters', 'GET', '/v1/billing/meters', [q('limit')]),
    ];
    expect(pick(tools)).toBe('GetFiles');
    expect(pick(tools.filter((t) => t.name !== 'GetFiles'))).toBe('GetPlans');
  });

  it('list-style: pagination or a list* operationId count as well as a plural last segment (not -ss/-us)', () => {
    expect(pick([op('getStatus', 'GET', '/status'), op('listThings', 'GET', '/thing-index', [q('page')])])).toBe('listThings');
    expect(pick([op('getAddress', 'GET', '/address'), op('feed', 'GET', '/feed', [q('page')], { binding: { pagination: { style: 'page', param: 'page' } } })])).toBe('feed');
    expect(pick([op('getStatus', 'GET', '/status'), op('getAddress', 'GET', '/address')])).toBe('getStatus');
  });

  it('a required param filled by the overlay (hidden arg) is callable; a required header or required body field is not', () => {
    expect(pick([op('search', 'GET', '/search', [q('q', true)], { args: { hidden: { q: 'a' } } })])).toBe('search');
    expect(pick([op('me', 'GET', '/me', [q('x-tenant', true, 'header')])])).toBeNull();
    const body = { body: { arg: null, contentType: 'application/x-www-form-urlencoded' as const, spread: true } };
    expect(pick([op('query', 'GET', '/query', [], { binding: body, inputSchema: { type: 'object', properties: { filter: { type: 'string' } }, required: ['filter'] } })])).toBeNull();
    // Stripe declares an optional form body on its GETs: still callable, and a bare call sends no body
    const stripe = op('GetCustomers', 'GET', '/v1/customers', [q('limit')], { binding: body, inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } } });
    expect(pick([stripe])).toBe('GetCustomers');
    expect(probeRequest(stripe, 'https://api.stripe.com', '0').body).toBeUndefined();
  });

  it('visible, non-deprecated operations first; null when nothing is eligible', () => {
    expect(pick([op('listOld', 'GET', '/a', [], { deprecated: true }), op('getThing', 'GET', '/thing/x/y')])).toBe('getThing');
    expect(pick([op('listOld', 'GET', '/a', [], { deprecated: true })])).toBe('listOld');
    expect(pick([op('create', 'POST', '/things'), op('get', 'GET', '/things/{id}', [q('id', true, 'path')])])).toBeNull();
    expect(pick([])).toBeNull();
  });

  it('is deterministic whatever the input order', () => {
    const tools = [op('GetPlans', 'GET', '/v1/plans', [q('limit')]), op('GetFiles', 'GET', '/v1/files', [q('limit')]), op('GetTaxes', 'GET', '/v1/taxes')];
    expect(pick([...tools].reverse())).toBe(pick(tools));
  });
});

describe('probeRequest', () => {
  it('builds the call URL like a real call: base path + path template, overlay defaults, no credential', () => {
    const r = probeRequest(op('getInventory', 'GET', '/store/inventory'), 'https://petstore3.swagger.io/api/v3/', '0.0.0');
    expect(r.url.href).toBe('https://petstore3.swagger.io/api/v3/store/inventory');
    expect(r.method).toBe('GET');
    expect(Object.keys(r.headers).sort()).toEqual(['accept', 'user-agent']);
    const s = probeRequest(op('search', 'GET', '/search', [q('q', true)], { args: { hidden: { q: 'a b' } } }), 'https://x.test/v1', '0.0.0');
    expect(s.url.href).toBe('https://x.test/v1/search?q=a+b');
  });
});

describe('probeOperation skips downloads (P1-12)', () => {
  it('PRH: the bulk zip of every company (no parameters) is never probed; a JSON read is, even with optional params', () => {
    const tools = [
      op('GetAllCompanies', 'GET', '/all_companies', [], { binding: { responseContentType: 'application/zip' } }),
      op('GetDescription', 'GET', '/description', [q('code', true), q('lang', true)], { binding: { responseContentType: 'text/plain' } }),
      op('GetCompanies', 'GET', '/companies', [q('name'), q('location')]),
    ];
    expect(pick(tools)).toBe('GetCompanies');
  });

  it('skips binary types and bulk names (download, export, dump, archive, backup); prefers JSON over unknown and text', () => {
    const json = op('listThings', 'GET', '/things', [q('limit')]);
    expect(pick([op('getReport', 'GET', '/report', [], { binding: { responseContentType: 'application/pdf' } }), json])).toBe('listThings');
    expect(pick([op('downloadLogs', 'GET', '/logs'), op('exportUsers', 'GET', '/users/export'), op('dumpAll', 'GET', '/dump'), op('list-backups', 'GET', '/backups'), json])).toBe('listThings');
    expect(pick([op('getStatus', 'GET', '/status', [], { binding: { responseContentType: 'text/plain' } }), op('getHealth', 'GET', '/health', [], { binding: { responseContentType: null } }), op('getInfo', 'GET', '/info')])).toBe('getInfo');
    expect(pick([op('getStatus', 'GET', '/status', [], { binding: { responseContentType: 'text/plain' } }), op('getHealth', 'GET', '/health', [], { binding: { responseContentType: null } })])).toBe('getHealth');
    expect(pick([op('getAvatar', 'GET', '/avatar', [], { binding: { responseContentType: 'image/png' } })])).toBeNull();
  });
});

describe('probeRequest and operation servers (P1-15)', () => {
  it('probes an operation with its own server there, while the base URL is the API\'s server', () => {
    const t = op('listAir', 'GET', '/v1/air', [], { binding: { server: { url: 'https://air.example.com', base: 'https://api.example.com' } } });
    expect(probeRequest(t, 'https://api.example.com/', 'test').url.href).toBe('https://air.example.com/v1/air');
    expect(probeRequest(t, 'https://proxy.example.com', 'test').url.href).toBe('https://proxy.example.com/v1/air');
  });
});
