import { describe, expect, it } from 'vitest';
import { sampleRegex, seededFaker, zoneOffsetSeconds } from './mock/generate.js';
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

/** A forecast API: the response repeats the location and time zone asked for, with an hourly table of parallel arrays. */
const FORECAST = `
openapi: 3.0.3
info: { title: Forecast, version: '1' }
servers: [{ url: https://api.example.test }]
paths:
  /v1/forecast:
    get:
      operationId: getForecast
      parameters:
        - { name: latitude, in: query, required: true, schema: { type: number } }
        - { name: longitude, in: query, required: true, schema: { type: number } }
        - { name: hourly, in: query, schema: { type: array, items: { type: string } } }
        - { name: forecast_days, in: query, schema: { type: integer } }
        - { name: timezone, in: query, schema: { type: string } }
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
                  generationtime_ms: { type: number }
                  utc_offset_seconds: { type: integer }
                  timezone: { type: string }
                  timezone_abbreviation: { type: string }
                  hourly:
                    type: object
                    properties:
                      time: { type: array, items: { type: string } }
                      temperature_2m: { type: array, items: { type: number } }
                      relative_humidity_2m: { type: array, items: { type: number } }
                      precipitation_probability: { type: array, items: { type: integer } }
                  hourly_units:
                    type: object
                    properties:
                      time: { type: string }
                      temperature_2m: { type: string }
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

describe('a generated response agrees with itself and with the request (N-7)', () => {
  const ASKED = '/v1/forecast?latitude=60.17&longitude=24.94&hourly=temperature_2m&forecast_days=1&timezone=Europe/Helsinki';

  it('echoes the location and time zone asked for; the abbreviation and offset are that zone\'s', async () => {
    const r = await compileText(FORECAST);
    for (let seed = 1; seed <= 6; seed++) {
      const b = (await get(r, new MockStore({ seed }), ASKED)).body as Obj;
      expect(b).toMatchObject({ latitude: 60.17, longitude: 24.94, timezone: 'Europe/Helsinki', timezone_abbreviation: 'EET', utc_offset_seconds: 7200 });
    }
  });

  it('a generated time zone, abbreviation and offset agree; a value that is no zone is not echoed', async () => {
    const r = await compileText(FORECAST);
    for (let seed = 1; seed <= 8; seed++) {
      for (const path of ['/v1/forecast?latitude=1&longitude=2', '/v1/forecast?latitude=1&longitude=2&timezone=auto']) {
        const b = (await get(r, new MockStore({ seed }), path)).body as Obj;
        expect(b.timezone).not.toBe('auto');
        expect(b.utc_offset_seconds, `${b.timezone} ${seed}`).toBe(zoneOffsetSeconds(b.timezone as string));
        expect(b.timezone_abbreviation).toMatch(/^[A-Z]{3,4}$/);
      }
    }
    expect(zoneOffsetSeconds('Asia/Kolkata')).toBe(19800);
    expect(zoneOffsetSeconds('auto')).toBeNull();
  });

  it('the parallel arrays of one object have one length', async () => {
    const r = await compileText(FORECAST);
    for (let seed = 1; seed <= 12; seed++) {
      const h = ((await get(r, new MockStore({ seed }), ASKED)).body as Obj).hourly as Record<string, unknown[]>;
      const lengths = new Set(Object.values(h).map((a) => a.length));
      expect(lengths.size, JSON.stringify(h)).toBe(1);
    }
  });

  it('mock data version 1 stays as it was (suites frozen on it)', async () => {
    const r = await compileText(FORECAST);
    const v1 = (await handleMockRequest(r.mockModel!, new MockStore({ seed: 3 }), 'eval:run:dv1:1', { method: 'GET', path: ASKED })).body as Obj;
    expect(v1.latitude).not.toBe(60.17);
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

describe('GraphQL mock: a stable dataset; filters narrow it (P2, N-5)', () => {
  const SDL = `
    type Query { teams(filter: TeamFilter, first: Int, after: String, orderBy: String): TeamConnection!, team(id: String!): Team!, issues(first: Int, filter: IssueFilter): IssueConnection! }
    input StringComparator { eq: String, eqIgnoreCase: String, in: [String!], neq: String, contains: String }
    input NumberComparator { eq: Float, gt: Float, lte: Float }
    input NameFilter { name: StringComparator }
    input TeamFilter { id: StringComparator, key: StringComparator, name: StringComparator, state: NameFilter, and: [TeamFilter!], or: [TeamFilter!] }
    input IssueFilter { priority: NumberComparator, team: TeamFilter }
    type State { id: ID!, name: String! }
    type Team { id: ID!, key: String!, name: String!, state: State, createdAt: String! }
    type Issue { id: ID!, title: String!, priority: Float!, team: Team! }
    type TeamEdge { node: Team!, cursor: String! }
    type IssueEdge { node: Issue!, cursor: String! }
    type PageInfo { hasNextPage: Boolean!, hasPreviousPage: Boolean!, endCursor: String, startCursor: String }
    type TeamConnection { nodes: [Team!]!, edges: [TeamEdge!]!, pageInfo: PageInfo! }
    type IssueConnection { nodes: [Issue!]!, edges: [IssueEdge!]!, pageInfo: PageInfo! }
  `;
  type Team = { id: string; key: string; name: string; state: { name: string }; createdAt: string };
  const gql = async (query: string, store = new MockStore()) => {
    const r = await compileText(SDL);
    return (await handleMockRequest(r.mockModel!, store, 'ns', { method: 'POST', path: '/graphql', body: { query } })).body as { data: Record<string, any>; errors?: Array<{ message: string }> };
  };
  const teams = async (args: string, fields = 'id key name state { name } createdAt') => ((await gql(`{ teams(${args}) { nodes { ${fields} } pageInfo { hasNextPage } } }`)).data.teams as { nodes: Team[]; pageInfo: { hasNextPage: boolean } });

  it('a list holds the same items whatever the page size or the fields selected', async () => {
    const all = await teams('first: 12');
    expect(all.nodes).toHaveLength(12);
    expect(all.pageInfo.hasNextPage).toBe(false);
    expect(new Set(all.nodes.map((t) => t.id)).size).toBe(12);
    const three = await teams('first: 3', 'name id');
    expect(three.nodes).toEqual(all.nodes.slice(0, 3).map((t) => ({ name: t.name, id: t.id })));
    expect((await teams('first: 3, after: "2"')).nodes).toEqual(all.nodes.slice(3, 6));
  });

  it('a fetch by id returns the listed object; an unknown id is not found', async () => {
    const all = await teams('first: 12');
    const t = all.nodes[7]!;
    expect((await gql(`{ team(id: "${t.id}") { id key name state { name } createdAt } }`)).data.team).toEqual(t);
    const missing = await gql('{ team(id: "nope") { id } }');
    expect(missing.errors?.[0]?.message).toMatch(/not found/i);
  });

  it('a filter narrows the list to the items that match; it never stamps its values on other items', async () => {
    const all = (await teams('first: 12')).nodes;
    const byKey = await teams(`filter: {key: {eq: "${all[4]!.key}"}}`);
    expect(byKey.nodes.map((t) => t.id)).toContain(all[4]!.id);
    for (const n of byKey.nodes) expect(n.key.toLowerCase()).toBe(all[4]!.key.toLowerCase());
    expect((await teams('filter: {name: {eq: "No Such Team Name"}}')).nodes).toEqual([]);
    // nested, under `and`, `or`, `in` and `neq`
    const s = all[2]!.state.name;
    const nested = await teams(`first: 12, filter: {and: [{state: {name: {eqIgnoreCase: "${s.toUpperCase()}"}}}, {name: {neq: "No Such Team Name"}}]}`);
    expect(nested.nodes.map((t) => t.id)).toEqual(all.filter((t) => t.state.name === s).map((t) => t.id));
    const either = await teams(`first: 12, filter: {or: [{key: {eq: "${all[0]!.key}"}}, {key: {in: ["${all[9]!.key}"]}}]}`);
    expect(either.nodes.map((t) => t.id)).toEqual(expect.arrayContaining([all[0]!.id, all[9]!.id]));
    expect(either.nodes.length).toBeLessThan(12);
  });

  it('a nested object is one of its type\'s entities, fetchable by its id; a relation filter follows it', async () => {
    const issues = (await gql('{ issues(first: 12) { nodes { id priority team { id name } } } }')).data.issues.nodes as Array<{ id: string; priority: number; team: { id: string; name: string } }>;
    const team = issues[0]!.team;
    expect((await gql(`{ team(id: "${team.id}") { id name } }`)).data.team).toEqual(team);
    const ofTeam = (await gql(`{ issues(first: 12, filter: {team: {id: {eq: "${team.id}"}}}) { nodes { id team { id } } } }`)).data.issues.nodes as Array<{ id: string; team: { id: string } }>;
    expect(ofTeam.map((i) => i.id)).toEqual(issues.filter((i) => i.team.id === team.id).map((i) => i.id));
    const high = (await gql('{ issues(first: 12, filter: {priority: {gt: 500}}) { nodes { priority } } }')).data.issues.nodes as Array<{ priority: number }>;
    expect(high.length).toBe(issues.filter((i) => i.priority > 500).length);
  });

  it('orderBy sorts the list (a date field newest first)', async () => {
    const sorted = (await teams('first: 12, orderBy: "createdAt"')).nodes.map((t) => t.createdAt);
    expect(sorted).toEqual([...sorted].sort().reverse());
  });

  it('another namespace seed holds another dataset', async () => {
    const a = (await gql('{ teams(first: 3) { nodes { id } } }', new MockStore({ seed: 1 }))).data.teams.nodes;
    const b = (await gql('{ teams(first: 3) { nodes { id } } }', new MockStore({ seed: 2 }))).data.teams.nodes;
    expect(a).not.toEqual(b);
  });
});

describe('GraphQL mock: `where`, `orderBy` and skip/take/last (Prisma style, P4b)', () => {
  const SDL = `
    type Query { stations(where: StationWhere, orderBy: [StationOrderBy!], skip: Int, take: Int): [Station!]!, station(where: StationWhere!): Station }
    enum OrderDirection { ASCENDING DESCENDING }
    input StringFilter { equals: String, in: [String!], contains: String, startsWith: String }
    input BooleanFilter { equals: Boolean }
    input StationWhere { shortCode: StringFilter, name: StringFilter, passengerTraffic: BooleanFilter, AND: [StationWhere!], OR: [StationWhere!], NOT: StationWhere }
    input StationOrderBy { name: OrderDirection, shortCode: OrderDirection }
    type Station { shortCode: String!, name: String!, passengerTraffic: Boolean! }
  `;
  type Station = { shortCode: string; name: string; passengerTraffic: boolean };
  const stations = async (args: string): Promise<Station[]> => {
    const r = await compileText(SDL);
    const q = `{ stations${args ? `(${args})` : ''} { shortCode name passengerTraffic } }`;
    return ((await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query: q } })).body as { data: { stations: Station[] } }).data.stations;
  };

  it('where narrows (equals, a boolean, NOT, OR); orderBy sorts; skip/take page the result', async () => {
    const all = await stations('');
    expect(all).toHaveLength(12);
    const tpe = all[5]!.shortCode;
    expect(await stations(`where: {shortCode: {equals: "${tpe}"}}, take: 3`)).toEqual(all.filter((s) => s.shortCode === tpe).slice(0, 3));
    const passenger = await stations('where: {passengerTraffic: {equals: true}}, take: 20');
    expect(passenger).toEqual(all.filter((s) => s.passengerTraffic));
    expect(await stations('where: {NOT: {passengerTraffic: {equals: true}}}')).toEqual(all.filter((s) => !s.passengerTraffic));
    expect((await stations(`where: {OR: [{shortCode: {equals: "${all[0]!.shortCode}"}}, {shortCode: {equals: "${all[1]!.shortCode}"}}]}`)).length).toBeGreaterThanOrEqual(2);
    const byName = [...all].sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0));
    expect((await stations('orderBy: [{name: ASCENDING}], take: 12')).map((s) => s.name)).toEqual(byName.map((s) => s.name));
    expect((await stations('orderBy: [{name: DESCENDING}], skip: 2, take: 3')).map((s) => s.name)).toEqual([...byName].reverse().slice(2, 5).map((s) => s.name));
  });

  it('a lookup by `where` returns the matching station', async () => {
    const all = await stations('');
    const r = await compileText(SDL);
    const one = (await handleMockRequest(r.mockModel!, new MockStore(), 'ns', { method: 'POST', path: '/graphql', body: { query: `{ station(where: {shortCode: {equals: "${all[3]!.shortCode}"}}) { shortCode name passengerTraffic } }` } })).body as { data: { station: Station } };
    expect(one.data.station).toEqual(all.find((s) => s.shortCode === all[3]!.shortCode));
  });
});

describe('mock: an API that wraps each object in {data} (Asana style, P4)', () => {
  const task = { type: 'object', properties: { gid: { type: 'string', examples: ['12345'] }, resource_type: { type: 'string', examples: ['task'] }, name: { type: 'string', examples: ['Buy catnip'] }, completed: { type: 'boolean' } } };
  const compact = { type: 'object', properties: { gid: { type: 'string', examples: ['12345'] }, name: { type: 'string' } } };
  const ok = (schema: unknown, status = '200') => ({ [status]: { description: 'ok', content: { 'application/json': { schema } } } });
  const list = { type: 'object', properties: { data: { type: 'array', items: compact }, next_page: { type: 'object', nullable: true, properties: { offset: { type: 'string' }, path: { type: 'string' }, uri: { type: 'string' } } } } };
  const SPEC = JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Tasks', version: '1' },
    paths: {
      '/tasks': {
        get: { operationId: 'getTasks', parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }, { name: 'offset', in: 'query', schema: { type: 'string' } }], responses: ok(list) },
        post: { operationId: 'createTask', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { data: task } } } } }, responses: ok({ type: 'object', properties: { data: task } }, '201') },
      },
      '/tasks/{task_gid}': { get: { operationId: 'getTask', parameters: [{ name: 'task_gid', in: 'path', required: true, schema: { type: 'string' } }], responses: ok({ type: 'object', properties: { data: task } }) } },
      '/projects/{project_gid}/tasks': { get: { operationId: 'getTasksForProject', parameters: [{ name: 'project_gid', in: 'path', required: true, schema: { type: 'string' } }, { name: 'limit', in: 'query', schema: { type: 'integer' } }], responses: ok(list) } },
    },
  });
  const call = async (r: Awaited<ReturnType<typeof compileText>>, store: MockStore, method: string, path: string, body?: unknown) => (await handleMockRequest(r.mockModel!, store, 'env', { method, path, ...(body ? { body } : {}) })).body as Obj;

  it('the ids a list shows can be fetched, and list items are the items, not the single-object envelope', async () => {
    const r = await compileText(SPEC);
    const store = new MockStore();
    const page = (await call(r, store, 'GET', '/tasks?limit=2')).data as Obj[];
    expect(page).toHaveLength(2);
    for (const it of page) {
      expect(it.data).toBeUndefined();
      expect(typeof it.name).toBe('string');
      const one = await call(r, store, 'GET', `/tasks/${String(it.gid)}`);
      expect((one.data as Obj).gid).toBe(it.gid);
      expect((one.data as Obj).name).toBe(it.name);
    }
    expect(new Set(page.map((x) => x.gid)).size).toBe(2);
    // a list of the same resource under another path shows fetchable ids too
    const scoped = (await call(r, store, 'GET', '/projects/9001/tasks?limit=3')).data as Obj[];
    for (const it of scoped) expect(((await call(r, store, 'GET', `/tasks/${String(it.gid)}`)).data as Obj).gid).toBe(it.gid);
  });

  it('a create takes the {data} body and returns {data}; the new id is fetchable', async () => {
    const r = await compileText(SPEC);
    const store = new MockStore();
    const made = (await call(r, store, 'POST', '/tasks', { data: { name: 'Write the report' } })).data as Obj;
    expect(made.name).toBe('Write the report');
    expect(((await call(r, store, 'GET', `/tasks/${String(made.gid)}`)).data as Obj).name).toBe('Write the report');
  });
});

describe('mock: a cursor list of scalars (Slack conversations.members) issues real cursors and ends with "" (P5)', () => {
  const SPEC = JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Slack', version: '1' },
    paths: {
      '/conversations.members': {
        get: {
          operationId: 'conversations_members',
          parameters: [{ name: 'channel', in: 'query', schema: { type: 'string' } }, { name: 'cursor', in: 'query', schema: { type: 'string' } }, { name: 'limit', in: 'query', schema: { type: 'integer' } }],
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required: ['ok', 'members', 'response_metadata'], properties: { ok: { type: 'boolean', enum: [true] }, members: { type: 'array', items: { type: 'string', pattern: '^[UW][A-Z0-9]{2,}$' } }, response_metadata: { type: 'object', required: ['next_cursor'], properties: { next_cursor: { type: 'string' } } } } } } } } },
        },
      },
    },
  });

  it('pages walk to the end: every member once, then next_cursor ""', async () => {
    const r = await compileText(SPEC);
    const store = new MockStore();
    const seen: string[] = [];
    const cursors: string[] = [];
    let cursor = '';
    for (let i = 0; i < 20; i++) {
      const b = (await get(r, store, `/conversations.members?channel=C1&limit=20${cursor ? `&cursor=${cursor}` : ''}`)).body as { members: string[]; response_metadata: { next_cursor: string } };
      seen.push(...b.members);
      cursor = b.response_metadata.next_cursor;
      if (!cursor) break;
      cursors.push(cursor);
    }
    expect(cursor).toBe('');
    expect(new Set(cursors).size).toBe(cursors.length);
    expect(seen.length).toBeGreaterThan(20);
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe('mock: a declared query filter named like an item field narrows a search list (business-registry style, P6)', () => {
  const SPEC = JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Registry', version: '1' },
    paths: {
      '/companies': {
        get: {
          operationId: 'get_companies',
          parameters: [{ name: 'name', in: 'query', schema: { type: 'string' } }, { name: 'businessId', in: 'query', schema: { type: 'string' } }, { name: 'page', in: 'query', schema: { type: 'integer' } }],
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['totalResults', 'companies'],
                    properties: {
                      totalResults: { type: 'integer' },
                      companies: {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['businessId'],
                          properties: {
                            businessId: { type: 'object', description: 'Business ID, for example 0116297-6', required: ['value'], properties: { value: { type: 'string', minLength: 9, maxLength: 9 }, source: { type: 'string' } } },
                            website: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  it('ids follow the described example, and filtering by one returns that company only', async () => {
    const r = await compileText(SPEC);
    const store = new MockStore();
    const all = (await get(r, store, '/companies')).body as { totalResults: number; companies: Array<{ businessId: { value: string } }> };
    expect(all.companies.length).toBeGreaterThan(1);
    for (const c of all.companies) expect(c.businessId.value).toMatch(/^\d{7}-\d$/);
    const id = all.companies[1]!.businessId.value;
    const one = (await get(r, store, `/companies?businessId=${id}`)).body as typeof all;
    expect(one.companies.map((c) => c.businessId.value)).toEqual([id]);
    expect(one.totalResults).toBe(1);
    expect(((await get(r, store, '/companies?businessId=0000000-0')).body as typeof all).companies).toEqual([]);
  });
});

describe('mock: Twilio-style lists under /Accounts/{AccountSid} (P8)', () => {
  const MSG = {
    type: 'object',
    properties: {
      sid: { type: 'string', minLength: 34, maxLength: 34, pattern: '^(SM|MM)[0-9a-fA-F]{32}$' },
      account_sid: { type: 'string', minLength: 34, maxLength: 34, pattern: '^AC[0-9a-fA-F]{32}$' },
      date_sent: { type: ['string', 'null'], format: 'date-time-rfc-2822' },
      date_updated: { type: ['string', 'null'], description: 'The RFC 2822 timestamp of the last update.' },
      price: { type: ['string', 'null'], description: 'The amount billed.' },
    },
  };
  const PAGE = { end: { type: 'integer' }, first_page_uri: { type: 'string', format: 'uri' }, next_page_uri: { type: 'string', format: 'uri', nullable: true }, page: { type: 'integer' }, page_size: { type: 'integer' }, previous_page_uri: { type: 'string', format: 'uri', nullable: true }, start: { type: 'integer' }, uri: { type: 'string', format: 'uri' } };
  const acct = { name: 'AccountSid', in: 'path', required: true, schema: { type: 'string' } };
  const SPEC = JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Messaging', version: '1' },
    paths: {
      '/2010-04-01/Accounts/{AccountSid}/Messages.json': {
        get: {
          operationId: 'ListMessage',
          parameters: [acct, { name: 'PageSize', in: 'query', schema: { type: 'integer' } }, { name: 'Page', in: 'query', schema: { type: 'integer' } }, { name: 'PageToken', in: 'query', schema: { type: 'string' } }],
          responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { messages: { type: 'array', items: MSG }, ...PAGE } } } } } },
        },
      },
      '/2010-04-01/Accounts/{AccountSid}/Messages/{Sid}.json': {
        get: { operationId: 'FetchMessage', parameters: [acct, { name: 'Sid', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: 'ok', content: { 'application/json': { schema: MSG } } } } },
      },
    },
  });
  const ACCT = `AC${'0'.repeat(31)}7`;

  it("items take the path's account, dates are RFC 2822, prices are decimals", async () => {
    const r = await compileText(SPEC);
    const b = (await get(r, new MockStore(), `/2010-04-01/Accounts/${ACCT}/Messages.json?PageSize=3`)).body as { messages: Array<Record<string, string>> };
    expect(b.messages).toHaveLength(3);
    for (const m of b.messages) {
      expect(m.account_sid).toBe(ACCT);
      expect(m.date_sent).toMatch(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} \+0000$/);
      expect(m.date_updated).toMatch(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} \+0000$/);
      expect(m.price).toMatch(/^-?\d+\.\d+$/);
    }
  });

  it('page metadata describes the request (pages count from 0), and next_page_uri walks to the end', async () => {
    const r = await compileText(SPEC);
    const store = new MockStore();
    const path = `/2010-04-01/Accounts/${ACCT}/Messages.json`;
    const b = (await get(r, store, `${path}?PageSize=5&Page=1`)).body as Record<string, unknown> & { messages: unknown[] };
    expect(b).toMatchObject({ page: 1, page_size: 5, start: 5, end: 9, uri: `${path}?PageSize=5&Page=1`, first_page_uri: `${path}?PageSize=5&Page=0`, previous_page_uri: `${path}?PageSize=5&Page=0` });
    const first = (await get(r, store, `${path}?PageSize=5`)).body as { messages: Array<{ sid: string }> };
    expect((b.messages as Array<{ sid: string }>)[0]!.sid).not.toBe(first.messages[0]!.sid);
    let next = (await get(r, store, `${path}?PageSize=5`)).body as { next_page_uri: string | null; previous_page_uri: string | null; messages: Array<{ sid: string }> };
    expect(next.previous_page_uri).toBeNull();
    const sids = next.messages.map((m) => m.sid);
    for (let i = 0; i < 20 && next.next_page_uri; i++) {
      next = (await get(r, store, next.next_page_uri)).body as typeof next;
      sids.push(...next.messages.map((m) => m.sid));
    }
    expect(next.next_page_uri).toBeNull();
    expect(new Set(sids).size).toBe(sids.length);
    expect(sids.length).toBeGreaterThanOrEqual(10);
  });
});
