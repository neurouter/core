/**
 * Pure helpers of the overlay editor (console overlay editing spec §7): tri-state risk flags, the arguments table,
 * name checks, draft badges, YAML diagnostics → editor ranges and the "export draft" patch. No React here, so the
 * rules are unit-tested on their own.
 */
import { META_TOOL_NAMES, OPS_PREFIX, type Diagnostic, type OverlayChange, type OverlayToolEntry, type ToolDetail } from '@/contract';

/* ------------------------------------------------------------------ risk */

export const RISK_FIELDS = ['readOnly', 'write', 'destructive', 'idempotent', 'openWorld'] as const;
export type RiskField = (typeof RISK_FIELDS)[number];
export type TriState = 'spec' | 'on' | 'off';
export type OverlayRiskValue = NonNullable<OverlayToolEntry['risk']>;

export const RISK_LABEL: Record<RiskField, string> = { readOnly: 'Read-only', write: 'Write', destructive: 'Destructive', idempotent: 'Idempotent', openWorld: 'Open world' };

/** A flag's control state: `spec` when the overlay leaves it to the spec, else the override. */
export function riskState(risk: OverlayRiskValue | undefined, field: RiskField): TriState {
  const v = risk?.[field];
  return v === undefined ? 'spec' : v ? 'on' : 'off';
}

/**
 * The overlay's `risk` object after one control changes (undefined: nothing left to override, unset the field).
 * The compiler couples read-only and write (setting one alone sets the other to its opposite, apply.ts); the form
 * shows that rather than writing both.
 */
export function nextRisk(risk: OverlayRiskValue | undefined, field: RiskField, state: TriState): OverlayRiskValue | undefined {
  const out: OverlayRiskValue = { ...(risk ?? {}) };
  if (state === 'spec') delete out[field];
  else out[field] = state === 'on';
  return Object.keys(out).length ? out : undefined;
}

/** The value agents get for a flag: the override, else the coupled override, else the spec's (the tool's current risk). */
export function effectiveRisk(risk: OverlayRiskValue | undefined, spec: ToolDetail['risk']): ToolDetail['risk'] {
  const out = { ...spec, ...(risk ?? {}) };
  if (risk?.readOnly !== undefined && risk.write === undefined) out.write = !risk.readOnly;
  if (risk?.write !== undefined && risk.readOnly === undefined) out.readOnly = !risk.write;
  return out;
}

/** The coupling note under a flag (null when the flag stands alone). */
export function couplingNote(risk: OverlayRiskValue | undefined, field: RiskField): string | null {
  if (field === 'readOnly' && risk?.readOnly !== undefined && risk.write === undefined) return `Read-only ${risk.readOnly ? 'on' : 'off'} also sets write = ${risk.readOnly ? 'off' : 'on'}`;
  if (field === 'write' && risk?.write !== undefined && risk.readOnly === undefined) return `Write ${risk.write ? 'on' : 'off'} also sets read-only = ${risk.write ? 'off' : 'on'}`;
  return null;
}

/* ------------------------------------------------------------------ arguments */

type Schema = { type?: string | string[]; description?: string; default?: unknown; enum?: unknown[] };
export interface ArgRow {
  /** The argument's name in the spec (what the overlay's `args` keys address). */
  name: string;
  /** Agent-visible name after a rename (= name when not renamed). */
  visible: string;
  type: string;
  description: string;
  required: boolean;
  hidden: boolean;
  default: unknown;
  enum: unknown[] | undefined;
}

/**
 * The tool's arguments as the spec names them: visible properties of the input schema (renamed ones mapped back to
 * their spec name through `args.rename`), then the arguments the overlay hides.
 */
export function argRows(tool: Pick<ToolDetail, 'inputSchema'>, args: OverlayToolEntry['args'] = {}): ArgRow[] {
  const props = ((tool.inputSchema as { properties?: Record<string, Schema> }).properties ?? {}) as Record<string, Schema>;
  const req = new Set(Array.isArray((tool.inputSchema as { required?: unknown }).required) ? ((tool.inputSchema as { required: string[] }).required) : []);
  const renamed = args.rename ?? {};
  const specOf = new Map(Object.entries(renamed).map(([from, to]) => [to, from]));
  const hide = new Set(args.hide ?? []);
  const rows: ArgRow[] = Object.entries(props).map(([vis, s]) => {
    const name = specOf.get(vis) ?? vis;
    return { name, visible: vis, type: Array.isArray(s.type) ? s.type.join(' | ') : (s.type ?? 'any'), description: s.description ?? '', required: req.has(vis) || (args.required ?? []).includes(name), hidden: hide.has(name), default: args.defaults?.[name] ?? s.default, enum: args.enum?.[name] ?? s.enum };
  });
  for (const h of hide) if (!rows.some((r) => r.name === h)) rows.push({ name: h, visible: renamed[h] ?? h, type: 'any', description: args.describe?.[h] ?? '', required: false, hidden: true, default: args.defaults?.[h], enum: args.enum?.[h] });
  return rows;
}

/** Why an argument cannot be hidden (null: it can). Mirrors the compiler's `overlay_hides_required_arg`. */
export function hideBlockedReason(row: Pick<ArgRow, 'required' | 'default'>): string | null {
  return row.required && row.default === undefined ? 'Required with no default: set a default first, then it can be hidden' : null;
}

/** A default typed in the form, parsed for the argument's schema type (strings stay strings). */
export function parseDefault(text: string, type: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (type === 'string') return { ok: true, value: text };
  try {
    const v = JSON.parse(text) as unknown;
    if ((type === 'integer' && !Number.isInteger(v)) || (type === 'number' && typeof v !== 'number')) return { ok: false, error: `Enter a ${type}` };
    if (type === 'boolean' && typeof v !== 'boolean') return { ok: false, error: 'Enter true or false' };
    if (type === 'array' && !Array.isArray(v)) return { ok: false, error: 'Enter a JSON array' };
    if (type === 'object' && (!v || typeof v !== 'object' || Array.isArray(v))) return { ok: false, error: 'Enter a JSON object' };
    return { ok: true, value: v };
  } catch {
    return { ok: false, error: 'Enter a JSON value' };
  }
}

/** The overlay's `args` after one change, with empty maps pruned (undefined: unset the field). */
export function pruneArgs(a: OverlayToolEntry['args']): OverlayToolEntry['args'] | undefined {
  if (!a) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) {
    if (v === undefined) continue;
    if (Array.isArray(v) ? v.length : Object.keys(v as object).length) out[k] = v;
  }
  return Object.keys(out).length ? (out as OverlayToolEntry['args']) : undefined;
}

export function withKey<T>(m: Record<string, T> | undefined, k: string, v: T | undefined): Record<string, T> {
  const out = { ...(m ?? {}) };
  if (v === undefined) delete out[k];
  else out[k] = v;
  return out;
}

/* ------------------------------------------------------------------ response */

export type OverlayResponseValue = NonNullable<OverlayToolEntry['response']>;

/**
 * What is wrong with a response path (null: fine). Mirrors the compiler's path syntax: `a.b`, `a[]` (every item),
 * `[].x`, `a[].b[].c`; no filters, no wildcards, no indexes.
 */
export function responsePathProblem(p: string): string | null {
  const t = p.trim();
  if (!t) return 'Enter a path';
  if (!/^(\[\]|[^.[\]\s]+)(\[\]|\.[^.[\]\s]+)*$/.test(t)) return 'Use dot paths like address.city, [] for every item (items[].id); no indexes or wildcards';
  return null;
}

/** The overlay's `response` after one change: empty lists and maps dropped (undefined: unset the field). */
export function pruneResponse(r: OverlayResponseValue): OverlayResponseValue | undefined {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === undefined || (Array.isArray(v) && !v.length) || (k === 'flatten' && v && typeof v === 'object' && !Object.keys(v).length)) continue;
    out[k] = v;
  }
  // strict is kept without this entry's include: the include may come from a broader selector ("*", tag:)
  if (out.strict === false) delete out.strict;
  return Object.keys(out).length ? (out as OverlayResponseValue) : undefined;
}

/**
 * The response's top-level fields (per item on lists), from the output schema: an array, or the MCP wrapper of one
 * (`{items: [...]}`, `x-neurouter-wrapped`), reads its items. A plain key on a list applies to each item.
 */
export function responseFieldsOf(t: Pick<ToolDetail, 'outputSchema'>): { list: boolean; fields: { path: string; type: string }[] } {
  type S = { type?: string; items?: S; properties?: Record<string, S>; 'x-neurouter-wrapped'?: string };
  let s = t.outputSchema as S | null;
  const w = s?.['x-neurouter-wrapped'];
  if (s && typeof w === 'string' && s.properties?.[w]) s = s.properties[w]!;
  const list = s?.type === 'array';
  const props = list ? s?.items?.properties : s?.properties;
  return { list, fields: Object.entries(props ?? {}).map(([path, v]) => ({ path, type: v.type ?? 'object' })) };
}

/** Whether a field is in `include`, as `id` or (lists) `[].id`. */
export function includesField(include: readonly string[], path: string, list: boolean): boolean {
  return include.includes(path) || (list && include.includes(`[].${path}`));
}

/** Draft warnings about this tool's response (path lint, strict without include), by the selector's overlay path. */
export function responseDiagnostics(diagnostics: readonly Diagnostic[], key: string): Diagnostic[] {
  const prefix = `tools["${key}"].response`;
  return diagnostics.filter((d) => d.overlayPath?.startsWith(prefix));
}

/* ------------------------------------------------------------------ names */

export const isReservedName = (n: string) => (META_TOOL_NAMES as readonly string[]).includes(n) || n.startsWith(OPS_PREFIX);

/** What is wrong with a new tool name (null: fine). `others`: names of the other tools of the server. */
export function nameProblem(v: string, others: readonly string[]): string | null {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(v)) return 'Use snake_case: lowercase letters, digits and underscores';
  if (isReservedName(v)) return `${v} is reserved for Neurouter's own tools`;
  if (others.includes(v)) return `${v} is already used by another tool`;
  return null;
}

/* ------------------------------------------------------------------ inherited rules, badges */

/** Non-specific overlay rules that apply to the tool (`*`, `tag:x`, `defaults.hidden`). */
export function inheritedRules(tool: Pick<ToolDetail, 'overlayApplied' | 'key'>, yaml: string | undefined): string[] {
  const out = tool.overlayApplied.filter((s) => s === '*' || s.startsWith('tag:'));
  if (yaml && /^defaults:\s*\n\s+hidden:\s*true/m.test(yaml)) out.unshift('defaults.hidden');
  return out;
}

export interface DraftBadges {
  renamed: boolean;
  hidden: boolean | null;
  risk: boolean;
}

/** What the draft changes on one tool (by its key), for the tool list badges and the "changed in draft" filter. */
export function draftBadges(changes: readonly OverlayChange[], key: string): DraftBadges | null {
  const mine = changes.filter((c) => c.kind === 'tool' && c.target === key);
  if (!mine.length) return null;
  const hidden = mine.find((c) => c.field === 'hidden');
  return { renamed: mine.some((c) => c.field === 'name'), hidden: hidden ? Boolean(hidden.after) : null, risk: mine.some((c) => c.field === 'risk' || c.field?.startsWith('risk.')) };
}

/* ------------------------------------------------------------------ YAML helpers */

/** The YAML block of one selector (`  "operationId:x":` and its indented lines). */
export function yamlBlock(yaml: string, key: string): string {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => l.trim() === `${JSON.stringify(key)}:` || l.trim() === `${key}:` || l.trim() === `'${key}':`);
  if (start < 0) return '';
  const indent = /^ */.exec(lines[start]!)![0].length;
  const out = [lines[start]!];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() === '' || /^ */.exec(l)![0].length > indent) out.push(l);
    else break;
  }
  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  return out.join('\n');
}

/** A YAML patch of just the selectors the draft changes (Export draft → "Copy patch"). */
export function changedSelectorsPatch(yaml: string, changes: readonly OverlayChange[]): string {
  const keys = [...new Set(changes.filter((c) => c.kind === 'tool').map((c) => c.target))];
  const blocks = keys.map((k) => yamlBlock(yaml, k) || `  ${JSON.stringify(k)}: {}  # removed in the draft`);
  const other = changes.filter((c) => c.kind !== 'tool').map((c) => (c.kind === 'lib' ? `# lib (shared code): ${c.change}` : `# ${c.kind} ${c.target}: ${c.change}`));
  return ['overlay: 1', ...(blocks.length ? ['tools:', ...blocks] : []), ...other].join('\n') + '\n';
}

/** Offset range of a diagnostic in `doc` (1-based line/col; the rest of the line from `col`; a diagnostic without a line marks line 1). */
export function diagnosticRange(doc: string, d: Pick<Diagnostic, 'line' | 'col'>): { from: number; to: number; line: number } {
  const lines = doc.split('\n');
  const line = Math.min(Math.max(1, d.line ?? 1), lines.length);
  let start = 0;
  for (let i = 0; i < line - 1; i++) start += lines[i]!.length + 1;
  const text = lines[line - 1] ?? '';
  const col = Math.min(Math.max(1, d.col ?? 1), text.length + 1);
  const from = start + col - 1;
  const to = Math.max(from + 1, start + text.length);
  return { from: Math.min(from, doc.length), to: Math.min(to, doc.length), line };
}

/** The first sentence of a description (search preview's default query). */
export function firstSentence(s: string): string {
  const t = s.trim().split(/(?<=[.!?])\s/)[0] ?? '';
  return t.replace(/[.!?]$/, '').slice(0, 200);
}

/** Three-way conflict lines: what each side has where they differ from the published YAML. */
export function conflictSummary(published: string, mine: string, theirs: string): { mineChanged: boolean; theirsChanged: boolean; same: boolean } {
  return { mineChanged: mine !== published, theirsChanged: theirs !== published, same: mine === theirs };
}
