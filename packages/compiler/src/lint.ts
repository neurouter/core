/**
 * Spec/tool quality lint and the preliminary readiness score (backend spec §8.6). The score is the
 * weighted share of passed checks (each rule scores 0..1).
 */
import type { LintFinding, LintReport, LintRule, LintRuleResult, ToolDef } from '@neurouter/shared';
import { describeTool, destructiveProblem, firstSentenceProblem, hasMoreWithoutCursor, proseEnums, type CheckedExample } from './describe.js';
import { destructiveVerb, isVerb } from './naming.js';
import { countFields, defRefName, defsOf } from './openapi/schema.js';
import { isObj } from './util.js';

export const LINT_WEIGHTS: Record<LintRule, number> = {
  description_present: 10,
  description_actionable: 6,
  params_described: 10,
  params_typed: 8,
  names_clear: 8,
  toolset_size: 12,
  output_shaped: 8,
  // replaced by example_runs (contract-v2 §4.5: the example in the description is executed); kept for old reports
  examples_present: 0,
  writes_marked: 4,
  schema_depth: 4,
  // contract-2 description standard (P5)
  example_runs: 10,
  destructive_marked: 4,
  has_more_without_cursor: 4,
  envelope_conformance: 4,
  first_sentence: 4,
  description_length: 2,
  enum_in_schema: 2,
  // MCP upstreams: scored only when the build has MCP tools
  risk_disagrees: 2,
  description_suspicious: 6,
};

/** The contract-2 description of a tool should stay within this many characters. */
export const MAX_AGENT_DESCRIPTION = 800;

export interface LintOptions {
  discovery?: 'auto' | 'full' | 'search';
  /** extra pinned tool names (neurouter.yaml `exposure.pinned`) */
  pinned?: string[];
  /** checked examples (`checkExamples`): without them `example_runs` only checks that an example exists */
  examples?: Map<string, CheckedExample>;
}

const MAX_FINDINGS_PER_RULE = 25;

function argProps(t: ToolDef): Array<[string, Record<string, unknown>]> {
  const p = t.inputSchema.properties;
  return isObj(p) ? (Object.entries(p) as Array<[string, Record<string, unknown>]>) : [];
}

function isListTool(t: ToolDef): boolean {
  const o = t.outputSchema;
  if (!isObj(o)) return false;
  if (o['x-neurouter-wrapped'] === 'items') return true;
  if (isObj(o.properties)) return Object.values(o.properties).some((v) => isObj(v) && v.type === 'array');
  return false;
}

/**
 * Nesting depth of an input schema (objects and arrays), following `#/$defs` references; a reference back into its
 * own chain counts 0. Each `$defs` entry is measured once, so densely linked recursive inputs (GraphQL filters with
 * `and`/`or` and links to other filters) take linear time instead of one walk per path.
 */
export function inputDepth(root: unknown): number {
  const defs = defsOf(root);
  const memo = new Map<string, number>();
  const onPath = new Set<string>();
  const walk = (s: unknown): number => {
    if (!isObj(s)) return 0;
    const n = defRefName(s.$ref);
    if (n !== null) {
      if (onPath.has(n)) return 0;
      const hit = memo.get(n);
      if (hit !== undefined) return hit;
      onPath.add(n);
      const d = walk(defs[n]);
      onPath.delete(n);
      memo.set(n, d);
      return d;
    }
    let max = 0;
    if (isObj(s.properties)) for (const v of Object.values(s.properties)) max = Math.max(max, 1 + walk(v));
    if (s.items) max = Math.max(max, 1 + walk(s.items));
    for (const k of ['oneOf', 'anyOf', 'allOf']) if (Array.isArray(s[k])) for (const x of s[k] as unknown[]) max = Math.max(max, walk(x));
    return max;
  };
  return walk(root);
}

export function lint(tools: ToolDef[], opts: LintOptions = {}): LintReport {
  const visible = tools.filter((t) => !t.hidden);
  const findings: LintFinding[] = [];
  const rules: LintRuleResult[] = [];
  const add = (rule: LintRule, score: number, detail: string) => rules.push({ rule, weight: LINT_WEIGHTS[rule], score: Math.max(0, Math.min(1, score)), passed: score >= 0.999, detail });
  const perTool = (rule: LintRule, pass: (t: ToolDef) => string | null, label: string) => {
    if (visible.length === 0) return add(rule, 1, 'no visible tools');
    let ok = 0;
    let n = 0;
    for (const t of visible) {
      const problem = pass(t);
      if (problem === null) ok++;
      else if (n++ < MAX_FINDINGS_PER_RULE) findings.push({ rule, severity: 'warning', tool: t.name, message: problem });
    }
    add(rule, ok / visible.length, `${ok}/${visible.length} ${label}`);
  };

  const perToolOf = (list: ToolDef[], rule: LintRule, pass: (t: ToolDef) => string | null, label: string, fix?: (t: ToolDef) => Array<Record<string, unknown>>) => {
    let ok = 0;
    let n = 0;
    for (const t of list) {
      const problem = pass(t);
      if (problem === null) ok++;
      else if (n++ < MAX_FINDINGS_PER_RULE) findings.push({ rule, severity: 'warning', tool: t.name, message: problem, ...(fix ? { fix: fix(t) } : {}) });
    }
    add(rule, ok / list.length, `${ok}/${list.length} ${label}`);
  };

  perTool(
    'description_present',
    (t) => {
      const d = t.description.trim();
      const isPath = /^(GET|POST|PUT|PATCH|DELETE|HEAD) \//.test(d) || /^(Query|Mutation)\.\w+$/.test(d);
      if (isPath) return 'has no description (only the method and path)';
      if (d.length < 40) return `description is too short (${d.length} chars; aim for ≥ 40)`;
      return null;
    },
    'tools have a useful description',
  );
  perTool(
    'description_actionable',
    (t) => {
      const first = t.description.trim().split(/\s+/)[0] ?? '';
      if (t.description.length > 1024) return 'description is longer than 1024 chars';
      if (/<[a-z][^>]*>/i.test(t.description)) return 'description contains raw HTML';
      if (!isVerb(first.replace(/[^A-Za-z]/g, ''))) return `description should start with a verb (starts with "${first}")`;
      return null;
    },
    'descriptions start with a verb',
  );
  perTool(
    'params_described',
    (t) => {
      const args = argProps(t);
      if (args.length === 0) return null;
      const described = args.filter(([, s]) => typeof s.description === 'string' && (s.description as string).trim().length > 0).length;
      return described / args.length >= 0.8 ? null : `${args.length - described} of ${args.length} arguments have no description`;
    },
    'tools describe ≥ 80% of their arguments',
  );
  perTool(
    'params_typed',
    (t) => {
      const untyped = argProps(t)
        .filter(([, s]) => !s.type && !s.enum && !s.oneOf && !s.anyOf && !s.$ref && !s.const && !s.allOf)
        .map(([k]) => k);
      return untyped.length ? `untyped arguments: ${untyped.join(', ')}` : null;
    },
    'tools have typed arguments',
  );
  perTool(
    'names_clear',
    (t) => {
      if (!/^[a-z][a-z0-9_]*$/.test(t.name)) return 'name is not snake_case';
      if (t.name.length > 40) return `name is long (${t.name.length} chars; aim for ≤ 40)`;
      if (/by_by|_\d+$/.test(t.name)) return 'name looks generated (collision suffix or by_by)';
      if (!isVerb(t.name.split('_')[0]!)) return `name should start with a verb (e.g. list_, get_, create_)`;
      return null;
    },
    'names are clear',
  );

  // toolset_size
  const pinned = visible.filter((t) => t.pinned || (opts.pinned ?? []).includes(t.name)).length;
  const discovery = opts.discovery ?? 'auto';
  let sizeScore = 1;
  let sizeDetail = `${visible.length} visible tools`;
  if (visible.length > 200) {
    sizeScore = 0;
    sizeDetail += ' (> 200: too many even with search; hide tools in the overlay)';
  } else if (visible.length > 40) {
    if (discovery !== 'full' && pinned >= 1) sizeDetail += `, search discovery with ${pinned} pinned`;
    else {
      sizeScore = 0;
      sizeDetail += discovery === 'full' ? ' with full discovery (> 40)' : ' and no pinned tools';
    }
  }
  if (sizeScore < 1)
    findings.push({ rule: 'toolset_size', severity: 'warning', message: `${sizeDetail}. Hide rarely used tools and pin the common ones.`, ...(visible.length > 40 ? { fix: [{ op: 'set_default', field: 'hidden', value: true }] } : {}) });
  add('toolset_size', sizeScore, sizeDetail);

  // output_shaped
  const lists = visible.filter(isListTool);
  if (lists.length === 0) add('output_shaped', 1, 'no list-returning tools');
  else {
    let ok = 0;
    let n = 0;
    for (const t of lists) {
      const shaped = !!t.shaping && (t.shaping.maxItems !== undefined || (t.shaping.include?.length ?? 0) > 0);
      if (shaped || countFields(t.outputSchema) <= 50) ok++;
      else if (n++ < MAX_FINDINGS_PER_RULE)
        findings.push({ rule: 'output_shaped', severity: 'warning', tool: t.name, message: 'returns a large list without shaping (add response.maxItems or response.include)', fix: [{ op: 'set', selector: t.key, field: 'response', value: { maxItems: 50 } }] });
    }
    add('output_shaped', ok / lists.length, `${ok}/${lists.length} list tools shaped or small`);
  }

  // example_runs: every tool's description example validates and the mock answers it (contract-v2 §4.5)
  perTool(
    'example_runs',
    (t) => {
      if (t.kind === 'composite') return null;
      const ex = opts.examples?.get(t.name) ?? (t.checkedExample as CheckedExample | undefined);
      if (!ex) return opts.examples ? 'no example: add one in the overlay (examples[].arguments); no required value could be derived' : t.examples.length ? null : 'no example (add one in the overlay)';
      if (ex.runs === false) return `${ex.source === 'synthesized' ? '' : 'curated '}example ${JSON.stringify(ex.arguments).slice(0, 120)} fails: ${ex.problem ?? 'error'}`;
      if (ex.curatedProblem) return `curated example ${ex.curatedProblem} (the description shows a working ${ex.source} example instead)`;
      return null;
    },
    'tools have an example that runs against the mock',
  );
  perTool(
    'writes_marked',
    (t) => {
      const b = t.binding;
      if (b.type === 'http' && b.method === 'DELETE' && !t.risk.destructive) return 'DELETE tool is not marked destructive';
      if (b.type === 'http' && b.method !== 'GET' && b.method !== 'HEAD' && !t.risk.write && !t.overlayApplied.length) return 'non-GET tool is not marked as a write';
      return null;
    },
    'writes and destructive tools are marked',
  );
  // destructive classified from the name/summary (not DELETE): listed for curation, not scored
  let classified = 0;
  for (const t of visible) {
    const b = t.binding;
    if (!t.risk.write || !t.risk.destructive || (b.type === 'http' && b.method === 'DELETE') || t.overlayApplied.length) continue;
    const verb = destructiveVerb(t.name, t.title, t.description.split('\n')[0]);
    if (verb && classified++ < MAX_FINDINGS_PER_RULE)
      findings.push({ rule: 'writes_marked', severity: 'info', tool: t.name, message: `marked destructive because it ${verb}s (name/summary); set risk.destructive in the overlay if that is wrong` });
  }
  perTool(
    'schema_depth',
    (t) => {
      const d = inputDepth(t.inputSchema);
      return d > 4 ? `input schema nests ${d} levels (> 4)` : null;
    },
    'input schemas nest ≤ 4 levels',
  );

  perTool('destructive_marked', (t) => destructiveProblem(t), 'destructive writes are marked and name what they destroy');
  {
    const lists = visible.filter((t) => isListTool(t) || hasMoreWithoutCursor(t));
    let ok = 0;
    let n = 0;
    for (const t of lists) {
      if (!hasMoreWithoutCursor(t)) ok++;
      else if (n++ < MAX_FINDINGS_PER_RULE) findings.push({ rule: 'has_more_without_cursor', severity: 'warning', tool: t.name, message: 'pages upstream (a page-size parameter) but has no cursor, page or offset parameter or Link header: has_more can be true without a next_cursor. Expose the position parameter, or cap the list with response.maxItems.' });
    }
    add('has_more_without_cursor', lists.length ? ok / lists.length : 1, lists.length ? `${ok}/${lists.length} list tools can reach their next page` : 'no list tools');
  }
  perTool(
    'envelope_conformance',
    (t) => {
      const ex = opts.examples?.get(t.name) ?? (t.checkedExample as CheckedExample | undefined);
      return ex?.conforms === false ? (ex.problem ?? 'the example response does not match the output schema') : null;
    },
    'example responses match the (shaped) output schema',
  );
  perTool('first_sentence', (t) => (t.kind === 'composite' ? null : firstSentenceProblem(t)), 'first sentences state the effect (verb first, 10–200 chars)');
  perTool(
    'description_length',
    (t) => {
      const ex = opts.examples?.get(t.name) ?? (t.checkedExample as CheckedExample | undefined);
      const d = describeTool(t, visible, { example: ex?.arguments ?? null, paging: isListTool(t) ? { cursor: 'cursor', limit: 'limit' } : null, fields: { name: 'fields' }, dryRun: t.risk.write ? 'dry_run' : null, confirm: t.risk.destructive ? 'confirm' : null });
      return d.length > MAX_AGENT_DESCRIPTION ? `the agent description is ${d.length} chars (aim for ≤ ${MAX_AGENT_DESCRIPTION}); shorten the first paragraph or the example` : null;
    },
    `agent descriptions ≤ ${MAX_AGENT_DESCRIPTION} chars`,
  );
  {
    let ok = 0;
    let n = 0;
    for (const t of visible) {
      const prose = proseEnums(t);
      const missing = prose.filter((p) => !p.inSchema);
      if (!missing.length) ok++;
      for (const p of prose) {
        if (n++ >= MAX_FINDINGS_PER_RULE) break;
        findings.push(
          p.inSchema
            ? { rule: 'enum_in_schema', severity: 'info', tool: t.name, message: `${p.arg}: the description repeats the allowed values (${p.values.join(', ')}) that the schema already lists; drop them from the prose` }
            : { rule: 'enum_in_schema', severity: 'warning', tool: t.name, message: `${p.arg}: allowed values (${p.values.join(', ')}) are only in the description; put them in the schema (args.enum)`, fix: [{ op: 'set', selector: t.key, field: 'args', value: { enum: { [p.arg]: p.values } } }] },
        );
      }
    }
    add('enum_in_schema', visible.length ? ok / visible.length : 1, `${ok}/${visible.length} tools keep allowed values in the schema`);
  }

  // MCP upstreams (docs/mcp-upstreams.md): only builds with MCP tools are scored on these
  const mcp = visible.filter((t) => t.binding.type === 'mcp');
  if (mcp.length) {
    perToolOf(mcp, 'risk_disagrees', (t) => (t.binding.type === 'mcp' && t.binding.upstream.riskNote && !t.overlayApplied.length ? t.binding.upstream.riskNote : null), 'MCP tools whose risk agrees with the server', (t) => [{ op: 'set', selector: t.key, field: 'risk', value: { readOnly: true, write: false, destructive: false } }]);
    perToolOf(mcp, 'description_suspicious', (t) => (t.binding.type === 'mcp' && t.binding.upstream.suspicious?.length ? `the description has text that looks like instructions to the model: "${t.binding.upstream.suspicious[0]}"` : null), 'MCP tool descriptions read as plain descriptions');
  }

  const total = rules.reduce((s, r) => s + r.weight, 0);
  const score = Math.round((100 * rules.reduce((s, r) => s + r.weight * r.score, 0)) / total);
  return { score, rules, findings };
}
