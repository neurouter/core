import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import type * as CedarWasm from '@cedar-policy/cedar-wasm/nodejs';
import { approvalSpecOf, approvalWhenOf, compileShorthand, cedarString, NR_DEFAULT_DENY, NR_GROUPS_UNKNOWN, NR_NO_RAW_URLS, NR_POLICY_ERROR, type ApprovalRequirement, type CompiledPolicySet, type PolicyMeta, type ShorthandPolicy } from '@neurouter/shared/policy';
import type { Metrics } from '../../kernel/observability/metrics.js';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import type { ToolDef } from '@neurouter/shared';
import { buildRequest, buildScriptRequest, groupsUnknownReason, type BuiltRequest, type PolicyCallContext, type PolicyInput, type ScriptPolicyInput } from './cedar-request.js';
import { assignments, groupHolder, groupIndexOf, groupsUnknownMessage, MAX_ENUMERATED_GROUPS, relevantGroups, withGroups, type GroupIndex } from './groups-unknown.js';
import { cedarMark, principalKey, shorthandMark, type MarkTarget, type PolicyMark, type PolicyMarksCache } from './policy-marks.js';

/**
 * Policy evaluation at pipeline step 6, by the Cedar engine. YAML shorthand rules compile to Cedar; built-ins and the
 * default allow are Cedar policies too, so the engine runs on every call. `NEUROUTER_POLICIES=off` turns the step off
 * (no evaluator decides, no marks, no approvals); the engine is then not loaded.
 *
 * Fail closed: an evaluation error (a policy that errors, a failed call, a wasm trap) is a deny (`nr:policy-error`).
 * Cedar only narrows: it runs after kill switches, scopes and the read-only default, and its allow never re-grants.
 */

export type PolicyOutcome =
  | { kind: 'allow'; policies: string[] }
  /** `groupsUnknown`: decided without the principal because its IdP groups are unknown (the reason). */
  | { kind: 'deny'; policy: string; message: string; policies: string[]; groupsUnknown?: string }
  /** Fail closed: the engine could not answer. */
  | { kind: 'error'; policy: string; message: string; errors: string[] }
  /** An argument a policy compares can't be represented exactly (numbers, S9): invalid arguments, not a deny. */
  | { kind: 'refuse'; arg: string; reason: string }
  /**
   * Every determining forbid is an approval policy (`@approval`): the call needs an approval (forbid > approval >
   * permit). `policy`/`message`: the first by precedence; `requirements`: each determining approval policy.
   */
  | { kind: 'approval'; policy: string; message: string; policies: string[]; requirements: ApprovalRequirement[] };

/**
 * An approval policy matched a write that can't wait for an approval here (no approvals on this deployment, or a
 * composite tool's own call): refused. Direct writes elsewhere get a one-call approval (docs/approvals.md).
 */
export const NR_APPROVAL_UNAVAILABLE = 'nr:approval-unavailable';
/** A call needs an approval the running batch does not hold. */
export const NR_APPROVAL_NOT_COVERED = 'nr:approval-not-covered';

export const POLICY_ERROR_MESSAGE = 'The call was refused because the policies could not be evaluated.';

/**
 * Native Cedar policies of an environment (appended after its compiled YAML rules), or null. Storage and authoring
 * provide them (P3); tests set them directly.
 */
export type NativeSets = (environmentId: string, rules: readonly PolicySpec[]) => EngineSet | null;

/* ------------------------------------------------------------------ wasm host */

type Cedar = typeof CedarWasm;
const requireCjs = createRequire(import.meta.url);
const CEDAR_MODULE = '@cedar-policy/cedar-wasm/nodejs';

/**
 * Owns the wasm instance. A trap (`WebAssembly.RuntimeError`) leaves the instance unusable, so the host loads a fresh
 * one (a few ms) and every pre-parsed set is parsed again on its next use (`generation`).
 */
export class CedarHost {
  private mod: Cedar;
  generation = 0;
  constructor(private readonly load: () => Cedar = loadCedar) {
    this.mod = load();
  }
  get cedar(): Cedar {
    return this.mod;
  }
  reload(): void {
    this.mod = this.load();
    this.generation++;
  }
}

export function loadCedar(): Cedar {
  const id = requireCjs.resolve(CEDAR_MODULE);
  delete requireCjs.cache[id];
  return requireCjs(id) as Cedar;
}

/* ------------------------------------------------------------------ engine */

interface Slot {
  hash: string;
  generation: number;
}

export interface CedarEngineOptions {
  host?: CedarHost;
  metrics?: Metrics;
  log?: { warn(o: object, msg: string): void; error(o: object, msg: string): void };
}

/** A compiled set with a content hash (its pre-parsed slot is replaced when the hash changes). */
export interface EngineSet extends CompiledPolicySet {
  hash: string;
}

export function withHash(set: CompiledPolicySet): EngineSet {
  return { ...set, hash: createHash('sha256').update(JSON.stringify(set.policies)).digest('hex') };
}

const compiledCache = new WeakMap<readonly PolicySpec[], EngineSet>();

/** The compiled set of an environment's YAML rules (cached per bundle: the rules array is stable for a bundle). */
export function compiledFor(rules: readonly PolicySpec[]): EngineSet {
  let s = compiledCache.get(rules);
  if (!s) {
    s = withHash(compileShorthand(rules as readonly ShorthandPolicy[]));
    compiledCache.set(rules, s);
  }
  return s;
}

/**
 * Native Cedar policies appended after the compiled shorthand (P3 authoring; tests only for now). Ids come from
 * `@id` (prefixed by the layer), messages from `@message`; such a set builds the whole request.
 */
export function withNativeCedar(set: CompiledPolicySet, text: string, cedar: Cedar, scope: 'env' | 'org' = 'env'): EngineSet {
  const parts = cedar.policySetTextToParts(text);
  if (parts.type !== 'success') throw new Error(`Cedar policies do not parse: ${parts.errors.map((e) => e.message).join('; ')}`);
  const policies = { ...set.policies };
  const meta: Record<string, PolicyMeta> = { ...set.meta };
  const argRefs = new Set(set.argRefs);
  let groups = set.needs.groups === true;
  let order = Math.max(0, ...Object.values(set.meta).filter((m) => m.order < Number.MAX_SAFE_INTEGER).map((m) => m.order)) + 1;
  parts.policies.forEach((p, i) => {
    const json = cedar.policyToJson(p);
    if (json.type !== 'success') throw new Error(`Cedar policy ${i + 1} does not convert: ${json.errors.map((e) => e.message).join('; ')}`);
    const ann = (json.json.annotations ?? {}) as Record<string, string | null>;
    let id = `${scope}:${ann.id ?? `policy${i + 1}`}`;
    if (id in policies) id = `${id}#${i + 1}`;
    policies[id] = p;
    const approval = approvalSpecOf(ann, json.json.effect, id);
    const approvalWhen = approval ? approvalWhenOf(ann, id) : undefined;
    meta[id] = { name: id, message: ann.message ?? (approval ? `The "${id}" policy needs an approval.` : `Blocked by the "${id}" policy.`), order: order++, effect: json.json.effect, source: 'cedar', ...(approval ? { approval } : {}), ...(approvalWhen ? { approvalWhen } : {}) };
    collectArgRefs(json.json, argRefs);
    if (refersToGroups(json.json)) groups = true;
  });
  return withHash({ ...set, policies, meta, argRefs: [...argRefs].sort(), needs: { ...set.needs, full: true, ...(groups ? { groups } : {}) } });
}

/** Whether a set holds approval policies (`@approval` forbids). */
export function hasApprovals(set: CompiledPolicySet): boolean {
  return Object.values(set.meta).some((m) => m.approval);
}

const hardSets = new WeakMap<EngineSet, EngineSet>();
/**
 * The *hard* set of an environment: the full set without its approval policies (every plain forbid, plus the
 * permits). It denies what no approval can allow; the full set adds what needs one. Cached per full set.
 */
export function hardSetOf(set: EngineSet): EngineSet {
  if (!hasApprovals(set)) return set;
  let h = hardSets.get(set);
  if (!h) {
    const keep = Object.keys(set.policies).filter((id) => !set.meta[id]?.approval);
    h = withHash({ ...set, policies: Object.fromEntries(keep.map((id) => [id, set.policies[id]!])), meta: Object.fromEntries(keep.map((id) => [id, set.meta[id]!])) });
    hardSets.set(set, h);
  }
  return h;
}

/** The approval requirements of determining policy ids (those with `@approval`), by precedence. */
export function requirementsOf(set: CompiledPolicySet, ids: readonly string[]): ApprovalRequirement[] {
  return ids
    .filter((id) => set.meta[id]?.approval)
    .sort((a, b) => set.meta[a]!.order - set.meta[b]!.order)
    .map((id) => ({ policy: id, name: set.meta[id]!.name, message: set.meta[id]!.message, ...set.meta[id]!.approval! }));
}

/** A `Group` entity anywhere in the policy (scope or condition): `principal in Group::"x"`, `principal.owner in …`. */
function refersToGroups(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(refersToGroups);
  if (typeof node !== 'object' || node === null) return false;
  const o = node as Record<string, unknown>;
  if (o.type === 'Group' && typeof o.id === 'string') return true;
  return Object.values(o).some(refersToGroups);
}

/** Top-level `context.args.<x>` names a policy reads (`.`, `has`). */
function collectArgRefs(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const n of node) collectArgRefs(n, out);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  for (const [k, v] of Object.entries(node)) {
    if ((k === '.' || k === 'has') && typeof v === 'object' && v !== null) {
      const { left, attr } = v as { left?: unknown; attr?: unknown };
      const l = left as { '.'?: { left?: { Var?: string }; attr?: string } } | undefined;
      if (typeof attr === 'string' && l?.['.']?.attr === 'args' && l['.'].left?.Var === 'context') out.add(attr);
    }
    collectArgRefs(v, out);
  }
}

export class CedarEngine {
  readonly host: CedarHost;
  private readonly slots = new Map<string, Slot>();
  constructor(private readonly o: CedarEngineOptions = {}) {
    this.host = o.host ?? new CedarHost();
  }

  /** Pre-parses `set` under `slotId` unless that slot already holds it (one slot per environment). */
  private ensure(slotId: string, set: EngineSet): void {
    const cur = this.slots.get(slotId);
    if (cur && cur.hash === set.hash && cur.generation === this.host.generation) return;
    const r = this.host.cedar.preparsePolicySet(slotId, { staticPolicies: set.policies });
    if (r.type !== 'success') throw new Error(`policy set does not parse: ${r.errors.map((e) => e.message).join('; ')}`);
    this.slots.set(slotId, { hash: set.hash, generation: this.host.generation });
  }

  /** Decides one call. Never throws: any failure is a fail-closed `error` outcome. */
  decide(slotId: string, set: EngineSet, input: PolicyInput): PolicyOutcome {
    return this.decideWith(slotId, set, input.ctx, () => buildRequest(set, input));
  }

  /** Decides a script run (`Action::"scripts/run"`, §8.4). Never throws. */
  decideScript(slotId: string, set: EngineSet, input: ScriptPolicyInput): PolicyOutcome {
    const o = this.decideWith(slotId, set, input.ctx, () => buildScriptRequest(set, input));
    // approvals are for the writes of a script (each inner call), not for the run itself: one on scripts/run refuses it
    return o.kind === 'approval' ? { kind: 'deny', policy: o.policy, message: `${o.message} (approval policies apply to tool calls, not to Action::"scripts/run")`, policies: o.policies } : o;
  }

  private decideWith(slotId: string, set: EngineSet, ctx: PolicyCallContext, build: () => BuiltRequest): PolicyOutcome {
    try {
      const built = build();
      if (built.refused) return { kind: 'refuse', ...built.refused };
      const unknownGroups = set.needs.groups ? groupsUnknownReason(ctx.principal) : null;
      if (unknownGroups) return this.decideGroupsUnknown(slotId, set, ctx, built, unknownGroups);
      return this.exact(slotId, set, built);
    } catch (err) {
      if ((err as Error)?.name === 'RuntimeError') {
        this.o.log?.error({ err }, 'policy engine trapped; reloading it');
        try {
          this.host.reload();
        } catch (reloadErr) {
          this.o.log?.error({ err: reloadErr }, 'policy engine reload failed');
        }
        return this.error('trap', [String((err as Error).message)]);
      }
      return this.error('exception', [String((err as Error)?.message ?? err)]);
    }
  }

  /**
   * The principal's groups are unknown (the IdP did not send the whole list) and some policy names a group. Unknown
   * groups change only what depends on them (docs/groups-and-claims.md): the call is decided with the principal known
   * and its membership in each relevant named group tried both ways (`groups-unknown.ts`). An answer every assignment
   * gives stands; one that depends on the groups is denied with the reason, citing a group policy (fail closed, §5.5).
   */
  private decideGroupsUnknown(slotId: string, set: EngineSet, ctx: PolicyCallContext, built: BuiltRequest, reason: string): PolicyOutcome {
    const req = built.request;
    const ix = groupIndexOf(this.host.cedar, set);
    const groups = relevantGroups(ix, req.action, req.entities);
    if (groups.length > MAX_ENUMERATED_GROUPS) return this.decideSplit(set, built, ix, reason);
    const holder = groupHolder(ctx);
    const outcomes: PolicyOutcome[] = [];
    for (const g of assignments(groups)) {
      const o = this.exact(slotId, set, { ...built, request: { ...req, entities: withGroups(req.entities, holder, g) } });
      if (o.kind === 'error') return o;
      outcomes.push(o);
    }
    return combineAssignments(set, ix, outcomes, reason);
  }

  /** One request with everything known, on the set's pre-parsed slot. */
  private exact(slotId: string, set: EngineSet, built: BuiltRequest): PolicyOutcome {
    this.ensure(slotId, set);
    const r = this.host.cedar.statefulIsAuthorized({ ...built.request, preparsedPolicySetId: slotId } as Parameters<Cedar['statefulIsAuthorized']>[0]);
    if (r.type !== 'success') return this.error('failure', r.errors.map((e) => e.message));
    const { decision, diagnostics } = r.response;
    if (diagnostics.errors.length) return this.error('policy', diagnostics.errors.map((e) => `${e.policyId}: ${e.error.message}`));
    if (decision === 'allow') return { kind: 'allow', policies: diagnostics.reason };
    return denyOf(set, diagnostics.reason, built.rawUrlArg);
  }

  /**
   * Too many relevant named groups to try every assignment: a conservative split. The policies that name no group are
   * evaluated exactly (groups can't change them); the group policies with the principal unknown. A group forbid that
   * may apply, or a group permit the answer would rest on, denies with the reason.
   */
  private decideSplit(set: EngineSet, built: BuiltRequest, ix: GroupIndex, reason: string): PolicyOutcome {
    const req = built.request;
    const ids = Object.keys(set.policies);
    const pick = (list: readonly string[]) => Object.fromEntries(list.map((id) => [id, set.policies[id]!]));
    const isForbid = (id: string) => set.meta[id]?.effect === 'forbid';
    const plain = ids.filter((id) => !ix.byPolicy.has(id));
    const satisfied = (list: string[]): string[] | PolicyOutcome => {
      if (!list.length) return [];
      const r = this.host.cedar.isAuthorized({ principal: req.principal, action: req.action, resource: req.resource, context: req.context as never, entities: req.entities as never, policies: { staticPolicies: pick(list) } });
      if (r.type !== 'success') return this.error('failure', r.errors.map((e) => e.message));
      if (r.response.diagnostics.errors.length) return this.error('policy', r.response.diagnostics.errors.map((e) => `${e.policyId}: ${e.error.message}`));
      return r.response.diagnostics.reason;
    };
    const nForbids = satisfied(plain.filter(isForbid));
    if (!Array.isArray(nForbids)) return nForbids;
    const nPermits = satisfied(plain.filter((id) => !isForbid(id)));
    if (!Array.isArray(nPermits)) return nPermits;
    const grouped = ids.filter((id) => ix.byPolicy.has(id));
    let gSure: string[] = [];
    let gMaybe: string[] = [];
    if (grouped.length) {
      const r = this.host.cedar.isAuthorizedPartial({ principal: null, action: req.action, resource: req.resource, context: req.context as never, entities: req.entities as never, policies: { staticPolicies: pick(grouped) } });
      if (r.type !== 'residuals') return this.error('failure', r.errors.map((e) => e.message));
      if (r.response.errored.length) return this.error('policy', r.response.errored.map((id) => `${id}: evaluation error`));
      gSure = r.response.satisfied;
      gMaybe = r.response.nontrivialResiduals.filter((id) => !gSure.includes(id));
    }
    const sureForbids = [...nForbids, ...gSure.filter(isForbid)];
    const maybeForbids = gMaybe.filter(isForbid);
    if (sureForbids.some((id) => !set.meta[id]?.approval)) return denyOf(set, sureForbids, built.rawUrlArg);
    if (maybeForbids.length) return groupsUnknownDeny(set, maybeForbids, reason);
    if (sureForbids.length) return denyOf(set, sureForbids, built.rawUrlArg);
    const surePermits = [...nPermits, ...gSure.filter((id) => !isForbid(id))];
    if (surePermits.length) return { kind: 'allow', policies: surePermits };
    if (gMaybe.length) return groupsUnknownDeny(set, gMaybe, reason);
    return denyOf(set, [], built.rawUrlArg);
  }

  private error(kind: string, errors: string[]): PolicyOutcome {
    this.o.metrics?.policyErrors.inc({ kind });
    this.o.log?.warn({ kind, errors: errors.slice(0, 5) }, 'policy evaluation failed (denied)');
    return { kind: 'error', policy: NR_POLICY_ERROR, message: POLICY_ERROR_MESSAGE, errors: errors.slice(0, 10) };
  }
}

/** A deny: the reported policy is the first determining forbid by precedence ("first deny wins"). */
function denyOf(set: CompiledPolicySet, reason: readonly string[], rawUrlArg: string | null): PolicyOutcome {
  const forbids = reason.filter((id) => set.meta[id]?.effect === 'forbid').sort((a, b) => set.meta[a]!.order - set.meta[b]!.order);
  const first = forbids[0];
  if (!first) return { kind: 'deny', policy: NR_DEFAULT_DENY, message: 'No policy allows this call for this credential.', policies: [] };
  // forbid > approval > permit: only approval policies determined the deny (the hard set allows the call)
  if (forbids.every((id) => set.meta[id]!.approval)) {
    const m = set.meta[first]!;
    return { kind: 'approval', policy: m.name, message: m.message, policies: forbids, requirements: requirementsOf(set, forbids) };
  }
  // a plain forbid and approval policies: the forbid decides (approval policies never stand in for it)
  const hard = forbids.filter((id) => !set.meta[id]!.approval);
  if (hard.length < forbids.length) return denyOf({ ...set, meta: Object.fromEntries(Object.entries(set.meta).filter(([id]) => !set.meta[id]!.approval)) }, hard, rawUrlArg);
  const m = set.meta[first]!;
  const message = first === NR_NO_RAW_URLS ? `Argument "${rawUrlArg ?? ''}" must be an identifier, not a URL or relative path.` : m.message;
  return { kind: 'deny', policy: m.name, message, policies: forbids };
}

/**
 * Combines the outcomes of every group assignment (none is an error). The same outcome everywhere stands (an allow
 * keeps the permits every assignment shares). Denies by different policies are still a deny, but the deciding policy
 * depends on the groups; any other disagreement depends on them too. Both are denied with the reason, citing the group
 * policies among the deciding ones.
 */
export function combineAssignments(set: CompiledPolicySet, ix: GroupIndex, outcomes: readonly PolicyOutcome[], reason: string): PolicyOutcome {
  const first = outcomes[0]!;
  const sig = (o: PolicyOutcome) => (o.kind === 'allow' ? 'allow' : o.kind === 'deny' || o.kind === 'approval' ? `${o.kind}|${o.policy}|${[...o.policies].sort().join(',')}` : o.kind);
  if (outcomes.every((o) => sig(o) === sig(first))) {
    if (first.kind !== 'allow') return first;
    const shared = first.policies.filter((id) => outcomes.every((o) => o.kind === 'allow' && o.policies.includes(id)));
    return { kind: 'allow', policies: shared };
  }
  if (outcomes.every((o) => o.kind === 'deny')) {
    if (outcomes.every((o) => (o as { policy: string }).policy === (first as { policy: string }).policy)) return first;
    // a forbid that denies under every assignment decides whatever the groups
    const common = (first as { policies: string[] }).policies.filter((id) => outcomes.every((o) => (o as { policies: string[] }).policies.includes(id)));
    if (common.length) return denyOf(set, common, null);
  }
  if (outcomes.every((o) => o.kind === 'approval')) {
    // an approval under every assignment, by policies that depend on the groups: require all of them (an approval
    // that satisfies each covers whichever applies)
    const ids = [...new Set(outcomes.flatMap((o) => (o as { policies: string[] }).policies))].sort((a, b) => set.meta[a]!.order - set.meta[b]!.order);
    const m = set.meta[ids[0]!]!;
    return { kind: 'approval', policy: m.name, message: m.message, policies: ids, requirements: requirementsOf(set, ids) };
  }
  const deciding = new Set<string>();
  for (const o of outcomes) if (o.kind === 'allow' || o.kind === 'deny' || o.kind === 'approval') for (const id of o.policies) deciding.add(id);
  return groupsUnknownDeny(set, [...deciding].filter((id) => ix.byPolicy.has(id)), reason);
}

/** A deny because the answer depends on the unknown groups: group forbids first (by precedence), then group permits. */
function groupsUnknownDeny(set: CompiledPolicySet, ids: readonly string[], reason: string): PolicyOutcome {
  const rank = (id: string) => (set.meta[id]?.effect === 'forbid' ? 0 : 1);
  const sorted = [...new Set(ids)].filter((id) => set.meta[id]).sort((a, b) => rank(a) - rank(b) || set.meta[a]!.order - set.meta[b]!.order);
  const forbids = sorted.filter((id) => set.meta[id]!.effect === 'forbid');
  return { kind: 'deny', policy: sorted[0] ? set.meta[sorted[0]]!.name : NR_GROUPS_UNKNOWN, message: groupsUnknownMessage(reason), policies: forbids.length ? forbids : sorted, groupsUnknown: reason };
}

/* ------------------------------------------------------------------ evaluator (the switch) */

/** What step 6 records in `policy_trail` besides the step, result and detail. */
export interface PolicyTrailExtra {
  policies?: string[];
  errors?: string[];
  groupsUnknown?: string;
  /** The approval policies that determined the call (it needed an approval), or that a held approval satisfied. */
  approval?: string[];
}

export interface PolicyStepResultOf {
  outcome: PolicyOutcome;
  trail: PolicyTrailExtra;
}

const ALLOW: PolicyStepResultOf = Object.freeze({ outcome: Object.freeze({ kind: 'allow', policies: [] }) as PolicyOutcome, trail: Object.freeze({}) });

/**
 * The policy step. `enabled` (`NEUROUTER_POLICIES`, default on): the Cedar engine decides every call. Off: the step is
 * skipped (the pipeline does not call `evaluate`), every query here answers "no policies" and the engine is not loaded.
 */
export class PolicyEvaluator {
  readonly enabled: boolean;
  /** The Cedar engine; null when policies are off. A load failure with policies on fails boot (closed). */
  readonly engine: CedarEngine | null;
  /** Native Cedar policies and layers per environment (published policy sets; tests). */
  native: NativeSets | null;
  constructor(o: { enabled?: boolean; metrics?: Metrics; log?: CedarEngineOptions['log']; engine?: CedarEngine; native?: NativeSets } = {}) {
    this.enabled = o.enabled ?? true;
    this.native = o.native ?? null;
    this.engine = this.enabled ? (o.engine ?? new CedarEngine({ ...(o.metrics ? { metrics: o.metrics } : {}), ...(o.log ? { log: o.log } : {}) })) : null;
  }

  /** The environment's layered set (org layer, native Cedar, default effect), when one is published. */
  nativeSet(environmentId: string, rules: readonly PolicySpec[]): EngineSet | null {
    if (!this.engine || !this.native) return null;
    return this.native(environmentId, rules);
  }

  /** The policy set a decision uses: the layered set, else the compiled YAML rules. */
  setFor(environmentId: string, rules: readonly PolicySpec[], native?: EngineSet | null): EngineSet {
    return native ?? this.nativeSet(environmentId, rules) ?? compiledFor(rules);
  }

  /** Whether the environment has any policy besides the built-ins (YAML rules or native Cedar); false when off. */
  hasPolicies(environmentId: string, rules: readonly PolicySpec[]): boolean {
    return this.enabled && (rules.length > 0 || this.nativeSet(environmentId, rules) !== null);
  }

  /** Whether a decision may read the task's data-flow history (a `sequence` rule, or native Cedar policies). */
  readsHistory(environmentId: string, rules: readonly PolicySpec[]): boolean {
    return this.enabled && (rules.some((r) => r.deny.sequence) || this.nativeSet(environmentId, rules) !== null);
  }

  /**
   * Decides one call. `approved`: the approval policy ids a held approval satisfies (a resumed batch, docs/approvals.md). Then the
   * *hard* set decides the call again, on its own slot: an approval never overrides a plain forbid, and it satisfies
   * only the policies recorded on it (a call that needs another approval stays an `approval` outcome).
   */
  evaluate(slotId: string, rules: readonly PolicySpec[], input: PolicyInput, native?: EngineSet, o: { approved?: ReadonlySet<string> } = {}): PolicyStepResultOf {
    if (!this.engine) return ALLOW;
    const set = this.setFor(input.ctx.environment.id, rules, native);
    const cedar = this.engine.decide(slotId, set, input);
    if (o.approved && hasApprovals(set)) {
      const hard = this.engine.decide(`${slotId}#hard`, hardSetOf(set), input);
      if (hard.kind !== 'allow') return { outcome: hard, trail: trailOf(hard) };
      if (cedar.kind === 'approval' && cedar.policies.every((id) => o.approved!.has(id))) return { outcome: { kind: 'allow', policies: hard.policies }, trail: { ...trailOf(hard), approval: cedar.policies } };
    }
    return { outcome: cedar, trail: trailOf(cedar) };
  }

  /** The environment's policy set and its hard set when it has approval policies; null otherwise (and when off). */
  approvalSets(environmentId: string, rules: readonly PolicySpec[]): { full: EngineSet; hard: EngineSet } | null {
    const full = this.nativeSet(environmentId, rules);
    if (!full || !hasApprovals(full)) return null;
    return { full, hard: hardSetOf(full) };
  }

  /**
   * A script run (`Action::"scripts/run"`, §8.4), once before it runs. Only native Cedar policies can name this action
   * (every compiled YAML rule is scoped to `Action::"tools/call"`), so YAML-only sets allow it without evaluating anything.
   */
  evaluateScript(rules: readonly PolicySpec[], input: ScriptPolicyInput, native?: EngineSet): PolicyStepResultOf {
    if (!this.engine) return ALLOW;
    const set = native ?? this.nativeSet(input.ctx.environment.id, rules);
    if (!set) return ALLOW;
    const cedar = this.engine.decideScript(input.ctx.environment.id, set, input);
    return { outcome: cedar, trail: trailOf(cedar) };
  }
}

export interface MarksInput {
  ctx: PolicyCallContext;
  rules: readonly PolicySpec[];
  tools: readonly ToolDef[];
  buildHash: string;
  /** Native Cedar policies (tests; P3 authoring). */
  native?: EngineSet;
  /**
   * Admin MCP, before a call: what is known of each tool's `context.target` (policy-marks.ts `MarkTarget`), and a key
   * for what it depends on (cached marks are per key). Absent: the target is unknown as a whole.
   */
  target?: { of: (tool: ToolDef) => MarkTarget | null; key: string };
}

const rulesIds = new WeakMap<readonly PolicySpec[], number>();
let nextRulesId = 0;
/** A process-local id of a rules array (bundles keep the same array while they are cached). */
function rulesId(rules: readonly PolicySpec[]): number {
  let id = rulesIds.get(rules);
  if (id === undefined) {
    id = nextRulesId++;
    rulesIds.set(rules, id);
  }
  return id;
}

/**
 * Discovery marks of `tools` (only marked tools are in the map). No rules, or policies off: an empty map at no cost.
 *
 * YAML rules are classified from their structure (`shorthandMark`): partial evaluation gives the same answers for
 * compiled YAML (a property test checks it on random rule lists) but costs ~4 ms per tool on a cold cache, because the
 * partial API parses the policy text on every call. A layered set (native Cedar, the org layer, a default deny) is
 * classified by partial evaluation.
 */
export function policyMarks(ev: PolicyEvaluator, cache: PolicyMarksCache, input: MarksInput): Map<string, PolicyMark> {
  const out = new Map<string, PolicyMark>();
  const engine = ev.engine;
  if (!engine) return out;
  const { ctx, rules, tools, buildHash } = input;
  const native = input.native ?? ev.nativeSet(ctx.environment.id, rules);
  if (!rules.length && !native) return out;
  // the Admin MCP's target: resolved (during a call) or what is known before one
  const admin = ctx.admin ? `|${[...ctx.admin.scopes].sort().join(',')}|${ctx.admin.target ? JSON.stringify(ctx.admin.target) : `?${input.target?.key ?? ''}`}` : '';
  const key = `${ctx.environment.id}|${native ? native.hash : rulesId(rules)}|${buildHash}|${native ? `cedar|${principalKey(native, ctx)}` : 'yaml'}${admin}`;
  const known = cache.get(key);
  for (const t of tools) {
    let m = known.get(t.name);
    if (m === undefined) {
      try {
        m = native ? cedarMark(engine.host.cedar, native, ctx, t, input.target?.of(t)) : shorthandMark(rules, t);
      } catch {
        m = null;
      }
      known.set(t.name, m);
    }
    if (m) out.set(t.name, m);
  }
  return out;
}

/** Trail fields for a Cedar decision: the determining ids (left out when only the default allow decided) and errors. */
function trailOf(o: PolicyOutcome): PolicyTrailExtra {
  if (o.kind === 'allow') {
    const ids = o.policies.filter((id) => id !== 'nr:default-allow');
    return ids.length ? { policies: o.policies } : {};
  }
  if (o.kind === 'deny') return { ...(o.policies.length ? { policies: o.policies } : {}), ...(o.groupsUnknown ? { groupsUnknown: o.groupsUnknown } : {}) };
  if (o.kind === 'approval') return { policies: o.policies, approval: o.requirements.map((r) => r.policy) };
  if (o.kind === 'error') return { errors: o.errors };
  return {};
}

/** Cedar text of a compiled set, in precedence order (docs, CLI and tests). */
export function cedarText(set: CompiledPolicySet): string {
  return Object.keys(set.policies)
    .sort((a, b) => set.meta[a]!.order - set.meta[b]!.order)
    .map((id) => (set.meta[id]!.source === 'cedar' && !set.policies[id]!.includes('@id(') ? `@id(${cedarString(id)})\n${set.policies[id]}` : set.policies[id]))
    .join('\n\n');
}
