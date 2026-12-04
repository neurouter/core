/**
 * The list rule: which responses are lists, and where their items are. The envelope (`page`), paging, `fields`,
 * `where`, list fitting and scripts' `.items` all use it, so a response is a list everywhere or nowhere.
 *
 * A list is an array, or an object that wraps one (a "list wrapper"): it has exactly ONE array property, NO identity
 * key (`id`, `uuid`, …: an entity with one array field, such as a repository with `topics` or an order with line
 * `items`, is not a list), and the array is the content. The array is the content when every other key is paging
 * metadata (totals, cursors, links: `{data, has_more}`, `{items, next_cursor}`, also an empty page), or else
 *   - in a schema: the array holds objects (Slack `{ok, members[], response_metadata}`, GeoJSON
 *     `{type, features[]}`, `{resultCount, records[], status}`);
 *   - in a value: the array is at least half of the object's JSON (the conservative runtime fallback, used when a
 *     tool's output schema does not decide).
 *
 * The compiled output schema decides first; the value only when the schema is missing or not an object/array.
 */
import { defsOf, derefSchema } from './openapi/schema.js';
import { isObj, jsonBytes } from './util.js';

type Schema = Record<string, unknown>;

/** Keys that only describe a page (totals, cursors, links): a wrapper whose other keys are all such is a list. */
export const PAGE_META_KEY = /^(total|count|next|prev|previous|cursor|page|more|has_?more|offset|limit|links?|meta|incomplete_results|object|url|start|end|size)|(total|count|cursor|token|page|url|more)$/i;

/** Keys that name one entity: an object with one is that entity, never a list wrapper. */
export const IDENTITY_KEY = /^(_?id|uuid|guid)$/i;

/** Where a value's items are: the root (`key` null) or one property of a list wrapper. */
export interface ListSlot {
  items: unknown[];
  key: string | null;
}

/**
 * A schema's list shape: `{key: null}` for an array, `{key}` for a list wrapper, `false` for anything else that is an
 * object, `null` when the schema says nothing (missing, or neither object nor array). MCP output schemas that wrap a
 * non-object (`x-neurouter-wrapped`) are read through the wrapper.
 */
export function schemaListKey(schema: unknown): { key: string | null } | false | null {
  if (!isObj(schema)) return null;
  const defs = defsOf(schema);
  let s: Schema = derefSchema(schema, defs);
  const wrapped = s['x-neurouter-wrapped'];
  if (typeof wrapped === 'string' && isObj(s.properties) && isObj((s.properties as Schema)[wrapped])) s = derefSchema((s.properties as Schema)[wrapped], defs);
  if (isArrayType(s)) return { key: null };
  if (!isObj(s.properties)) return s.type === 'object' ? false : null;
  const props = Object.entries(s.properties as Record<string, unknown>).map(([k, v]) => [k, isObj(v) ? derefSchema(v, defs) : {}] as const);
  const arrays = props.filter(([, v]) => isArrayType(v));
  if (arrays.length !== 1) return false;
  const [key, arr] = arrays[0]!;
  const others = props.filter(([k]) => k !== key).map(([k]) => k);
  if (others.some((k) => IDENTITY_KEY.test(k))) return false;
  if (others.every((k) => PAGE_META_KEY.test(k))) return { key };
  const items = isObj(arr.items) ? derefSchema(arr.items, defs) : {};
  return holdsScalars(items) ? false : { key };
}

const isArrayType = (s: Schema): boolean => s.type === 'array' || (Array.isArray(s.type) && s.type.includes('array'));

/** An item schema of scalars only (strings, numbers, booleans). Unknown item schemas count as objects. */
function holdsScalars(s: Schema): boolean {
  const types = Array.isArray(s.type) ? (s.type as unknown[]).filter((t) => t !== 'null') : s.type === undefined ? [] : [s.type];
  return types.length > 0 && types.every((t) => t === 'string' || t === 'number' || t === 'integer' || t === 'boolean');
}

/**
 * The list in a value, by the rule above. `key` (a schema's wrapper key) is tried first, so a list tool's items are
 * found even when the value carries keys its schema does not declare.
 */
export function listSlot(v: unknown, key?: string | null): ListSlot | null {
  if (Array.isArray(v)) return { items: v, key: null };
  if (!isObj(v)) return null;
  if (key && Array.isArray(v[key])) return { items: v[key] as unknown[], key };
  const keys = Object.keys(v);
  const arrays = keys.filter((k) => Array.isArray(v[k]));
  if (arrays.length !== 1) return null;
  const k = arrays[0]!;
  const others = keys.filter((x) => x !== k);
  if (others.some((x) => IDENTITY_KEY.test(x))) return null;
  const items = v[k] as unknown[];
  if (others.every((x) => PAGE_META_KEY.test(x))) return { items, key: k };
  return jsonBytes(items) * 2 >= jsonBytes(v) ? { items, key: k } : null;
}
