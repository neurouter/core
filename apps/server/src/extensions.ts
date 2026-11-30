/**
 * Extension points of the core server (multi-tenancy spec §1.4). The private cloud build passes an
 * implementation through `startServer({ extensions })`; core compiles and passes every test without
 * any (each extension has a test double in `test/fakes/extensions.ts`).
 *
 * Wired in P0: `tenancy`, `secretRefs`, `modelKeys`, `executor`, `routes`, `migrations`, `jobs`,
 * `features`, and `usage` (fed one `tool_calls` event per committed tool-call audit row).
 * P1 (tenancy model): a resolver with `multi: true` registers `/mcp/{tenant}/{server}/{env}` and its
 * PRM, makes console MCP URLs 3-segment and stops auto-joining OIDC sign-ins to the default tenant.
 * Core exports the building blocks a multi-tenant resolver needs (`TenantDirectory`,
 * `MembershipDirectory`, `pickConsoleTenant`); memberships, roles and invites are core features.
 * P2: `database` (the pg Pool factories for the main and the audit database); background work (the
 * audit flush and its post-commit hooks, the search indexer, in-process coordination delivery) runs
 * detached from the async context of the request that triggered it; `quotas` at its enforcement points
 * (spec §6.2): `tool_call` (pipeline step after the rate limits: direct calls, `call_tool`, script inner
 * calls, composites, eval traffic), `create` (servers, environments, API keys, member invites) and
 * `eval_run`. 0.5.2: `auth.onNoMembership` (a signed-in user without an organization; feature `auth.noMembership`)
 * and the built-in Google, GitHub and Microsoft sign-in providers (feature `auth.providers`, docs/sign-in.md).
 * `EXTENSION_FEATURES` lists what this core wires, for feature detection.
 * 0.5.2 also wires the `script_start` quota op (before a code-mode script runs; feature `quotas.script_start`).
 * Declared with core defaults and wired later: the `mock_write` quota op (P3),
 * `netPolicy` (per-tenant upstream policy; needs tenant-aware upstream fetchers, P2/P3),
 * `identityProviders` (P2).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Migration } from 'kysely/migration';
import type { Executor } from '@neurouter/executor';
import type { Services } from './deps.js';
import type { JobScheduler } from './kernel/jobs/scheduler.js';
import type { NetPolicy } from './kernel/lib/net/ssrf-guard.js';
import type { PoolFactory } from './kernel/db/postgres.js';
import type { QuotaEnforcer } from './kernel/quotas/quotas.js';
import type { ModelKeyPolicy, SecretRefPolicy, TenantRef, TenantResolver } from './kernel/tenancy/types.js';

export type { ModelKeyPolicy, SecretRefPolicy, TenantContext, TenantKind, TenantRef, TenantResolver, TenantRole, TenantStatus } from './kernel/tenancy/types.js';
// building blocks for a multi-tenant resolver (the cloud's): tenant/alias lookups, memberships, console tenant pick
export { SingleTenantResolver, INSTANCE_SCOPE_ID, MembershipDirectory, TenantDirectory, isLive, pickConsoleTenant, tenantRef } from './kernel/tenancy/index.js';
export type { NetPolicy, PoolFactory };
export type { QuotaDecision, QuotaDenial, QuotaEnforcer, QuotaOp } from './kernel/quotas/quotas.js';
export { DEFAULT_QUOTAS } from './kernel/quotas/quotas.js';

/**
 * Capabilities this core wires, for feature detection by a hosted build (an extension refuses to start, or
 * falls back, when one it relies on is missing). Additive: names are never reused with another meaning.
 */
export const EXTENSION_FEATURES = ['database.poolFactory', 'background.detached', 'quotas.tool_call', 'quotas.create', 'quotas.eval_run', 'quotas.script_start', 'auth.providers', 'auth.noMembership'] as const;
export type ExtensionFeature = (typeof EXTENSION_FEATURES)[number];

export interface UsageEvent {
  tenantId: string;
  meter: 'tool_calls' | 'code_cpu_ms' | 'eval_task_runs' | 'active_principal';
  value: number;
  at: number;
  dedupKey: string;
  principalHash?: string;
}

/** Core default: no-op. */
export interface UsageSink {
  record(e: readonly UsageEvent[]): void;
}

export interface IdentityProvider {
  id: 'google' | 'github' | `oidc:${string}`;
  displayName: string;
  start(req: FastifyRequest, returnTo: string): Promise<{ redirectUrl: string }>;
  callback(req: FastifyRequest): Promise<{ subject: string; email: string; emailVerified: boolean; name: string; avatarUrl?: string }>;
}

/** The signed-in user a {@link NoMembershipHook} is called for. */
export interface NoMembershipSignIn {
  userId: string;
  /** Provider-verified email. */
  email: string;
  name: string;
  /** `oidc` (the OIDC_* provider), `google`, `github` or `microsoft`. */
  provider: 'oidc' | 'google' | 'github' | 'microsoft';
  /** Where the console would go next (a same-origin path). */
  returnTo: string;
}

/**
 * Called after a successful console sign-in when the user has no active membership in any organization
 * (a first-time user of a multi-tenant deployment). The session is already created. The host decides:
 * return a same-origin path to redirect to (e.g. a sign-up page), or create a membership (a personal
 * organization) and return null to continue to `returnTo`. Unsafe paths are ignored. A thrown error is
 * logged and the sign-in continues to `returnTo`. Not called when the hook is not set (core default: the
 * console shows "You are not a member of any organization").
 */
export type NoMembershipHook = (u: NoMembershipSignIn, req: FastifyRequest) => Promise<string | null>;

export interface NeurouterExtensions {
  /** Console sign-in hooks (feature `auth.noMembership`). */
  auth?: { onNoMembership?: NoMembershipHook };
  tenancy?: TenantResolver;
  quotas?: QuotaEnforcer;
  usage?: UsageSink;
  secretRefs?: SecretRefPolicy;
  modelKeys?: ModelKeyPolicy;
  /** Wraps the configured executor (cloud: FairShareExecutor). */
  executor?: (base: Executor) => Executor;
  /** Extra login providers (cloud: Google any-domain, GitHub). Declared for P1/P2; not rendered yet. */
  identityProviders?: IdentityProvider[];
  /** Extra Fastify plugins mounted after core routes; get the core Services. */
  routes?: Array<(app: FastifyInstance, s: Services) => Promise<void>>;
  /** Extra migrations, merged after core's by name (cloud names start with `c` + 4 digits, e.g. `c0001_billing`). */
  migrations?: { main?: Record<string, Migration>; audit?: Record<string, Migration> };
  /** Extra background jobs. */
  jobs?: Array<(sch: JobScheduler, s: Services) => void>;
  /** Merged into GET /api/auth/config → console feature flags (e.g. `{ tenancy: { multi: true } }`). */
  features?: () => Promise<Record<string, unknown>>;
  /**
   * pg Pool factories (Postgres only; ignored on SQLite). Lets a hosted build supply the pool, e.g. one that sets
   * per-transaction session settings for Postgres row-level security. `auditPoolFactory` defaults to
   * `mainPoolFactory`; when it is set and differs, the audit store gets its own pool even on the main database
   * (the audit writer batches rows of many tenants in one transaction).
   */
  database?: { mainPoolFactory?: PoolFactory; auditPoolFactory?: PoolFactory };
  /** Tightens the upstream net policy per tenant (cloud: no private ranges). */
  netPolicy?: (base: NetPolicy, t: TenantRef) => NetPolicy;
}

/** Core defaults for the policy extensions (self-hosted OSS behaviour). */
export const DEFAULT_USAGE: UsageSink = { record: () => {} };
export const DEFAULT_SECRET_REFS: SecretRefPolicy = { allowEnvRefs: () => true };
export const DEFAULT_MODEL_KEYS: ModelKeyPolicy = { allowEnvKeys: () => true };
