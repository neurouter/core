import type { AdminOAuthScope } from '@neurouter/shared';
import type { TenantRole } from '../tenancy/types.js';

/**
 * The built-in admin policy layer of the Admin MCP (docs/admin-mcp.md, "Safety model"). Evaluated before the
 * organization's own admin layer (the system environment's policy set, console only) and never editable. The
 * organization's gateway policy layer does not apply to admin tools.
 *
 * - Scope gates: a tool tagged `area:keys` needs `admin:keys`, `area:secrets` needs `admin:secrets`, any other write
 *   needs `admin:write` (`context.scopes` holds the scopes in effect).
 * - Approvals (one-call approvals, docs/approvals.md): destructive tools, security-relevant tools, and prod-capable
 *   tools on a prod or organization-wide target need a person to approve on the console page. The user may approve
 *   their own agent's action (`@self_approve`), in a browser session, never with the agent's token. Deleting a
 *   server that has prod environments needs an owner.
 * - `@approval_when` says, for tool search, when an approval that depends on the call applies (policy-marks.ts).
 */
export const ADMIN_BUILTIN_CEDAR = `@id("admin-scope-write")
@message("This change needs the admin:write scope. Reconnect the agent with it (your role and the organization's ceiling still apply).")
forbid (principal, action, resource)
when { resource.write && !resource.tags.contains("area:keys") && !resource.tags.contains("area:secrets") && !context.scopes.contains("admin:write") };

@id("admin-scope-keys")
@message("Managing API keys and OAuth access needs the admin:keys scope.")
forbid (principal, action, resource)
when { resource.tags.contains("area:keys") && !context.scopes.contains("admin:keys") };

@id("admin-scope-secrets")
@message("Secrets need the admin:secrets scope.")
forbid (principal, action, resource)
when { resource.tags.contains("area:secrets") && !context.scopes.contains("admin:secrets") };

@id("admin-destructive")
@approval("role:admin")
@self_approve("true")
@ttl("PT15M")
@message("This change can't be undone. Confirm it in Neurouter.")
forbid (principal, action, resource)
when { resource.destructive };

@id("admin-security")
@approval("role:admin")
@self_approve("true")
@ttl("PT15M")
@approval_when("only with arguments that change who can do what")
@message("This change affects who can do what. Confirm it in Neurouter.")
forbid (principal, action, resource)
when { resource.tags.contains("risk:security") || context.target.security };

@id("admin-prod")
@approval("role:admin")
@self_approve("true")
@ttl("PT15M")
@approval_when("only when it changes production (a prod environment, or a server a prod environment follows)")
@message("This change affects production. Confirm it in Neurouter.")
forbid (principal, action, resource)
when { resource.tags.contains("risk:prod-capable") && context.target.prod && context.target.gated };

@id("admin-owner")
@approval("role:owner")
@self_approve("true")
@ttl("PT15M")
@approval_when("only when the server has production environments")
@message("Deleting a server with production environments needs an owner's approval.")
forbid (principal, action, resource)
when { resource.tags.contains("risk:owner-if-prod") && context.target.prod };
`;

/** `context.target` of an admin call (docs/admin-mcp.md): what the call changes. An unknown target counts as prod. */
export interface AdminTarget {
  scope: 'environment' | 'server' | 'org' | 'none';
  envKind?: string;
  prod: boolean;
  /** The call adds power (a prod-capable tool's `gated` rule; true when the tool has none). */
  gated: boolean;
  /** The arguments make the call security-relevant (e.g. pin_build with acknowledgePolicyErrors). */
  security: boolean;
}

/**
 * What tool search knows of a call's `context.target` before its arguments are (null: unknown): policy marks evaluate
 * the built-in rules with it, so a rule that can't apply marks nothing and one that may apply says so.
 */
export interface DiscoveryTarget {
  scope: AdminTarget['scope'] | null;
  prod: boolean | null;
  gated: boolean | null;
  security: boolean | null;
  /** Present (unknown) when the target may be an environment. */
  envKind?: null;
}

export const NO_TARGET: AdminTarget = { scope: 'none', prod: false, gated: false, security: false };

/** The scope a tool's tags require (`admin:read` for reads). */
export function requiredAdminScope(tool: { tags: readonly string[]; risk: { write: boolean } }): AdminOAuthScope {
  if (tool.tags.includes('area:keys')) return 'admin:keys';
  if (tool.tags.includes('area:secrets')) return 'admin:secrets';
  return tool.risk.write ? 'admin:write' : 'admin:read';
}

/** Whether a role has every capability an endpoint lists (any one of them, as the console's gate). */
export function roleAllows(role: TenantRole | null | undefined, access: readonly string[], has: (role: TenantRole, cap: string) => boolean): boolean {
  if (!access.length || access.includes('user')) return true;
  if (!role) return false;
  return access.some((a) => has(role, a));
}
