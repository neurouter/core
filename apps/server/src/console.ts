import { accountOf } from './kernel/identity/account.js';
import { GRAPHQL_ACCEPT, matchErrorBody } from '@neurouter/compiler';
import type { FastifyInstance } from 'fastify';
import type { ToolDef } from '@neurouter/shared';
import { executorTransport, type Services } from './deps.js';
import { newId } from './kernel/lib/ids.js';
import type { RuntimeBundle } from './kernel/runtime-config.js';
import { apiToolEntry } from './dataplane/mcp/surface.js';
import type { RunContext } from './dataplane/pipeline/context.js';
import { LocalLinkService } from './controlplane/auth/local-link.js';
import { LoginService } from './controlplane/auth/login.js';
import { OpenIdClientProvider, type OidcProvider } from './controlplane/auth/oidc.js';
import { socialProvidersFromEnv, type SocialProvider, type SocialProviderId } from './controlplane/auth/providers.js';
import { enabledAuthProviders } from './kernel/config/env.js';
import { SessionService } from './controlplane/auth/sessions.js';
import { embedderView, type ApiContext } from './controlplane/api/context.js';
import { graphqlProbeVerdict, operationProbeVerdict, probeBodyErrorVerdict, probeVerdict } from './controlplane/environments/probe.js';
import { apiPlugin } from './controlplane/api/plugin.js';
import type { ConnectionProbe, ConsolePorts } from './controlplane/api/ports.js';
import { Views } from './controlplane/api/views.js';
import { graphqlCallUrl } from './dataplane/pipeline/graphql-url.js';
import { probeOperation, probeRequest, type ProbeAuth } from './dataplane/http/probe-request.js';

/** How much of a probe's response body is read (enough for a JSON error body). */
const PROBE_BODY_BYTES = 64 * 1024;

/** The first `max` bytes of a response body as text; the rest is cancelled, never downloaded. */
async function readHead(res: Response, max: number): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    while (n < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      n += value.byteLength;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return n > max ? null : Buffer.concat(chunks).toString('utf8');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Console wiring (composition root, like `deps.ts`): builds the control plane's ApiContext and the
 * data-plane ports it is allowed to use (search, agent view, environment tests, mock reset).
 */
export function buildApiContext(s: Services, opts: { oidcProvider?: OidcProvider | null; socialProviders?: ReadonlyMap<SocialProviderId, SocialProvider> } = {}): ApiContext {
  const { config } = s;
  const sessions = new SessionService(s.dbs.main.db, s.clock, {
    cookieName: config.cookieNames.session,
    secure: config.publicUrl.startsWith('https://'),
    ttlMs: config.env.SESSION_TTL_HOURS * 3_600_000,
    idleMs: config.env.SESSION_IDLE_MINUTES * 60_000,
  });
  // AUTH_PROVIDERS (when set) decides which providers are on; unset = the OIDC_* provider when configured (0.5.1)
  const enabled = enabledAuthProviders(config.env);
  const oidcProvider: OidcProvider | null =
    opts.oidcProvider !== undefined
      ? opts.oidcProvider
      : enabled.includes('oidc') && config.env.OIDC_ISSUER && config.env.OIDC_CLIENT_ID && config.env.OIDC_CLIENT_SECRET
        ? new OpenIdClientProvider({ issuer: config.env.OIDC_ISSUER, clientId: config.env.OIDC_CLIENT_ID, clientSecret: config.env.OIDC_CLIENT_SECRET, allowInsecure: !config.isProduction && config.env.OIDC_ISSUER.startsWith('http://') })
        : null;
  const login = new LoginService(
    s.dbs.main.db,
    s.clock,
    s.envelope,
    s.users,
    s.audit,
    {
      redirectUri: `${config.publicUrl}/api/auth/oidc/callback`, publicUrl: config.publicUrl, scopes: config.env.OIDC_SCOPES, groupsClaim: config.env.OIDC_GROUPS_CLAIM, adminGroups: config.env.OIDC_ADMIN_GROUPS, defaultRole: config.env.OIDC_DEFAULT_ROLE, allowedEmailDomains: config.env.OIDC_ALLOWED_EMAIL_DOMAINS,
      // an invited email may sign in even outside the allowed domains (multi-tenancy spec §2.4)
      invited: (email) => s.invites.hasPendingFor(email),
      assumeEmailVerified: config.env.OIDC_ASSUME_EMAIL_VERIFIED,
    },
    oidcProvider,
    opts.socialProviders ?? socialProvidersFromEnv(config.env, enabled, s.outboundFetch as typeof fetch),
    s.identity,
  );
  const links = new LocalLinkService(s.dbs.main.db, s.clock, s.users, s.audit, config.publicUrl, s.identity);
  const views = new Views(s.dbs.main.db, config.publicUrl, s.namedSecrets, s.envRefs, async (tenantId) => (s.tenancy.multi ? ((await s.tenancy.byId(tenantId))?.slug ?? null) : null));

  /**
   * The signed-in console user acting through the data plane (`via: console`). Every id here lands in uuid columns
   * on Postgres (audit `user_id`, `oauth_client_id`, …): the real user id, and null for the token and client a
   * console session does not have; never a placeholder string (0.4.0 staging F1: `'console'` stopped the audit writer).
   */
  const adminCtx = async (bundle: RuntimeBundle, userId: string): Promise<RunContext> => ({
    tenantId: bundle.tenantId,
    server: { id: bundle.server.id, slug: bundle.server.slug },
    environment: { id: bundle.environment.id, slug: bundle.environment.slug, kind: bundle.environment.kind },
    // the user's IdP groups and claims and account (role, email domain) in this organization, as on their OAuth tokens
    principal: { type: 'user', userId, oauthTokenId: null, oauthClientId: null, scopes: ['tools:read', 'tools:write', 'code:run'], familyId: `console:${userId}`, name: 'console', ...(await s.identity.forUser(bundle.tenantId, userId)), account: await accountOf(s.dbs.main.db, bundle.tenantId, userId) },
    credentialKey: `console:${userId}`,
    origin: 'live',
    client: { name: 'neurouter-console', version: s.version, protocolVersion: null, era: 'modern', caps: null },
    bundle,
    taskId: null,
    via: 'console',
    mode: 'tool',
    traceparent: null,
    ip: null,
    userAgent: null,
    requestId: newId(),
  });
  const bundleOf = async (tenantId: string, environmentId: string) => {
    const b = await s.runtime.getByEnvironmentId(tenantId, environmentId);
    if (!b) throw new Error('environment has no active build');
    return b;
  };

  /**
   * "Test connection" without a tool (0.5.2). GraphQL: a POST of `{ __typename }` to the call URL. REST: a GET of a
   * real read operation (`probeOperation`) at the URL a call to it uses (`probeRequest` = the pipeline's request
   * builder); a build with none falls back to a HEAD of the base URL, where a 404 is only a warning.
   */
  const probeTools = (tools: readonly ToolDef[]): ToolDef[] => {
    const gql = tools.find((t) => t.binding.type === 'graphql');
    const op = gql ? null : probeOperation(tools);
    return gql ? [gql] : op ? [op] : [];
  };
  const probeConnection = async (baseUrl: string, all: readonly ToolDef[], allowHttp: boolean, auth: ProbeAuth | null = null): Promise<ConnectionProbe> => {
    const t0 = s.clock.now();
    const tools = probeTools(all);
    const sent = auth !== null;
    // the credential and static headers of a call (GraphQL and HEAD probes; the REST probe builds its request as a call does)
    const authHeaders = auth ? { ...lowerKeys(auth.staticHeaders), ...auth.headers } : {};
    const withQuery = (u: URL) => {
      for (const [k, v] of Object.entries(auth?.query ?? {})) u.searchParams.set(k, v);
      return u;
    };
    try {
      const gql = tools.find((t) => t.binding.type === 'graphql');
      if (gql && gql.binding.type === 'graphql') {
        // probe the URL tool calls post to, with a request every GraphQL server answers: a 404 there means calls will 404 too
        const url = graphqlCallUrl(baseUrl, gql.binding.endpointPath);
        const res = await s.upstreamFetchFor(allowHttp)(withQuery(new URL(url.href)).href, { method: 'POST', headers: { ...authHeaders, accept: GRAPHQL_ACCEPT, 'content-type': 'application/json' }, body: '{"query":"{ __typename }"}', signal: AbortSignal.timeout(5000) });
        await res.body?.cancel().catch(() => undefined);
        return { ...graphqlProbeVerdict(url.href, res.status, sent), latencyMs: s.clock.now() - t0, status: res.status };
      }
      const op = probeOperation(tools);
      if (op) {
        // the credential goes only to the base URL's host (an operation with its own server gets none)
        const sameHost = new URL(probeRequest(op, baseUrl, s.version).url.href).host === new URL(baseUrl).host;
        const req = probeRequest(op, baseUrl, s.version, sameHost ? auth : null);
        const name = 'operationId' in op.sourceRef && op.sourceRef.operationId ? op.sourceRef.operationId : op.name;
        let res: Response;
        try {
          res = await s.upstreamFetchFor(allowHttp)(req.url.href, { method: 'GET', headers: req.headers, signal: AbortSignal.timeout(5000) });
        } catch (err) {
          // the API answered, with more than a call may read (a download the probe should not have picked)
          if ((err as { code?: string }).code === 'too_large') return { ok: true, outcome: 'warning', latencyMs: s.clock.now() - t0, detail: `GET ${req.url.href} (${name}) answered with a response too large to read: the API is reachable.` };
          throw err;
        }
        // at most 64 KB of the body (an error in a 2xx body, Slack's {"ok": false, "error": …}); the rest is not read
        let head: string | null = null;
        if (res.ok && op.binding.errorBody) head = await readHead(res, PROBE_BODY_BYTES);
        else await res.body?.cancel().catch(() => undefined);
        // the URL shown never carries a query credential
        const shown = withoutQuery(req.url, Object.keys(auth?.query ?? {}));
        const verdict = operationProbeVerdict(shown, res.status, name, { baseUrl, pathTemplate: op.binding.pathTemplate }, sent && sameHost);
        const bodyError = head !== null && op.binding.errorBody ? matchErrorBody(op.binding.errorBody, parseJson(head)) : null;
        if (bodyError) return { ...probeBodyErrorVerdict(shown, res.status, name, bodyError, sent && sameHost), latencyMs: s.clock.now() - t0, status: res.status };
        return { ...verdict, latencyMs: s.clock.now() - t0, status: res.status };
      }
      const res = await s.upstreamFetchFor(allowHttp)(withQuery(new URL(baseUrl)).href, { method: 'HEAD', headers: authHeaders, signal: AbortSignal.timeout(5000) });
      await res.body?.cancel().catch(() => undefined);
      return { ...probeVerdict(baseUrl, res.status, sent), latencyMs: s.clock.now() - t0, status: res.status };
    } catch (err) {
      return { ok: false, outcome: 'fail', latencyMs: null, detail: (err as Error).message.slice(0, 300) };
    }
  };

  /**
   * The credential a call to the environment sends, for its Test connection: the static kinds only (bearer, header,
   * query, basic). An OAuth or per-user credential is not fetched for a probe; null then, or when a secret is missing.
   */
  const probeAuth = async (env: RuntimeBundle['environment'], tenantId: string, userId: string): Promise<ProbeAuth | null> => {
    if (!['bearer', 'header', 'query', 'basic'].includes(env.auth.type)) return null;
    const cred = await s.credentials.resolve(env.auth, { tenantId, environmentId: env.id, userId, publicUrl: config.publicUrl });
    if (!cred.ok) return null;
    const statics = await s.credentials.staticHeaders(env.headers, { tenantId, environmentId: env.id });
    return { headers: cred.headers, query: cred.query, staticHeaders: statics.ok ? statics.headers : {} };
  };

  const ports: ConsolePorts = {
    async searchTools(tenantId, environmentId, q, format, limit, userId) {
      const ctx = await adminCtx(await bundleOf(tenantId, environmentId), userId);
      const res = await s.dispatcher.search(ctx, q, limit, format, true);
      return { tools: res.tools as unknown as Array<Record<string, unknown>>, totalVisible: res.totalVisible, mode: res.mode, ...(res.tools.length ? {} : { hint: 'No tool matches. If the user needs something this API cannot do, call neurouter_report_unmet_need.' }) };
    },
    async searchBuild(tenantId, environmentId, buildId, q, limit, userId) {
      const bundle = await s.runtime.withBuild(await bundleOf(tenantId, environmentId), buildId);
      if (!bundle) return null;
      const res = await s.dispatcher.search(await adminCtx(bundle, userId), q, limit, 'json', false);
      return { tools: res.tools.map((t) => ({ name: t.name, title: t.title, score: t.score })), mode: res.mode };
    },
    async agentEntry(tenantId, tool: ToolDef, environmentId, userId) {
      if (!environmentId) return { name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema };
      const ctx = await adminCtx(await bundleOf(tenantId, environmentId), userId);
      return apiToolEntry(ctx, tool) as unknown as Record<string, unknown>;
    },
    async testEnvironment(tenantId, environmentId, toolName, args, userId, baseUrlOverride) {
      const bundle = await bundleOf(tenantId, environmentId);
      // the editor's unsaved base URL (0.5.1), else the saved one; tool test calls always use the saved environment
      const env = !toolName && baseUrlOverride ? { ...bundle.environment, baseUrl: baseUrlOverride, isMock: baseUrlOverride.startsWith('mock:') } : bundle.environment;
      const credential = await s.credentials.presence(env.auth, env.id, tenantId);
      if (!toolName) {
        if (env.isMock) return { ok: true, outcome: 'ok', latencyMs: 0, credential: 'not_required' };
        // P1b-15: the saved base URL gets the environment's credential, as a call would, so a 401 rejects it; an
        // unsaved base URL (the editor's draft) never receives a stored secret, and there a 401/403 only shows the API is there
        const auth = env.baseUrl === bundle.environment.baseUrl && credential === 'ok' ? await probeAuth(bundle.environment, tenantId, userId) : null;
        const out = await probeConnection(env.baseUrl, bundle.build.tools, env.allowHttp, auth);
        return { ...out, credential: out.credentialRejected ? 'rejected' : credential };
      }
      const tool = bundle.build.tools.find((t) => t.name === toolName && !t.hidden);
      if (!tool) return { ok: false, outcome: 'fail', latencyMs: null, credential, detail: `Unknown tool ${toolName}` };
      if (tool.risk.write) return { ok: false, outcome: 'fail', latencyMs: null, credential, detail: 'Test calls are limited to read tools' };
      const t0 = s.clock.now();
      const out = await s.pipeline.invoke(await adminCtx(bundle, userId), toolName, args ?? {});
      const status = out.error?.code === 'upstream_auth' ? 'rejected' : credential;
      return { ok: out.ok, outcome: out.ok ? 'ok' : 'fail', latencyMs: s.clock.now() - t0, credential: status, ...(out.ok ? { result: out.value } : { detail: out.error?.message ?? out.status }) };
    },
    probeConnection,
    probeTools,
    upstreamConnected: (tenantId, environmentId, userId) => s.upstreamOAuth.connected(tenantId, environmentId, userId),
    async resetMock(tenantId, environmentId, seed) {
      // the environment's shared namespace, in the store every instance reads (multi-tenancy spec §7.4)
      await s.mockStore.reset({ tenantId, environmentId, name: 'env' }, seed);
    },
    async mockSample(tenantId, environmentId, tool, userId) {
      const bundle = await bundleOf(tenantId, environmentId);
      if (!bundle.environment.isMock || tool.risk.write) return null;
      const args = tool.examples[0]?.arguments ?? {};
      const out = await s.pipeline.invoke({ ...(await adminCtx(bundle, userId)), mockNamespace: `preview:${environmentId}` }, tool.name, args);
      return out.ok ? out.value : null;
    },
    executorStatus() {
      const last = s.executorHealth.last;
      return { mode: config.env.NEUROUTER_EXECUTOR_MODE, transport: executorTransport(config), ok: s.executorHealth.healthy, montyVersion: last?.montyVersion || null, poolMax: last?.poolSize ?? config.env.NEUROUTER_EXECUTOR_POOL_MAX, busy: last?.busy ?? 0, detail: last?.detail ?? null, workerNetwork: last?.workerNetwork ?? null };
    },
  };

  return {
    adminMcp: s.adminMcp,
    adminCalls: s.adminCalls,
    handoffs: s.handoffs,
    adminHost: s.adminHost,
    config,
    logger: s.logger,
    clock: s.clock,
    dbs: s.dbs,
    coord: s.coord,
    tenancy: s.tenancy,
    envRefs: s.envRefs,
    modelKeys: s.modelKeys,
    quotas: s.quotas,
    features: s.extensions.features ?? (async () => ({})),
    version: s.version,
    settings: s.settings,
    identity: s.identity,
    audit: s.audit,
    auditStore: s.auditStore,
    jobs: s.jobs,
    namedSecrets: s.namedSecrets,
    runtime: s.runtime,
    servers: s.servers,
    builds: s.builds,
    policies: s.policySets,
    ...(s.extensions.policies ? { policyTools: s.extensions.policies } : {}),
    customers: s.customers,
    fetchSpec: s.fetchSpec,
    introspectGraphql: s.introspectGraphql,
    configSync: s.configSync,
    apiKeys: s.apiKeys,
    users: s.users,
    invites: s.invites,
    sessions,
    login,
    oidcProvider,
    onNoMembership: s.extensions.auth?.onNoMembership ?? null,
    entitlements: s.entitlementsOf,
    codeModeFor: s.codeModeFor,
    links,
    views,
    ports,
    embedderStatus: () => embedderView(s.embedder.status()),
    embedderModel: config.env.EMBEDDINGS_ENABLED ? config.env.EMBEDDINGS_MODEL : null,
    coordinationBackend: s.coord.backend,
    rateLimit: s.rateLimitStore,
    instanceId: config.instanceId,
    postCommit: s.postCommit,
    ...(s.mcpSync && s.mcpOAuth ? { mcpUpstreams: { sync: s.mcpSync, oauth: s.mcpOAuth } } : {}),
    evals: s.evals,
    approvals: s.approvals,
    ...(s.extensions.approvals ? { approvalsExt: s.extensions.approvals } : {}),
  };
}

/** The console `/api` + `/public` plugin for `routePlugins`. */
export function consolePlugin(s: Services, ctx?: ApiContext): (app: FastifyInstance) => Promise<void> {
  const c = ctx ?? buildApiContext(s);
  return (app) => apiPlugin(app, c);
}

/** One-time console sign-in URL (CLI `console-link`, first-start banner). */
export async function mintConsoleLink(s: Services): Promise<string> {
  return (await new LocalLinkService(s.dbs.main.db, s.clock, s.users, s.audit, s.config.publicUrl).create()).url;
}

const lowerKeys = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

/** A URL for display without the query parameters that carry a credential. */
function withoutQuery(url: URL, names: readonly string[]): string {
  if (!names.length) return url.href;
  const u = new URL(url.href);
  for (const n of names) u.searchParams.delete(n);
  return u.href;
}
