import { cedarString, cedarStringSet } from './cedar-text.js';
import { likeExpression } from './like.js';
import type { ApprovalSpec } from './approval.js';

/**
 * YAML `policies:` → Cedar (§10.1). One `forbid` per rule, in list order, plus the built-ins. Bug-compatible with the
 * legacy evaluator (§2 Q1–Q4): `tools: []` constrains nothing, `sequence` ignores `tools`/`tags`, `argMatches` reads
 * top-level args through the legacy string view, an unparseable `outsideHours` never fires.
 *
 * Pure: request data never enters the text. Regexes that are not literals become `context.derived.<key>` booleans the
 * runtime computes with the legacy code; `outsideHours` zones become `context.time.local["<zone>"]` minutes of day.
 */

/** A shorthand rule as stored (`environments.policies`); the shape the legacy evaluator reads. */
export interface ShorthandPolicy {
  name: string;
  deny: {
    tools?: string[];
    tags?: string[];
    when?: { argMatches?: Record<string, string>; outsideHours?: string };
    sequence?: { first?: { tags?: string[]; tools?: string[] }; then?: { tags?: string[]; tools?: string[] }; within?: 'task' };
  };
  message?: string;
}

/** One `argMatches` regex the runtime evaluates in JS: `derived[key] = v !== undefined && new RegExp(re).test(str(v))`. */
export interface DerivedRegex {
  key: string;
  arg: string;
  re: string;
}

export interface PolicyMeta {
  /** Name reported to agents and in `policy_trail.detail` (the legacy name for compiled rules). */
  name: string;
  message: string;
  /** Precedence among denies: lower wins (built-ins, then org, then env in file order). */
  order: number;
  effect: 'forbid' | 'permit';
  source: 'builtin' | 'shorthand' | 'cedar';
  /** An approval policy (`@approval` on a forbid): a call it matches needs an approval, not a refusal. */
  approval?: ApprovalSpec;
}

/** What the request must carry for this set; the runtime builds only these parts (the engine runs without a schema). */
export interface RequestNeeds {
  /** Build the whole §5.4 request (native Cedar policies may read anything). */
  full: boolean;
  /** Arg names read through `context.call` tags. */
  callTags: string[];
  task: boolean;
  /** Zones of `context.time.local`. */
  zones: string[];
  /** Resource attributes read (`name`, `tags`). */
  resource: string[];
  /** Some policy names a `Group` (native Cedar): a principal whose groups are unknown is decided without them. */
  groups?: boolean;
}

export interface CompiledPolicySet {
  /** Policy id → Cedar text (the engine's record keys are the ids). */
  policies: Record<string, string>;
  meta: Record<string, PolicyMeta>;
  derived: DerivedRegex[];
  needs: RequestNeeds;
  /** Args of `context.args` that policies reference (numbers with more than 4 decimals are refused for these, S9). */
  argRefs: string[];
  /** Compile notes (an `outsideHours` the runtime can't parse, an invalid regex): the rule is kept and never fires. */
  warnings: string[];
}

export const NR_NO_RAW_URLS = 'nr:no-raw-urls';
export const NR_DEFAULT_ALLOW = 'nr:default-allow';
export const NR_DEFAULT_DENY = 'nr:default-deny';
export const NR_POLICY_ERROR = 'nr:policy-error';
/** A call that depends on the principal while its IdP groups are unknown (fail closed). */
export const NR_GROUPS_UNKNOWN = 'nr:groups-unknown';
/** The legacy built-in's name (`policy_trail.detail`, agent message). */
export const LEGACY_NO_RAW_URLS = 'no-raw-urls';

/** The runtime parser of the legacy `outsideHours` (looser than the zod rule; §2 Q4). */
export const OUTSIDE_HOURS_RUNTIME_RE = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})(?:\s+(\S+))?$/;

export function parseOutsideHours(spec: string): { start: number; end: number; zone: string } | null {
  const m = OUTSIDE_HOURS_RUNTIME_RE.exec(spec.trim());
  if (!m) return null;
  return { start: Number(m[1]) * 60 + Number(m[2]), end: Number(m[3]) * 60 + Number(m[4]), zone: m[5] ?? 'UTC' };
}

type Matcher = { tags?: string[]; tools?: string[] } | undefined;

/** A selector given only as empty lists (`tools: []`, `tags: []`, Q1). */
export const onlyEmptyLists = (sel: Matcher): boolean => Boolean(sel && !sel.tools?.length && !sel.tags?.length && (sel.tools !== undefined || sel.tags !== undefined));

/**
 * Legacy `matches(sel, tool, tags)` over a tool name and tag set expression; null = always true. `emptyNamesNothing`
 * (the Q1 fix): an empty list names no tool instead of every tool, so a selector of empty lists only is `false`.
 */
function matcherExpr(sel: Matcher, name: string, tags: string, needs: Set<string>, emptyNamesNothing = false): string | null {
  if (!sel) return null;
  const tools = sel.tools?.length ? sel.tools : null;
  const tagList = sel.tags?.length ? sel.tags : null;
  if (!tools && !tagList) return emptyNamesNothing && onlyEmptyLists(sel) ? 'false' : null;
  const parts: string[] = [];
  if (tools) {
    parts.push(`${cedarStringSet(tools)}.contains(${name})`);
    if (name === 'resource.name') needs.add('name');
  }
  if (tagList) {
    parts.push(`${tags}.containsAny(${cedarStringSet(tagList)})`);
    if (tags === 'resource.tags') needs.add('tags');
  }
  return parts.join(' || ');
}

/**
 * Legacy `history.some((h) => h.ok && matches(first, h.tool, h.tags))` over the task summary: an ok call was one of
 * the tools or carried one of the tags; with no tools and no tags, any ok call.
 */
function historyExpr(sel: Matcher, emptyNamesNothing = false): string {
  const tools = sel?.tools?.length ? sel.tools : null;
  const tags = sel?.tags?.length ? sel.tags : null;
  if (!tools && !tags) return emptyNamesNothing && onlyEmptyLists(sel) ? 'false' : '!context.task.ok_tools.isEmpty()';
  const parts: string[] = [];
  if (tools) parts.push(`context.task.ok_tools.containsAny(${cedarStringSet(tools)})`);
  if (tags) parts.push(`context.task.ok_tags.containsAny(${cedarStringSet(tags)})`);
  return parts.join(' || ');
}

/** Object.prototype member names: the legacy `args[k]` reads them through the prototype, so they stay on the JS path. */
const INHERITED = (k: string) => k in Object.prototype;

const isRegexValid = (re: string) => {
  try {
    new RegExp(re);
    return true;
  } catch {
    return false;
  }
};

export interface CompileOptions {
  /** Id prefix of the layer (`env`, `org`). */
  scope?: 'env' | 'org';
  /** First `order` value of this layer's rules. */
  orderBase?: number;
  /**
   * The Q1 fix (`NEUROUTER_POLICY_EMPTY_LISTS`): `tools: []` / `tags: []` name no tool. Off: bug-compatible with the
   * legacy evaluator, where an empty list is no constraint (so `tools: []` alone denies every tool).
   */
  emptyListsNameNothing?: boolean;
  /** First index of this layer's `context.derived.re_<n>` keys (layers compiled apart share one `derived` record). */
  derivedBase?: number;
}

/** Compiles shorthand rules (plus the built-ins and the default allow) into one Cedar policy set. */
export function compileShorthand(rules: readonly ShorthandPolicy[], o: CompileOptions = {}): CompiledPolicySet {
  const scope = o.scope ?? 'env';
  const base = o.orderBase ?? 1;
  const q1 = o.emptyListsNameNothing === true;
  const policies: Record<string, string> = {};
  const meta: Record<string, PolicyMeta> = {};
  const derived: DerivedRegex[] = [];
  const warnings: string[] = [];
  const callTags = new Set<string>();
  const zones = new Set<string>();
  const resource = new Set<string>();
  let task = false;

  policies[NR_NO_RAW_URLS] = `@id(${cedarString(NR_NO_RAW_URLS)})\nforbid (principal, action in Action::"tools/call", resource)\nwhen { context.derived.nr_raw_url };`;
  meta[NR_NO_RAW_URLS] = { name: LEGACY_NO_RAW_URLS, message: '', order: 0, effect: 'forbid', source: 'builtin' };

  const used = new Set<string>();
  rules.forEach((p, i) => {
    let id = `${scope}:${p.name}`;
    if (used.has(id)) id = `${id}#${i + 1}`;
    used.add(id);
    const d = p.deny;
    const conds: string[] = [];
    if (d.sequence) {
      const then = matcherExpr(d.sequence.then, 'resource.name', 'resource.tags', resource, q1);
      if (then) conds.push(then);
      conds.push(historyExpr(d.sequence.first, q1));
      task = true;
    } else {
      const sel = matcherExpr({ ...(d.tools ? { tools: d.tools } : {}), ...(d.tags ? { tags: d.tags } : {}) }, 'resource.name', 'resource.tags', resource, q1);
      if (sel) conds.push(sel);
      if (sel === 'false') warnings.push(`${p.name}: an empty tools/tags list names no tool; the rule never fires`);
    }
    const am = d.when?.argMatches;
    if (am) {
      for (const [arg, re] of Object.entries(am)) {
        if (!isRegexValid(re)) {
          conds.push('false');
          warnings.push(`${p.name}: argMatches.${arg} is not a valid regular expression; the rule never fires`);
          continue;
        }
        const tag = `context.call.getTag(${cedarString(arg)})`;
        const like = INHERITED(arg) ? null : likeExpression(tag, re);
        if (like) {
          conds.push(`context.call.hasTag(${cedarString(arg)}) && ${like}`);
          callTags.add(arg);
        } else {
          const key = `re_${(o.derivedBase ?? 0) + derived.length}`;
          derived.push({ key, arg, re });
          conds.push(`context.derived.${key}`);
        }
      }
    }
    const oh = d.when?.outsideHours;
    if (oh) {
      const w = parseOutsideHours(oh);
      if (!w) {
        conds.push('false');
        warnings.push(`${p.name}: outsideHours "${oh}" can't be parsed; the rule never fires`);
      } else {
        const m = `context.time.local[${cedarString(w.zone)}]`;
        zones.add(w.zone);
        conds.push(w.start <= w.end ? `!(${m} >= ${w.start} && ${m} < ${w.end})` : `!(${m} >= ${w.start} || ${m} < ${w.end})`);
      }
    }
    const message = p.message ?? `Blocked by the "${p.name}" policy.`;
    const order = base + i;
    const head = `@id(${cedarString(id)}) @order(${cedarString(String(order))}) @message(${cedarString(message)})`;
    // a rule that can never fire is only `when { false }` (partial evaluation then sees it as dead, not as a residual)
    const body = conds.includes('false') ? ['false'] : conds;
    policies[id] = `${head}\nforbid (principal, action in Action::"tools/call", resource)${body.map((c) => `\nwhen { ${c} }`).join('')};`;
    meta[id] = { name: p.name, message, order, effect: 'forbid', source: 'shorthand' };
  });

  policies[NR_DEFAULT_ALLOW] = `@id(${cedarString(NR_DEFAULT_ALLOW)})\npermit (principal, action, resource);`;
  meta[NR_DEFAULT_ALLOW] = { name: NR_DEFAULT_ALLOW, message: '', order: Number.MAX_SAFE_INTEGER, effect: 'permit', source: 'builtin' };

  return {
    policies,
    meta,
    derived,
    needs: { full: false, callTags: [...callTags].sort(), task, zones: [...zones].sort(), resource: [...resource].sort() },
    argRefs: [],
    warnings,
  };
}
