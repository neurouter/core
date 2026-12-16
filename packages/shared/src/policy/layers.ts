import { compileShorthand, NR_DEFAULT_ALLOW, type CompiledPolicySet, type ShorthandPolicy } from './compile.js';

/**
 * Layering (org vs environment). The set evaluated for a call is the built-ins, then the organization's rules, then
 * the environment's rules, then the environment's default. Cedar's "a satisfied forbid wins" means an environment
 * `permit` can never undo an org `forbid`; precedence (`order`) only picks which deny is reported: built-ins first,
 * then org rules in order, then environment rules in order (the legacy "first deny wins").
 *
 * This module layers shorthand rules (pure, no engine). Native Cedar text needs the engine to parse; the server appends
 * it per layer (shorthand of a layer first, then its native policies).
 */

export type PolicyScope = 'org' | 'env';

export interface ShorthandLayers {
  /** The organization's shorthand rules (every environment). */
  org?: readonly ShorthandPolicy[];
  /** The environment's shorthand rules. */
  env: readonly ShorthandPolicy[];
  /** The environment's answer when nothing decides: `allow` (default) keeps `nr:default-allow`, `deny` drops it. */
  defaultEffect?: 'allow' | 'deny';
  /** `NEUROUTER_POLICY_EMPTY_LISTS`: `tools: []` / `tags: []` name no tool (see `CompileOptions`). */
  emptyListsNameNothing?: boolean;
}

/** The layer of a policy id (`nr:`, `org:`, `env:`). */
export function layerOf(id: string): 'nr' | PolicyScope | null {
  if (id.startsWith('nr:')) return 'nr';
  if (id.startsWith('org:')) return 'org';
  if (id.startsWith('env:')) return 'env';
  return null;
}

/**
 * Compiles both shorthand layers into one set. With no org rules and the default allow this is exactly
 * `compileShorthand(env)` (same ids, order, text), so existing environments keep their compiled set.
 */
export function compileLayeredShorthand(l: ShorthandLayers): CompiledPolicySet {
  const orgRules = l.org ?? [];
  const q1 = l.emptyListsNameNothing ? { emptyListsNameNothing: true } : {};
  const org = orgRules.length ? compileShorthand(orgRules, { scope: 'org', orderBase: 1, ...q1 }) : null;
  const env = compileShorthand(l.env, { scope: 'env', orderBase: orgRules.length + 1, derivedBase: org?.derived.length ?? 0, ...q1 });
  let out: CompiledPolicySet = env;
  if (org) {
    const policies: Record<string, string> = {};
    const meta: CompiledPolicySet['meta'] = {};
    // built-in first, org rules, env rules, default last (record order = precedence order, for readable text)
    for (const part of [org, env]) {
      for (const id of Object.keys(part.policies)) {
        if (id === NR_DEFAULT_ALLOW || id in policies) continue;
        policies[id] = part.policies[id]!;
        meta[id] = part.meta[id]!;
      }
    }
    policies[NR_DEFAULT_ALLOW] = env.policies[NR_DEFAULT_ALLOW]!;
    meta[NR_DEFAULT_ALLOW] = env.meta[NR_DEFAULT_ALLOW]!;
    const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])].sort();
    out = {
      policies,
      meta,
      derived: [...org.derived, ...env.derived],
      needs: {
        full: org.needs.full || env.needs.full,
        callTags: union(org.needs.callTags, env.needs.callTags),
        task: org.needs.task || env.needs.task,
        zones: union(org.needs.zones, env.needs.zones),
        resource: union(org.needs.resource, env.needs.resource),
      },
      argRefs: union(org.argRefs, env.argRefs),
      warnings: [...org.warnings.map((w) => `org ${w}`), ...env.warnings],
    };
  }
  if (l.defaultEffect === 'deny') {
    const policies = { ...out.policies };
    const meta = { ...out.meta };
    delete policies[NR_DEFAULT_ALLOW];
    delete meta[NR_DEFAULT_ALLOW];
    out = { ...out, policies, meta };
  }
  return out;
}

/** Tool names and tags a shorthand rule names (lint: names that no build has are probably typos). */
export function namedSelectors(p: ShorthandPolicy): { tools: string[]; tags: string[] } {
  const d = p.deny;
  const tools = new Set<string>();
  const tags = new Set<string>();
  const add = (m: { tools?: string[]; tags?: string[] } | undefined) => {
    for (const t of m?.tools ?? []) tools.add(t);
    for (const t of m?.tags ?? []) tags.add(t);
  };
  if (d.sequence) {
    add(d.sequence.first);
    add(d.sequence.then);
  } else add(d);
  return { tools: [...tools], tags: [...tags] };
}

/**
 * Tools a shorthand rule can deny (structural: tool names and tags; `when` conditions are not evaluated). Null: every
 * tool (no tool or tag constraint).
 */
export function shorthandTargets(p: ShorthandPolicy, tools: ReadonlyArray<{ name: string; tags: readonly string[]; hidden?: boolean; kind?: string }>): string[] | null {
  const d = p.deny;
  const sel = d.sequence ? d.sequence.then : d;
  const names = sel?.tools?.length ? new Set(sel.tools) : null;
  const tags = sel?.tags?.length ? new Set(sel.tags) : null;
  if (!names && !tags) return null;
  return tools.filter((t) => !t.hidden && ((names?.has(t.name) ?? false) || (tags ? t.tags.some((g) => tags.has(g)) : false))).map((t) => t.name);
}

/** The Cedar text of one layer of a compiled set (its own policies, by precedence; built-ins and defaults left out). */
export function layerText(set: CompiledPolicySet, scope: PolicyScope): string {
  return Object.keys(set.policies)
    .filter((id) => id.startsWith(`${scope}:`))
    .sort((a, b) => set.meta[a]!.order - set.meta[b]!.order)
    .map((id) => set.policies[id]!)
    .join('\n\n');
}
