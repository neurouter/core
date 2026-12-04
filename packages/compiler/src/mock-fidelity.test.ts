import { describe, expect, it } from 'vitest';
import { sampleRegex, seededFaker } from './mock/generate.js';
import { handleMockRequest } from './mock/handler.js';
import { MockStore } from './mock/store.js';
import { compileText } from './test/fixtures.js';

type Obj = Record<string, unknown>;
const get = async (r: Awaited<ReturnType<typeof compileText>>, store: MockStore, path: string) => handleMockRequest(r.mockModel!, store, 'env', { method: 'GET', path });

/** A messaging API whose ids are a prefix alternative and 32 hex digits, on the list's items and the fetch's path. */
const MESSAGING = `
openapi: 3.0.3
info: { title: Messaging, version: '1' }
servers: [{ url: https://api.example.test }]
paths:
  /Accounts/{AccountSid}/Messages.json:
    get:
      operationId: listMessage
      parameters:
        - { name: AccountSid, in: path, required: true, schema: { type: string, pattern: '^AC[0-9a-fA-F]{32}$' } }
        - { name: PageSize, in: query, schema: { type: integer } }
      responses:
        '200': { description: ok, content: { application/json: { schema: { type: object, properties: { messages: { type: array, items: { $ref: '#/components/schemas/Message' } } } } } } }
  /Accounts/{AccountSid}/Messages/{Sid}.json:
    get:
      operationId: fetchMessage
      parameters:
        - { name: AccountSid, in: path, required: true, schema: { type: string, pattern: '^AC[0-9a-fA-F]{32}$' } }
        - { name: Sid, in: path, required: true, schema: { type: string, pattern: '^(SM|MM)[0-9a-fA-F]{32}$' } }
      responses:
        '200': { description: ok, content: { application/json: { schema: { $ref: '#/components/schemas/Message' } } } }
components:
  schemas:
    Message:
      type: object
      properties:
        sid: { type: string, minLength: 34, maxLength: 34, pattern: '^(SM|MM)[0-9a-fA-F]{32}$' }
        body: { type: string }
`;

/** Payments: charges reference a customer by id (a string, or the expanded object). */
const PAYMENTS = `
openapi: 3.0.3
info: { title: Payments, version: '1' }
servers: [{ url: https://api.example.test }]
paths:
  /v1/customers:
    get:
      operationId: listCustomers
      responses: { '200': { description: ok, content: { application/json: { schema: { type: object, properties: { data: { type: array, items: { $ref: '#/components/schemas/customer' } } } } } } } }
  /v1/customers/{customer}:
    get:
      operationId: getCustomer
      parameters: [{ name: customer, in: path, required: true, schema: { type: string, maxLength: 5000 } }]
      responses: { '200': { description: ok, content: { application/json: { schema: { $ref: '#/components/schemas/customer' } } } } }
  /v1/charges:
    get:
      operationId: listCharges
      parameters:
        - { name: limit, in: query, schema: { type: integer } }
        - { name: expand, in: query, style: deepObject, explode: true, schema: { type: array, items: { type: string } } }
      responses: { '200': { description: ok, content: { application/json: { schema: { type: object, properties: { data: { type: array, items: { $ref: '#/components/schemas/charge' } }, has_more: { type: boolean } } } } } } }
  /v1/charges/{charge}:
    get:
      operationId: getCharge
      parameters:
        - { name: charge, in: path, required: true, schema: { type: string, maxLength: 5000 } }
        - { name: expand, in: query, style: deepObject, explode: true, schema: { type: array, items: { type: string } } }
      responses: { '200': { description: ok, content: { application/json: { schema: { $ref: '#/components/schemas/charge' } } } } }
components:
  schemas:
    customer:
      type: object
      properties:
        id: { type: string, maxLength: 5000 }
        email: { type: string }
    charge:
      type: object
      properties:
        id: { type: string, maxLength: 5000 }
        amount: { type: integer }
        customer:
          nullable: true
          anyOf:
            - { type: string, maxLength: 5000 }
            - { $ref: '#/components/schemas/customer' }
`;

/** A weather forecast without ranges on its coordinates, and one field with a range of its own. */
const WEATHER = `
openapi: 3.0.3
info: { title: Weather, version: '1' }
servers: [{ url: https://api.example.test }]
paths:
  /v1/forecast:
    get:
      operationId: forecast
      parameters: [{ name: latitude, in: query, required: true, schema: { type: number } }]
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  latitude: { type: number }
                  longitude: { type: number }
                  elevation: { type: number }
                  utc_offset_seconds: { type: integer }
                  timezone: { type: string }
                  timezone_abbreviation: { type: string }
                  hourly:
                    type: object
                    properties:
                      time: { type: array, items: { type: string } }
                      temperature_2m: { type: array, items: { type: number } }
                      precipitation_probability: { type: array, items: { type: number } }
                      relative_humidity_2m: { type: array, items: { type: number } }
                  station_latitude: { type: number, minimum: 60, maximum: 61 }
`;

/** A record search with a field selection and string ids without a pattern. */
const SEARCH = `
openapi: 3.0.3
info: { title: Records, version: '1' }
servers: [{ url: https://api.example.test }]
paths:
  /search:
    get:
      operationId: search
      parameters:
        - { name: lookfor, in: query, schema: { type: string } }
        - { name: 'field[]', in: query, style: form, explode: true, schema: { type: array, items: { type: string } } }
        - { name: page, in: query, schema: { type: integer } }
        - { name: limit, in: query, schema: { type: integer, maximum: 100 } }
      responses:
        '200':
          description: ok
          content:
            application/json:
              schema:
                type: object
                properties:
                  resultCount: { type: integer }
                  records: { type: array, items: { $ref: '#/components/schemas/Record' } }
components:
  schemas:
    Record:
      type: object
      properties:
        id: { type: string }
        title: { type: string }
        year: { type: string }
        buildings: { type: array, items: { type: string } }
        formats: { type: array, items: { type: string } }
        languages: { type: array, items: { type: string } }
        subjects: { type: array, items: { type: string } }
`;

describe('mock ids meet the id pattern of every resource (P1b-05)', () => {
  it('generates strings for patterns with alternation and groups', () => {
    const f = seededFaker(7);
    for (const p of ['^(SM|MM)[0-9a-fA-F]{32}$', '^(?:ab|cd)-\\d{3,5}$', '^[A-Z][a-z]+(_[a-z]+)*$', '^[^/]+/[^/]+$', '^\\w{4}\\.x?$']) {
      const v = sampleRegex(p, f);
      expect(v, p).not.toBeNull();
      expect(new RegExp(p, 'u').test(v!), `${p} → ${v}`).toBe(true);
    }
    expect(sampleRegex('^(?=a)b$', f)).toBeNull();
    expect(sampleRegex('^(a)\\1$', f)).toBeNull();
  });

  it('a listed message has an `SM`/`MM` id that its fetch accepts and finds', async () => {
    const r = await compileText(MESSAGING);
    const store = new MockStore();
    const acc = `AC${'a'.repeat(32)}`;
    const list = await get(r, store, `/Accounts/${acc}/Messages.json?PageSize=5`);
    const sids = ((list.body as Obj).messages as Obj[]).map((m) => String(m.sid));
    expect(sids).toHaveLength(5);
    for (const sid of sids) expect(sid).toMatch(/^(SM|MM)[0-9a-fA-F]{32}$/);
    const one = await get(r, store, `/Accounts/${acc}/Messages/${sids[0]}.json`);
    expect(one.status).toBe(200);
    expect((one.body as Obj).sid).toBe(sids[0]);
  });
});

describe('references point at items that exist (N-4)', () => {
  it("a charge's customer is a seeded customer: fetch and expand find it", async () => {
    const r = await compileText(PAYMENTS);
    const store = new MockStore();
    const charges = ((await get(r, store, '/v1/charges?limit=10')).body as Obj).data as Obj[];
    expect(charges.length).toBeGreaterThan(0);
    for (const c of charges) {
      expect(typeof c.customer).toBe('string');
      const cust = await get(r, store, `/v1/customers/${c.customer as string}`);
      expect(cust.status, String(c.customer)).toBe(200);
    }
    const expanded = await get(r, store, `/v1/charges/${charges[0]!.id as string}?expand[]=customer`);
    expect((expanded.body as Obj).customer).toMatchObject({ id: charges[0]!.customer });
    const listed = ((await get(r, store, '/v1/charges?limit=2&expand[]=data.customer')).body as Obj).data as Obj[];
    for (const c of listed) expect(typeof c.customer).toBe('object');
  });
});

describe('generated values stay in range and in the obvious format (Open-Meteo)', () => {
  it('coordinates, offsets, time zones, times and percentages are plausible; a schema range wins', async () => {
    const r = await compileText(WEATHER);
    for (let i = 0; i < 5; i++) {
      const b = (await get(r, new MockStore({ seed: i + 1 }), '/v1/forecast?latitude=60')).body as Obj;
      expect(Math.abs(b.latitude as number)).toBeLessThanOrEqual(90);
      expect(Math.abs(b.longitude as number)).toBeLessThanOrEqual(180);
      expect(Math.abs((b.utc_offset_seconds as number) % 3600)).toBe(0);
      expect(b.timezone).toMatch(/^([A-Z][a-z]+\/[A-Za-z_]+|UTC)$/);
      expect(b.timezone_abbreviation).toMatch(/^[A-Z]{3,4}$/);
      expect(b.station_latitude as number).toBeGreaterThanOrEqual(60);
      expect(b.station_latitude as number).toBeLessThanOrEqual(61);
      const h = b.hourly as Record<string, unknown[]>;
      for (const t of h.time!) expect(Number.isNaN(Date.parse(String(t))), String(t)).toBe(false);
      for (const v of [...h.precipitation_probability!, ...h.relative_humidity_2m!]) expect(v as number).toBeLessThanOrEqual(100);
      for (const v of h.temperature_2m!) expect(Math.abs(v as number)).toBeLessThanOrEqual(60);
    }
  });
});

describe('stateless lists: field selection and distinct ids (N-5)', () => {
  it('`field[]` keeps only the selected fields of each record', async () => {
    const r = await compileText(SEARCH);
    const b = (await get(r, new MockStore(), '/search?lookfor=x&limit=5&field[]=id&field[]=title')).body as Obj;
    const recs = b.records as Obj[];
    expect(recs).toHaveLength(5);
    for (const rec of recs) expect(Object.keys(rec).sort()).toEqual(['id', 'title']);
    // a name the record does not have leaves the response whole
    const whole = ((await get(r, new MockStore(), '/search?lookfor=x&limit=5&field[]=nope')).body as Obj).records as Obj[];
    expect(Object.keys(whole[0]!).length).toBeGreaterThan(2);
  });

  it('the 50 records of a search have 50 different ids', async () => {
    const r = await compileText(SEARCH);
    for (let seed = 1; seed <= 4; seed++) {
      const recs = ((await get(r, new MockStore({ seed }), '/search?lookfor=x&limit=100')).body as Obj).records as Obj[];
      expect(recs).toHaveLength(50);
      expect(new Set(recs.map((x) => x.id)).size).toBe(50);
    }
  });
});

describe('GraphQL mock: a root list honours its filter (N-5)', () => {
  const SDL = `
    type Query { teams(filter: TeamFilter, first: Int, after: String): TeamConnection! }
    input StringComparator { eq: String, eqIgnoreCase: String, in: [String!] }
    input NameFilter { name: StringComparator }
    input TeamFilter { key: StringComparator, name: StringComparator, state: NameFilter, and: [TeamFilter!] }
    type State { id: ID!, name: String! }
    type Team { id: ID!, key: String!, name: String!, state: State }
    type TeamEdge { node: Team!, cursor: String! }
    type PageInfo { hasNextPage: Boolean!, hasPreviousPage: Boolean!, endCursor: String, startCursor: String }
    type TeamConnection { nodes: [Team!]!, edges: [TeamEdge!]!, pageInfo: PageInfo! }
  `;
  const run = async (query: string) => {
    const r = await compileText(SDL);
    const res = await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query } });
    return (res.body as { data: { teams: { nodes: Obj[]; pageInfo: Obj } } }).data.teams;
  };

  it('a filter on the key answers that one team', async () => {
    const t = await run('{ teams(filter: {key: {eq: "ENG"}}) { nodes { key name } pageInfo { hasNextPage } } }');
    expect(t.nodes).toHaveLength(1);
    expect(t.nodes[0]!.key).toBe('ENG');
    expect(t.pageInfo.hasNextPage).toBe(false);
  });

  it('a filter on another field (also nested, also under `and`) gives every item that value', async () => {
    const t = await run('{ teams(filter: {and: [{name: {eqIgnoreCase: "Platform"}}, {state: {name: {eq: "Active"}}}]}) { nodes { name state { name } } } }');
    expect(t.nodes.length).toBeGreaterThan(1);
    for (const n of t.nodes) expect(n).toMatchObject({ name: 'Platform', state: { name: 'Active' } });
  });
});
