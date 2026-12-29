import type { Kysely } from 'kysely';
import type { MainDB } from '../db/schema.js';
import { argOf, type ExposedEndpoint, type TargetRule } from './classification.js';
import { ADMIN_BASE_URL } from '@neurouter/shared';
import { NO_TARGET, type AdminTarget, type DiscoveryTarget } from './policies.js';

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

  private readonly prods = new Map<string, { at: number; has: boolean }>();

  invalidate(): void {
    this.kinds.clear();
    this.prods.clear();
  }

  /** Whether the organization has a prod environment (its own system environment aside). Cached like the kinds. */
  async hasProd(tenantId: string): Promise<boolean> {
    const hit = this.prods.get(tenantId);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.has;
    const row = await this.db.selectFrom('environments').select('id').where('tenant_id', '=', tenantId).where('kind', '=', 'prod').where('base_url', '!=', ADMIN_BASE_URL).limit(1).executeTakeFirst();
    const has = row !== undefined;
    this.prods.set(tenantId, { at: this.now(), has });
    return has;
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

/**
 * `context.target` as tool search knows it (policy marks), before the arguments: what the call can't change without
 * them stays unknown. A tool without a `gated` or `security` rule has those fixed; one without a target changes no
 * environment; an organization-wide one counts as prod. A target found from an existing server, environment or
 * suggestion can't be prod when the organization has no prod environment (`orgHasProd` false), so the prod rule
 * marks nothing there; an API key (it may be an Admin MCP key, on the system environment), a new server or
 * environment, or a policy set that may be the organization's, stays unknown.
 * The call itself still resolves its target (unresolved counts as prod).
 */
export function discoveryTarget(c: ExposedEndpoint | undefined, orgHasProd: boolean): DiscoveryTarget {
  if (!c) return { scope: 'none', prod: true, gated: true, security: false };
  const gated = c.gated ? null : true;
  const security = c.security ? null : false;
  const rule = c.target;
  if (!rule) return { scope: 'none', prod: false, gated, security };
  const existing = orgHasProd ? null : false;
  switch (rule.kind) {
    case 'org':
      return { scope: 'org', prod: true, gated, security };
    case 'env':
      return { scope: null, prod: existing, gated, security, envKind: null };
    case 'key':
      // a key may be an Admin MCP key, bound to the system environment (kind prod), which `orgHasProd` leaves out
      return { scope: null, prod: null, gated, security, envKind: null };
    case 'server':
    case 'promote':
    case 'suggestion':
      return { scope: null, prod: existing, gated, security };
    case 'newEnv':
      return { scope: 'environment', prod: null, gated, security, envKind: null };
    case 'newServer':
      return { scope: 'server', prod: null, gated, security };
    case 'policy':
      return rule.org ? { scope: 'org', prod: true, gated, security } : { scope: null, prod: null, gated, security, envKind: null };
  }
}
