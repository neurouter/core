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
 * 0.5.3: `entitlements` (what an organization's plan includes: code mode, resource limits, an upgrade link;
 * feature `entitlements`), so the console and `tools/list` never offer what the host will refuse.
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
export const EXTENSION_FEATURES = ['database.poolFactory', 'background.detached', 'quotas.tool_call', 'quotas.create', 'quotas.eval_run', 'quotas.script_start', 'auth.providers', 'auth.noMembership', 'entitlements', 'approvals'] as const;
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

/** Resources a plan can limit (the `create` quota op's resources the console shows counts for). */
export type LimitedResource = 'server' | 'environment' | 'api_key' | 'member';

/**
 * What an organization's plan includes, as the host reports it (feature `entitlements`). Every field is
 * optional; absent means "no restriction" (the core default for self-hosted installs).
 */
export interface TenantEntitlements {
  /** Display name of the plan (e.g. "Free"), used in console copy such as "not available on the Free plan". */
  plan?: string;
  /**
   * false: code mode is not available to this organization. `run_script` (and the other code-mode tools) is not
   * listed, the OAuth code scope is not granted, new API keys don't get the code scope by default, and the
   * console shows code mode as unavailable. Keep it consistent with the `script_start` quota op.
   */
  codeMode?: boolean;
  /** Current count and plan limit per resource, so the console can say so before a create is refused. */
  limits?: Partial<Record<LimitedResource, { used: number; limit: number }>>;
  /** Where an owner can upgrade (an http(s) URL or a same-origin path), shown with plan-limit messages. */
  upgradeUrl?: string;
}

/** Called with the organization of a console request or an MCP bundle load. A thrown error counts as "code mode unavailable" and no limits. */
export type EntitlementsHook = (t: TenantRef) => Promise<TenantEntitlements>;

export interface NeurouterExtensions {
  /** What each organization's plan includes (feature `entitlements`). Core default: everything, no limits. */
  entitlements?: EntitlementsHook;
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
  /** Batch approvals beyond core (feature `approvals`): quorum > 1, step-up assurance, delivery of approval links. */
  approvals?: ApprovalsExtension;
}

/**
 * Batch approvals (docs/approvals.md). Core serves one approver per requirement (`@quorum` 1), `human` assurance from
 * a console session and `client` assurance in the MCP client; it refuses (fails closed) what it can't serve.
 */
export interface ApprovalsExtension {
  /** Largest `@quorum` served: decisions of that many distinct approvers complete a requirement. Core: 1. */
  maxQuorum?: number;
  /**
   * `@assurance("step_up")`: whether this approver just proved presence (a passkey, a fresh sign-in) for this decision.
   * Absent: core refuses step-up requirements when the script asks.
   */
  stepUp?: (input: { tenantId: string; approvalId: string; userId: string; request: FastifyRequest }) => Promise<boolean>;
  /** Delivers a new approval's link to its approvers (Slack, email, an inbox). Core: the link goes to the agent only. */
  deliver?: (approval: { id: string; tenantId: string; environmentId: string; writes: number; requirements: Array<{ policy: string; approver: string; quorum: number }>; expiresAt: number }, link: string) => Promise<void>;
}

/** Core defaults for the policy extensions (self-hosted OSS behaviour). */
export const DEFAULT_USAGE: UsageSink = { record: () => {} };
export const DEFAULT_SECRET_REFS: SecretRefPolicy = { allowEnvRefs: () => true };
export const DEFAULT_MODEL_KEYS: ModelKeyPolicy = { allowEnvKeys: () => true };
