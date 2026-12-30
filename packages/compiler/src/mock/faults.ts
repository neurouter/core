/**
 * Silent tool failures for the eval stress test (evals spec C6). A `FaultPlan` applies to one mock namespace only (an
 * eval attempt's `eval:<run>:<attempt>`); `handleMockRequest` consults `MockFaults` only when it is given one, and a
 * namespace without a plan is answered exactly as before.
 *
 *  - `silent_cap`: a list answers only the first half of its items (at least 1). The paging header, totals and next
 *    cursor are removed, so the reply looks complete. A list of fewer than 2 items hides nothing (not triggered).
 *  - `silent_write_failure`: the first write that would change the mock state answers its normal success reply, but
 *    the state is not changed. Later writes behave normally, so an agent that re-reads and retries can still succeed.
 */
import type { EvalFault } from '@neurouter/shared';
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
