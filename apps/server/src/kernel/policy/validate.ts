import { cedarSchema, compileShorthand, namedSelectors, shorthandTargets, type ShorthandPolicy } from '@neurouter/shared/policy';
import type { ToolDef } from '@neurouter/shared';
import { lintNative, parseNative, scopeActions, type NativePolicy, type PolicyIssue } from './native.js';
import { withPolicyWasm, type Cedar } from './wasm.js';

/**
 * Validation of one policy layer (on save, on rebuild, in the CLI): compile, lint, then strict Cedar validation against
 * the generated schema of every build the layer applies to. Errors block a publish (422); warnings are returned.
 */

export interface BuildTarget {
  serverId: string;
  serverSlug: string;
  buildId: string;
  buildHash: string;
  /** Environments of the server pinned to this build (display). */
  environments: string[];
  tools: readonly ToolDef[];
  /** A Cedar schema to validate against instead of generating one from `tools` (the CLI's `--schema`). */
  schema?: string;
  /**
   * Other names the build's tools had in the server's builds (`name → current name`, same stable key). A native policy
   * may name one only next to the current name (see `pairedAliases`).
   */
  aliases?: Readonly<Record<string, string>>;
}

export interface LayerInput {
  scope: 'org' | 'env';
  defaultEffect: 'allow' | 'deny';
  shorthand: readonly ShorthandPolicy[];
  cedar: string | null;
}

export interface BuildCheck {
  serverId: string;
  serverSlug: string;
  buildId: string;
  buildHash: string;
  environments: string[];
  errors: PolicyIssue[];
  warnings: PolicyIssue[];
}

export interface PolicySummary {
  id: string;
  name: string;
  effect: 'forbid' | 'permit';
  source: 'shorthand' | 'cedar';
  appliesTo: number | null;
}

export interface LayerValidation {
  ok: boolean;
  compiled: string;
  policies: PolicySummary[];
  issues: PolicyIssue[];
  builds: BuildCheck[];
}

/** Schema texts per build and schema options (generated on demand; a few builds are validated at a time). */
const schemaCache = new Map<string, string>();
const SCHEMA_CACHE_MAX = 16;

export function schemaFor(b: Pick<BuildTarget, 'buildId' | 'tools'>, zones: readonly string[], derived: readonly string[], aliases: Readonly<Record<string, string>> = {}): string {
  const aliasKey = Object.entries(aliases).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([f, c]) => `${f}>${c}`).join(',');
  const key = `${b.buildId}|${zones.join(',')}|${derived.join(',')}|${aliasKey}`;
  let s = schemaCache.get(key);
  if (s === undefined) {
    s = cedarSchema(b.tools, { zones, derived, aliases });
    if (schemaCache.size >= SCHEMA_CACHE_MAX) schemaCache.delete(schemaCache.keys().next().value!);
    schemaCache.set(key, s);
  }
  return s;
}

const actionText = (name: string) => `Action::${JSON.stringify(name)}`;

/**
 * The former tool names the layer may name on a build: each one that every native policy naming it also names the
 * tool's current name in. An overlay rename widens `Action::"old"` to both names, so a forbid holds on the old build and
 * the new one; a policy that names only the old name still fails validation (the promotion gate holds the environment).
 */
export function pairedAliases(texts: readonly string[], aliases: Readonly<Record<string, string>> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [former, current] of Object.entries(aliases)) {
    const naming = texts.filter((x) => x.includes(actionText(former)));
    if (naming.length && naming.every((x) => x.includes(actionText(current)))) out[former] = current;
  }
  return out;
}

const issue = (severity: 'error' | 'warning', code: string, message: string, policyId: string | null = null): PolicyIssue => ({ severity, code, message, policyId });

/** Visible tools of a build a native policy's action scope can apply to (type level, as `getValidRequestEnvsPolicy`). */
function nativeTargets(p: NativePolicy, tools: readonly ToolDef[]): number {
  const visible = tools.filter((t) => !t.hidden);
  const actions = scopeActions(p.json.action);
  if (!actions.length || actions.includes('tools/call')) return visible.length;
  const named = new Set(actions);
  return visible.filter((t) => named.has(t.name)).length;
}

/**
 * Validates a layer. `cedar`: the engine to use (tests pass one; default: the control plane's lazily loaded instance).
 * Without an engine (it failed to load), shorthand is still compiled and linted and native text is an error.
 */
export function validateLayer(input: LayerInput, targets: readonly BuildTarget[], opts: { cedar?: Cedar | null } = {}): LayerValidation {
  const run = (cedar: Cedar | null): LayerValidation => validateWith(cedar, input, targets);
  if (opts.cedar !== undefined) return run(opts.cedar);
  try {
    return withPolicyWasm((c) => run(c));
  } catch (err) {
    if ((err as Error)?.name === 'RuntimeError') throw err;
    // the wasm failed to load: shorthand is still checked structurally
    const out = run(null);
    out.issues.push(issue('warning', 'validator_unavailable', `The Cedar validator is not available (${(err as Error).message}); the rules were not checked against the builds`));
    return out;
  }
}

function validateWith(cedar: Cedar | null, input: LayerInput, targets: readonly BuildTarget[]): LayerValidation {
  const { scope } = input;
  const issues: PolicyIssue[] = [];
  const compiled = compileShorthand(input.shorthand, { scope });
  const ownIds = Object.keys(compiled.policies).filter((id) => id.startsWith(`${scope}:`));
  for (const w of compiled.warnings) issues.push(issue('warning', 'shorthand_never_fires', w));
  if (scope === 'org' && input.defaultEffect === 'deny') issues.push(issue('error', 'org_default_effect', 'defaultEffect belongs to environments; the org layer has none'));

  // shorthand names no build has (probably typos): warnings
  if (targets.length) {
    const names = new Set(targets.flatMap((t) => t.tools.map((x) => x.name)));
    const tags = new Set(targets.flatMap((t) => t.tools.flatMap((x) => x.tags)));
    input.shorthand.forEach((p, i) => {
      const s = namedSelectors(p);
      const id = ownIds[i] ?? null;
      for (const t of s.tools) if (!names.has(t)) issues.push(issue('warning', 'unknown_tool', `${p.name}: no checked build has a tool named "${t}"`, id));
      for (const t of s.tags) if (!tags.has(t)) issues.push(issue('warning', 'unknown_tag', `${p.name}: no checked build has a tool tagged "${t}"`, id));
    });
  }

  let native: NativePolicy[] = [];
  const text = input.cedar ?? '';
  if (text.trim()) {
    if (!cedar) issues.push(issue('error', 'validator_unavailable', 'Native Cedar policies need the Cedar engine, which could not be loaded'));
    else {
      const parsed = parseNative(cedar, text, scope);
      issues.push(...parsed.issues);
      native = parsed.policies;
      const clash = native.find((p) => Object.hasOwn(compiled.policies, p.id));
      if (clash) issues.push(issue('error', 'cedar_id_duplicate', `${clash.id} is both a shorthand rule and a Cedar policy`, clash.id));
      issues.push(...lintNative(native, scope, input.defaultEffect));
    }
  }

  // the layer's own policies, keyed by layered id (built-ins and the default are the gateway's, always valid)
  const records: Record<string, string> = {};
  for (const id of ownIds) records[id] = compiled.policies[id]!;
  for (const p of native) if (!Object.hasOwn(records, p.id)) records[p.id] = p.text;

  const builds: BuildCheck[] = [];
  const parseOk = !issues.some((i) => i.severity === 'error' && i.code.startsWith('cedar_'));
  if (cedar && parseOk && Object.keys(records).length) {
    const derivedKeys = compiled.derived.map((d) => d.key);
    for (const t of targets) {
      const errors: PolicyIssue[] = [];
      const warnings: PolicyIssue[] = [];
      const schema = t.schema ?? schemaFor(t, compiled.needs.zones, derivedKeys, pairedAliases(native.map((p) => p.text), t.aliases));
      const r = cedar.validate({ schema, policies: { staticPolicies: records }, validationSettings: { mode: 'strict' } });
      if (r.type === 'failure') errors.push(...r.errors.map((e) => issue('error', 'cedar_validation', e.message)));
      else {
        for (const e of r.validationErrors) errors.push(issue('error', 'cedar_validation', e.error.message, e.policyId));
        for (const w of r.validationWarnings) warnings.push(issue('warning', 'cedar_validation', w.error.message, w.policyId));
      }
      builds.push({ serverId: t.serverId, serverSlug: t.serverSlug, buildId: t.buildId, buildHash: t.buildHash, environments: t.environments, errors, warnings });
    }
  } else {
    for (const t of targets) builds.push({ serverId: t.serverId, serverSlug: t.serverSlug, buildId: t.buildId, buildHash: t.buildHash, environments: t.environments, errors: [], warnings: [] });
  }

  // "applies to" needs the tools (an exported schema alone doesn't say which tools are hidden or tagged)
  const counted = targets.length > 0 && targets.every((t) => t.schema === undefined);
  const policies: PolicySummary[] = [
    ...ownIds.map((id, i): PolicySummary => {
      const rule = input.shorthand[i]!;
      const applies = counted ? targets.reduce((n, t) => n + (shorthandTargets(rule, t.tools)?.length ?? t.tools.filter((x) => !x.hidden).length), 0) : null;
      return { id, name: compiled.meta[id]!.name, effect: 'forbid', source: 'shorthand', appliesTo: applies };
    }),
    ...native.map((p): PolicySummary => ({ id: p.id, name: p.id, effect: p.json.effect, source: 'cedar', appliesTo: counted ? targets.reduce((n, t) => n + nativeTargets(p, t.tools), 0) : null })),
  ];
  const compiledText = [ownIds.map((id) => compiled.policies[id]!).join('\n\n'), native.map((p) => p.text).join('\n\n')].filter(Boolean).join('\n\n');
  const ok = !issues.some((i) => i.severity === 'error') && !builds.some((b) => b.errors.length);
  return { ok, compiled: compiledText, policies, issues, builds };
}

/** Error count of a validation (issues and per-build errors). */
export function errorCount(v: Pick<LayerValidation, 'issues' | 'builds'>): number {
  return v.issues.filter((i) => i.severity === 'error').length + v.builds.reduce((n, b) => n + b.errors.length, 0);
}
