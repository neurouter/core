import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import type * as CedarWasm from '@cedar-policy/cedar-wasm/nodejs';
import { approvalSpecOf, compileShorthand, cedarString, NR_DEFAULT_DENY, NR_GROUPS_UNKNOWN, NR_NO_RAW_URLS, NR_POLICY_ERROR, type ApprovalRequirement, type CompiledPolicySet, type PolicyMeta, type ShorthandPolicy } from '@neurouter/shared/policy';
import type { Metrics } from '../../kernel/observability/metrics.js';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import type { ToolDef } from '@neurouter/shared';
import { buildRequest, buildScriptRequest, groupsUnknownReason, type BuiltRequest, type PolicyCallContext, type PolicyInput, type ScriptPolicyInput } from './cedar-request.js';
import { cedarMark, principalKey, shorthandMark, type PolicyMark, type PolicyMarksCache } from './policy-marks.js';
import { evaluatePolicies, type LegacyOptions } from './legacy-policy.js';

/**
 * Policy evaluation at pipeline step 6. `NEUROUTER_POLICY_ENGINE`:
 * - `legacy` (default): the 0.6.13 evaluator decides (`legacy-policy.ts`); the wasm engine is not loaded.
 * - `shadow`: legacy decides; Cedar runs beside it. Every comparison is counted by outcome
 *   (`neurouter_policy_shadow_evaluations_total{outcome=agree|mismatch|error}`); a different answer is also logged and
 *   counted (`neurouter_policy_shadow_mismatch_total`, `policy_trail` `shadow`), and an agreeing one records Cedar's
 *   determining policy ids in `policy_trail` as cedar mode does.
 * - `cedar`: Cedar decides. The YAML rules compile to Cedar (bug-compatible); built-ins and the default allow are
 *   Cedar policies too, so the engine runs on every call.
 *
 * Fail closed: an evaluation error (a policy that errors, a failed call, a wasm trap) is a deny (`nr:policy-error`).
 * Cedar only narrows: it runs after kill switches, scopes and the read-only default, and its allow never re-grants.
 */

export type PolicyEngineMode = 'legacy' | 'shadow' | 'cedar';
export const POLICY_ENGINE_MODES: readonly PolicyEngineMode[] = ['legacy', 'shadow', 'cedar'];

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

/** Approval policies need the Cedar engine: in shadow mode a call one of them matches is refused (fail closed). */
export const NR_APPROVAL_NEEDS_CEDAR = 'nr:approval-needs-cedar';
/** An approval policy matched a call that is not part of a script batch (tool mode, `call_tool`): refused. */
export const NR_APPROVAL_TOOL_MODE = 'nr:approval-in-scripts-only';
/** A call needs an approval the running batch does not hold. */
export const NR_APPROVAL_NOT_COVERED = 'nr:approval-not-covered';

export const POLICY_ERROR_MESSAGE = 'The call was refused because the policies could not be evaluated.';

/**
 * The phase-4 fixes (§16.1), each behind its own flag and applied by every engine (shadow compares like with like):
 * - `composites` (S1/Q5, `NEUROUTER_POLICY_COMPOSITES`): a composite tool's own call is checked at dispatch (tool kill
 *   switch, policies on its name and tags) before its script runs; its inner calls are checked as before.
 * - `replayCheck` (S3, `NEUROUTER_POLICY_REPLAY_CHECK`): a read a script's execute pass answers from its dry run (B1)
 *   goes through the policy step again, now, with the execute pass's history.
 * - `persistHistory` (`NEUROUTER_POLICY_PERSIST_HISTORY`): a task's data-flow history (successful calls' tools and
 *   tags) is stored with the task, so another instance or a restart still sees it.
 * - `emptyLists` (Q1, `NEUROUTER_POLICY_EMPTY_LISTS`): `tools: []` / `tags: []` name no tool (they named every tool).
 *
 * The first three only add denies; they default to on in cedar mode. `emptyLists` removes denies; it is off unless set.
 */
export interface PolicyFixes {
  composites: boolean;
  replayCheck: boolean;
  persistHistory: boolean;
  emptyLists: boolean;
}

export const NO_POLICY_FIXES: PolicyFixes = Object.freeze({ composites: false, replayCheck: false, persistHistory: false, emptyLists: false });

/** The fixes in effect: the explicit flags, else the engine's defaults. */
export function policyFixes(mode: PolicyEngineMode, flags: { composites?: boolean | undefined; replayCheck?: boolean | undefined; persistHistory?: boolean | undefined; emptyLists?: boolean | undefined } = {}): PolicyFixes {
  const cedar = mode === 'cedar';
  return { composites: flags.composites ?? cedar, replayCheck: flags.replayCheck ?? cedar, persistHistory: flags.persistHistory ?? cedar, emptyLists: flags.emptyLists ?? false };
}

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
const compiledCacheQ1 = new WeakMap<readonly PolicySpec[], EngineSet>();

/**
 * The compiled set of an environment's YAML rules (cached per bundle: the rules array is stable for a bundle).
 * `emptyLists`: the Q1 fix (an empty `tools`/`tags` list names no tool).
 */
export function compiledFor(rules: readonly PolicySpec[], o: { emptyLists?: boolean } = {}): EngineSet {
  const cache = o.emptyLists ? compiledCacheQ1 : compiledCache;
  let s = cache.get(rules);
  if (!s) {
    s = withHash(compileShorthand(rules as readonly ShorthandPolicy[], o.emptyLists ? { emptyListsNameNothing: true } : {}));
    cache.set(rules, s);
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
    meta[id] = { name: id, message: ann.message ?? (approval ? `The "${id}" policy needs an approval.` : `Blocked by the "${id}" policy.`), order: order++, effect: json.json.effect, source: 'cedar', ...(approval ? { approval } : {}) };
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
      if (unknownGroups) return this.decideWithoutPrincipal(set, built, unknownGroups);
      this.ensure(slotId, set);
      const r = this.host.cedar.statefulIsAuthorized({ ...built.request, preparsedPolicySetId: slotId } as Parameters<Cedar['statefulIsAuthorized']>[0]);
      if (r.type !== 'success') return this.error('failure', r.errors.map((e) => e.message));
      const { decision, diagnostics } = r.response;
      if (diagnostics.errors.length) return this.error('policy', diagnostics.errors.map((e) => `${e.policyId}: ${e.error.message}`));
      if (decision === 'allow') return { kind: 'allow', policies: diagnostics.reason };
      return denyOf(set, diagnostics.reason, built.rawUrlArg);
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
   * The principal's groups are unknown (the IdP did not send the whole list) and some policy names a group: decide
   * with the principal unknown (partial evaluation). Only an answer that holds for any principal stands; a call
   * whose answer depends on the principal is denied with the reason (fail closed, §5.5).
   */
  private decideWithoutPrincipal(set: EngineSet, built: BuiltRequest, reason: string): PolicyOutcome {
    const req = built.request;
    const r = this.host.cedar.isAuthorizedPartial({
      principal: null,
      action: req.action,
      resource: req.resource,
      context: req.context as never,
      entities: req.entities as never,
      policies: { staticPolicies: set.policies },
    });
    if (r.type !== 'residuals') return this.error('failure', r.errors.map((e) => e.message));
    const res = r.response;
    if (res.errored.length) return this.error('policy', res.errored.map((id) => `${id}: evaluation error`));
    if (res.decision === 'allow' && !res.nontrivialResiduals.length) return { kind: 'allow', policies: res.mustBeDetermining };
    if (res.decision === 'deny' && res.mustBeDetermining.some((id) => set.meta[id]?.effect === 'forbid')) return denyOf(set, res.mustBeDetermining, built.rawUrlArg);
    const forbids = [...new Set([...res.nontrivialResiduals, ...res.mayBeDetermining])].filter((id) => set.meta[id]?.effect === 'forbid').sort((a, b) => set.meta[a]!.order - set.meta[b]!.order);
    return { kind: 'deny', policy: forbids[0] ? set.meta[forbids[0]]!.name : NR_GROUPS_UNKNOWN, message: `Your groups are unknown (${reason}), and the answer to this call depends on them.`, policies: forbids, groupsUnknown: reason };
  }

  private error(kind: string, errors: string[]): PolicyOutcome {
    this.o.metrics?.policyErrors.inc({ kind });
    this.o.log?.warn({ kind, errors: errors.slice(0, 5) }, 'policy evaluation failed (denied)');
    return { kind: 'error', policy: NR_POLICY_ERROR, message: POLICY_ERROR_MESSAGE, errors: errors.slice(0, 10) };
  }
}

/** A deny: the reported policy is the first determining forbid by precedence (legacy "first deny wins"). */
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

/* ------------------------------------------------------------------ evaluator (the flag) */

/** What step 6 records in `policy_trail` besides the step, result and detail. */
export interface PolicyTrailExtra {
  policies?: string[];
  errors?: string[];
  groupsUnknown?: string;
  /** The approval policies that determined the call (it needed an approval), or that a held approval satisfied. */
  approval?: string[];
  shadow?: { result: 'pass' | 'fail'; policy?: string; message?: string; errors?: string[] };
}

export interface PolicyStepResultOf {
  outcome: PolicyOutcome;
  trail: PolicyTrailExtra;
}

function legacyOutcome(input: PolicyInput, rules: readonly PolicySpec[], o: LegacyOptions = {}): PolicyOutcome {
  const r = evaluatePolicies(rules, input.tool, input.args, input.history, input.now, o);
  return r.deny ? { kind: 'deny', policy: r.policy, message: r.message, policies: [] } : { kind: 'allow', policies: [] };
}

const isDeny = (o: PolicyOutcome) => o.kind !== 'allow';

/** True when both engines answer the same for the agent (allow/deny, policy name and message). */
export function sameAnswer(a: PolicyOutcome, b: PolicyOutcome): boolean {
  if (a.kind === 'allow' || b.kind === 'allow') return a.kind === b.kind;
  if (a.kind === 'refuse' || b.kind === 'refuse') return false;
  return a.policy === b.policy && a.message === b.message;
}

export class PolicyEvaluator {
  readonly mode: PolicyEngineMode;
  readonly engine: CedarEngine | null;
  readonly fixes: PolicyFixes;
  /** Native Cedar policies per environment (P3 storage; tests). Never read in legacy mode. */
  native: NativeSets | null;
  /**
   * Whether an environment's stored policies hold approval rules (`@approval`). Legacy and shadow do not enforce native
   * Cedar; there an approval rule fails closed: every write of the environment is refused (`nr:approval-needs-cedar`).
   */
  approvalRules: ((environmentId: string) => boolean) | null;
  constructor(private readonly o: { mode: PolicyEngineMode; metrics?: Metrics; log?: CedarEngineOptions['log']; engine?: CedarEngine; fixes?: PolicyFixes; native?: NativeSets; approvalRules?: (environmentId: string) => boolean }) {
    this.mode = o.mode;
    this.approvalRules = o.approvalRules ?? null;
    this.fixes = o.fixes ?? policyFixes(o.mode);
    this.native = o.native ?? null;
    // `legacy` never loads the wasm engine; a load failure in `cedar` mode fails boot (closed)
    let engine: CedarEngine | null = null;
    if (o.mode !== 'legacy') {
      try {
        engine = o.engine ?? new CedarEngine({ ...(o.metrics ? { metrics: o.metrics } : {}), ...(o.log ? { log: o.log } : {}) });
      } catch (err) {
        if (o.mode === 'cedar') throw err;
        o.log?.error({ err }, 'policy engine failed to load; shadow mode is off');
      }
    }
    this.engine = engine;
  }

  /** The legacy evaluator's options for the fixes in effect. */
  private get legacyOptions(): LegacyOptions {
    return this.fixes.emptyLists ? { emptyListsNameNothing: true } : {};
  }

  /** The environment's native Cedar set (with its compiled YAML rules), when the engine runs and one is configured. */
  nativeSet(environmentId: string, rules: readonly PolicySpec[]): EngineSet | null {
    if (this.mode === 'legacy' || !this.engine || !this.native) return null;
    return this.native(environmentId, rules);
  }

  /** The policy set a Cedar decision uses: the native set, else the compiled YAML rules. */
  setFor(environmentId: string, rules: readonly PolicySpec[], native?: EngineSet | null): EngineSet {
    return native ?? this.nativeSet(environmentId, rules) ?? compiledFor(rules, { emptyLists: this.fixes.emptyLists });
  }

  /** Whether the environment has any policy besides the built-ins (YAML rules or native Cedar). */
  hasPolicies(environmentId: string, rules: readonly PolicySpec[]): boolean {
    return rules.length > 0 || this.nativeSet(environmentId, rules) !== null;
  }

  /** Whether a decision may read the task's data-flow history (a `sequence` rule, or native Cedar policies). */
  readsHistory(environmentId: string, rules: readonly PolicySpec[]): boolean {
    return rules.some((r) => r.deny.sequence) || this.nativeSet(environmentId, rules) !== null;
  }

  /**
   * Decides one call. `approved`: the approval policy ids a held approval satisfies (a resumed batch, docs/approvals.md). Then the
   * *hard* set decides the call again, on its own slot: an approval never overrides a plain forbid, and it satisfies
   * only the policies recorded on it (a call that needs another approval stays an `approval` outcome).
   */
  evaluate(slotId: string, rules: readonly PolicySpec[], input: PolicyInput, native?: EngineSet, o: { approved?: ReadonlySet<string> } = {}): PolicyStepResultOf {
    if (this.mode !== 'cedar' && input.tool.risk.write && this.approvalRules?.(input.ctx.environment.id)) {
      const message = 'This environment has approval policies, and approvals need NEUROUTER_POLICY_ENGINE=cedar; its writes are refused until then.';
      return { outcome: { kind: 'deny', policy: NR_APPROVAL_NEEDS_CEDAR, message, policies: [] }, trail: {} };
    }
    if (this.mode === 'legacy' || !this.engine) return { outcome: legacyOutcome(input, rules, this.legacyOptions), trail: {} };
    const set = this.setFor(input.ctx.environment.id, rules, native);
    let cedar = this.engine.decide(slotId, set, input);
    if (o.approved && hasApprovals(set)) {
      const hard = this.engine.decide(`${slotId}#hard`, hardSetOf(set), input);
      if (hard.kind !== 'allow') cedar = hard;
      else if (cedar.kind === 'approval' && cedar.policies.every((id) => o.approved!.has(id))) {
        if (this.mode === 'cedar') return { outcome: { kind: 'allow', policies: hard.policies }, trail: { ...trailOf(hard), approval: cedar.policies } };
      }
    }
    if (this.mode === 'cedar') return { outcome: cedar, trail: trailOf(cedar) };
    const legacy = legacyOutcome(input, rules, this.legacyOptions);
    const shadowed = this.shadowed(legacy, cedar, { tool: input.tool.name, environment: input.ctx.environment.id });
    // shadow: the legacy evaluator decides, but it has no approval outcome. A call an approval policy matches is
    // refused rather than let through unapproved (fail closed); approvals themselves need the cedar engine.
    if (cedar.kind === 'approval' && legacy.kind === 'allow') {
      const message = `This call needs an approval (${cedar.message}), and approvals need NEUROUTER_POLICY_ENGINE=cedar; it was refused.`;
      return { outcome: { kind: 'deny', policy: NR_APPROVAL_NEEDS_CEDAR, message, policies: cedar.policies }, trail: shadowed.trail };
    }
    return shadowed;
  }

  /**
   * The environment's policy set and its hard set when it has approval policies and the cedar engine decides; null
   * otherwise (no approval flow: legacy has no approval outcome, shadow refuses such calls).
   */
  approvalSets(environmentId: string, rules: readonly PolicySpec[]): { full: EngineSet; hard: EngineSet } | null {
    if (this.mode !== 'cedar' || !this.engine) return null;
    const full = this.nativeSet(environmentId, rules);
    if (!full || !hasApprovals(full)) return null;
    return { full, hard: hardSetOf(full) };
  }

  /**
   * A script run (`Action::"scripts/run"`, §8.4), once before it runs. Only native Cedar policies can name this action
   * (every compiled YAML rule is scoped to `Action::"tools/call"`), so the legacy evaluator and YAML-only sets allow it
   * without evaluating anything.
   */
  evaluateScript(rules: readonly PolicySpec[], input: ScriptPolicyInput, native?: EngineSet): PolicyStepResultOf {
    const allow: PolicyOutcome = { kind: 'allow', policies: [] };
    if (this.mode === 'legacy' || !this.engine) return { outcome: allow, trail: {} };
    const set = native ?? this.nativeSet(input.ctx.environment.id, rules);
    if (!set) return { outcome: allow, trail: {} };
    const cedar = this.engine.decideScript(input.ctx.environment.id, set, input);
    if (this.mode === 'cedar') return { outcome: cedar, trail: trailOf(cedar) };
    return this.shadowed(allow, cedar, { tool: 'scripts/run', environment: input.ctx.environment.id });
  }

  /** Shadow mode: legacy decides; Cedar's answer is compared, counted and (when different) logged and put on the trail. */
  private shadowed(legacy: PolicyOutcome, cedar: PolicyOutcome, where: { tool: string; environment: string }): PolicyStepResultOf {
    const agree = sameAnswer(legacy, cedar);
    this.o.metrics?.policyShadowEvaluations.inc({ outcome: cedar.kind === 'error' ? 'error' : agree ? 'agree' : 'mismatch' });
    // agreement: the trail carries what Cedar determined (the policy ids), as in cedar mode
    if (agree) return { outcome: legacy, trail: trailOf(cedar) };
    this.o.metrics?.policyShadowMismatch.inc({ legacy: isDeny(legacy) ? 'deny' : 'allow', cedar: cedar.kind });
    this.o.log?.warn({ ...where, legacy: summary(legacy), cedar: summary(cedar) }, 'policy shadow mismatch');
    const shadow: PolicyTrailExtra['shadow'] = cedar.kind === 'allow' ? { result: 'pass' } : cedar.kind === 'refuse' ? { result: 'fail', policy: 'refuse', message: `${cedar.arg} ${cedar.reason}` } : { result: 'fail', policy: cedar.policy, message: cedar.message, ...(cedar.kind === 'error' ? { errors: cedar.errors } : {}) };
    return { outcome: legacy, trail: { shadow } };
  }
}

export interface MarksInput {
  ctx: PolicyCallContext;
  rules: readonly PolicySpec[];
  tools: readonly ToolDef[];
  buildHash: string;
  /** Native Cedar policies (tests; P3 authoring). */
  native?: EngineSet;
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
 * Discovery marks of `tools` (only marked tools are in the map). No rules: an empty map at no cost.
 *
 * YAML rules are classified from their structure (`shorthandMark`), whatever the engine: partial evaluation gives
 * the same answers for compiled YAML (tested) but costs ~4 ms per tool on a cold cache, because the partial API
 * parses the policy text on every call. A set with native Cedar policies is classified by partial evaluation.
 */
export function policyMarks(ev: PolicyEvaluator, cache: PolicyMarksCache, input: MarksInput): Map<string, PolicyMark> {
  const out = new Map<string, PolicyMark>();
  const { ctx, rules, tools, buildHash } = input;
  const native = input.native ?? ev.nativeSet(ctx.environment.id, rules);
  if (!rules.length && !native) return out;
  const engine = ev.mode === 'legacy' ? null : ev.engine;
  const set = engine && native ? native : null;
  const q1 = ev.fixes.emptyLists;
  const key = `${ctx.environment.id}|${set ? set.hash : rulesId(rules)}|${buildHash}|${set ? `cedar|${principalKey(set, ctx)}` : `yaml${q1 ? '|q1' : ''}`}`;
  const known = cache.get(key);
  for (const t of tools) {
    // composites are marked once their own calls are checked (S1)
    if (t.kind === 'composite' && !ev.fixes.composites) continue;
    let m = known.get(t.name);
    if (m === undefined) {
      try {
        m = set && engine ? cedarMark(engine.host.cedar, set, ctx, t) : shorthandMark(rules, t, q1 ? { emptyListsNameNothing: true } : {});
      } catch {
        m = null;
      }
      known.set(t.name, m);
    }
    if (m) out.set(t.name, m);
  }
  return out;
}

function summary(o: PolicyOutcome): string {
  return o.kind === 'allow' ? 'allow' : o.kind === 'refuse' ? `refuse:${o.arg}` : `${o.kind}:${o.policy}`;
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
