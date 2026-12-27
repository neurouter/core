import type { Kysely } from 'kysely';
import type { MainDB } from '../db/schema.js';
import { argOf, type ExposedEndpoint, type TargetRule } from './classification.js';
import { NO_TARGET, type AdminTarget } from './policies.js';

/**
 * `context.target` resolution (docs/admin-mcp.md): reads the tool's target argument and finds the kind of what it
 * changes. Organization-wide changes count as prod, and so does anything that can't be resolved (fail closed).
 * Environment kinds are cached for 30 s; a change event clears the cache.
 */
export class AdminTargetResolver {
  private readonly kinds = new Map<string, { at: number; kind: string | null }>();

  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly now: () => number,
    private readonly ttlMs = 30_000,
  ) {}

  invalidate(): void {
    this.kinds.clear();
  }

  async resolve(tenantId: string, c: ExposedEndpoint | undefined, args: Record<string, unknown>): Promise<AdminTarget> {
    if (!c) return { scope: 'none', prod: true, gated: true, security: false };
    const gated = c.gated ? safe(() => c.gated!(args), true) : true;
    const security = c.security ? safe(() => c.security!(args), false) : false;
    if (!c.target) return { ...NO_TARGET, gated, security };
    try {
      return { ...(await this.of(tenantId, c.target, args)), gated, security };
    } catch {
      return { scope: 'none', prod: true, gated, security };
    }
  }

  private async envKind(tenantId: string, id: unknown): Promise<string | null> {
    if (typeof id !== 'string' || !id) return null;
    const key = `${tenantId}|${id}`;
    const hit = this.kinds.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.kind;
    const row = await this.db.selectFrom('environments').select('kind').where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
    const kind = row?.kind ?? null;
    this.kinds.set(key, { at: this.now(), kind });
    return kind;
  }

  private async serverEnvs(tenantId: string, id: unknown): Promise<Array<{ id: string; kind: string; auto_promote: number }> | null> {
    if (typeof id !== 'string' || !id) return null;
    const s = await this.db.selectFrom('servers').select('id').where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
    if (!s) return null;
    return this.db.selectFrom('environments').select(['id', 'kind', 'auto_promote']).where('tenant_id', '=', tenantId).where('server_id', '=', id).execute();
  }

  private async of(tenantId: string, rule: TargetRule, args: Record<string, unknown>): Promise<Omit<AdminTarget, 'gated' | 'security'>> {
    const unknown = { scope: 'none' as const, prod: true };
    switch (rule.kind) {
      case 'org':
        return { scope: 'org', prod: true };
      case 'env': {
        const kind = await this.envKind(tenantId, argOf(args, rule.arg));
        return kind ? { scope: 'environment', envKind: kind, prod: kind === 'prod' } : unknown;
      }
      case 'newEnv': {
        const kind = argOf(args, 'kind');
        return { scope: 'environment', envKind: typeof kind === 'string' ? kind : 'dev', prod: kind === 'prod' };
      }
      case 'newServer': {
        const envs = argOf(args, 'environments');
        const prod = Array.isArray(envs) && envs.some((e) => !!e && typeof e === 'object' && (e as Record<string, unknown>).kind === 'prod');
        return { scope: 'server', prod };
      }
      case 'server': {
        const envs = await this.serverEnvs(tenantId, argOf(args, rule.arg));
        return envs ? { scope: 'server', prod: envs.some((e) => e.kind === 'prod') } : unknown;
      }
      case 'promote': {
        const envs = await this.serverEnvs(tenantId, argOf(args, rule.arg));
        if (!envs) return unknown;
        const pinTo = argOf(args, 'pinTo');
        const named = Array.isArray(pinTo) ? new Set(pinTo.filter((x): x is string => typeof x === 'string')) : new Set<string>();
        const prod = envs.some((e) => e.kind === 'prod' && (e.auto_promote === 1 || named.has(e.id)));
        return { scope: 'server', prod };
      }
      case 'key': {
        const id = argOf(args, rule.arg);
        if (typeof id !== 'string') return unknown;
        const k = await this.db.selectFrom('api_keys').select('environment_id').where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
        if (!k) return unknown;
        const kind = await this.envKind(tenantId, k.environment_id);
        return kind ? { scope: 'environment', envKind: kind, prod: kind === 'prod' } : unknown;
      }
      case 'policy': {
        if (rule.org || argOf(args, 'scope') === 'org') return { scope: 'org', prod: true };
        const kind = await this.envKind(tenantId, argOf(args, rule.arg));
        return kind ? { scope: 'environment', envKind: kind, prod: kind === 'prod' } : unknown;
      }
      case 'suggestion': {
        const id = argOf(args, rule.arg);
        if (typeof id !== 'string') return unknown;
        const s = await this.db.selectFrom('suggestions').select('server_id').where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
        if (!s) return unknown;
        const envs = await this.serverEnvs(tenantId, s.server_id);
        return envs ? { scope: 'server', prod: envs.some((e) => e.kind === 'prod' && e.auto_promote === 1) } : unknown;
      }
    }
  }
}

function safe<T>(f: () => T, fallback: T): T {
  try {
    return f();
  } catch {
    return fallback;
  }
}
