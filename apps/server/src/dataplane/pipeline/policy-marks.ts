import type { ToolDef } from '@neurouter/shared';
import { NR_NO_RAW_URLS, parseOutsideHours, type CompiledPolicySet } from '@neurouter/shared/policy';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import { buildRequest, groupsUnknownReason, principalEntities, principalUid, type PolicyCallContext } from './cedar-request.js';
import type { CedarHost } from './cedar.js';

/**
 * Policy marks for tool discovery: which tools the policies deny for this principal, so agents pick a usable tool
 * instead of calling one that fails. Tools are marked, never hidden.
 *
 * - `forbidden`: denied whatever the arguments (the reason is the policy's message);
 * - `restricted`: some calls are denied (by argument values, time of day or the task's earlier calls);
 * - `approval`: some calls need an approval (`@approval` policies; batch approvals in code mode).
 *
 * The built-in `no-raw-urls` never marks a tool. Composite tools are marked like any tool (their own call is checked).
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
 * A shorthand selector over a tool name and its tags: a listed tool or a listed tag. No selector, or neither list
 * given, matches every tool; an empty list names no tool (`tools: []` alone matches nothing).
 */
export function selects(sel: { tags?: string[]; tools?: string[] } | undefined, tool: string, tags: readonly string[]): boolean {
  if (!sel || (sel.tools === undefined && sel.tags === undefined)) return true;
  return Boolean(sel.tools?.includes(tool)) || Boolean(sel.tags?.some((t) => tags.includes(t)));
}

/**
 * Marks from the YAML rules, classified from their structure (the compiled set's partial evaluation gives the same
 * answers; a property test checks it). A rule whose tools/tags match and that has no condition forbids the tool; one
 * with `argMatches`, `outsideHours` or `sequence` restricts it (time and history are not evaluated: the mark says the
 * call may be denied). A rule that can never fire (an invalid regex, an `outsideHours` the runtime can't parse, a
 * `sequence.first` of empty lists) marks nothing.
 */
export function shorthandMark(rules: readonly PolicySpec[], tool: ToolDef): PolicyMark | null {
  let restricted: PolicyMark | null = null;
  for (const p of rules) {
    const d = p.deny;
    let conditional = false;
    if (d.sequence) {
      if (!selects(d.sequence.then, tool.name, tool.tags)) continue;
      // a `first` of empty lists names no earlier call, so the rule never fires
      const first = d.sequence.first;
      if (first && (first.tools !== undefined || first.tags !== undefined) && !first.tools?.length && !first.tags?.length) continue;
      conditional = true;
    } else if (!selects({ ...(d.tools ? { tools: d.tools } : {}), ...(d.tags ? { tags: d.tags } : {}) }, tool.name, tool.tags)) continue;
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
  // plain forbids first: an approval policy (`@approval`) asks for an approval, it never forbids
  const byOrder = (ids: readonly string[], approval: boolean) => ids.filter((id) => id !== NR_NO_RAW_URLS && set.meta[id]?.effect === 'forbid' && Boolean(set.meta[id]!.approval) === approval).sort((a, b) => set.meta[a]!.order - set.meta[b]!.order);
  const reason = (id: string) => markReason(set.meta[id]!.name, set.meta[id]!.message);
  if (res.decision === 'deny') {
    const first = byOrder(res.mustBeDetermining, false)[0];
    if (first) return { status: 'forbidden', reason: reason(first) };
  }
  const all = [...new Set([...res.mayBeDetermining, ...res.nontrivialResiduals, ...res.mustBeDetermining])];
  const maybe = byOrder(all, false)[0];
  if (maybe) return { status: 'restricted', reason: reason(maybe) };
  const approval = byOrder(all, true)[0];
  return approval ? { status: 'approval', reason: reason(approval) } : null;
}

/**
 * The static pre-check of one write a script names (batch approvals, docs/approvals.md): partial evaluation with the arguments,
 * history and time unknown. `forbid`: the hard set denies it whatever the arguments (fail fast); `approval`: some call
 * may need an approval (the requirements of the approval policies that may apply); `permit`: neither. A failed
 * evaluation is `forbid` (fail closed).
 */
export function approvalPrecheck(cedar: Cedar, full: CompiledPolicySet, hard: CompiledPolicySet, ctx: PolicyCallContext, tool: ToolDef): { outcome: 'forbid'; reason: string; policy: string } | { outcome: 'approval'; policies: string[] } | { outcome: 'permit' } {
  const partial = (set: CompiledPolicySet) => {
    const built = buildRequest(set, { ctx, tool, args: {}, history: [], now: new Date(0) });
    const context: Record<string, unknown> = { ...built.request.context, derived: unknown('derived'), call: unknown('call'), task: unknown('task'), time: unknown('time') };
    if (set.needs.full) Object.assign(context, { args: unknown('args'), dry_run: unknown('dry_run') });
    return cedar.isAuthorizedPartial({
      principal: set.needs.groups && groupsUnknownReason(ctx.principal) ? null : principalUid(ctx.principal),
      action: built.request.action,
      resource: built.request.resource,
      context: context as never,
      entities: built.request.entities.filter((e) => e.uid.type !== 'Call') as never,
      policies: { staticPolicies: set.policies },
    });
  };
  const h = partial(hard);
  if (h.type !== 'residuals' || h.response.errored.length) return { outcome: 'forbid', reason: 'The policies could not be evaluated.', policy: 'nr:policy-error' };
  // a forbid that holds whatever the arguments, history and time (it is determining already): the call is forbidden
  const first = h.response.mustBeDetermining.filter((id) => hard.meta[id]?.effect === 'forbid' && id !== NR_NO_RAW_URLS).sort((a, b) => hard.meta[a]!.order - hard.meta[b]!.order)[0];
  if (h.response.decision === 'deny' && first) return { outcome: 'forbid', reason: hard.meta[first]!.message, policy: hard.meta[first]!.name };
  if (h.response.decision === 'deny' && !h.response.nontrivialResiduals.length) return { outcome: 'forbid', reason: 'No policy allows this call for this credential.', policy: 'nr:default-deny' };
  const f = partial(full);
  if (f.type !== 'residuals') return { outcome: 'forbid', reason: 'The policies could not be evaluated.', policy: 'nr:policy-error' };
  const ids = [...new Set([...f.response.mustBeDetermining, ...f.response.mayBeDetermining, ...f.response.nontrivialResiduals])].filter((id) => full.meta[id]?.approval);
  return ids.length ? { outcome: 'approval', policies: ids.sort((a, b) => full.meta[a]!.order - full.meta[b]!.order) } : { outcome: 'permit' };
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

