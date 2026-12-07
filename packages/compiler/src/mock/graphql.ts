/** Stateless GraphQL mock (backend spec §16, A19): `execute` with seeded field resolvers. */
import {
  execute,
  getNamedType,
  GraphQLSchema,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  type GraphQLFieldResolver,
  type GraphQLObjectType,
  parse,
  validate,
  visit,
  type DocumentNode,
  type GraphQLOutputType,
  type GraphQLTypeResolver,
} from 'graphql';
import type { Faker } from '@faker-js/faker';
import { connectionList, loadGraphqlSchema } from '../graphql/compile-graphql.js';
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
function rootPage(args: Record<string, unknown>, connection: boolean, total = GRAPHQL_MOCK_LIST_TOTAL): { count: number; offset: number; total: number } | null {
  // a connection pages by default (first 10, as Relay servers commonly do), so its page info is consistent
  const size = num(args.take) ?? num(args.first) ?? num(args.limit) ?? num(args.pageSize) ?? num(args.page_size) ?? (connection ? 10 : null);
  if (size === null) return null;
  const page = num(args.page);
  // a Relay `after` cursor of this mock is the index of the last item served
  const after = typeof args.after === 'string' && /^\d+$/.test(args.after) ? Number(args.after) + 1 : null;
  const offset = num(args.skip) ?? num(args.offset) ?? after ?? (page !== null && page > 0 ? (page - 1) * size : 0);
  return { count: Math.max(0, Math.min(size, total - offset)), offset, total };
}

/** A filter on one of these fields names one item (Linear `teams(filter: {key: {eq: "ENG"}})`). */
const IDENTIFYING = /^(id|key|slug|email|identifier|urlKey|url_key|number)$/;

/**
 * What a root list's `filter` argument pins, as values every item takes: `{key: {eq: "ENG"}}` (also `eqIgnoreCase` and
 * the first of `in`), nested (`{state: {name: {eq: "Done"}}}`) and under `and`. `unique` when it pins an identifying
 * field of the item itself, so the list holds that one item.
 */
function filterValues(type: GraphQLObjectType, filter: unknown, depth = 0): { values: Obj; unique: boolean } {
  const out = { values: {} as Obj, unique: false };
  if (!isObj(filter) || depth > 4) return out;
  for (const [k, v] of Object.entries(filter)) {
    if (k === 'and' && Array.isArray(v)) {
      for (const part of v) {
        const sub = filterValues(type, part, depth);
        Object.assign(out.values, sub.values);
        out.unique ||= sub.unique;
      }
      continue;
    }
    const field = type.getFields()[k];
    if (!field || !isObj(v)) continue;
    const ft = isNonNullType(field.type) ? field.type.ofType : field.type;
    if (isListType(ft)) continue;
    const named = getNamedType(ft);
    if (isScalarType(named) || isEnumType(named)) {
      const value = v.eq ?? v.eqIgnoreCase ?? (Array.isArray(v.in) && v.in.length ? v.in[0] : undefined);
      if (value === undefined || value === null) continue;
      out.values[k] = value;
      if (depth === 0 && IDENTIFYING.test(k) && v.in === undefined) out.unique = true;
    } else if (isObjectType(named)) {
      const sub = filterValues(named, v, depth + 1);
      if (Object.keys(sub.values).length) out.values[k] = { __typename: named.name, ...sub.values };
    }
  }
  return out;
}

/** Applies a filter's pinned values to a mocked item (an object of the list's type). */
function pinned(item: unknown, values: Obj): unknown {
  return isObj(item) && !item.__abstract && Object.keys(values).length ? { ...item, ...values } : item;
}

/** A mocked root connection page: `nodes`, `edges` and `pageInfo` agree, and the last page says so. */
function connectionPage(type: GraphQLObjectType, page: { count: number; offset: number; total: number }, f: Faker, values: Obj = {}): Obj {
  const nodeType = connectionNodeType(type);
  const nodes = Array.from({ length: page.count }, () => pinned(mockFor(nodeType, 'node', f, 2), values));
  const end = page.offset + page.count;
  return {
    nodes,
    edges: nodes.map((node, i) => ({ cursor: String(page.offset + i), node })),
    pageInfo: { hasNextPage: end < page.total, hasPreviousPage: page.offset > 0, endCursor: page.count ? String(end - 1) : null, startCursor: page.count ? String(page.offset) : null },
    totalCount: page.total,
  };
}

function connectionNodeType(type: GraphQLObjectType): GraphQLOutputType {
  return (getNamedType(type.getFields().edges!.type) as GraphQLObjectType).getFields().node!.type;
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
    const inner = isNonNullType(info.returnType) ? info.returnType.ofType : info.returnType;
    const connection = isObjectType(inner) && connectionList(inner) !== null;
    const root = info.path.prev === undefined;
    // a root list's `filter`: its items take the values it pins, and an identifying field narrows it to one item
    const itemType = root ? getNamedType(connection ? connectionNodeType(inner as GraphQLObjectType) : isListType(inner) ? inner.ofType : inner) : null;
    const filter = itemType && isObjectType(itemType) && isObj(args.filter) ? filterValues(itemType, args.filter) : { values: {}, unique: false };
    const page = root ? rootPage(args, connection, filter.unique ? 1 : GRAPHQL_MOCK_LIST_TOTAL) : null;
    if (page && connection) return connectionPage(inner as GraphQLObjectType, page, faker, filter.values);
    if (page && isListType(inner)) return Array.from({ length: page.count }, () => pinned(mockFor(inner.ofType as GraphQLOutputType, info.fieldName, faker, 2), filter.values));
    if (root && isListType(inner) && Object.keys(filter.values).length) {
      const items = Array.from({ length: filter.unique ? 1 : 5 }, () => pinned(mockFor(inner.ofType as GraphQLOutputType, info.fieldName, faker, 2), filter.values));
      return items;
    }
    return mockFor(info.returnType, info.fieldName, faker, info.path.key && typeof info.path.key === 'number' ? 2 : 1);
  };
  const typeResolver: GraphQLTypeResolver<unknown, unknown> = (value, _ctx, _info, abstract) => {
    if (isObj(value) && typeof value.__typename === 'string' && !value.__abstract) return value.__typename;
    return schema.getPossibleTypes(abstract)[0]?.name;
  };
  const res = await execute({ schema, document, ...(body.variables ? { variableValues: body.variables } : {}), ...(body.operationName ? { operationName: body.operationName } : {}), fieldResolver, typeResolver });
  return JSON.parse(JSON.stringify(res));
}
