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
 * Several arrays: arrays that only describe the result set (`facets`, `aggregations`) are not content, and an array
 * that a count names (`recordCount` ↔ `records`, `total_items` ↔ `items`, `num_results` ↔ `results`) is the content;
 * the rule above then applies to the one array left (a search API's `{resultCount, records[], facets[], status}`).
 * Two content arrays that no count tells apart are no list.
 *
 * A tool whose URL names one object (`toolListKey`: an HTTP GET whose path ends in a path parameter and that takes no
 * paging parameter, `GET /repos/{owner}/{repo}/git/trees/{tree_sha}`) returns that object: a wrapper-shaped value
 * (`{sha, url, truncated, tree[]}`) is the object, not a page of its array. A bare array stays a list.
 *
 * The compiled output schema decides first; the value only when the schema is missing or not an object/array. An
 * operation marked `x-neurouter-list: false` (kept on its output schema) answers one object, whatever its shape.
 */
import type { ToolDef } from '@neurouter/shared';
import { defsOf, derefSchema } from './openapi/schema.js';
import { isObj, jsonBytes } from './util.js';

type Schema = Record<string, unknown>;

/** Keys that only describe a page (totals, cursors, links): a wrapper whose other keys are all such is a list. */
export const PAGE_META_KEY = /^(total|count|next|prev|previous|cursor|page|more|has_?more|offset|limit|links?|meta|incomplete_results|object|url|start|end|size)|(total|count|cursor|token|page|url|more)$/i;

/** Keys that name one entity: an object with one is that entity, never a list wrapper. */
export const IDENTITY_KEY = /^(_?id|uuid|guid)$/i;

/** Arrays that describe a result set rather than hold it: search facets and aggregations. */
export const RESULT_FACET_KEY = /^(facets?|facet_?counts|aggregations?|aggs)$/i;

/** `recordCount`, `record_count`, `total_records`, `totalRecords`, `num_records` → `record`; null for other keys. */
function countedStem(key: string): string | null {
  const m = /^(.+?)_?(?:count|total)$/i.exec(key) ?? /^(?:total|num|number_?of|count)_?(.+)$/i.exec(key);
  return m ? m[1]!.toLowerCase().replace(/_/g, '') : null;
}

const singularOf = (k: string): string => k.toLowerCase().replace(/_/g, '').replace(/(ies)$/, 'y').replace(/(s)$/, '');

/**
 * Of several arrays, the one that holds the content: facets and aggregations are left out, and of what remains the
 * one a count names, when one does. The array key, or null when no single array is left.
 */
function contentArray(arrays: string[], keys: string[]): string | null {
  if (arrays.length === 1) return arrays[0]!;
  const content = arrays.filter((k) => !RESULT_FACET_KEY.test(k));
  if (content.length === 1) return content[0]!;
  const stems = new Set(keys.map(countedStem).filter((x): x is string => !!x).map(singularOf));
  const named = content.filter((k) => stems.has(singularOf(k)));
  return named.length === 1 ? named[0]! : null;
}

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
  if (s['x-neurouter-list'] === false) return false;
  const wrapped = s['x-neurouter-wrapped'];
  if (typeof wrapped === 'string' && isObj(s.properties) && isObj((s.properties as Schema)[wrapped])) s = derefSchema((s.properties as Schema)[wrapped], defs);
  if (s['x-neurouter-list'] === false) return false;
  if (isArrayType(s)) return { key: null };
  if (!isObj(s.properties)) return s.type === 'object' ? false : null;
  const props = Object.entries(s.properties as Record<string, unknown>).map(([k, v]) => [k, isObj(v) ? derefSchema(v, defs) : {}] as const);
  const arrays = props.filter(([, v]) => isArrayType(v)).map(([k]) => k);
  const key = contentArray(arrays, props.map(([k]) => k));
  if (key === null) return false;
  const arr = props.find(([k]) => k === key)![1];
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
  const k = contentArray(
    keys.filter((x) => Array.isArray(v[x])),
    keys,
  );
  if (k === null) return null;
  const others = keys.filter((x) => x !== k);
  if (others.some((x) => IDENTITY_KEY.test(x))) return null;
  const items = v[k] as unknown[];
  if (others.every((x) => PAGE_META_KEY.test(x))) return { items, key: k };
  return jsonBytes(items) * 2 >= jsonBytes(v) ? { items, key: k } : null;
}

/** Query parameters that page a list (page size, page number, offset, cursor). */
const PAGING_PARAM = /^(limit|per_?page|page_?size|pagesize|max_?results|page|page_?number|offset|start|cursor|after|before|starting_after|ending_before|page_?token|next_?token|continuation_?token)$/i;

/**
 * An HTTP GET whose path ends in a path parameter (`/alerts/{alert_number}`, `/Accounts/{Sid}.json`) and that takes no
 * paging parameter and has no detected pagination: the URL names one object.
 */
export function namesOneObject(t: Pick<ToolDef, 'binding'>): boolean {
  const b = t.binding;
  if (b.type !== 'http' || b.method !== 'GET' || b.pagination) return false;
  if (!/\{[^}/]+\}(\.[A-Za-z0-9]+)?\/?$/.test(b.pathTemplate)) return false;
  return !b.params.some((p) => p.in === 'query' && PAGING_PARAM.test(p.name));
}

/** A tool's list shape (`schemaListKey` of its output schema), except that a tool whose URL names one object is no list wrapper. */
export function toolListKey(t: Pick<ToolDef, 'binding' | 'outputSchema'>): { key: string | null } | false | null {
  const s = schemaListKey(t.outputSchema);
  return s && s.key !== null && namesOneObject(t) ? false : s;
}
