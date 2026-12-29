/**
 * GraphQL (SDL or introspection JSON) → tool model (backend spec §8.3). One tool per field of the
 * root Query (read) and Mutation (write) types; subscriptions are skipped.
 */
import {
  astFromValue,
  buildClientSchema,
  buildSchema,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  print,
  valueFromASTUntyped,
  type GraphQLArgument,
  type GraphQLField,
  type GraphQLInputObjectType,
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
} from 'graphql';
import { Kind, parse as parseGraphql, type SelectionNode, type SelectionSetNode } from 'graphql';
import { isCredentialOperation, type Diagnostic, type GraphqlBinding, type JsonSchema, type ToolDef } from '@neurouter/shared';
import { toToolName, uniquify, destructiveVerb } from '../naming.js';
import { OMITTED_KEY } from '../openapi/schema.js';
import { isObj } from '../util.js';

export interface GraphqlCompileOutput {
  tools: ToolDef[];
  diagnostics: Diagnostic[];
  operationCount: number;
  title: string;
  schema: GraphQLSchema | null;
}

export function loadGraphqlSchema(text: string, format: 'graphql-sdl' | 'graphql-introspection'): GraphQLSchema {
  if (format === 'graphql-sdl') return buildSchema(text, { assumeValidSDL: false });
  const json = JSON.parse(text) as Record<string, unknown>;
  const data = (isObj(json.data) ? json.data : json) as unknown as Parameters<typeof buildClientSchema>[0];
  return buildClientSchema(data);
}

/** graphql 17 keeps argument defaults as `default: { value } | { literal }` (`defaultValue` in 16). */
export function argDefault(a: { defaultValue?: unknown; default?: { value?: unknown; literal?: unknown } }): unknown {
  if (a.defaultValue !== undefined) return a.defaultValue;
  const d = a.default;
  if (!d) return undefined;
  if (d.value !== undefined) return d.value;
  if (d.literal) {
    try {
      return valueFromASTUntyped(d.literal as Parameters<typeof valueFromASTUntyped>[0]);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function scalarSchema(name: string): JsonSchema {
  switch (name) {
    case 'String':
    case 'ID':
      return { type: 'string' };
    case 'Int':
      return { type: 'integer' };
    case 'Float':
      return { type: 'number' };
    case 'Boolean':
      return { type: 'boolean' };
    default:
      return { type: 'string', 'x-graphql-scalar': name };
  }
}

/**
 * Budget for one tool's input schema (the arguments plus `$defs`). Past it, the input types farthest from the
 * arguments become open stubs. `maxNodes` stays below the gateway's argument validator limit (2000 subschemas).
 * `maxDepth`: input types more than this many links away from an argument's own type are open stubs too. Every
 * tool repeats its `$defs` (MCP clients take each tool's input schema on its own), so a filter API whose inputs all
 * link to each other would otherwise list the whole filter graph in every tool: the argument's fields, the operators
 * on them (`StringWhere`) and the fields of directly linked types stay checked, deeper links accept any object.
 * `maxBytes` is each tool's total (P3, 0.3.8: it was 64 KB, and a 16-tool GraphQL API listed 197 KB of tools, 92 % of
 * it filter inputs): past it, linked filter types are open stubs. A filter type too wide for it (Linear's `IssueFilter`,
 * 71 fields) keeps its fields and their operators without descriptions, up to `hardMaxBytes`.
 */
export const GRAPHQL_INPUT_LIMITS = { maxBytes: 4 * 1024, hardMaxBytes: 16 * 1024, maxNodes: 1500, maxDepth: 2 };
/** Fields one tool's generated selection set may hold; past it, nested objects are no longer selected. */
export const GRAPHQL_SELECTION_LIMIT = 400;

/** The description's note on a tool whose default selection reached `GRAPHQL_SELECTION_LIMIT`. */
export const TRIMMED_NOTE = 'Default fields leave out some nested objects (selection limit); name the ones you need in `fields`.';

/** Input object types that can contain themselves (a cycle in the input type graph, e.g. `where: { and: [Where] }`). */
export function recursiveInputTypes(schema: GraphQLSchema): Set<string> {
  const edges = new Map<string, string[]>();
  for (const t of Object.values(schema.getTypeMap())) {
    if (!isInputObjectType(t)) continue;
    edges.set(t.name, [...new Set(Object.values(t.getFields()).map((f) => getNamedType(f.type)).filter(isInputObjectType).map((u) => u.name))]);
  }
  // Tarjan's strongly connected components, iterative (deep type chains must not exhaust the stack)
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out = new Set<string>();
  let next = 0;
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const work: Array<{ v: string; i: number }> = [{ v: root, i: 0 }];
    index.set(root, next);
    low.set(root, next++);
    stack.push(root);
    onStack.add(root);
    while (work.length) {
      const top = work[work.length - 1]!;
      const succ = edges.get(top.v) ?? [];
      if (top.i < succ.length) {
        const w = succ[top.i++]!;
        if (!index.has(w)) {
          index.set(w, next);
          low.set(w, next++);
          stack.push(w);
          onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) low.set(top.v, Math.min(low.get(top.v)!, index.get(w)!));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1]!.v;
        low.set(parent, Math.min(low.get(parent)!, low.get(top.v)!));
      }
      if (low.get(top.v) !== index.get(top.v)) continue;
      const scc: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === top.v) break;
      }
      if (scc.length > 1 || (edges.get(top.v) ?? []).includes(top.v)) for (const w of scc) out.add(w);
    }
  }
  return out;
}

/** Subschemas as the gateway's argument validator counts them (every object and array). */
function nodeCount(v: unknown): number {
  if (!v || typeof v !== 'object') return 0;
  let n = 1;
  for (const x of Array.isArray(v) ? v : Object.values(v)) n += nodeCount(x);
  return n;
}

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/**
 * An input object left out of a schema: any object is accepted (the API still validates it). `brief`: without the
 * description (a tool whose filter types link to dozens of others; the title and the omitted marker still name it).
 */
function inputStub(name: string, why: 'size' | 'depth' = 'size', brief = false): JsonSchema {
  const reason = why === 'depth' ? 'nested too deep to include; the API checks it' : 'too large to include';
  return { type: 'object', title: name, ...(brief ? {} : { description: `A ${name} object (schema omitted: ${reason})` }), [OMITTED_KEY]: name };
}

/** An input object whose fields are all scalars and enums (`StringComparator`, `IntWhere`): the operators of a filter. */
function isLeafInput(t: GraphQLInputObjectType): boolean {
  return Object.values(t.getFields()).every((f) => !isInputObjectType(getNamedType(f.type)));
}

/** Links from the arguments' own input types (0) to every input type below them (shortest path). */
function inputDistances(args: readonly GraphQLArgument[]): Map<string, number> {
  const dist = new Map<string, number>();
  let frontier: GraphQLInputObjectType[] = [];
  for (const a of args) {
    const r = getNamedType(a.type);
    if (isInputObjectType(r) && !dist.has(r.name)) {
      dist.set(r.name, 0);
      frontier.push(r);
    }
  }
  for (let d = 1; frontier.length; d++) {
    const next: GraphQLInputObjectType[] = [];
    for (const t of frontier) {
      for (const f of Object.values(t.getFields())) {
        const u = getNamedType(f.type);
        if (!isInputObjectType(u) || dist.has(u.name)) continue;
        dist.set(u.name, d);
        next.push(u);
      }
    }
    frontier = next;
  }
  return dist;
}

export interface InputSchemaResult {
  /** the tool's input schema: the arguments, `required`, and `$defs` when types are shared or recursive */
  schema: JsonSchema;
  /** input types replaced by open stubs to keep the schema within GRAPHQL_INPUT_LIMITS */
  omitted: string[];
}

/**
 * The input schema of a field's arguments. Input objects are inlined where they occur once; a type that is
 * recursive or used more than once below the arguments goes to `$defs` once and is referenced
 * (`#/$defs/<Name>`), so a schema grows with the number of input types, never exponentially. Over
 * GRAPHQL_INPUT_LIMITS, the `$defs` farthest from the arguments become open stubs; if the arguments alone are
 * still too large, every nested type is referenced, and last the arguments' own input objects become stubs.
 */
export function argumentSchemas(args: readonly GraphQLArgument[], recursive: Set<string>, limits: { maxBytes: number; hardMaxBytes?: number; maxNodes: number; maxDepth?: number } = GRAPHQL_INPUT_LIMITS): InputSchemaResult {
  // nested uses of each input type (below the argument roots), each type expanded once
  const uses = new Map<string, number>();
  const expanded = new Set<string>();
  const count = (t: GraphQLInputObjectType): void => {
    for (const f of Object.values(t.getFields())) {
      const u = getNamedType(f.type);
      if (!isInputObjectType(u)) continue;
      uses.set(u.name, (uses.get(u.name) ?? 0) + 1);
      if (!expanded.has(u.name)) {
        expanded.add(u.name);
        count(u);
      }
    }
  };
  for (const a of args) {
    const r = getNamedType(a.type);
    if (isInputObjectType(r)) count(r);
  }
  const required = args.filter((a) => isNonNullType(a.type) && argDefault(a as never) === undefined).map((a) => a.name);
  const assemble = (properties: Record<string, JsonSchema>, defs: Record<string, JsonSchema>): JsonSchema => ({
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
    ...(Object.keys(defs).length ? { $defs: defs } : {}),
  });
  const hard = Math.max(limits.maxBytes, limits.hardMaxBytes ?? limits.maxBytes);
  const fits = (schema: JsonSchema, cap = limits.maxBytes) => jsonBytes(schema) <= cap && nodeCount(schema) <= limits.maxNodes;
  const dist = inputDistances(args);
  const tooDeep = (n: string) => (dist.get(n) ?? 0) > (limits.maxDepth ?? Infinity);

  const build = (mode: 'inline' | 'refs' | 'stubs', brief = false): InputSchemaResult | null => {
    const queue: GraphQLInputObjectType[] = [];
    const queued = new Set<string>();
    const stubbedRoots: string[] = [];
    const shared = (n: string) => mode !== 'inline' || recursive.has(n) || (uses.get(n) ?? 0) > 1;
    const emit = (t: GraphQLInputType, nested: boolean): JsonSchema => {
      if (isNonNullType(t)) return emit(t.ofType, nested);
      if (isListType(t)) return { type: 'array', items: emit(t.ofType as GraphQLInputType, nested) };
      if (isEnumType(t)) return { type: 'string', enum: t.getValues().map((v) => v.name), ...(t.description ? { description: t.description } : {}) };
      if (isScalarType(t)) return scalarSchema(t.name);
      if (isInputObjectType(t)) {
        if (mode === 'stubs' && !nested) {
          if (!stubbedRoots.includes(t.name)) stubbedRoots.push(t.name);
          return inputStub(t.name, 'size', brief);
        }
        if (nested && (shared(t.name) || tooDeep(t.name))) {
          if (!queued.has(t.name)) {
            queued.add(t.name);
            queue.push(t);
          }
          return { $ref: `#/$defs/${t.name}` };
        }
        return body(t);
      }
      return {};
    };
    const body = (t: GraphQLInputObjectType): JsonSchema => {
      const props: Record<string, JsonSchema> = {};
      const req: string[] = [];
      for (const f of Object.values(t.getFields())) {
        props[f.name] = { ...emit(f.type, true), ...(f.description && !brief ? { description: f.description } : {}) };
        if (isNonNullType(f.type) && argDefault(f as never) === undefined) req.push(f.name);
      }
      return { type: 'object', title: t.name, ...(t.description && !brief ? { description: t.description } : {}), properties: props, ...(req.length ? { required: req } : {}), additionalProperties: false };
    };
    const properties: Record<string, JsonSchema> = {};
    for (const a of args) {
      const dv = argDefault(a as never);
      properties[a.name] = { ...emit(a.type, false), ...(a.description ? { description: a.description } : {}), ...(dv !== undefined && dv !== null && !(typeof dv === 'object' && Object.keys(dv).length === 0) ? { default: dv } : {}) };
    }
    // Every referenced type gets a `$defs` entry: its full schema while the budget lasts (breadth-first from the
    // arguments, so nearer types keep theirs), else an open stub. Sizes are counted as they serialize inside the
    // assembled schema (`,"$defs":{…}`, one `"Name":…,` per entry), stubs reserved when a reference is made.
    const entry = (name: string, v: JsonSchema) => jsonBytes(v) + name.length + 4;
    const stubs = new Map<string, JsonSchema>();
    const reserve = (from: number) => {
      let b = 0;
      for (let i = from; i < queue.length; i++) {
        const n = queue[i]!.name;
        const st = inputStub(n, tooDeep(n) ? 'depth' : 'size', brief);
        stubs.set(n, st);
        b += entry(n, st);
      }
      return { bytes: b, nodes: queue.length - from };
    };
    const root = assemble(properties, {});
    const r0 = reserve(0);
    let bytes = jsonBytes(root) + (queue.length ? 11 : 0) + r0.bytes;
    let nodes = nodeCount(root) + (queue.length ? 1 : 0) + r0.nodes;
    // the arguments alone do not fit: the caller retries with fewer types inline (brief: within the hard cap)
    if (mode !== 'stubs' && (bytes > (brief ? hard : limits.maxBytes) || nodes > limits.maxNodes)) return null;
    const full = new Map<string, JsonSchema>();
    // the operators of a filter (`StringWhere`, `IntComparator`) first, so a common filter (`{name: {eq: …}}`) stays
    // checked and described; then the linked filters (relations), nearest first, while the budget lasts
    const done = new Set<string>();
    const nextType = (): GraphQLInputObjectType | undefined => queue.find((t) => !done.has(t.name) && isLeafInput(t)) ?? queue.find((t) => !done.has(t.name));
    for (let t = nextType(); t; t = nextType()) {
      done.add(t.name);
      if (tooDeep(t.name)) continue; // stays a stub
      const before = queue.length;
      const b = body(t);
      const extra = reserve(before);
      const dBytes = entry(t.name, b) - entry(t.name, stubs.get(t.name)!) + extra.bytes;
      const dNodes = nodeCount(b) - 1 + extra.nodes;
      // brief: the operators of the arguments' filters may use the hard cap; everything else the tool's budget
      const cap = brief && isLeafInput(t) ? hard : limits.maxBytes;
      if (bytes + dBytes > cap || nodes + dNodes > limits.maxNodes) {
        // keep the stub; forget the references only this body made
        for (const u of queue.splice(before)) {
          queued.delete(u.name);
          stubs.delete(u.name);
        }
        continue;
      }
      full.set(t.name, b);
      bytes += dBytes;
      nodes += dNodes;
    }
    const defs: Record<string, JsonSchema> = {};
    const omitted: string[] = [...stubbedRoots];
    for (const t of queue) {
      const f = full.get(t.name);
      defs[t.name] = f ?? stubs.get(t.name)!;
      if (!f) omitted.push(t.name);
    }
    return { schema: assemble(properties, defs), omitted };
  };

  // the arguments alone too large with their input types inlined: reference every nested type instead;
  // still too large: the arguments' own input objects become stubs
  // still too large: without the descriptions of nested input fields and stubs (the arguments' own keep theirs);
  // last, the arguments' own input objects become stubs
  // a result that left a filter's operators out (`StringComparator`) is not taken while a brief one can keep them
  const leafOmitted = (x: InputSchemaResult) => x.omitted.some((n) => !tooDeep(n) && isLeafInputName(n));
  const isLeafInputName = (n: string) => {
    const t = byName.get(n);
    return !!t && isLeafInput(t);
  };
  const byName = new Map<string, GraphQLInputObjectType>();
  const collect = (t: GraphQLInputType): void => {
    const u = getNamedType(t);
    if (!isInputObjectType(u) || byName.has(u.name)) return;
    byName.set(u.name, u);
    for (const f of Object.values(u.getFields())) collect(f.type);
  };
  for (const a of args) collect(a.type);
  let r = build('inline');
  if (!r || !fits(r.schema)) r = build('refs');
  if (!r || !fits(r.schema) || leafOmitted(r)) r = build('refs', true) ?? r;
  if (!r || !fits(r.schema, hard)) r = build('stubs', true)!;
  return r;
}

function gqlTypeString(t: GraphQLInputType): string {
  if (isNonNullType(t)) return `${gqlTypeString(t.ofType)}!`;
  if (isListType(t)) return `[${gqlTypeString(t.ofType as GraphQLInputType)}]`;
  return (t as GraphQLNamedType).name;
}

function isConnection(t: GraphQLNamedType): boolean {
  if (!isObjectType(t)) return false;
  const f = t.getFields();
  if (!f.edges || !f.pageInfo) return false;
  const edge = getNamedType(f.edges.type);
  return isObjectType(edge) && !!edge.getFields().node;
}

/**
 * The list a connection's rows are read from: `nodes` when the connection has it (a list of the edges' node type, as
 * Linear, GitHub and Hot Chocolate offer), else `edges` (each `{ cursor, node }`). Only one is selected: both carry
 * the same rows, so selecting both sends every row twice and leaves the response with two arrays (not a list).
 */
export function connectionList(t: GraphQLNamedType): 'nodes' | 'edges' | null {
  if (!isConnection(t)) return null;
  const f = (t as GraphQLObjectType).getFields();
  const node = getNamedType((getNamedType(f.edges!.type) as GraphQLObjectType).getFields().node!.type);
  const nodes = f.nodes;
  return nodes && isObjectList(nodes.type) && getNamedType(nodes.type).name === node.name ? 'nodes' : 'edges';
}

interface Selected {
  text: string;
  schema: JsonSchema;
}

/** Fields a selection set may still add (`trimmed`: some were left out). */
export interface SelectionBudget {
  left: number;
  trimmed: boolean;
}

/** A list of objects (`[Row]`, `[Row!]!`): a relation that can hold any number of rows. */
function isObjectList(t: GraphQLOutputType): boolean {
  const inner = isNonNullType(t) ? t.ofType : t;
  return isListType(inner) && !isLeafType(getNamedType(inner));
}

/** Names a list wrapper carries next to its list (`{ totalCount, items }`, `{ nodes, pageInfo }`, `has_more`); not `country`. */
const WRAPPER_FIELD = /^(total|count|page|cursor|next|prev|has|offset|limit|size)(?![a-z])/;

/**
 * An object that wraps one list: a Relay connection, or exactly one list of objects whose other fields are counts,
 * cursors or page info. A query returning one is a list query, so its list is selected.
 */
export function isListWrapper(t: GraphQLNamedType): boolean {
  if (isConnection(t)) return true;
  if (!isObjectType(t)) return false;
  const fields = Object.values(t.getFields());
  const lists = fields.filter((f) => isObjectList(f.type));
  return lists.length === 1 && fields.every((f) => lists.includes(f) || WRAPPER_FIELD.test(f.name));
}

/**
 * Generates a selection set to `depth` levels (scalars + enums; objects recurse; connections detected), with at
 * most `budget.left` fields: once spent, further fields and nested objects are left out (`budget.trimmed`).
 * Below the root, lists of objects and connections (relations that can hold any number of rows, e.g. every
 * timetable row of every station) are not selected: they make a list query slow or time out upstream, and an agent
 * asks for them with `fields`. The root's own list, and the list of a root that wraps one, are selected.
 *
 * What the budget never cuts (R-03): a connection's page info and counts are selected before its rows, whatever the
 * rows spend (without `pageInfo` a list reports itself complete after its first page), and an object's own scalars
 * (its ids and names) are chosen before its nested objects. Fields are emitted in schema order, so a selection the
 * budget does not reach is the same as before.
 */
export function selectionFor(type: GraphQLOutputType, depth: number, indent = '  ', budget: SelectionBudget = { left: GRAPHQL_SELECTION_LIMIT, trimmed: false }, nested = false): Selected {
  const inner = isNonNullType(type) ? type.ofType : type;
  if (isListType(inner)) {
    // the items of a list are not list wrappers themselves
    const s = selectionFor(inner.ofType as GraphQLOutputType, depth, indent, budget, true);
    return { text: s.text, schema: { type: 'array', items: s.schema } };
  }
  const named = inner as GraphQLNamedType;
  if (isLeafType(named)) {
    const schema = isEnumType(named) ? { type: 'string', enum: named.getValues().map((v) => v.name) } : scalarSchema(named.name);
    return { text: '', schema };
  }
  if (isUnionType(named)) return { text: `{\n${indent}  __typename\n${indent}}`, schema: { type: 'object', properties: { __typename: { type: 'string' } } } };
  if (!(isObjectType(named) || isInterfaceType(named))) return { text: '{ __typename }', schema: { type: 'object' } };
  const fields = named.getFields();
  const connection = isConnection(named);
  // a connection's rows: `nodes` when it has them, else `edges` (never both)
  const rows = connectionList(named);
  // the one list of a root list wrapper (a connection's rows) is the result itself
  const ownList = !nested && isListWrapper(named);
  const candidates = Object.values(fields).filter((f) => {
    if (f.args.some((a) => isNonNullType(a.type))) return false;
    if (connection && (f.name === 'edges' || f.name === 'nodes') && f.name !== rows) return false;
    if (!isLeafType(getNamedType(f.type)) && (isObjectList(f.type) || isConnection(getNamedType(f.type))) && !(ownList && isObjectList(f.type)) && !(connection && f.name === rows)) return false;
    return true;
  });
  const chosen = new Map<string, { line: string; schema: JsonSchema }>();
  // 1. a connection's page info: always, before anything spends the budget
  const pageInfo = connection ? candidates.find((f) => f.name === 'pageInfo') : undefined;
  if (pageInfo) {
    const pi = getNamedType(pageInfo.type);
    const piFields = isObjectType(pi) ? pi.getFields() : {};
    const pick = ['hasNextPage', 'endCursor'].filter((n) => n in piFields);
    if (pick.length) {
      budget.left--;
      chosen.set('pageInfo', { line: `${indent}  pageInfo { ${pick.join(' ')} }`, schema: { type: 'object', properties: Object.fromEntries(pick.map((n) => [n, n === 'hasNextPage' ? { type: 'boolean' } : { type: 'string' }])) } });
    }
  }
  // 2. scalars (a connection's counts, an item's ids and names) while the budget lasts
  for (const f of candidates) {
    if (f === pageInfo || !isLeafType(getNamedType(f.type))) continue;
    // a connection's own scalars (`totalCount`) are page metadata: kept like its page info
    if (budget.left <= 0 && !connection) {
      budget.trimmed = true;
      break;
    }
    budget.left--;
    chosen.set(f.name, { line: `${indent}  ${f.name}`, schema: selectionFor(f.type, 0).schema });
  }
  // 3. nested objects (a connection's rows first) with what is left
  const objects = candidates.filter((f) => f !== pageInfo && !isLeafType(getNamedType(f.type)));
  if (connection) objects.sort((a, b) => Number(b.name === rows) - Number(a.name === rows));
  for (const f of objects) {
    if (budget.left <= 0) {
      budget.trimmed = true;
      break;
    }
    const childDepth = connection && f.name === rows ? depth : depth - 1;
    if (childDepth <= 0) continue;
    budget.left--;
    const sub = selectionFor(f.type, connection && f.name === 'edges' ? Math.max(depth, 2) : childDepth, `${indent}  `, budget, true);
    if (!sub.text) continue;
    chosen.set(f.name, { line: `${indent}  ${f.name} ${sub.text}`, schema: sub.schema });
  }
  const lines: string[] = [];
  const props: Record<string, JsonSchema> = {};
  for (const f of candidates) {
    const c = chosen.get(f.name);
    if (!c) continue;
    lines.push(c.line);
    props[f.name] = c.schema;
  }
  if (lines.length === 0) {
    lines.push(`${indent}  __typename`);
    props.__typename = { type: 'string' };
  }
  return { text: `{\n${lines.join('\n')}\n${indent}}`, schema: { type: 'object', ...(named.name ? { 'x-schema-name': named.name } : {}), properties: props } };
}

/**
 * The GraphQL literal of an argument's default (`false`, `10`, `ACTIVE`, `{ a: 1 }`), or undefined. The variable
 * must repeat it: `$includeDeleted: Boolean!` without `= false` is a required variable even though the argument
 * is optional, so the API refuses a call that leaves it out.
 */
export function argDefaultLiteral(a: GraphQLArgument): string | undefined {
  const d = a as unknown as { default?: { literal?: Parameters<typeof print>[0]; value?: unknown }; defaultValue?: unknown };
  try {
    if (d.default?.literal) return print(d.default.literal);
    const v = d.default ? d.default.value : d.defaultValue;
    if (v === undefined) return undefined;
    const ast = astFromValue(v, a.type);
    return ast ? print(ast) : undefined;
  } catch {
    return undefined;
  }
}

export function buildDocument(opType: 'query' | 'mutation', opName: string, field: GraphQLField<unknown, unknown>, selection: string): string {
  const vars = field.args.map((a) => {
    const dv = argDefaultLiteral(a);
    return `$${a.name}: ${gqlTypeString(a.type)}${dv !== undefined ? ` = ${dv}` : ''}`;
  });
  const callArgs = field.args.map((a) => `${a.name}: $${a.name}`);
  const sel = selection ? ` ${selection.trim()}` : '';
  return `${opType} ${opName}${vars.length ? `(${vars.join(', ')})` : ''} {\n  ${field.name}${callArgs.length ? `(${callArgs.join(', ')})` : ''}${sel}\n}`;
}

function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 300);
}

function listed(items: string[]): string {
  return `${items.slice(0, 10).join(', ')}${items.length > 10 ? `, … ${items.length - 10} more` : ''}`;
}

export function compileGraphql(schema: GraphQLSchema, opts: { selectionDepth: number; endpointPath: string; maxTools: number }): GraphqlCompileOutput {
  const diagnostics: Diagnostic[] = [];
  const drafts: Array<Omit<ToolDef, 'name' | 'pySignature' | 'defHash'> & { baseName: string; field: GraphQLField<unknown, unknown> }> = [];
  let operationCount = 0;
  const recursive = recursiveInputTypes(schema);
  const trimmedInputs: string[] = [];
  const trimmedSelections: string[] = [];
  const sub = schema.getSubscriptionType();
  if (sub) diagnostics.push({ severity: 'info', code: 'subscriptions_skipped', message: `Subscription fields (${Object.keys(sub.getFields()).length}) are not exposed as tools` });
  for (const [rootType, root] of [
    ['Query', schema.getQueryType()],
    ['Mutation', schema.getMutationType()],
  ] as const) {
    if (!root) continue;
    for (const field of Object.values(root.getFields())) {
      operationCount++;
      const opType = rootType === 'Query' ? 'query' : 'mutation';
      const baseName = toToolName(field.name);
      try {
        const input = argumentSchemas(field.args, recursive);
        if (input.omitted.length) trimmedInputs.push(`${rootType}.${field.name}`);
        const budget: SelectionBudget = { left: GRAPHQL_SELECTION_LIMIT, trimmed: false };
        const sel = selectionFor(field.type, opts.selectionDepth, '  ', budget);
        if (budget.trimmed) trimmedSelections.push(`${rootType}.${field.name}`);
        const outSchema: JsonSchema = sel.schema.type === 'array' ? { type: 'object', properties: { items: sel.schema }, 'x-neurouter-wrapped': 'items' } : sel.schema.type === 'object' ? sel.schema : { type: 'object', properties: { data: sel.schema }, 'x-neurouter-wrapped': 'data' };
        const binding: GraphqlBinding = {
          type: 'graphql',
          operationType: opType,
          document: buildDocument(opType, baseName, field, sel.text),
          variables: field.args.map((a) => ({ arg: a.name, name: a.name })),
          resultPath: [field.name],
          endpointPath: opts.endpointPath,
        };
        const write = opType === 'mutation';
        // a selection the budget cut is said where the agent reads (every cut is signalled): the tool's description
        const note = budget.trimmed ? `\n${TRIMMED_NOTE}` : '';
        const own = field.description?.trim() || `${rootType}.${field.name}`;
        const max = 1024 - note.length;
        const desc = `${own.length > max ? `${own.slice(0, max - 1)}…` : own}${note}`;
        if (!field.description) diagnostics.push({ severity: 'warning', code: 'description_missing', message: `${rootType}.${field.name} has no description` });
        const words = baseName.split('_').join(' ');
        drafts.push({
          baseName,
          field,
          pyName: '',
          title: words.charAt(0).toUpperCase() + words.slice(1),
          description: desc,
          kind: 'graphql',
          inputSchema: input.schema,
          outputSchema: outSchema,
          binding,
          risk: { readOnly: !write, destructive: write && destructiveVerb(field.name) !== null, idempotent: !write, openWorld: true, write },
          tags: [],
          hidden: false,
          pinned: false,
          deprecated: field.deprecationReason != null,
          examples: [],
          sourceRef: { rootType, field: field.name },
          overlayApplied: [],
          key: `graphql:${rootType}.${field.name}`,
        });
      } catch (e) {
        // one field the compiler cannot handle must not take the whole schema down
        diagnostics.push({ severity: 'error', code: 'tool_compile_failed', message: `${rootType}.${field.name} could not be compiled: ${errorText(e)}`, pointer: `/${rootType}/${field.name}` });
      }
    }
  }
  if (trimmedInputs.length) diagnostics.push({ severity: 'info', code: 'input_schema_trimmed', message: `${trimmedInputs.length} tool input schema(s) leave nested input types open (any object, the API checks them): types more than ${GRAPHQL_INPUT_LIMITS.maxDepth} links below an argument's type, or past ${GRAPHQL_INPUT_LIMITS.maxBytes / 1024} KB per tool (${GRAPHQL_INPUT_LIMITS.hardMaxBytes / 1024} KB without descriptions for a wide filter) or ${GRAPHQL_INPUT_LIMITS.maxNodes} subschemas: ${listed(trimmedInputs)}` });
  if (trimmedSelections.length) diagnostics.push({ severity: 'info', code: 'selection_trimmed', message: `${trimmedSelections.length} generated selection set(s) reached ${GRAPHQL_SELECTION_LIMIT} fields; nested objects past it are not selected (an overlay \`graphql.selection\` can pick them): ${listed(trimmedSelections)}` });
  if (drafts.length > opts.maxTools) {
    diagnostics.push({ severity: 'error', code: 'too_many_tools', message: `The schema has ${drafts.length} root fields; the limit is ${opts.maxTools}.` });
    drafts.length = opts.maxTools;
  }
  const { names, collided } = uniquify(drafts.map((d) => d.baseName));
  for (const i of collided) diagnostics.push({ severity: 'warning', code: 'name_collision', message: `Tool name "${drafts[i]!.baseName}" is used more than once; renamed to "${names[i]}"` });
  // credential operations (sign-in, token refresh/revoke, SSO exchange) are hidden from agents: users sign in
  // through the environment's upstream auth (login_exchange), never by handing a password to an agent
  for (const d of drafts) {
    if (!isCredentialOperation({ name: d.baseName, binding: d.binding, inputSchema: d.inputSchema, outputSchema: d.outputSchema })) continue;
    d.hidden = true;
    d.tags = [...d.tags, 'auth'];
    diagnostics.push({ severity: 'info', code: 'credential_operation_hidden', message: `${d.sourceRef && 'rootType' in d.sourceRef ? d.sourceRef.rootType : 'Mutation'}.${d.field.name} exchanges credentials and is hidden from agents (configure login_exchange upstream auth instead)` });
  }
  const tools = drafts.map(({ baseName: _b, field, ...d }, i) => {
    const name = names[i]!;
    if (name !== _b) (d.binding as GraphqlBinding).document = buildDocument((d.binding as GraphqlBinding).operationType, name, field, selectionFor(field.type, opts.selectionDepth).text);
    return { ...d, name, pySignature: '', defHash: '' };
  });
  return { tools, diagnostics, operationCount, title: schema.description ?? 'GraphQL API', schema };
}

/** Rebuilds a tool's document with an overlay-provided selection set (`graphql.selection`). */
export function documentWithSelection(schema: GraphQLSchema, binding: GraphqlBinding, opName: string, selection: string): string | null {
  const root = binding.operationType === 'query' ? schema.getQueryType() : schema.getMutationType();
  const field = root?.getFields()[binding.resultPath[0] ?? ''];
  if (!field) return null;
  const sel = selection.trim().startsWith('{') ? selection.trim() : `{ ${selection.trim()} }`;
  return buildDocument(binding.operationType, opName, field, sel);
}

/** Scalar and enum fields of an object type (no required arguments), for a path that ends on an object. */
function leafFields(t: GraphQLNamedType): string[] {
  if (!(isObjectType(t) || isInterfaceType(t))) return ['__typename'];
  const out = Object.values(t.getFields())
    .filter((f) => isLeafType(getNamedType(f.type)) && !f.args.some((a) => isNonNullType(a.type)))
    .map((f) => f.name);
  return out.length ? out : ['__typename'];
}

interface FieldTree {
  [name: string]: FieldTree;
}

function printTree(tree: FieldTree, indent: string): string {
  const lines = Object.entries(tree).map(([k, sub]) => (Object.keys(sub).length ? `${indent}  ${k} ${printTree(sub, `${indent}  `)}` : `${indent}  ${k}`));
  return `{\n${lines.join('\n')}\n${indent}}`;
}

function mergeTree(into: FieldTree, from: FieldTree): void {
  for (const [k, v] of Object.entries(from)) mergeTree((into[k] ??= {}), v);
}

/** Adds a dot path below `t` to `tree`; false when a segment is not a field of the type (or needs arguments). */
/** The one field of an object type whose value is a single object (not a list, no required arguments), if exactly one. */
function singleObjectField(t: GraphQLNamedType): string | null {
  if (!(isObjectType(t) || isInterfaceType(t))) return null;
  const objs = Object.values(t.getFields()).filter((f) => {
    const inner = isNonNullType(f.type) ? f.type.ofType : f.type;
    const named = getNamedType(f.type);
    return !isListType(inner) && (isObjectType(named) || isInterfaceType(named)) && !f.args.some((a) => isNonNullType(a.type));
  });
  return objs.length === 1 ? objs[0]!.name : null;
}

function addPath(tree: FieldTree, t: GraphQLNamedType, segments: string[]): boolean {
  if (!(isObjectType(t) || isInterfaceType(t))) return false;
  const [head, ...rest] = segments;
  const f = head === undefined ? undefined : t.getFields()[head];
  if (!f || f.args.some((a) => isNonNullType(a.type))) return false;
  const named = getNamedType(f.type);
  if (isLeafType(named)) {
    if (rest.length) return false;
    tree[f.name] ??= {};
    return true;
  }
  const sub: FieldTree = tree[f.name] ?? {};
  const rows = connectionList(named);
  if (rest.length && rows && !(isObjectType(named) && rest[0]! in named.getFields())) {
    // a path through a connection to its rows' fields (`labels.name`): through `nodes`, else `edges.node`
    const edge = getNamedType((named as GraphQLObjectType).getFields().edges!.type) as GraphQLObjectType;
    const node = getNamedType(edge.getFields().node!.type);
    const into: FieldTree = {};
    if (!addPath(into, node, rest)) return false;
    mergeTree(sub, rows === 'nodes' ? { nodes: into } : { edges: { node: into } });
  } else if (rest.length) {
    if (!addPath(sub, named, rest)) return false;
  } else if (isConnection(named)) {
    // a connection named whole: its rows' scalars (`nodes`, else `edges.node`)
    const edge = getNamedType((named as GraphQLObjectType).getFields().edges!.type) as GraphQLObjectType;
    const node = getNamedType(edge.getFields().node!.type);
    const scalars = Object.fromEntries(leafFields(node).map((n) => [n, {}]));
    if (connectionList(named) === 'nodes') sub.nodes = scalars;
    else sub.edges = { node: scalars };
  } else for (const n of leafFields(named)) sub[n] ??= {};
  tree[f.name] = sub;
  return true;
}

/**
 * The document of a tool narrowed to the fields an agent asked for (contract 2 `fields`, dot paths per item on
 * lists), so the upstream computes and sends only those. Paths are read against the schema, so a field the
 * default selection leaves out (a nested list) can be asked for. A path that ends on an object selects its scalars.
 * On a list wrapper (a connection, `{ totalCount, items }`) the paths are per item of its list (per node on a
 * connection with `nodes`; per edge, `node.name` or `name`, on one without) and its counts and page info stay
 * selected. Null when no path names a field (the caller
 * keeps the default document); `unknown` lists the paths that name none.
 */
export function documentForFields(schema: GraphQLSchema, binding: GraphqlBinding, opName: string, fields: readonly string[], limits: DocumentLimits = {}): { document: string; unknown: string[] } | null {
  const root = binding.operationType === 'query' ? schema.getQueryType() : schema.getMutationType();
  const field = root?.getFields()[binding.resultPath[0] ?? ''];
  if (!field) return null;
  const named = getNamedType(field.type);
  if (!(isObjectType(named) || isInterfaceType(named))) return null;
  const top: FieldTree = {};
  let itemType: GraphQLNamedType = named;
  let items: FieldTree = top;
  let itemsAt: string[] = [];
  const resultIsList = isListType(isNonNullType(field.type) ? field.type.ofType : field.type);
  if (!resultIsList && isListWrapper(named)) {
    const wrapper = named as GraphQLObjectType;
    for (const f of Object.values(wrapper.getFields())) {
      if (isLeafType(getNamedType(f.type)) && !f.args.some((a) => isNonNullType(a.type))) top[f.name] = {};
    }
    if (isConnection(wrapper)) {
      const pi = getNamedType(wrapper.getFields().pageInfo!.type);
      const pick = isObjectType(pi) ? ['hasNextPage', 'endCursor'].filter((n) => n in pi.getFields()) : [];
      if (pick.length) top.pageInfo = Object.fromEntries(pick.map((n) => [n, {}]));
      const edge = getNamedType(wrapper.getFields().edges!.type) as GraphQLObjectType;
      if (connectionList(wrapper) === 'nodes') {
        items = top.nodes = {};
        itemsAt = ['nodes'];
        itemType = getNamedType(edge.getFields().node!.type);
      } else {
        items = top.edges = {};
        itemsAt = ['edges'];
        itemType = edge;
      }
    } else {
      const list = Object.values(wrapper.getFields()).find((f) => isObjectList(f.type))!;
      items = top[list.name] = {};
      itemsAt = [list.name];
      itemType = getNamedType(list.type);
    }
  }
  const unknown: string[] = [];
  let added = 0;
  for (const path of fields) {
    const segments = path.split('.').filter(Boolean);
    let ok = addPath(items, itemType, segments);
    // on a connection read through `edges`, `name` stands for `node.name`; through `nodes`, `node.name` for `name`
    if (!ok && isObjectType(itemType) && itemType.getFields().node && segments[0] !== 'node') ok = addPath(items, itemType, ['node', ...segments]);
    if (!ok && 'nodes' in top && items === top.nodes && segments[0] === 'node' && segments.length > 1) ok = addPath(items, itemType, segments.slice(1));
    // a payload with a single object field (a mutation's `{lastSyncId, issue, success}`): `identifier` stands for
    // `issue.identifier`, as the response projection reads it (P3-01)
    if (!ok && items === top && segments.length) {
      const inner = singleObjectField(itemType);
      if (inner && inner !== segments[0]) ok = addPath(items, itemType, [inner, ...segments]);
    }
    if (ok) added++;
    else unknown.push(path);
  }
  if (!added) return null;
  // the overlay's limits: never select excluded/redacted paths; with `response.strict`, the rows stay inside `include`
  if (limits.within?.length) {
    let allowed: KeyNode | undefined = keyTree(limits.within);
    for (const k of itemsAt) {
      if (!allowed || allowed.leaf) break;
      allowed = allowed.kids.get(k);
    }
    if (!allowed) return null;
    if (!allowed.leaf) {
      const kept = intersectTree(items, allowed);
      for (const k of Object.keys(items)) delete items[k];
      Object.assign(items, kept);
    }
  }
  for (const p of limits.omit ?? []) {
    const keys = overlayKeys(p);
    if (keys) removeKeys(top, keys);
  }
  let rows: FieldTree | undefined = top;
  for (const k of itemsAt) rows = rows?.[k];
  if (!rows || Object.keys(rows).length === 0 || Object.keys(top).length === 0) return null;
  return { document: buildDocument(binding.operationType, opName, field, printTree(top, '  ')), unknown };
}

/** What a `documentForFields` document may select, as overlay response paths on the tool's result (`nodes[].name`, `name`). */
export interface DocumentLimits {
  /** paths never selected (`exclude`, `redact`) */
  omit?: readonly string[];
  /** with `response.strict`: the rows select only these (`include`) */
  within?: readonly string[];
}

interface KeyNode {
  leaf: boolean;
  kids: Map<string, KeyNode>;
}

/** An overlay path as selection keys (lists are transparent in a selection set: `nodes[].name` → nodes, name). */
function overlayKeys(path: string): string[] | null {
  const keys = path.replace(/\[\]/g, '.').split('.').filter(Boolean);
  return keys.length && keys.every((k) => /^[_A-Za-z][_0-9A-Za-z]*$/.test(k)) ? keys : null;
}

function keyTree(paths: readonly string[]): KeyNode {
  const root: KeyNode = { leaf: false, kids: new Map() };
  for (const p of paths) {
    const keys = overlayKeys(p);
    if (!keys) continue;
    let cur = root;
    for (const k of keys) {
      let n = cur.kids.get(k);
      if (!n) cur.kids.set(k, (n = { leaf: false, kids: new Map() }));
      cur = n;
    }
    cur.leaf = true;
  }
  return root;
}

/** The part of a selection inside the allowed paths (an object selection that keeps nothing is dropped). */
function intersectTree(tree: FieldTree, allowed: KeyNode): FieldTree {
  const out: FieldTree = {};
  for (const [k, sub] of Object.entries(tree)) {
    const a = allowed.kids.get(k);
    if (!a) continue;
    if (a.leaf) out[k] = sub;
    else if (Object.keys(sub).length) {
      const kept = intersectTree(sub, a);
      if (Object.keys(kept).length) out[k] = kept;
    }
  }
  return out;
}

/** Removes a selection path; object selections left empty are removed too (a selection set cannot be empty). */
function removeKeys(tree: FieldTree, keys: string[]): void {
  const trail: Array<[FieldTree, string]> = [];
  let cur: FieldTree | undefined = tree;
  for (const k of keys.slice(0, -1)) {
    if (!cur?.[k]) return;
    trail.push([cur, k]);
    cur = cur[k];
  }
  const last = keys[keys.length - 1]!;
  if (!cur || !(last in cur)) return;
  delete cur[last];
  for (let i = trail.length - 1; i >= 0; i--) {
    const [parent, k] = trail[i]!;
    if (Object.keys(parent[k]!).length) break;
    delete parent[k];
  }
}

/**
 * A tool's document without the overlay's `exclude`/`redact` paths (response paths on the result, lists transparent:
 * `nodes[].personalId`), so the API never sends them, also when an agent asks for no `fields`. Object selections left
 * empty are dropped; a document that would select nothing, or does not parse, is returned as it is (the response is
 * shaped after the call either way).
 */
export function pruneDocument(document: string, omit: readonly string[]): string {
  const paths = omit.map(overlayKeys).filter((k): k is string[] => k !== null);
  if (!paths.length) return document;
  try {
    const ast = parseGraphql(document);
    let changed = false;
    const prune = (set: SelectionSetNode, ps: string[][]): SelectionSetNode | null => {
      const out: SelectionNode[] = [];
      for (const sel of set.selections) {
        if (sel.kind === Kind.FIELD) {
          const name = sel.alias?.value ?? sel.name.value;
          const mine = ps.filter((p) => p[0] === name);
          if (mine.some((p) => p.length === 1)) {
            changed = true;
            continue;
          }
          if (mine.length && sel.selectionSet) {
            const sub = prune(sel.selectionSet, mine.map((p) => p.slice(1)));
            if (!sub) changed = true;
            else out.push(sub === sel.selectionSet ? sel : { ...sel, selectionSet: sub });
          } else out.push(sel);
        } else if (sel.kind === Kind.INLINE_FRAGMENT) {
          const sub = prune(sel.selectionSet, ps);
          if (sub) out.push(sub === sel.selectionSet ? sel : { ...sel, selectionSet: sub });
        } else out.push(sel);
      }
      if (!out.length) return null;
      return out.length === set.selections.length && out.every((x, i) => x === set.selections[i]) ? set : { ...set, selections: out };
    };
    const definitions = ast.definitions.map((d) => {
      if (d.kind !== Kind.OPERATION_DEFINITION) return d;
      const root = d.selectionSet.selections.map((sel) => {
        if (sel.kind !== Kind.FIELD || !sel.selectionSet) return sel;
        const sub = prune(sel.selectionSet, paths);
        return sub && sub !== sel.selectionSet ? { ...sel, selectionSet: sub } : sub ? sel : null;
      });
      if (root.some((x) => x === null)) throw new Error('nothing left');
      return { ...d, selectionSet: { ...d.selectionSet, selections: root as SelectionNode[] } };
    });
    return changed ? print({ ...ast, definitions }) : document;
  } catch {
    return document;
  }
}
