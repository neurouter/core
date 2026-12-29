import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchema, graphql } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const V2 = { 'x-neurouter-contract': '2' };
type Env = Record<string, any>;

const PEOPLE = [
  { id: 1, name: 'Ada', personalId: 'P-001', address: { city: 'North', street: '1 Main St' } },
  { id: 2, name: 'Bo', personalId: 'P-002', address: { city: 'South', street: '2 Side St' } },
];

const person = { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, personalId: { type: 'string' }, address: { type: 'object', properties: { city: { type: 'string' }, street: { type: 'string' } } } } };
const ok = (schema: unknown) => ({ '200': { description: 'ok', content: { 'application/json': { schema } } } });
const SPEC = {
  openapi: '3.1.0',
  info: { title: 'People', version: '1.0.0' },
  paths: {
    '/people': { get: { operationId: 'listPeople', summary: 'List people', responses: ok({ type: 'array', items: person }) } },
    '/people/{id}': { get: { operationId: 'getPerson', summary: 'Get a person', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: ok(person) } },
    '/staff': { get: { operationId: 'listStaff', summary: 'List staff', responses: ok({ type: 'array', items: person }) } },
  },
};

const TYPES = `type Query {
  "List people."
  people: [Person!]!
  "List staff."
  staff: [Person!]!
}
type Person { id: ID! name: String! personalId: String! address: Address }
type Address { city: String street: String }
`;

/**
 * Overlay response limits: `exclude`/`redact` apply a plain key to each item of a list; `response.strict` makes
 * `include` a ceiling for `fields`, `where`, scripts and the GraphQL document; GraphQL never selects excluded paths.
 */
describe('response limits: per-item exclude, strict include, GraphQL pruning', () => {
  let s: RunningServer;
  let rest: Server;
  let gql: Server;
  let dir: string;
  let hr: ReturnType<typeof rawMcp>;
  let directory: ReturnType<typeof rawMcp>;
  const queries: string[] = [];
  let restCalls = 0;

  beforeAll(async () => {
    rest = createServer((req, res) => {
      restCalls++;
      res.setHeader('content-type', 'application/json');
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname === '/api/people' || u.pathname === '/api/staff') return void res.end(JSON.stringify(PEOPLE));
      const m = /^\/api\/people\/(\d+)$/.exec(u.pathname);
      if (m) return void res.end(JSON.stringify(PEOPLE.find((p) => p.id === Number(m[1]))));
      res.statusCode = 404;
      res.end('{}');
    });
    const schema = buildSchema(TYPES);
    const rootValue = { people: () => PEOPLE, staff: () => PEOPLE };
    gql = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { query: string; variables?: Record<string, unknown> };
        queries.push(body.query);
        void graphql({ schema, source: body.query, rootValue, ...(body.variables ? { variableValues: body.variables } : {}) }).then((r) => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(r));
        });
      });
    });
    await Promise.all([rest, gql].map((x) => new Promise<void>((r) => x.listen(0, '127.0.0.1', () => r()))));
    const port = (x: Server) => (x.address() as { port: number }).port;
    dir = mkdtempSync(join(tmpdir(), 'nr-strict-'));
    writeFileSync(join(dir, 'people.json'), JSON.stringify(SPEC));
    writeFileSync(join(dir, 'schema.graphql'), TYPES);
    writeFileSync(
      join(dir, 'hr.overlay.yaml'),
      `overlay: 1
tools:
  operationId:listPeople:
    response: { include: [id, name, address.city], strict: true }
  operationId:getPerson:
    response: { include: [id, name], strict: true }
  operationId:listStaff:
    response: { include: [id, name], exclude: [personalId] }
`,
    );
    writeFileSync(
      join(dir, 'directory.overlay.yaml'),
      `overlay: 1
tools:
  graphql:Query.people:
    response: { include: [id, name, address], strict: true, exclude: [address.street] }
  graphql:Query.staff:
    response: { exclude: [personalId] }
`,
    );
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      [
        'version: 1',
        'settings: { codeMode: { enabled: true } }',
        'servers:',
        '  - slug: people',
        '    name: HR',
        `    spec: { path: ${JSON.stringify(join(dir, 'people.json'))} }`,
        `    overlay: ${JSON.stringify(join(dir, 'hr.overlay.yaml'))}`,
        '    exposure: { contract: 2, listFilters: true }',
        '    environments:',
        `      - { slug: live, kind: dev, baseUrl: "http://127.0.0.1:${port(rest)}/api", allowHttp: true, codeMode: true }`,
        '  - slug: directory',
        '    name: Directory',
        `    spec: { path: ${JSON.stringify(join(dir, 'schema.graphql'))}, format: graphql-sdl }`,
        `    overlay: ${JSON.stringify(join(dir, 'directory.overlay.yaml'))}`,
        '    exposure: { contract: 2 }',
        '    environments:',
        `      - { slug: live, kind: dev, baseUrl: "http://127.0.0.1:${port(gql)}/graphql", allowHttp: true, codeMode: true }`,
      ].join('\n'),
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    hr = rawMcp(`${s.url}/mcp/people/live`, await keyFor(s, 'people', 'live', ['tools:read', 'code:run']), { headers: V2 });
    await hr.initialize();
    directory = rawMcp(`${s.url}/mcp/directory/live`, await keyFor(s, 'directory', 'live', ['tools:read', 'code:run']), { headers: V2 });
    await directory.initialize();
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    rest?.close();
    gql?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (c: ReturnType<typeof rawMcp>, name: string, args: Record<string, unknown> = {}): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name);
  const items = (d: any): any[] => (Array.isArray(d) ? d : (Object.values(d).find(Array.isArray) as any[]));

  it('exclude with a plain key removes the field from every item of a list (no [] needed)', async () => {
    const r = await call(hr, 'list_staff', { fields: ['id', 'personalId', 'address.street'] });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    // not strict: fields reach past include, but never an excluded field
    expect(items(r.data)).toEqual([{ id: 1, address: { street: '1 Main St' } }, { id: 2, address: { street: '2 Side St' } }]);
    expect(JSON.stringify(r)).not.toContain('P-00');
  });

  it('strict: fields outside include are not returned, and the hint says the overlay limits them', async () => {
    const list = await call(hr, 'list_people', { fields: ['id', 'personalId', 'address.street'] });
    expect(list.ok, JSON.stringify(list.error)).toBe(true);
    expect(items(list.data)).toEqual([{ id: 1, address: {} }, { id: 2, address: {} }]);
    expect(list.hint).toContain("fields: personalId, address.street not available: the overlay limits this tool's items to id, name, address.city.");
    expect(JSON.stringify(list)).not.toMatch(/P-00|Main St/);
    const one = await call(hr, 'get_person', { id: 1, fields: ['personalId'] });
    expect(one.ok, JSON.stringify(one.error)).toBe(true);
    expect(one.data).toEqual({ id: 1, name: 'Ada' });
    expect(one.hint).toContain('fields: personalId not available: the overlay limits this tool to id, name; showing those.');
    // inside the ceiling, fields project as usual
    const city = await call(hr, 'list_people', { fields: ['address.city'] });
    expect(items(city.data)).toEqual([{ address: { city: 'North' } }, { address: { city: 'South' } }]);
    expect(city.hint ?? '').not.toContain('not available');
  });

  it('strict: tools/list says the include fields are the only ones', async () => {
    const tools = await hr.list();
    const fieldsOf = (n: string) => ((tools.find((t) => t.name === n)!.inputSchema as any).properties.fields.description as string);
    expect(fieldsOf('list_people')).toContain('Only these are available: id, name, address.city.');
    expect(fieldsOf('list_staff')).toContain('Default: id, name.');
  });

  it('strict: where on a field outside include is refused; inside it filters', async () => {
    const r = await call(hr, 'list_people', { where: { personalId: 'P-001' } });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe('invalid_args');
    expect(r.error.message).toContain('where: personalId is outside the fields the overlay allows for list_people (id, name, address.city)');
    expect(r.data).toBeNull();
    const fine = await call(hr, 'list_people', { where: { 'address.city': 'South' } });
    expect(fine.ok, JSON.stringify(fine.error)).toBe(true);
    expect(items(fine.data)).toEqual([{ id: 2, name: 'Bo', address: { city: 'South' } }]);
    // decided from the overlay alone, before the API is called: a hidden field no item has is refused the same way
    // (no side channel on whether items have a value there)
    const before = restCalls;
    const absent = await call(hr, 'list_people', { where: { nickname: 'x' } });
    expect(absent.ok).toBe(false);
    expect(absent.error.message).toContain('where: nickname is outside the fields the overlay allows for list_people');
    expect(absent.error.message).toContain('nothing was called');
    expect(restCalls).toBe(before);
    // not strict: where may still read fields outside include (unchanged)
    const open = await call(hr, 'list_staff', { where: { 'address.city': 'North' } });
    expect(open.ok, JSON.stringify(open.error)).toBe(true);
    expect(items(open.data)).toEqual([{ id: 1, name: 'Ada' }]);
  });

  it('strict: scripts get values inside include, and the hint names the limit', async () => {
    const r = await call(hr, 'run_script', { code: 'return people.list_people(fields=["id", "personalId"])', mode: 'execute' });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(JSON.stringify(r.data)).not.toContain('P-00');
    expect(r.hint).toContain('people.list_people: fields: personalId not available: the overlay limits this tool to id, name, address.city.');
  });

  it('GraphQL: fields never select excluded paths; strict keeps the document inside include', async () => {
    queries.length = 0;
    // the default document (no fields) leaves excluded paths out too
    const plain = await call(directory, 'staff', {});
    expect(plain.ok, JSON.stringify(plain.error)).toBe(true);
    expect(queries.at(-1)).toMatch(/staff \{[^}]*\bname\b/);
    expect(queries.at(-1)).not.toContain('personalId');
    const plainPeople = await call(directory, 'people', {});
    expect(plainPeople.ok, JSON.stringify(plainPeople.error)).toBe(true);
    expect(queries.at(-1)).not.toContain('street');
    const staff = await call(directory, 'staff', { fields: ['id', 'personalId'] });
    expect(staff.ok, JSON.stringify(staff.error)).toBe(true);
    expect(queries.at(-1)).toMatch(/staff \{\s+id\s+\}/);
    expect(queries.at(-1)).not.toContain('personalId');
    const people = await call(directory, 'people', { fields: ['id', 'personalId', 'address'] });
    expect(people.ok, JSON.stringify(people.error)).toBe(true);
    const q = queries.at(-1)!;
    expect(q).toMatch(/people \{\s+id\s+address \{\s+city\s+\}\s+\}/);
    expect(q).not.toMatch(/personalId|street/);
    expect(JSON.stringify(people.data)).not.toMatch(/P-00|Main St/);
    // only fields outside include: the default document (inside include after the projection)
    const outside = await call(directory, 'people', { fields: ['personalId'] });
    expect(outside.ok, JSON.stringify(outside.error)).toBe(true);
    expect(JSON.stringify(outside.data)).not.toContain('P-00');
    // scripts: the same document
    queries.length = 0;
    const r = await call(directory, 'run_script', { code: 'return directory.people(fields=["name", "personalId"])', mode: 'execute' });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(queries.at(-1)).toMatch(/people \{\s+name\s+\}/);
  });
});
