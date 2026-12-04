/** Stateless GraphQL mock (backend spec §16, A19): `execute` with seeded field resolvers. */
import {
  execute,
  GraphQLSchema,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  type GraphQLFieldResolver,
  parse,
  validate,
  visit,
  type DocumentNode,
  type GraphQLOutputType,
  type GraphQLTypeResolver,
} from 'graphql';
import type { Faker } from '@faker-js/faker';
import { loadGraphqlSchema } from '../graphql/compile-graphql.js';
import { isObj, type Obj } from '../util.js';
import { hashSeed, MOCK_REF_DATE, seededFaker } from './generate.js';
import type { GraphqlMockModel } from './model.js';

const schemaCache = new Map<string, GraphQLSchema>();

/** The schema of a GraphQL build (from its mock model), built once per schema text. */
export function graphqlSchemaOf(model: Pick<GraphqlMockModel, 'schemaText' | 'format'>): GraphQLSchema {
  let s = schemaCache.get(model.schemaText);
  if (!s) {
    s = loadGraphqlSchema(model.schemaText, model.format);
    if (schemaCache.size > 50) schemaCache.clear();
    schemaCache.set(model.schemaText, s);
  }
  return s;
}

/** The incremental-delivery directives graphql-js only executes behind its experimental API. */
const INCREMENTAL = new Set(['defer', 'stream']);
const executableCache = new WeakMap<GraphQLSchema, GraphQLSchema>();

/**
 * The schema the mock executes: without `@defer`/`@stream`. Servers that support incremental delivery declare them
 * (Hot Chocolate, Apollo), and graphql-js `execute` refuses any schema that does. The mock answers in one response,
 * as a server does when a query does not use them; a query that does use them has them removed first
 * (`withoutIncremental`), so the deferred fields arrive in the same response.
 */
export function executableSchema(schema: GraphQLSchema): GraphQLSchema {
  if (!schema.getDirectives().some((d) => INCREMENTAL.has(d.name))) return schema;
  let s = executableCache.get(schema);
  if (!s) {
    const config = schema.toConfig();
    s = new GraphQLSchema({ ...config, directives: config.directives.filter((d) => !INCREMENTAL.has(d.name)) });
    executableCache.set(schema, s);
  }
  return s;
}

/** A query without `@defer`/`@stream` (their fields stay, delivered in the one response). */
export function withoutIncremental(doc: DocumentNode): DocumentNode {
  return visit(doc, { Directive: (node) => (INCREMENTAL.has(node.name.value) ? null : undefined) });
}

function scalar(name: string, field: string, f: Faker): unknown {
  const n = field.toLowerCase();
  switch (name) {
    case 'Int':
      return n === 'id' ? f.number.int({ min: 1, max: 9999 }) : f.number.int({ min: 0, max: 1000 });
    case 'Float':
      return Math.round(f.number.float({ min: 0, max: 1000 }) * 100) / 100;
    case 'Boolean':
      return f.datatype.boolean();
    case 'ID':
      return f.string.alphanumeric(8);
  }
  if (n.includes('email')) return f.internet.email().toLowerCase();
  if (n.endsWith('url')) return f.internet.url();
  if (n.endsWith('at') || n.includes('date')) return f.date.recent({ refDate: MOCK_REF_DATE }).toISOString();
  if (n === 'code') return f.location.countryCode();
  if (n === 'name' || n.endsWith('name')) return f.location.country();
  if (n === 'capital') return f.location.city();
  if (n === 'currency') return f.finance.currencyCode();
  if (n === 'emoji') return '🏳️';
  return f.lorem.word();
}

function mockFor(type: GraphQLOutputType, field: string, f: Faker, depth: number): unknown {
  if (isNonNullType(type)) return mockFor(type.ofType, field, f, depth);
  if (isListType(type)) return depth > 3 ? [] : Array.from({ length: 5 }, () => mockFor(type.ofType as GraphQLOutputType, field, f, depth + 1));
  if (isScalarType(type)) return scalar(type.name, field, f);
  if (isEnumType(type)) return f.helpers.arrayElement(type.getValues()).name;
  if (isObjectType(type)) return { __typename: type.name };
  if (isInterfaceType(type) || isUnionType(type)) return { __abstract: true };
  return null;
}

/** Items a mocked root list holds when the query pages it (`take`/`first`/`limit` with `skip`/`offset`/`page`). */
export const GRAPHQL_MOCK_LIST_TOTAL = 12;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/**
 * A root list field's page: with a page size argument, the mock holds GRAPHQL_MOCK_LIST_TOTAL items and answers the
 * slice asked for (so paging ends, as on a real API); without one, the five items as before.
 */
function rootPage(args: Record<string, unknown>): { count: number } | null {
  const size = num(args.take) ?? num(args.first) ?? num(args.limit) ?? num(args.pageSize) ?? num(args.page_size);
  if (size === null) return null;
  const page = num(args.page);
  const offset = num(args.skip) ?? num(args.offset) ?? (page !== null && page > 0 ? (page - 1) * size : 0);
  return { count: Math.max(0, Math.min(size, GRAPHQL_MOCK_LIST_TOTAL - offset)) };
}

export async function handleGraphqlMock(model: GraphqlMockModel, body: { query?: string; variables?: Obj; operationName?: string }): Promise<unknown> {
  const schema = executableSchema(graphqlSchemaOf(model));
  if (typeof body.query !== 'string') return { errors: [{ message: 'Must provide query string.' }] };
  let document: DocumentNode;
  try {
    document = withoutIncremental(parse(body.query));
  } catch (e) {
    return { errors: [{ message: e instanceof Error ? e.message : String(e) }] };
  }
  const invalid = validate(schema, document);
  if (invalid.length) return JSON.parse(JSON.stringify({ errors: invalid }));
  const faker = seededFaker(hashSeed(body.query, JSON.stringify(body.variables ?? {})));
  const fieldResolver: GraphQLFieldResolver<unknown, unknown> = (source, args, _ctx, info) => {
    if (isObj(source) && info.fieldName in source) return source[info.fieldName];
    const page = info.path.prev === undefined ? rootPage(args) : null;
    const inner = isNonNullType(info.returnType) ? info.returnType.ofType : info.returnType;
    if (page && isListType(inner)) return Array.from({ length: page.count }, () => mockFor(inner.ofType as GraphQLOutputType, info.fieldName, faker, 2));
    return mockFor(info.returnType, info.fieldName, faker, info.path.key && typeof info.path.key === 'number' ? 2 : 1);
  };
  const typeResolver: GraphQLTypeResolver<unknown, unknown> = (value, _ctx, _info, abstract) => {
    if (isObj(value) && typeof value.__typename === 'string' && !value.__abstract) return value.__typename;
    return schema.getPossibleTypes(abstract)[0]?.name;
  };
  const res = await execute({ schema, document, ...(body.variables ? { variableValues: body.variables } : {}), ...(body.operationName ? { operationName: body.operationName } : {}), fieldResolver, typeResolver });
  return JSON.parse(JSON.stringify(res));
}
