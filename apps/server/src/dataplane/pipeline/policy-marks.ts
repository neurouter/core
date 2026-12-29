import type { ToolDef } from '@neurouter/shared';
import { NR_NO_RAW_URLS, parseOutsideHours, type CompiledPolicySet } from '@neurouter/shared/policy';
import type { DiscoveryTarget } from '../../kernel/admin-mcp/policies.js';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import { buildRequest, groupsUnknownReason, principalEntities, principalUid, type EntityJson, type PolicyCallContext } from './cedar-request.js';
import { assignments, groupHolder, groupIndexOf, relevantGroups, withGroups } from './groups-unknown.js';
import type { CedarHost } from './cedar.js';

/**
 * Policy marks for tool discovery: which tools the policies deny for this principal, so agents pick a usable tool
 * instead of calling one that fails. Tools are marked, never hidden.
 *
 * - `forbidden`: denied whatever the arguments (the reason is the policy's message);
 * - `restricted`: some calls are denied (by argument values, time of day or the task's earlier calls);
 * - `approval`: calls need an approval (`@approval` policies; batch approvals in code mode). `conditional`: only some
 *   calls do (the policy's condition reads what is unknown before the call: arguments, the call's target, the time);
 *   `when` says which, from the policy's `@approval_when` (else `APPROVAL_WHEN_DEFAULT`).
 *
 * The built-in `no-raw-urls` never marks a tool. Composite tools are marked like any tool (their own call is checked).
 */
export type PolicyMarkStatus = 'forbidden' | 'restricted' | 'approval';
export interface PolicyMark {
  status: PolicyMarkStatus;
  reason: string;
  /** `approval` only: whether only some calls need it. */
  conditional?: true;
  /** With `conditional`: which calls, in plain words ("only when it changes production …"). */
  when?: string;
}

/** `when` of a conditional approval mark whose policy has no `@approval_when`. */
export const APPROVAL_WHEN_DEFAULT = "depending on the call's arguments or context";

/**
 * The value `context.target` takes in a mark (Admin MCP): what is known about the call's target before its arguments
 * are (null: unknown). The partial request holds a record with the known fields and the unknown ones as unknowns.
 */
export type MarkTarget = DiscoveryTarget;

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
 * you: " or "May be blocked by policy: ", so the default message ("Blocked by the … policy.") would say it twice.
 */
export function markReason(name: string, message: string | undefined): string {
  return message === undefined || message === `Blocked by the "${name}" policy.` ? name : message;
}

/** How a `restricted` mark starts: some calls may be denied, depending on the call (it is not blocked now). */
export const RESTRICTED_PREFIX = 'May be blocked by policy: ';
/** A restricted mark's text stays within this (search shows up to 200 characters of a reason). */
const RESTRICTED_CHARS = 200;
const RULE_CHARS = 100;

/**
 * A `restricted` mark's reason: conditional ("May be blocked by policy: …"), naming every rule that may apply, in policy
 * order, as many as fit in 200 characters (each cut at 100), then how many more. A forbid that depends on the
 * arguments, the time or the task's earlier calls says what it blocks, not that the call is blocked now.
 */
export function restrictedReason(reasons: readonly string[]): string {
  const unique = [...new Set(reasons)];
  const cut = (r: string) => (r.length > RULE_CHARS ? `${r.slice(0, RULE_CHARS - 1)}…` : r);
  let text = RESTRICTED_PREFIX;
  let shown = 0;
  for (const r of unique) {
    const more = unique.length - shown - 1;
    const next = `${shown ? text.replace(/\.$/, '') + '; ' : text}${cut(r)}`;
    const tail = more ? ` (+${more} more)` : '';
    if (shown && next.length + tail.length > RESTRICTED_CHARS) break;
    text = next;
    shown++;
  }
  const left = unique.length - shown;
  return left ? `${text} (+${left} more)` : text;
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
  const restricted: string[] = [];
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
    restricted.push(markReason(p.name, p.message));
  }
  return restricted.length ? { status: 'restricted', reason: restrictedReason(restricted) } : null;
}

type Cedar = CedarHost['cedar'];
const unknown = (name: string) => ({ __extn: { fn: 'unknown', arg: name } });

/** At most 2^3 partial evaluations (~2 ms each) per tool for a principal whose groups are unknown. */
export const MAX_MARK_GROUPS = 3;

/**
 * What a mark or a pre-check evaluates: the request with the call-time values unknown. On the Admin MCP before the call
 * (no resolved target), `context.target` is what `target` knows (unknown as a whole without it): the request would
 * otherwise carry the call-time fallback (an unresolved target counts as prod), which marks every prod-capable tool.
 */
function partialRequest(set: CompiledPolicySet, ctx: PolicyCallContext, tool: ToolDef, target?: MarkTarget | null) {
  const built = buildRequest(set, { ctx, tool, args: {}, history: [], now: new Date(0) });
  const context: Record<string, unknown> = { ...built.request.context, derived: unknown('derived'), call: unknown('call'), task: unknown('task'), time: unknown('time') };
  if (set.needs.full) Object.assign(context, { args: unknown('args'), dry_run: unknown('dry_run') });
  if (ctx.admin && !ctx.admin.target) context.target = target ? targetRecord(target) : unknown('target');
  return { request: built.request, context, entities: built.request.entities.filter((e) => e.uid.type !== 'Call') };
}

/** `context.target` for a partial request: known fields as values, unknown ones as unknowns. */
function targetRecord(t: MarkTarget): Record<string, unknown> {
  const v = (name: string, x: string | boolean | null) => (x === null ? unknown(`target.${name}`) : x);
  return { scope: v('scope', t.scope), prod: v('prod', t.prod), gated: v('gated', t.gated), security: v('security', t.security), ...(t.envKind === null ? { env_kind: unknown('target.env_kind') } : {}) };
}

/**
 * The principal variants a mark or a pre-check is evaluated under. Groups known (or no policy names one): the principal
 * as it is. Groups unknown: the principal otherwise known, once per assignment of the relevant named groups
 * (`groups-unknown.ts`), so unknown groups change only what group policies decide; with too many groups, the principal
 * unknown as a whole (conservative: may over-mark).
 */
function variantsOf(cedar: Cedar, set: CompiledPolicySet, ctx: PolicyCallContext, req: ReturnType<typeof partialRequest>): Array<{ principal: ReturnType<typeof principalUid> | null; entities: EntityJson[] }> {
  if (!set.needs.groups || !groupsUnknownReason(ctx.principal)) return [{ principal: req.request.principal, entities: req.entities }];
  const groups = relevantGroups(groupIndexOf(cedar, set), req.request.action, req.entities);
  if (groups.length > MAX_MARK_GROUPS) return [{ principal: null, entities: req.entities }];
  const holder = groupHolder(ctx);
  return assignments(groups).map((g) => ({ principal: req.request.principal, entities: withGroups(req.entities, holder, g) }));
}

/** The mark under one principal variant (null: none, or an evaluation failure). */
/**
 * Cedar's partial evaluation leaves `context.x` unresolved when the context record holds any unknown (`args`,
 * `call`, `task`, …), so a forbid whose condition reads only known context fields (the Admin MCP's
 * `context.scopes`, `context.target`) stays a residual and the tool would be marked restricted for everyone.
 * This settles a residual expression where it reads known values: attribute access on record literals, `has`, `!`,
 * `&&` / `||` (short-circuiting on the left only, like Cedar), `==` and `contains` on primitives. Anything else stays
 * unknown (null), so the mark is never weaker than Cedar's own answer.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Cedar residual JSON (EST); every read is shape-checked
type Expr = Record<string, any>;
function recordOf(e: unknown): Record<string, Expr> | null {
  if (!e || typeof e !== 'object') return null;
  const x = e as Expr;
  if (x.Record && typeof x.Record === 'object') return x.Record as Record<string, Expr>;
  if (x['.']) {
    const r = recordOf(x['.'].left);
    return r && Object.hasOwn(r, x['.'].attr) ? recordOf(r[x['.'].attr]) : null;
  }
  return null;
}
const primitive = (v: unknown): v is string | number | boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
export function settleResidual(e: unknown): { v: unknown } | null {
  if (!e || typeof e !== 'object') return null;
  const x = e as Expr;
  if ('Value' in x) return { v: x.Value };
  if (Array.isArray(x.Set)) {
    const xs: Array<{ v: unknown } | null> = x.Set.map(settleResidual);
    return xs.every((y) => y !== null && primitive(y.v)) ? { v: xs.map((y) => y!.v) } : null;
  }
  if (x['.']) {
    const r = recordOf(x['.'].left);
    return r && Object.hasOwn(r, x['.'].attr) ? settleResidual(r[x['.'].attr]) : null;
  }
  if (x.has) {
    const r = recordOf(x.has.left);
    return r ? { v: Object.hasOwn(r, x.has.attr) } : null;
  }
  if (x['!']) {
    const a = settleResidual(x['!'].arg);
    return a && typeof a.v === 'boolean' ? { v: !a.v } : null;
  }
  if (x['&&'] || x['||']) {
    const and = Boolean(x['&&']);
    const op = x['&&'] ?? x['||'];
    const l = settleResidual(op.left);
    if (!l || typeof l.v !== 'boolean') return null;
    if (l.v === !and) return { v: l.v };
    const r = settleResidual(op.right);
    return r && typeof r.v === 'boolean' ? r : null;
  }
  if (x['=='] || x['!=']) {
    const op = x['=='] ?? x['!='];
    const l = settleResidual(op.left), r = settleResidual(op.right);
    if (!l || !r || !primitive(l.v) || !primitive(r.v)) return null;
    return { v: x['=='] ? l.v === r.v : l.v !== r.v };
  }
  if (x.contains) {
    const l = settleResidual(x.contains.left), r = settleResidual(x.contains.right);
    return l && r && Array.isArray(l.v) && primitive(r.v) ? { v: l.v.includes(r.v) } : null;
  }
  return null;
}
/** Whether a residual policy can't apply: one of its conditions settles against it. */
function settlesOff(policy: unknown): boolean {
  const conds = (policy as { conditions?: Array<{ kind: string; body: unknown }> } | undefined)?.conditions;
  if (!Array.isArray(conds)) return false;
  return conds.some((c) => {
    const v = settleResidual(c.body);
    return v !== null && typeof v.v === 'boolean' && v.v === (c.kind === 'unless');
  });
}
/** Whether a residual policy applies whatever is unknown: every condition settles for it. */
function settlesOn(policy: unknown): boolean {
  const conds = (policy as { conditions?: Array<{ kind: string; body: unknown }> } | undefined)?.conditions;
  if (!Array.isArray(conds)) return false;
  return conds.every((c) => {
    const v = settleResidual(c.body);
    return v !== null && typeof v.v === 'boolean' && v.v === (c.kind === 'when');
  });
}

function markOf(cedar: Cedar, set: CompiledPolicySet, req: ReturnType<typeof partialRequest>, v: ReturnType<typeof variantsOf>[number]): PolicyMark | null | 'failed' {
  const r = cedar.isAuthorizedPartial({ principal: v.principal, action: req.request.action, resource: req.request.resource, context: req.context as never, entities: v.entities as never, policies: { staticPolicies: set.policies } });
  if (r.type !== 'residuals') return 'failed';
  const res = r.response;
  // plain forbids first: an approval policy (`@approval`) asks for an approval, it never forbids
  const byOrder = (ids: readonly string[], approval: boolean) => ids.filter((id) => id !== NR_NO_RAW_URLS && set.meta[id]?.effect === 'forbid' && Boolean(set.meta[id]!.approval) === approval).sort((a, b) => set.meta[a]!.order - set.meta[b]!.order);
  const reason = (id: string) => markReason(set.meta[id]!.name, set.meta[id]!.message);
  if (res.decision === 'deny') {
    const first = byOrder(res.mustBeDetermining, false)[0];
    if (first) return { status: 'forbidden', reason: reason(first) };
  }
  const residuals = (res as { residuals?: Record<string, unknown> }).residuals ?? {};
  const all = [...new Set([...res.mayBeDetermining, ...res.nontrivialResiduals, ...res.mustBeDetermining])].filter((id) => !settlesOff(residuals[id]));
  const maybe = byOrder(all, false);
  if (maybe.length) return { status: 'restricted', reason: restrictedReason(maybe.map(reason)) };
  // an approval every call needs (its condition holds whatever the arguments) is said as such; else the first that
  // may apply, with when it does
  const approvals = byOrder(all, true);
  if (!approvals.length) return null;
  const always = approvals.find((id) => res.mustBeDetermining.includes(id) || settlesOn(residuals[id]));
  if (always) return { status: 'approval', reason: reason(always) };
  const first = approvals[0]!;
  return { status: 'approval', reason: reason(first), conditional: true, when: set.meta[first]!.approvalWhen ?? APPROVAL_WHEN_DEFAULT };
}

/**
 * Marks from the Cedar policy set by partial evaluation: the principal, action and tool are known; the arguments, the
 * derived booleans, the task history and the time are unknown. A deny regardless of them is `forbidden`; a forbid
 * that may still apply (a residual) is `restricted`. Null on an evaluation failure (no mark; the call itself still
 * fails closed).
 *
 * Groups unknown: marked under every relevant group assignment (`variantsOf`). Forbidden under one is forbidden (each
 * call is then denied, by that policy or because its answer depends on the groups); marks that differ otherwise mean
 * some calls depend on the groups: restricted.
 */
export function cedarMark(cedar: Cedar, set: CompiledPolicySet, ctx: PolicyCallContext, tool: ToolDef, target?: MarkTarget | null): PolicyMark | null {
  const req = partialRequest(set, ctx, tool, target);
  const marks: Array<PolicyMark | null> = [];
  for (const v of variantsOf(cedar, set, ctx, req)) {
    const m = markOf(cedar, set, req, v);
    if (m === 'failed') return null;
    marks.push(m);
  }
  const forbidden = marks.find((m) => m?.status === 'forbidden');
  if (forbidden) return forbidden;
  const same = (a: PolicyMark | null, b: PolicyMark | null) => a?.status === b?.status && a?.reason === b?.reason && a?.when === b?.when;
  if (marks.every((m) => same(m, marks[0]!))) return marks[0]!;
  const some = marks.find((m) => m !== null)!;
  return { status: 'restricted', reason: some.status === 'restricted' ? some.reason : restrictedReason([some.reason]) };
}

/**
 * The static pre-check of one write a script names (batch approvals, docs/approvals.md): partial evaluation with the arguments,
 * history and time unknown. `forbid`: the hard set denies it whatever the arguments (fail fast); `approval`: some call
 * may need an approval (the requirements of the approval policies that may apply); `permit`: neither. A failed
 * evaluation is `forbid` (fail closed). Groups unknown: checked under every relevant group assignment; forbidden under
 * one is forbidden (each call is then denied), an approval under any is an approval.
 */
export function approvalPrecheck(cedar: Cedar, full: CompiledPolicySet, hard: CompiledPolicySet, ctx: PolicyCallContext, tool: ToolDef): { outcome: 'forbid'; reason: string; policy: string } | { outcome: 'approval'; policies: string[] } | { outcome: 'permit' } {
  const failed = { outcome: 'forbid', reason: 'The policies could not be evaluated.', policy: 'nr:policy-error' } as const;
  const hReq = partialRequest(hard, ctx, tool);
  for (const v of variantsOf(cedar, hard, ctx, hReq)) {
    const h = cedar.isAuthorizedPartial({ principal: v.principal, action: hReq.request.action, resource: hReq.request.resource, context: hReq.context as never, entities: v.entities as never, policies: { staticPolicies: hard.policies } });
    if (h.type !== 'residuals' || h.response.errored.length) return failed;
    // a forbid that holds whatever the arguments, history and time (it is determining already): the call is forbidden
    const first = h.response.mustBeDetermining.filter((id) => hard.meta[id]?.effect === 'forbid' && id !== NR_NO_RAW_URLS).sort((a, b) => hard.meta[a]!.order - hard.meta[b]!.order)[0];
    if (h.response.decision === 'deny' && first) return { outcome: 'forbid', reason: hard.meta[first]!.message, policy: hard.meta[first]!.name };
    if (h.response.decision === 'deny' && !h.response.nontrivialResiduals.length) return { outcome: 'forbid', reason: 'No policy allows this call for this credential.', policy: 'nr:default-deny' };
  }
  const fReq = partialRequest(full, ctx, tool);
  const ids = new Set<string>();
  for (const v of variantsOf(cedar, full, ctx, fReq)) {
    const f = cedar.isAuthorizedPartial({ principal: v.principal, action: fReq.request.action, resource: fReq.request.resource, context: fReq.context as never, entities: v.entities as never, policies: { staticPolicies: full.policies } });
    if (f.type !== 'residuals') return failed;
    for (const id of [...f.response.mustBeDetermining, ...f.response.mayBeDetermining, ...f.response.nontrivialResiduals]) if (full.meta[id]?.approval) ids.add(id);
  }
  return ids.size ? { outcome: 'approval', policies: [...ids].sort((a, b) => full.meta[a]!.order - full.meta[b]!.order) } : { outcome: 'permit' };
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

