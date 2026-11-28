import type { FastifyRequest } from 'fastify';
import { assertQuota } from '../../kernel/quotas/quotas.js';
import { requireTenant } from '../auth/guards.js';
import type { ApiContext } from './context.js';

/** Create gate (spec §6.2): 403 `reason: 'plan_limit'` before anything is written when the quota hook denies. */
export async function assertCreateQuota(c: Pick<ApiContext, 'quotas'>, req: FastifyRequest, resource: 'server' | 'environment' | 'api_key' | 'member'): Promise<void> {
  if (c.quotas) await assertQuota(c.quotas, requireTenant(req).tenant, { kind: 'create', resource });
}
