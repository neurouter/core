/**
 * `compile()`: spec bytes (+ overlay YAML) → tool model, diagnostics, stubs, mock model, lint and
 * build hash (backend spec §8). Never throws: spec problems, and unexpected failures on spec content
 * (`compile_failed`), are returned as diagnostics.
 */
import { upgrade, validate } from '@scalar/openapi-parser';
import { parse as parseYaml } from 'yaml';
import type { GraphQLSchema } from 'graphql';
import type { CompileInput, Diagnostic, LintReport, SpecFormat, ToolDef } from '@neurouter/shared';
import { compileGraphql, loadGraphqlSchema } from './graphql/compile-graphql.js';
import { compileMcp } from './mcp/compile-mcp.js';
import { isSnapshotDoc, readSnapshot } from './mcp/snapshot.js';
import { checkExamples } from './describe.js';
import { lint } from './lint.js';
import { applyMockOrder, buildMockModel, type MockModel } from './mock/model.js';
import { pyIdent } from './naming.js';
import { compileOpenApi, type AuthHint } from './openapi/compile-openapi.js';
import { applyOverlay, matchesSelector } from './overlay/apply.js';
import { parseOverlay, selectorLine } from './overlay/parse.js';
import { shapeOutputSchema } from './shape.js';
import { generateStubs, pySignatureFor } from './stubs.js';
import { isObj, jcsHash, sha256Hex, type Obj } from './util.js';
import { COMPILER_VERSION } from './version.js';

export interface CompileResult {
  format: SpecFormat | null;
  title: string;
  apiVersion: string | null;
  /** `servers[0].url` of an OpenAPI spec (informational) */
  serverUrl: string | null;
  /** the credential an OpenAPI spec's security schemes ask for (environment hint; absent in results cached before 0.6.10) */
  authHint?: AuthHint | null;
  operationCount: number;
  /** all tools after the overlay, hidden ones included (`hidden: true`) */
  tools: ToolDef[];
  /** tools before the overlay (for spec diffs and the mock) */
  baseTools: ToolDef[];
  diagnostics: Diagnostic[];
  orphanedOverlayKeys: string[];
  profiles: Record<string, string[]>;
  /** namespace → .pyi source, from visible tools */
  pythonStubs: Record<string, string>;
  mockModel: MockModel | null;
  lint: LintReport;
  /** sha256 hex of the raw spec bytes */
  specHash: string;
  /** sha256 hex of the overlay text ('' when none) */
  overlayHash: string;
  /** build hash = sha256(specHash + overlayHash + COMPILER_VERSION) */
  hash: string;
  /** true when no error diagnostics */
  ok: boolean;
}

export function buildHash(specHash: string, overlayHash: string): string {
  return sha256Hex(`${specHash}\n${overlayHash}\n${COMPILER_VERSION}`);
}

export interface DetectedSpec {
  format: SpecFormat | 'swagger-2.0' | null;
  doc?: Obj;
  text: string;
  error?: string;
  /** the format is recognised but not supported (Swagger 1.x): `spec_unsupported` rather than `spec_invalid` */
  unsupported?: boolean;
}

/**
 * The stored and reported format of a detected spec. Swagger 2.0 has no `SpecFormat` value of its own: it is
 * converted to OpenAPI 3.1 by the same `upgrade()` as OpenAPI 3.0, so it is recorded as `openapi-3.0` (the
 * stored spec keeps the original bytes, and every compile converts it again).
 */
export function specFormatOf(d: Pick<DetectedSpec, 'format'>): SpecFormat | null {
  return d.format === 'swagger-2.0' ? 'openapi-3.0' : d.format;
}

/** Detects the spec format from raw bytes (JSON/YAML OpenAPI, Swagger, GraphQL SDL or introspection). */
export function detectSpec(bytes: Uint8Array, hint?: CompileInput['spec']['format']): DetectedSpec {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/^\uFEFF/, '');
  if (hint === 'graphql-sdl') return { format: 'graphql-sdl', text };
  let doc: unknown;
  const trimmed = text.trimStart();
  try {
    doc = trimmed.startsWith('{') || trimmed.startsWith('[') ? JSON.parse(text) : undefined;
  } catch {
    doc = undefined;
  }
  if (isSnapshotDoc(doc)) return { format: 'mcp-tools', text, doc: doc as Obj };
  if (hint === 'mcp-tools') return { format: null, text, error: `not an MCP tool snapshot (no "format": "mcp-tools/1")` };
  if (isObj(doc) && (isObj(doc.__schema) || (isObj(doc.data) && isObj(doc.data.__schema)))) return { format: 'graphql-introspection', text };
  if (hint === 'graphql-introspection') return { format: null, text, error: 'not a GraphQL introspection result (no __schema)' };
  if (doc === undefined && !/^\s*(openapi|swagger)\s*:/m.test(text) && /\b(type\s+\w+|schema)\s*(@\w+[^{]*)?\{/.test(text)) {
    return { format: 'graphql-sdl', text };
  }
  if (doc === undefined) {
    try {
      doc = parseYaml(text, { maxAliasCount: 1000, uniqueKeys: false });
    } catch (e) {
      if (/\btype\s+\w+\s*\{/.test(text)) return { format: 'graphql-sdl', text };
      return { format: null, text, error: `not valid JSON or YAML: ${(e as Error).message.split('\n')[0]}` };
    }
  }
  if (!isObj(doc)) {
    if (/\btype\s+\w+\s*\{/.test(text)) return { format: 'graphql-sdl', text };
    return { format: null, text, error: 'the document is not an object' };
  }
  if (typeof doc.swagger === 'string' || typeof doc.swagger === 'number') {
    const v = String(doc.swagger);
    if (v === '2' || v.startsWith('2.')) return { format: 'swagger-2.0', text, doc };
    return { format: null, text, doc, error: `Swagger ${v} is not supported; use Swagger 2.0 or OpenAPI 3.x`, unsupported: true };
  }
  if (typeof doc.openapi === 'string') {
    const v = doc.openapi;
    if (v.startsWith('3.0')) return { format: 'openapi-3.0', text, doc };
    if (v.startsWith('3.')) return { format: 'openapi-3.1', text, doc };
    return { format: null, text, doc, error: `unsupported OpenAPI version ${v}` };
  }
  return { format: null, text, doc, error: 'no "openapi" or "swagger" field, and not GraphQL' };
}

/**
 * Swagger 2.0 `formData` parameters become a form request body whose schema lists the required fields, but the
 * converter leaves `requestBody.required` unset, so required fields would be optional. In Swagger a required
 * `formData` parameter makes the body required: mark it so.
 */
function requireFormBodies(doc: Obj): void {
  const bodies = isObj(doc.components) && isObj(doc.components.requestBodies) ? Object.values(doc.components.requestBodies) : [];
  for (const item of isObj(doc.paths) ? Object.values(doc.paths) : []) if (isObj(item)) for (const op of Object.values(item)) if (isObj(op)) bodies.push(op.requestBody);
  for (const rb of bodies) {
    if (!isObj(rb) || rb.required !== undefined || !isObj(rb.content)) continue;
    const form = Object.entries(rb.content).find(([t]) => /^(application\/x-www-form-urlencoded|multipart\/form-data)\b/i.test(t))?.[1];
    if (isObj(form) && isObj(form.schema) && Array.isArray(form.schema.required) && form.schema.required.length) rb.required = true;
  }
}

const emptyLint: LintReport = { score: 0, rules: [], findings: [] };

/** The compile stages a caller can show as progress (the import wizard's stages after `fetch`). */
export type CompileStage = 'parse' | 'validate' | 'normalize' | 'generate';

/** Optional progress and naming hooks (no effect on the result unless `namespaceFor` is given). */
export interface CompileHooks {
  /** Called when a stage starts (`running`) and when it ends (`ok`); a failed compile stops calling. */
  onStage?: (stage: CompileStage, status: 'running' | 'ok') => void;
  /**
   * The namespace from the API title, once it is known (before the overlay is applied): lets a caller that names
   * the server after the title compile once with the namespace the server will use. Overrides `input.namespace`.
   */
  namespaceFor?: (title: string) => string;
}

export async function compile(input: CompileInput, hooks: CompileHooks = {}): Promise<CompileResult> {
  try {
    return await compileUnsafe(input, hooks);
  } catch (e) {
    // a compiler bug on unusual spec content (deep recursion, a library throwing) becomes a diagnostic, not a crash
    const specHash = sha256Hex(input.spec.bytes);
    const overlayHash = input.overlay ? sha256Hex(input.overlay) : '';
    const message = (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 300);
    let format: SpecFormat | null;
    try {
      const f = detectSpec(input.spec.bytes, input.spec.format).format;
      format = f === 'swagger-2.0' ? null : f;
    } catch {
      format = null;
    }
    return {
      format,
      title: '',
      apiVersion: null,
      serverUrl: null,
      operationCount: 0,
      tools: [],
      baseTools: [],
      diagnostics: [{ severity: 'error', code: 'compile_failed', message: `The compiler failed on this spec: ${message}. Please report it with the spec.`, pointer: '' }],
      orphanedOverlayKeys: [],
      profiles: {},
      pythonStubs: {},
      mockModel: null,
      lint: emptyLint,
      specHash,
      overlayHash,
      hash: buildHash(specHash, overlayHash),
      ok: false,
    };
  }
}

async function compileUnsafe(input: CompileInput, hooks: CompileHooks): Promise<CompileResult> {
  const stage = (name: CompileStage, status: 'running' | 'ok') => {
    try {
      hooks.onStage?.(name, status);
    } catch {
      // progress reporting never fails a compile
    }
  };
  const specHash = sha256Hex(input.spec.bytes);
  const overlayText = input.overlay ?? '';
  const overlayHash = overlayText ? sha256Hex(overlayText) : '';
  const hash = buildHash(specHash, overlayHash);
  const maxTools = input.options?.maxTools ?? 2000;
  let namespace = input.namespace;
  const diagnostics: Diagnostic[] = [];
  const fail = (format: SpecFormat | null, d: Diagnostic): CompileResult => ({
    format,
    title: '',
    apiVersion: null,
    serverUrl: null,
    operationCount: 0,
    tools: [],
    baseTools: [],
    diagnostics: [...diagnostics, d],
    orphanedOverlayKeys: [],
    profiles: {},
    pythonStubs: {},
    mockModel: null,
    lint: emptyLint,
    specHash,
    overlayHash,
    hash,
    ok: false,
  });

  stage('parse', 'running');
  const det = detectSpec(input.spec.bytes, input.spec.format);
  if (!det.format) return fail(null, { severity: 'error', code: det.unsupported ? 'spec_unsupported' : 'spec_invalid', message: det.error ?? 'unrecognised spec format', ...(det.unsupported ? { pointer: '/swagger' } : {}) });
  const swagger = det.format === 'swagger-2.0';
  const format = specFormatOf(det)!;

  let base: { tools: ToolDef[]; operationCount: number; title: string; apiVersion: string | null; serverUrl: string | null; authHint: AuthHint | null };
  let gqlSchema: GraphQLSchema | null = null;
  let mockModel: MockModel | null;
  if (format === 'mcp-tools') {
    const read = readSnapshot(det.doc);
    if ('error' in read) return fail(format, { severity: 'error', code: 'spec_invalid', message: read.error });
    stage('parse', 'ok');
    stage('validate', 'running');
    stage('validate', 'ok');
    stage('normalize', 'running');
    const out = compileMcp(read.snapshot, { maxTools, ...(input.spec.mcp?.annotationTrust ? { annotationTrust: input.spec.mcp.annotationTrust } : {}) });
    diagnostics.push(...out.diagnostics);
    base = { tools: out.tools, operationCount: out.operationCount, title: out.title, apiVersion: out.apiVersion, serverUrl: out.serverUrl, authHint: null };
    mockModel = out.mockModel;
  } else if (format === 'graphql-sdl' || format === 'graphql-introspection') {
    try {
      gqlSchema = loadGraphqlSchema(det.text, format);
    } catch (e) {
      return fail(format, { severity: 'error', code: 'spec_invalid', message: `GraphQL schema error: ${(e as Error).message.split('\n')[0]}` });
    }
    stage('parse', 'ok');
    stage('validate', 'running');
    stage('validate', 'ok');
    stage('normalize', 'running');
    const endpointPath = input.spec.graphql?.endpointPath ?? '/graphql';
    const out = compileGraphql(gqlSchema, { selectionDepth: input.spec.graphql?.selectionDepth ?? 2, endpointPath, maxTools });
    diagnostics.push(...out.diagnostics);
    base = { tools: out.tools, operationCount: out.operationCount, title: out.title, apiVersion: null, serverUrl: null, authHint: null };
    mockModel = { kind: 'graphql', schemaText: det.text, format, endpointPath };
  } else {
    const doc = det.doc!;
    stage('parse', 'ok');
    stage('validate', 'running');
    try {
      const v = await validate(structuredClone(doc));
      if (!v.valid) {
        for (const e of (v.errors ?? []).slice(0, 50)) {
          const pointer = Array.isArray(e.path) ? `/${e.path.join('/')}` : typeof e.path === 'string' ? e.path : undefined;
          diagnostics.push({ severity: 'warning', code: 'spec_invalid', message: e.message, ...(pointer ? { pointer } : {}) });
        }
      }
    } catch (e) {
      diagnostics.push({ severity: 'warning', code: 'spec_invalid', message: `validation failed: ${(e as Error).message}` });
    }
    stage('validate', 'ok');
    stage('normalize', 'running');
    let upgraded: Obj | null;
    try {
      // OpenAPI 3.0 and Swagger 2.0 go through the same upgrade (Swagger: formData → request bodies, host + basePath → servers, …)
      upgraded = format === 'openapi-3.0' ? ((upgrade(structuredClone(doc)).specification as Obj | null) ?? null) : doc;
    } catch (e) {
      return fail(format, { severity: 'error', code: 'spec_invalid', message: `cannot ${swagger ? 'convert the Swagger 2.0 spec' : 'upgrade the spec'} to OpenAPI 3.1: ${(e as Error).message}` });
    }
    if (swagger) {
      if (!upgraded || typeof upgraded.openapi !== 'string' || !upgraded.openapi.startsWith('3.')) return fail(format, { severity: 'error', code: 'spec_invalid', message: 'cannot convert the Swagger 2.0 spec to OpenAPI 3.1' });
      requireFormBodies(upgraded);
      diagnostics.push({ severity: 'info', code: 'spec_converted', message: `Swagger ${String(doc.swagger)} was converted to OpenAPI ${upgraded.openapi} before compiling`, pointer: '/swagger' });
    }
    if (!upgraded || !isObj(upgraded.paths)) return fail(format, { severity: 'error', code: 'spec_invalid', message: 'the spec has no paths' });
    const out = compileOpenApi(upgraded, { maxTools });
    diagnostics.push(...out.diagnostics);
    base = out;
    mockModel = buildMockModel(out.tools);
  }

  stage('normalize', 'ok');
  stage('generate', 'running');
  if (hooks.namespaceFor) namespace = hooks.namespaceFor(base.title);
  // overlay
  let overlayResult = { tools: base.tools.map((t) => structuredClone(t)), orphanedOverlayKeys: [] as string[], profiles: {} as Record<string, string[]> };
  if (overlayText.trim()) {
    const parsed = parseOverlay(overlayText);
    diagnostics.push(...parsed.diagnostics);
    if (parsed.overlay) {
      const applied = applyOverlay(base.tools, parsed.overlay, { namespace, graphqlSchema: gqlSchema, lineOf: (s) => selectorLine(overlayText, s) });
      diagnostics.push(...applied.diagnostics);
      overlayResult = applied;
      // overlay `mock.order` on list tools (the mock model is built from the pre-overlay tools)
      const orders = Object.entries(parsed.overlay.tools ?? {}).filter(([, e]) => e.mock?.order);
      if (mockModel?.kind === 'openapi' && orders.length) {
        const mm = mockModel;
        applyMockOrder(mm, base.tools, (t) => orders.filter(([sel]) => matchesSelector(t as ToolDef, sel)).pop()?.[1].mock?.order);
      }
    }
  }

  const tools = overlayResult.tools.map((t) => finalize(t, namespace));
  const baseTools = base.tools.map((t) => finalize(structuredClone(t), namespace));
  const visible = tools.filter((t) => !t.hidden);
  const pythonStubs = { [namespace]: generateStubs(visible, namespace, { buildHash: hash }) };
  // one checked example per visible tool (contract-2 descriptions, docstrings; lint example_runs)
  const examples = await checkExamples(tools, mockModel);
  for (const t of tools) {
    const ex = examples.get(t.name);
    if (ex) t.checkedExample = { arguments: ex.arguments, source: ex.source, runs: ex.runs, conforms: ex.conforms, ...(ex.problem ? { problem: ex.problem } : {}), ...(ex.curatedProblem ? { curatedProblem: ex.curatedProblem } : {}) };
  }
  const report = lint(tools, { ...(input.options?.discovery ? { discovery: input.options.discovery } : {}), ...(input.options?.pinned ? { pinned: input.options.pinned } : {}), examples });
  stage('generate', 'ok');
  return {
    format,
    title: base.title,
    apiVersion: base.apiVersion,
    serverUrl: base.serverUrl,
    authHint: base.authHint,
    operationCount: base.operationCount,
    tools,
    baseTools,
    diagnostics,
    orphanedOverlayKeys: overlayResult.orphanedOverlayKeys,
    profiles: overlayResult.profiles,
    pythonStubs,
    mockModel,
    lint: report,
    specHash,
    overlayHash,
    hash,
    ok: !diagnostics.some((d) => d.severity === 'error'),
  };
}

/** The agent-visible definition hashed into `defHash`. */
export function agentDefinition(t: ToolDef): Record<string, unknown> {
  return { name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema ?? null, risk: t.risk, pySignature: t.pySignature };
}

/** Fills pyName, shaped outputSchema, pySignature and defHash. */
export function finalize(t: ToolDef, namespace: string): ToolDef {
  t.pyName = `${namespace}.${pyIdent(t.name)}`;
  if (t.shaping) {
    const shaped = shapeOutputSchema(t.outputSchema, t.shaping);
    if (shaped) t.outputSchema = shaped;
  }
  t.pySignature = pySignatureFor(t);
  t.defHash = jcsHash(agentDefinition(t));
  return t;
}

/**
 * A compile result under another Python namespace: exactly what compiling the same input with `namespace` gives.
 * The namespace (the server slug, `-` → `_`) reaches the output in three places only, all set after the tools
 * are built: each tool's `pyName` (`<ns>.<fn>`), a composite tool's `binding.namespace`, and the stubs (keyed by
 * namespace, whose first line names it). Nothing hashed depends on it (`defHash` hashes `pySignature`, which has
 * no namespace; the build hash is spec + overlay + compiler). So the import wizard compiles a spec once and
 * renames the result for whatever slug the server gets.
 */
export function withNamespace(r: CompileResult, namespace: string): CompileResult {
  const from = Object.keys(r.pythonStubs);
  if (from.length === 1 && from[0] === namespace) return r;
  return {
    ...r,
    tools: r.tools.map((t) => toolInNamespace(t, namespace)),
    baseTools: r.baseTools.map((t) => toolInNamespace(t, namespace)),
    pythonStubs: stubsInNamespace(r.pythonStubs, namespace),
  };
}

/** One tool of a result under another namespace (`withNamespace`, a tool at a time). */
export function toolInNamespace(t: ToolDef, namespace: string): ToolDef {
  return { ...t, pyName: `${namespace}.${pyIdent(t.name)}`, ...(t.binding.type === 'composite' ? { binding: { ...t.binding, namespace } } : {}) };
}

/** A result's stubs under another namespace (`withNamespace`). */
export function stubsInNamespace(stubs: Record<string, string>, namespace: string): Record<string, string> {
  const header = (pyi: string, old: string) => (pyi.startsWith(`# ${old}.pyi `) ? `# ${namespace}.pyi ${pyi.slice(`# ${old}.pyi `.length)}` : pyi);
  return Object.fromEntries(Object.entries(stubs).map(([ns, pyi]) => [namespace, header(pyi, ns)]));
}
