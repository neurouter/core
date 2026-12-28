/**
 * Classifying an MCP upstream's tool changes between two builds (docs/mcp-upstreams.md, "Sync and review"):
 * additive and neutral changes may follow automatically on dev, qa and mock; anything else waits for a person.
 * Risk lowered and suspicious descriptions always need a person, whatever the server's `accept` setting says.
 */
import type { McpBinding, ToolDef } from '@neurouter/shared';

export type McpChangeClass = 'additive' | 'neutral' | 'needs_review';

export interface McpToolChange {
  /** upstream tool name */
  tool: string;
  class: McpChangeClass;
  kinds: string[];
  personRequired: boolean;
}

export interface McpDrift {
  tool: string;
  kind: 'risk_raised' | 'schema_changed' | 'description_changed' | 'removed' | 'added';
}

function mcpTools(tools: ToolDef[]): Map<string, McpBinding> {
  const m = new Map<string, McpBinding>();
  for (const t of tools) if (t.binding.type === 'mcp') m.set(t.binding.toolName, t.binding);
  return m;
}

/** The changes from `prev` to `next` (tools of two builds), one per upstream tool that changed. */
export function classifyMcpChanges(prev: ToolDef[], next: ToolDef[]): McpToolChange[] {
  const a = mcpTools(prev);
  const b = mcpTools(next);
  const out: McpToolChange[] = [];
  for (const [name, nb] of b) {
    const pb = a.get(name);
    if (!pb) {
      const suspicious = !!nb.upstream.suspicious?.length;
      out.push({ tool: name, class: suspicious ? 'needs_review' : 'additive', kinds: suspicious ? ['added', 'description_suspicious'] : ['added'], personRequired: suspicious });
      continue;
    }
    const p = pb.upstream;
    const n = nb.upstream;
    if (p.hash === n.hash) continue;
    const review: string[] = [];
    const additive: string[] = [];
    const neutral: string[] = [];
    let person = false;
    if ((p.risk.write && !n.risk.write) || (p.risk.destructive && !n.risk.destructive)) {
      review.push('risk_lowered');
      person = true;
    }
    if ((!p.risk.write && n.risk.write) || (!p.risk.destructive && n.risk.destructive)) review.push('risk_raised');
    if (!!p.riskNote !== !!n.riskNote) review.push('trust_result_changed');
    if (p.descriptionHash !== n.descriptionHash) review.push('description_changed');
    if (n.suspicious?.length && JSON.stringify(n.suspicious) !== JSON.stringify(p.suspicious ?? [])) {
      review.push('description_suspicious');
      person = true;
    }
    if (p.headers.join('\n') !== n.headers.join('\n')) review.push('header_changed');
    const pr = new Set(p.required);
    const nr = new Set(n.required);
    if ([...nr].some((r) => !pr.has(r))) review.push('required_added');
    if ([...pr].some((r) => !nr.has(r))) review.push('required_removed');
    for (const [arg, type] of Object.entries(p.argTypes)) {
      const t = n.argTypes[arg];
      if (t === undefined) review.push(`argument_removed:${arg}`);
      else if (t !== type && type !== 'any') review.push(`type_changed:${arg}`);
    }
    for (const arg of Object.keys(n.argTypes)) if (!(arg in p.argTypes) && !nr.has(arg)) additive.push(`argument_added:${arg}`);
    if (!p.outputSchemaPresent && n.outputSchemaPresent) neutral.push('output_schema_added');
    if (p.outputSchemaPresent && !n.outputSchemaPresent) neutral.push('output_schema_removed');
    if (!review.length && !additive.length && p.inputSchemaHash !== n.inputSchemaHash) neutral.push('schema_detail_changed');
    if (!review.length && !additive.length && !neutral.length) neutral.push('metadata_changed');
    const cls: McpChangeClass = review.length ? 'needs_review' : additive.length ? 'additive' : 'neutral';
    out.push({ tool: name, class: cls, kinds: [...review, ...additive, ...neutral], personRequired: person });
  }
  for (const name of a.keys()) if (!b.has(name)) out.push({ tool: name, class: 'needs_review', kinds: ['removed'], personRequired: false });
  return out.sort((x, y) => (x.tool < y.tool ? -1 : 1));
}

/**
 * Whether an environment that follows builds may take `changes` without a review, under the server's `accept`:
 * `none` = nothing; `additive` = additive and neutral changes only; `all` = everything except changes that need a
 * person (risk lowered, suspicious text).
 */
export function autoAcceptable(changes: McpToolChange[], accept: 'none' | 'additive' | 'all'): boolean {
  if (!changes.length) return true;
  if (accept === 'none') return false;
  if (accept === 'all') return !changes.some((c) => c.personRequired);
  return changes.every((c) => c.class !== 'needs_review');
}

/** Tools whose upstream definition differs from a pinned build's (drift), from that build's tools and the newest ones. */
export function mcpDrift(pinned: ToolDef[], latest: ToolDef[]): McpDrift[] {
  const a = mcpTools(pinned);
  const b = mcpTools(latest);
  const out: McpDrift[] = [];
  for (const [name, pb] of a) {
    const nb = b.get(name);
    if (!nb) {
      out.push({ tool: name, kind: 'removed' });
      continue;
    }
    if (pb.upstream.hash === nb.upstream.hash) continue;
    const p = pb.upstream.risk;
    const n = nb.upstream.risk;
    if ((!p.write && n.write) || (!p.destructive && n.destructive)) out.push({ tool: name, kind: 'risk_raised' });
    else if (pb.upstream.inputSchemaHash !== nb.upstream.inputSchemaHash) out.push({ tool: name, kind: 'schema_changed' });
    else out.push({ tool: name, kind: 'description_changed' });
  }
  for (const name of b.keys()) if (!a.has(name)) out.push({ tool: name, kind: 'added' });
  return out;
}
