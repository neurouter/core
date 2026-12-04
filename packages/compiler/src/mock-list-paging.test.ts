import { describe, expect, it } from 'vitest';
import { handleMockRequest } from './mock/handler.js';
import type { OpenApiMockModel } from './mock/model.js';
import { MockStore } from './mock/store.js';
import { compileText } from './test/fixtures.js';

/**
 * P1-10: mock lists paged by offset or page number used to answer every page with the same items, so a paging loop
 * never ended. Two synthetic specs shaped like public APIs: an offset/limit list at a path with a trailing slash
 * (`/pokemon/` next to `/pokemon/{id}/`, `{count, next, previous, results}`), and a page-number search with no item
 * path and no page size (`{totalResults, companies}`).
 */
const SPEC = `
openapi: 3.0.3
info: { title: Paging mock, version: '1' }
servers: [{ url: https://api.example.test }]
paths:
  /api/v2/pokemon/:
    get:
      operationId: pokemon_list
      parameters:
        - { name: limit, in: query, schema: { type: integer } }
        - { name: offset, in: query, schema: { type: integer } }
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: [count, results]
                properties:
                  count: { type: integer, example: 1302 }
                  next: { type: string, format: uri, nullable: true, example: 'https://api.example.test/api/v2/pokemon/?offset=40&limit=20' }
                  previous: { type: string, format: uri, nullable: true }
                  results: { type: array, items: { $ref: '#/components/schemas/Named' } }
  /api/v2/pokemon/{id}/:
    get:
      operationId: pokemon_retrieve
      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]
      responses:
        '200':
          description: ok
          content: { application/json: { schema: { $ref: '#/components/schemas/Pokemon' } } }
  /companies:
    get:
      operationId: get_companies
      parameters:
        - { name: name, in: query, schema: { type: string } }
        - { name: page, in: query, schema: { type: integer } }
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  totalResults: { type: integer }
                  companies: { type: array, items: { $ref: '#/components/schemas/Company' } }
components:
  schemas:
    Named: { type: object, properties: { name: { type: string }, url: { type: string } } }
    Pokemon: { type: object, properties: { id: { type: integer }, name: { type: string } } }
    Company: { type: object, properties: { businessId: { type: string }, name: { type: string } } }
`;

type Body = Record<string, any>;

describe('P1-10: mock offset and page-number lists page on and end', () => {
  it('offset/limit at a path with a trailing slash: the next URL moves on, other items, a last page, a true count', async () => {
    const m = (await compileText(SPEC)).mockModel as OpenApiMockModel;
    const store = new MockStore();
    const get = async (q: string) => (await handleMockRequest(m, store, 'ns', { method: 'GET', path: `/api/v2/pokemon/${q}` })).body as Body;
    const p1 = await get('?limit=5');
    const p2 = await get('?limit=5&offset=5');
    expect(p1.results).toHaveLength(5);
    expect(p2.results.map((x: Body) => x.name)).not.toEqual(p1.results.map((x: Body) => x.name));
    expect(p1.next).toBe('?offset=5&limit=5');
    let offset = 0;
    let pages = 0;
    const names = new Set<string>();
    for (; pages < 100; pages++) {
      const b = await get(`?limit=20&offset=${offset}`);
      for (const r of b.results) names.add(JSON.stringify(r));
      if (!b.next) {
        expect(offset + b.results.length).toBe(p1.count);
        break;
      }
      offset += b.results.length;
    }
    expect(pages).toBeLessThan(100);
    expect(names.size).toBe(p1.count);
  });

  it('a page-number search without an item path or a page size: page 2 holds other items, and the pages end', async () => {
    const m = (await compileText(SPEC)).mockModel as OpenApiMockModel;
    const store = new MockStore();
    const get = async (page: number) => (await handleMockRequest(m, store, 'ns', { method: 'GET', path: `/companies?name=x&page=${page}` })).body as Body;
    const p1 = await get(1);
    const p2 = await get(2);
    expect(p1.companies.length).toBeGreaterThan(0);
    expect(p2.companies).not.toEqual(p1.companies);
    expect(p1.totalResults).toBeGreaterThan(p1.companies.length);
    let seen = 0;
    let page = 1;
    for (; page < 100; page++) {
      const b = await get(page);
      if (!b.companies.length) break;
      seen += b.companies.length;
    }
    expect(page).toBeLessThan(100);
    expect(seen).toBe(p1.totalResults);
  });

  it('data version 1 stays frozen: an unresourced search answers one generated page', async () => {
    const m = (await compileText(SPEC)).mockModel as OpenApiMockModel;
    const store = new MockStore();
    const a = await handleMockRequest(m, store, 'env:dv1', { method: 'GET', path: '/companies?page=1' });
    const b = await handleMockRequest(m, store, 'env:dv1', { method: 'GET', path: '/companies?page=2' });
    expect(b.body).toEqual(a.body);
  });
});
