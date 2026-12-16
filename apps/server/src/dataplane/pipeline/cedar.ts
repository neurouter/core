import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import type * as CedarWasm from '@cedar-policy/cedar-wasm/nodejs';
import { compileShorthand, cedarString, NR_DEFAULT_DENY, NR_GROUPS_UNKNOWN, NR_NO_RAW_URLS, NR_POLICY_ERROR, type CompiledPolicySet, type PolicyMeta, type ShorthandPolicy } from '@neurouter/shared/policy';
import type { Metrics } from '../../kernel/observability/metrics.js';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import type { ToolDef } from '@neurouter/shared';
import { buildRequest, groupsUnknownReason, type BuiltRequest, type PolicyCallContext, type PolicyInput } from './cedar-request.js';
import { cedarMark, principalKey, shorthandMark, type PolicyMark, type PolicyMarksCache } from './policy-marks.js';
import { evaluatePolicies } from './legacy-policy.js';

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
  | { kind: 'refuse'; arg: string; reason: string };
// An approval outcome (`@approval` forbids, two pre-parsed sets per environment) slots in here later.

export const POLICY_ERROR_MESSAGE = 'The call was refused because the policies could not be evaluated.';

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
    meta[id] = { name: id, message: ann.message ?? `Blocked by the "${id}" policy.`, order: order++, effect: json.json.effect, source: 'cedar' };
    collectArgRefs(json.json, argRefs);
    if (refersToGroups(json.json)) groups = true;
  });
  return withHash({ ...set, policies, meta, argRefs: [...argRefs].sort(), needs: { ...set.needs, full: true, ...(groups ? { groups } : {}) } });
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
    try {
      const built = buildRequest(set, input);
      if (built.refused) return { kind: 'refuse', ...built.refused };
      const unknownGroups = set.needs.groups ? groupsUnknownReason(input.ctx.principal) : null;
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
  shadow?: { result: 'pass' | 'fail'; policy?: string; message?: string; errors?: string[] };
}

export interface PolicyStepResultOf {
  outcome: PolicyOutcome;
  trail: PolicyTrailExtra;
}

function legacyOutcome(input: PolicyInput, rules: readonly PolicySpec[]): PolicyOutcome {
  const r = evaluatePolicies(rules, input.tool, input.args, input.history, input.now);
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
  constructor(private readonly o: { mode: PolicyEngineMode; metrics?: Metrics; log?: CedarEngineOptions['log']; engine?: CedarEngine }) {
    this.mode = o.mode;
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

  evaluate(slotId: string, rules: readonly PolicySpec[], input: PolicyInput, native?: EngineSet): PolicyStepResultOf {
    if (this.mode === 'legacy' || !this.engine) return { outcome: legacyOutcome(input, rules), trail: {} };
    const set = native ?? compiledFor(rules);
    const cedar = this.engine.decide(slotId, set, input);
    if (this.mode === 'cedar') return { outcome: cedar, trail: trailOf(cedar) };
    const legacy = legacyOutcome(input, rules);
    const agree = sameAnswer(legacy, cedar);
    this.o.metrics?.policyShadowEvaluations.inc({ outcome: cedar.kind === 'error' ? 'error' : agree ? 'agree' : 'mismatch' });
    // agreement: the trail carries what Cedar determined (the policy ids), as in cedar mode
    if (agree) return { outcome: legacy, trail: trailOf(cedar) };
    this.o.metrics?.policyShadowMismatch.inc({ legacy: isDeny(legacy) ? 'deny' : 'allow', cedar: cedar.kind });
    this.o.log?.warn({ tool: input.tool.name, environment: input.ctx.environment.id, legacy: summary(legacy), cedar: summary(cedar) }, 'policy shadow mismatch');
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
  const { ctx, rules, tools, buildHash, native } = input;
  if (!rules.length && !native) return out;
  const engine = ev.mode === 'legacy' ? null : ev.engine;
  const set = engine && native ? native : null;
  const key = `${ctx.environment.id}|${set ? set.hash : rulesId(rules)}|${buildHash}|${set ? `cedar|${principalKey(set, ctx)}` : 'yaml'}`;
  const known = cache.get(key);
  for (const t of tools) {
    if (t.kind === 'composite') continue;
    let m = known.get(t.name);
    if (m === undefined) {
      try {
        m = set && engine ? cedarMark(engine.host.cedar, set, ctx, t) : shorthandMark(rules, t);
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
