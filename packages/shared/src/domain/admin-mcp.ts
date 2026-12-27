import * as z from 'zod';

/**
 * Admin MCP (docs/admin-mcp.md): one MCP server per organization through which an agent configures Neurouter as the
 * person who connected it. Shared by the server, the console and the docs.
 */

/** The system server's slug. `_` never appears in a server slug (`^[a-z][a-z0-9-]{1,38}[a-z0-9]$`), so it can't clash. */
export const ADMIN_SERVER_SLUG = '_admin';
/** The system server's one environment. */
export const ADMIN_ENV_SLUG = 'admin';
/** The base URL of the system environment: calls go to the in-process control plane, never over the network. */
export const ADMIN_BASE_URL = 'system:admin';

/** Scope ceiling values of the organization switch (`settings.adminMcp.maxScopes`). */
export const AdminScopeName = z.enum(['read', 'write', 'keys', 'secrets']);
export type AdminScopeName = z.infer<typeof AdminScopeName>;

/** OAuth / API key scopes of the admin resource. `admin:read` is always included. */
export const AdminOAuthScope = z.enum(['admin:read', 'admin:write', 'admin:keys', 'admin:secrets']);
export type AdminOAuthScope = z.infer<typeof AdminOAuthScope>;
export const ADMIN_OAUTH_SCOPES = AdminOAuthScope.options;

export const ADMIN_SCOPE_DESCRIPTIONS: Record<AdminOAuthScope, string> = {
  'admin:read': 'Read servers, environments, policies, keys (without tokens), audit, traces and settings',
  'admin:write': 'Change servers, specs, overlays, environments, policies (risky changes need your approval in Neurouter)',
  'admin:keys': 'Create, rename and revoke API keys; block OAuth clients and revoke grants (tokens are shown only to you)',
  'admin:secrets': 'Ask you to enter secret values in Neurouter and delete stored secrets (the agent never sees a value)',
};

export function adminScopeOf(name: AdminScopeName): AdminOAuthScope {
  return `admin:${name}` as AdminOAuthScope;
}

/** `admin:keys` → `keys` */
export function adminScopeName(scope: AdminOAuthScope): AdminScopeName {
  return scope.slice('admin:'.length) as AdminScopeName;
}

/** Parses a space-separated admin scope string; null when any scope is unknown. `admin:read` is always added. */
export function parseAdminScope(scope: string | null | undefined): AdminOAuthScope[] | null {
  const parts = (scope ?? '').split(/\s+/).filter(Boolean);
  for (const p of parts) if (!(ADMIN_OAUTH_SCOPES as readonly string[]).includes(p)) return null;
  return ADMIN_OAUTH_SCOPES.filter((s) => s === 'admin:read' || parts.includes(s));
}

/** Deployment mode (`NEUROUTER_ADMIN_MCP`): `off` (no Admin MCP), `read` (write scopes ignored), `on`. */
export const AdminMcpMode = z.enum(['off', 'read', 'on']);
export type AdminMcpMode = z.infer<typeof AdminMcpMode>;

/** The organization switch and scope ceiling (`settings.adminMcp`), console only. */
export const AdminMcpSettings = z.object({ enabled: z.boolean(), maxScopes: z.array(AdminScopeName) });
export type AdminMcpSettings = z.infer<typeof AdminMcpSettings>;
export const DEFAULT_ADMIN_MCP_SETTINGS: AdminMcpSettings = { enabled: false, maxScopes: ['read'] };

/** Scopes a role may grant: viewers read only; admins and owners everything. */
export function adminScopesForRole(role: 'owner' | 'admin' | 'viewer'): AdminOAuthScope[] {
  return role === 'viewer' ? ['admin:read'] : [...ADMIN_OAUTH_SCOPES];
}

/**
 * The scopes a credential can use right now: what it was granted ∩ the organization's ceiling ∩ the deployment mode
 * (`read` drops every write scope). `admin:read` always stays.
 */
export function effectiveAdminScopes(granted: readonly string[], ceiling: readonly AdminScopeName[], mode: AdminMcpMode): AdminOAuthScope[] {
  return ADMIN_OAUTH_SCOPES.filter((s) => {
    if (s === 'admin:read') return true;
    if (mode !== 'on') return false;
    return granted.includes(s) && ceiling.includes(adminScopeName(s));
  });
}
