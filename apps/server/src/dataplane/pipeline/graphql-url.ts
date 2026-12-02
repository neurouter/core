import type { ToolDef } from '@neurouter/shared';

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
