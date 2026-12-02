import { buildSchema, graphql, introspectionFromSchema, parse, validate } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { GraphqlBinding } from '@neurouter/shared';
import { compileFile, compileText, COUNTRIES, read } from './test/fixtures.js';

const CONNECTION_SDL = `
type Query {
  "List users with cursor pagination."
  users(first: Int = 10, after: String): UserConnection!
  "Get a user."
  user(id: ID!): User
}
type Mutation { "Create a user." createUser(input: NewUser!): User deleteUser(id: ID!): Boolean }
type Subscription { userAdded: User }
input NewUser { name: String!, role: Role = MEMBER }
enum Role { ADMIN MEMBER }
type User { id: ID! name: String! role: Role! manager: User posts(first: Int!): [Post!]! }
type Post { id: ID! title: String! }
type UserConnection { edges: [UserEdge!]! pageInfo: PageInfo! totalCount: Int! }
type UserEdge { cursor: String! node: User! }
type PageInfo { hasNextPage: Boolean! endCursor: String startCursor: String }
`;

describe('GraphQL pipeline', () => {
  it('compiles the countries SDL', async () => {
    const r = await compileFile(COUNTRIES, undefined, 'countries');
    expect(r.format).toBe('graphql-sdl');
    expect(r.ok).toBe(true);
    expect(r.tools.map((t) => t.name)).toEqual(['continents', 'continent', 'countries', 'country', 'languages', 'language', 'suggest_capital']);
    const country = r.tools.find((t) => t.name === 'country')!;
    expect(country.kind).toBe('graphql');
    expect(country.key).toBe('graphql:Query.country');
    expect(country.inputSchema).toMatchObject({ properties: { code: { type: 'string' } }, required: ['code'] });
    const b = country.binding as GraphqlBinding;
    expect(b.document).toMatch(/^query country\(\$code: ID!\) \{\n {2}country\(code: \$code\) \{/);
    expect(b.resultPath).toEqual(['country']);
    expect(b.endpointPath).toBe('/graphql');
    expect(r.tools.find((t) => t.name === 'suggest_capital')!.risk.write).toBe(true);
    expect(r.mockModel?.kind).toBe('graphql');
  });

  it('accepts introspection JSON', async () => {
    const json = JSON.stringify({ data: introspectionFromSchema(buildSchema(read(COUNTRIES).toString())) });
    const r = await compileText(json);
    expect(r.format).toBe('graphql-introspection');
    expect(r.tools).toHaveLength(7);
  });

  it('honours selection depth, connections, required-arg fields and subscriptions', async () => {
    const r = await compileText(CONNECTION_SDL);
    expect(r.diagnostics.some((d) => d.code === 'subscriptions_skipped')).toBe(true);
    const users = r.tools.find((t) => t.name === 'users')!;
    const doc = (users.binding as GraphqlBinding).document;
    expect(doc).toContain('edges {');
    expect(doc).toContain('node {');
    expect(doc).toContain('pageInfo { hasNextPage endCursor }');
    expect(doc).not.toContain('posts'); // required arg → not auto-selected
    expect(users.inputSchema).toMatchObject({ properties: { first: { type: 'integer', default: 10 }, after: { type: 'string' } } });
    const user = r.tools.find((t) => t.name === 'user')!;
    const ud = (user.binding as GraphqlBinding).document;
    expect(ud).toContain('manager {'); // depth 2 includes one nested object level
    const create = r.tools.find((t) => t.name === 'create_user')!;
    expect(create.inputSchema.properties).toMatchObject({ input: { type: 'object', properties: { role: { enum: ['ADMIN', 'MEMBER'] } }, required: ['name'] } });
    expect(r.tools.find((t) => t.name === 'delete_user')!.risk.destructive).toBe(true);
    const shallow = await compileText(CONNECTION_SDL);
    expect(shallow.tools).toHaveLength(4);
  });

  it('depth 1 selects only scalars', async () => {
    const { compile } = await import('./compile.js');
    const r = await compile({ spec: { bytes: new TextEncoder().encode(CONNECTION_SDL), graphql: { selectionDepth: 1 } }, namespace: 'g' });
    const doc = (r.tools.find((t) => t.name === 'user')!.binding as GraphqlBinding).document;
    expect(doc).not.toContain('manager');
    expect(doc).toContain('role');
  });

  it('reports invalid SDL as spec_invalid', async () => {
    const r = await compileText('type Query { broken: Nope }');
    expect(r.ok).toBe(false);
    expect(r.diagnostics[0]!.code).toBe('spec_invalid');
  });
});

describe('introspection responses', () => {
  it('accepts { data: { __schema } } and bare { __schema }; reports disabled introspection and non-GraphQL answers', async () => {
    const { readIntrospectionResponse, GRAPHQL_INTROSPECTION_QUERY } = await import('./index.js');
    expect(GRAPHQL_INTROSPECTION_QUERY).toContain('__schema');
    expect(readIntrospectionResponse('{"data":{"__schema":{"types":[]}}}')).toEqual({ ok: true, json: '{"__schema":{"types":[]}}' });
    expect(readIntrospectionResponse('{"__schema":{"types":[]}}').ok).toBe(true);
    expect(readIntrospectionResponse('{"errors":[{"message":"introspection disabled"}]}')).toMatchObject({ ok: false, reason: 'introspection_disabled' });
    expect(readIntrospectionResponse('<html></html>')).toMatchObject({ ok: false, reason: 'not_graphql' });
    expect(readIntrospectionResponse('{"data":null}')).toMatchObject({ ok: false, reason: 'not_graphql' });
  });
});

describe('argument defaults are repeated on the operation variables', () => {
  // an optional argument with a default (`includeDeleted: Boolean! = false`) must not become a required
  // variable: a call that leaves it out was refused with `Variable "$includeDeleted" ... was not provided`
  const SDL = `
type Query {
  profile(id: ID!, includeDeleted: Boolean! = false, status: Status = ACTIVE, page: Page = { size: 10 }, tags: [String!] = ["a"], note: String): Profile
}
enum Status { ACTIVE ARCHIVED }
input Page { size: Int! after: String }
type Profile { id: ID! }
`;
  const schema = buildSchema(SDL);
  const run = (query: string, variableValues: Record<string, unknown>) => graphql({ schema, source: query, variableValues, rootValue: { profile: (a: Record<string, unknown>) => ({ id: JSON.stringify(a) }) } });

  for (const [label, text] of [
    ['SDL', SDL],
    ['introspection', JSON.stringify({ data: introspectionFromSchema(schema) })],
  ] as const) {
    it(`declares each default on its variable (${label})`, async () => {
      const r = await compileText(text);
      const doc = (r.tools.find((t) => t.name === 'profile')!.binding as GraphqlBinding).document;
      expect(doc).toContain('$id: ID!,');
      expect(doc).toContain('$includeDeleted: Boolean! = false');
      expect(doc).toContain('$status: Status = ACTIVE');
      expect(doc).toContain('$page: Page = { size: 10 }');
      expect(doc).toContain('$tags: [String!] = ["a"]');
      expect(doc).toMatch(/\$note: String[,)]/);
      expect(validate(schema, parse(doc))).toEqual([]);
      // the API applies the defaults when the caller sends only the required argument
      const res = await run(doc, { id: '1' });
      expect(res.errors).toBeUndefined();
      expect(JSON.parse((res.data as { profile: { id: string } }).profile.id)).toEqual({ id: '1', includeDeleted: false, status: 'ACTIVE', page: { size: 10 }, tags: ['a'] });
    });
  }

  it('the document of a build compiled before this fix is refused when the argument is omitted (what the runtime defaults cover)', async () => {
    const res = await run('query profile($id: ID!, $includeDeleted: Boolean!) { profile(id: $id, includeDeleted: $includeDeleted) { id } }', { id: '1' });
    expect(res.errors?.[0]?.message).toMatch(/Variable "\$includeDeleted"/);
  });
});
