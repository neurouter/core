import type { ToolDef } from '@neurouter/shared';
import { NR_NO_RAW_URLS, parseOutsideHours, type CompiledPolicySet } from '@neurouter/shared/policy';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import { buildRequest, groupsUnknownReason, principalEntities, principalUid, type PolicyCallContext } from './cedar-request.js';
import type { CedarHost } from './cedar.js';
import { matches, type LegacyOptions } from './legacy-policy.js';

/**
 * Policy marks for tool discovery: which tools the policies deny for this principal, so agents pick a usable tool
 * instead of calling one that fails. Tools are marked, never hidden.
 *
 * - `forbidden`: denied whatever the arguments (the reason is the policy's message);
 * - `restricted`: some calls are denied (by argument values, time of day or the task's earlier calls);
 * - `approval`: reserved for approval policies (not emitted yet).
 *
 * The built-in `no-raw-urls` never marks a tool. Composite tools are marked only when their own calls are checked
 * (`NEUROUTER_POLICY_COMPOSITES`); otherwise policies don't apply to them (their inner calls are checked).
 */
export type PolicyMarkStatus = 'forbidden' | 'restricted' | 'approval';
export interface PolicyMark {
  status: PolicyMarkStatus;
  reason: string;
}

const isRegexValid = (re: string) => {
  try {
    new RegExp(re);
    return true;
  } catch {
    return false;
  }
};

/**
 * The reason a mark gives: the policy's own message, else its name. Renderings put it after "Blocked by policy for
 * you: " or "Some calls are blocked by policy: ", so the default message ("Blocked by the … policy.") would say it twice.
 */
export function markReason(name: string, message: string | undefined): string {
  return message === undefined || message === `Blocked by the "${name}" policy.` ? name : message;
}

/**
 * Marks from the YAML rules (the legacy engine, and the reference the Cedar classification is tested against).
 * A rule whose tools/tags match and that has no condition forbids the tool; one with `argMatches`, `outsideHours` or
 * `sequence` restricts it (time and history are not evaluated: the mark says the call may be denied). A rule that
 * can never fire (an invalid regex, an `outsideHours` the runtime can't parse) marks nothing.
 */
export function shorthandMark(rules: readonly PolicySpec[], tool: ToolDef, o: LegacyOptions = {}): PolicyMark | null {
  let restricted: PolicyMark | null = null;
  for (const p of rules) {
    const d = p.deny;
    let conditional = false;
    if (d.sequence) {
      if (!matches(d.sequence.then, tool.name, tool.tags, o)) continue;
      // Q1 fix: a `first` of empty lists names no earlier call, so the rule never fires
      if (o.emptyListsNameNothing && d.sequence.first && !d.sequence.first.tools?.length && !d.sequence.first.tags?.length && (d.sequence.first.tools || d.sequence.first.tags)) continue;
      conditional = true;
    } else if (!matches({ ...(d.tools ? { tools: d.tools } : {}), ...(d.tags ? { tags: d.tags } : {}) }, tool.name, tool.tags, o)) continue;
    const am = d.when?.argMatches;
    if (am && Object.values(am).some((re) => !isRegexValid(re))) continue;
    if (am && Object.keys(am).length) conditional = true;
    if (d.when?.outsideHours) {
      if (!parseOutsideHours(d.when.outsideHours)) continue;
      conditional = true;
    }
    if (!conditional) return { status: 'forbidden', reason: markReason(p.name, p.message) };
    restricted ??= { status: 'restricted', reason: markReason(p.name, p.message) };
  }
  return restricted;
}

type Cedar = CedarHost['cedar'];
const unknown = (name: string) => ({ __extn: { fn: 'unknown', arg: name } });

/**
 * Marks from the Cedar policy set by partial evaluation: the principal, action and tool are known; the arguments, the
 * derived booleans, the task history and the time are unknown. A deny regardless of them is `forbidden`; a forbid
 * that may still apply (a residual) is `restricted`. Null on an evaluation failure (no mark; the call itself still
 * fails closed).
 */
export function cedarMark(cedar: Cedar, set: CompiledPolicySet, ctx: PolicyCallContext, tool: ToolDef): PolicyMark | null {
  const built = buildRequest(set, { ctx, tool, args: {}, history: [], now: new Date(0) });
  const context: Record<string, unknown> = { ...built.request.context, derived: unknown('derived'), call: unknown('call'), task: unknown('task'), time: unknown('time') };
  if (set.needs.full) Object.assign(context, { args: unknown('args'), dry_run: unknown('dry_run') });
  const r = cedar.isAuthorizedPartial({
    // groups unknown: mark what may be denied to someone (the call itself is decided the same way)
    principal: set.needs.groups && groupsUnknownReason(ctx.principal) ? null : principalUid(ctx.principal),
    action: built.request.action,
    resource: built.request.resource,
    context: context as never,
    entities: built.request.entities.filter((e) => e.uid.type !== 'Call') as never,
    policies: { staticPolicies: set.policies },
  });
  if (r.type !== 'residuals') return null;
  const res = r.response;
  const byOrder = (ids: readonly string[]) => ids.filter((id) => id !== NR_NO_RAW_URLS && set.meta[id]?.effect === 'forbid').sort((a, b) => set.meta[a]!.order - set.meta[b]!.order);
  if (res.decision === 'deny') {
    const first = byOrder(res.mustBeDetermining)[0];
    if (first) return { status: 'forbidden', reason: markReason(set.meta[first]!.name, set.meta[first]!.message) };
  }
  const maybe = byOrder([...new Set([...res.mayBeDetermining, ...res.nontrivialResiduals, ...res.mustBeDetermining])]);
  const first = maybe[0];
  if (!first) return null;
  const m = set.meta[first]!;
  return { status: 'restricted', reason: markReason(m.name, m.message) };
}

/** Principal attributes the marks of a set depend on (none for shorthand-only sets: their rules don't read the principal). */
export function principalKey(set: CompiledPolicySet, ctx: PolicyCallContext): string {
  if (!set.needs.full) return '';
  const p = principalUid(ctx.principal);
  // everything principalEntities reads (groups and claims included, an API key's via its owner)
  const ents = principalEntities(ctx).map((e) => JSON.stringify([e.uid, e.attrs, e.parents]));
  return JSON.stringify([p.type, p.id, ents, groupsUnknownReason(ctx.principal), ctx.mode, ctx.via, ctx.origin, ctx.environment.kind]);
}

const MAX_KEYS = 500;

/** Per (environment, policy set, build, principal attributes) cache of marks, filled per tool on first use. */
export class PolicyMarksCache {
  private readonly entries = new Map<string, Map<string, PolicyMark | null>>();
  get(key: string): Map<string, PolicyMark | null> {
    let m = this.entries.get(key);
    if (m) {
      // most recently used last
      this.entries.delete(key);
      this.entries.set(key, m);
      return m;
    }
    m = new Map();
    this.entries.set(key, m);
    if (this.entries.size > MAX_KEYS) this.entries.delete(this.entries.keys().next().value!);
    return m;
  }
}

