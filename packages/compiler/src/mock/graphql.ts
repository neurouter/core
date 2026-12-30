/**
 * GraphQL mock (backend spec §16, A19): `execute` over a seeded dataset. Each object type has a fixed set of
 * GRAPHQL_MOCK_LIST_TOTAL entities whose field values depend only on the namespace seed, the data version, the type,
 * the entity and the field, never on the query: the same id gives the same object in every query, a root list holds the
 * same items whatever it selects, a fetch by id returns the object the list showed, and a nested object is one of its
 * type's entities. Root lists apply `filter`/`where` (and an argument named like an item field), `orderBy`/`order_by`,
 * and `first`/`last`/`skip`/`take`/`after`/`before` paging. (Until 0.3.8 each query was generated from a hash of its
 * own text, and a filter stamped its values onto random items: P2.)
 */
import {
  execute,
  getOperationAST,
  GraphQLError,
  getNamedType,
  GraphQLSchema,
  isEnumType,
  isInterfaceType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  type GraphQLField,
  type GraphQLFieldResolver,
  type GraphQLNamedType,
  type GraphQLObjectType,
  parse,
  validate,
  visit,
  type DocumentNode,
  type GraphQLOutputType,
  type GraphQLTypeResolver,
} from 'graphql';
import type { Faker } from '@faker-js/faker';
import { DEFAULT_SEED } from './store.js';
import { loadGraphqlSchema } from '../graphql/compile-graphql.js';
import { isObj, type Obj } from '../util.js';
import { hashSeed, MOCK_DATA_VERSION, MOCK_REF_DATE, seededFaker, type MockDataVersion } from './generate.js';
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

function scalar(name: string, field: string, f: Faker, index: number): unknown {
  const n = field.toLowerCase();
  // a priority is a small level (Linear: 0 none, 1 urgent … 4 low), so a filter on one finds items
  if ((name === 'Int' || name === 'Float') && n === 'priority') return f.number.int({ min: 0, max: 4 });
  switch (name) {
    case 'Int':
      // an integer id is the entity's number, so ids are unique and a fetch by id finds it
      return n === 'id' ? index + 1 : f.number.int({ min: 0, max: 1000 });
    case 'Float':
      return Math.round(f.number.float({ min: 0, max: 1000 }) * 100) / 100;
    case 'Boolean':
      // a mutation payload's `success` says the change was made
      return n === 'success' ? true : f.datatype.boolean();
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
  // a title reads like one (it was a single lorem word), so an answer that names it is checkable
  if (n === 'title' || n === 'subject' || n === 'summary') return `${f.hacker.verb().replace(/^./, (c) => c.toUpperCase())} the ${f.hacker.adjective()} ${f.hacker.noun()}`;
  return f.lorem.word();
}

/** Entities each object type holds (a root list's items; nested objects point at one of them). */
export const GRAPHQL_MOCK_LIST_TOTAL = 12;
/** Items a nested list of objects holds (`team.members`), before its own filter and paging. */
const NESTED_LIST_ITEMS = 3;
/** Values a list of scalars holds. */
const SCALAR_LIST_ITEMS = 3;

/** One entity of the dataset: an object type and its number. Field values are computed when a query selects them. */
class Entity {
  constructor(
    readonly type: GraphQLObjectType,
    readonly index: number,
  ) {}
}

const PAGING_ARGS = new Set(['first', 'last', 'after', 'before', 'skip', 'take', 'limit', 'offset', 'page', 'pageSize', 'page_size', 'perPage', 'per_page', 'cursor']);
const FILTER_ARGS = ['filter', 'where', 'condition'];
const ORDER_ARGS = ['orderBy', 'order_by', 'order', 'sort', 'sortBy', 'sort_by'];

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const unwrap = (t: GraphQLOutputType): GraphQLOutputType => (isNonNullType(t) ? t.ofType : t);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A connection type (`{ edges { node }, pageInfo }`, often with `nodes` and `totalCount`): its node type. */
function connectionNode(t: GraphQLNamedType): GraphQLOutputType | null {
  if (!isObjectType(t)) return null;
  const f = t.getFields();
  if (!f.edges || !f.pageInfo) return null;
  const edge = getNamedType(f.edges.type);
  return isObjectType(edge) && edge.getFields().node ? edge.getFields().node!.type : null;
}

/** A field of a type by its name, else by its name without case and separators (`CREATED_AT` → `createdAt`). */
function fieldNamed(type: GraphQLObjectType, name: string): GraphQLField<unknown, unknown> | undefined {
  const fields = type.getFields();
  return fields[name] ?? Object.values(fields).find((f) => norm(f.name) === norm(name));
}

function comparable(v: unknown): number | string | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'string') return null;
  if (v !== '' && Number.isFinite(Number(v))) return Number(v);
  const t = Date.parse(v);
  return /^\d{4}-\d\d-\d\d/.test(v) && Number.isFinite(t) ? t : v.toLowerCase();
}

/** Equality of a field value and a filter value: strings without case, numbers and booleans by value. */
function same(actual: unknown, wanted: unknown): boolean {
  if (wanted === null || wanted === undefined) return actual === null || actual === undefined;
  if (actual === null || actual === undefined) return false;
  if (typeof actual === 'string' && typeof wanted === 'string') return actual.toLowerCase() === wanted.toLowerCase();
  if (typeof actual === 'boolean' || typeof wanted === 'boolean') return String(actual).toLowerCase() === String(wanted).toLowerCase();
  const a = comparable(actual);
  const w = comparable(wanted);
  return a !== null && a === w;
}

const text = (v: unknown) => (v === null || v === undefined ? '' : String(v).toLowerCase());
const likeText = (v: unknown) => text(v).replace(/^%|%$/g, '');

/**
 * Whether a leaf value meets a condition: a bare value is equality (Prisma `{shortCode: "TPE"}`); an object holds
 * comparators in the Linear (`eq`, `neq`, `in`, `nin`, `contains`, `startsWith`, `gt`, `null`, `…IgnoreCase`), Prisma
 * (`equals`, `not`, `notIn`, `mode`) and Hasura (`_eq`, `_in`, `_like`, `_is_null`, …) spellings. Unknown operators
 * do not narrow.
 */
function leafMatches(actual: unknown, cond: unknown): boolean {
  if (!isObj(cond)) return Array.isArray(cond) ? cond.some((c) => same(actual, c)) : same(actual, cond);
  for (const [op0, v] of Object.entries(cond)) {
    const op = op0.replace(/^_/, '').replace(/IgnoreCase$|_?insensitive$/i, '').toLowerCase();
    let ok = true;
    if (op === 'eq' || op === 'equals' || op === 'is') ok = same(actual, v);
    else if (op === 'neq' || op === 'ne') ok = !same(actual, v);
    else if (op === 'not') ok = isObj(v) ? !leafMatches(actual, v) : !same(actual, v);
    else if (op === 'in') ok = Array.isArray(v) ? v.some((x) => same(actual, x)) : same(actual, v);
    else if (op === 'nin' || op === 'notin') ok = Array.isArray(v) ? !v.some((x) => same(actual, x)) : !same(actual, v);
    else if (op === 'contains' || op === 'like' || op === 'ilike' || op === 'includes') ok = text(actual).includes(likeText(v));
    else if (op === 'notcontains' || op === 'nlike' || op === 'nilike') ok = !text(actual).includes(likeText(v));
    else if (op === 'startswith') ok = text(actual).startsWith(text(v));
    else if (op === 'endswith') ok = text(actual).endsWith(text(v));
    else if (op === 'notstartswith') ok = !text(actual).startsWith(text(v));
    else if (op === 'notendswith') ok = !text(actual).endsWith(text(v));
    else if (op === 'null' || op === 'isnull' || op === 'is_null') ok = typeof v !== 'boolean' || (actual === null || actual === undefined) === v;
    else if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
      const a = comparable(actual);
      const b = comparable(v);
      ok = a !== null && b !== null && typeof a === typeof b && (op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b);
    }
    if (!ok) return false;
  }
  return true;
}

/** Sort keys of an `orderBy` argument: `createdAt`, `{name: asc}`, `[{name: DESC}]`, `{field: CREATED_AT, direction: DESC}`. */
function orderKeys(type: GraphQLObjectType, arg: unknown): Array<{ field: string; desc: boolean }> {
  const out: Array<{ field: string; desc: boolean }> = [];
  const add = (name: unknown, dir: unknown) => {
    if (typeof name !== 'string') return;
    const f = fieldNamed(type, name);
    if (!f || !(isLeafType(getNamedType(f.type)) && !isListType(unwrap(f.type)))) return;
    // without a direction, dates are newest first and the rest ascending (as REST lists sort)
    const d = typeof dir === 'string' ? /^desc/i.test(dir) : /(At|_at|date|Date|time|Time)$/.test(f.name);
    out.push({ field: f.name, desc: d });
  };
  for (const part of Array.isArray(arg) ? arg : [arg]) {
    if (typeof part === 'string') add(part, undefined);
    else if (isObj(part)) {
      if (typeof part.field === 'string') add(part.field, part.direction ?? part.order ?? part.sort);
      else for (const [k, v] of Object.entries(part)) if (typeof v === 'string') add(k, v);
    }
  }
  return out;
}

interface Dataset {
  schema: GraphQLSchema;
  seed: number;
  faker: Faker;
  /** leaf values by entity and field (a query may read a field many times: filters, sorting, selection) */
  cache: Map<string, unknown>;
}

/** The faker for one value: seeded by the dataset, the entity and the field (never by the query). */
function fakerFor(ds: Dataset, ...parts: Array<string | number>): Faker {
  ds.faker.seed(hashSeed(ds.seed, ...parts));
  return ds.faker;
}

/** The concrete object type a field of an abstract type points at (one of its possible types, by seed). */
function concrete(ds: Dataset, t: GraphQLNamedType, ...parts: Array<string | number>): GraphQLObjectType | null {
  if (isObjectType(t)) return t;
  if (isInterfaceType(t) || isUnionType(t)) {
    const types = ds.schema.getPossibleTypes(t);
    return types.length ? types[hashSeed(ds.seed, t.name, ...parts) % types.length]! : null;
  }
  return null;
}

/** The entities of a type (a type of an interface/union: those of every possible type). */
function pool(ds: Dataset, t: GraphQLNamedType): Entity[] {
  const types = isObjectType(t) ? [t] : isInterfaceType(t) || isUnionType(t) ? ds.schema.getPossibleTypes(t) : [];
  return types.flatMap((type) => Array.from({ length: GRAPHQL_MOCK_LIST_TOTAL }, (_, i) => new Entity(type, i)));
}

/** A leaf field's value on an entity (a list of leaves: SCALAR_LIST_ITEMS values). */
function leafValue(ds: Dataset, e: Entity, field: GraphQLField<unknown, unknown>): unknown {
  const key = `${e.type.name}|${e.index}|${field.name}`;
  if (ds.cache.has(key)) return ds.cache.get(key);
  const inner = unwrap(field.type);
  const one = (j: number): unknown => {
    const named = getNamedType(field.type);
    const f = fakerFor(ds, e.type.name, e.index, field.name, j);
    if (isEnumType(named)) return f.helpers.arrayElement(named.getValues()).name;
    if (isScalarType(named)) return scalar(named.name, field.name, f, e.index);
    return null;
  };
  const v = isListType(inner) ? Array.from({ length: SCALAR_LIST_ITEMS }, (_, j) => one(j)) : one(0);
  ds.cache.set(key, v);
  return v;
}

/** The entity an object field of an entity points at (`issue.team`): one of the target type's entities. */
function refOf(ds: Dataset, from: string, index: number, field: string, target: GraphQLNamedType, j = 0): Entity | null {
  const type = concrete(ds, target, from, index, field, j);
  return type ? new Entity(type, hashSeed(ds.seed, from, index, field, j) % GRAPHQL_MOCK_LIST_TOTAL) : null;
}

/** The entities a list field of an entity holds (`team.members`): distinct entities of the item type. */
function nestedItems(ds: Dataset, e: Entity, field: string, target: GraphQLNamedType): Entity[] {
  const out: Entity[] = [];
  const seen = new Set<string>();
  for (let j = 0; out.length < NESTED_LIST_ITEMS && j < NESTED_LIST_ITEMS * 4; j++) {
    const r = refOf(ds, e.type.name, e.index, field, target, j);
    if (!r || seen.has(`${r.type.name}|${r.index}`)) continue;
    seen.add(`${r.type.name}|${r.index}`);
    out.push(r);
  }
  return out;
}

/** Whether an entity meets a `filter`/`where` object (fields, nested objects, `and`/`or`/`not`, `some`/`every`/`none`). */
function matches(ds: Dataset, e: Entity, filter: unknown, depth = 0): boolean {
  if (!isObj(filter) || depth > 6) return true;
  for (const [k, v] of Object.entries(filter)) {
    const key = k.replace(/^_/, '').toLowerCase();
    if (key === 'and') {
      if (!(Array.isArray(v) ? v : [v]).every((x) => matches(ds, e, x, depth + 1))) return false;
      continue;
    }
    if (key === 'or') {
      const parts = Array.isArray(v) ? v : [v];
      if (parts.length && !parts.some((x) => matches(ds, e, x, depth + 1))) return false;
      continue;
    }
    if (key === 'not') {
      if (isObj(v) && matches(ds, e, v, depth + 1)) return false;
      continue;
    }
    const field = e.type.getFields()[k];
    if (!field) continue;
    const named = getNamedType(field.type);
    const inner = unwrap(field.type);
    if (isLeafType(named)) {
      const actual = leafValue(ds, e, field);
      if (Array.isArray(actual)) {
        if (!actual.some((a) => leafMatches(a, isObj(v) && ('some' in v || 'has' in v) ? (v.some ?? v.has) : v))) return false;
      } else if (!leafMatches(actual, v)) return false;
      continue;
    }
    if (isListType(inner) || connectionNode(named)) {
      const itemType = connectionNode(named) ? getNamedType(connectionNode(named)!) : named;
      const items = nestedItems(ds, e, field.name, itemType);
      if (!isObj(v)) continue;
      const ok =
        'every' in v ? items.every((x) => matches(ds, x, v.every, depth + 1)) : 'none' in v ? !items.some((x) => matches(ds, x, v.none, depth + 1)) : items.some((x) => matches(ds, x, 'some' in v ? v.some : v, depth + 1));
      if (!ok) return false;
      continue;
    }
    // a relation (`team: {key: {eq: "ENG"}}`; Prisma `is` / `isNot`; `null: true`)
    const ref = refOf(ds, e.type.name, e.index, field.name, named);
    if (isObj(v) && ('null' in v || 'isNull' in v) && typeof (v.null ?? v.isNull) === 'boolean') {
      if ((ref === null) !== (v.null ?? v.isNull)) return false;
      continue;
    }
    if (!ref) return false;
    if (isObj(v) && 'isNot' in v ? matches(ds, ref, v.isNot, depth + 1) : !matches(ds, ref, isObj(v) && 'is' in v ? v.is : v, depth + 1)) return false;
  }
  return true;
}

/** Applies a list field's arguments to its entities: filters, argument equality, order. */
function selectItems(ds: Dataset, items: Entity[], args: Record<string, unknown>): Entity[] {
  let out = items;
  for (const name of FILTER_ARGS) if (isObj(args[name])) out = out.filter((e) => matches(ds, e, args[name]));
  // an argument named like a field of the items narrows to that value (`stations(countryCode: "FI")`)
  for (const [k, v] of Object.entries(args)) {
    if (PAGING_ARGS.has(k) || FILTER_ARGS.includes(k) || ORDER_ARGS.includes(k) || v === undefined || v === null || isObj(v)) continue;
    out = out.filter((e) => {
      const f = e.type.getFields()[k];
      return !f || !isLeafType(getNamedType(f.type)) || leafMatches(leafValue(ds, e, f), v);
    });
  }
  const orderArg = ORDER_ARGS.map((n) => args[n]).find((v) => v !== undefined && v !== null);
  const sample = out[0];
  const keys = orderArg !== undefined && sample ? orderKeys(sample.type, orderArg) : [];
  if (keys.length) {
    out = [...out].sort((a, b) => {
      for (const k of keys) {
        const fa = a.type.getFields()[k.field];
        const fb = b.type.getFields()[k.field];
        const x = fa ? comparable(leafValue(ds, a, fa)) : null;
        const y = fb ? comparable(leafValue(ds, b, fb)) : null;
        if (x === y) continue;
        if (x === null) return 1;
        if (y === null) return -1;
        return (x < y ? -1 : 1) * (k.desc ? -1 : 1);
      }
      return a.index - b.index;
    });
  }
  return out;
}

/**
 * The page of a list: `take`/`first`/`limit`/`pageSize` with `skip`/`offset`/`page`, a Relay `after`/`before` cursor
 * (this mock's cursors are item positions), and `last`. A connection pages by default (first 10, as Relay servers
 * commonly do), so its page info is consistent; a plain list without a size is whole.
 */
function pageOf(args: Record<string, unknown>, connection: boolean, total: number): { offset: number; count: number } {
  const pos = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null);
  const after = pos(args.after);
  const before = pos(args.before);
  const end0 = before !== null ? Math.min(before, total) : total;
  const last = num(args.last);
  const size = num(args.take) ?? num(args.first) ?? num(args.limit) ?? num(args.pageSize) ?? num(args.page_size) ?? num(args.perPage) ?? num(args.per_page);
  if (last !== null && size === null) {
    const start = Math.max(after !== null ? after + 1 : 0, end0 - last);
    return { offset: start, count: Math.max(0, end0 - start) };
  }
  const n = size ?? (connection ? 10 : null);
  const page = num(args.page);
  const offset = num(args.skip) ?? num(args.offset) ?? (after !== null ? after + 1 : null) ?? (page !== null && page > 0 && n !== null ? (page - 1) * n : 0);
  const end = n === null ? end0 : Math.min(end0, offset + n);
  return { offset, count: Math.max(0, end - offset) };
}

/** A list field's answer: the selected entities paged, as a list or as a connection (`nodes`, `edges`, `pageInfo`). */
function listAnswer(ds: Dataset, items: Entity[], args: Record<string, unknown>, connection: boolean): unknown {
  const selected = selectItems(ds, items, args);
  const page = pageOf(args, connection, selected.length);
  const nodes = selected.slice(page.offset, page.offset + page.count);
  if (!connection) return nodes;
  const end = page.offset + nodes.length;
  return {
    nodes,
    edges: nodes.map((node, i) => ({ cursor: String(page.offset + i), node })),
    pageInfo: { hasNextPage: end < selected.length, hasPreviousPage: page.offset > 0, endCursor: nodes.length ? String(end - 1) : null, startCursor: nodes.length ? String(page.offset) : null },
    totalCount: selected.length,
  };
}

/**
 * A root field that returns one object (`team(id: …)`, `station(where: {shortCode: …})`, `viewer`): the entity whose
 * fields match its arguments; none is a GraphQL error ("Entity not found"), as the APIs answer. A field with no
 * argument that names a field of the type (`viewer`, a mutation) answers a fixed entity per arguments.
 */
function lookup(ds: Dataset, fieldName: string, target: GraphQLNamedType, args: Record<string, unknown>, mutation: boolean): Entity | null {
  const all = pool(ds, target);
  if (!all.length) return null;
  const criteria = Object.entries(args).filter(([k, v]) => v !== undefined && v !== null && (FILTER_ARGS.includes(k) ? isObj(v) : !PAGING_ARGS.has(k) && !ORDER_ARGS.includes(k) && !isObj(v) && all[0]!.type.getFields()[k] !== undefined));
  if (mutation || !criteria.length) return all[hashSeed(ds.seed, fieldName, JSON.stringify(args)) % all.length]!;
  const found = all.find((e) => criteria.every(([k, v]) => (FILTER_ARGS.includes(k) ? matches(ds, e, v) : (() => {
    const f = e.type.getFields()[k];
    return !f || !isLeafType(getNamedType(f.type)) || leafMatches(leafValue(ds, e, f), v);
  })())));
  if (!found) throw new GraphQLError(`Entity not found: no ${getNamedType(target).name} with ${criteria.map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ')}`, { extensions: { code: 'NOT_FOUND' } });
  return found;
}

/** A field's value on an entity (or at the root, `source` undefined): leaves, objects, lists and connections. */
function resolve(ds: Dataset, source: Entity | null, field: GraphQLField<unknown, unknown>, args: Record<string, unknown>, rootKind: 'query' | 'mutation' | null): unknown {
  const named = getNamedType(field.type);
  const inner = unwrap(field.type);
  const conn = connectionNode(named);
  const owner = source ? source.type.name : rootKind === 'mutation' ? 'Mutation' : 'Query';
  const index = source ? source.index : 0;
  if (isLeafType(named)) return source ? leafValue(ds, source, field) : leafValue(ds, new Entity(ds.schema.getQueryType()!, 0), field);
  const listOf = isListType(inner) ? (inner.ofType as GraphQLOutputType) : null;
  if (conn || listOf) {
    const itemType = getNamedType(conn ?? listOf!);
    if (isLeafType(itemType)) return [];
    const items = source || rootKind === 'mutation' ? nestedItems(ds, source ?? new Entity(ds.schema.getMutationType()!, 0), field.name, itemType) : pool(ds, itemType);
    return listAnswer(ds, items, args, conn !== null);
  }
  if (!source) return lookup(ds, field.name, named, args, rootKind === 'mutation');
  return refOf(ds, owner, index, field.name, named);
}

/** The dataset seed of a namespace: its seed and the data version (not the query). */
export function graphqlDatasetSeed(nsSeed: number = DEFAULT_SEED, dv: MockDataVersion = MOCK_DATA_VERSION): number {
  return hashSeed(nsSeed, 'graphql', dv);
}

/** The operation a GraphQL request runs (`query`, `mutation`, `subscription`); null when it does not parse or name one. */
export function graphqlOperationType(body: { query?: unknown; operationName?: unknown }): 'query' | 'mutation' | 'subscription' | null {
  if (typeof body.query !== 'string') return null;
  try {
    return getOperationAST(parse(body.query), typeof body.operationName === 'string' ? body.operationName : undefined)?.operation ?? null;
  } catch {
    return null;
  }
}

export async function handleGraphqlMock(model: GraphqlMockModel, body: { query?: string; variables?: Obj; operationName?: string }, opts: { nsSeed?: number; dv?: MockDataVersion } = {}): Promise<unknown> {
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
  const ds: Dataset = { schema, seed: graphqlDatasetSeed(opts.nsSeed, opts.dv), faker: seededFaker(0), cache: new Map() };
  const fieldResolver: GraphQLFieldResolver<unknown, unknown> = (source, args, _ctx, info) => {
    if (source instanceof Entity) {
      const field = source.type.getFields()[info.fieldName];
      return field ? resolve(ds, source, field, args, null) : null;
    }
    if (isObj(source) && info.fieldName in source) return source[info.fieldName];
    if (info.path.prev !== undefined) return null;
    const field = info.parentType.getFields()[info.fieldName];
    return field ? resolve(ds, null, field, args, info.operation.operation === 'mutation' ? 'mutation' : 'query') : null;
  };
  const typeResolver: GraphQLTypeResolver<unknown, unknown> = (value, _ctx, _info, abstract) => {
    if (value instanceof Entity) return value.type.name;
    if (isObj(value) && typeof value.__typename === 'string') return value.__typename;
    return schema.getPossibleTypes(abstract)[0]?.name;
  };
  const res = await execute({ schema, document, rootValue: null, ...(body.variables ? { variableValues: body.variables } : {}), ...(body.operationName ? { operationName: body.operationName } : {}), fieldResolver, typeResolver });
  return JSON.parse(JSON.stringify(res));
}
