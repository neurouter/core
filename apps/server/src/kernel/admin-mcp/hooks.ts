import { ADMIN_BASE_URL, type AdminOAuthScope } from '@neurouter/shared';
import { CLASSIFICATION, VIRTUAL_TOOLS, isExposed, type Classification, type ExposedEndpoint } from './classification.js';
import type { AdminTarget } from './policies.js';
import type { AdminTargetResolver } from './target.js';
import type { SystemUpstream } from './upstream.js';

/** Admin MCP rate limits (docs/admin-mcp.md): per credential (reads, writes) and per organization. */
export interface AdminLimits {
  readsPerMinute: number;
  writesPerMinute: number;
  orgPerMinute: number;
}

export const DEFAULT_ADMIN_LIMITS: AdminLimits = { readsPerMinute: 120, writesPerMinute: 30, orgPerMinute: 600 };

/** The classification of a built admin tool, from its source key (`operationId:<registry key>`). */
export function classOfToolKey(toolKey: string, host: Record<string, Classification> = {}): ExposedEndpoint | undefined {
  const key = toolKey.startsWith('operationId:') ? toolKey.slice('operationId:'.length) : toolKey;
  if (key.startsWith('admin.')) return VIRTUAL_TOOLS[key.slice('admin.'.length)];
  const c = host[key] ?? CLASSIFICATION[key];
  return isExposed(c) ? c : undefined;
}

/**
 * What the pipeline needs for calls on a system environment (`base_url = system:admin`). Wired in deps.ts; absent,
 * every call on a system environment is refused (fail closed).
 */
export interface AdminPipelineHooks {
  upstream: SystemUpstream;
  targets: AdminTargetResolver;
  host?: Record<string, Classification>;
  /** Per-plan limits (cloud); default `DEFAULT_ADMIN_LIMITS`. */
  limits(tenantId: string): Promise<AdminLimits> | AdminLimits;
  /** False when the deployment runs without policies (`NEUROUTER_POLICIES=off`): admin writes are then refused. */
  policiesOn: boolean;
}

export function isSystemEnvironment(env: { baseUrl: string }): boolean {
  return env.baseUrl === ADMIN_BASE_URL;
}

export function adminTargetOf(hooks: AdminPipelineHooks, tenantId: string, toolKey: string, args: Record<string, unknown>): Promise<AdminTarget> {
  return hooks.targets.resolve(tenantId, classOfToolKey(toolKey, hooks.host), args);
}

/** Effective admin scopes as a sorted list (for audit and whoami). */
export function sortedScopes(s: readonly AdminOAuthScope[]): AdminOAuthScope[] {
  return [...new Set(s)].sort();
}

/**
 * Whether any string in the values names the system server or environment (by id, or `_admin`): the Admin MCP never
 * reads or changes its own configuration. Too large to scan counts as a mention (fail closed).
 */
export function mentionsSystem(refs: ReadonlySet<string>, ...values: unknown[]): boolean {
  let budget = 20_000;
  const walk = (v: unknown): boolean => {
    if (--budget < 0) return true;
    if (typeof v === 'string') return refs.has(v) || v.startsWith('_admin/') || [...refs].some((r) => r.length > 8 && v.includes(r));
    if (Array.isArray(v)) return v.some(walk);
    if (v && typeof v === 'object') return Object.values(v as Record<string, unknown>).some(walk);
    return false;
  };
  return values.some(walk);
}
