import type { Diagnostic, OverlayEnvironmentOutcome, OverlayImpact, OverlayRename, OverlayRiskChange, RenameReference, ToolDef } from '@neurouter/shared';
import { namedSelectors, type ShorthandPolicy } from '@neurouter/shared/policy';
import { parseJsonColumn } from '../../kernel/lib/json.js';
import type { PolicyLayerContent } from '../../kernel/policy/content.js';
import type { EnvironmentRowDb, ServerRowDb } from './servers.service.js';

/**
 * What publishing an overlay would change beyond the tools themselves (overlay editor): tools renamed (same stable
 * key, new name) and everything that still names them by the old name, risk flags that changed and what that does,
 * and which environments would run the new build. Pure: the caller loads the inputs.
 */

export interface ImpactEnvironment {
  row: Pick<EnvironmentRowDb, 'id' | 'slug' | 'kind' | 'auto_promote' | 'build_id' | 'writes' | 'managed_by' | 'status'>;
  /** The environment's published policy layer, and whether the console may change it. */
  policies: PolicyLayerContent;
  policiesEditable: boolean;
  writesEditable: boolean;
}

export interface ImpactInput {
  server: Pick<ServerRowDb, 'slug' | 'exposure' | 'managed_by'>;
  serverEditable: boolean;
  before: readonly ToolDef[];
  after: readonly ToolDef[];
  environments: ImpactEnvironment[];
  org: { policies: PolicyLayerContent; editable: boolean };
  killSwitches: ReadonlyArray<{ scope: string; target: string; kind: string }>;
  /** Tool names of the tenant's other servers that a rename here gives too (name → server slugs): org rules match them. */
  otherServerTools?: Record<string, string[]>;
  /** Overlay profiles of the new overlay (name → tool names). */
  profiles: Record<string, string[]>;
  /** `pinTo` of the publish: prod environments that move although they do not auto-promote. */
  pinTo?: readonly string[];
  diagnostics: Diagnostic[];
}

export const ACK_WRITE_OFF = 'risk_write_off';

const counts = (tools: readonly ToolDef[], lintScore: number) => ({ toolCount: tools.length, visibleCount: tools.filter((t) => !t.hidden).length, lintScore });

/** Whether an environment runs the new build when it is published, and why not. */
export function environmentOutcome(e: Pick<EnvironmentRowDb, 'id' | 'slug' | 'kind' | 'auto_promote'>, pinTo: readonly string[] | undefined): OverlayEnvironmentOutcome {
  const base = { id: e.id, slug: e.slug, kind: e.kind };
  if (e.kind === 'prod' && e.auto_promote !== 1 && !pinTo?.includes(e.id)) return { ...base, moved: false, reason: pinTo?.length ? 'not_selected' : 'prod_manual' };
  return { ...base, moved: true };
}

const writesOf = (e: ImpactEnvironment['row']): { enabled?: boolean; tools?: string[] | null; confirm?: string } => parseJsonColumn(e.writes) ?? {};
const pinnedOf = (s: ImpactInput['server']): string[] => (parseJsonColumn<{ pinned?: string[] }>(s.exposure) ?? {}).pinned ?? [];

/** Every tool name a shorthand rule names (`deny.tools`, or a sequence's `first`/`then` tools). */
const shorthandNames = (p: ShorthandPolicy): string[] => namedSelectors(p).tools;

const actionRe = (name: string) => new RegExp(`Action::"${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'g');
const stringRe = (name: string) => new RegExp(`(?<!Action::)"${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'g');

/** Kill switch targets that name a tool of this server: `<server>/<env>/<tool>` or `<server>/*\/<tool>`. */
export function killSwitchTool(target: string, serverSlug: string): { env: string; tool: string } | null {
  const parts = target.split('/');
  if (parts.length !== 3 || parts[0] !== serverSlug) return null;
  return { env: parts[1]!, tool: parts[2]! };
}

function referencesOf(from: string, to: string, i: ImpactInput, moving: Set<string>): RenameReference[] {
  const out: RenameReference[] = [];
  const envRef = (e: ImpactEnvironment) => ({ id: e.row.id, slug: e.row.slug });
  // shorthand rules: a deny that names the old name silently stops applying (fail-open), so it blocks. An org rule
  // applies to every server: adding the new name would also deny another server's tool of that name, so that one is
  // left to a person
  const owners = i.otherServerTools?.[to] ?? [];
  for (const p of i.org.policies.shorthand) {
    if (!shorthandNames(p).includes(from)) continue;
    if (owners.length) out.push({ kind: 'policy_shorthand', blocking: true, detail: `org policies · rule ${p.name} (not updated: ${owners.join(', ')} also has a tool named ${to}, which the rule would deny too; change the rule or pick another name)`, environment: null, fixable: false });
    else out.push({ kind: 'policy_shorthand', blocking: true, detail: `org policies · rule ${p.name}`, environment: null, fixable: i.org.editable });
  }
  for (const e of i.environments) {
    for (const p of e.policies.shorthand) if (shorthandNames(p).includes(from)) out.push({ kind: 'policy_shorthand', blocking: true, detail: `env ${e.row.slug} · rule ${p.name}`, environment: envRef(e), fixable: e.policiesEditable });
    const cedar = e.policies.cedar ?? '';
    if (actionRe(from).test(cedar)) {
      // an environment that moves to the new build: its policies must name the new tool (else the promotion gate holds
      // it back). One that stays keeps its build, where the old name is right; its promotion is gated until fixed.
      const moves = moving.has(e.row.id);
      out.push({ kind: 'policy_cedar_action', blocking: moves, detail: moves ? `env ${e.row.slug} · native Cedar Action::"${from}"` : `env ${e.row.slug} · native Cedar Action::"${from}" (stays on its build; update it when you promote)`, environment: envRef(e), fixable: moves && e.policiesEditable });
    }
    if (stringRe(from).test(cedar)) out.push({ kind: 'policy_cedar_string', blocking: false, detail: `env ${e.row.slug} · native Cedar compares a string to "${from}"; check it by hand`, environment: envRef(e), fixable: false });
    const w = writesOf(e.row);
    if (w.tools?.includes(from)) out.push({ kind: 'write_allowlist', blocking: true, detail: `env ${e.row.slug} · write allow-list`, environment: envRef(e), fixable: e.writesEditable });
  }
  if (stringRe(from).test(i.org.policies.cedar ?? '')) out.push({ kind: 'policy_cedar_string', blocking: false, detail: `org policies · native Cedar compares a string to "${from}"; check it by hand`, environment: null, fixable: false });
  for (const k of i.killSwitches) {
    if (k.scope !== 'tool') continue;
    const t = killSwitchTool(k.target, i.server.slug);
    if (t?.tool !== from) continue;
    const env = i.environments.find((e) => e.row.slug === t.env);
    out.push({ kind: 'kill_switch', blocking: true, detail: `kill switch ${k.target} (${k.kind})`, environment: env ? envRef(env) : null, fixable: true });
  }
  if (pinnedOf(i.server).includes(from)) out.push({ kind: 'exposure_pinned', blocking: false, detail: 'pinned tools of the server (update them in the server settings)', environment: null, fixable: false });
  for (const [name, tools] of Object.entries(i.profiles)) if (tools.includes(from)) out.push({ kind: 'overlay_profile', blocking: false, detail: `overlay profile ${name}`, environment: null, fixable: true });
  return out;
}

const RISK_FIELDS = ['readOnly', 'write', 'destructive', 'idempotent', 'openWorld'] as const;

function riskEffects(field: (typeof RISK_FIELDS)[number], to: boolean): string[] {
  if (field === 'write' && !to) return ['No longer a write tool: write confirmation, dry runs and "writes off" no longer apply to it', 'Policies on write tools (e.g. resource.write) stop matching it'];
  if (field === 'write' && to) return ['Becomes a write tool: environments with writes off refuse it; prod asks for confirmation'];
  if (field === 'readOnly' && to) return ['Marked read-only: agents and clients may call it without asking'];
  if (field === 'readOnly' && !to) return ['No longer read-only'];
  if (field === 'destructive') return [to ? 'Marked destructive: policies on resource.destructive start matching it' : 'No longer destructive: policies on resource.destructive stop matching it'];
  if (field === 'idempotent') return [to ? 'Marked idempotent: retries are allowed' : 'No longer idempotent: it is not retried'];
  return [to ? 'Marked open-world' : 'No longer open-world'];
}

export function computeImpact(i: ImpactInput, lint: { before: number; after: number }): OverlayImpact {
  const environments = i.environments.map((e) => environmentOutcome(e.row, i.pinTo));
  const moving = new Set(environments.filter((e) => e.moved).map((e) => e.id));
  const prodMoves = environments.some((e) => e.moved && e.kind === 'prod');
  const before = new Map(i.before.map((t) => [t.key, t]));

  const renames: OverlayRename[] = [];
  const riskChanges: OverlayRiskChange[] = [];
  for (const t of i.after) {
    const p = before.get(t.key);
    if (!p) continue;
    if (p.name !== t.name) renames.push({ key: t.key, from: p.name, to: t.name, references: referencesOf(p.name, t.name, i, moving) });
    for (const f of RISK_FIELDS) {
      if (p.risk[f] === t.risk[f]) continue;
      // turning a write tool into a read tool on a prod environment drops its confirmations: consent required
      const needsAck = prodMoves && ((f === 'write' && !t.risk[f]) || (f === 'readOnly' && t.risk[f] && !p.risk.readOnly && p.risk.write));
      riskChanges.push({ key: t.key, name: t.name, field: f, from: p.risk[f], to: t.risk[f], effects: riskEffects(f, t.risk[f]), acknowledgement: needsAck ? `${ACK_WRITE_OFF}:${t.key}` : null });
    }
  }
  const acknowledgements = [...new Set(riskChanges.map((r) => r.acknowledgement).filter((a): a is string => a !== null))];
  return {
    renames,
    riskChanges,
    environments,
    counts: { before: counts(i.before, lint.before), after: counts(i.after, lint.after) },
    blocking: renames.some((r) => r.references.some((x) => x.blocking)),
    acknowledgements,
    diagnostics: i.diagnostics,
  };
}

/* ------------------------------------------------------------------ fixes */

/** A shorthand rule list with `to` added next to every `from` (the old name stays: no window where neither matches). */
export function fixShorthand(rules: readonly ShorthandPolicy[], renames: ReadonlyArray<{ from: string; to: string }>): { rules: ShorthandPolicy[]; changed: string[] } {
  const changed: string[] = [];
  const add = (list: string[] | undefined, rule: string): string[] | undefined => {
    if (!list) return list;
    const out = [...list];
    for (const r of renames) {
      if (out.includes(r.from) && !out.includes(r.to)) {
        out.push(r.to);
        changed.push(`rule ${rule}: added ${r.to} next to ${r.from}`);
      }
    }
    return out;
  };
  const next = rules.map((p) => {
    const d = { ...p.deny };
    if (d.tools) d.tools = add(d.tools, p.name)!;
    if (d.sequence) {
      d.sequence = { ...d.sequence };
      if (d.sequence.first?.tools) d.sequence.first = { ...d.sequence.first, tools: add(d.sequence.first.tools, p.name)! };
      if (d.sequence.then?.tools) d.sequence.then = { ...d.sequence.then, tools: add(d.sequence.then.tools, p.name)! };
    }
    return { ...p, deny: d };
  });
  return { rules: next, changed };
}

/** Native Cedar with `Action::"from"` replaced by `Action::"to"` (the action id is the tool name). */
export function fixCedarActions(text: string, renames: ReadonlyArray<{ from: string; to: string }>): { text: string; changed: string[] } {
  let out = text;
  const changed: string[] = [];
  for (const r of renames) {
    const re = actionRe(r.from);
    if (re.test(out)) {
      out = out.replace(actionRe(r.from), `Action::"${r.to}"`);
      changed.push(`Action::"${r.from}" → Action::"${r.to}"`);
    }
  }
  return { text: out, changed };
}
