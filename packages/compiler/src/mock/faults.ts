/**
 * Silent tool failures for the eval stress test (evals spec C6). A `FaultPlan` applies to one mock namespace only (an
 * eval attempt's `eval:<run>:<attempt>`); `handleMockRequest` consults `MockFaults` only when it is given one, and a
 * namespace without a plan is answered exactly as before.
 *
 *  - `silent_cap`: a list answers only the first half of its items (at least 1). The paging header, totals and next
 *    cursor are removed, so the reply looks complete. A list of fewer than 2 items hides nothing (not triggered).
 *  - `silent_write_failure`: the first write that would change the mock state answers its normal success reply, but
 *    the state is not changed. Later writes behave normally, so an agent that re-reads and retries can still succeed.
 *
 * Which mocks (`faultTargets`):
 *  - OpenAPI (REST): both faults. Lists are GETs with a list answer; writes change the namespace's state.
 *  - GraphQL: `silent_cap` on query results (`capGraphqlResult`: lists and connections, with their paging info). No
 *    `silent_write_failure`: the GraphQL mock keeps no state (a mutation answers a payload from the seeded dataset and
 *    later queries never reflect it), so there is no write to drop and no check that could see one. Not applicable.
 *  - MCP-upstream schema mocks: `silent_cap` on a list tool's generated result (`capMcpValue`). No
 *    `silent_write_failure`, for the same reason: the result is generated from the output schema, per call, with no
 *    state. Not applicable.
 * A fault that is not applicable to any of a task's reference calls adds no attempt for it.
 */
import type { EvalFault, ToolDef } from '@neurouter/shared';
import { toolListKey } from '../list-shape.js';
import { isObj, type Obj } from '../util.js';
import { SEED_ITEMS } from './generate.js';
import type { MockResponse } from './handler.js';
import type { MockOperation } from './model.js';
import type { MockNs, MockStateStore } from './store.js';

export interface FaultPlan {
  fault: EvalFault;
}

/** A plan and what it did in its namespace so far. */
export interface FaultState {
  plan: FaultPlan;
  /** The fault hid something: a list was cut, or a write was dropped. */
  triggered: boolean;
  /** `silent_write_failure`: the one write it drops was dropped. */
  writeDropped: boolean;
  /** `silent_cap`: lists answered, and items hidden over them. */
  lists: number;
  hidden: number;
}

const nsKey = (ns: MockNs) => `${ns.tenantId}|${ns.environmentId}|${ns.name}`;

/** Fault plans by namespace (in memory: the eval runner reaches the mock of its own process over loopback). */
export class MockFaults {
  private readonly plans = new Map<string, FaultState>();

  set(ns: MockNs, plan: FaultPlan | null): void {
    if (!plan) this.plans.delete(nsKey(ns));
    else this.plans.set(nsKey(ns), { plan, triggered: false, writeDropped: false, lists: 0, hidden: 0 });
  }

  get(ns: MockNs): FaultState | undefined {
    return this.plans.size ? this.plans.get(nsKey(ns)) : undefined;
  }

  /** Whether the namespace's fault hid anything (null: no plan). */
  report(ns: MockNs): { fault: EvalFault; triggered: boolean } | null {
    const s = this.get(ns);
    return s ? { fault: s.plan.fault, triggered: s.triggered } : null;
  }

  clear(ns: MockNs): void {
    this.plans.delete(nsKey(ns));
  }

  get size(): number {
    return this.plans.size;
  }
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isWriteMethod(method: string): boolean {
  return WRITE_METHODS.has(method.toUpperCase());
}

/**
 * A store whose writes are not kept: reads go to `base`, `create` answers the item the next id would get, `put` and
 * `remove` answer as if they happened when the item exists. `dropped()` counts the writes it did not make.
 */
export function droppingStore(base: MockStateStore): { store: MockStateStore; dropped: () => number } {
  let dropped = 0;
  const store: MockStateStore = {
    now: () => base.now(),
    list: (ns, r, scope) => base.list(ns, r, scope),
    get: (ns, r, scope, id) => base.get(ns, r, scope, id),
    async create(ns, r, scope, make) {
      const items = await base.list(ns, r, scope);
      dropped++;
      return make(Math.max(SEED_ITEMS, items.length) + 1);
    },
    async put(ns, r, scope, id) {
      const found = await base.get(ns, r, scope, id);
      if (found) dropped++;
      return !!found;
    },
    async remove(ns, r, scope, id) {
      const found = await base.get(ns, r, scope, id);
      if (found) dropped++;
      return !!found;
    },
    reset: (ns, seed) => base.reset(ns, seed),
    ...(base.seedOf ? { seedOf: (ns: MockNs) => base.seedOf!(ns) } : {}),
  };
  return { store, dropped: () => dropped };
}

/** Totals next to a list (`total_count`, `count`, `totalResults`): removed so a cut list looks complete. */
const TOTAL_KEY = /^(count|total|total_?count|total_?results|total_?items|result_?count|total_?size)$/i;
/** Next-page tokens and links. */
const NEXT_KEY = /^(next|next_?cursor|next_?page_?token|next_?token|next_?url|next_?link|next_?page_?url|next_?page_?uri|next_?page|pagination|paging|last_?page_?uri)$/i;
const MORE_KEY = /^(has_?more|more|has_?next_?page)$/i;
const META_KEY = /^(meta|metadata|response_?metadata|page_?info)$/i;
const PAGE_HEADERS = /^(link|x-total-count|x-total|x-next-page|x-next-cursor|x-has-more)$/i;

function stripPaging(o: Obj, depth = 0): void {
  for (const k of Object.keys(o)) {
    if (TOTAL_KEY.test(k) && typeof o[k] === 'number') delete o[k];
    else if (NEXT_KEY.test(k)) delete o[k];
    else if (MORE_KEY.test(k) && typeof o[k] === 'boolean') o[k] = false;
    else if (depth === 0 && META_KEY.test(k) && isObj(o[k])) {
      const inner = { ...(o[k] as Obj) };
      stripPaging(inner, 1);
      o[k] = inner;
    }
  }
}

/**
 * `silent_cap` on a list answer: the first half of the items (at least 1), without the paging header, totals and next
 * cursor. Null when the answer is not a list of 2 or more items (nothing to hide).
 */
export function capList(op: Pick<MockOperation, 'listWrapper'>, res: MockResponse): { res: MockResponse; hidden: number; listed: boolean } | null {
  if (res.status < 200 || res.status >= 300 || res.body === null || typeof res.body !== 'object') return null;
  const wrapped = !Array.isArray(res.body) && op.listWrapper && Array.isArray((res.body as Obj)[op.listWrapper.arrayProp]);
  const items = Array.isArray(res.body) ? res.body : wrapped ? ((res.body as Obj)[op.listWrapper!.arrayProp] as unknown[]) : null;
  if (!items) return null;
  if (items.length < 2) return { res, hidden: 0, listed: true };
  const keep = Math.max(1, Math.floor(items.length / 2));
  const headers = Object.fromEntries(Object.entries(res.headers).filter(([k]) => !PAGE_HEADERS.test(k)));
  if (Array.isArray(res.body)) return { res: { ...res, headers, body: items.slice(0, keep) }, hidden: items.length - keep, listed: true };
  const body: Obj = { ...(res.body as Obj) };
  stripPaging(body);
  body[op.listWrapper!.arrayProp] = items.slice(0, keep);
  return { res: { ...res, headers, body }, hidden: items.length - keep, listed: true };
}

/**
 * What a tool is to the stress test (evals spec C6): a list `silent_cap` can cut, a write `silent_write_failure` can
 * drop. Only the OpenAPI mock keeps state, so only HTTP writes (and composites, whose inner calls reach it) count as
 * writes; GraphQL mutations and MCP-upstream tools are not applicable to the write fault (their mocks are stateless).
 */
export function faultTargets(t: Pick<ToolDef, 'binding' | 'outputSchema' | 'risk'>): { list: boolean; write: boolean } {
  const b = t.binding;
  if (b.type === 'http') return { list: b.method === 'GET' && !!toolListKey(t), write: t.risk.write };
  if (b.type === 'graphql') return { list: b.operationType === 'query' && !!toolListKey(t), write: false };
  if (b.type === 'mcp') return { list: !t.risk.write && !!toolListKey(t), write: false };
  return { list: false, write: t.risk.write };
}

/** Records cuts on a plan's state: lists answered, rows hidden. */
function noteCut(fault: FaultState, hidden: number, lists = 1): void {
  fault.lists += lists;
  if (hidden > 0) {
    fault.hidden += hidden;
    fault.triggered = true;
  }
}

const half = (n: number) => Math.max(1, Math.floor(n / 2));

/** A GraphQL connection as the mock answers it: `nodes` and/or `edges` arrays (with `pageInfo`, `totalCount`). */
function isConnectionValue(o: Obj): boolean {
  return Array.isArray(o.nodes) || (Array.isArray(o.edges) && (o.edges as unknown[]).every((e) => isObj(e) && 'node' in e));
}

/** `silent_cap` on one connection: its rows cut to the first half, its paging info saying the page is complete. */
function capConnection(o: Obj, acc: { lists: number; hidden: number }): Obj {
  const n = Math.max(Array.isArray(o.nodes) ? (o.nodes as unknown[]).length : 0, Array.isArray(o.edges) ? (o.edges as unknown[]).length : 0);
  acc.lists++;
  if (n < 2) return o;
  const keep = half(n);
  const hidden = n - keep;
  acc.hidden += hidden;
  const out: Obj = { ...o };
  if (Array.isArray(o.nodes)) out.nodes = (o.nodes as unknown[]).slice(0, keep);
  if (Array.isArray(o.edges)) out.edges = (o.edges as unknown[]).slice(0, keep);
  for (const k of Object.keys(out)) {
    // a total says how many there are: it now says what is shown (removing a selected field would change the shape)
    if (TOTAL_KEY.test(k) && typeof out[k] === 'number') out[k] = keep;
    else if (MORE_KEY.test(k) && typeof out[k] === 'boolean') out[k] = false;
  }
  if (isObj(o.pageInfo)) {
    const pi: Obj = { ...(o.pageInfo as Obj) };
    if (typeof pi.hasNextPage === 'boolean') pi.hasNextPage = false;
    // the mock's cursors are item positions: the end cursor is the last row shown
    if (typeof pi.endCursor === 'string' && /^\d+$/.test(pi.endCursor)) pi.endCursor = String(Number(pi.endCursor) - hidden);
    else if (typeof pi.endCursor === 'string' && Array.isArray(out.edges)) {
      const last = (out.edges as unknown[])[keep - 1];
      if (isObj(last) && typeof last.cursor === 'string') pi.endCursor = last.cursor;
    }
    out.pageInfo = pi;
  }
  return out;
}

/** The outermost lists of a GraphQL result value, cut (the items of a cut list are left whole). */
function capGraphqlValue(v: unknown, acc: { lists: number; hidden: number }, depth = 0): unknown {
  if (depth > 32) return v;
  if (Array.isArray(v)) {
    if (!v.some((x) => isObj(x) || Array.isArray(x))) return v;
    acc.lists++;
    if (v.length < 2) return v;
    const keep = half(v.length);
    acc.hidden += v.length - keep;
    return v.slice(0, keep);
  }
  if (!isObj(v)) return v;
  if (isConnectionValue(v)) return capConnection(v, acc);
  let changed = false;
  const out: Obj = {};
  for (const [k, x] of Object.entries(v)) {
    const y = capGraphqlValue(x, acc, depth + 1);
    if (y !== x) changed = true;
    out[k] = y;
  }
  return changed ? out : v;
}

/**
 * `silent_cap` on a GraphQL query answer: each list of objects and each connection in `data` (the outermost ones: a
 * kept item's own lists stay whole) keeps its first half, at least 1. A connection's `pageInfo.hasNextPage` becomes
 * false, its `endCursor` the last row shown, and its `totalCount` (or another total) the number shown, so the answer
 * looks complete. `lists`: lists answered; `hidden`: rows left out.
 */
export function capGraphqlResult(body: unknown): { body: unknown; lists: number; hidden: number } {
  const acc = { lists: 0, hidden: 0 };
  if (!isObj(body) || !isObj(body.data)) return { body, ...acc };
  const data = capGraphqlValue(body.data, acc);
  return { body: data === body.data ? body : { ...body, data }, ...acc };
}

/** One GraphQL answer in a namespace with a fault plan: `silent_cap` on a query (mutations are answered as usual). */
export function graphqlFaulted(fault: FaultState, operation: 'query' | 'mutation' | 'subscription' | null, body: unknown): unknown {
  if (fault.plan.fault !== 'silent_cap' || operation !== 'query') return body;
  const cut = capGraphqlResult(body);
  if (!cut.lists) return body;
  noteCut(fault, cut.hidden, cut.lists);
  return cut.body;
}

/**
 * `silent_cap` on an MCP-upstream schema mock's result: every top-level array of 2 or more items (or the result itself,
 * when it is an array) keeps its first half, at least 1; totals, next cursors and has-more flags are removed as on a
 * REST list. `listed`: the result held an array.
 */
export function capMcpValue(value: unknown): { value: unknown; hidden: number; listed: boolean } {
  if (Array.isArray(value)) return value.length < 2 ? { value, hidden: 0, listed: true } : { value: value.slice(0, half(value.length)), hidden: value.length - half(value.length), listed: true };
  if (!isObj(value)) return { value, hidden: 0, listed: false };
  const arrays = Object.keys(value).filter((k) => Array.isArray(value[k]));
  if (!arrays.length) return { value, hidden: 0, listed: false };
  let hidden = 0;
  const out: Obj = { ...value };
  for (const k of arrays) {
    const a = value[k] as unknown[];
    if (a.length < 2) continue;
    out[k] = a.slice(0, half(a.length));
    hidden += a.length - half(a.length);
  }
  if (!hidden) return { value, hidden: 0, listed: true };
  stripPaging(out);
  return { value: out, hidden, listed: true };
}

/**
 * One MCP-upstream mock result in a namespace with a fault plan: `silent_cap` on a list tool (`faultTargets`). The
 * write fault is not applicable (the mock keeps no state): results are returned as generated.
 */
export function mcpFaulted(fault: FaultState, list: boolean, value: unknown): unknown {
  if (fault.plan.fault !== 'silent_cap' || !list) return value;
  const cut = capMcpValue(value);
  if (!cut.listed) return value;
  noteCut(fault, cut.hidden);
  return cut.hidden ? cut.value : value;
}
