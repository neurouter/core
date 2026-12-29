/**
 * Overlay response paths read against a tool's response schema (publish/validate warnings): a path in `include`,
 * `exclude`, `redact` or `flatten` that cannot match anything the tool returns is a typo or a wrong list prefix, and
 * would silently do nothing. A plain key that meets a list applies to each item (the rule shaping follows for
 * include, exclude and redact; flatten needs `[]`), so `personalId` matches a list of people. Undecidable schemas (free-form objects, unions without the key) never warn.
 */
import { getNamedType, isInterfaceType, isListType, isNonNullType, isObjectType, isUnionType, type GraphQLNamedType, type GraphQLOutputType, type GraphQLSchema } from 'graphql';
import type { Diagnostic, GraphqlBinding, OverlayToolEntry, ToolDef } from '@neurouter/shared';
import { defRefName, defsOf } from '../openapi/schema.js';
import { isObj } from '../util.js';
import { parsePath, type PathSeg } from './paths.js';

type Schema = Record<string, unknown>;
type Match = { ok: 'yes' | 'unknown' } | { ok: 'no'; available: string[] };

const YES: Match = { ok: 'yes' };
const UNKNOWN: Match = { ok: 'unknown' };

function deref(s: unknown, defs: Schema): Schema | null {
  let cur = s;
  for (let i = 0; i < 16 && isObj(cur); i++) {
    const n = defRefName(cur.$ref);
    if (n === null) return cur;
    cur = defs[n];
  }
  return isObj(cur) && defRefName(cur.$ref) === null ? cur : null;
}

function match(s0: unknown, segs: PathSeg[], defs: Schema, perItem: boolean, depth = 0): Match {
  if (segs.length === 0) return YES;
  if (depth > 32) return UNKNOWN;
  const s = deref(s0, defs);
  if (!s) return UNKNOWN;
  const branches = [...(Array.isArray(s.allOf) ? s.allOf : []), ...(Array.isArray(s.anyOf) ? s.anyOf : []), ...(Array.isArray(s.oneOf) ? s.oneOf : [])];
  if (branches.length) {
    const rs = branches.map((b) => match(b, segs, defs, perItem, depth + 1));
    const own = isObj(s.properties) || isObj(s.items) ? match({ ...s, allOf: undefined, anyOf: undefined, oneOf: undefined }, segs, defs, perItem, depth + 1) : null;
    const all = own ? [...rs, own] : rs;
    if (all.some((r) => r.ok === 'yes')) return YES;
    if (all.some((r) => r.ok === 'unknown')) return UNKNOWN;
    return { ok: 'no', available: [...new Set(all.flatMap((r) => (r.ok === 'no' ? r.available : [])))] };
  }
  const [head, ...rest] = segs as [PathSeg, ...PathSeg[]];
  const props = isObj(s.properties) ? (s.properties as Record<string, unknown>) : null;
  if (head.kind === 'each') {
    if (isObj(s.items)) return match(s.items, rest, defs, perItem, depth + 1);
    if (s.type === 'array' || (Array.isArray(s.type) && s.type.includes('array')) || (!props && s.type === undefined)) return UNKNOWN;
    return { ok: 'no', available: props ? Object.keys(props) : [] };
  }
  if (props && head.key in props) return match(props[head.key], rest, defs, perItem, depth + 1);
  // a plain key that meets a list applies to each item (include, exclude, redact; not flatten)
  if (isObj(s.items)) return perItem ? match(s.items, segs, defs, perItem, depth + 1) : { ok: 'no', available: [] };
  if (s.additionalProperties === true || isObj(s.additionalProperties) || isObj(s.patternProperties)) return UNKNOWN;
  if (!props) return s.type === undefined || s.type === 'object' ? UNKNOWN : { ok: 'no', available: [] };
  return { ok: 'no', available: Object.keys(props) };
}

/** The response schema paths are read against: the value inside an MCP wrapper (`x-neurouter-wrapped`). */
function responseRoot(schema: Schema): Schema {
  const w = schema['x-neurouter-wrapped'];
  return typeof w === 'string' && isObj(schema.properties) && isObj((schema.properties as Schema)[w]) ? ((schema.properties as Schema)[w] as Schema) : schema;
}

/** A path that would match: under the response's only list (`data[].x` for `x`), or without a wrong leading `[]`. */
function suggestion(root: Schema, path: string, defs: Schema, perItem: boolean): string | null {
  let segs: PathSeg[];
  try {
    segs = parsePath(path);
  } catch {
    return null;
  }
  if (segs[0]?.kind === 'each' && segs.length > 1 && match(root, segs.slice(1), defs, perItem).ok === 'yes') return path.replace(/^\[\]\.?/, '');
  if (!perItem && segs[0]?.kind === 'key' && isObj(deref(root, defs)?.items) && match(root, [{ kind: 'each' }, ...segs], defs, perItem).ok === 'yes') return `[].${path}`;
  const r = deref(root, defs);
  const props = r && isObj(r.properties) ? (r.properties as Record<string, unknown>) : {};
  const lists = Object.entries(props).filter(([, v]) => isObj(deref(v, defs)?.items));
  for (const [k, v] of lists) {
    const rel = segs[0]?.kind === 'each' ? segs.slice(1) : segs;
    if (rel.length && match((deref(v, defs) as Schema).items, rel, defs, perItem).ok === 'yes') return `${k}[].${path.replace(/^\[\]\.?/, '')}`;
  }
  return null;
}

/** null when the path can match (or the schema cannot tell); else why not, with a suggestion. */
export function responsePathProblem(schema: Schema, path: string, perItem = true): string | null {
  let segs: PathSeg[];
  try {
    segs = parsePath(path);
  } catch {
    return null; // syntax errors are reported by parseOverlay
  }
  const defs = defsOf(schema) as Schema;
  const root = responseRoot(schema);
  const m = match(root, segs, defs, perItem);
  if (m.ok !== 'no') return null;
  const s = suggestion(root, path, defs, perItem);
  if (s) return `did you mean "${s}"?`;
  return m.available.length ? `fields there: ${m.available.slice(0, 8).join(', ')}${m.available.length > 8 ? ', …' : ''}` : 'the response has no such field';
}

type Response = NonNullable<OverlayToolEntry['response']>;

/** Every path of a response entry, by its key (`include`, `exclude`, `redact`, `flatten`). */
export function responsePaths(r: Response): Array<{ kind: 'include' | 'exclude' | 'redact' | 'flatten'; path: string }> {
  return [
    ...(r.include ?? []).map((path) => ({ kind: 'include' as const, path })),
    ...(r.exclude ?? []).map((path) => ({ kind: 'exclude' as const, path })),
    ...(r.redact ?? []).map((path) => ({ kind: 'redact' as const, path })),
    ...Object.keys(r.flatten ?? {}).map((path) => ({ kind: 'flatten' as const, path })),
  ];
}

/** A path read against a GraphQL type (the API's full schema: `fields` can reach past the default selection). */
function gqlMatch(type: GraphQLOutputType, segs: PathSeg[], perItem: boolean, depth = 0): Match {
  if (segs.length === 0) return YES;
  if (depth > 32) return UNKNOWN;
  const t = isNonNullType(type) ? type.ofType : type;
  const [head, ...rest] = segs as [PathSeg, ...PathSeg[]];
  if (isListType(t)) {
    if (head.kind === 'each') return gqlMatch(t.ofType, rest, perItem, depth + 1);
    return perItem ? gqlMatch(t.ofType, segs, perItem, depth + 1) : { ok: 'no', available: [] };
  }
  if (head.kind === 'each') return isObjectType(t) || isInterfaceType(t) ? { ok: 'no', available: Object.keys(t.getFields()) } : { ok: 'no', available: [] };
  if (isObjectType(t) || isInterfaceType(t)) {
    const f = t.getFields()[head.key];
    return f ? gqlMatch(f.type, rest, perItem, depth + 1) : { ok: 'no', available: Object.keys(t.getFields()) };
  }
  if (isUnionType(t)) return UNKNOWN;
  return { ok: 'no', available: [] };
}

/** What a tool's response paths are read against: its JSON response schema, or (GraphQL tools) the result's type. */
export type ResponseShape = { kind: 'json'; schema: Schema } | { kind: 'graphql'; type: GraphQLOutputType };

/** The response shape of a tool: the GraphQL result type when the build has the schema, else the output schema. */
export function responseShapeOf(tool: ToolDef, graphqlSchema: GraphQLSchema | null): ResponseShape | null {
  if (tool.binding.type === 'graphql') {
    if (!graphqlSchema) return null;
    const b = tool.binding as GraphqlBinding;
    let type: GraphQLOutputType | undefined = b.operationType === 'mutation' ? (graphqlSchema.getMutationType() ?? undefined) : (graphqlSchema.getQueryType() ?? undefined);
    for (const k of b.resultPath) {
      const named: GraphQLNamedType | undefined = type ? getNamedType(type) : undefined;
      type = named && (isObjectType(named) || isInterfaceType(named)) ? named.getFields()[k]?.type : undefined;
    }
    return type ? { kind: 'graphql', type } : null;
  }
  return isObj(tool.outputSchema) ? { kind: 'json', schema: tool.outputSchema as Schema } : null;
}

function shapeProblem(shape: ResponseShape, path: string, perItem: boolean): string | null {
  if (shape.kind === 'json') return responsePathProblem(shape.schema, path, perItem);
  let segs: PathSeg[];
  try {
    segs = parsePath(path);
  } catch {
    return null;
  }
  const m = gqlMatch(shape.type, segs, perItem);
  if (m.ok !== 'no') return null;
  if (!perItem && segs[0]?.kind === 'key' && gqlMatch(shape.type, [{ kind: 'each' }, ...segs], perItem).ok === 'yes') return `did you mean "[].${path}"?`;
  if (segs[0]?.kind === 'each' && segs.length > 1 && gqlMatch(shape.type, segs.slice(1), perItem).ok === 'yes') return `did you mean "${path.replace(/^\[\]\.?/, '')}"?`;
  return m.available.length ? `fields there: ${m.available.slice(0, 8).join(', ')}${m.available.length > 8 ? ', …' : ''}` : 'the response has no such field';
}

/** A redact path that names a field flatten creates (redact also runs after flatten). */
function namesFlattenTarget(path: string, flatten: Record<string, string> | undefined): boolean {
  const targets = new Set(Object.values(flatten ?? {}));
  return path.split(/\.|\[\]/).some((k) => targets.has(k));
}

/**
 * Warnings for one overlay entry over the tools it selected, read against each tool's response before shaping (its
 * output schema; GraphQL tools: the result's type in the API schema): a path that is in none of their responses
 * (tools without one are skipped; redact also accepts fields flatten creates), and `strict` on tools that end up with
 * no `include`. Call it after every entry applied (it reads the merged shaping).
 */
export function lintResponseEntry(selector: string, r: Response, tools: ToolDef[], lineOf: (selector: string) => number | undefined, graphqlSchema: GraphQLSchema | null = null): Diagnostic[] {
  const out: Diagnostic[] = [];
  const line = lineOf(selector);
  const shaped = tools.map((t) => ({ t, shape: responseShapeOf(t, graphqlSchema) })).filter((x): x is { t: ToolDef; shape: ResponseShape } => x.shape !== null);
  if (shaped.length) {
    for (const { kind, path } of responsePaths(r)) {
      const problems = shaped.map(({ t, shape }) => (kind === 'redact' && namesFlattenTarget(path, t.shaping?.flatten) ? null : shapeProblem(shape, path, kind !== 'flatten')));
      if (problems.some((p) => p === null)) continue;
      const where = shaped.length === 1 ? `the response schema of ${shaped[0]!.t.name}` : `the response schemas of the ${shaped.length} tools it selects`;
      out.push({ severity: 'warning', code: 'overlay_response_path', message: `${selector}: response.${kind} "${path}" is not in ${where}; ${problems[0]}`, overlayPath: `tools["${selector}"].response.${kind}`, ...(line !== undefined ? { line } : {}) });
    }
  }
  if (r.strict && tools.length && tools.every((t) => !t.shaping?.include?.length)) {
    out.push({ severity: 'warning', code: 'overlay_response_strict', message: `${selector}: response.strict has no effect without response.include (strict makes include the most a call can return)`, overlayPath: `tools["${selector}"].response.strict`, ...(line !== undefined ? { line } : {}) });
  }
  return out;
}
