/**
 * Task seed state (backend spec §15.4: an eval attempt's namespace is "seeded with the suite seed + `seed_state`").
 * A task's `seedState` names mock collections and the items the task assumes, for example
 * `{"topups": [{"id": "topup_1", "status": "failed", "initiated_by": "user"}, …]}`. Applied to a fresh namespace,
 * each named collection holds exactly those items, listed in the seed's order:
 * - an item keeps the generated fields of the seeded item with the same id (or of a newly generated one) under the
 *   fields the seed gives;
 * - when the list's default order is by a field (Stripe: `created`, newest first) and no seed item sets it, the
 *   generated values of that field are reassigned so the list shows the items in the seed's order (the generator
 *   writes "the first one" as the first item it lists);
 * - a nested collection (`charge_refunds` → `/v1/charges/{charge}/refunds`) is seeded in the scope its items name
 *   (`"charge": "demo"`), else in the default scope; its objects are also written to the top-level collection that
 *   holds their state (`/v1/refunds`), so reading one by id agrees.
 * Keys name a collection by its path (`financial_connections_accounts`, `/v1/topups`, `charge_refunds`), its last
 * path segment (`topups`) or its resource name (`topup`); top-level collections win. `mockScale` is not a collection.
 *
 * A seed that cannot be applied faithfully (a key that names no collection or several, items that are not objects,
 * repeated ids, a GraphQL mock) throws `SeedStateError`: eval calibration then rejects the task rather than running
 * it on data it did not assume.
 */
import { isObj, type Obj } from '../util.js';
import { hashSeed, mockDataVersionOf } from './generate.js';
import type { MockModel, MockResource, OpenApiMockModel } from './model.js';
import { DEFAULT_SEED, defaultScopeValue, newItem, type MockNs, type MockScope, type MockStateStore } from './store.js';

/** Keys of a seed state that are settings, not collections. */
export const SEED_STATE_SETTINGS = new Set(['mockScale']);

export class SeedStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedStateError';
  }
}

export interface SeedPlanEntry {
  /** The seed state key. */
  key: string;
  resource: MockResource;
  /** The top-level collection holding the state of this one's objects (`seedKey`), written too so reads agree. */
  canonical: MockResource | null;
  /** The scope the items are seeded in (`{}` for a top-level collection). */
  scope: MockScope;
  items: Obj[];
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\{[^}]*\}/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
const singular = (w: string) => (/ies$/.test(w) ? `${w.slice(0, -3)}y` : /(sses|xes|ches|shes)$/.test(w) ? w.slice(0, -2) : /[^s]s$/.test(w) ? w.slice(0, -1) : w);
/** Words of a name, singular (`charges_refunds` and `charge_refunds` agree). */
const words = (s: string) => norm(s).split('_').filter(Boolean).map(singular).join('_');

/** Literal path segments of a collection without a version prefix (`/v1/financial_connections/accounts` → `financial_connections_accounts`). */
function pathName(key: string): string {
  const segs = key.split('/').filter((s) => s && !/^\{.+\}$/.test(s) && !/^v\d+(\.\d+)?$/i.test(s));
  return norm(segs.join('_'));
}

function lastSegment(key: string): string {
  const segs = key.split('/').filter((s) => s && !/^\{.+\}$/.test(s));
  return norm(segs[segs.length - 1] ?? '');
}

/** The seed state's collection keys (settings such as `mockScale` excluded). */
export function seedStateCollections(seedState: Record<string, unknown> | null | undefined): string[] {
  return isObj(seedState) ? Object.keys(seedState).filter((k) => !SEED_STATE_SETTINGS.has(k)) : [];
}

/** The collection a key names: top-level ones first, then nested ones; by path, singular path words, resource name, last segment. */
function resolveKey(model: OpenApiMockModel, key: string): MockResource {
  const want = norm(key.replace(/^\/?v\d+\//i, ''));
  const tiers: Array<(r: MockResource) => boolean> = [(r) => pathName(r.key) === want || norm(r.key) === norm(key), (r) => words(pathName(r.key)) === words(want), (r) => norm(r.name) === want, (r) => lastSegment(r.key) === want];
  const all = Object.values(model.resources);
  for (const pool of [all.filter((r) => !r.scopeParams.length), all.filter((r) => r.scopeParams.length)]) {
    for (const t of tiers) {
      const found = pool.filter(t);
      if (found.length > 1) throw new SeedStateError(`seed_state key "${key}" is ambiguous: ${found.map((r) => r.key).join(', ')}`);
      if (found.length) return found[0]!;
    }
  }
  throw new SeedStateError(`seed_state key "${key}" names no mock collection`);
}

/** Resolves a seed state against a mock model (see the module comment). */
export function planSeedState(model: MockModel, seedState: Record<string, unknown> | null | undefined): SeedPlanEntry[] {
  const keys = seedStateCollections(seedState);
  if (!keys.length) return [];
  if (model.kind !== 'openapi') throw new SeedStateError(`seed_state is not supported on a GraphQL mock (keys: ${keys.join(', ')})`);
  const out: SeedPlanEntry[] = [];
  for (const key of keys) {
    const r = resolveKey(model, key);
    const items = itemsOf(key, seedState![key], r);
    // the scope: what the items name (`charge: "demo"`), else the default scope; one scope per key
    const scopes = new Set(items.map((it) => JSON.stringify(r.scopeParams.map((p) => String(it[p] ?? defaultScopeValue(p, r))))));
    if (scopes.size > 1) throw new SeedStateError(`seed_state "${key}" mixes ${r.scopeParams.join('/')} scopes; seed one scope per key`);
    const scope: MockScope = Object.fromEntries(r.scopeParams.map((p) => [p, String(items[0]?.[p] ?? defaultScopeValue(p, r))]));
    const c = r.seedKey ? model.resources[r.seedKey] : undefined;
    const canonical = c && c !== r && c.idField === r.idField && c.scopeParams.every((p) => p in scope) ? c : null;
    out.push({ key, resource: r, canonical, scope, items });
  }
  const dup = out.find((e, i) => out.findIndex((x) => x.resource === e.resource) !== i);
  if (dup) throw new SeedStateError(`seed_state names the ${dup.resource.key} collection twice`);
  return out;
}

/** A list of item objects, or an object of them keyed by id. */
function itemsOf(key: string, v: unknown, r: MockResource): Obj[] {
  let items: unknown[];
  if (Array.isArray(v)) items = v;
  else if (isObj(v) && Object.values(v).length && Object.values(v).every(isObj)) items = Object.entries(v).map(([id, it]) => ({ [r.idField]: id, ...(it as Obj) }));
  else throw new SeedStateError(`seed_state "${key}" must be a list of ${r.name} objects`);
  if (!items.every(isObj)) throw new SeedStateError(`seed_state "${key}" must be a list of ${r.name} objects`);
  const ids = items.map((it) => (it as Obj)[r.idField]).filter((id) => id !== undefined && id !== null).map(String);
  if (new Set(ids).size !== ids.length) throw new SeedStateError(`seed_state "${key}" repeats an id`);
  return items as Obj[];
}

const comparable = (v: unknown): number | string | null => (typeof v === 'number' ? v : typeof v === 'string' ? v : null);

/**
 * Seed order as list order: when the collection's list sorts by a field by default and no seed item sets it, the
 * items' (generated) values of that field are redistributed so the default order lists them as the seed does.
 */
function keepSeedOrder(model: OpenApiMockModel, r: MockResource, seeded: Obj[], merged: Obj[]): void {
  const order = model.operations.find((o) => o.kind === 'list' && o.resource === r.key && o.defaultOrder)?.defaultOrder;
  if (!order || merged.length < 2 || seeded.some((s) => order.field in s)) return;
  const vals = merged.map((it) => comparable(it[order.field]));
  if (vals.some((v) => v === null) || new Set(vals.map((v) => typeof v)).size > 1) return;
  const sorted = [...(vals as Array<number | string>)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (order.direction === 'desc') sorted.reverse();
  merged.forEach((it, i) => (it[order.field] = sorted[i]));
}

/** Writes a seed state into a namespace (call it on a fresh one, before any request). Returns what it wrote. */
export async function applySeedState(model: MockModel, store: MockStateStore, ns: MockNs, seedState: Record<string, unknown> | null | undefined): Promise<Array<{ key: string; collection: string; items: number }>> {
  const plan = planSeedState(model, seedState);
  if (!plan.length || model.kind !== 'openapi') return [];
  const nsSeed = (await store.seedOf?.(ns)) ?? DEFAULT_SEED;
  const dv = mockDataVersionOf(ns.name);
  const out: Array<{ key: string; collection: string; items: number }> = [];
  for (const e of plan) {
    const r = e.resource;
    const idOf = (it: Obj) => String(it[r.idField]);
    const byId = new Map((await store.list(ns, r, e.scope)).map((it) => [idOf(it), it]));
    const cScope = e.canonical ? Object.fromEntries(e.canonical.scopeParams.map((p) => [p, e.scope[p]!])) : {};
    if (e.canonical) for (const it of await store.list(ns, e.canonical, cScope)) if (!byId.has(idOf(it))) byId.set(idOf(it), it);
    const inSchema = (p: string) => isObj(r.itemSchema.properties) && p in (r.itemSchema.properties as Obj);
    const scopeFields = Object.fromEntries(Object.entries(e.scope).filter(([p]) => inSchema(p)));
    // a scope param an item names only to pick its scope (GitHub `owner`/`repo` on a pull) is not an item field
    const own = (s: Obj) => Object.fromEntries(Object.entries(s).filter(([k]) => !r.scopeParams.includes(k) || inSchema(k)));
    const items = e.items.map((s0, i) => {
      const s = own(s0);
      // an item without an id gets the seeded id of its position (`topup_1`, 1)
      const raw = s[r.idField] ?? (r.idType === 'integer' ? i + 1 : `${r.name}_${i + 1}`);
      const id = r.idType === 'integer' && typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
      const base = byId.get(String(id)) ?? newItem(r, hashSeed(nsSeed, r.key, 'seed_state', String(id)), i + 1, e.scope, dv);
      return { ...base, ...scopeFields, ...s, [r.idField]: id } as Obj;
    });
    keepSeedOrder(model, r, e.items, items);
    // the named collection holds exactly the seed items; the collection holding their state gets them too (upsert)
    for (const it of await store.list(ns, r, e.scope)) await store.remove(ns, r, e.scope, idOf(it));
    for (const it of items) await store.create(ns, r, e.scope, () => ({ ...it }));
    if (e.canonical) {
      const c = e.canonical;
      for (const it of items) if (!(await store.put(ns, c, cScope, idOf(it), { ...it }))) await store.create(ns, c, cScope, () => ({ ...it }));
    }
    out.push({ key: e.key, collection: r.key, items: items.length });
  }
  return out;
}
