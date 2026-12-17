import type { CompiledPolicySet } from '@neurouter/shared/policy';
import { principalUid, type EntityJson, type EntityUid, type PolicyCallContext } from './cedar-request.js';

/**
 * Deciding a call whose principal's IdP groups are unknown (§5.5, docs/groups-and-claims.md): unknown groups change
 * only the decisions of policies that name a group.
 *
 * Policies can observe groups only through `… in Group::"g"` on a named group: a group has no attributes and no
 * parents, and nothing in a request holds a group entity except the principal's (an API key's: its owner's) parents.
 * So a decision is a function of which *named* groups the principal is in. With few such groups, every assignment is
 * evaluated with the principal otherwise known (its type, account, claims): when they all agree that is the answer,
 * otherwise the call depends on the groups and is denied (fail closed). Only the groups named by policies whose action
 * scope can match the call count, so an unrelated group policy costs nothing.
 *
 * Above `MAX_ENUMERATED_GROUPS` callers fall back to a conservative split: the policies that name no group are
 * evaluated exactly, the group policies with the principal unknown; a group policy that may apply denies.
 */

/** At most 2^5 = 32 exact evaluations (~0.1 ms each) per call. */
export const MAX_ENUMERATED_GROUPS = 5;

type Cedar = {
  policyToJson(p: string): { type: 'success'; json: unknown } | { type: 'failure'; errors: Array<{ message: string }> };
};

export interface GroupIndex {
  /** Policy id → the group ids it names (only policies that name a group). */
  byPolicy: Map<string, string[]>;
  /** Policy id → its action scope (JSON form), for the relevance filter; absent when it could not be read. */
  actionScope: Map<string, unknown>;
}

const indexes = new WeakMap<object, GroupIndex>();

/** Group ids named anywhere in a policy (scope or condition). */
export function namedGroups(node: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(node)) {
    for (const n of node) namedGroups(n, out);
    return out;
  }
  if (typeof node !== 'object' || node === null) return out;
  const o = node as Record<string, unknown>;
  if (o.type === 'Group' && typeof o.id === 'string') out.add(o.id);
  for (const v of Object.values(o)) namedGroups(v, out);
  return out;
}

/**
 * The group policies of a set (cached per set object). A policy whose JSON form can't be read counts as naming every
 * group the set names (`*`), so it is never treated as group-independent.
 */
export function groupIndexOf(cedar: Cedar, set: CompiledPolicySet): GroupIndex {
  let ix = indexes.get(set);
  if (ix) return ix;
  const byPolicy = new Map<string, string[]>();
  const actionScope = new Map<string, unknown>();
  const unreadable: string[] = [];
  const all = new Set<string>();
  for (const [id, text] of Object.entries(set.policies)) {
    const j = cedar.policyToJson(text);
    if (j.type !== 'success') {
      unreadable.push(id);
      continue;
    }
    actionScope.set(id, (j.json as { action?: unknown }).action);
    const g = namedGroups(j.json);
    if (g.size) {
      byPolicy.set(id, [...g].sort());
      for (const x of g) all.add(x);
    }
  }
  for (const id of unreadable) byPolicy.set(id, [...all].sort());
  ix = { byPolicy, actionScope };
  indexes.set(set, ix);
  return ix;
}

/** Whether a policy's action scope may match `action` (whose parents are `parents`). Unreadable scopes may. */
function actionMayMatch(scope: unknown, action: EntityUid, parents: readonly EntityUid[]): boolean {
  const s = scope as { op?: string; entity?: EntityUid; entities?: EntityUid[] } | undefined;
  if (!s || typeof s.op !== 'string') return true;
  const same = (e: EntityUid | undefined) => e !== undefined && e.type === action.type && e.id === action.id;
  const above = (e: EntityUid | undefined) => e !== undefined && (same(e) || parents.some((p) => p.type === e.type && p.id === e.id));
  if (s.op === 'All') return true;
  if (s.op === '==') return s.entity ? same(s.entity) : true;
  if (s.op === 'in') {
    if (s.entity) return above(s.entity);
    if (Array.isArray(s.entities)) return s.entities.some(above);
  }
  return true;
}

/** The groups that matter for one request: those named by group policies whose action scope may match it. */
export function relevantGroups(ix: GroupIndex, action: EntityUid, entities: readonly EntityJson[]): string[] {
  const parents = entities.find((e) => e.uid.type === action.type && e.uid.id === action.id)?.parents ?? [];
  const out = new Set<string>();
  for (const [id, groups] of ix.byPolicy) {
    if (!actionMayMatch(ix.actionScope.get(id), action, parents)) continue;
    for (const g of groups) out.add(g);
  }
  return [...out].sort();
}

/** Every subset of `groups` (2^n of them), the empty one first. */
export function assignments(groups: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let m = 0; m < 1 << groups.length; m++) out.push(groups.filter((_, i) => m & (1 << i)));
  return out;
}

/** The entity whose parents are the principal's groups: an API key's owner, else the principal. */
export function groupHolder(ctx: PolicyCallContext): EntityUid {
  const p = ctx.principal;
  return p.type === 'api_key' ? { type: 'User', id: p.userId } : principalUid(p);
}

/** `entities` with the holder in exactly `groups` (the partial list it had, and its group entities, replaced). */
export function withGroups(entities: readonly EntityJson[], holder: EntityUid, groups: readonly string[]): EntityJson[] {
  const out: EntityJson[] = [];
  for (const e of entities) {
    if (e.uid.type === 'Group') continue;
    if (e.uid.type === holder.type && e.uid.id === holder.id) out.push({ ...e, parents: groups.map((id) => ({ type: 'Group', id })) });
    else out.push(e);
  }
  for (const id of groups) out.push({ uid: { type: 'Group', id }, attrs: {}, parents: [] });
  return out;
}

/** The message of a call denied because its answer depends on the unknown groups. */
export function groupsUnknownMessage(reason: string): string {
  return `Your groups are unknown (${reason}), and the answer to this call depends on them.`;
}
