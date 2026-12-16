import { createHash } from 'node:crypto';
import { MAX_CEDAR_TEXT_BYTES } from '@neurouter/shared';
import { approvalSpecOf, compileLayeredShorthand, NR_DEFAULT_ALLOW, NR_NO_RAW_URLS, type CompiledPolicySet, type PolicyMeta, type ShorthandPolicy } from '@neurouter/shared/policy';
import type { Cedar } from './wasm.js';

/**
 * Native Cedar text of a policy layer: parse, ids, lint, and the layered set the engine evaluates.
 *
 * Layered ids: the gateway prefixes every policy with its layer (`org:`, `env:`), so ids are unique in the evaluated
 * set and the trace names the layer. A policy's `@id("x")` becomes `org:x` / `env:x`; without `@id` it is
 * `<layer>:policy<n>` (its position in the text).
 */

export interface PolicyIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  policyId: string | null;
}

/** Deepest bracket nesting accepted in policy text: the wasm engine traps at about 140 nested parentheses. */
export const MAX_CEDAR_NESTING = 48;

/**
 * Checks done in JS before the text reaches the engine: size, and bracket nesting outside string literals and
 * comments (a trap poisons the wasm instance until it is reloaded).
 */
export function precheckCedarText(text: string): PolicyIssue[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_CEDAR_TEXT_BYTES) return [{ severity: 'error', code: 'cedar_too_large', message: `Cedar text is larger than ${MAX_CEDAR_TEXT_BYTES / 1024} KB`, policyId: null }];
  let depth = 0;
  let max = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      if (depth > max) max = depth;
    } else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
  }
  if (max > MAX_CEDAR_NESTING) return [{ severity: 'error', code: 'cedar_too_deep', message: `Cedar text nests brackets ${max} deep (at most ${MAX_CEDAR_NESTING})`, policyId: null }];
  return [];
}

type ScopeJson = { op: string; entity?: { type: string; id: string }; entities?: Array<{ type: string; id: string }> };
export interface PolicyJson {
  effect: 'permit' | 'forbid';
  principal: ScopeJson;
  action: ScopeJson;
  resource: ScopeJson;
  conditions: Array<{ kind: 'when' | 'unless'; body: unknown }>;
  annotations?: Record<string, string | null>;
}

export interface NativePolicy {
  /** Layered id (`org:x`, `env:x`). */
  id: string;
  text: string;
  json: PolicyJson;
  message: string | null;
}

export interface ParsedNative {
  policies: NativePolicy[];
  issues: PolicyIssue[];
}

const LAYER_PREFIX = /^(nr|org|env):/;

/** Parses the native text of one layer into policies with layered ids. Never throws (problems are issues). */
export function parseNative(cedar: Cedar, text: string, scope: 'org' | 'env'): ParsedNative {
  const pre = precheckCedarText(text);
  if (pre.length) return { policies: [], issues: pre };
  if (!text.trim()) return { policies: [], issues: [] };
  const parts = cedar.policySetTextToParts(text);
  if (parts.type !== 'success') return { policies: [], issues: parts.errors.map((e) => ({ severity: 'error' as const, code: 'cedar_parse', message: e.message, policyId: null })) };
  const issues: PolicyIssue[] = [];
  if (parts.policy_templates?.length) issues.push({ severity: 'error', code: 'cedar_template', message: 'Policy templates (?principal, ?resource) are not supported; write static policies', policyId: null });
  const policies: NativePolicy[] = [];
  const seen = new Set<string>();
  parts.policies.forEach((p, i) => {
    const j = cedar.policyToJson(p);
    if (j.type !== 'success') {
      issues.push({ severity: 'error', code: 'cedar_parse', message: `policy ${i + 1}: ${j.errors.map((e) => e.message).join('; ')}`, policyId: null });
      return;
    }
    const json = j.json as unknown as PolicyJson;
    const ann = json.annotations ?? {};
    let local = ann.id ?? `policy${i + 1}`;
    const prefixed = LAYER_PREFIX.exec(local);
    if (prefixed) {
      if (prefixed[1] !== scope) {
        issues.push({ severity: 'error', code: 'cedar_id_prefix', message: `@id("${local}"): ids are prefixed with the layer by the gateway; this is the ${scope} layer, write @id("${local.slice(prefixed[0].length)}")`, policyId: null });
        return;
      }
      local = local.slice(prefixed[0].length);
    }
    if (!local) {
      issues.push({ severity: 'error', code: 'cedar_id_invalid', message: `policy ${i + 1}: @id is empty`, policyId: null });
      return;
    }
    const id = `${scope}:${local}`;
    if (seen.has(id)) {
      issues.push({ severity: 'error', code: 'cedar_id_duplicate', message: `Two policies have @id("${local}")`, policyId: id });
      return;
    }
    seen.add(id);
    // batch-approval annotations (`@approval`, `@quorum`, `@ttl`, `@assurance`, `@self_approve`) are checked here
    try {
      approvalSpecOf(ann, json.effect, id);
    } catch (err) {
      issues.push({ severity: 'error', code: 'approval_annotation', message: (err as Error).message, policyId: id });
      return;
    }
    policies.push({ id, text: p, json, message: ann.message ?? null });
  });
  return { policies, issues };
}

/** Action ids a policy's scope names (empty: any action, `action` alone). */
export function scopeActions(a: ScopeJson): string[] {
  if (a.op === 'All') return [];
  if (a.entity) return [a.entity.id];
  return (a.entities ?? []).map((e) => e.id);
}

function walk(node: unknown, visit: (o: Record<string, unknown>) => void): void {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  visit(node as Record<string, unknown>);
  for (const v of Object.values(node)) walk(v, visit);
}

/** `context.<attr>` reads anywhere in the conditions. */
export function contextAttrs(json: PolicyJson): Set<string> {
  const out = new Set<string>();
  walk(json.conditions, (o) => {
    for (const k of ['.', 'has']) {
      const v = o[k] as { left?: { Var?: string }; attr?: string } | undefined;
      if (v && typeof v === 'object' && v.left?.Var === 'context' && typeof v.attr === 'string') out.add(v.attr);
    }
  });
  return out;
}

/**
 * Lint of a layer's native policies (§12.2, §13):
 * - org rules must not name a per-tool action (it fails validation on every server without that tool): errors;
 * - org rules over `context.args` (arg types differ across servers; use `context.call` tags): warning;
 * - a `permit` in a default-allow environment does nothing; an org `permit` counts only in default-deny environments;
 * - a `permit` that depends on agent-asserted attributes (`context.client`, `context.ip`): warning.
 */
export function lintNative(policies: readonly NativePolicy[], scope: 'org' | 'env', defaultEffect: 'allow' | 'deny'): PolicyIssue[] {
  const out: PolicyIssue[] = [];
  for (const p of policies) {
    // the action groups every server's schema has (`tools/call`, `scripts/run`) are fine in org rules
    const actions = scopeActions(p.json.action).filter((a) => a !== 'tools/call' && a !== 'scripts/run');
    const ctx = contextAttrs(p.json);
    if (scope === 'org' && actions.length) out.push({ severity: 'error', code: 'org_per_tool_action', message: `${p.id} names the action${actions.length > 1 ? 's' : ''} ${actions.map((a) => `Action::"${a}"`).join(', ')}; org policies apply to every server, so use action in Action::"tools/call" and resource attributes`, policyId: p.id });
    if (scope === 'org' && ctx.has('args')) out.push({ severity: 'warning', code: 'org_context_args', message: `${p.id} reads context.args, whose types differ between servers; org policies should read arguments through context.call tags (context.call.getTag("<arg>"))`, policyId: p.id });
    if (p.json.effect === 'permit') {
      if (scope === 'env' && defaultEffect === 'allow') out.push({ severity: 'warning', code: 'permit_no_effect', message: `${p.id} is a permit in a default-allow environment: it grants nothing (only forbid policies change decisions there)`, policyId: p.id });
      if (scope === 'org') out.push({ severity: 'warning', code: 'org_permit', message: `${p.id} is a permit: it only matters in environments with defaultEffect: deny`, policyId: p.id });
      if (ctx.has('client') || ctx.has('ip')) out.push({ severity: 'warning', code: 'permit_untrusted_context', message: `${p.id} permits based on context.client or context.ip, which the agent's client asserts`, policyId: p.id });
    }
    if (p.json.effect === 'forbid' && p.json.principal.op === 'All' && p.json.resource.op === 'All' && !actions.length && !p.json.conditions.length) out.push({ severity: 'warning', code: 'forbid_everything', message: `${p.id} forbids every call`, policyId: p.id });
  }
  return out;
}

/** A Group entity anywhere in the policy: decided without the principal when its groups are unknown (§5.5). */
function refersToGroups(json: PolicyJson): boolean {
  let found = false;
  walk(json, (o) => {
    if (o.type === 'Group' && typeof o.id === 'string') found = true;
  });
  return found;
}

/** Top-level `context.args.<x>` names a policy reads (numbers of these are refused, not rounded; S9). */
function argRefsOf(json: PolicyJson, out: Set<string>): void {
  walk(json.conditions, (o) => {
    for (const k of ['.', 'has']) {
      const v = o[k] as { left?: { '.'?: { left?: { Var?: string }; attr?: string } }; attr?: string } | undefined;
      if (v && typeof v === 'object' && typeof v.attr === 'string' && v.left?.['.']?.attr === 'args' && v.left['.'].left?.Var === 'context') out.add(v.attr);
    }
  });
}

export interface LayerSource {
  shorthand: readonly ShorthandPolicy[];
  cedar: string | null;
}

export interface PolicyLayers {
  org: LayerSource | null;
  env: LayerSource;
  defaultEffect: 'allow' | 'deny';
}

/** A compiled set with the content hash of its policy texts (the engine's pre-parsed slot key). */
export type HashedPolicySet = CompiledPolicySet & { hash: string };

export function hashSet(set: CompiledPolicySet): HashedPolicySet {
  return { ...set, hash: createHash('sha256').update(JSON.stringify(set.policies)).digest('hex') };
}

/**
 * Whether a layer's native text holds batch-approval rules (`@approval`). Read from the text, so it works without the
 * Cedar engine: legacy and shadow, which do not enforce native Cedar, refuse the environment's writes instead (docs/approvals.md).
 */
export function hasApprovalRules(l: PolicyLayers): boolean {
  return [l.org?.cedar, l.env.cedar].some((t) => typeof t === 'string' && /@approval\s*\(/.test(t));
}

/** Whether the legacy evaluator can enforce these layers exactly (shorthand only, default allow). */
export function legacyCanEnforce(l: PolicyLayers): boolean {
  return l.defaultEffect === 'allow' && !l.org?.cedar?.trim() && !l.env.cedar?.trim();
}

/**
 * The set the engine evaluates for an environment: built-ins, org shorthand, org native, env shorthand, env native,
 * then the default. Precedence (`order`, which deny is reported) follows the same sequence. Throws when stored native
 * text does not parse (it was validated on save; the caller fails closed).
 */
export function buildLayeredSet(cedar: Cedar | null, l: PolicyLayers, o: { emptyLists?: boolean } = {}): HashedPolicySet {
  const base = compileLayeredShorthand({ org: l.org?.shorthand ?? [], env: l.env.shorthand, defaultEffect: l.defaultEffect, ...(o.emptyLists ? { emptyListsNameNothing: true } : {}) });
  const native: Array<{ scope: 'org' | 'env'; parsed: NativePolicy[] }> = [];
  for (const scope of ['org', 'env'] as const) {
    const text = (scope === 'org' ? l.org?.cedar : l.env.cedar) ?? '';
    if (!text.trim()) continue;
    if (!cedar) throw new Error('native Cedar policies need the Cedar engine');
    const p = parseNative(cedar, text, scope);
    const errors = p.issues.filter((i) => i.severity === 'error');
    if (errors.length) throw new Error(`stored ${scope} Cedar policies do not parse: ${errors.map((e) => e.message).join('; ')}`);
    native.push({ scope, parsed: p.policies });
  }
  if (!native.length) return hashSet(base);

  const policies: Record<string, string> = {};
  const meta: Record<string, PolicyMeta> = {};
  const argRefs = new Set(base.argRefs);
  let groups = base.needs.groups === true;
  let order = 0;
  const put = (id: string, text: string, m: Omit<PolicyMeta, 'order'>) => {
    policies[id] = text;
    meta[id] = { ...m, order: id === NR_NO_RAW_URLS ? 0 : ++order };
  };
  const shorthandOf = (scope: 'org' | 'env') =>
    Object.keys(base.policies)
      .filter((id) => id.startsWith(`${scope}:`))
      .sort((a, b) => base.meta[a]!.order - base.meta[b]!.order);
  put(NR_NO_RAW_URLS, base.policies[NR_NO_RAW_URLS]!, base.meta[NR_NO_RAW_URLS]!);
  for (const scope of ['org', 'env'] as const) {
    for (const id of shorthandOf(scope)) put(id, base.policies[id]!, base.meta[id]!);
    for (const p of native.find((n) => n.scope === scope)?.parsed ?? []) {
      if (Object.hasOwn(policies, p.id)) throw new Error(`policy id ${p.id} is used twice`);
      const approval = approvalSpecOf(p.json.annotations ?? {}, p.json.effect, p.id);
      put(p.id, p.text, { name: p.id, message: p.message ?? (approval ? `The "${p.id}" policy needs an approval.` : `Blocked by the "${p.id}" policy.`), effect: p.json.effect, source: 'cedar', ...(approval ? { approval } : {}) });
      argRefsOf(p.json, argRefs);
      if (refersToGroups(p.json)) groups = true;
    }
  }
  if (base.policies[NR_DEFAULT_ALLOW]) {
    policies[NR_DEFAULT_ALLOW] = base.policies[NR_DEFAULT_ALLOW];
    meta[NR_DEFAULT_ALLOW] = base.meta[NR_DEFAULT_ALLOW]!;
  }
  return hashSet({ ...base, policies, meta, argRefs: [...argRefs].sort(), needs: { ...base.needs, full: true, ...(groups ? { groups } : {}) } });
}

/** A set that denies every call (`nr:policy-error`): what an environment gets when its stored policies can't be built. */
export function failClosedSet(reason: string): HashedPolicySet {
  const id = 'nr:policy-error';
  return hashSet({
    policies: { [id]: `@id("${id}")\nforbid (principal, action, resource);` },
    meta: { [id]: { name: id, message: 'The call was refused because the policies could not be evaluated.', order: 0, effect: 'forbid', source: 'builtin' } },
    derived: [],
    needs: { full: false, callTags: [], task: false, zones: [], resource: [] },
    argRefs: [],
    warnings: [reason],
  });
}
