/**
 * Contract 2, tool mode: `where` on list tools. Neurouter keeps the items whose fields match, after the API call and
 * before the size cut, and says how many it scanned and matched (`page.filter`).
 *
 * `where` is `{field: value | {eq|in|ne|gt|gte|lt|lte|contains|exists}}`. Fields are dot paths per item, on the item
 * as the agent sees it (overlay shaping applied, not the default `fields` projection). A path through an array matches
 * when any element matches. Strings compare case-insensitively; numbers and numeric strings compare as numbers; range
 * operators also compare dates (ISO 8601). All conditions must hold. A field no scanned item has is reported
 * (`unknown_fields`), never silently matched against nothing.
 */
import type { PageFilter } from '../envelope/types.js';
import { itemsOf } from './plan.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export type Scalar = string | number | boolean | null;
export type Cond = { eq: unknown } | { in: unknown[] } | { ne: unknown } | { contains: string } | { exists: boolean } | { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string };
export type Where = Record<string, Cond>;

/**
 * Whether list tools take `where` for this server: contract 2 with `exposure.listFilters: true` (default off: in the
 * agent runs it was used rarely and did not change success measurably, so it is opt-in).
 */
export function listFiltersOn(c: { contract?: number | undefined; bundle: { server: { exposure: { listFilters?: boolean | undefined } } } }): boolean {
  return c.contract === 2 && c.bundle.server.exposure.listFilters === true;
}

/** The size bound of the `where` schema (bytes of JSON), which every contract-2 list tool carries in tools/list. */
export const WHERE_SCHEMA_MAX_BYTES = 320;
/** At most this many fields in one `where`. */
export const WHERE_MAX_FIELDS = 10;
const RANGE = ['gt', 'gte', 'lt', 'lte'] as const;

/** The one copy-ready example shown to agents (tool schema and search hits). */
export const WHERE_EXAMPLE = '{"status":"failed","amount":{"gte":1000}}';

/**
 * The typed input schema of `where`: a map of field → a value or one operator object (operators listed, nothing else
 * allowed). Kept small: it is on every list tool. The full rules are checked by `parseWhere`.
 */
export function whereSchema(): Record<string, unknown> {
  return {
    type: 'object',
    description: `Keep matching items (dot paths), e.g. ${WHERE_EXAMPLE}`,
    // each field: a value, or one object of these operators (nothing else)
    additionalProperties: {
      properties: { in: { type: 'array' }, ne: {}, gt: {}, gte: {}, lt: {}, lte: {}, contains: { type: 'string' }, exists: { type: 'boolean' }, eq: {} },
      additionalProperties: false,
    },
  };
}

const isScalar = (v: unknown): v is Scalar => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const isBound = (v: unknown): boolean => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '');
const USAGE = 'use a value, or one of {"in":[…]}, {"ne":x}, {"gt"|"gte"|"lt"|"lte":n}, {"contains":"s"}, {"exists":true}';

/** Normalizes the agent's `where` into conditions, or one issue for the first malformed part. */
export function parseWhere(v: unknown): { where: Where | null; issue: string | null } {
  if (v === undefined || v === null) return { where: null, issue: null };
  if (!isObj(v)) return { where: null, issue: `must be an object {field: value | {op: value}}, e.g. ${WHERE_EXAMPLE}` };
  const entries = Object.entries(v);
  if (entries.length > WHERE_MAX_FIELDS) return { where: null, issue: `at most ${WHERE_MAX_FIELDS} fields` };
  const out: Where = {};
  for (const [k, c] of entries) {
    if (!k.trim() || k.length > 200) return { where: null, issue: `invalid field ${JSON.stringify(k.slice(0, 40))}` };
    if (isScalar(c)) {
      out[k] = { eq: c };
      continue;
    }
    if (!isObj(c)) return { where: null, issue: `${k}: ${USAGE}` };
    const ops = Object.keys(c);
    const one = ops.length === 1 ? ops[0]! : null;
    if (one === 'eq' && isScalar(c.eq)) out[k] = { eq: c.eq };
    else if (one === 'ne' && isScalar(c.ne)) out[k] = { ne: c.ne };
    else if (one === 'in' && Array.isArray(c.in) && c.in.length <= 50 && c.in.every(isScalar)) out[k] = { in: c.in };
    else if (one === 'contains' && typeof c.contains === 'string') out[k] = { contains: c.contains };
    else if (one === 'exists' && typeof c.exists === 'boolean') out[k] = { exists: c.exists };
    else if (ops.length && ops.every((x) => (RANGE as readonly string[]).includes(x)) && ops.every((x) => isBound(c[x]))) out[k] = Object.fromEntries(ops.map((x) => [x, c[x]])) as Cond;
    else return { where: null, issue: `${k}: ${USAGE}` };
  }
  return { where: Object.keys(out).length ? out : null, issue: null };
}

/** The values at a dot path of one item (through arrays: every element). Empty when the path does not exist. */
export function valuesAt(item: unknown, path: string): unknown[] {
  let cur: unknown[] = [item];
  for (const seg of path.replace(/\[\d*\]/g, '').split('.').filter(Boolean)) {
    const next: unknown[] = [];
    for (const v of cur) {
      if (Array.isArray(v)) {
        for (const x of v) if (isObj(x) && seg in x) next.push(x[seg]);
      } else if (isObj(v) && seg in v) next.push(v[seg]);
    }
    cur = next;
  }
  // a path that ends on an array matches by its elements
  return cur.flatMap((x) => (Array.isArray(x) ? x : [x]));
}

const num = (v: unknown): number | null => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : null);

function same(a: unknown, b: unknown): boolean {
  if (a === null || b === null) return a === b;
  const x = num(a);
  const y = num(b);
  if (x !== null && y !== null && (typeof a === 'number' || typeof b === 'number')) return x === y;
  if (typeof a === 'boolean' || typeof b === 'boolean') return String(a).toLowerCase() === String(b).toLowerCase();
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  return false;
}

function compare(a: unknown, b: unknown): number | null {
  const x = num(a);
  const y = num(b);
  if (x !== null && y !== null) return x - y;
  if (typeof a === 'string' && typeof b === 'string') {
    const da = Date.parse(a);
    const db = Date.parse(b);
    if (!Number.isNaN(da) && !Number.isNaN(db)) return da - db;
  }
  return null;
}

/** Whether one item matches every condition. */
export function matches(item: unknown, where: Where): boolean {
  for (const [path, c] of Object.entries(where)) {
    const vals = valuesAt(item, path);
    if ('exists' in c) {
      if (vals.some((v) => v !== null && v !== undefined) !== c.exists) return false;
    } else if ('eq' in c) {
      if (!vals.some((v) => same(v, c.eq))) return false;
    } else if ('in' in c) {
      if (!vals.some((v) => c.in.some((x) => same(v, x)))) return false;
    } else if ('ne' in c) {
      if (vals.some((v) => same(v, c.ne))) return false;
    } else if ('contains' in c) {
      const needle = c.contains.toLowerCase();
      if (!vals.some((v) => (typeof v === 'string' || typeof v === 'number') && String(v).toLowerCase().includes(needle))) return false;
    } else {
      const r = c as Record<(typeof RANGE)[number], unknown>;
      const ok = vals.some((v) =>
        RANGE.every((op) => {
          if (r[op] === undefined) return true;
          const d = compare(v, r[op]);
          if (d === null) return false;
          return op === 'gt' ? d > 0 : op === 'gte' ? d >= 0 : op === 'lt' ? d < 0 : d <= 0;
        }),
      );
      if (!ok) return false;
    }
  }
  return true;
}

/** A value with its list replaced (the root array or the only array property). */
function withItems(v: unknown, items: unknown[]): unknown {
  if (Array.isArray(v)) return items;
  const list = itemsOf(v);
  if (!list || !isObj(v)) return v;
  const key = Object.keys(v).find((k) => v[k] === list)!;
  return { ...v, [key]: items };
}

export interface WhereResult {
  /** the raw value with only the matching items */
  body: unknown;
  /** the shaped (agent-view) value with only the matching items */
  view: unknown;
  matched: number;
  scanned: number;
  /** `where` fields that no scanned item has */
  unknown: string[];
  /** fields the scanned items do have (top level, for the hint) */
  available: string[];
}

/**
 * Filters a list: conditions are tested on the agent's view of each item (`view`, shaped without limits), and the
 * same items are kept in the raw value (`body`; the two lists are item for item). Null when the value has no list.
 */
export function applyWhere(body: unknown, view: unknown, where: Where): WhereResult | null {
  const viewItems = itemsOf(view);
  if (!viewItems) return null;
  const rawItems = itemsOf(body);
  const keep = viewItems.map((it) => matches(it, where));
  const pick = <T>(xs: T[]) => xs.filter((_, i) => keep[i]);
  const unknown = viewItems.length ? Object.keys(where).filter((p) => !viewItems.some((it) => valuesAt(it, p).length > 0)) : [];
  const available = [...new Set(viewItems.slice(0, 20).flatMap((it) => (isObj(it) ? Object.keys(it) : [])))];
  return {
    body: rawItems && rawItems.length === viewItems.length ? withItems(body, pick(rawItems)) : withItems(view, pick(viewItems)),
    view: withItems(view, pick(viewItems)),
    matched: keep.filter(Boolean).length,
    scanned: viewItems.length,
    unknown,
    available,
  };
}

/**
 * `response.strict`: the `where` fields that some item has only outside the overlay's `include` (`limited`: the items
 * with include applied; `whole`: without it). Those are refused, so a filter cannot read what the tool may not return.
 */
export function whereOutsideInclude(limited: unknown, whole: unknown, where: Where): string[] {
  const inside = itemsOf(limited) ?? [];
  const all = itemsOf(whole) ?? [];
  return Object.keys(where).filter((p) => !inside.some((it) => valuesAt(it, p).length > 0) && all.some((it) => valuesAt(it, p).length > 0));
}

/** `page.filter` for a filtered list. */
export function pageFilter(r: Pick<WhereResult, 'matched' | 'scanned' | 'unknown'>, moreUpstream: boolean): PageFilter {
  return { matched: r.matched, scanned: r.scanned, more_upstream: moreUpstream, ...(r.unknown.length ? { unknown_fields: r.unknown } : {}) };
}

/** The short hint of a filtered list. */
export function whereHint(r: Pick<WhereResult, 'matched' | 'scanned' | 'unknown' | 'available'>, moreUpstream: boolean): string {
  const counts = `where: ${r.matched} of ${r.scanned} items match`;
  const scope = moreUpstream ? '; the API has more items: page.next_cursor (same where) filters the next page.' : ' (all items scanned).';
  const unknown = r.unknown.length ? ` No item has ${r.unknown.slice(0, 3).join(', ')}. Item fields: ${r.available.slice(0, 8).join(', ')}.` : '';
  return `${counts}${scope}${unknown}`;
}
