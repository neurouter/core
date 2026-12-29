import { createHash } from 'node:crypto';
import { ALL_ENDPOINTS, buildOpenApi, endpointOperation, openApiPath, type EndpointDef, type OpenApiDocument } from '@neurouter/shared';
import { CLASSIFICATION, VIRTUAL_TOOLS, isExposed, toolTags, type Classification, type ExposedEndpoint } from './classification.js';

/**
 * The Admin MCP build input (docs/admin-mcp.md, "How the tools are made"): the OpenAPI 3.1 document of the exposed
 * endpoints (generated from the REST contract, so the tools can't drift from the API) and the overlay that names,
 * describes, tags and marks them. Both are deterministic: the system build is redone when their hash changes.
 *
 * Only exposed endpoints are in the document, so a console-only endpoint is not a hidden tool: it is not a tool at all.
 */

type Json = Record<string, unknown>;

/** A host endpoint (`extensions.adminApi`) with its classification. */
export interface HostAdminEndpoint {
  key: string;
  def: EndpointDef;
  classification: Classification;
}

export interface AdminBuildInput {
  /** OpenAPI 3.1 JSON (the spec revision content). */
  spec: string;
  /** Overlay (JSON, which the YAML overlay parser reads). */
  overlay: string;
  /** sha256 over both (the system build is redone when it changes). */
  hash: string;
  /** Exposed registry keys, in document order. */
  keys: string[];
}

/** Removes `a.b.c` from an object schema, through `anyOf`/`oneOf`/`allOf` branches. */
export function pruneSchemaPath(schema: unknown, path: readonly string[]): void {
  if (!schema || typeof schema !== 'object' || !path.length) return;
  const s = schema as Json;
  for (const k of ['anyOf', 'oneOf', 'allOf'] as const) if (Array.isArray(s[k])) for (const b of s[k] as unknown[]) pruneSchemaPath(b, path);
  const props = s.properties as Json | undefined;
  if (!props) return;
  const [head, ...rest] = path as [string, ...string[]];
  if (!(head in props)) return;
  if (!rest.length) {
    delete props[head];
    if (Array.isArray(s.required)) s.required = (s.required as string[]).filter((r) => r !== head);
    return;
  }
  pruneSchemaPath(props[head], rest);
}

/** What an `id` path parameter names, by area (agent-facing parameter descriptions). */
const ID_OF: Record<string, string> = {
  servers: 'The server id (from list_servers).',
  opsTools: 'The server id (from list_servers).',
  specs: 'The id (a server id for list/reimport, a spec revision id otherwise).',
  builds: 'The id (a server id for list_builds, a build id otherwise).',
  tools: 'The id (a server id for list_tools and search_api_tools, a tool id from list_tools otherwise).',
  overlays: 'The id (a server id, or an overlay revision id for get_overlay_version).',
  environments: 'The environment id (from list_environments), or the server id for list_environments and create_environment, or the spec preview id for test_preview_connection.',
  writeSwitches: 'The server id (from list_servers).',
  policies: 'The environment id (from list_environments), or the server id for get_cedar_schema.',
  keys: 'The API key id (from list_api_keys).',
  oauthClients: 'The OAuth client id (from list_oauth_clients).',
  oauthGrants: 'The grant id (from list_oauth_grants).',
  tasks: 'The task id (from list_tasks).',
  scripts: 'The script run id (from get_task).',
  inbox: 'The issue id (from list_issues).',
  approvals: 'The approval id (from the approval_pending answer).',
  evals: 'The id (a server id for list_eval_suites and generate_eval_suite, a suite, task or run id otherwise).',
  readiness: 'The server id (from list_servers).',
  suggestions: 'The id (an eval run id for list_suggestions, a suggestion id otherwise).',
  audit: 'The audit event id (from list_audit).',
  modelProviders: 'The model provider id (from list_model_providers).',
  admin: 'The id.',
};

/** Descriptions for parameters the contract leaves undescribed (lint `params_described`). */
const PARAM_DESCRIPTIONS: Record<string, string> = {
  cursor: 'Opaque cursor from the previous page (next_cursor); omit for the first page.',
  limit: 'Maximum number of items to return.',
  serverId: 'The server id (from list_servers).',
  environmentId: 'The environment id (from list_environments).',
  buildId: 'A build id (from list_builds).',
  toolName: 'The tool name as agents see it (from list_tools).',
  auditId: 'The audit id of the call (from list_audit or get_task).',
  groupId: 'The need group id (from list_needs).',
  reportId: 'The need report id (from get_need_group).',
  taskRunId: 'The attempt id (from list_eval_run_tasks).',
  simulationId: 'The simulation id (from simulate_policy).',
  rev: 'The revision number.',
  name: 'The name.',
  confirm: 'The slug of what is deleted, to confirm it.',
  from: 'Start of the time range (ISO-8601).',
  to: 'End of the time range (ISO-8601).',
  q: 'Search text.',
  query: 'Search text.',
  status: 'Filter by status.',
  tool: 'Filter by tool name.',
  customerId: 'The customer id.',
  waitSeconds: 'How long to wait for the job to finish, in seconds (0–25).',
};

function describeParams(op: Json, key: string): void {
  const area = key.split('.')[0]!;
  for (const p of (op.parameters as Json[] | undefined) ?? []) {
    const schema = (p.schema ?? {}) as Json;
    if (typeof p.description === 'string' && p.description) continue;
    const name = String(p.name);
    const d = name === 'id' ? (ID_OF[area] ?? 'The id.') : (PARAM_DESCRIPTIONS[name] ?? (typeof schema.description === 'string' ? schema.description : `The ${name.replace(/([A-Z])/g, ' $1').toLowerCase()}.`));
    p.description = d;
    if (!schema.description) schema.description = d;
  }
  // body properties: describe the undescribed top-level ones with the generic names
  const body = ((op.requestBody as Json | undefined)?.content as Json | undefined)?.['application/json'] as Json | undefined;
  const props = ((body?.schema as Json | undefined)?.properties ?? {}) as Record<string, Json>;
  for (const [n, s] of Object.entries(props)) {
    if (s && typeof s === 'object' && !s.description) s.description = PARAM_DESCRIPTIONS[n] ?? `The ${n.replace(/([A-Z])/g, ' $1').toLowerCase()}.`;
  }
}

/** The virtual operations (hand-written tools) as OpenAPI operations under `/_admin/`. */
function virtualOperations(): Record<string, Record<string, Json>> {
  const out: Record<string, Record<string, Json>> = {};
  const add = (name: string, op: Json) => {
    const v = VIRTUAL_TOOLS[name]!;
    (out[v.path] ??= {})[v.method.toLowerCase()] = { operationId: `admin.${name}`, summary: v.summary, description: v.description, tags: ['admin'], 'x-neurouter-key': `admin.${name}`, 'x-neurouter-access': ['user'], 'x-neurouter-kind': 'json', 'x-neurouter-tenant': true, ...op };
  };
  const anyObject = { type: 'object', additionalProperties: true };
  add('whoami', { responses: { '200': { description: 'Who the agent acts as', content: { 'application/json': { schema: anyObject } } } } });
  add('get_job', {
    parameters: [{ name: 'id', in: 'path', required: true, description: 'The job id (jobId from the call that started it).', schema: { type: 'string', minLength: 1, maxLength: 128, description: 'The job id (jobId from the call that started it).' } }],
    requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { waitSeconds: { type: 'integer', minimum: 0, maximum: 25, default: 20, description: PARAM_DESCRIPTIONS.waitSeconds } }, additionalProperties: false } } } },
    responses: { '200': { description: 'The job', content: { 'application/json': { schema: anyObject } } } },
  });
  add('rotate_api_key', {
    parameters: [{ name: 'id', in: 'path', required: true, description: 'The API key id to rotate (from list_api_keys).', schema: { type: 'string', minLength: 1, maxLength: 128, description: 'The API key id to rotate (from list_api_keys).' } }],
    requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 100, description: 'Name of the new key (default: the old name with " (rotated)").' } }, additionalProperties: false } } } },
    responses: { '200': { description: 'The new key and its reveal link', content: { 'application/json': { schema: anyObject } } } },
  });
  return out;
}

function riskOf(c: ExposedEndpoint, method: string): Json {
  const write = c.class !== 'R';
  return { readOnly: !write, write, destructive: c.class === 'D', idempotent: !write || ['PUT', 'DELETE'].includes(method), openWorld: (c.tags ?? []).includes('risk:open-world') };
}

const BUILDER_AREAS = new Set(['servers', 'opsTools', 'specs', 'builds', 'tools', 'overlays', 'environments', 'writeSwitches']);

/** The generated document and overlay. `host`: endpoints a host adds (`extensions.adminApi`, e.g. cloud four-eyes). */
export function adminBuildInput(opts: { host?: readonly HostAdminEndpoint[]; version?: string } = {}): AdminBuildInput {
  const classes: Record<string, Classification> = { ...CLASSIFICATION };
  const endpoints: { key: string; def: EndpointDef }[] = [];
  for (const { key, def } of ALL_ENDPOINTS) if (isExposed(classes[key])) endpoints.push({ key, def });
  for (const h of opts.host ?? []) {
    classes[h.key] = h.classification;
    if (isExposed(h.classification)) endpoints.push({ key: h.key, def: h.def });
  }
  const doc: OpenApiDocument = buildOpenApi({ title: 'Neurouter Admin', version: opts.version ?? '1', endpoints });
  doc.info.description = 'Configure and use Neurouter as the person who connected the agent. Generated from the console API contract.';
  // host endpoints whose paths are outside the registry still get an operation (same generator)
  for (const [path, ops] of Object.entries(virtualOperations())) doc.paths[path] = ops as never;
  const tools: Record<string, Json> = {};
  const profiles: Record<string, Set<string>> = { observer: new Set(), operator: new Set(), builder: new Set() };
  const entries: Array<{ key: string; method: string; op: Json; c: ExposedEndpoint }> = [];
  for (const [path, ops] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(ops)) {
      const key = String((op as Json)['x-neurouter-key']);
      const c = key.startsWith('admin.') ? VIRTUAL_TOOLS[key.slice('admin.'.length)]! : (classes[key] as ExposedEndpoint);
      entries.push({ key, method: method.toUpperCase(), op: op as Json, c });
      void path;
    }
  }
  for (const { key, method, op, c } of entries) {
    for (const p of c.hideArgs ?? []) {
      const body = ((op.requestBody as Json | undefined)?.content as Json | undefined)?.['application/json'] as Json | undefined;
      pruneSchemaPath(body?.schema, p.split('.'));
    }
    describeParams(op, key);
    op.description = c.description;
    if (c.object) op['x-neurouter-list'] = false;
    tools[`operationId:${key}`] = {
      name: c.tool,
      description: c.description,
      tags: toolTags(c),
      risk: riskOf(c, method),
      ...(c.pinned ? { pinned: true } : {}),
      ...(c.response ? { response: c.response } : {}),
    };
    const area = key.split('.')[0]!;
    if (c.class === 'R') for (const p of Object.values(profiles)) p.add(c.tool);
    else {
      const sensitive = c.scope !== 'write' || area === 'policies' || area === 'keys';
      if (!sensitive) profiles.operator!.add(c.tool);
      if (BUILDER_AREAS.has(area) || c.tool === 'request_secret' || c.tool === 'get_job') profiles.builder!.add(c.tool);
    }
    for (const pr of c.profiles ?? []) profiles[pr]!.add(c.tool);
  }
  const overlay = {
    overlay: 1,
    info: { title: 'Neurouter Admin MCP', notes: 'Generated from the Admin MCP classification; not editable.' },
    tools,
    profiles: Object.fromEntries(Object.entries(profiles).map(([k, v]) => [k, { tools: [...v].sort() }])),
  };
  const spec = JSON.stringify(doc);
  const overlayText = JSON.stringify(overlay, null, 1);
  const hash = createHash('sha256').update(spec).update('\n').update(overlayText).digest('hex');
  return { spec, overlay: overlayText, hash, keys: entries.map((e) => e.key) };
}

/** The operation of one key, for tests and docs. */
export function adminOperation(key: string, def: EndpointDef): { path: string; op: Json } {
  return { path: openApiPath(def.path), op: endpointOperation(key, def, {}) };
}
