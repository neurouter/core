/**
 * MCP tool snapshot → Neurouter tools (docs/mcp-upstreams.md, "How tools are named and classified"). Every
 * upstream string is sanitized; risk follows the server's annotation trust; tools Neurouter cannot serve safely are
 * hidden with a diagnostic so the operator sees why.
 */
import { isCredentialOperation, type Diagnostic, type McpBinding, type ToolDef } from '@neurouter/shared';
import { snakeCase, toToolName, uniquify } from '../naming.js';
import { isObj, jcsHash, sha256Hex, type Obj } from '../util.js';
import { mcpRisk, type AnnotationTrust } from './risk.js';
import { MCP_DESCRIPTION_MAX, sanitizeSchemaStrings, sanitizeText, suspiciousSentences } from './sanitize.js';
import type { McpMockModel } from '../mock/model.js';
import type { McpSnapshot } from './snapshot.js';
import { scanHeaderParams, stripHeaderDecls } from './x-mcp-header.js';

/** JSON Schema dialects an input schema may declare (absent = 2020-12, the MCP default). */
const DIALECTS = new Set([
  'https://json-schema.org/draft/2020-12/schema',
  'https://json-schema.org/draft/2019-09/schema',
  'http://json-schema.org/draft-07/schema',
  'https://json-schema.org/draft-07/schema',
  'http://json-schema.org/draft-06/schema',
]);

/** Resource bounds for `$ref` resolution (MCP 2026-07-28 server/tools: refuse past these). */
export const MCP_SCHEMA_LIMITS = { maxDepth: 64, maxNodes: 5000 } as const;

export type { McpMockModel } from '../mock/model.js';

export interface McpCompileOutput {
  tools: ToolDef[];
  diagnostics: Diagnostic[];
  operationCount: number;
  title: string;
  apiVersion: string | null;
  serverUrl: string | null;
  mockModel: McpMockModel;
}

/** A name within 64 characters: longer names keep 57 and get a 6-character hash suffix, so they stay distinct. */
export function mcpToolName(upstream: string): string {
  const s = snakeCase(upstream).replace(/^[0-9_]+/, '');
  if (s.length <= 64) return toToolName(upstream);
  return `${toToolName(s.slice(0, 57))}_${sha256Hex(upstream).slice(0, 6)}`;
}

function humanize(name: string): string {
  const w = snakeCase(name).replace(/_/g, ' ').trim() || name;
  return w.charAt(0).toUpperCase() + w.slice(1);
}

/** Every `$ref` local and resolvable, within the depth and node bounds; else the reason. */
export function checkSchemaBounds(schema: Obj): string | null {
  let nodes = 0;
  const resolve = (ref: string): unknown => {
    if (!ref.startsWith('#')) return undefined;
    let cur: unknown = schema;
    for (const raw of ref.slice(1).split('/').slice(1)) {
      const seg = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
      cur = isObj(cur) ? cur[seg] : Array.isArray(cur) ? cur[Number(seg)] : undefined;
      if (cur === undefined) return undefined;
    }
    return cur;
  };
  const walk = (v: unknown, depth: number, refs: string[]): string | null => {
    if (++nodes > MCP_SCHEMA_LIMITS.maxNodes) return `the schema has more than ${MCP_SCHEMA_LIMITS.maxNodes} nodes (with references expanded)`;
    if (depth > MCP_SCHEMA_LIMITS.maxDepth) return `the schema nests deeper than ${MCP_SCHEMA_LIMITS.maxDepth} levels`;
    if (Array.isArray(v)) {
      for (const x of v) {
        const p = walk(x, depth + 1, refs);
        if (p) return p;
      }
      return null;
    }
    if (!isObj(v)) return null;
    if (typeof v.$ref === 'string') {
      const ref = v.$ref;
      if (!ref.startsWith('#')) return `the schema references "${ref.slice(0, 100)}" outside itself`;
      const target = resolve(ref);
      if (target === undefined) return `the schema reference "${ref.slice(0, 100)}" does not resolve`;
      // a cycle is legal JSON Schema: count it once, never expand it again on the same path
      if (!refs.includes(ref)) {
        const p = walk(target, depth + 1, [...refs, ref]);
        if (p) return p;
      }
    }
    for (const [k, x] of Object.entries(v)) {
      if (k === '$defs' || k === 'definitions' || k === '$ref') continue;
      if (x && typeof x === 'object') {
        const p = walk(x, depth + 1, refs);
        if (p) return p;
      }
    }
    return null;
  };
  return walk(schema, 0, []);
}

function typeName(s: unknown): string {
  if (!isObj(s)) return 'any';
  if (typeof s.type === 'string') return s.type;
  if (Array.isArray(s.type)) return [...s.type].map(String).sort().join('|');
  if (typeof s.$ref === 'string') return 'ref';
  return 'any';
}

export interface McpCompileOptions {
  annotationTrust?: AnnotationTrust;
  maxTools: number;
}

export function compileMcp(snapshot: McpSnapshot, opts: McpCompileOptions): McpCompileOutput {
  const trust = opts.annotationTrust ?? 'verify';
  const diagnostics: Diagnostic[] = [];
  type Draft = Omit<ToolDef, 'name' | 'pySignature' | 'defHash'> & { baseName: string };
  const drafts: Draft[] = [];
  const mock: McpMockModel = { kind: 'mcp', tools: {} };
  const seen = new Set<string>();
  snapshot.tools.forEach((raw, index) => {
    const pointer = `/tools/${index}`;
    if (!isObj(raw) || typeof raw.name !== 'string' || !raw.name) {
      diagnostics.push({ severity: 'warning', code: 'schema_invalid', message: `tool ${index} has no name and is skipped`, pointer });
      return;
    }
    const upstreamName = raw.name;
    if (seen.has(upstreamName)) {
      diagnostics.push({ severity: 'warning', code: 'name_collision', message: `the server lists "${upstreamName}" more than once; the first is kept`, pointer });
      return;
    }
    seen.add(upstreamName);
    const hidden: string[] = [];
    const hide = (code: string, message: string) => {
      hidden.push(code);
      diagnostics.push({ severity: 'warning', code, message, pointer });
    };
    const annotations = isObj(raw.annotations) ? (raw.annotations as Obj) : undefined;
    const rawTitle = typeof raw.title === 'string' ? raw.title : typeof annotations?.title === 'string' ? (annotations.title as string) : '';
    const title = sanitizeText(rawTitle, 200).text || humanize(upstreamName);
    const desc = sanitizeText(typeof raw.description === 'string' ? raw.description : '', MCP_DESCRIPTION_MAX);
    if (desc.cut) diagnostics.push({ severity: 'info', code: 'description_length', message: `${upstreamName}: the description is longer than ${MCP_DESCRIPTION_MAX} characters and was cut`, pointer: `${pointer}/description` });
    const description = desc.text || title;
    if (!desc.text) diagnostics.push({ severity: 'warning', code: 'description_missing', message: `${upstreamName} has no description`, pointer });

    // input schema: an object schema, a known dialect, local references within bounds
    let input: Obj = isObj(raw.inputSchema) ? structuredClone(raw.inputSchema as Obj) : {};
    if (!isObj(raw.inputSchema)) hide('schema_invalid', `${upstreamName} has no input schema and is hidden`);
    else if (input.type !== undefined && input.type !== 'object') hide('schema_invalid', `${upstreamName}: the input schema is not an object schema and the tool is hidden`);
    if (typeof input.$schema === 'string' && !DIALECTS.has(input.$schema.replace(/#$/, ''))) hide('schema_dialect', `${upstreamName}: the input schema dialect ${input.$schema} is not supported; the tool is hidden`);
    const bounds = hidden.length ? null : checkSchemaBounds(input);
    if (bounds) hide('schema_too_complex', `${upstreamName}: ${bounds}; the tool is hidden`);

    const headers = scanHeaderParams(input);
    if (!headers.ok) hide('mcp_header_invalid', `${upstreamName}: ${headers.problem}. The MCP specification requires dropping this tool; it is hidden`);

    const execution = isObj(raw.execution) ? (raw.execution as Obj) : undefined;
    const taskSupport = execution?.taskSupport === 'required' || execution?.taskSupport === 'optional' ? (execution.taskSupport as 'required' | 'optional') : undefined;
    if (taskSupport === 'required') hide('task_required_unsupported', `${upstreamName} only runs as a task, which Neurouter does not call yet; it is hidden`);

    // the agent sees sanitized text without x-mcp-header and without the dialect line
    const suspicious = [...suspiciousSentences(description), ...suspiciousSentences(title)];
    input = stripHeaderDecls(input);
    delete input.$schema;
    if (input.type === undefined) input.type = 'object';
    if (!isObj(input.properties)) input.properties = {};
    suspicious.push(...sanitizeSchemaStrings(input));
    let output: Obj | undefined;
    if (isObj(raw.outputSchema)) {
      output = structuredClone(raw.outputSchema as Obj);
      delete output.$schema;
      const ob = checkSchemaBounds(output);
      if (ob || (output.type !== undefined && output.type !== 'object')) {
        diagnostics.push({ severity: 'info', code: 'output_schema_ignored', message: `${upstreamName}: the output schema is not used (${ob ?? 'not an object schema'})`, pointer: `${pointer}/outputSchema` });
        output = undefined;
      } else suspicious.push(...sanitizeSchemaStrings(output));
    }
    if (suspicious.length) diagnostics.push({ severity: 'warning', code: 'description_suspicious', message: `${upstreamName}: the server's text looks like instructions to the model: "${suspicious[0]}". Review it, then accept it or replace it with an overlay`, pointer });

    const { risk, note } = mcpRisk(upstreamName, description, annotations, trust);
    const baseName = mcpToolName(upstreamName);
    const required = Array.isArray(input.required) ? (input.required as unknown[]).filter((x): x is string => typeof x === 'string').sort() : [];
    const argTypes: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.properties as Obj)) argTypes[k] = typeName(v);
    const binding: McpBinding = {
      type: 'mcp',
      toolName: upstreamName,
      ...(headers.ok && headers.params.length ? { headerParams: headers.params } : {}),
      ...(taskSupport ? { taskSupport } : {}),
      ...(annotations ? { annotations } : {}),
      outputSchemaPresent: output !== undefined,
      upstream: {
        hash: jcsHash({ name: upstreamName, title: raw.title ?? null, description: raw.description ?? null, inputSchema: raw.inputSchema ?? null, outputSchema: raw.outputSchema ?? null, annotations: raw.annotations ?? null, execution: raw.execution ?? null }),
        descriptionHash: sha256Hex(description),
        inputSchemaHash: jcsHash(raw.inputSchema ?? null),
        required,
        argTypes,
        risk,
        ...(note ? { riskNote: note } : {}),
        headers: headers.ok ? headers.params.map((p) => `${p.path.join('.')}=${p.header}`) : [],
        ...(suspicious.length ? { suspicious: [...new Set(suspicious)].slice(0, 5) } : {}),
        outputSchemaPresent: output !== undefined,
      },
    };
    const draft: Draft = {
      baseName,
      pyName: '',
      title,
      description,
      kind: 'mcp',
      inputSchema: input,
      ...(output ? { outputSchema: output } : {}),
      binding,
      risk,
      tags: ['mcp'],
      hidden: hidden.length > 0,
      pinned: false,
      deprecated: false,
      examples: [],
      sourceRef: { mcpTool: upstreamName, pointer },
      overlayApplied: [],
      key: `mcp:${upstreamName}`,
    };
    if (!hidden.length && isCredentialOperation({ name: baseName, binding: { type: 'mcp' }, inputSchema: input as never, outputSchema: (output ?? null) as never })) {
      draft.hidden = true;
      draft.tags = [...draft.tags, 'auth'];
      diagnostics.push({ severity: 'info', code: 'credential_operation_hidden', message: `${upstreamName} exchanges credentials and is hidden from agents`, pointer });
    }
    drafts.push(draft);
    mock.tools[upstreamName] = output ? { outputSchema: output } : {};
  });
  if (drafts.length > opts.maxTools) {
    diagnostics.push({ severity: 'error', code: 'too_many_tools', message: `The server lists ${drafts.length} tools; the limit is ${opts.maxTools}.` });
    drafts.length = opts.maxTools;
  }
  const { names, collided } = uniquify(drafts.map((d) => d.baseName));
  for (const i of collided) diagnostics.push({ severity: 'warning', code: 'name_collision', message: `Tool name "${drafts[i]!.baseName}" is used more than once; "${(drafts[i]!.binding as McpBinding).toolName}" is named "${names[i]}"` });
  const tools = drafts.map(({ baseName: _b, ...d }, i) => ({ ...d, name: names[i]!, pySignature: '', defHash: '' }));
  const info = snapshot.serverInfo ?? {};
  return {
    tools,
    diagnostics,
    operationCount: snapshot.tools.length,
    title: (typeof info.title === 'string' && info.title) || (typeof info.name === 'string' && info.name) || 'MCP server',
    apiVersion: typeof info.version === 'string' ? info.version : null,
    serverUrl: snapshot.source.url || null,
    mockModel: mock,
  };
}
