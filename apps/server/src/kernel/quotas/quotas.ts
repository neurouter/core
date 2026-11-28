/**
 * Quota hooks (multi-tenancy spec §1.4, §6.2): the `QuotaEnforcer` contract and the console-side denial
 * mapping, shared by both planes. Re-exported from `extensions.ts`, the public extension surface.
 * Core's default enforcer allows everything; core never meters or counts on its own.
 */
import { AppError } from '../lib/errors.js';
import type { TenantRef } from '../tenancy/types.js';

export type QuotaOp =
  | { kind: 'tool_call'; via: 'direct' | 'call_tool' | 'script' | 'eval' }
  | { kind: 'script_start' }
  | { kind: 'eval_run'; taskRuns: number }
  | { kind: 'create'; resource: 'server' | 'environment' | 'api_key' | 'member' | 'oauth_grant' }
  | { kind: 'mock_write'; bytes: number };

export type QuotaDenial = { allowed: false; code: 'quota_exceeded' | 'plan_required' | 'tenant_suspended' | 'budget_cap'; meter?: string; retryAfterMs?: number; message: string; upgradeUrl?: string };

export type QuotaDecision = { allowed: true } | QuotaDenial;

/** Core default: always allowed. */
export interface QuotaEnforcer {
  check(t: TenantRef, op: QuotaOp): Promise<QuotaDecision>;
}

export const DEFAULT_QUOTAS: QuotaEnforcer = { check: async () => ({ allowed: true }) };

/** Problem extensions of a denial: `quotaCode` (the decision's code; the problem keeps its own `code`), `meter`, `upgradeUrl`. */
function denialExtensions(reason: string, d: QuotaDenial): Record<string, unknown> {
  return { reason, quotaCode: d.code, ...(d.meter ? { meter: d.meter } : {}), ...(d.upgradeUrl ? { upgradeUrl: d.upgradeUrl } : {}) };
}

/**
 * Console API gate: resolves when allowed, else throws the problem for the operation. Creates → 403 with
 * `reason: 'plan_limit'`; eval runs → 429 with `reason: 'quota_exceeded'` (and `Retry-After` when the decision has one).
 */
export async function assertQuota(quotas: QuotaEnforcer, tenant: TenantRef, op: Extract<QuotaOp, { kind: 'create' | 'eval_run' }>): Promise<void> {
  const d = await quotas.check(tenant, op);
  if (d.allowed) return;
  if (op.kind === 'create') throw new AppError('forbidden', d.message, { extensions: denialExtensions('plan_limit', d) });
  const retry = d.retryAfterMs !== undefined ? Math.max(1, Math.ceil(d.retryAfterMs / 1000)) : null;
  throw new AppError('rate_limited', d.message, { extensions: denialExtensions('quota_exceeded', d), ...(retry !== null ? { headers: { 'retry-after': String(retry) } } : {}) });
}
