import * as z from 'zod';
import type { EndpointDef } from './endpoint.js';
import { pathParamNames } from './endpoint.js';
import { ALL_ENDPOINTS, type NamedEndpoint } from './routes.js';

/**
 * OpenAPI 3.1 from the REST contract (Admin MCP spec §5.1): one operation per registry endpoint, `operationId` = the
 * registry key (`servers.create`), JSON Schema 2020-12 from zod, and the contract's own facts as extensions
 * (`x-neurouter-key`, `x-neurouter-access`, `x-neurouter-kind`, `x-neurouter-tenant`). The Admin MCP compiles this
 * document with Neurouter's own compiler, and `GET /api/openapi.json` serves it to signed-in users.
 *
 * Pure and deterministic: the same registry gives the same document (the Admin MCP build hash depends on it).
 */

export type OpenApiDocument = Record<string, unknown> & { openapi: '3.1.0'; info: { title: string; version: string; description?: string }; paths: Record<string, Record<string, OpenApiOperation>>; components: { schemas: Record<string, unknown> } };
export type OpenApiOperation = Record<string, unknown> & { operationId: string; 'x-neurouter-key': string };

export interface OpenApiOptions {
  /** Document title and version (`info`). */
  title?: string;
  version?: string;
  /** `servers[0].url` (informational; the Admin MCP never calls it over HTTP). */
  serverUrl?: string;
  /** Endpoints to describe; default every registry endpoint. Host routes (`extensions.adminApi`) are added by the caller. */
  endpoints?: readonly NamedEndpoint[] | readonly { key: string; def: EndpointDef }[];
}

type Json = Record<string, unknown>;

/** `/api/servers/:id` → `/api/servers/{id}` */
export function openApiPath(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/** zod → JSON Schema 2020-12; `$defs` are hoisted to `components.schemas` under a per-operation prefix. */
function toSchema(s: z.ZodType, io: 'input' | 'output', prefix: string, components: Json): Json {
  const raw = z.toJSONSchema(s, { io, unrepresentable: 'any', target: 'draft-2020-12' }) as Json;
  delete raw.$schema;
  const defs = raw.$defs as Record<string, unknown> | undefined;
  if (!defs) return raw;
  delete raw.$defs;
  const rename = (name: string) => `${prefix}_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
  const rewrite = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(rewrite);
    if (!v || typeof v !== 'object') return v;
    const out: Json = {};
    for (const [k, x] of Object.entries(v as Json)) {
      if (k === '$ref' && typeof x === 'string' && x.startsWith('#/$defs/')) out[k] = `#/components/schemas/${rename(x.slice('#/$defs/'.length))}`;
      else out[k] = rewrite(x);
    }
    return out;
  };
  for (const [name, d] of Object.entries(defs)) components[rename(name)] = rewrite(d);
  return rewrite(raw) as Json;
}

function objectProps(schema: Json): { props: Record<string, Json>; required: Set<string> } {
  const props = (schema.properties as Record<string, Json> | undefined) ?? {};
  return { props, required: new Set((schema.required as string[] | undefined) ?? []) };
}

function successResponse(def: EndpointDef, prefix: string, components: Json): Json {
  const status = String(def.status);
  switch (def.kind) {
    case 'json':
      return { [status]: { description: def.summary.split('. ')[0]!.slice(0, 200) || 'OK', ...(def.response ? { content: { 'application/json': { schema: toSchema(def.response, 'output', prefix, components) } } } : {}) } };
    case 'empty':
      return { '204': { description: 'No content' } };
    case 'navigation':
      return { '302': { description: 'Browser navigation (redirect)' } };
    case 'sse':
      return { [status]: { description: 'Server-sent events', content: { 'text/event-stream': { schema: { type: 'string' } } } } };
    case 'download':
      return { [status]: { description: 'Attachment', content: { 'text/plain': { schema: { type: 'string' } } } } };
    case 'binary':
      return { [status]: { description: 'Bytes', content: { 'application/octet-stream': { schema: { type: 'string', contentEncoding: 'base64' } } } } };
  }
}

/** One operation per endpoint. */
export function endpointOperation(key: string, def: EndpointDef, components: Json): OpenApiOperation {
  const prefix = key.replace(/\./g, '_');
  const parameters: Json[] = [];
  const names = pathParamNames(def.path);
  const pathSchema = def.params ? objectProps(toSchema(def.params, 'input', prefix, components)) : { props: {}, required: new Set<string>() };
  for (const n of names) parameters.push({ name: n, in: 'path', required: true, schema: pathSchema.props[n] ?? { type: 'string' } });
  if (def.query) {
    const q = objectProps(toSchema(def.query, 'input', prefix, components));
    for (const [n, s] of Object.entries(q.props)) {
      const isArray = s.type === 'array' || (Array.isArray(s.anyOf) && (s.anyOf as Json[]).some((x) => x.type === 'array'));
      parameters.push({ name: n, in: 'query', required: q.required.has(n), schema: s, ...(typeof s.description === 'string' ? { description: s.description } : {}), ...(isArray ? { style: 'form', explode: true } : {}) });
    }
  }
  const op: OpenApiOperation = {
    operationId: key,
    summary: def.summary.slice(0, 200),
    description: def.summary,
    tags: [key.split('.')[0]!],
    ...(parameters.length ? { parameters } : {}),
    ...(def.body ? { requestBody: { required: !def.body.safeParse(undefined).success && !def.body.safeParse({}).success, content: { 'application/json': { schema: toSchema(def.body, 'input', prefix, components) } } } } : {}),
    responses: successResponse(def, prefix, components),
    'x-neurouter-key': key,
    'x-neurouter-access': [...def.access],
    'x-neurouter-kind': def.kind,
    'x-neurouter-tenant': def.tenant !== false,
  };
  return op;
}

/** The OpenAPI 3.1 document of the contract (or of the given endpoints). */
export function buildOpenApi(opts: OpenApiOptions = {}): OpenApiDocument {
  const components: Json = {};
  const paths: Record<string, Record<string, OpenApiOperation>> = {};
  for (const { key, def } of opts.endpoints ?? ALL_ENDPOINTS) {
    const p = openApiPath(def.path);
    (paths[p] ??= {})[def.method.toLowerCase()] = endpointOperation(key, def, components);
  }
  return {
    openapi: '3.1.0',
    info: { title: opts.title ?? 'Neurouter API', version: opts.version ?? '0.0.0', description: 'The Neurouter console API, generated from its contract. Console sessions only.' },
    ...(opts.serverUrl ? { servers: [{ url: opts.serverUrl }] } : {}),
    paths,
    components: { schemas: components },
  };
}
