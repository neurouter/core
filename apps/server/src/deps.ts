import type { Logger } from 'pino';
import { InternalCalls } from './controlplane/admin-mcp/internal-calls.js';
import { adminScopesForRole, effectiveAdminScopes } from '@neurouter/shared';
import { AgentHandoffs } from './controlplane/admin-mcp/handoff.js';
import { ControlPlaneSystemUpstream } from './controlplane/admin-mcp/invoker.js';
import { AdminMcpService } from './controlplane/admin-mcp/service.js';
import { AdminTargetResolver } from './kernel/admin-mcp/target.js';
import type { AdminLimits, AdminPipelineHooks } from './kernel/admin-mcp/hooks.js';
import type { Classification } from './kernel/admin-mcp/classification.js';
import { EvalArgsTap } from './kernel/audit/eval-args-tap.js';
import { GcpIdTokenSource, LocalExecutor, parseExecutorUrl, SocketExecutor, spawnEmbeddedExecutor, WebSocketExecutor, type EmbeddedExecutor, type Executor } from '@neurouter/executor';
import { AuditRecorder } from './kernel/audit/recorder.js';
import { SqlAuditStore, type AuditStore } from './kernel/audit/store.js';
import { createArchiveStore, type ArchiveStore } from './kernel/audit/archive/index.js';
import { auditMacKey } from './kernel/audit/chain.js';
import { RedactionRulesService } from './kernel/audit/redaction-rules.service.js';
import { SinkDispatcher } from './kernel/audit/sinks/dispatcher.js';
import { createOtlpLogProvider, OtelLogsSink, type LogProviderLike } from './kernel/audit/sinks/otel-logs.js';
import type { AuditSink } from './kernel/audit/sinks/sink.js';
import { WebhookSink } from './kernel/audit/sinks/webhook.js';
import type { AuditWriteContext, CommittedAuditRow } from './kernel/audit/writer.js';
import type { Config } from './kernel/config/load.js';
import type { CoordinationStore } from './kernel/coordination/types.js';
import type { Databases } from './kernel/db/index.js';
import type { Clock } from './kernel/lib/clock.js';
import { newId } from './kernel/lib/ids.js';
import { createSafeFetch, type FetchLike } from './kernel/lib/net/safe-fetch.js';
import { outboundPolicy, proxyOptions, upstreamPolicy } from './kernel/lib/net/policy.js';
import { Metrics } from './kernel/observability/metrics.js';
import { CONFIG_CHANGED, DbRuntimeConfigSource } from './kernel/runtime-config.js';
import { BuiltinSecretProvider } from './kernel/secrets/builtin.provider.js';
import { EnvelopeService } from './kernel/secrets/envelope.service.js';
import { EnvKeyring } from './kernel/secrets/keyring.js';
import { CursorCodec } from './dataplane/paging/cursor.js';
import { ConfirmTokens } from './dataplane/pipeline/confirm-token.js';
import { NamedSecrets } from './kernel/secrets/named-secrets.js';
import { SETTING_DEFAULTS, SettingsService } from './kernel/settings/settings.service.js';
import { IdentityService } from './kernel/identity/service.js';
import { ApprovalsService, type ApprovalView } from './kernel/approvals/service.js';
import { CallApprovals } from './dataplane/approvals/call.js';
import { EnvRefGate } from './kernel/secrets/env-refs.js';
import { SingleTenantResolver, type TenantRef, type TenantResolver } from './kernel/tenancy/index.js';
import { DEFAULT_MODEL_KEYS, DEFAULT_QUOTAS, DEFAULT_SECRET_REFS, DEFAULT_USAGE, type NeurouterExtensions, type TenantEntitlements } from './extensions.js';
import { JobsService } from './kernel/jobs/jobs.service.js';
import { McpAuthenticator } from './dataplane/auth/authenticate.js';
import { ExternalJwtVerifier } from './dataplane/auth/external-jwt.js';
import { ClientCredentialsCache, clientCredentialsFetcher, CredentialResolver } from './dataplane/http/credentials.js';
import { HttpInvoker } from './dataplane/http/invoker.js';
import { DbMockStateStore } from './dataplane/mock/db-store.js';
import { InProcessMock } from './dataplane/mock/mock-upstream.js';
import { MockNamespaceBinder } from './dataplane/mock/namespace.js';
import { ArgValidator } from './dataplane/pipeline/arg-validate.js';
import { ErrorEvents } from './dataplane/pipeline/errors.js';
import { Pipeline } from './dataplane/pipeline/pipeline.js';
import { PolicyEvaluator } from './dataplane/pipeline/cedar.js';
import { publishedNativeSets } from './dataplane/pipeline/policy-layers.js';
import { RateLimiter } from './dataplane/rate-limit/limiter.js';
import { LeaseRateLimitStore, MemoryRateLimitStore, PgBucketExecutor } from './dataplane/rate-limit/stores.js';
import { ResultPages } from './dataplane/shaping/result-pages.js';
import { TaskTracker } from './dataplane/tasks/tracker.js';
import { OpsTools } from './dataplane/ops/ops.js';
import { ScriptRunner } from './dataplane/code/run-script.js';
import { Dispatcher } from './dataplane/mcp/dispatch.js';
import { CoordinationEventBus, LIST_CHANGED_COALESCE_MS } from './dataplane/mcp/event-bus.js';
import { disabledEmbedder, WorkerEmbedder, type Embedder } from './dataplane/search/embedder.js';
import { weakSimilarityFloor } from './dataplane/search/model-profiles.js';
import { SearchIndexer } from './dataplane/search/indexer.js';
import { compileRunner } from './controlplane/servers/compile-runner.js';
import { CompilerUpgrade } from './controlplane/servers/compiler-upgrade.js';
import { KeywordIndex } from './dataplane/search/keyword-index.js';
import { ToolSearchService } from './dataplane/search/search.service.js';
import { createVectorIndex } from './dataplane/search/vector-index.js';
import { recordUsage } from './dataplane/tasks/usage.js';
import { BuildsService } from './controlplane/servers/builds.service.js';
import { PoliciesService } from './controlplane/policies/policies.service.js';
import { REMOVED_POLICY_ENV } from './kernel/config/env.js';
import { ServersService } from './controlplane/servers/servers.service.js';
import { createGraphqlIntrospector, createSpecFetcher } from './controlplane/servers/fetch-spec.js';
import { ConfigSync } from './controlplane/config-sync/reconcile.js';
import { ApiKeysService } from './controlplane/keys/api-keys.service.js';
import { UsersService } from './controlplane/users/users.service.js';
import { InvitesService } from './controlplane/members/invites.service.js';
import { ExecutorHealth } from './dataplane/code/executor-health.js';
import { EvalsService } from './controlplane/evals/evals.service.js';
import { stateResourceOf } from '@neurouter/evals';
import { applySeedState, MemoryMockStateStore, sampleEntities, seedStateCollections, SeedStateError, type GraphqlMockModel, type MockStateStore, type OpenApiMockModel } from '@neurouter/compiler';
import { AuthorizationService } from './controlplane/oauth/authorize.js';
import { CimdResolver } from './controlplane/oauth/cimd.js';
import { OAuthClientsService } from './controlplane/oauth/clients.service.js';
import { DbSessionLookup, type ConsoleSessionLookup } from './controlplane/oauth/session.js';
import { OAuthTokensService } from './controlplane/oauth/tokens.service.js';
import { UpstreamOAuthService } from './controlplane/upstream-oauth/upstream-oauth.service.js';
import { McpOAuthService } from './controlplane/upstream-oauth/mcp-oauth.service.js';
import { McpSyncService } from './controlplane/servers/mcp-sync.service.js';
import { McpInvoker } from './dataplane/mcp-upstream/invoker.js';
import { McpSessionStore } from './kernel/mcp-upstream/sessions.js';
import { UpstreamStateStore } from './kernel/mcp-upstream/state.js';
import { CustomersService } from './controlplane/customers/customers.service.js';

export interface ServiceInputs {
  config: Config;
  logger: Logger;
  dbs: Databases;
  auditStore?: AuditStore;
  clock: Clock;
  coordination: CoordinationStore;
  version: string;
  /** Upstream fetch override (tests: in-memory fake APIs). */
  upstreamFetch?: FetchLike;
  /** Outbound fetch override (spec URLs, OIDC, JWKS). */
  outboundFetch?: FetchLike;
  archive?: ArchiveStore | null;
  defaultMetrics?: boolean;
  embedder?: Embedder;
  /** `search_tools` weak-match similarity floor override (tests with a fake embedder); default from the embedder config. */
  weakSimilarity?: number | null;
  /** Executor override (tests: LocalExecutor or a fake). null = code mode off. */
  executor?: Executor | null;
  /** OTel logs provider override for the audit sink (tests). */
  otelLogProvider?: () => Promise<LogProviderLike>;
  /** Extension points (multi-tenancy spec §1.4); core defaults when absent. */
  extensions?: NeurouterExtensions;
  /** An executor boot already in flight (`bootExecutor`, started by `startServer` before the DB setup). */
  executorBoot?: Promise<ExecutorBoot>;
}

export interface ExecutorBoot {
  executor: Executor | null;
  embedded: EmbeddedExecutor | null;
  /** Set when the executor failed to start (code mode unavailable); never thrown. */
  error?: unknown;
}

/**
 * Starts the code-mode executor for `NEUROUTER_EXECUTOR_MODE` (embedded: spawns the child and awaits
 * its socket). Never rejects: a failure is returned in `error`. Independent of the database, so
 * `startServer` runs it concurrently with migrations and service init (cold start).
 */
export async function bootExecutor(config: Config, logger: Logger): Promise<ExecutorBoot> {
  const mode = config.env.NEUROUTER_EXECUTOR_MODE;
  if (mode === 'off') return { executor: null, embedded: null };
  let embedded: EmbeddedExecutor | null = null;
  try {
    if (mode === 'local') return { executor: await LocalExecutor.create({ poolMax: config.env.NEUROUTER_EXECUTOR_POOL_MAX, prewarm: config.env.NEUROUTER_EXECUTOR_PREWARM, networkIsolation: config.env.NEUROUTER_EXECUTOR_NETWORK_ISOLATION, ...(config.env.MONTY_BINARY_PATH ? { binaryPath: config.env.MONTY_BINARY_PATH } : {}) }), embedded: null };
    if (mode === 'remote') {
      const executor = remoteExecutor(config, logger);
      // a WebSocket executor may be scaled to zero: start waking it now, while the database is set up
      if (executor.kind === 'websocket') void executor.health().catch(() => {});
      return { executor, embedded: null };
    }
    embedded = spawnEmbeddedExecutor({
      poolMax: config.env.NEUROUTER_EXECUTOR_POOL_MAX,
      prewarm: config.env.NEUROUTER_EXECUTOR_PREWARM,
      networkIsolation: config.env.NEUROUTER_EXECUTOR_NETWORK_ISOLATION,
      socketPath: config.env.NEUROUTER_EXECUTOR_SOCKET,
      logLevel: config.env.LOG_LEVEL,
      nodeEnv: config.env.NODE_ENV,
      ...(config.env.NEUROUTER_EXECUTOR_TOKEN ? { token: config.env.NEUROUTER_EXECUTOR_TOKEN } : {}),
      ...(config.env.MONTY_BINARY_PATH ? { montyBinaryPath: config.env.MONTY_BINARY_PATH } : {}),
      // pinned at image build: the child verifies the binary against it, the parent skips its own hash
      ...(config.env.MONTY_BINARY_PATH && config.env.MONTY_BINARY_SHA256 ? { montyBinarySha256: config.env.MONTY_BINARY_SHA256 } : {}),
      onExit: (code, signal) => logger.warn({ code, signal }, 'code-mode executor exited; restarting'),
      // relays the child's own log lines (pool started, listening, fatal errors) into the server log
      logger,
    });
    await embedded.ready(15_000);
    return { executor: embedded.executor, embedded };
  } catch (err) {
    if (embedded) await embedded.close().catch(() => {});
    return { executor: null, embedded: null, error: err };
  }
}

/** The client for `NEUROUTER_EXECUTOR_MODE=remote`: WebSocket for `ws(s)://` URLs, else a Unix or TCP socket. */
export function remoteExecutor(config: Config, logger?: Logger): Executor {
  const url = config.env.NEUROUTER_EXECUTOR_URL!;
  const token = config.env.NEUROUTER_EXECUTOR_TOKEN!;
  // as for every remote executor: a pinned Monty checksum must match the executor's
  const sha = config.env.MONTY_BINARY_SHA256 ? { expectedMontySha256: config.env.MONTY_BINARY_SHA256 } : {};
  if (/^wss?:\/\//.test(url)) {
    return new WebSocketExecutor({
      url,
      token,
      idleCloseMs: config.env.NEUROUTER_EXECUTOR_IDLE_SEC * 1000,
      ...(config.env.NEUROUTER_EXECUTOR_AUTH === 'gcp-id-token' ? { bearer: new GcpIdTokenSource(GcpIdTokenSource.audienceFor(url)) } : {}),
      ...sha,
      ...(logger ? { logger } : {}),
    });
  }
  return new SocketExecutor({ address: parseExecutorUrl(url), token, ...sha });
}

/** The transport the console shows next to the executor mode. */
export function executorTransport(config: Config): 'child' | 'in-process' | 'unix' | 'tcp' | 'websocket' | null {
  const mode = config.env.NEUROUTER_EXECUTOR_MODE;
  if (mode === 'off') return null;
  if (mode === 'embedded') return 'child';
  if (mode === 'local') return 'in-process';
  const url = config.env.NEUROUTER_EXECUTOR_URL ?? '';
  return /^wss?:\/\//.test(url) ? 'websocket' : url.startsWith('unix://') ? 'unix' : 'tcp';
}

/** Releases an executor boot that was never handed to the services (startup failed before). */
export async function releaseExecutorBoot(boot: Promise<ExecutorBoot>): Promise<void> {
  const r = await boot;
  if (r.embedded) await r.embedded.close().catch(() => {});
  else await r.executor?.close().catch(() => {});
}

export { upstreamPolicy, outboundPolicy } from './kernel/lib/net/policy.js';

/** Composition root: constructs services with explicit dependencies (no DI framework). The only module importing both planes. */
export function createServices(input: ServiceInputs) {
  const { config, logger, dbs, clock, coordination: coord } = input;
  const db = dbs.main.db;
  const now = () => clock.now();
  const ext: NeurouterExtensions = input.extensions ?? {};
  const tenancy: TenantResolver = ext.tenancy ?? new SingleTenantResolver(db);
  const secretRefs = ext.secretRefs ?? DEFAULT_SECRET_REFS;
  const modelKeys = ext.modelKeys ?? DEFAULT_MODEL_KEYS;
  const quotas = ext.quotas ?? DEFAULT_QUOTAS;
  const usage = ext.usage ?? DEFAULT_USAGE;
  const settings = new SettingsService(db, clock, coord);
  // IdP claims and groups mapping (sign-in capture, principals of every plane)
  const identity = new IdentityService(db, clock, settings, { oidcGroupsClaim: config.env.OIDC_GROUPS_CLAIM });
  /**
   * What the organization's plan includes (extension `entitlements`; core default: everything). A failing hook
   * fails closed for code mode (never advertise what the host may refuse) and reports no limits.
   */
  const entitlementsOf = async (t: TenantRef): Promise<TenantEntitlements> => {
    if (!ext.entitlements) return {};
    try {
      return await ext.entitlements(t);
    } catch (err) {
      logger.warn({ err, tenantId: t.id }, 'entitlements hook failed; treating code mode as unavailable');
      return { codeMode: false };
    }
  };
  /** Code mode for an organization: its own switch (`codeModeEnabled`) and its plan (`entitlements.codeMode`). */
  const codeModeFor = async (tenantId: string): Promise<boolean> => {
    if (!(await settings.get('codeModeEnabled', tenantId))) return false;
    if (!ext.entitlements) return true;
    const t = await tenancy.byId(tenantId);
    return t ? (await entitlementsOf(t)).codeMode !== false : false;
  };
  /** `env:NAME` references on behalf of a tenant (spec §4.9 G12). */
  const envRefs = new EnvRefGate({ policy: secretRefs, allow: config.env.NEUROUTER_SECRET_ENV_ALLOW, tenant: (id) => tenancy.byId(id) });
  const keyring = new EnvKeyring(config.masterKeys, config.activeKeyId);
  const closers: Array<() => Promise<void>> = [];

  /* ---------------------------------------------------------------- audit + observability */
  const metrics = new Metrics({ defaultMetrics: input.defaultMetrics ?? true, perServerLabels: config.env.METRICS_PER_SERVER_LABELS });
  let redactionRules: RedactionRulesService | null = null;
  let failClosed = true;
  let ftsEnabled = true;
  let installId: string | null = null;
  const writeContext = async (): Promise<AuditWriteContext> => {
    const [maxBytes, fc, fts, toolLabel] = await Promise.all([settings.get('auditFullOutputMaxBytes'), settings.get('auditFailClosed'), settings.get('auditFtsEnabled'), settings.get('metricsToolLabel')]);
    failClosed = fc;
    ftsEnabled = fts;
    metrics.toolLabel = toolLabel;
    installId ??= (await settings.get('installId')) ?? (await settings.setIfAbsent('installId', newId()));
    // tenant keys (search param keys, full output) come from `tenantContext` per row's tenant; these are the defaults
    return { redactor: await redactionRules!.redactor(), searchParamKeys: SETTING_DEFAULTS.auditSearchParamKeys, storeFullOutput: SETTING_DEFAULTS.auditStoreFullOutput, fullOutputMaxBytes: maxBytes, installId: installId! };
  };
  const tenantWriteContext = async (tenantId: string) => {
    const [searchParamKeys, storeFullOutput, principalAttrs] = await Promise.all([settings.get('auditSearchParamKeys', tenantId), settings.get('auditStoreFullOutput', tenantId), settings.get('auditPrincipalAttrs', tenantId)]);
    return { searchParamKeys, storeFullOutput, principalAttrs };
  };
  const archive = input.archive !== undefined ? input.archive : createArchiveStore(config.env.AUDIT_ARCHIVE_URL);
  const postCommit: Array<(rows: readonly CommittedAuditRow[]) => void> = [];
  /** The Admin MCP's system server (set once it exists below): its calls are not metered as tool calls. */
  const systemServer: { is: (tenantId: string, id: string) => Promise<boolean> } = { is: async () => false };
  const auditStoreRaw: AuditStore =
    input.auditStore ??
    new SqlAuditStore(dbs.audit.db, dbs.audit.dialect, {
      clock,
      log: logger,
      context: writeContext,
      tenantContext: tenantWriteContext,
      failClosed: () => failClosed,
      ftsEnabled: () => ftsEnabled,
      mac: { signer: () => ({ keyId: keyring.activeKekId, key: auditMacKey(keyring.derivationKey()) }), keyFor: (kid) => (keyring.has(kid) ? auditMacKey(keyring.derivationKey(kid)) : null) },
      archive,
      onCommitted: (rows) => {
        metrics.observeAudit(rows);
        void recordUsage(db, rows).catch((err: unknown) => logger.warn({ err }, 'usage_daily update failed'));
        void Promise.resolve()
          .then(async () => {
            const calls = [];
            for (const r of rows) if (r.kind === 'tool_call' && !(r.server_id && (await systemServer.is(r.tenant_id, r.server_id)))) calls.push(r);
            return usage.record(calls.map((r) => ({ tenantId: r.tenant_id, meter: 'tool_calls' as const, value: 1, at: Number(r.ts), dedupKey: r.id })));
          })
          .catch((err: unknown) => logger.warn({ err }, 'usage sink failed'));
        for (const h of postCommit) {
          try {
            h(rows);
          } catch (err) {
            logger.warn({ err }, 'audit post-commit hook failed');
          }
        }
      },
      hooks: { queueDepth: (n) => metrics.auditQueueDepth.set(n), dropped: () => metrics.auditDropped.inc(), flushed: (sec) => metrics.auditFlush.observe(sec), quarantined: () => metrics.auditQuarantined.inc() },
    });
  // eval-only clear arguments (the audit log keeps them redacted): captured for watched eval keys, never persisted
  const evalArgs = new EvalArgsTap();
  const auditStore: AuditStore = auditStoreRaw;
  const recordAudit = auditStore.record.bind(auditStore);
  auditStore.record = (e) => {
    evalArgs.capture(e);
    return recordAudit(e);
  };
  const audit = new AuditRecorder(auditStore, clock, logger);
  redactionRules = new RedactionRulesService(db, clock, audit, coord);
  const envelope = new EnvelopeService(db, keyring, clock);
  const secretProvider = new BuiltinSecretProvider(db, envelope, clock);
  const namedSecrets = new NamedSecrets(db, secretProvider, clock);
  const jobs = new JobsService(db, clock, logger);

  /* ---------------------------------------------------------------- outbound */
  let outboundFetch = input.outboundFetch;
  if (!outboundFetch) {
    const f = createSafeFetch({ policy: outboundPolicy(config), ...proxyOptions(config), maxBytes: 16 * 1024 * 1024, timeoutMs: 30_000, maxRedirects: 3 });
    closers.push(() => f.close());
    outboundFetch = f;
  }
  const upstreamFetches = new Map<boolean, FetchLike>();
  const upstreamFetchFor = (allowHttp: boolean): FetchLike => {
    if (input.upstreamFetch) return input.upstreamFetch;
    let f = upstreamFetches.get(allowHttp);
    if (!f) {
      const sf = createSafeFetch({ policy: upstreamPolicy(config, allowHttp), ...proxyOptions(config), maxBytes: 64 * 1024 * 1024, connectTimeoutMs: 5000, maxRedirects: 0 });
      closers.push(() => sf.close());
      upstreamFetches.set(allowHttp, sf);
      f = sf;
    }
    return f;
  };

  /* ---------------------------------------------------------------- audit export (SIEM sinks, §9.7) */
  // P0: sinks are configured by the instance's default tenant and receive only that tenant's rows
  // (per-tenant cursors for many tenants: P1, spec §3.7)
  let otelLogProvider: Promise<LogProviderLike> | null = null;
  const sinkTenant = async (): Promise<string | null> => (await tenancy.defaultTenant())?.id ?? null;
  const auditSinks = async (): Promise<AuditSink[]> => {
    const tenantId = await sinkTenant();
    if (!tenantId) return [];
    const cfg = await settings.get('auditSinks', tenantId);
    const out: AuditSink[] = [];
    if (cfg.webhook.enabled && cfg.webhook.url) {
      const ref = cfg.webhook.secretRef;
      const secret = async (): Promise<string | null> => {
        if (!ref) return null;
        if (ref === 'stored') return namedSecrets.get(tenantId, 'settings', 'audit', 'webhook_secret');
        return ref.startsWith('env:') ? envRefs.read(tenantId, ref.slice(4)) : null;
      };
      out.push(new WebhookSink({ url: cfg.webhook.url, secret, fetch: outboundFetch!, now }));
    }
    if (cfg.otelLogs.enabled) {
      otelLogProvider ??= (input.otelLogProvider ?? createOtlpLogProvider)();
      out.push(new OtelLogsSink(await otelLogProvider));
    }
    return out;
  };
  const sinkDispatcher = new SinkDispatcher({ db: dbs.audit.db, store: auditStore, sinks: auditSinks, tenant: sinkTenant, clock, log: logger });
  closers.push(async () => {
    if (otelLogProvider) await (await otelLogProvider).shutdown().catch(() => {});
  });

  /* ---------------------------------------------------------------- search */
  let indexer: SearchIndexer | null = null;
  const embedder: Embedder =
    input.embedder ??
    (config.env.EMBEDDINGS_ENABLED
      ? new WorkerEmbedder({ model: config.env.EMBEDDINGS_MODEL, dtype: config.env.EMBEDDINGS_DTYPE, dims: config.env.EMBEDDINGS_DIMS, modelsDir: config.modelsDir, allowRemote: config.env.EMBEDDINGS_ALLOW_REMOTE, threads: config.env.EMBEDDINGS_THREADS, log: logger, onReady: () => indexer?.kick() })
      : disabledEmbedder(config.env.EMBEDDINGS_MODEL, config.env.EMBEDDINGS_DIMS));
  const vectorIndex = createVectorIndex(db, dbs.main.dialect);
  // R-02: one document per embedding call. Batches are padded to their longest document, and ONNX Runtime keeps
  // the peak: indexing Stripe's 612 tools grew the process by ~2 GB with batches of 16 and ~210 MB one by one
  // (which was also faster: 18 s vs 49 s, no padding)
  // R-04: indexing pauses while a large spec compiles (between documents), so the two never run together
  indexer = new SearchIndexer({ db, embedder, vectors: vectorIndex, clock, coord, log: logger, batchSize: 1, yieldTo: () => compileRunner.idle() });
  const search = new ToolSearchService(db, new KeywordIndex(db, dbs.main.dialect), vectorIndex, embedder, logger, { weakSimilarity: input.weakSimilarity !== undefined ? input.weakSimilarity : weakSimilarityFloor(config.env.EMBEDDINGS_MODEL, config.env.EMBEDDINGS_DTYPE, config.env.EMBEDDINGS_WEAK_SIMILARITY) });

  /* ---------------------------------------------------------------- data plane */
  const runtime = new DbRuntimeConfigSource(db, clock, coord, { codeModeEnabled: codeModeFor, codeLimitsCap: () => settings.get('codeLimitsCap') });
  const bus = new CoordinationEventBus(coord);
  // every replica receives config.changed itself: each tells its own listen streams once (L4: re-publishing it from
  // each replica sent every client one copy per replica). The signals of one change (build promoted, revision
  // published, pins) arrive within milliseconds: they are coalesced into one notification.
  let listChangedTimer: NodeJS.Timeout | null = null;
  runtime.subscribe(() => {
    if (listChangedTimer) return;
    listChangedTimer = setTimeout(() => {
      listChangedTimer = null;
      bus.deliverLocal({ kind: 'tools_list_changed' });
    }, LIST_CHANGED_COALESCE_MS);
    listChangedTimer.unref();
  });
  const rateLimitStore = coord.backend === 'postgres' && dbs.main.dialect === 'postgres' ? new LeaseRateLimitStore(new PgBucketExecutor(db), clock) : (coord.rateLimit ?? new MemoryRateLimitStore(clock));
  const limiter = new RateLimiter(rateLimitStore);
  const external = config.externalAs ? new ExternalJwtVerifier(config.externalAs) : null;
  const authenticator = new McpAuthenticator(db, clock, { pepper: config.hashPepper, external, resourceBase: { publicUrl: config.publicUrl, aliases: config.env.NEUROUTER_RESOURCE_ALIASES }, identity }, coord);
  const tracker = new TaskTracker(db, now, (taskId, tenantId) => void coord.publish('events.task', { taskId, tenantId }).catch(() => {}));
  const errors = new ErrorEvents(db, now);
  const pages = new ResultPages(db, now);
  // mock state (multi-tenancy spec §7): in the database by default, so every instance shares it
  const mockStore: MockStateStore = config.env.NEUROUTER_MOCK_STORE === 'memory' ? new MemoryMockStateStore({ now }) : new DbMockStateStore(db, now);
  const mock = new InProcessMock({ store: mockStore });
  const mockNamespaces = new MockNamespaceBinder(db, now);
  // constructed early: the data plane's CredentialResolver reads delegated upstream tokens through it
  const isMember = async (tenantId: string, userId: string): Promise<boolean> => (await tenancy.roleOf(tenantId, userId)) !== null;
  const customers = new CustomersService(db, clock, audit);
  // MCP upstreams (NEUROUTER_MCP_UPSTREAMS, docs/mcp-upstreams.md): legacy sessions per credential owner and
  // conversation, the era each environment speaks, OAuth against the server's own authorization server
  const mcpOn = config.env.NEUROUTER_MCP_UPSTREAMS === 'on';
  const mcpSessions = mcpOn ? new McpSessionStore(db, envelope, now) : null;
  const upstreamState = new UpstreamStateStore(db);
  const upstreamOAuth = new UpstreamOAuthService({ db, clock, envelope, coord, audit, secrets: namedSecrets.resolver(envRefs), fetch: (allowHttp) => upstreamFetchFor(allowHttp), publicUrl: config.publicUrl, pepper: config.hashPepper, isMember, customers, log: logger, ...(mcpSessions ? { sessionsGone: (t: string, e: string, o: string) => mcpSessions.deleteOwner(t, e, o) } : {}) });
  const mcpOAuth = mcpOn ? new McpOAuthService({ db, clock, envelope, coord, audit, secrets: namedSecrets.resolver(envRefs), fetch: (allowHttp) => upstreamFetchFor(allowHttp), publicUrl: config.publicUrl, pepper: config.hashPepper, version: input.version, isMember, ...(mcpSessions ? { sessions: mcpSessions } : {}), log: logger }) : null;
  if (mcpOAuth) upstreamOAuth.attachMcp(mcpOAuth);
  const credentials = new CredentialResolver(namedSecrets.resolver(envRefs), {
    clientCredentials: new ClientCredentialsCache(clientCredentialsFetcher(() => upstreamFetchFor(false))),
    upstreamTokens: (tenantId, environmentId, userId) => upstreamOAuth.token(tenantId, environmentId, userId),
    ...(mcpOAuth ? { mcpTokens: mcpOAuth.token, tokenEndpoint: mcpOAuth.tokenEndpoint } : {}),
    now,
  });
  const mcpInvoker = mcpSessions ? new McpInvoker({ fetchFor: upstreamFetchFor, sessions: mcpSessions, state: upstreamState, now, clientInfo: { name: 'neurouter', version: input.version } }) : null;
  // the sync service is made with the control plane below; calls that find the tools changed reach it through this
  let mcpSyncSoon: ((tenantId: string, environmentId: string, reason: string) => void) | null = null;
  const http = new HttpInvoker(upstreamFetchFor, now);
  const confirms = new ConfirmTokens(db, keyring, now);
  const cursors = CursorCodec.fromKeyring(keyring, now);
  // policies on: the Cedar engine loads here, and a load failure fails boot (closed)
  const policies: PolicyEvaluator = new PolicyEvaluator({ enabled: config.env.NEUROUTER_POLICIES === 'on', metrics, log: logger, native: publishedNativeSets(() => policies, (id) => runtime.policyLayersOf(id), logger) });
  // the data-flow history of a task is stored, so another instance or a restart sees it
  tracker.persistHistory = policies.enabled;
  const approvalsExt = ext.approvals;
  const approvals = new ApprovalsService({
    db, audit, now, publicUrl: config.publicUrl, log: logger,
    ...(approvalsExt?.maxQuorum ? { maxQuorum: approvalsExt.maxQuorum } : {}),
    ...(approvalsExt?.stepUp ? { stepUp: true } : {}),
    ...(approvalsExt?.deliver ? { deliver: (a: ApprovalView, link: string) => approvalsExt.deliver!({ id: a.id, tenantId: a.tenantId, environmentId: a.environmentId, writes: a.writeCount, requirements: a.requirements.map((r) => ({ policy: r.policy, approver: r.approver, quorum: r.quorum })), expiresAt: a.expiresAt }, link) } : {}),
  });
  // the Admin MCP (docs/admin-mcp.md): the system environment's upstream is the console API, in-process
  const adminCalls = new InternalCalls();
  const handoffs = new AgentHandoffs({ db, clock, keyring, namedSecrets, audit, publicUrl: config.publicUrl, ...(tenancy.multi ? { orgSlug: async (id: string) => (await tenancy.byId(id))?.slug ?? null } : {}) });
  const adminHost: Record<string, Classification> = Object.fromEntries((ext.adminApi?.endpoints ?? []).map((e) => [e.key, e.classification]));
  let adminMcpRef: AdminMcpService | null = null;
  const adminUpstream = new ControlPlaneSystemUpstream({ db, calls: adminCalls, handoffs, get admin() { return adminMcpRef!; }, now });
  const adminTargets = new AdminTargetResolver(db, now);
  coord.subscribe(CONFIG_CHANGED, () => adminTargets.invalidate());
  const adminLimitsDefault: AdminLimits = { readsPerMinute: config.env.ADMIN_MCP_READS_PER_MINUTE, writesPerMinute: config.env.ADMIN_MCP_WRITES_PER_MINUTE, orgPerMinute: config.env.ADMIN_MCP_ORG_PER_MINUTE };
  const adminHooks: AdminPipelineHooks = {
    upstream: adminUpstream,
    targets: adminTargets,
    host: adminHost,
    policiesOn: config.env.NEUROUTER_POLICIES === 'on',
    limits: async (tenantId) => {
      const hook = ext.adminApi?.limits;
      if (!hook) return adminLimitsDefault;
      const t = await tenancy.byId(tenantId);
      return t ? { ...adminLimitsDefault, ...(await hook(t)) } : adminLimitsDefault;
    },
  };
  const pipeline = new Pipeline({
    admin: adminHooks,
    policies,
    // one-call approvals (docs/approvals.md): a direct write an approval policy matches asks for an approval of that call
    callApprovals: new CallApprovals({ approvals, keyring, now }),
    audit,
    tracker,
    limiter,
    args: new ArgValidator(),
    credentials,
    upstreamStale: (tenantId, environmentId, userId) => upstreamOAuth.markStale(tenantId, environmentId, userId),
    http,
    ...(mcpInvoker && mcpOAuth
      ? { mcp: { invoker: mcpInvoker, hooks: { tokenRejected: mcpOAuth.tokenRejected, stepUp: mcpOAuth.stepUp, syncSoon: (t: string, e: string, r: string) => mcpSyncSoon?.(t, e, r) } } }
      : {}),
    mock,
    pages,
    errors,
    metrics,
    now,
    publicUrl: config.publicUrl,
    version: input.version,
    log: logger,
    cursors,
    confirms,
    // quotas (spec §6.2): only an extension's enforcer is consulted on the hot path (the core default allows everything)
    ...(ext.quotas ? { quotas: ext.quotas, tenantRef: (id: string) => tenancy.byId(id) } : {}),
    // hidden tools (called from a composite) leave no traffic examples: agents can't see them
    onSuccess: (ctx, tool, args) => void (tool.hidden ? undefined : recordTrafficExample(db, ctx.bundle.server.id, ctx.tenantId, tool.name, args, ctx.bundle.build.hash).catch(() => {})),
  });
  const ops = new OpsTools({
    db,
    audit,
    tracker,
    limiter,
    pages,
    errors,
    pipeline,
    redactor: () => redactionRules!.redactor(),
    metrics,
    now,
    log: logger,
    embed: async (text) => (embedder.status() === 'ready' ? embedder.embedQuery(text) : null),
    onInboxChanged: (tenantId) => void coord.publish('events.inbox', { tenantId }).catch(() => {}),
  });

  /* ---------------------------------------------------------------- code mode */
  let executor: Executor | null = input.executor !== undefined ? input.executor : null;
  let embedded: EmbeddedExecutor | null = null;
  const executorHealth = new ExecutorHealth(() => executor, metrics, logger);
  const startExecutor = async (): Promise<void> => {
    if (input.executor !== undefined) return;
    const mode = config.env.NEUROUTER_EXECUTOR_MODE;
    if (mode === 'off') return;
    // the boot was started by startServer before the DB setup (overlap), else here
    const r = await (input.executorBoot ?? bootExecutor(config, logger));
    executor = r.executor;
    if (executor && ext.executor) executor = ext.executor(executor);
    embedded = r.embedded;
    if (r.error === undefined) logger.info({ mode }, 'code-mode executor started');
    else logger.error({ err: r.error, mode }, 'code-mode executor failed to start; code mode is unavailable');
    await executorHealth.check();
  };
  const scripts = new ScriptRunner({ db, executor: () => executor, pipeline, ops, tracker, audit, pages, metrics, now, log: logger, healthy: () => executorHealth.healthy, confirms, cursors, approvals, keyring, redactor: () => redactionRules!.redactor(), ...(ext.quotas ? { quotas: ext.quotas, tenantRef: (id: string) => tenancy.byId(id) } : {}) });
  const argValidator = new ArgValidator();
  const dispatcher = new Dispatcher({
    pipeline,
    ops,
    scripts,
    search,
    tracker,
    audit,
    args: argValidator,
    errors,
    now,
    log: logger,
    onToolsChanged: () => bus.publish({ kind: 'tools_list_changed' } as never),
    // contract-2 envelopes that fail their own schema or budgets are bugs: fail loudly in tests, log in production
    strictEnvelopes: config.env.NODE_ENV === 'test',
  });

  /* ---------------------------------------------------------------- control plane */
  // every compile of this process: off the main thread, one at a time, heap-capped (R-02, R-04)
  compileRunner.configure({ ...(config.env.COMPILE_MAX_HEAP_MB ? { maxHeapMb: config.env.COMPILE_MAX_HEAP_MB } : {}), cpuShare: config.env.COMPILE_CPU_SHARE, log: logger });
  // embedding a new build's tools waits for the compile queue to drain: the two never hold their peak memory together
  const policySets = new PoliciesService({ db, clock, coord, audit, config, ...(ext.policies?.publishGate ? { publishGate: ext.policies.publishGate.bind(ext.policies) } : {}) });
  const builds = new BuildsService(db, dbs.main.dialect, clock, coord, {
    onBuild: () => void compileRunner.idle().then(() => indexer?.kick()),
    // L5: a publish re-embeds only the tools it changed (vectors of unchanged ones are copied), before agents see it
    indexBuild: (buildId) => indexer!.indexBuild(buildId, { inlineMax: 20 }),
    policyGate: async (serverId, buildId, environmentIds) => {
      try {
        // tenant-scope: child-of-scoped (the server of a build just made for a tenant-scoped server)
        const s = await db.selectFrom('servers').select('tenant_id').where('id', '=', serverId).executeTakeFirstOrThrow();
        const failed = await policySets.checkBuild(s.tenant_id, serverId, buildId, environmentIds);
        if (failed.size) {
          logger.warn({ server: serverId, build: buildId, environments: [...failed.keys()] }, 'published policies fail validation against the new build; those environments keep their build');
          audit.system(s.tenant_id, 'policy.promotion_blocked', { targetType: 'build', targetId: buildId, changes: { serverId, environments: [...failed].map(([id, errs]) => ({ id, errors: errs.slice(0, 5).map((e) => e.message) })) } });
        }
        return new Set(failed.keys());
      } catch (err) {
        // the gate never fails a build; runtime evaluation errors still deny (fail closed)
        logger.warn({ err, server: serverId, build: buildId }, 'policy check of a new build failed; promoting without it');
        return new Set<string>();
      }
    },
    // MCP upstreams: a change that needs review is held on the environments it would reach without one
    ...(mcpOn ? { upstreamGate: (serverId: string, buildId: string, environmentIds: string[]) => (mcpSync ? mcpSync.gate(serverId, buildId, environmentIds) : Promise.resolve(new Set<string>())) } : {}),
  });
  const servers = new ServersService(db, clock, coord, builds, audit, config.env.NEUROUTER_NEW_SERVER_CONTRACT);
  let mcpSync: McpSyncService | null = null;
  if (mcpOn) {
    mcpSync = new McpSyncService({
      db, clock, coord, audit, servers, builds, state: upstreamState, fetchFor: upstreamFetchFor, version: input.version, log: logger, isMember,
      // listing uses the environment's credential as the acting user (or the shared account); without one, none
      listHeaders: async (tenantId, environmentId, userId) => {
        const e = (await runtime.getByEnvironmentId(tenantId, environmentId).catch(() => null))?.environment;
        if (!e) return { ok: false, reason: 'environment not found' };
        const { canonicalResource } = await import('./kernel/mcp-upstream/oauth-discovery.js');
        const cred = await credentials.resolve(e.auth, { tenantId, environmentId, userId, inbound: null, publicUrl: config.publicUrl, resource: canonicalResource(e.baseUrl) }).catch(() => null);
        const statics = await credentials.staticHeaders(e.headers, { tenantId, environmentId });
        const base = statics.ok ? statics.headers : {};
        if (!cred || !cred.ok) return { ok: true, headers: base, credential: 'none' };
        return { ok: true, headers: { ...base, ...cred.headers }, query: cred.query, credential: cred.owner === 'shared' ? 'shared' : cred.required ? 'operator' : 'none' };
      },
    });
    const sync = mcpSync;
    mcpSyncSoon = (t, e, r) => sync.syncSoon(t, e, r);
  }
  const compilerUpgrade = new CompilerUpgrade({ db, builds, audit, log: logger });
  const fetchSpec = createSpecFetcher(outboundFetch);
  const introspectGraphql = createGraphqlIntrospector(outboundFetch);
  const snapshotter = mcpSync;
  const configSync = new ConfigSync({ db, clock, coord, servers, settings, audit, fetchSpec, policies: policySets, tenant: async () => (await tenancy.defaultTenant())?.id ?? null, ...(snapshotter ? { mcpSnapshot: async (url: string, transport: 'auto' | 'streamable_http' | 'sse', allowHttp: boolean) => {
        const snap = await snapshotter.snapshotUrl(url, {}, transport, allowHttp);
        return { bytes: snap.bytes, record: (t: string, serverId: string) => snapshotter.recordSnapshot(t, serverId, snap, url) };
      } } : {}) });
  const apiKeys = new ApiKeysService(db, clock, config.hashPepper, audit, coord);
  const adminMcp = new AdminMcpService({ db, clock, coord, settings, builds, audit, apiKeys, tenancy, publicUrl: config.publicUrl, mode: config.env.NEUROUTER_ADMIN_MCP, version: input.version, host: ext.adminApi?.endpoints ?? [], logger });
  adminMcpRef = adminMcp;
  systemServer.is = (tenantId, id) => adminMcp.isSystemId(tenantId, id);
  const users = new UsersService(db, clock, audit, config, async () => (await tenancy.defaultTenant())?.id ?? null, !tenancy.multi);
  const invites = new InvitesService({ db, clock, audit, users, tenancy, pepper: config.hashPepper, publicUrl: config.publicUrl });

  /* ---------------------------------------------------------------- MCP OAuth 2.1 AS + upstream OAuth broker (§13.3, §13.5) */
  const oauthClients = new OAuthClientsService(db, clock, new CimdResolver(outboundFetch, now), settings, config.hashPepper, audit, coord);
  const resourceBase = { publicUrl: config.publicUrl, aliases: config.env.NEUROUTER_RESOURCE_ALIASES };
  const oauthTokens = new OAuthTokensService(db, clock, coord, audit, { pepper: config.hashPepper, accessTtlSec: config.env.OAUTH_ACCESS_TOKEN_TTL_SEC, refreshTtlDays: config.env.OAUTH_REFRESH_TOKEN_TTL_DAYS, resourceBase, adminAccessTtlSec: config.env.ADMIN_MCP_ACCESS_TOKEN_TTL_SEC });
  const consoleSessions: ConsoleSessionLookup = new DbSessionLookup(db, clock, { cookieName: config.cookieNames.session, idleMs: config.env.SESSION_IDLE_MINUTES * 60_000 });
  const authorization = new AuthorizationService(db, clock, oauthClients, oauthTokens, audit, { issuer: config.publicUrl, publicUrl: config.publicUrl, pepper: config.hashPepper, codeModeEnabled: codeModeFor, isMember, tenancy, resourceAliases: config.env.NEUROUTER_RESOURCE_ALIASES, loginUrl: (r) => consoleSessions.loginUrl(r),
    // the Admin MCP: grantable scopes = the user's role ∩ the organization ceiling ∩ the deployment mode
    admin: {
      mode: config.env.NEUROUTER_ADMIN_MCP,
      enabled: async (tenantId) => (await adminMcp.enabled(tenantId)) && (await adminMcp.systemOf(tenantId)) !== null,
      grantable: async (tenantId, userId) => effectiveAdminScopes(adminScopesForRole((await tenancy.roleOf(tenantId, userId)) ?? 'viewer'), (await adminMcp.settingsOf(tenantId)).maxScopes, adminMcp.mode),
    },
  });

  /* ---------------------------------------------------------------- evals (§15) */
  const localUrl = { value: config.publicUrl };
  const mockModelFor = async (tenant: string, environmentId: string): Promise<OpenApiMockModel | null> => {
    const b = await runtime.getByEnvironmentId(tenant, environmentId);
    const m = b?.build.mockModel() as OpenApiMockModel | GraphqlMockModel | null | undefined;
    return m && m.kind === 'openapi' ? m : null;
  };
  const evals = new EvalsService({
    db,
    clock,
    jobs,
    settings,
    secrets: namedSecrets,
    keys: apiKeys,
    servers,
    builds,
    auditStore,
    env: config.env as unknown as Record<string, string | undefined>,
    modelKeys,
    tenancy,
    quotas,
    codeModeFor,
    defaultModel: config.env.NEUROUTER_EVAL_MODEL,
    metrics,
    log: logger,
    onProgress: (tenantId, runId, done, total) => void coord.publish('events.eval', { tenantId, runId, done, total }).catch(() => {}),
    ports: {
      evalArgs,
      baseUrl: () => localUrl.value,
      resetMock: (ns) => mockStore.reset(ns),
      // evals spec C6: the stress test's fault plan of one attempt namespace (the runner reaches this process's mock)
      setMockFault: (ns, fault) => mock.faults.set(ns, fault ? { fault } : null),
      mockFaultTriggered: (ns) => mock.faults.report(ns)?.triggered ?? false,
      seedMock: async (ns, seedState) => {
        if (!seedStateCollections(seedState).length) return;
        const m = await mockModelFor(ns.tenantId, ns.environmentId);
        if (!m) throw new SeedStateError('seed_state needs an OpenAPI mock environment');
        await applySeedState(m, mockStore, ns, seedState);
      },
      mockSamples: async (ns, n) => {
        const m = await mockModelFor(ns.tenantId, ns.environmentId);
        if (!m) return {};
        return Object.fromEntries((await sampleEntities(m, mockStore, ns, n)).map((e) => [e.resource, e.items]));
      },
      mockState: (ns) => async (resource, scope, where) => {
        const m = await mockModelFor(ns.tenantId, ns.environmentId);
        // T1: an unknown resource, or an environment without an OpenAPI mock, is an error (it used to read as 0 items)
        if (!m) throw new Error('state assertions need an OpenAPI mock environment (this environment has no mock state)');
        const r = stateResourceOf(m.resources, resource);
        const sc = { ...Object.fromEntries(r.scopeParams.map((p) => [p, r.defaultScope[p] ?? 'demo'])), ...(scope ?? {}) };
        return (await mockStore.list(ns, r, sc)).filter((it) => Object.entries(where).every(([k, v]) => JSON.stringify((it as Record<string, unknown>)[k]) === JSON.stringify(v)));
      },
    },
  });

  metrics.beforeRender = async () => {
    metrics.auditQueueDepth.set(auditStore.stats().queueDepth);
    metrics.embeddingStatus.reset();
    metrics.embeddingStatus.set({ status: embedder.status() }, embedder.status() === 'ready' ? 1 : 0);
  };

  const shutdown = async (): Promise<void> => {
    if (listChangedTimer) clearTimeout(listChangedTimer);
    bus.close();
    executorHealth.stop();
    indexer?.close();
    await embedder.close().catch(() => {});
    // SIGTERM (Cloud Run revision replacement: ~10 s to SIGKILL): write what is queued before waiting on jobs
    await auditStore.flush(3_000).catch((err: unknown) => logger.error({ err }, 'audit flush on shutdown failed'));
    await jobs.idle();
    if (embedded) await embedded.close().catch(() => {});
    else if (executor && input.executor === undefined) await executor.close().catch(() => {});
    for (const c of closers) await c();
    await auditStore.close(5_000).catch((err: unknown) => logger.error({ err }, 'audit flush on shutdown failed'));
  };

  return {
    config, logger, clock, dbs, coord, version: input.version,
    extensions: ext, tenancy, quotas, usage, secretRefs, modelKeys, envRefs, entitlementsOf, codeModeFor,
    settings, identity, keyring, metrics, auditStore, audit, sinkDispatcher, redactionRules: redactionRules!, envelope, secretProvider, namedSecrets, jobs, postCommit,
    outboundFetch, upstreamFetchFor, embedder, vectorIndex, indexer: indexer!, search,
    runtime, bus, limiter, rateLimitStore, authenticator, tracker, errors, pages, mock, mockStore, mockNamespaces, credentials, http, pipeline, ops, scripts, approvals, dispatcher, policies,
    executor: () => executor, executorHealth, startExecutor,
    builds, servers, policySets, compilerUpgrade, fetchSpec, introspectGraphql, configSync, apiKeys, users, invites,
    oauthClients, oauthTokens, authorization, consoleSessions, upstreamOAuth, customers,
    mcpSync, mcpOAuth, mcpSessions, mcpInvoker, upstreamState,
    evals, localUrl,
    adminMcp, adminCalls, handoffs, adminHost, adminUpstream,
    shutdown,
  };
}

export type Services = ReturnType<typeof createServices>;

/** Boot-time tasks: built-in redaction rules, install id, audit partitions, bootstrap admin, executor. */
export async function initServices(s: Services): Promise<void> {
  await s.redactionRules.seedBuiltins();
  if (!(await s.settings.get('installId'))) await s.settings.setIfAbsent('installId', newId());
  const parts = await s.auditStore.maintainPartitions();
  for (const f of parts.failed) s.logger.warn({ partition: f.name, error: f.error }, 'audit partition could not be created');
  await s.users.ensureBootstrapAdminOnBoot();
  logPolicyState(s);
  await s.startExecutor();
  // the Admin MCP's generated tools follow the running version: rebuild each organization's system server when they changed
  await s.adminMcp.rebuildAll().catch((err: unknown) => s.logger.warn({ err }, 'Admin MCP rebuild at boot failed'));
}

/** Boot log: whether policies are on, and one warning for removed policy settings that are still set (ignored). */
function logPolicyState(s: Services): void {
  const on = s.config.env.NEUROUTER_POLICIES === 'on';
  s.logger.info({ policies: on ? 'on' : 'off' }, on ? 'policies on: the Cedar engine decides every tool call (NEUROUTER_POLICIES=on)' : 'policies off: no policy is evaluated and approvals are off; kill switches, scopes, read-only and argument validation still apply (NEUROUTER_POLICIES=off)');
  const env = s.config.env as Record<string, unknown>;
  const set = REMOVED_POLICY_ENV.filter((k) => env[k] !== undefined);
  if (set.length) s.logger.warn({ ignored: set }, `${set.join(', ')} ${set.length > 1 ? 'were' : 'was'} removed and ${set.length > 1 ? 'are' : 'is'} ignored: Cedar is the only policy engine, its fixes are always on and native Cedar authoring is always available. Use NEUROUTER_POLICIES=on|off to turn policies on or off.`);
}

/** Traffic examples (§9.6 step 13): first 3 distinct successful argument shapes per tool, redacted keys dropped. */
async function recordTrafficExample(db: Services['dbs']['main']['db'], serverId: string, tenantId: string, tool: string, args: Record<string, unknown>, buildHash: string): Promise<void> {
  const { sha256Hex } = await import('./kernel/lib/crypto.js');
  const { toJsonColumn } = await import('./kernel/lib/json.js');
  const shape = sha256Hex(JSON.stringify(Object.keys(args).sort()));
  const existing = await db.selectFrom('examples').select(['id', 'success_count', 'args_hash']).where('tenant_id', '=', tenantId).where('server_id', '=', serverId).where('tool_name', '=', tool).where('kind', '=', 'call').execute();
  const hit = existing.find((e) => e.args_hash === shape);
  const t = Date.now();
  if (hit) {
    await db.updateTable('examples').set({ success_count: hit.success_count + 1, last_success_at: t }).where('id', '=', hit.id).where('tenant_id', '=', tenantId).execute();
    return;
  }
  if (existing.length >= 3) return;
  const safe = Object.fromEntries(Object.entries(args).filter(([k]) => !/(pass|secret|token|key|auth)/i.test(k)));
  await db.insertInto('examples').values({ id: newId(), tenant_id: tenantId, server_id: serverId, tool_name: tool, kind: 'call', arguments: toJsonColumn(safe), code: null, args_hash: shape, source: 'traffic', success_count: 1, last_success_at: t, build_hash: buildHash }).onConflict((oc) => oc.doNothing()).execute();
}
