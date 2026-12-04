import { opsMcpName, READ_RESULT, type ToolDef } from '@neurouter/shared';
import type { CursorPayload } from '../paging/cursor.js';
import { listSlot, namesOneObject, toolListKey } from '@neurouter/compiler';
import { clippedFields } from '../paging/fields.js';
import { itemsOf, type NextSignals } from '../paging/plan.js';
import { effectiveArgs, isPagingArg, requiredOf } from './relations.js';
import { BUDGET, type Page, type PageFilter, type Truncated } from './types.js';

/** What the compiler's `shapeResponse` reported about a Neurouter cut. */
export interface ShapeCut {
  totalItems?: number;
  returnedItems?: number;
  totalBytes: number;
  returnedBytes: number;
  fields?: string[];
}

/**
 * A list tool (contract-v2 §2.1), by the list rule (`@neurouter/compiler` `list-shape.ts`): the binding has a detected
 * pagination scheme, or the value is an array, or the shaped success schema is an array or a list wrapper (one array
 * property, no identity key, the array is the content). Without a schema that decides, the value does (conservative:
 * the array must be at least half of the object). An entity with one array field (an order with line `items`, a
 * repository with `topics`) is not a list, nor is the object a URL names (`GET …/{id}` without paging parameters).
 */
export function isListTool(t: ToolDef, value: unknown): boolean {
  if (t.binding.type === 'http' && t.binding.pagination) return true;
  if (Array.isArray(value)) return true;
  const bySchema = toolListKey(t);
  if (bySchema !== null) return bySchema !== false;
  // no schema decides: the value, unless the URL names one object (then only a bare array, above, is a list)
  return !namesOneObject(t) && listSlot(value) !== null;
}

const keyCache = new WeakMap<ToolDef, string | null>();

/** The list wrapper's array property that a tool's output schema names (null: a root array, or no schema says). */
export function listKeyOf(t: ToolDef): string | null {
  if (keyCache.has(t)) return keyCache.get(t)!;
  const s = toolListKey(t);
  const key = s ? s.key : null;
  keyCache.set(t, key);
  return key;
}

export interface ListView {
  page: Page;
  truncated: Truncated | null;
  hint?: string;
}

/** What the pipeline knows about paging for one list response (contract-v2 §2.1). */
export interface ListPaging {
  /** encodes a next position as `page.next_cursor` (null when cursors are unavailable) */
  encode: (p: CursorPayload) => string | null;
  /** the upstream's next-page signals (null when the items came from a stored result) */
  signals: NextSignals | null;
  /** the stored full value behind a Neurouter cut */
  handle: string | null;
  /** serving a stored result: items already served before this response, its total and the upstream page after it */
  stored?: { offset: number; length: number; total: number | null; then: Exclude<CursorPayload, { k: 'r' }> | null };
  /** the arguments Neurouter adds (left out of `scope` and widening hints) */
  own: string[];
  /** contract 2 `where`: what it kept. The upstream's next page is still offered when no item matched here, and
   * `total` is the matched count only when the API has no more */
  filter?: PageFilter;
}

/**
 * `page` for a list tool's success. `has_more` is always explicit: Neurouter cut the list, or the upstream signals a
 * next page (Link, cursor token, has_more, total, a full page). `next_cursor` is the signed cursor for the same tool
 * with the same other arguments: the rest of a Neurouter cut (stored result, 1 h), then the upstream's next page.
 * `total` is the upstream total, or the item count when this is the whole list. An empty page is final.
 */
export function listView(t: ToolDef, args: Record<string, unknown>, value: unknown, cut: ShapeCut | undefined, paging: ListPaging): ListView {
  const items = itemsOf(value, listKeyOf(t)) ?? [];
  const count = items.length;
  const neurouterCut = cut?.totalItems !== undefined && cut.returnedItems !== undefined && cut.totalItems > cut.returnedItems;
  const returned = neurouterCut ? cut!.returnedItems! : count;
  const sig = paging.signals;
  let has_more: boolean;
  let next: CursorPayload | null = null;
  let total: number | null;
  if (paging.stored) {
    const st = paging.stored;
    const served = st.offset + returned;
    has_more = count > 0 && (served < st.length || st.then !== null);
    next = served < st.length ? { k: 'r', h: paging.handle ?? '', n: served, t: st.total, then: st.then } : st.then;
    total = st.total;
  } else {
    const upMore = sig?.more ?? false;
    has_more = (count > 0 || Boolean(paging.filter)) && (neurouterCut || upMore);
    const upNext = upMore ? (sig?.next ?? null) : null;
    // filtered: the upstream's total counts unfiltered items, so only the matched count of a single page is a total
    total = paging.filter ? (!upMore && (sig?.first ?? true) ? paging.filter.matched : null) : (sig?.total ?? (!upMore && (sig?.first ?? true) ? (neurouterCut ? cut!.totalItems! : count) : null));
    if (neurouterCut && paging.handle) next = { k: 'r', h: paging.handle, n: returned, t: total, then: upNext };
    else if (upMore) next = upNext;
  }
  const next_cursor = has_more && next ? paging.encode(next) : null;
  const page: Page = { count, total, has_more, next_cursor };
  const own = new Set(paging.own);
  const visibleArgs = Object.fromEntries(Object.entries(args).filter(([k]) => !own.has(k)));
  if (count === 0 || neurouterCut) page.scope = effectiveArgs(t, visibleArgs);
  if (paging.filter) page.filter = paging.filter;
  // a filtered list says what `where` kept instead (its hint)
  const hint = count === 0 && !(paging.filter && paging.filter.scanned > 0) ? widenHint(t, visibleArgs, args) : undefined;
  return { page, truncated: null, ...(hint ? { hint } : {}) };
}

/**
 * `truncated` for any cut Neurouter made that the list fit did not already mark: every cut is signalled, never
 * silent (a GeoJSON FeatureCollection cut to 193 of 807 features used to come back with `truncated: null`).
 * - Clipped values (`cut.fields`): the clipped paths, and the same call with `fields` naming them (a projection that
 *   small is not clipped). Only when that would repeat this very call does `next` fall back to the stored value.
 * - Items cut from a list inside the value: how many, and the rest: the page cursor when the call has one, else the
 *   stored value from the first item not shown (`neurouter_read_result`, unlisted; arrays are read by item).
 * Null only when nothing was cut.
 */
export function clippedView(cut: ShapeCut, t: ToolDef, args: Record<string, unknown>, fieldsArg: string, handle: string | null, page?: { next_cursor: string | null; cursorArg: string | null }): Truncated | null {
  const omitted_bytes = Math.max(0, cut.totalBytes - cut.returnedBytes);
  const stored = (offset?: number): Truncated['next'] | null => (handle ? { tool: opsMcpName(READ_RESULT), args: { handle, ...(offset ? { offset } : {}) } } : null);
  if (cut.fields?.length) {
    const fields = clippedFields(cut.fields).slice(0, 20);
    const current = Array.isArray(args[fieldsArg]) ? (args[fieldsArg] as string[]) : null;
    const same = current !== null && fields.every((f) => current.includes(f));
    const next = same ? stored() : { tool: t.name, args: { ...args, [fieldsArg]: fields } };
    return next ? { fields: cut.fields.slice(0, 20), omitted_bytes, next } : null;
  }
  const cutItems = cut.totalItems !== undefined && cut.returnedItems !== undefined && cut.totalItems > cut.returnedItems;
  if (!cutItems && omitted_bytes === 0) return null;
  const rest = Object.fromEntries(Object.entries(args).filter(([k]) => k !== page?.cursorArg));
  const next = page?.next_cursor && page.cursorArg ? { tool: t.name, args: { ...rest, [page.cursorArg]: page.next_cursor } } : stored(cutItems ? cut.returnedItems : undefined);
  if (!next) return null;
  return { ...(cutItems ? { items_omitted: cut.totalItems! - cut.returnedItems! } : {}), omitted_bytes, next };
}

/** `0 matches. Widen: list_orders({"status":"refunded"})`: the same call without its most specific filter. */
export function widenHint(t: ToolDef, args: Record<string, unknown>, all: Record<string, unknown> = args): string | undefined {
  const req = new Set(requiredOf(t));
  const filters = Object.keys(args).filter((k) => !req.has(k) && !isPagingArg(k) && args[k] !== undefined);
  if (!filters.length) {
    const position = Object.keys(all).filter((k) => (isPagingArg(k) || k === 'nr_cursor') && !/limit|per_page|page_size/i.test(k));
    if (!position.length) return '0 items.';
    const first = Object.fromEntries(Object.entries(all).filter(([k]) => !position.includes(k)));
    const hint = `No items at this ${position.join('/')}. First page: ${t.name}(${JSON.stringify(first)})`;
    return hint.length <= BUDGET.hintChars ? hint : `No items at this ${position.join('/')}; drop it for the first page.`;
  }
  const wider = { ...args };
  delete wider[filters[filters.length - 1]!];
  const call = `${t.name}(${JSON.stringify(wider)})`;
  const hint = `0 matches for these filters (page.scope). Widen: ${call}`;
  return hint.length <= BUDGET.hintChars ? hint : '0 matches for these filters (page.scope). Remove a filter to widen.';
}

/** Up to `max` dotted paths of strings that look like instructions (prompt-injection scan). */
export function untrustedPaths(value: unknown, test: (s: string) => boolean, max = 3): string[] {
  const out: string[] = [];
  const budget = { n: 5000 };
  const walk = (v: unknown, path: string): void => {
    if (out.length >= max || budget.n-- <= 0) return;
    if (typeof v === 'string') {
      if (test(v)) out.push(path || '(data)');
      return;
    }
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(value, '');
  return out;
}
