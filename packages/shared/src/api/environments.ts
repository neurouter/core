import * as z from 'zod';
import { CredentialState, EnvironmentKind, HealthStatus, ConfirmMode, ManagedBy, ResourceStatus, DiscoveryMode, EnvAccess } from '../domain/enums.js';
import { Limits, LimitsInput } from '../config/limits.js';
import { LoginExchangeConfig } from '../config/login-exchange.js';
import { Policy } from '../config/policy.js';
import { SecretName, SecretRefString } from '../config/secret-ref.js';
import { staticHeaderProblem } from '../config/static-headers.js';
import { ConfigLocation, EnvSlug, Id, IdParams, IsoDateTime, Items } from './common.js';
import { endpoint } from './endpoint.js';
import { BuildRow } from './specs.js';

/* ------------------------------------------------------------------ upstream auth (§13.5, §14.7) */

const HttpUrl = z.url({ protocol: /^https?$/ });
const HeaderName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/, 'invalid header name');

/**
 * `mcp_oauth` (docs/mcp-upstreams.md): Neurouter registers at the MCP server's authorization server (pre-registered
 * client, client ID metadata document or dynamic registration) and each user signs in once (`per_user`), or an
 * admin connects one account everybody uses (`shared`).
 */
export const McpOAuthIn = z.object({
  type: z.literal('mcp_oauth'),
  mode: z.enum(['per_user', 'shared']).default('per_user'),
  /** auto = pre-registered when `clientId` is set, else a client ID metadata document when supported, else dynamic registration */
  registration: z.enum(['auto', 'preregistered', 'cimd', 'dcr']).default('auto'),
  clientId: z.string().min(1).max(512).optional(),
  clientSecretRef: SecretRefString.optional(),
  /** Scopes asked for in addition to the ones the server names. */
  scopes: z.array(z.string().min(1).max(200)).max(50).optional(),
  /** The authorization server, pinned at first discovery (a later discovery naming another one is refused). */
  issuer: HttpUrl.optional(),
  /** Forward an inbound external-issuer token whose audience names the upstream instead (off by default). */
  forwardInboundToken: z.boolean().optional(),
  /** The audience a forwarded token must carry; default: the upstream's canonical resource URI. */
  upstreamAudience: z.string().max(2048).optional(),
  access: z.literal('members').default('members'),
});
export type McpOAuthIn = z.infer<typeof McpOAuthIn>;

/** Upstream credential descriptor as sent by the console: secret **references** only, never values. */
export const UpstreamAuthIn = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('bearer'), secretRef: SecretRefString }),
  z.object({ type: z.literal('header'), headerName: HeaderName, secretRef: SecretRefString }),
  z.object({ type: z.literal('query'), paramName: z.string().min(1).max(128), secretRef: SecretRefString }),
  z.object({ type: z.literal('basic'), username: z.string().min(1).max(256), secretRef: SecretRefString }),
  /** `tokenUrl` may be left out on an MCP-upstream environment: it is discovered from the server (docs/mcp-upstreams.md). */
  z.object({ type: z.literal('oauth_client_credentials'), tokenUrl: HttpUrl.optional(), clientId: z.string().min(1), clientSecretRef: SecretRefString, scopes: z.array(z.string()).default([]), audience: z.string().optional() }),
  z.object({
    type: z.literal('oauth_passthrough'),
    /** broker: users connect once via the API's AS; forward_inbound: forward the external-AS JWT (§13.4). */
    mode: z.enum(['broker', 'forward_inbound']).default('broker'),
    authorizationUrl: HttpUrl.optional(),
    tokenUrl: HttpUrl.optional(),
    clientId: z.string().optional(),
    clientSecretRef: SecretRefString.optional(),
    scopes: z.array(z.string()).default([]),
    upstreamAudience: z.string().optional(),
  }),
  /** Per-user sign-in through the API's own login call (no OAuth server upstream); see LoginExchangeConfig. */
  z.object({ type: z.literal('login_exchange'), login: LoginExchangeConfig, access: EnvAccess.default('customers') }),
  /** OAuth through the upstream MCP server's own authorization server, found by discovery (docs/mcp-upstreams.md). */
  McpOAuthIn,
]);
export type UpstreamAuthIn = z.infer<typeof UpstreamAuthIn>;

const SecretState = z.object({ hasSecret: z.boolean(), secretUpdatedAt: IsoDateTime.nullable() });

/** Same as `UpstreamAuthIn` plus secret presence (values never leave the server; refs masked in demo mode). */
export const UpstreamAuthOut = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).extend(SecretState.shape),
  z.object({ type: z.literal('bearer'), secretRef: z.string() }).extend(SecretState.shape),
  z.object({ type: z.literal('header'), headerName: z.string(), secretRef: z.string() }).extend(SecretState.shape),
  z.object({ type: z.literal('query'), paramName: z.string(), secretRef: z.string() }).extend(SecretState.shape),
  z.object({ type: z.literal('basic'), username: z.string(), secretRef: z.string() }).extend(SecretState.shape),
  z.object({ type: z.literal('oauth_client_credentials'), tokenUrl: z.string().optional(), clientId: z.string(), clientSecretRef: z.string(), scopes: z.array(z.string()), audience: z.string().optional() }).extend(SecretState.shape),
  z
    .object({
      type: z.literal('oauth_passthrough'),
      mode: z.enum(['broker', 'forward_inbound']),
      authorizationUrl: z.string().optional(),
      tokenUrl: z.string().optional(),
      clientId: z.string().optional(),
      clientSecretRef: z.string().optional(),
      scopes: z.array(z.string()),
      upstreamAudience: z.string().optional(),
      /** Broker: the current user's own upstream connection. */
      connected: z.boolean(),
      connectUrl: z.string().nullable(),
    })
    .extend(SecretState.shape),
  z
    .object({
      type: z.literal('login_exchange'),
      login: LoginExchangeConfig,
      /** Who may connect (customers: anyone who can sign in to the API). */
      access: EnvAccess,
      /** The current user's own upstream sign-in. */
      connected: z.boolean(),
      connectUrl: z.string(),
    })
    .extend(SecretState.shape),
  z
    .object({
      type: z.literal('mcp_oauth'),
      mode: z.enum(['per_user', 'shared']),
      registration: z.enum(['auto', 'preregistered', 'cimd', 'dcr']),
      clientId: z.string().optional(),
      clientSecretRef: z.string().optional(),
      scopes: z.array(z.string()),
      issuer: z.string().optional(),
      forwardInboundToken: z.boolean(),
      upstreamAudience: z.string().optional(),
      access: z.literal('members'),
      /** per_user: the current user's own connection; shared: the shared connection */
      connected: z.boolean(),
      connectUrl: z.string().nullable(),
      /** How Neurouter registered at the authorization server, and when (null before the first sign-in). */
      registered: z.object({ method: z.enum(['preregistered', 'cimd', 'dcr']), at: IsoDateTime }).nullable(),
      /** The scopes the viewer's (or the shared) grant holds. */
      grantedScopes: z.array(z.string()),
      shared: z.object({ connected: z.boolean(), by: z.string().nullable(), at: IsoDateTime.nullable() }).nullable(),
    })
    .extend(SecretState.shape),
]);
export type UpstreamAuthOut = z.infer<typeof UpstreamAuthOut>;

/* ------------------------------------------------------------------ writes */

export const WritesConfig = z.object({
  enabled: z.boolean(),
  /** Write allow-list; null = all write tools. */
  tools: z.array(z.string()).nullable().optional(),
  confirm: ConfirmMode,
  /** Typed confirmation: must equal the environment slug when kind=prod and enabled. */
  confirmEnvironmentSlug: z.string().optional(),
});
export type WritesConfig = z.infer<typeof WritesConfig>;

export const WritesView = z.object({
  enabled: z.boolean(),
  tools: z.array(z.string()).nullable(),
  confirm: ConfirmMode,
  writeToolCount: z.number().int(),
  enabledToolNames: z.array(z.string()),
});
export type WritesView = z.infer<typeof WritesView>;

/* ------------------------------------------------------------------ environments */

export const EnvironmentHealth = z.object({ status: HealthStatus, checkedAt: IsoDateTime.nullable(), latencyMs: z.number().int().nullable(), error: z.string().nullable() });
export type EnvironmentHealth = z.infer<typeof EnvironmentHealth>;

export const EnvironmentDetail = z.object({
  id: Id,
  serverId: Id,
  slug: z.string(),
  name: z.string(),
  kind: EnvironmentKind,
  /** `mock:` for the in-process mock. */
  baseUrl: z.string(),
  isMock: z.boolean(),
  /** The built-in `mock` environment (cannot be deleted). */
  builtin: z.boolean(),
  status: ResourceStatus,
  buildId: Id.nullable(),
  build: BuildRow.nullable(),
  auth: UpstreamAuthOut,
  headers: z.record(z.string(), z.string()),
  writes: WritesView,
  codeMode: z.boolean(),
  limits: Limits,
  policies: z.array(Policy),
  discovery: DiscoveryMode.nullable(),
  allowedHosts: z.array(z.string()),
  allowHttp: z.boolean(),
  autoPromote: z.boolean(),
  health: EnvironmentHealth,
  credential: CredentialState,
  mcpUrl: z.string(),
  managedBy: ManagedBy,
  config: ConfigLocation.nullable(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type EnvironmentDetail = z.infer<typeof EnvironmentDetail>;

export const EnvironmentCreate = z.object({
  slug: EnvSlug,
  name: z.string().min(1).max(100).optional(),
  kind: EnvironmentKind,
  baseUrl: z.union([z.literal('mock:'), HttpUrl]),
  auth: UpstreamAuthIn.default({ type: 'none' }),
  /** Static headers (P1-16): no credentials (those go in `auth`); a value may be a `secret:NAME` reference. */
  headers: z
    .record(HeaderName, z.string().max(4096))
    .superRefine((h, ctx) => {
      for (const [name, value] of Object.entries(h)) {
        const problem = staticHeaderProblem(name, value);
        if (problem) ctx.addIssue({ code: 'custom', path: [name], message: problem });
      }
    })
    .optional(),
  codeMode: z.boolean().optional(),
  limits: LimitsInput.optional(),
  allowedHosts: z.array(z.string().min(1).max(253)).optional(),
  allowHttp: z.boolean().optional(),
  autoPromote: z.boolean().optional(),
});
export type EnvironmentCreate = z.infer<typeof EnvironmentCreate>;

/**
 * A PATCH changes only the fields it names. `auth` is re-declared without the create default: zod 4 applies a
 * `.default()` even inside `.partial()`, so `EnvironmentCreate`'s `auth: {type: 'none'}` used to reach every patch that
 * left `auth` out (a rate-limit change, the console's Save) and wiped the environment's credential.
 */
export const EnvironmentPatch = EnvironmentCreate.omit({ slug: true, auth: true })
  .partial()
  .extend({ auth: UpstreamAuthIn.optional(), policies: z.array(Policy).optional(), status: z.enum(['active', 'disabled']).optional(), discovery: DiscoveryMode.nullable().optional() });
export type EnvironmentPatch = z.infer<typeof EnvironmentPatch>;

export const SetToolWriteBody = z.object({
  enabled: z.boolean(),
  /** Optional: also sets the environment confirm mode (prod enable: elicit|deny_without_elicitation). */
  confirm: z.enum(['elicit', 'deny_without_elicitation']).optional(),
  /** Required to turn on a write on a prod environment whose writes are off (typed confirm, frontend G4). */
  confirmEnvironmentSlug: z.string().optional(),
});
export type SetToolWriteBody = z.infer<typeof SetToolWriteBody>;

export const PinBuildBody = z.object({
  buildId: Id,
  /** Pin even though the environment's published policies do not validate against the build (audited). */
  acknowledgePolicyErrors: z.boolean().optional(),
  /** MCP upstreams: pin a build whose upstream changes need review (audited as `upstream_mcp.change_accepted`). */
  acknowledgeUpstreamChanges: z.boolean().optional(),
});
export const SetSecretBody = z.object({ value: z.string().min(1).max(8192) });
export type SetSecretBody = z.infer<typeof SetSecretBody>;

export const SecretRef = z.object({ name: z.string(), ref: z.string(), updatedAt: IsoDateTime });
export type SecretRef = z.infer<typeof SecretRef>;

/**
 * `baseUrl` (0.5.1): without `toolName`, probe this base URL (the editor's unsaved value) instead of the saved one;
 * the result is not recorded as the environment's health.
 */
export const EnvTestBody = z.object({ toolName: z.string().min(1).optional(), arguments: z.record(z.string(), z.unknown()).optional(), baseUrl: z.union([z.literal('mock:'), HttpUrl]).optional() });
export type EnvTestBody = z.infer<typeof EnvTestBody>;

export const EnvTestResult = z.object({
  /** Reachable / the test call succeeded. True for a `warning` outcome too (older clients show it as OK). */
  ok: z.boolean(),
  /**
   * 0.5.2: `warning` = reachable, but the probe could not show that tool calls will work (a REST base URL whose root
   * answers 404 when the build has no read operation to try). Absent from servers before 0.5.2: use `ok`.
   */
  outcome: z.enum(['ok', 'warning', 'fail']).optional(),
  latencyMs: z.number().int().nullable(),
  status: z.number().int().optional(),
  credential: z.enum(['ok', 'missing', 'rejected', 'not_required']),
  detail: z.string().optional(),
  /** Shaped result of the test call (read tools only). */
  result: z.unknown().optional(),
});
export type EnvTestResult = z.infer<typeof EnvTestResult>;

export const TestDraftBody = z.object({ baseUrl: z.union([z.literal('mock:'), HttpUrl]), auth: UpstreamAuthIn });
export type TestDraftBody = z.infer<typeof TestDraftBody>;

export const ResetMockBody = z.object({ seed: z.number().int().optional() });

export const DeleteConfirmQuery = z.object({ confirm: z.string().min(1) });

const ServerIdParams = z.object({ id: Id });
const SecretParams = z.object({ id: Id, name: SecretName });
const ToolWriteParams = z.object({ id: Id, toolName: z.string().min(1).max(64) });

export const LoginDetectResult = z.object({
  candidates: z.array(z.object({ loginTool: z.string(), refreshTool: z.string().nullable(), config: LoginExchangeConfig })),
});
export type LoginDetectResult = z.infer<typeof LoginDetectResult>;

/** A customer of an environment open to customers (no Neurouter account). */
export const CustomerView = z.object({
  id: Id,
  /** The name they signed in to the API with. */
  label: z.string(),
  status: z.enum(['active', 'blocked']),
  createdAt: IsoDateTime,
  lastSignInAt: IsoDateTime,
  lastUsedAt: IsoDateTime.nullable(),
  /** Active MCP connections (one per AI client they connected). */
  connections: z.number().int(),
});
export type CustomerView = z.infer<typeof CustomerView>;
const CustomerParams = z.object({ id: Id, customerId: Id });
export const SetCustomerBlockedBody = z.object({ blocked: z.boolean() });

export const environmentEndpoints = {
  list: endpoint({
    method: 'GET', path: '/api/servers/:id/environments', kind: 'json', access: ['environments:read'],
    summary: 'Environments of a server (incl. the built-in mock)', params: ServerIdParams, response: Items(EnvironmentDetail),
  }),
  create: endpoint({
    method: 'POST', path: '/api/servers/:id/environments', kind: 'json', status: 201, access: ['environments:write'],
    summary: 'Create an environment (read-only by default; 409 slug taken)', params: ServerIdParams, body: EnvironmentCreate, response: EnvironmentDetail,
  }),
  get: endpoint({
    method: 'GET', path: '/api/environments/:id', kind: 'json', access: ['environments:read'],
    summary: 'One environment', params: IdParams, response: EnvironmentDetail,
  }),
  update: endpoint({
    method: 'PATCH', path: '/api/environments/:id', kind: 'json', access: ['environments:write'],
    summary: 'Update an environment (409 config_managed)', params: IdParams, body: EnvironmentPatch, response: EnvironmentDetail,
  }),
  delete: endpoint({
    method: 'DELETE', path: '/api/environments/:id', kind: 'empty', access: ['environments:write'],
    summary: 'Delete an environment (?confirm=<slug>; 409 config_managed or builtin)', params: IdParams, query: DeleteConfirmQuery,
  }),
  setWrites: endpoint({
    method: 'PUT', path: '/api/environments/:id/writes', kind: 'json', access: ['writes:enable'],
    summary: 'Environment-wide write switch (422 prod confirm=none / slug mismatch; 409 config_managed)', params: IdParams, body: WritesConfig, response: EnvironmentDetail,
  }),
  setToolWrite: endpoint({
    method: 'PUT', path: '/api/environments/:id/writes/tools/:toolName', kind: 'json', access: ['writes:enable'],
    summary: 'One cell of the write-switch matrix (= writeSwitches.set)', params: ToolWriteParams, body: SetToolWriteBody, response: EnvironmentDetail,
  }),
  pinBuild: endpoint({
    method: 'PUT', path: '/api/environments/:id/build', kind: 'json', access: ['environments:write'],
    summary: 'Pin a build (422 build of another server or failed build; 422 policy_invalid when the published policies fail on it, unless acknowledgePolicyErrors)', params: IdParams, body: PinBuildBody, response: EnvironmentDetail,
  }),
  setSecret: endpoint({
    method: 'PUT', path: '/api/environments/:id/secrets/:name', kind: 'json', access: ['environments:write'],
    summary: 'Store an encrypted secret (write-only); reference it as secret:<name>', params: SecretParams, body: SetSecretBody, response: SecretRef,
  }),
  deleteSecret: endpoint({
    method: 'DELETE', path: '/api/environments/:id/secrets/:name', kind: 'empty', access: ['environments:write'],
    summary: 'Delete a stored secret', params: SecretParams,
  }),
  test: endpoint({
    method: 'POST', path: '/api/environments/:id/test', kind: 'json', access: ['environments:read'],
    summary: 'Health probe or a test call of a read tool (writes refused)', params: IdParams, body: EnvTestBody, response: EnvTestResult,
  }),
  resetMock: endpoint({
    method: 'POST', path: '/api/environments/:id/mock/reset', kind: 'empty', access: ['environments:write'],
    summary: 'Reseed the mock state (422 not a mock environment)', params: IdParams, body: ResetMockBody,
  }),
  testDraft: endpoint({
    method: 'POST', path: '/api/spec-previews/:id/test-connection', kind: 'json', access: ['servers:write'],
    summary: 'Test a base URL + credential for a spec preview (wizard)', params: IdParams, body: TestDraftBody, response: EnvTestResult,
  }),
  detectLogin: endpoint({
    method: 'GET', path: '/api/environments/:id/login-detect', kind: 'json', access: ['environments:read'],
    summary: "Sign-in calls found in the environment's build (login_exchange candidates, best first)", params: IdParams, response: LoginDetectResult,
  }),
  customers: endpoint({
    method: 'GET', path: '/api/environments/:id/customers', kind: 'json', access: ['environments:read'],
    summary: 'Customers who connected to an environment open to customers (most recent sign-in first)', params: IdParams, response: Items(CustomerView),
  }),
  customerSignOut: endpoint({
    method: 'POST', path: '/api/environments/:id/customers/:customerId/sign-out', kind: 'empty', access: ['environments:write'],
    summary: "End a customer's connections and forget their API sign-in (they can connect again)", params: CustomerParams,
  }),
  customerBlock: endpoint({
    method: 'PUT', path: '/api/environments/:id/customers/:customerId/blocked', kind: 'empty', access: ['environments:write'],
    summary: 'Block (sign out and refuse sign-in) or unblock a customer', params: CustomerParams, body: SetCustomerBlockedBody,
  }),
  connectUpstream: endpoint({
    method: 'GET', path: '/oauth/upstream/:environmentId/connect', kind: 'navigation', status: 302, access: ['user'],
    summary: "Connect the user's own account at the API's authorization server (oauth_passthrough broker)", params: z.object({ environmentId: Id }),
  }),
} as const;

/* ------------------------------------------------------------------ write-switch matrix (§14.15) */

export const WriteSwitchMatrix = z.object({
  environments: z.array(z.object({ id: Id, slug: z.string(), kind: EnvironmentKind, writesEnabled: z.boolean(), confirm: ConfirmMode, managedBy: ManagedBy })),
  tools: z.array(z.object({ name: z.string(), title: z.string(), destructive: z.boolean(), cells: z.record(z.string(), z.boolean()) })),
});
export type WriteSwitchMatrix = z.infer<typeof WriteSwitchMatrix>;

export const writeSwitchEndpoints = {
  get: endpoint({
    method: 'GET', path: '/api/servers/:id/write-switches', kind: 'json', access: ['environments:read'],
    summary: 'Write tools × environments matrix (cells keyed by environment slug)', params: ServerIdParams, response: WriteSwitchMatrix,
  }),
} as const;
