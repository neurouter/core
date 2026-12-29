import { documentForFields, graphqlSchemaOf, pruneDocument, type DocumentLimits } from '@neurouter/compiler';
import type { ToolDef } from '@neurouter/shared';
import { strictInclude } from '../paging/fit.js';

/**
 * The URL a GraphQL tool call posts to: the environment's base URL plus the build's endpoint path,
 * unless the base URL already ends with that path. People paste the full endpoint as the base URL
 * (`https://api.example.com/api/graphql`); appending the path again would post to `/api/graphql/graphql`.
 */
export function graphqlCallUrl(baseUrl: string, endpointPath: string | undefined): URL {
  const base = new URL(baseUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const ep = (endpointPath ?? '').replace(/\/+$/, '');
  const path = ep && !basePath.endsWith(ep) ? basePath + ep : basePath || '/';
  return new URL(base.origin + path);
}

/**
 * The variables of a GraphQL tool call. An argument the caller left out but whose schema has a default
 * (`includeDeleted: Boolean! = false`) is sent with that default: builds compiled before the compiler
 * declared variable defaults (`$includeDeleted: Boolean!` with no `= false`) make it a required variable,
 * and the API refuses the call when it is omitted.
 */
export function graphqlVariables(tool: ToolDef, specArgs: Record<string, unknown>): Record<string, unknown> {
  if (tool.binding.type !== 'graphql') return {};
  const props = (tool.inputSchema.properties ?? {}) as Record<string, { default?: unknown }>;
  const renamed = tool.args?.renamed ?? {};
  const withDefaults: Record<string, unknown> = { ...specArgs };
  for (const [agentName, p] of Object.entries(props)) {
    const spec = renamed[agentName] ?? agentName;
    if (withDefaults[spec] === undefined && p && p.default !== undefined) withDefaults[spec] = p.default;
  }
  return Object.fromEntries(tool.binding.variables.map((v) => [v.name, withDefaults[v.arg]]).filter(([, v]) => v !== undefined));
}

const narrowed = new WeakMap<ToolDef, Map<string, string>>();

/**
 * The document a GraphQL call sends: the tool's own, or, when the agent asked for `fields`, one that selects only
 * those (read against the build's schema, so fields outside the default selection can be asked for). Paths that
 * name no field are left to the response projection, which reports them. Falls back to the tool's document when
 * the build carries no schema or no path names a field. The overlay's limits hold here too: `exclude`d and `redact`ed
 * paths are never selected (in the default document too), and with `response.strict` the rows select only fields inside `include` (the response
 * projection still applies after the call).
 */
export function graphqlDocument(tool: ToolDef, fields: readonly string[] | undefined, mockModel: () => unknown): string {
  if (tool.binding.type !== 'graphql') return '';
  // the default document never selects exclude/redact paths either
  const omit = documentLimits(tool).omit ?? [];
  const key = fields?.length ? [...fields].sort().join('\n') : '';
  let byFields = narrowed.get(tool);
  const hit = byFields?.get(key);
  if (hit !== undefined) return hit;
  const doc = omit.length ? pruneDocument(tool.binding.document, omit) : tool.binding.document;
  let out = doc;
  if (fields?.length) {
    try {
      const m = mockModel() as { kind?: string; schemaText?: string; format?: 'graphql-sdl' | 'graphql-introspection' } | null | undefined;
      if (m?.kind === 'graphql' && typeof m.schemaText === 'string' && m.format) {
        const opName = /^(?:query|mutation)\s+(\w+)/.exec(doc)?.[1] ?? tool.name;
        out = documentForFields(graphqlSchemaOf({ schemaText: m.schemaText, format: m.format }), tool.binding, opName, fields, documentLimits(tool))?.document ?? doc;
      }
    } catch {
      out = doc;
    }
  }
  if (!byFields) narrowed.set(tool, (byFields = new Map()));
  if (byFields.size < 64) byFields.set(key, out);
  return out;
}

/** The overlay paths a `fields` document may not select (`exclude`, `redact`) and, with `response.strict`, the ceiling (`include`). */
export function documentLimits(tool: ToolDef): DocumentLimits {
  const s = tool.shaping;
  const omit = [...(s?.exclude ?? []), ...(s?.redact ?? [])];
  const within = strictInclude(tool);
  return { ...(omit.length ? { omit } : {}), ...(within ? { within } : {}) };
}

