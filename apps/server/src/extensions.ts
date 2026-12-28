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
 * Policy tools: `policies` (features `policies.*`): a host policy editor (link), simulation against the audit log, formal
 * analysis and a publish gate (four-eyes); editor drafts in the API (`policies.drafts`); the opt-in `principal_attrs`
 * audit snapshot (`audit.principalAttrs`); and the `PolicyReplayer` export (`policies.replay`), the engine for a
 * host's replay of past calls.
 * Declared with core defaults and wired later: the `mock_write` quota op (P3),
 * `netPolicy` (per-tenant upstream policy; needs tenant-aware upstream fetchers, P2/P3),
 * `identityProviders` (P2).
 */
import type { AdminLimits } from './kernel/admin-mcp/hooks.js';
import type { HostAdminEndpoint } from './kernel/admin-mcp/spec.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Migration } from 'kysely/migration';
import type { Executor } from '@neurouter/executor';
import type { Services } from './deps.js';
import type { JobScheduler } from './kernel/jobs/scheduler.js';
import type { NetPolicy } from './kernel/lib/net/ssrf-guard.js';
import type { PoolFactory } from './kernel/db/postgres.js';
import type { QuotaEnforcer } from './kernel/quotas/quotas.js';
import type { ModelKeyPolicy, SecretRefPolicy, TenantRef, TenantResolver } from './kernel/tenancy/types.js';
import type { PolicyLayerContent } from './kernel/policy/content.js';
import type { PolicyAnalysis, PolicyAnalysisCheck, PolicySimulation, ToolDef } from '@neurouter/shared';
import type { PolicyLayers } from './kernel/policy/native.js';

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
export const EXTENSION_FEATURES = [
  'database.poolFactory', 'background.detached', 'quotas.tool_call', 'quotas.create', 'quotas.eval_run', 'quotas.script_start', 'auth.providers', 'auth.noMembership', 'entitlements', 'approvals',
  'policies.simulate', 'policies.analyze', 'policies.publishGate', 'policies.editor', 'policies.drafts', 'policies.replay', 'audit.principalAttrs',
] as const;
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
  /**
   * The host's policy tools this plan includes (`extensions.policies`); absent or true: included when the host has them.
   * false: the console hides it and the API refuses it (403 plan_required). The publish gate is the host's own business.
   */
  policies?: { editor?: boolean; simulate?: boolean; analyze?: boolean };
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
  /** Policy authoring tools beyond core (features `policies.*`): an editor, simulation, formal analysis, a publish gate. */
  policies?: PolicyExtensions;
  /** The Admin MCP beyond core (feature `adminMcp`, docs/admin-mcp.md): per-plan rate limits and host endpoints as admin tools. */
  adminApi?: AdminApiExtension;
}

/**
 * Host additions to the Admin MCP. `endpoints`: host routes (under `/api/`) to expose as admin tools, each with its
 * contract and classification (the generator and the call guard treat them as core endpoints). A host route that
 * serves admin calls reads the caller with `Services.adminCalls.resolve(...)` (no cookie, no CSRF on those calls).
 */
export interface AdminApiExtension {
  limits?: (t: TenantRef) => Promise<Partial<AdminLimits>> | Partial<AdminLimits>;
  endpoints?: HostAdminEndpoint[];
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

/* ------------------------------------------------------------------ policies (features `policies.*`) */

/** A policy layer: the organization's, or one environment's. */
export type PolicyLayerRef = { scope: 'org' } | { scope: 'environment'; environmentId: string };

/** The content of one revision of a layer (org or environment). */
export type { PolicyLayerContent } from './kernel/policy/content.js';

/**
 * A publish the gate decides on (feature `policies.publishGate`). Validated already: the gate never sees content that
 * would be refused. Config-sync (neurouter.yaml) publishes are not gated: their review happens in the repository.
 */
export interface PolicyChange {
  tenantId: string;
  layer: PolicyLayerRef;
  /** The environment's slug and server (environment layers). */
  environment: { slug: string; serverId: string } | null;
  source: 'console' | 'api' | 'revert';
  /** Who asked for the publish (null: no user, e.g. an API key without an owner). */
  authorUserId: string | null;
  /** The published revision it replaces (null: none yet). */
  baseRev: number | null;
  before: PolicyLayerContent;
  after: PolicyLayerContent;
  /** Content hash of `after` (the revision's `hash` once published). */
  hash: string;
  message: string;
  /** Rules added, removed and changed, default and Cedar text changes (as in the admin audit event). */
  diff: unknown;
}

/**
 * The gate's answer: `publish` (go on), or `{ pending }` (nothing is published; the host publishes the change later
 * through `PoliciesService.publish` with `approval`, e.g. once a second admin approves it). `message` and `url` are
 * shown to the author. A gate that throws fails the publish (503 publish_gate_unavailable): it never publishes ungated.
 */
export type PublishGateDecision = 'publish' | { pending: string; message?: string; url?: string };

/**
 * One environment a simulated change applies to: the layers in force and the layers with the change, ready for
 * `PolicyReplayer.layeredSet`, and the build its calls are replayed against (the environment's pinned build, else its
 * server's latest; null: none yet).
 */
export interface PolicyReplayTarget {
  environmentId: string;
  slug: string;
  kind: 'dev' | 'qa' | 'prod';
  serverId: string;
  serverSlug: string;
  buildId: string | null;
  before: PolicyLayers;
  after: PolicyLayers;
}

/** A simulation request (feature `policies.simulate`), resolved by core: the candidate's layered content. */
export interface PolicySimulateRequest {
  tenantId: string;
  layer: PolicyLayerRef;
  /** The candidate layer's content (draft, revision or given content, with omitted fields from the published one). */
  candidate: PolicyLayerContent;
  /** The environments the change applies to: the environment, or (org layer) every active environment. */
  environmentIds: string[];
  /** Per environment of `environmentIds`: the sets before and after the change. */
  targets: PolicyReplayTarget[];
  /** The tool definitions of one of the targets' builds (the request stays usable after the HTTP request ends). */
  tools: (buildId: string) => Promise<ToolDef[]>;
  days: number;
  rowCap: number | null;
  requestedBy: string | null;
}

/**
 * One environment of an analysis (feature `policies.analyze`): the evaluated policy set before and after the change
 * (built-ins, org layer, environment layer, default; ids are layered: `nr:`, `org:`, `env:`), and the Cedar schema
 * of the environment's build, generated with the context both sets need.
 */
export interface PolicyAnalysisTarget {
  environmentId: string;
  slug: string;
  serverSlug: string;
  buildId: string;
  buildHash: string;
  schema: string;
  /** Policy id → Cedar text. */
  before: Record<string, string>;
  after: Record<string, string>;
}

export interface PolicyAnalyzeRequest {
  tenantId: string;
  layer: PolicyLayerRef;
  checks: PolicyAnalysisCheck[];
  targets: PolicyAnalysisTarget[];
}

export interface PolicyExtensions {
  /**
   * A same-origin path of the host's policy editor (feature `policies.editor`). The console links to it with
   * `?scope=org|environment&environmentId=…&org=<slug>` when the plan includes the editor.
   */
  editorUrl?: string;
  /** Starts a simulation and returns it (queued or running); `simulation` reads it back. Both or neither. */
  simulate?: (req: PolicySimulateRequest) => Promise<PolicySimulation>;
  simulation?: (ref: { tenantId: string; id: string }) => Promise<PolicySimulation | null>;
  /** Formal analysis of a change. Answers `unavailable` (not an error) when its analyzer is down. */
  analyze?: (req: PolicyAnalyzeRequest) => Promise<PolicyAnalysis>;
  /** Decides whether a publish happens now or waits (e.g. for a second approver). */
  publishGate?: (change: PolicyChange) => Promise<PublishGateDecision>;
}

/** Core defaults for the policy extensions (self-hosted OSS behaviour). */
export const DEFAULT_USAGE: UsageSink = { record: () => {} };
export const DEFAULT_SECRET_REFS: SecretRefPolicy = { allowEnvRefs: () => true };
export const DEFAULT_MODEL_KEYS: ModelKeyPolicy = { allowEnvKeys: () => true };
