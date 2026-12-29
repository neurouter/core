/**
 * Overlay response paths read against a tool's response schema (publish/validate warnings): a path in `include`,
 * `exclude`, `redact` or `flatten` that cannot match anything the tool returns is a typo or a wrong list prefix, and
 * would silently do nothing. A plain key that meets a list applies to each item (the rule shaping follows for
 * include, exclude and redact; flatten needs `[]`), so `personalId` matches a list of people. Undecidable schemas (free-form objects, unions without the key) never warn.
 */
import type { Diagnostic, OverlayToolEntry, ToolDef } from '@neurouter/shared';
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

/**
 * Warnings for one overlay entry over the tools it selected (before shaping): a path that can match none of their
 * response schemas (tools without a response schema are skipped), and `strict` on tools that end up with no
 * `include` (call it after every entry applied).
 */
export function lintResponseEntry(selector: string, r: Response, tools: ToolDef[], lineOf: (selector: string) => number | undefined): Diagnostic[] {
  const out: Diagnostic[] = [];
  const line = lineOf(selector);
  const withSchema = tools.filter((t) => isObj(t.outputSchema));
  if (withSchema.length) {
    for (const { kind, path } of responsePaths(r)) {
      const problems = withSchema.map((t) => responsePathProblem(t.outputSchema as Schema, path, kind !== 'flatten'));
      if (problems.some((p) => p === null)) continue;
      const where = withSchema.length === 1 ? `the response of ${withSchema[0]!.name}` : `the responses of the ${withSchema.length} tools it selects`;
      out.push({ severity: 'warning', code: 'overlay_response_path', message: `${selector}: response.${kind} "${path}" matches nothing in ${where}; ${problems[0]}`, overlayPath: `tools["${selector}"].response.${kind}`, ...(line !== undefined ? { line } : {}) });
    }
  }
  if (r.strict && tools.length && tools.every((t) => !t.shaping?.include?.length)) {
    out.push({ severity: 'warning', code: 'overlay_response_strict', message: `${selector}: response.strict has no effect without response.include (strict makes include the most a call can return)`, overlayPath: `tools["${selector}"].response.strict`, ...(line !== undefined ? { line } : {}) });
  }
  return out;
}
