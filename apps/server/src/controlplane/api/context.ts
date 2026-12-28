import type { McpSyncService } from '../servers/mcp-sync.service.js';
import type { McpOAuthService } from '../upstream-oauth/mcp-oauth.service.js';
import type { ApprovalsService } from '../../kernel/approvals/service.js';
import type { ApprovalsExtension } from '../../extensions.js';
import type { Logger } from 'pino';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { AuditStore } from '../../kernel/audit/store.js';
import type { Config } from '../../kernel/config/load.js';
import type { CoordinationStore, RateLimitStore } from '../../kernel/coordination/types.js';
import type { Databases } from '../../kernel/db/index.js';
import type { JobsService } from '../../kernel/jobs/jobs.service.js';
import type { Clock } from '../../kernel/lib/clock.js';
import type { RuntimeConfigSource } from '../../kernel/runtime-config.js';
import type { NamedSecrets } from '../../kernel/secrets/named-secrets.js';
import type { SettingsService } from '../../kernel/settings/settings.service.js';
import type { IdentityService } from '../../kernel/identity/service.js';
import type { CommittedAuditRow } from '../../kernel/audit/writer.js';
import type { LocalLinkService } from '../auth/local-link.js';
import type { LoginService } from '../auth/login.js';
import type { OidcProvider } from '../auth/oidc.js';
import type { NoMembershipHook, PolicyExtensions, TenantEntitlements } from '../../extensions.js';
import type { SessionService } from '../auth/sessions.js';
import type { ConfigSync } from '../config-sync/reconcile.js';
import type { ApiKeysService } from '../keys/api-keys.service.js';
import type { BuildsService } from '../servers/builds.service.js';
import type { CustomersService } from '../customers/customers.service.js';
import type { ServersService } from '../servers/servers.service.js';
import type { PoliciesService } from '../policies/policies.service.js';
import type { GraphqlIntrospector, SpecFetcher } from '../servers/fetch-spec.js';
import type { UsersService } from '../users/users.service.js';
import type { InvitesService } from '../members/invites.service.js';
import type { ConsolePorts } from './ports.js';
import type { EvalsService } from '../evals/evals.service.js';
import type { Views } from './views.js';
import type { TenantRef, TenantResolver } from '../../kernel/tenancy/types.js';
import type { EnvRefGate } from '../../kernel/secrets/env-refs.js';
import type { ModelKeyPolicy } from '../../kernel/tenancy/types.js';
import type { QuotaEnforcer } from '../../kernel/quotas/quotas.js';
import type { AdminMcpService } from '../admin-mcp/service.js';
import type { InternalCalls } from '../admin-mcp/internal-calls.js';
import type { AgentHandoffs } from '../admin-mcp/handoff.js';
import type { Classification } from '../../kernel/admin-mcp/classification.js';

/** Everything the console API needs, built by the composition root (no data-plane types). */
export interface ApiContext {
  config: Config;
  logger: Logger;
  clock: Clock;
  dbs: Databases;
  coord: CoordinationStore;
  /** Tenant resolution (spec §3); handlers read the request's tenant with `tenantOf(req)`, never a constant. */
  tenancy: TenantResolver;
  /** `env:NAME` reference gate (spec §4.9 G12). */
  envRefs: EnvRefGate;
  /** Server-level LLM key policy (spec §8.8). */
  modelKeys: ModelKeyPolicy;
  /** Quota hook for creates (spec §6.2); optional so route tests can build a context without it (= always allowed). */
  quotas?: QuotaEnforcer;
  /** Console feature flags from extensions (`/api/auth/config`). */
  features: () => Promise<Record<string, unknown>>;
  version: string;
  settings: SettingsService;
  /** IdP claims and groups mapping (`/api/settings/identity`, `/api/me/identity`). */
  identity: IdentityService;
  audit: AuditRecorder;
  auditStore: AuditStore;
  jobs: JobsService;
  namedSecrets: NamedSecrets;
  runtime: RuntimeConfigSource;
  servers: ServersService;
  builds: BuildsService;
  /** Policy sets, revisions and validation (Cedar design §12, §14). */
  policies: PoliciesService;
  /** The host's policy tools (`extensions.policies`: editor link, simulation, analysis, publish gate); optional (= none). */
  policyTools?: PolicyExtensions;
  /** Customers of environments open to customers. */
  customers: Pick<CustomersService, 'list' | 'signOut' | 'setBlocked'>;
  fetchSpec: SpecFetcher;
  introspectGraphql: GraphqlIntrospector;
  configSync: ConfigSync;
  apiKeys: ApiKeysService;
  users: UsersService;
  invites: InvitesService;
  sessions: SessionService;
  login: LoginService;
  oidcProvider: OidcProvider | null;
  /** Host hook for a signed-in user without any membership (`extensions.auth.onNoMembership`); null in OSS. */
  onNoMembership: NoMembershipHook | null;
  /** What the organization's plan includes (`extensions.entitlements`); optional so route tests can omit it (= everything, no limits). */
  entitlements?: (t: TenantRef) => Promise<TenantEntitlements>;
  /** Code mode for an organization: its `codeModeEnabled` switch and its plan; optional (= the switch alone). */
  codeModeFor?: (tenantId: string) => Promise<boolean>;
  links: LocalLinkService;
  views: Views;
  ports: ConsolePorts;
  embedderStatus: () => 'ready' | 'loading' | 'disabled' | 'error';
  embedderModel: string | null;
  coordinationBackend: 'memory' | 'postgres';
  /** Token buckets shared by the replicas (the data plane's store); optional so route tests can omit it (= no limit). */
  rateLimit?: RateLimitStore;
  instanceId: string;
  /** Eval service (§15); optional so route tests can build a context without it. */
  evals?: EvalsService;
  /** Batch approvals (docs/approvals.md); optional so route tests can build a context without it. */
  approvals?: ApprovalsService;
  /** `extensions.approvals` (step-up verification). */
  approvalsExt?: ApprovalsExtension;
  /** MCP upstreams (`NEUROUTER_MCP_UPSTREAMS=on`); absent when the feature is off (routes answer 422 `feature_disabled`). */
  mcpUpstreams?: McpUpstreams;
  /** Audit post-commit hooks (SSE `call.recorded`). */
  postCommit: Array<(rows: readonly CommittedAuditRow[]) => void>;
  /** The Admin MCP (docs/admin-mcp.md); optional so route tests can build a context without it. */
  adminMcp?: AdminMcpService;
  /** In-process admin calls (checked by `installWebAuth`). */
  adminCalls?: InternalCalls;
  /** Secret requests and key reveals (the console pages agents hand users to). */
  handoffs?: AgentHandoffs;
  /** Host endpoints exposed as admin tools (`extensions.adminApi.endpoints`), by key. */
  adminHost?: Record<string, Classification>;
}

/** MCP upstream services of the console. */
export interface McpUpstreams {
  sync: McpSyncService;
  oauth: McpOAuthService;
}

/** Embedder status values the console understands (idle → loading). */
export function embedderView(s: string): 'ready' | 'loading' | 'disabled' | 'error' {
  if (s === 'ready' || s === 'disabled' || s === 'error') return s;
  return 'loading';
}

/** The organization's code-mode switch combined with its plan (falls back to the switch alone without the hook). */
export async function tenantCodeMode(c: Pick<ApiContext, 'codeModeFor' | 'settings'>, tenantId: string): Promise<boolean> {
  return c.codeModeFor ? c.codeModeFor(tenantId) : c.settings.get('codeModeEnabled', tenantId);
}

/** The plan's entitlements of an organization (`{}` without the hook). */
export async function tenantEntitlements(c: Pick<ApiContext, 'entitlements'>, t: TenantRef): Promise<TenantEntitlements> {
  return c.entitlements ? c.entitlements(t) : {};
}

/** Host policy tools an organization can use: what the host provides, narrowed by the plan (`entitlements.policies`). */
export interface PolicyToolsAvailable {
  editorUrl: string | null;
  simulate: boolean;
  analyze: boolean;
  publishGate: boolean;
}

export async function policyToolsFor(c: Pick<ApiContext, 'policyTools' | 'entitlements'>, t: TenantRef | null): Promise<PolicyToolsAvailable> {
  const h = c.policyTools;
  if (!h) return { editorUrl: null, simulate: false, analyze: false, publishGate: false };
  const plan = t ? ((await tenantEntitlements(c, t).catch(() => ({}) as TenantEntitlements)).policies ?? {}) : {};
  const editorUrl = h.editorUrl && /^\/(?![/\\])/.test(h.editorUrl) ? h.editorUrl : null;
  return {
    editorUrl: editorUrl && plan.editor !== false ? editorUrl : null,
    simulate: Boolean(h.simulate && h.simulation) && plan.simulate !== false,
    analyze: Boolean(h.analyze) && plan.analyze !== false,
    publishGate: Boolean(h.publishGate),
  };
}
