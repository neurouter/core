import type { ToolDef } from '@neurouter/shared';
import { CedarHost, type EngineSet } from './dataplane/pipeline/cedar.js';
import { buildRequest, groupsUnknownReason, type CedarRequest, type PolicyCallContext, type PriorCall } from './dataplane/pipeline/cedar-request.js';
import type { Principal } from './dataplane/pipeline/context.js';
import { assignments, groupHolder, groupIndexOf, MAX_ENUMERATED_GROUPS, relevantGroups, withGroups, type GroupIndex } from './dataplane/pipeline/groups-unknown.js';
import { buildLayeredSet, type PolicyLayers } from './kernel/policy/native.js';

export type { EngineSet, PolicyCallContext, PolicyLayers, Principal, PriorCall };

/**
 * Replay of tool calls against policy sets (feature `policies.replay`), for a host's "what would this change have
 * done" tools: the engine's own layered sets and request builder, plus partial evaluation for what a replay can't know.
 *
 * A replayed call is rebuilt from a record of it (e.g. an audit row). Values the record does not hold exactly are
 * declared unknown and never guessed:
 * - `unknownArgs`: top-level arguments whose recorded value differs from the call's (redacted, truncated). The
 *   argument, the regex results derived from it, the raw-URL check of a path argument and the call's text tags become
 *   unknown.
 * - `unknownPrincipal`: the caller's identity attributes (IdP groups, claims) were not recorded. The principal becomes
 *   unknown. (A caller whose groups were recorded as unknown, `groupsUnknown`, is not: the engine decided such a call
 *   under every assignment of the named groups and denied what depended on them, and the replay does the same.)
 *
 * The answer is `allow` or `deny` only when it holds whatever the unknown values were; otherwise `uncertain`, with the
 * forbids that might decide. A call with nothing unknown is decided exactly as the engine decides it (pre-parsed set).
 * The replayer owns its wasm instance (a trap reloads it), separate from the one that decides live calls.
 */

export type ReplayAnswer = 'allow' | 'deny' | 'uncertain' | 'error';

export interface ReplayDecision {
  answer: ReplayAnswer;
  /** allow: the determining permits; deny: the determining forbids (by precedence); uncertain: forbids that might decide. */
  policies: string[];
  /** Why the answer is uncertain (the unknowns that mattered: `args`, `principal`). Empty otherwise. */
  reasons: string[];
  /** Evaluation errors (answer `error`: the engine would have denied the call, `nr:policy-error`). */
  errors: string[];
}

export interface ReplayCall {
  ctx: PolicyCallContext;
  tool: ToolDef;
  /** The recorded arguments (agent-visible names). */
  args: Record<string, unknown>;
  /** Earlier calls of the task, oldest first. */
  history: readonly PriorCall[];
  now: Date;
  unknownArgs?: readonly string[];
  unknownPrincipal?: boolean;
}

const unknown = (name: string) => ({ __extn: { fn: 'unknown', arg: name } });

type Json = CedarRequest['context'][string];

export class PolicyReplayer {
  readonly host: CedarHost;
  private readonly slots = new Map<string, { hash: string; generation: number }>();

  constructor(host?: CedarHost) {
    this.host = host ?? new CedarHost();
  }

  /** The set the engine evaluates for these layers (built-ins, org, environment, default). Throws when stored text does not parse. */
  layeredSet(layers: PolicyLayers): EngineSet {
    return buildLayeredSet(this.host.cedar, layers);
  }

  /** Decides one replayed call with `set`. Never throws. */
  decide(set: EngineSet, call: ReplayCall): ReplayDecision {
    try {
      const built = buildRequest(set, { ctx: call.ctx, tool: call.tool, args: call.args, history: call.history, now: call.now }, { full: true });
      const unknownArgs = new Set((call.unknownArgs ?? []).filter((k) => Object.hasOwn(call.args, k)));
      if (built.refused) {
        if (unknownArgs.has(built.refused.arg)) return { answer: 'uncertain', policies: [], reasons: ['args'], errors: [] };
        return { answer: 'error', policies: [], reasons: [], errors: [`${built.refused.arg} ${built.refused.reason}`] };
      }
      const req = built.request;
      // the caller's groups were unknown at the time (recorded as such): the engine tried every assignment of the
      // relevant named groups and denied what depended on them (fail closed); the replay does the same
      const liveUnknownGroups = !call.unknownPrincipal && Boolean(set.needs.groups) && groupsUnknownReason(call.ctx.principal) !== null;
      const context: Record<string, Json> = { ...req.context };
      const unknownDerived: string[] = [];
      let callUnknown = false;
      if (unknownArgs.size) {
        const args = { ...((context.args ?? {}) as Record<string, Json>) };
        for (const k of unknownArgs) args[k] = unknown(`args.${k}`);
        context.args = args;
        const derived = { ...((context.derived ?? {}) as Record<string, Json>) };
        for (const d of set.derived) if (unknownArgs.has(d.arg)) unknownDerived.push(d.key);
        if (pathArgs(call.tool).some((a) => unknownArgs.has(a))) unknownDerived.push('nr_raw_url');
        for (const k of unknownDerived) derived[k] = unknown(`derived.${k}`);
        context.derived = derived;
        // the call's text tags hold the arguments too
        if (context.call !== undefined) {
          context.call = unknown('call');
          callUnknown = true;
        }
      }
      const unknowns = { args: [...unknownArgs], derived: unknownDerived, call: callUnknown };
      const one = (r: CedarRequest, principal: boolean | ReadonlySet<string>) => (unknownArgs.size === 0 && principal === false ? this.exact(set, r) : this.partial(set, r, { ...r, context }, { ...unknowns, principal }));
      if (liveUnknownGroups) {
        const ix = groupIndexOf(this.host.cedar, set);
        const groups = relevantGroups(ix, req.action, req.entities);
        if (groups.length > MAX_ENUMERATED_GROUPS) {
          // the engine's conservative split: only the group policies are decided with the principal unknown
          const d = one(req, new Set(ix.byPolicy.keys()));
          if (d.answer === 'uncertain' && d.reasons.includes('principal')) {
            const rest = d.reasons.filter((r) => r !== 'principal');
            return rest.length ? { ...d, reasons: rest } : { answer: 'deny', policies: d.policies, reasons: [], errors: [] };
          }
          return d;
        }
        const holder = groupHolder(call.ctx);
        return combineReplays(set, ix, assignments(groups).map((g) => one({ ...req, entities: withGroups(req.entities, holder, g) }, false)));
      }
      if (unknownArgs.size === 0 && call.unknownPrincipal !== true) return this.exact(set, req);
      return this.partial(set, req, { ...req, context }, { ...unknowns, principal: call.unknownPrincipal === true });
    } catch (err) {
      if ((err as Error)?.name === 'RuntimeError') {
        try {
          this.host.reload();
        } catch {
          // the next call tries again
        }
        this.slots.clear();
      }
      return { answer: 'error', policies: [], reasons: [], errors: [String((err as Error)?.message ?? err)] };
    }
  }

  private exact(set: EngineSet, req: CedarRequest): ReplayDecision {
    const slotId = `replay:${set.hash}`;
    const cur = this.slots.get(slotId);
    if (!cur || cur.hash !== set.hash || cur.generation !== this.host.generation) {
      if (this.slots.size >= 32) this.slots.clear();
      const r = this.host.cedar.preparsePolicySet(slotId, { staticPolicies: set.policies });
      if (r.type !== 'success') return { answer: 'error', policies: [], reasons: [], errors: r.errors.map((e) => e.message) };
      this.slots.set(slotId, { hash: set.hash, generation: this.host.generation });
    }
    const r = this.host.cedar.statefulIsAuthorized({ ...req, preparsedPolicySetId: slotId } as Parameters<CedarHost['cedar']['statefulIsAuthorized']>[0]);
    if (r.type !== 'success') return { answer: 'error', policies: [], reasons: [], errors: r.errors.map((e) => e.message) };
    const { decision, diagnostics } = r.response;
    if (diagnostics.errors.length) return { answer: 'error', policies: [], reasons: [], errors: diagnostics.errors.map((e) => `${e.policyId}: ${e.error.message}`) };
    return decision === 'allow' ? { answer: 'allow', policies: diagnostics.reason, reasons: [], errors: [] } : { answer: 'deny', policies: forbidsOf(set, diagnostics.reason), reasons: [], errors: [] };
  }

  /**
   * A call with unknowns. Cedar's partial evaluation alone is too coarse here: once the context record holds an unknown
   * next to extension values (decimal, datetime, ip: every request has some), attribute access on it is left as a
   * residual, so every policy that reads the context would come back undecided. The set is split instead: the policies
   * that read an unknown (found in their syntax) are partially evaluated; the others are evaluated exactly. Then
   * forbid-overrides-permit combines them: a satisfied forbid denies; a forbid that might fire makes the answer uncertain;
   * otherwise a satisfied permit allows, a permit that might fire is uncertain, and no permit denies.
   */
  private partial(set: EngineSet, recorded: CedarRequest, req: CedarRequest, unknowns: { args: readonly string[]; derived: readonly string[]; call: boolean; principal: boolean | ReadonlySet<string> }): ReplayDecision {
    const reads = this.readsOf(set);
    // a set: the principal is unknown to those policies only (the group policies of a caller whose groups were unknown)
    const principalUnknownTo = (id: string) => (typeof unknowns.principal === 'boolean' ? unknowns.principal : unknowns.principal.has(id));
    const anyPrincipal = unknowns.principal === true || (typeof unknowns.principal !== 'boolean' && unknowns.principal.size > 0);
    const names = new Set<string>([...unknowns.args.map((k) => `args.${k}`), ...unknowns.derived.map((k) => `derived.${k}`), ...(unknowns.call ? ['call'] : []), ...(anyPrincipal ? ['principal'] : [])]);
    const anyContext = unknowns.args.length > 0 || unknowns.derived.length > 0 || unknowns.call;
    const depends = (id: string) =>
      [...(reads.get(id) ?? ['*'])].some((r) => (r === 'principal' ? principalUnknownTo(id) : names.has(r)) || (r === '*' && (anyContext || principalUnknownTo(id))) || (r === 'context.*' && anyContext) || (r === 'args.*' && unknowns.args.length > 0) || (r === 'derived.*' && unknowns.derived.length > 0));
    const ids = Object.keys(set.policies);
    const dependent = ids.filter(depends);
    const concrete = ids.filter((id) => !depends(id));
    // the unknowns that the undecided policies read (what a reader would have to record to decide them)
    const reasonsOf = (list: readonly string[]): string[] => {
      const out = new Set<string>();
      for (const id of list) {
        for (const r of reads.get(id) ?? ['*']) {
          if (r === 'principal' && principalUnknownTo(id)) out.add('principal');
          else if (r === '*') {
            if (anyContext) out.add('args');
            if (principalUnknownTo(id)) out.add('principal');
          } else if (r !== 'principal' && (names.has(r) || (r === 'context.*' && anyContext) || (r === 'args.*' && unknowns.args.length > 0) || (r === 'derived.*' && unknowns.derived.length > 0))) out.add('args');
        }
      }
      return [...out].sort();
    };
    const pick = (list: readonly string[]) => Object.fromEntries(list.map((id) => [id, set.policies[id]!]));
    const isForbid = (id: string) => set.meta[id]?.effect === 'forbid';

    // the concrete policies, exactly (the recorded values of unknown arguments are never read by them)
    const satisfied = (list: string[]): { ids: string[] } | { errors: string[] } => {
      if (!list.length) return { ids: [] };
      const r = this.host.cedar.isAuthorized({ principal: recorded.principal, action: recorded.action, resource: recorded.resource, context: recorded.context as never, entities: recorded.entities as never, policies: { staticPolicies: pick(list) } });
      if (r.type !== 'success') return { errors: r.errors.map((e) => e.message) };
      if (r.response.diagnostics.errors.length) return { errors: r.response.diagnostics.errors.map((e) => `${e.policyId}: ${e.error.message}`) };
      return { ids: r.response.diagnostics.reason };
    };
    const cForbids = satisfied(concrete.filter(isForbid));
    if ('errors' in cForbids) return { answer: 'error', policies: [], reasons: [], errors: cForbids.errors };
    const cPermits = satisfied(concrete.filter((id) => !isForbid(id)));
    if ('errors' in cPermits) return { answer: 'error', policies: [], reasons: [], errors: cPermits.errors };

    // the policies that read an unknown, partially
    let dSatisfied: string[] = [];
    let dResidual: string[] = [];
    if (dependent.length) {
      const r = this.host.cedar.isAuthorizedPartial({
        principal: anyPrincipal ? null : req.principal,
        action: req.action,
        resource: req.resource,
        context: req.context as never,
        entities: req.entities as never,
        policies: { staticPolicies: pick(dependent) },
      });
      if (r.type !== 'residuals') return { answer: 'error', policies: [], reasons: [], errors: r.errors.map((e) => e.message) };
      if (r.response.errored.length) return { answer: 'error', policies: [], reasons: [], errors: r.response.errored.map((id) => `${id}: evaluation error`) };
      dSatisfied = (r.response as { satisfied?: string[] }).satisfied ?? [];
      dResidual = r.response.nontrivialResiduals.filter((id) => !dSatisfied.includes(id));
    }

    const sureForbids = forbidsOf(set, [...cForbids.ids, ...dSatisfied.filter(isForbid)]);
    if (sureForbids.length) return { answer: 'deny', policies: sureForbids, reasons: [], errors: [] };
    const maybeForbids = forbidsOf(set, dResidual.filter(isForbid));
    if (maybeForbids.length) return { answer: 'uncertain', policies: maybeForbids, reasons: reasonsOf(maybeForbids), errors: [] };
    const surePermits = [...cPermits.ids, ...dSatisfied.filter((id) => !isForbid(id))];
    if (surePermits.length) return { answer: 'allow', policies: surePermits, reasons: [], errors: [] };
    if (dResidual.length) return { answer: 'uncertain', policies: [], reasons: reasonsOf(dResidual), errors: [] };
    return { answer: 'deny', policies: [], reasons: [], errors: [] };
  }

  private readonly readsCache = new Map<string, Map<string, Set<string>>>();

  /**
   * What each policy of a set reads that a replay may not know (from its JSON form): `args.<k>`, `args.*` (the whole
   * record), `derived.<key>`, `derived.*`, `call`, `principal` (its scope or any use), `context.*` (the context as a
   * whole). A policy whose form can't be read counts as reading everything (`*`).
   */
  private readsOf(set: EngineSet): Map<string, Set<string>> {
    const hit = this.readsCache.get(set.hash);
    if (hit) return hit;
    const out = new Map<string, Set<string>>();
    for (const [id, text] of Object.entries(set.policies)) {
      const j = this.host.cedar.policyToJson(text);
      out.set(id, j.type === 'success' ? policyReads(j.json) : new Set(['*']));
    }
    if (this.readsCache.size >= 32) this.readsCache.clear();
    this.readsCache.set(set.hash, out);
    return out;
  }
}

type Node = Record<string, unknown>;
const isVar = (n: unknown, v: string) => typeof n === 'object' && n !== null && (n as Node).Var === v;
/** `context.<attr>` as a JSON expression node, or null. */
const contextAttr = (n: unknown): string | null => {
  const dot = (n as Node | null)?.['.'] as { left?: unknown; attr?: unknown } | undefined;
  return dot && isVar(dot.left, 'context') && typeof dot.attr === 'string' ? dot.attr : null;
};

/** The reads of one policy (JSON form): see `PolicyReplayer.readsOf`. */
export function policyReads(json: unknown): Set<string> {
  const out = new Set<string>();
  const p = json as { principal?: { op?: string }; conditions?: unknown[] };
  if (p.principal?.op && p.principal.op !== 'All') out.add('principal');
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) {
      for (const x of n) walk(x);
      return;
    }
    if (typeof n !== 'object' || n === null) return;
    const o = n as Node;
    if (isVar(o, 'principal')) out.add('principal');
    if (isVar(o, 'context')) out.add('context.*');
    for (const op of ['.', 'has'] as const) {
      const v = o[op] as { left?: unknown; attr?: unknown } | undefined;
      if (!v || typeof v.attr !== 'string') continue;
      const inner = contextAttr(v.left);
      if (inner === 'args' || inner === 'derived') {
        out.add(`${inner}.${v.attr}`);
        // the inner `context.args` is read through this attribute only: don't walk into it
        for (const [k, x] of Object.entries(o)) if (k !== op) walk(x);
        return;
      }
      if (isVar(v.left, 'context')) {
        const a = v.attr;
        out.add(a === 'args' ? 'args.*' : a === 'derived' ? 'derived.*' : a === 'call' ? 'call' : `context.${a}`);
        return;
      }
    }
    for (const x of Object.values(o)) walk(x);
  };
  walk(p.conditions ?? []);
  out.delete('context.*');
  return out;
}

/**
 * The replays of a call under every group assignment (its caller's groups were unknown). The engine denied the call
 * unless every assignment gave the same answer, so: an error under any is an error; a deny under any is a deny (all
 * deny, or the answer depended on the groups); all allow is an allow; otherwise it is uncertain.
 */
function combineReplays(set: EngineSet, ix: GroupIndex, ds: readonly ReplayDecision[]): ReplayDecision {
  const err = ds.find((d) => d.answer === 'error');
  if (err) return err;
  const denies = ds.filter((d) => d.answer === 'deny');
  if (denies.length) {
    const common = denies.length === ds.length ? denies[0]!.policies.filter((id) => denies.every((d) => d.policies.includes(id))) : [];
    const grouped = forbidsOf(set, [...new Set(ds.flatMap((d) => d.policies))].filter((id) => ix.byPolicy.has(id)));
    return { answer: 'deny', policies: common.length ? common : grouped.length ? grouped : denies[0]!.policies, reasons: [], errors: [] };
  }
  if (ds.every((d) => d.answer === 'allow')) return { answer: 'allow', policies: ds[0]!.policies.filter((id) => ds.every((d) => d.policies.includes(id))), reasons: [], errors: [] };
  return { answer: 'uncertain', policies: forbidsOf(set, [...new Set(ds.flatMap((d) => d.policies))]), reasons: [...new Set(ds.flatMap((d) => d.reasons))].sort(), errors: [] };
}

/** The forbids among `ids`, by precedence (the first is the one the engine reports). */
function forbidsOf(set: EngineSet, ids: readonly string[]): string[] {
  return ids.filter((id) => set.meta[id]?.effect === 'forbid').sort((a, b) => set.meta[a]!.order - set.meta[b]!.order);
}

/** Agent-visible names of an HTTP tool's path arguments. */
function pathArgs(tool: ToolDef): string[] {
  if (tool.binding.type !== 'http') return [];
  const orig = new Set(tool.binding.params.filter((p) => p.in === 'path').map((p) => p.arg));
  const out = new Set(orig);
  for (const [visible, o] of Object.entries(tool.args?.renamed ?? {})) if (orig.has(o)) out.add(visible);
  return [...out];
}
