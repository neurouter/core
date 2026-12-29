/**
 * Python `.pyi` stubs for code mode (backend spec §8.5). Generated from the visible tools of a
 * namespace; the server regenerates them for the per-principal allowed set.
 */
import { scriptBuiltinsLine, type JsonSchema, type ToolDef } from '@neurouter/shared';
import { PY_KEYWORDS, pyIdent, snakeCase } from './naming.js';
import { isObj, jcsHash, type Obj } from './util.js';
import { COMPILER_VERSION } from './version.js';

export const MAX_TYPED_DICTS = 200;
const MAX_TD_DEPTH = 4;

export interface StubOptions {
  buildHash?: string;
  maxTypedDicts?: number;
  /** Keep hidden tools (a composite's run: the caller passes exactly the tools the run may call, its `calls` included). */
  includeHidden?: boolean;
}

/** @internal shared with the contract-2 script API (`script-api.ts`) */
export class TypeRegistry {
  readonly classes: string[] = [];
  private readonly byHash = new Map<string, string>();
  private readonly names = new Set<string>();
  constructor(readonly cap: number) {}
  get full(): boolean {
    return this.byHash.size >= this.cap;
  }
  register(baseName: string, hash: string, render: (name: string) => string): string {
    const known = this.byHash.get(hash);
    if (known) return known;
    let name = baseName;
    let k = 2;
    while (this.names.has(name) || PY_KEYWORDS.has(name)) name = `${baseName}${k++}`;
    this.names.add(name);
    this.byHash.set(hash, name);
    this.classes.push(render(name));
    return name;
  }
}

export function pascalCase(s: string): string {
  const out = s
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(' ')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  return /^[A-Za-z]/.test(out) ? out : `T${out}`;
}

/** @internal */
export function pyLiteral(v: unknown): string | null {
  if (v === null) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string') return JSON.stringify(v);
  return null;
}

function union(parts: string[]): string {
  const uniq = [...new Set(parts)];
  if (uniq.includes('Any')) return 'Any';
  const nonNone = uniq.filter((p) => p !== 'None');
  return [...nonNone, ...(uniq.includes('None') ? ['None'] : [])].join(' | ') || 'Any';
}

/** @internal */
export interface TypeCtx {
  reg: TypeRegistry;
  defs: Obj;
  depth: number;
  seenRefs: string[];
  /**
   * A result type (what the API returns, not what the agent sends): a `oneOf`/`anyOf` of a scalar and a structure is
   * the structure `| Any`, so code that indexes the items the API really returns type-checks (an issue's `labels` items are
   * `oneOf: [string, object]` because the spec shares the input schema; every response holds objects).
   */
  output?: boolean;
}

const SCALAR_PY = /^(?:str|int|float|bool|Literal\[.*\])$/;

/** A result union of a scalar and a structure (dict, TypedDict, list): neither member can be indexed as written. */
function mixedScalarStructure(parts: string[]): boolean {
  const some = parts.filter((p) => p !== 'None');
  return some.some((p) => SCALAR_PY.test(p)) && some.some((p) => !SCALAR_PY.test(p) && p !== 'Any');
}

/** @internal */
export function pyType(schema: unknown, nameHint: string, ctx: TypeCtx): string {
  if (!isObj(schema) || Object.keys(schema).length === 0) return 'Any';
  if (typeof schema.$ref === 'string') {
    const m = /^#\/\$defs\/(.+)$/.exec(schema.$ref);
    const name = m?.[1];
    if (!name || !isObj(ctx.defs[name]) || ctx.seenRefs.includes(name)) return 'dict[str, Any]';
    return pyType({ ...(ctx.defs[name] as Obj), 'x-schema-name': name }, name, { ...ctx, seenRefs: [...ctx.seenRefs, name] });
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const lits = schema.enum.map(pyLiteral);
    if (lits.every((l) => l !== null) && schema.enum.length <= 64) return `Literal[${lits.join(', ')}]`;
  }
  if (schema.const !== undefined) {
    const l = pyLiteral(schema.const);
    if (l) return `Literal[${l}]`;
  }
  for (const k of ['oneOf', 'anyOf'] as const) {
    if (Array.isArray(schema[k])) {
      const parts = (schema[k] as unknown[]).map((s, i) => pyType(s, `${nameHint}${i + 1}`, ctx));
      // the structure stays readable (`IssueLabelsItem2 | Any`); `Any` stands in for the scalar members
      if (ctx.output && mixedScalarStructure(parts)) return `${[...new Set(parts.filter((p) => p !== 'None' && !SCALAR_PY.test(p)))].join(' | ')} | Any`;
      return union(parts);
    }
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length === 1) return pyType(schema.allOf[0], nameHint, ctx);
  const types = Array.isArray(schema.type) ? (schema.type as string[]) : typeof schema.type === 'string' ? [schema.type] : schema.properties ? ['object'] : schema.items ? ['array'] : [];
  if (types.length === 0) return 'Any';
  const parts = types.map((t) => {
    switch (t) {
      case 'string':
        return 'str';
      case 'integer':
        return 'int';
      case 'number':
        return 'float';
      case 'boolean':
        return 'bool';
      case 'null':
        return 'None';
      case 'array':
        return `list[${pyType(schema.items, `${nameHint}Item`, ctx)}]`;
      case 'object':
        return objectType(schema, nameHint, ctx);
      default:
        return 'Any';
    }
  });
  const t = union(parts);
  return schema.nullable === true && !t.includes('None') ? `${t} | None` : t;
}

function objectType(schema: Obj, nameHint: string, ctx: TypeCtx): string {
  const p = isObj(schema.properties) ? schema.properties : null;
  if (!p || Object.keys(p).length === 0) {
    if (isObj(schema.additionalProperties)) return `dict[str, ${pyType(schema.additionalProperties, `${nameHint}Value`, ctx)}]`;
    return 'dict[str, Any]';
  }
  if (ctx.reg.full || ctx.depth >= MAX_TD_DEPTH) return 'dict[str, Any]';
  const base = pascalCase(typeof schema['x-schema-name'] === 'string' ? (schema['x-schema-name'] as string) : typeof schema.title === 'string' ? schema.title : nameHint);
  const req = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  const inner: TypeCtx = { ...ctx, depth: ctx.depth + 1 };
  const fields = Object.entries(p).map(([k, v]) => {
    const t = pyType(v, `${base}${pascalCase(k)}`, inner);
    return { key: k, type: req.has(k) ? t : `NotRequired[${t}]` };
  });
  const classSyntax = fields.every((f) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(f.key) && !PY_KEYWORDS.has(f.key));
  const hash = jcsHash({ base, fields });
  return ctx.reg.register(base, hash, (name) =>
    classSyntax
      ? `class ${name}(TypedDict):\n${fields.map((f) => `    ${f.key}: ${f.type}`).join('\n')}\n`
      : `${name} = TypedDict(${JSON.stringify(name)}, {\n${fields.map((f) => `    ${JSON.stringify(f.key)}: ${f.type},`).join('\n')}\n})\n`,
  );
}

export interface PyArgOptions {
  /** contract 2 (D8): snake_case keyword names (`customerId` → `customer_id`); colliding names keep their own form */
  snake?: boolean;
}

/** Python keyword-safe arg name → schema arg name, for host calls (`from_` → `from`; contract 2: `customer_id` → `customerId`). */
export function pyArgMap(tool: Pick<ToolDef, 'inputSchema'>, opts: PyArgOptions = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const props = isObj(tool.inputSchema.properties) ? tool.inputSchema.properties : {};
  const keys = Object.keys(props);
  if (!opts.snake) {
    for (const k of keys) out[pyIdent(k)] = k;
    return out;
  }
  const snake = (k: string) => pyIdent(snakeCase(k) || k);
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(snake(k), (counts.get(snake(k)) ?? 0) + 1);
  for (const k of keys) out[(counts.get(snake(k)) ?? 0) > 1 ? pyIdent(k) : snake(k)] = k;
  return out;
}

/** Schema arg name → Python keyword name (the inverse of `pyArgMap`). */
export function pyNameMap(tool: Pick<ToolDef, 'inputSchema'>, opts: PyArgOptions = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(pyArgMap(tool, opts)).map(([py, arg]) => [arg, py]));
}

function docstring(tool: ToolDef): string {
  const paras = tool.description.split(/\n\s*\n/);
  let first = paras[0]!.trim();
  if (first.length > 500) first = `${first.slice(0, 497)}...`;
  const notes: string[] = [];
  notes.push(tool.risk.write ? `WRITE${tool.risk.destructive ? ' (destructive)' : ''}: in dry_run mode returns a planned change instead of calling the API.` : 'Read-only.');
  // the arguments with their descriptions (the signature has names and types only)
  const props = isObj(tool.inputSchema.properties) ? (tool.inputSchema.properties as Record<string, JsonSchema>) : {};
  const req = new Set(Array.isArray(tool.inputSchema.required) ? (tool.inputSchema.required as string[]) : []);
  const argLines = Object.entries(props)
    .sort(([a], [b]) => Number(req.has(b)) - Number(req.has(a)))
    .slice(0, 12)
    .map(([k, v]) => {
      const d = typeof v.description === 'string' ? v.description.replace(/\s+/g, ' ').trim() : '';
      const short = d.length > 140 ? `${d.slice(0, 137)}...` : d;
      return `    ${pyIdent(k)}${req.has(k) ? ' (required)' : ''}${short ? `: ${short}` : ''}`;
    });
  const args = argLines.length ? `\n\nArgs:\n${argLines.join('\n')}${Object.keys(props).length > 12 ? `\n    … ${Object.keys(props).length - 12} more` : ''}` : '';
  const text = `${first}${args}\n\n${notes.join(' ')}`.replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"');
  return `    """${text
    .split('\n')
    .map((l, i) => (i === 0 || l === '' ? l : `    ${l}`))
    .join('\n')}"""`;
}

/** @internal */
export function returnSchema(tool: ToolDef): unknown {
  const o = tool.outputSchema;
  if (!isObj(o)) return undefined;
  const wrapped = o['x-neurouter-wrapped'];
  if (typeof wrapped === 'string' && isObj(o.properties)) return { ...(o.properties as Obj)[wrapped] as Obj };
  return o;
}

/** @internal the parts of one function's stub: keyword parameters (required first) and the return type */
export interface FunctionParts {
  fn: string;
  params: Array<{ py: string; arg: string; type: string; required: boolean; default: string | null; schema: JsonSchema }>;
  ret: string;
}

/** @internal */
export function functionParts(tool: ToolDef, reg: TypeRegistry, opts: PyArgOptions = {}): FunctionParts {
  const fn = pyIdent(tool.name);
  const hint = pascalCase(tool.name);
  const defs = isObj(tool.inputSchema.$defs) ? (tool.inputSchema.$defs as Obj) : {};
  const ctx: TypeCtx = { reg, defs, depth: 0, seenRefs: [] };
  const props = isObj(tool.inputSchema.properties) ? (tool.inputSchema.properties as Record<string, JsonSchema>) : {};
  const req = new Set(Array.isArray(tool.inputSchema.required) ? (tool.inputSchema.required as string[]) : []);
  const names = pyNameMap(tool, opts);
  const reqP: FunctionParts['params'] = [];
  const optP: FunctionParts['params'] = [];
  for (const [k, sch] of Object.entries(props)) {
    const t = pyType(sch, `${hint}Arg${pascalCase(k)}`, ctx);
    const py = names[k] ?? pyIdent(k);
    if (req.has(k)) reqP.push({ py, arg: k, type: t, required: true, default: null, schema: sch });
    else {
      const def = sch.default !== undefined ? pyLiteral(sch.default) : null;
      optP.push({ py, arg: k, type: def !== null ? t : t.includes('None') ? t : `${t} | None`, required: false, default: def ?? 'None', schema: sch });
    }
  }
  const outDefs = isObj(tool.outputSchema?.$defs) ? (tool.outputSchema!.$defs as Obj) : {};
  const rs = returnSchema(tool);
  let ret = rs === undefined ? 'Any' : pyType(rs, `${hint}Result`, { reg, defs: outDefs, depth: 0, seenRefs: [], output: true });
  if (tool.risk.write) ret = ret.startsWith('list[') ? 'Any' : 'dict[str, Any]';
  if (ret === 'None') ret = 'Any';
  return { fn, params: [...reqP, ...optP], ret };
}

/** @internal `name: type[ = default]` for each parameter */
export function paramList(p: FunctionParts['params']): string[] {
  return p.map((x) => (x.required ? `${x.py}: ${x.type}` : `${x.py}: ${x.type} = ${x.default}`));
}

function renderFunction(tool: ToolDef, reg: TypeRegistry): { signature: string; text: string } {
  const { fn, params, ret } = functionParts(tool, reg);
  const args = paramList(params);
  const signature = `def ${fn}(${args.length ? `*, ${args.join(', ')}` : ''}) -> ${ret}`;
  return { signature, text: `${signature}:\n${docstring(tool)}\n` };
}

/** The `def …` line used as `ToolDef.pySignature` (types reference this tool's TypedDicts). */
export function pySignatureFor(tool: ToolDef): string {
  return renderFunction(tool, new TypeRegistry(MAX_TYPED_DICTS)).signature;
}

/** One namespace's `.pyi`, from the tools given (hidden tools are skipped unless `includeHidden`). */
export function generateStubs(tools: ToolDef[], namespace: string, opts: StubOptions = {}): string {
  const reg = new TypeRegistry(opts.maxTypedDicts ?? MAX_TYPED_DICTS);
  const fns = tools.filter((t) => opts.includeHidden || !t.hidden).map((t) => renderFunction(t, reg).text);
  const header = `# ${namespace}.pyi  (generated; Neurouter compiler ${COMPILER_VERSION}${opts.buildHash ? `; build ${opts.buildHash.slice(0, 12)}` : ''})\n# ${scriptBuiltinsLine()}\n# Inside run_script, tool results are whole values (no maxItems/maxBytes truncation); keep what you return small.\nfrom typing import Any, Literal, NotRequired, TypedDict\n`;
  return [header, ...reg.classes, ...fns].join('\n');
}

interface OpsFn {
  name: string;
  sig: string;
  doc: string;
}

const OPS_FUNCTIONS: Record<string, OpsFn> = {
  begin_task: { name: 'begin_task', sig: 'def begin_task(*, goal: str) -> dict[str, Any]', doc: 'Start a task for the user request; later calls attach to it.' },
  end_task: { name: 'end_task', sig: 'def end_task(*, outcome: Literal["success", "partial", "failure"], notes: str | None = None, task_id: str | None = None) -> dict[str, Any]', doc: 'Finish the current task with its outcome.' },
  log_decision: { name: 'log_decision', sig: 'def log_decision(*, choice: str, reason: str, alternatives: list[str] | None = None) -> dict[str, Any]', doc: 'Record a decision you made and why.' },
  report_unmet_need: { name: 'report_unmet_need', sig: 'def report_unmet_need(*, intent: str, attempted: list[str] | None = None) -> dict[str, Any]', doc: 'Report something the user needs that no tool can do.' },
  report_issue: { name: 'report_issue', sig: 'def report_issue(*, tool: str, problem: str, evidence: dict[str, Any] | None = None, error_id: str | None = None) -> dict[str, Any]', doc: 'Report a tool that behaves wrongly or is documented badly.' },
  explain_error: { name: 'explain_error', sig: 'def explain_error(*, error_id: str) -> dict[str, Any]', doc: 'Explain an error_id and how to fix the call.' },
  get_examples: { name: 'get_examples', sig: 'def get_examples(*, tool: str, kind: Literal["call", "script"] | None = None) -> dict[str, Any]', doc: 'Get working examples for a tool.' },
  whoami: { name: 'whoami', sig: 'def whoami() -> dict[str, Any]', doc: 'Describe the current principal, environment, scopes and limits.' },
};

/**
 * Time zone helpers every script has (`ops.<name>`), answered by the gateway with IANA zone data (real DST rules):
 * scripts have no datetime/zoneinfo. A list as the first argument converts each item in one call.
 */
export const SCRIPT_TIME_HELPERS = [
  { name: 'to_local', params: 'iso: str | list[str], tz: str', call: 'iso, tz', kw: 'iso=iso, tz=tz', doc: 'An ISO-8601 instant (Z or an offset; none = UTC) as local time in an IANA zone, with its offset: to_local("2026-03-29T01:30:00Z", "Europe/Berlin") == "2026-03-29T03:30:00+02:00".' },
  { name: 'from_local', params: 'local: str | list[str], tz: str', call: 'local, tz', kw: 'local=local, tz=tz', doc: 'A wall-clock time in an IANA zone as a UTC instant ("...Z"); a repeated hour is the earlier one, a skipped time moves forward by the gap.' },
  { name: 'now_in', params: 'tz: str = "UTC"', call: 'tz="UTC"', kw: 'tz=tz', doc: 'The run start time (fixed for the run, as now()) as local time in an IANA zone, with its offset.' },
] as const;

/** One line for docs and descriptions: the time helpers. */
export const SCRIPT_TIME_LINE = 'Time zones: ops.to_local(iso, tz), ops.from_local(local, tz), ops.now_in(tz) (IANA names such as "Europe/Berlin"; real DST).';

/** The `ops` namespace stub: enabled ops tools + `parallel`, `days_since`, `now` and the time helpers. */
export function generateOpsStub(enabledOpsTools: readonly string[]): string {
  const lines = [`# ops.pyi  (generated; Neurouter compiler ${COMPILER_VERSION})`, 'from typing import Any, Literal', ''];
  lines.push(
    'def parallel(calls: list[tuple[str, dict[str, Any]]]) -> list[dict[str, Any]]:',
    '    """Run several tool calls concurrently, e.g. ops.parallel([("ns.fn", {"arg": 1}), ...]).',
    '',
    '    Returns one {"ok": True, "value": ...} or {"ok": False, "error": {...}} per call, in input order."""',
    '',
    'def days_since(iso: str) -> float:',
    '    """Days elapsed between an ISO-8601 timestamp and the run start time."""',
    '',
    'def now() -> str:',
    '    """The run start time as an ISO-8601 UTC string (fixed for the whole run)."""',
    '',
  );
  for (const h of SCRIPT_TIME_HELPERS) lines.push(`def ${h.name}(${h.params}) -> Any:`, `    """${h.doc}"""`, '');
  for (const t of enabledOpsTools) {
    const f = OPS_FUNCTIONS[t];
    if (!f) continue;
    lines.push(`${f.sig}:`, `    """${f.doc}"""`, '');
  }
  return lines.join('\n');
}
