/**
 * Contract 2, tool mode: no silent cuts in list results.
 *
 * - The agent's `limit` wins over the overlay `maxItems`, up to LIST_ITEMS_CEILING items per call.
 * - A list response gets LIST_BUDGET_MAX bytes when the overlay sets no `maxBytes` (as in 0.4.1). An overlay `maxBytes`
 *   applies between LIST_BUDGET_FLOOR and LIST_BUDGET_MAX: a lower one is raised to the floor. A `fields` projection
 *   gets LIST_BUDGET_MAX.
 * - When the items do not fit, large nested values (objects/arrays, then long strings) are left out of every item
 *   before any item is dropped. When items have to be dropped all the same, the items shown keep their nested values
 *   (R-09: GeoJSON features keep `properties`), unless fewer than MIN_WHOLE_ITEMS of them would fit.
 * - The caller marks every cut (`truncated` with counts and one call for the rest, and a hint).
 *
 * `fields`: paths written with the list wrapper (`repositories[].name`, `data.id`) are read per item, and paths no
 * item has are reported instead of projecting to empty objects.
 */
import { parsePath, type PathSeg } from '@neurouter/compiler';
import type { ToolDef } from '@neurouter/shared';
import type { Call, Page, Truncated } from '../envelope/types.js';
import { projectFields, wrappedPaths } from './fields.js';
import { itemsOf, type NextSignals, type PagingPlan } from './plan.js';

/** Items per call when the agent asks for more (an upstream page is rarely larger). */
export const LIST_ITEMS_CEILING = 100;
/** The least byte budget a list gets (~6k tokens): an overlay `maxBytes` below it is raised to it. */
export const LIST_BUDGET_FLOOR = 24 * 1024;
/** The tool-mode response cap: the budget of a list without an overlay `maxBytes` and of a `fields` projection. */
export const LIST_BUDGET_MAX = 64 * 1024;
/** Nested values over these sizes (bytes) are left out of items, largest threshold first, until the list fits. */
const NESTED_STEPS = [400, 200, 100, 60];
/** A page cut by size keeps its items' nested values when at least this many items fit with them. */
const MIN_WHOLE_ITEMS = 10;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v) ?? 'null', 'utf8');

/** The list inside a value (root array or the only array property) and a copy with other items. */
function slot(v: unknown): { items: unknown[]; set: (items: unknown[]) => unknown } | null {
  if (Array.isArray(v)) return { items: v, set: (items) => items };
  const items = itemsOf(v);
  if (!items || !isObj(v)) return null;
  const key = Object.keys(v).find((k) => v[k] === items)!;
  return { items, set: (next) => ({ ...v, [key]: next }) };
}

export interface ListFit {
  /** what the agent sees */
  value: unknown;
  /** items in the list before any cut */
  total: number;
  /** items shown */
  shown: number;
  /** the item cap that applied (agent limit up to the ceiling, else the overlay maxItems) */
  cap: number | null;
  /** why items were cut: the item cap, or the byte budget */
  cutBy: 'cap' | 'bytes' | null;
  /** per-item keys whose values were left out (`source`) or clipped (`description`) to fit */
  dropped: string[];
  totalBytes: number;
  returnedBytes: number;
  budget: number;
  /** the agent asked for more than LIST_ITEMS_CEILING items */
  overCeiling: boolean;
}

/**
 * Fits a shaped list (include/exclude/flatten/redact already applied, no limits) to the item cap and byte budget.
 * Null when the value has no list.
 */
export function fitList(full: unknown, o: { maxItems?: number; maxBytes?: number; agentLimit?: number; projected: boolean }): ListFit | null {
  const s = slot(full);
  if (!s) return null;
  const total = s.items.length;
  const overCeiling = o.agentLimit !== undefined && o.agentLimit > LIST_ITEMS_CEILING;
  const cap = o.agentLimit !== undefined ? Math.min(Math.max(1, o.agentLimit), LIST_ITEMS_CEILING) : (o.maxItems ?? null);
  const budget = o.projected || o.maxBytes === undefined ? LIST_BUDGET_MAX : Math.min(LIST_BUDGET_MAX, Math.max(o.maxBytes, LIST_BUDGET_FLOOR));
  const totalBytes = jsonBytes(full);
  const items = cap !== null && total > cap ? s.items.slice(0, cap) : s.items;
  let cutBy: ListFit['cutBy'] = items.length < total ? 'cap' : null;
  const done = (value: unknown, dropped: string[]): ListFit => ({ value, total, shown: (slot(value)?.items.length ?? 0), cap, cutBy, dropped, totalBytes, returnedBytes: jsonBytes(value), budget, overCeiling });
  let value = s.set(items);
  if (jsonBytes(value) <= budget) return done(value, []);
  // every item stays; their largest nested values go first
  let compact: { items: unknown[]; dropped: string[] } = { items, dropped: [] };
  for (const max of NESTED_STEPS) {
    compact = compactItems(items, max);
    value = s.set(compact.items);
    if (jsonBytes(value) <= budget) return done(value, compact.dropped);
  }
  // still too large, so items are cut anyway: the longest prefix that fits (at least one item). Leaving nested values
  // out was to show every item; it no longer does, so the items shown keep them (only long strings are clipped) when
  // enough items fit that way, and the rest are a cursor away
  cutBy = 'bytes';
  const prefix = (xs: unknown[]) => {
    let lo = 1;
    let hi = xs.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (jsonBytes(s.set(xs.slice(0, mid))) <= budget) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const kept = compactItems(items, NESTED_STEPS.at(-1)!, true);
  const keptCount = prefix(kept.items);
  if (keptCount >= MIN_WHOLE_ITEMS) return done(s.set(kept.items.slice(0, keptCount)), kept.dropped);
  return done(s.set(compact.items.slice(0, prefix(compact.items))), compact.dropped);
}

/**
 * Items with nested objects/arrays over `max` bytes left out (unless `keepNested`) and strings over `max` characters
 * clipped.
 */
function compactItems(items: unknown[], max: number, keepNested = false): { items: unknown[]; dropped: string[] } {
  const dropped = new Set<string>();
  const out = items.map((it) => {
    if (!isObj(it)) return it;
    const o: Obj = {};
    for (const [k, v] of Object.entries(it)) {
      if (!keepNested && (isObj(v) || Array.isArray(v)) && jsonBytes(v) > max) dropped.add(k);
      else if (typeof v === 'string' && v.length > max) {
        o[k] = `${v.slice(0, max)}…`;
        dropped.add(k);
      } else o[k] = v;
    }
    return o;
  });
  return { items: out, dropped: [...dropped] };
}

/** Top-level scalar keys of the first object item (a projection that keeps every item small), `id` first. */
export function scalarKeys(value: unknown, max = 12): string[] {
  const first = slot(value)?.items.find(isObj);
  if (!first) return [];
  const keys = Object.entries(first)
    .filter(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
    .map(([k]) => k);
  return [...keys.filter((k) => k === 'id'), ...keys.filter((k) => k !== 'id')].slice(0, max);
}

/** The key that identifies an item (`id`, else the first scalar key). */
export function idKey(value: unknown): string | null {
  return scalarKeys(value, 1)[0] ?? null;
}

/* ------------------------------------------------------------------------------------------- fields */

/** All values at a path, crossing arrays at any key (as the `fields` projection does). */
function valuesAt(value: unknown, segs: PathSeg[]): unknown[] {
  let cur: unknown[] = [value];
  for (const s of segs) {
    const next: unknown[] = [];
    const visit = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(visit);
      else if (s.kind === 'key' && isObj(v) && s.key in v) next.push(v[s.key]);
    };
    for (const v of cur) {
      if (s.kind === 'each') {
        if (Array.isArray(v)) next.push(...v);
      } else visit(v);
    }
    cur = next;
  }
  return cur;
}

const parse = (p: string): PathSeg[] | null => {
  try {
    return parsePath(p);
  } catch {
    return null;
  }
};

export interface FieldsCheck {
  /** the paths, per item on lists (a wrapper prefix such as `repositories[].` or `data.` removed) */
  fields: string[];
  /** paths that match nothing in any item (or in the object) */
  missing: string[];
  /** top-level keys of the first item (or the object), for the hint */
  available: string[];
  /** `response.strict`: the overlay limits the tool to these fields (`include`, per item on lists), so missing ones may exist outside it */
  limitedTo?: string[];
}

/** The overlay `include` when it is a ceiling (`response.strict` with a non-empty include), else null. */
export function strictInclude(tool: Pick<ToolDef, 'shaping'>): string[] | null {
  return tool.shaping?.strict && tool.shaping.include?.length ? tool.shaping.include : null;
}

/**
 * An overlay path as an agent names fields (dot keys, lists transparent): per item on lists. The list is the root
 * (`[].id` and `id` → `id`) or the wrapper's list `listKey` (`data[].id` and `data.id` → `id`; `data` → `''`, the whole
 * item). Null for a path outside the items (a wrapper field such as `total`).
 */
function itemPath(path: string, list: boolean, listKey: string | null): string | null {
  let segs: PathSeg[];
  try {
    segs = parsePath(path);
  } catch {
    return null;
  }
  if (list) {
    if (listKey === null) {
      if (segs[0]?.kind === 'each') segs = segs.slice(1);
    } else {
      const head = segs[0];
      if (head?.kind !== 'key' || head.key !== listKey) return null;
      segs = segs.slice(1);
      if (segs[0]?.kind === 'each') segs = segs.slice(1);
    }
  }
  return segs.flatMap((x) => (x.kind === 'key' ? [x.key] : [])).join('.');
}

/**
 * `include` as an agent names the fields it allows: per item on lists, with flatten applied (a flattened source shows
 * as its new name; a source inside an included path adds its new name). `''` stands for the whole item.
 */
export function includeAsFields(tool: Pick<ToolDef, 'shaping'>, include: string[], list: boolean, listKey: string | null = null): string[] {
  const inc = include.map((p) => itemPath(p, list, listKey)).filter((p): p is string => p !== null);
  const flat = Object.entries(tool.shaping?.flatten ?? {}).map(([src, target]) => ({ src: itemPath(src, list, listKey), target }));
  const out = new Set<string>();
  for (const p of inc) out.add(flat.find((f) => f.src === p)?.target ?? p);
  for (const f of flat) if (f.src !== null && inc.some((p) => p === '' || f.src!.startsWith(`${p}.`))) out.add(f.target);
  return [...out];
}

/** Whether a `where` path (per item, dots; `[n]` ignored) is inside the allowed fields (`includeAsFields`). */
export function insideFields(path: string, allowed: string[]): boolean {
  const w = path.replace(/\[\d*\]/g, '').split('.').filter(Boolean).join('.');
  return allowed.some((a) => a === '' || w === a || w.startsWith(`${a}.`) || a.startsWith(`${w}.`));
}

/** A `fields` check that names the overlay ceiling when the tool is strict and some fields were not there. */
export function limitCheck<T extends FieldsCheck>(c: T, tool: Pick<ToolDef, 'shaping'>, list: boolean, listKey: string | null = null): T {
  const inc = strictInclude(tool);
  return inc && c.missing.length ? { ...c, limitedTo: includeAsFields(tool, inc, list, listKey).filter(Boolean) } : c;
}

/**
 * `fields` as the agent wrote them, read against the shaped value: on lists, a leading wrapper (`repositories[].name`,
 * `repositories.name`, `data.0.id`, `[].id`) is dropped so the path is per item; then the paths no item has.
 */
export function checkFields(fields: string[], value: unknown, list: boolean): FieldsCheck {
  let out = fields;
  const s = list ? slot(value) : null;
  if (list && Array.isArray(value)) out = fields.map((f) => f.replace(/^\[\]\.?/, ''));
  else if (s && isObj(value)) {
    const key = Object.keys(value).find((k) => value[k] === s.items)!;
    const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = fields.map((f) => f.replace(new RegExp(`^${esc}(\\[\\]|\\.\\d+)?\\.`), ''));
  } else if (!list) out = wrappedPaths(value, fields);
  out = [...new Set(out.filter(Boolean))];
  // an array where the schema says object (no list view) is still read per item, for `missing` and `available`
  const targets = s ? s.items : Array.isArray(value) ? value : [value];
  const missing = targets.length ? out.filter((f) => {
    const segs = parse(f);
    return !segs || !targets.some((t) => valuesAt(t, segs).length > 0);
  }) : [];
  const first = targets.find(isObj);
  return { fields: out, missing, available: first ? Object.keys(first).slice(0, 12) : [] };
}

/**
 * `fields` on a whole value (scripts, P3-01): the projection, or the value as it is when none of the paths matches
 * (the default fields, as tool mode returns them), with the check for the hint. `check` is null when every path matched.
 */
export function projectChecked(value: unknown, fields: string[], list: boolean): { value: unknown; check: (FieldsCheck & { fellBack: boolean }) | null } {
  const c = checkFields(fields, value, list);
  if (c.missing.length && c.missing.length === c.fields.length) return { value, check: { ...c, fellBack: true } };
  return { value: projectFields(value, c.fields, list), check: c.missing.length ? { ...c, fellBack: false } : null };
}

/**
 * The hint for `fields` that matched nothing: the paths, and the fields there are (when the value has object fields;
 * an array where the schema says object lists its first item's fields; a value without any names none).
 */
export function fieldsHint(n: FieldsCheck & { fellBack: boolean }): string {
  const names = n.missing.slice(0, 4).join(', ');
  if (n.limitedTo) return `fields: ${names} not available: the overlay limits this tool to ${limitedList(n.limitedTo)}${n.fellBack ? '; showing those' : ''}.`;
  const avail = n.available.length ? ` Fields: ${n.available.slice(0, 8).join(', ')}.` : '';
  return n.fellBack ? `fields: none of ${names} exists; showing the default fields.${avail}` : `fields: ${names} not found.${avail}`;
}

function limitedList(fields: string[]): string {
  return `${fields.slice(0, 8).join(', ')}${fields.length > 8 ? ', …' : ''}`;
}

/* ------------------------------------------------------------------------------------------- marks */

export interface ListMarksInput {
  tool: ToolDef;
  plan: PagingPlan;
  /** the call as the agent made it (agent-visible names) */
  args: Record<string, unknown>;
  fit: ListFit;
  /** the shaped list before the fit (for the call that returns the rest) */
  full: unknown;
  page: Page;
  signals: NextSignals | null;
  /** the agent's `limit`, when given */
  agentLimit?: number;
  /** the overlay item cap and byte budget (to check that the call for the rest fits) */
  shaping: { maxItems?: number; maxBytes?: number };
  /** `fields` read against the items; `fellBack`: none matched, the default fields were returned */
  fields?: (FieldsCheck & { fellBack: boolean }) | null;
  /** this page came from a stored result (the rest is only reachable with the cursor) */
  stored?: boolean;
}

/**
 * What a fitted list says about itself: `truncated` for every cut (counts and ONE call for the rest) and hint
 * sentences in priority order (fields that match nothing, the cut, the item ceiling, a short upstream default page).
 */
export function listMarks(i: ListMarksInput): { truncated: Truncated | null; hints: string[] } {
  const { fit, plan, tool } = i;
  const hints: string[] = [];
  const fieldsArg = plan.names.fields;
  const limitArg = plan.names.limit;
  const base = Object.fromEntries(Object.entries(i.args).filter(([k]) => k !== plan.names.cursor));
  if (i.fields?.missing.length) {
    const names = i.fields.missing.slice(0, 4).join(', ');
    const avail = i.fields.available.slice(0, 8).join(', ');
    if (i.fields.limitedTo) hints.push(`fields: ${names} not available: the overlay limits this tool's items to ${limitedList(i.fields.limitedTo)}${i.fields.fellBack ? '; showing those' : ''}.`);
    else hints.push(i.fields.fellBack ? `fields: no item has ${names}; showing the default fields. Item fields: ${avail}.` : `fields: no item has ${names}. Item fields: ${avail}.`);
  }
  const cursorCall = (): Call => ({ tool: tool.name, args: i.page.next_cursor && plan.names.cursor ? { ...base, [plan.names.cursor]: i.page.next_cursor } : base });
  let truncated: Truncated | null = null;
  const omitted_bytes = Math.max(0, fit.totalBytes - fit.returnedBytes);
  if (fit.cutBy) {
    const rest = fit.total - fit.shown;
    let next: Call | null = null;
    let all = false;
    // the item cap applied (the agent's limit or the overlay maxItems): lifting it needs `limit`
    const capped = fit.cap !== null && fit.total > fit.cap;
    if (!i.stored && fit.total <= LIST_ITEMS_CEILING && (!capped || limitArg)) {
      const lift = capped ? { [limitArg!]: fit.total } : {};
      // every item with the cap lifted, if that fits once large nested values are left out
      const lifted = capped ? fitList(i.full, { ...i.shaping, agentLimit: fit.total, projected: Boolean(i.args[fieldsArg]) }) : null;
      if (lifted && !lifted.cutBy) next = { tool: tool.name, args: { ...base, ...lift } };
      else {
        // every item with its scalar fields only (one projection), if that fits
        const keys = scalarKeys(i.full);
        if (keys.length && jsonBytes(projectFields(i.full, keys, true)) <= LIST_BUDGET_MAX) next = { tool: tool.name, args: { ...base, [fieldsArg]: keys, ...lift } };
      }
      all = next !== null;
    }
    next ??= cursorCall();
    truncated = { items_omitted: rest, ...(fit.dropped.length ? { fields: fit.dropped.slice(0, 20) } : {}), omitted_bytes, next };
    const why = fit.cutBy === 'bytes' ? 'size budget' : fit.overCeiling ? `limit is at most ${LIST_ITEMS_CEILING}` : `${fit.cap} per call${i.agentLimit === undefined ? ' by default' : ''}`;
    hints.push(`Showing ${fit.shown} of ${i.stored ? 'the remaining ' : ''}${fit.total} items (${why}). ${all ? `All ${fit.total} in one call: truncated.next.` : 'Next items: truncated.next (= page.next_cursor).'}`);
  } else if (fit.dropped.length) {
    const id = idKey(i.full);
    const want = [...new Set([...(id ? [id] : []), ...fit.dropped])];
    truncated = { fields: fit.dropped.slice(0, 20), omitted_bytes, next: { tool: tool.name, args: { ...base, [fieldsArg]: want } } };
    hints.push(`All ${fit.total} items; large fields left out to fit: ${fit.dropped.slice(0, 4).join(', ')}${fit.dropped.length > 4 ? ', …' : ''}. truncated.next returns them.`);
  }
  if (fit.overCeiling && !fit.cutBy) hints.push(`limit is at most ${LIST_ITEMS_CEILING} items per call; page on with page.next_cursor.`);
  // the upstream's default page stopped short: say that limit can go higher
  const sig = i.signals;
  if (!fit.cutBy && i.agentLimit === undefined && limitArg && sig?.more && sig.first && fit.shown > 0) {
    const max = sizeMaximum(tool, plan);
    if (max > fit.shown) hints.push(`The API returned its default page (${fit.shown} items) and has more: pass limit (up to ${max}) for more per call.`);
  }
  return { truncated, hints };
}

/** The upstream page size maximum (schema `maximum`), at most LIST_ITEMS_CEILING. */
export function sizeMaximum(t: ToolDef, plan: PagingPlan): number {
  const p = plan.size ? ((t.inputSchema.properties ?? {}) as Record<string, { maximum?: unknown }>)[plan.size.arg] : undefined;
  return typeof p?.maximum === 'number' ? Math.min(LIST_ITEMS_CEILING, p.maximum) : LIST_ITEMS_CEILING;
}
