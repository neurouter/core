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

/** A uuid's 32 hex digits (lowercase), or null for anything else. */
function uuidHex(s: string): string | null {
  return /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(s) ? s.replace(/-/g, '').toLowerCase() : null;
}

/**
 * Whether any string in the values names the system server or environment (by id, or `_admin`): the Admin MCP never
 * reads or changes its own configuration. Ids are compared the way the databases read them: Postgres `uuid` columns
 * accept upper case, braces, and hyphens anywhere between groups of four digits, so every spelling of a system id
 * counts (as does its 32 hex digits inside a longer string, e.g. Cedar text). Too large to scan counts as a mention
 * (fail closed).
 */
export function mentionsSystem(refs: ReadonlySet<string>, ...values: unknown[]): boolean {
  let budget = 20_000;
  const lower = [...refs].map((r) => r.toLowerCase());
  const hexes = [...refs].map(uuidHex).filter((h): h is string => h !== null);
  const walk = (v: unknown): boolean => {
    if (--budget < 0) return true;
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (lower.includes(s) || s.startsWith('_admin/') || lower.some((r) => r.length > 8 && s.includes(r))) return true;
      if (!hexes.length || s.length < 32) return false;
      const digits = s.replace(/[^0-9a-f]/g, '');
      return hexes.some((h) => digits.includes(h));
    }
    if (Array.isArray(v)) return v.some(walk);
    // property names too (records keyed by id)
    if (v && typeof v === 'object') return Object.entries(v as Record<string, unknown>).some(([k, x]) => walk(k) || walk(x));
    return false;
  };
  return values.some(walk);
}
