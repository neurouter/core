/**
 * Applies a parsed overlay to the tool model (backend spec §8.4). Selector resolution order:
 * `defaults` → `"*"` → `tag:<tag>` → specific keys (`operationId:`, `"<METHOD> <path>"`, `graphql:`),
 * file order within each class.
 */
import type { GraphQLSchema } from 'graphql';
import { META_TOOL_NAMES, OPS_PREFIX, type ArgTransforms, type CompositeBinding, type Diagnostic, type GraphqlBinding, type HttpBinding, type JsonSchema, type Overlay, type OverlayToolEntry, type ToolDef } from '@neurouter/shared';
import { documentWithSelection } from '../graphql/compile-graphql.js';
import { pyIdent, uniquify } from '../naming.js';
import { calledNames, libProblem, libToolRefs, reachableDefs, scriptToolRefs } from '../script/composite.js';
import { validateScript } from '../script/validate.js';
import { clone, isObj } from '../util.js';
import { cleanDescription } from '../openapi/compile-openapi.js';
import { errorRuleProblem } from '../error-body.js';
import { lintResponseEntry } from './path-lint.js';

export interface ApplyResult {
  tools: ToolDef[];
  diagnostics: Diagnostic[];
  orphanedOverlayKeys: string[];
  profiles: Record<string, string[]>;
}

export function selectorClass(selector: string): 0 | 1 | 2 {
  if (selector === '*') return 0;
  if (selector.startsWith('tag:')) return 1;
  return 2;
}

/** True when the overlay selector addresses the tool (uses the tool's source identity, not overlay renames). */
export function matchesSelector(tool: Pick<ToolDef, 'key' | 'sourceRef' | 'tags'>, selector: string, originalTags?: string[]): boolean {
  if (selector === '*') return tool.key.startsWith('composite:') ? false : true;
  if (selector.startsWith('tag:')) return (originalTags ?? tool.tags).includes(selector.slice(4));
  if (selector === tool.key) return true;
  const ref = tool.sourceRef as { operationId?: string; method?: string; path?: string; rootType?: string; field?: string };
  if (selector.startsWith('operationId:')) return ref.operationId === selector.slice('operationId:'.length);
  if (selector.startsWith('graphql:')) return `graphql:${ref.rootType}.${ref.field}` === selector;
  const m = /^([A-Za-z]+)\s+(\/.*)$/.exec(selector);
  if (m && ref.method && ref.path) return ref.method.toUpperCase() === m[1]!.toUpperCase() && ref.path === m[2];
  return false;
}

interface Ctx {
  diagnostics: Diagnostic[];
  graphqlSchema: GraphQLSchema | null;
  lineOf: (selector: string) => number | undefined;
  /** tools the overlay named (`name:`), with the selector that named them last */
  named: Map<ToolDef, string>;
}

/** Names agents already know as Neurouter's own tools: the meta-tools and the `neurouter_` ops tools. */
export function reservedToolName(name: string): boolean {
  return (META_TOOL_NAMES as readonly string[]).includes(name) || name.startsWith(OPS_PREFIX);
}

function props(tool: ToolDef): Record<string, JsonSchema> {
  const p = tool.inputSchema.properties;
  if (isObj(p)) return p as Record<string, JsonSchema>;
  tool.inputSchema.properties = {};
  return tool.inputSchema.properties as Record<string, JsonSchema>;
}

function required(tool: ToolDef): string[] {
  return Array.isArray(tool.inputSchema.required) ? (tool.inputSchema.required as string[]) : [];
}

function setRequired(tool: ToolDef, req: string[]): void {
  if (req.length) tool.inputSchema.required = [...new Set(req)];
  else delete tool.inputSchema.required;
}

function applyArgs(tool: ToolDef, selector: string, args: NonNullable<OverlayToolEntry['args']>, ctx: Ctx): void {
  const t: ArgTransforms = tool.args ?? {};
  t.renamed ??= {};
  t.hidden ??= {};
  t.defaults ??= {};
  const P = props(tool);
  const warn = (msg: string) => ctx.diagnostics.push({ severity: 'warning', code: 'overlay_unknown_arg', message: `${selector}: ${msg}`, overlayPath: `tools["${selector}"].args`, line: ctx.lineOf(selector) });
  /** visible name for an original-or-visible arg name */
  const resolve = (name: string): string | null => {
    if (name in P) return name;
    for (const [vis, orig] of Object.entries(t.renamed!)) if (orig === name && vis in P) return vis;
    return null;
  };
  const originalOf = (vis: string) => t.renamed![vis] ?? vis;

  for (const [from, to] of Object.entries(args.rename ?? {})) {
    const vis = resolve(from);
    if (!vis) {
      warn(`cannot rename unknown argument "${from}"`);
      continue;
    }
    if (to in P && to !== vis) {
      ctx.diagnostics.push({ severity: 'error', code: 'overlay_arg_collision', message: `${selector}: renaming "${from}" to "${to}" collides with an existing argument`, line: ctx.lineOf(selector) });
      continue;
    }
    const orig = originalOf(vis);
    P[to] = P[vis]!;
    if (to !== vis) delete P[vis];
    delete t.renamed![vis];
    if (to !== orig) t.renamed![to] = orig;
    setRequired(tool, required(tool).map((r) => (r === vis ? to : r)));
    if (vis in t.defaults!) {
      t.defaults![to] = t.defaults![vis];
      delete t.defaults![vis];
    }
  }

  const hideSet = new Set<string>();
  for (const h of args.hide ?? []) {
    const vis = resolve(h);
    if (!vis) warn(`cannot hide unknown argument "${h}"`);
    else hideSet.add(vis);
  }
  const defaults: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args.defaults ?? {})) {
    const vis = resolve(k);
    if (!vis) warn(`default for unknown argument "${k}"`);
    else defaults[vis] = v;
  }
  for (const vis of hideSet) {
    const schemaDefault = (P[vis] as JsonSchema | undefined)?.default;
    const value = vis in defaults ? defaults[vis] : schemaDefault;
    if (required(tool).includes(vis) && value === undefined) {
      ctx.diagnostics.push({ severity: 'error', code: 'overlay_hides_required_arg', message: `${selector}: "${vis}" is required and has no default, so it cannot be hidden`, overlayPath: `tools["${selector}"].args.hide`, line: ctx.lineOf(selector) });
      continue;
    }
    const orig = originalOf(vis);
    if (value !== undefined) t.hidden![orig] = value;
    delete P[vis];
    delete t.renamed![vis];
    delete t.defaults![vis];
    setRequired(tool, required(tool).filter((r) => r !== vis));
  }
  for (const [vis, value] of Object.entries(defaults)) {
    if (hideSet.has(vis)) continue;
    P[vis] = { ...P[vis], default: value };
    t.defaults![vis] = value;
    setRequired(tool, required(tool).filter((r) => r !== vis));
  }
  for (const [k, d] of Object.entries(args.describe ?? {})) {
    const vis = resolve(k);
    if (!vis) warn(`description for unknown argument "${k}"`);
    else P[vis] = { ...P[vis], description: d };
  }
  for (const [k, values] of Object.entries(args.enum ?? {})) {
    const vis = resolve(k);
    if (!vis) warn(`enum for unknown argument "${k}"`);
    else P[vis] = { ...P[vis], enum: values };
  }
  for (const k of args.required ?? []) {
    const vis = resolve(k);
    if (!vis) warn(`cannot require unknown argument "${k}"`);
    else setRequired(tool, [...required(tool), vis]);
  }
  for (const key of ['renamed', 'hidden', 'defaults'] as const) if (Object.keys(t[key]!).length === 0) delete t[key];
  if (Object.keys(t).length) tool.args = t;
  else delete tool.args;
}

function applyEntry(tool: ToolDef, selector: string, e: OverlayToolEntry, ctx: Ctx): void {
  if (e.name !== undefined) {
    tool.name = e.name;
    ctx.named.set(tool, selector);
  }
  if (e.title !== undefined) tool.title = e.title;
  if (e.description !== undefined) tool.description = cleanDescription(undefined, e.description, tool.description).text;
  if (e.hidden !== undefined) tool.hidden = e.hidden;
  if (e.pinned !== undefined) tool.pinned = e.pinned;
  if (e.deprecated !== undefined) tool.deprecated = e.deprecated;
  if (e.risk) {
    Object.assign(tool.risk, e.risk);
    if (e.risk.readOnly !== undefined && e.risk.write === undefined) tool.risk.write = !e.risk.readOnly;
    if (e.risk.write !== undefined && e.risk.readOnly === undefined) tool.risk.readOnly = !e.risk.write;
  }
  if (e.tags) tool.tags = [...new Set([...tool.tags, ...e.tags])];
  if (e.args) applyArgs(tool, selector, e.args, ctx);
  if (e.response) {
    const { error, ...shaping } = e.response;
    if (Object.keys(shaping).length || error === undefined) {
      // exclude and redact only ever remove more: they add up across the selectors that match (a specific entry's
      // exclude does not bring back what "*" excluded); include, flatten and the limits are overridden
      const prev = tool.shaping ?? {};
      const union = (a?: string[], b?: string[]) => (a?.length || b?.length ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);
      const exclude = union(prev.exclude, shaping.exclude);
      const redact = union(prev.redact, shaping.redact);
      tool.shaping = { ...prev, ...shaping, ...(exclude ? { exclude } : {}), ...(redact ? { redact } : {}) };
    }
    if (error !== undefined) applyErrorRule(tool, selector, error, ctx);
  }
  if (e.examples) tool.examples = e.examples.map((x) => ({ ...(x.title ? { title: x.title } : {}), arguments: x.arguments, source: 'overlay' as const }));
  if (e.idempotencyHeader && tool.binding.type === 'http') (tool.binding as HttpBinding).idempotencyHeader = e.idempotencyHeader;
  if (e.readBack) tool.readBack = typeof e.readBack === 'string' ? { tool: e.readBack } : { tool: e.readBack.tool, ...(e.readBack.label?.length ? { label: e.readBack.label } : {}) };
  if (e.graphql?.selection) {
    if (tool.binding.type !== 'graphql' || !ctx.graphqlSchema) {
      ctx.diagnostics.push({ severity: 'warning', code: 'overlay_graphql_selection', message: `${selector}: graphql.selection applies only to GraphQL tools`, line: ctx.lineOf(selector) });
    } else {
      const doc = documentWithSelection(ctx.graphqlSchema, tool.binding as GraphqlBinding, tool.name, e.graphql.selection);
      if (doc) (tool.binding as GraphqlBinding).document = doc;
    }
  }
  if (!tool.overlayApplied.includes(selector)) tool.overlayApplied.push(selector);
}

/** `response.error`: the rule for errors in 2xx bodies (`false` drops a detected one). HTTP tools only. */
function applyErrorRule(tool: ToolDef, selector: string, error: NonNullable<NonNullable<OverlayToolEntry['response']>['error']>, ctx: Ctx): void {
  const overlayPath = `tools["${selector}"].response.error`;
  if (tool.binding.type !== 'http') {
    ctx.diagnostics.push({ severity: 'warning', code: 'overlay_error_rule', message: `${selector}: response.error applies only to HTTP tools`, overlayPath, line: ctx.lineOf(selector) });
    return;
  }
  const b = tool.binding as HttpBinding;
  if (error === false) {
    delete b.errorBody;
    return;
  }
  const problem = errorRuleProblem(error);
  if (problem) {
    ctx.diagnostics.push({ severity: 'error', code: 'overlay_error_rule', message: `${selector}: response.error ${problem}`, overlayPath, line: ctx.lineOf(selector) });
    return;
  }
  b.errorBody = { when: error.when, ...(error.code ? { code: error.code } : {}), ...(error.message ? { message: error.message } : {}), ...(error.status ? { status: error.status } : {}), source: 'overlay' };
}

/** Spec examples use pre-overlay argument names; map them to the agent-visible names. */
function remapSpecExamples(tool: ToolDef): void {
  if (!tool.args) return;
  const toVisible = new Map<string, string>();
  for (const [vis, orig] of Object.entries(tool.args.renamed ?? {})) toVisible.set(orig, vis);
  const hidden = new Set(Object.keys(tool.args.hidden ?? {}));
  tool.examples = tool.examples.map((ex) => {
    if (ex.source === 'overlay') return ex;
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(ex.arguments)) {
      if (hidden.has(k)) continue;
      args[toVisible.get(k) ?? k] = v;
    }
    return { ...ex, arguments: args };
  });
}

export function compositeTool(name: string, c: NonNullable<Overlay['composites']>[string], namespace: string, lib?: string): ToolDef {
  const schema: JsonSchema = { type: 'object', properties: {}, ...clone(c.inputSchema), additionalProperties: false };
  const binding: CompositeBinding = { type: 'composite', script: c.script, namespace, ...(c.calls?.length ? { calls: [...new Set(c.calls)] } : {}), ...(lib?.trim() ? { lib } : {}) };
  const words = name.split('_').join(' ');
  return {
    name,
    pyName: '',
    title: c.title ?? words.charAt(0).toUpperCase() + words.slice(1),
    description: cleanDescription(undefined, c.description, name).text,
    kind: 'composite',
    inputSchema: schema,
    binding,
    risk: { readOnly: !c.write, destructive: false, idempotent: false, openWorld: true, write: c.write },
    tags: c.tags ?? [],
    hidden: false,
    pinned: c.pinned ?? false,
    deprecated: false,
    examples: [],
    pySignature: '',
    sourceRef: { pointer: `/composites/${name}` },
    overlayApplied: [`composite:${name}`],
    key: `composite:${name}`,
    defHash: '',
  };
}

export function applyOverlay(baseTools: ToolDef[], overlay: Overlay | null, opts: { namespace: string; graphqlSchema: GraphQLSchema | null; lineOf?: (selector: string) => number | undefined }): ApplyResult {
  const diagnostics: Diagnostic[] = [];
  const ctx: Ctx = { diagnostics, graphqlSchema: opts.graphqlSchema, lineOf: opts.lineOf ?? (() => undefined), named: new Map() };
  const tools = baseTools.map((t) => clone(t));
  if (!overlay) return { tools, diagnostics, orphanedOverlayKeys: [], profiles: {} };
  const originalTags = tools.map((t) => [...t.tags]);
  if (overlay.defaults?.hidden !== undefined) for (const t of tools) t.hidden = overlay.defaults.hidden;

  const entries = Object.entries(overlay.tools ?? {});
  const ordered = [0, 1, 2].flatMap((cls) => entries.filter(([sel]) => selectorClass(sel) === cls));
  const orphaned: string[] = [];
  const selected: Array<[string, NonNullable<OverlayToolEntry['response']>, ToolDef[]]> = [];
  for (const [sel, entry] of ordered) {
    const hits: ToolDef[] = [];
    tools.forEach((t, i) => {
      if (matchesSelector(t, sel, originalTags[i])) {
        applyEntry(t, sel, entry, ctx);
        hits.push(t);
      }
    });
    if (hits.length === 0 && sel !== '*') orphaned.push(sel);
    if (entry.response && hits.length) selected.push([sel, entry.response, hits]);
  }
  // response paths that can match nothing the tools return, and strict without include: warnings
  for (const [sel, r, hits] of selected) diagnostics.push(...lintResponseEntry(sel, r, hits, ctx.lineOf, ctx.graphqlSchema));
  for (const t of tools) remapSpecExamples(t);
  for (const [name, c] of Object.entries(overlay.composites ?? {})) tools.push(compositeTool(name, c, opts.namespace, overlay.lib));

  // a name the overlay gives must be free: not a Neurouter tool's, not another tool's (the spec's own clashes are
  // suffixed with a warning, as the compiler always did; one the overlay makes is an error, so it never publishes)
  for (const [t, sel] of ctx.named) {
    if (reservedToolName(t.name)) diagnostics.push({ severity: 'error', code: 'overlay_name_reserved', message: `${sel}: "${t.name}" is reserved for Neurouter's own tools (search_tools, call_tool, run_script, neurouter_*); pick another name`, overlayPath: `tools["${sel}"].name`, line: ctx.lineOf(sel) });
  }
  for (const [name, c] of Object.entries(overlay.composites ?? {})) {
    if (reservedToolName(name)) diagnostics.push({ severity: 'error', code: 'overlay_name_reserved', message: `composites.${name}: "${name}" is reserved for Neurouter's own tools; pick another name`, overlayPath: `composites.${name}` });
    void c;
  }
  const byName = new Map<string, ToolDef[]>();
  for (const t of tools) byName.set(t.name, [...(byName.get(t.name) ?? []), t]);
  for (const [name, group] of byName) {
    if (group.length < 2) continue;
    const mine = group.filter((t) => ctx.named.has(t) || t.kind === 'composite');
    if (!mine.length) continue;
    const sel = ctx.named.get(mine[0]!);
    const others = group.filter((t) => t !== mine[0]).map((t) => (t.kind === 'composite' ? `composite ${t.name}` : t.key));
    diagnostics.push({ severity: 'error', code: 'overlay_name_collision', message: `${sel ?? `composites.${name}`}: "${name}" is already the name of ${others.join(', ')}; tool names must be unique`, overlayPath: sel ? `tools["${sel}"].name` : `composites.${name}`, ...(sel ? { line: ctx.lineOf(sel) } : {}) });
  }
  // names may collide after renames
  const { names, collided } = uniquify(tools.map((t) => t.name));
  for (const i of collided) {
    diagnostics.push({ severity: 'warning', code: 'name_collision', message: `Tool name "${tools[i]!.name}" is used more than once after the overlay; renamed to "${names[i]}"` });
    tools[i]!.name = names[i]!;
  }
  compositeChecks(tools, overlay, opts.namespace, diagnostics);
  const profiles: Record<string, string[]> = {};
  const known = new Set(tools.map((t) => t.name));
  for (const [p, def] of Object.entries(overlay.profiles ?? {})) {
    profiles[p] = def.tools;
    for (const n of def.tools) if (!known.has(n)) diagnostics.push({ severity: 'warning', code: 'profile_unknown_tool', message: `profile "${p}" lists unknown tool "${n}"`, overlayPath: `profiles.${p}.tools` });
  }
  // readBack must name a visible read tool whose required arguments the write has
  for (const t of tools) {
    if (!t.readBack) continue;
    const r = tools.find((x) => x.name === t.readBack!.tool);
    const req = r && Array.isArray(r.inputSchema.required) ? (r.inputSchema.required as string[]) : [];
    const have = new Set(Object.keys((t.inputSchema.properties as object | undefined) ?? {}));
    const problem = !t.risk.write ? 'is only used on write tools' : !r ? `names unknown tool "${t.readBack.tool}"` : r.risk.write ? `"${r.name}" is not a read` : req.some((a) => !have.has(a)) ? `"${r.name}" needs ${req.filter((a) => !have.has(a)).join(', ')}, which ${t.name} does not have` : null;
    if (problem) {
      diagnostics.push({ severity: 'warning', code: 'overlay_read_back', message: `${t.name}: readBack ${problem}; ignored`, overlayPath: `tools.readBack` });
      delete t.readBack;
    }
  }
  for (const o of orphaned) diagnostics.push({ severity: 'warning', code: 'overlay_orphaned', message: `Overlay key "${o}" matches no operation`, overlayPath: `tools["${o}"]`, line: ctx.lineOf(o) });
  return { tools, diagnostics, orphanedOverlayKeys: orphaned, profiles };
}

/**
 * Composite checks (docs/overlays.md, "Composites"): the shared `lib` must pass the script rules (an error: it would
 * fail every composite run); each name in `calls` must be a tool of the server that is not a composite, and a write
 * tool only on a `write: true` composite (errors); a script that names a function its `calls` does not list, a hidden
 * tool without listing it, or no tool at all is warned about (the run would refuse that call). Script rule violations
 * in a composite's own script are warnings (they were not checked before; the run refuses the script).
 */
function compositeChecks(tools: ToolDef[], overlay: Overlay, ns: string, diagnostics: Diagnostic[]): void {
  const composites = Object.entries(overlay.composites ?? {});
  // the contract-1 rules (no getattr/hasattr): a composite runs under the caller's contract, which may be either
  const rules = { namespaces: [ns, 'ops'], maxErrors: 5 };
  if (overlay.lib !== undefined && overlay.lib.trim()) {
    const v = validateScript(overlay.lib, rules);
    if (!v.ok) for (const e of v.errors) diagnostics.push({ severity: 'error', code: 'overlay_lib_invalid', message: `lib line ${e.line}: ${e.message}. ${e.hint}`, overlayPath: 'lib' });
    const p = libProblem(overlay.lib);
    if (p) diagnostics.push({ severity: 'error', code: 'overlay_lib_invalid', message: `lib line ${p.line}: ${p.message}`, overlayPath: 'lib' });
    if (!composites.length) diagnostics.push({ severity: 'warning', code: 'overlay_lib_unused', message: 'lib is set but the overlay has no composites; only composite scripts use it', overlayPath: 'lib' });
  }
  const byName = new Map(tools.map((t) => [t.name, t]));
  // the script's function name of a tool: finalize sets pyName to `<ns>.${pyIdent(name)}` from these final names
  const byFn = new Map(tools.filter((t) => t.kind !== 'composite').map((t) => [pyIdent(t.name), t]));
  const lib = overlay.lib?.trim() ? libToolRefs(overlay.lib, ns) : null;
  for (const [name, c] of composites) {
    const path = `composites.${name}`;
    const v = validateScript(c.script, rules);
    if (!v.ok) for (const e of v.errors.slice(0, 3)) diagnostics.push({ severity: 'warning', code: 'overlay_composite_script', message: `${path}: script line ${e.line}: ${e.message}. ${e.hint}`, overlayPath: `${path}.script` });
    for (const n of c.calls ?? []) {
      const t = byName.get(n);
      const problem = n === name ? 'lists the composite itself' : !t ? `lists unknown tool "${n}"` : t.kind === 'composite' ? `lists the composite "${n}" (a composite script calls API tools only)` : t.risk.write && !c.write ? `lists the write tool "${n}", but the composite is not a write (set write: true)` : null;
      if (problem) diagnostics.push({ severity: 'error', code: 'overlay_composite_calls', message: `${path}: calls ${problem}`, overlayPath: `${path}.calls` });
    }
    // the script's own calls, then the lib's that this script reaches (its top-level code and the functions it calls)
    const viaLib = lib ? [...lib.always, ...reachableDefs(calledNames(c.script), lib.defs).flatMap((d) => lib.defs.get(d)!.refs)] : [];
    const refs: Array<[string, string]> = [...scriptToolRefs(c.script, ns).map((f) => [f, 'the script'] as [string, string]), ...[...new Set(viaLib)].map((f) => [f, 'the lib'] as [string, string])];
    const seen = new Set<string>();
    for (const [fn, who] of refs) {
      if (seen.has(fn)) continue;
      seen.add(fn);
      const t = byFn.get(fn);
      if (!t) {
        diagnostics.push({ severity: 'warning', code: 'overlay_composite_unknown_call', message: `${path}: ${who} calls ${ns}.${fn}, which is not a tool of this server`, overlayPath: who === 'the lib' ? 'lib' : `${path}.script` });
        continue;
      }
      if (c.calls && !c.calls.includes(t.name)) diagnostics.push({ severity: 'warning', code: 'overlay_composite_unlisted_call', message: `${path}: ${who} calls ${ns}.${fn}, but calls does not list "${t.name}"${t.hidden ? ' (a hidden tool: the call will fail)' : ''}`, overlayPath: `${path}.calls` });
      else if (!c.calls && t.hidden) diagnostics.push({ severity: 'warning', code: 'overlay_composite_unlisted_call', message: `${path}: ${who} calls ${ns}.${fn}, a hidden tool; list "${t.name}" in calls or the call will fail`, overlayPath: `${path}.calls` });
    }
  }
}

