import * as z from 'zod';
import { EnvironmentKind } from '../domain/enums.js';
import { Id, IdParams, IsoDateTime, Items, JobAccepted } from './common.js';
import { endpoint } from './endpoint.js';

/* ------------------------------------------------------------------ MCP upstreams (docs/mcp-upstreams.md) */

/** How the upstream MCP server is reached. `sse` is the deprecated HTTP+SSE transport of protocol 2024-11-05. */
export const McpTransport = z.enum(['auto', 'streamable_http', 'sse']);
export type McpTransport = z.infer<typeof McpTransport>;

/** Which upstream changes environments that follow builds (dev, qa, mock) take without a review. Prod never does. */
export const McpAccept = z.enum(['none', 'additive', 'all']);
export type McpAccept = z.infer<typeof McpAccept>;

/** Whether Neurouter believes the server's own tool annotations (read-only, destructive …). */
export const McpAnnotationTrust = z.enum(['verify', 'trust', 'ignore']);
export type McpAnnotationTrust = z.infer<typeof McpAnnotationTrust>;

/** `15m` … `daily`, or `never`. */
export const McpSyncInterval = z.enum(['15m', '30m', '1h', '6h', '12h', 'daily', 'never']);
export type McpSyncInterval = z.infer<typeof McpSyncInterval>;

export const MCP_SYNC_INTERVAL_MS: Record<McpSyncInterval, number | null> = { '15m': 15 * 60_000, '30m': 30 * 60_000, '1h': 3_600_000, '6h': 6 * 3_600_000, '12h': 12 * 3_600_000, daily: 24 * 3_600_000, never: null };

/** `servers.spec_source.mcp` (stored) and the settings an operator can change. */
export const McpSourceConfig = z.object({
  url: z.url({ protocol: /^https?$/ }),
  transport: McpTransport.default('auto'),
  sync: z.object({ interval: McpSyncInterval.default('6h'), accept: McpAccept.default('additive') }).default({ interval: '6h', accept: 'additive' }),
  annotationTrust: McpAnnotationTrust.default('verify'),
  /** The environment the server's snapshots are taken from (null: the first non-mock environment). */
  sourceEnvironmentId: Id.nullable().default(null),
});
export type McpSourceConfig = z.infer<typeof McpSourceConfig>;

export const McpEra = z.enum(['modern', 'legacy', 'sse']);
export type McpEra = z.infer<typeof McpEra>;

/** What the era probe found about an upstream (per environment). */
export const McpProbeView = z.object({
  era: McpEra,
  protocolVersion: z.string(),
  transport: z.enum(['streamable_http', 'sse']),
  serverInfo: z.object({ name: z.string(), title: z.string().optional(), version: z.string().optional() }).nullable(),
  capabilities: z.record(z.string(), z.unknown()),
  probedAt: IsoDateTime,
});
export type McpProbeView = z.infer<typeof McpProbeView>;

export const McpDriftItem = z.object({ tool: z.string(), kind: z.enum(['risk_raised', 'schema_changed', 'description_changed', 'removed', 'added']) });
export type McpDriftItem = z.infer<typeof McpDriftItem>;

export const McpChangeItem = z.object({
  tool: z.string(),
  class: z.enum(['additive', 'neutral', 'needs_review']),
  kinds: z.array(z.string()),
  /** Risk lowered or a suspicious description: always needs a person, whatever `accept` says. */
  personRequired: z.boolean(),
});
export type McpChangeItem = z.infer<typeof McpChangeItem>;

export const McpUpstreamView = z.object({
  serverId: Id,
  config: McpSourceConfig,
  /** The source environment's probe (null before the first successful one). */
  probe: McpProbeView.nullable(),
  /** The server's `instructions`, for display only: never shown to agents. */
  instructions: z.string().nullable(),
  lastSyncAt: IsoDateTime.nullable(),
  lastSyncError: z.string().nullable(),
  nextSyncAt: IsoDateTime.nullable(),
  environments: z.array(
    z.object({
      id: Id,
      slug: z.string(),
      kind: EnvironmentKind,
      buildId: Id.nullable(),
      /** A newer build waits for review on this environment. */
      pendingBuildId: Id.nullable(),
      pendingChanges: z.array(McpChangeItem),
      drift: z.array(McpDriftItem),
      blockedTools: z.array(z.string()),
    }),
  ),
});
export type McpUpstreamView = z.infer<typeof McpUpstreamView>;

export const McpUpstreamPatch = z.object({
  transport: McpTransport.optional(),
  sync: z.object({ interval: McpSyncInterval.optional(), accept: McpAccept.optional() }).optional(),
  /** `trust` is for admins only (audited as `server.annotation_trust`). */
  annotationTrust: McpAnnotationTrust.optional(),
  sourceEnvironmentId: Id.nullable().optional(),
});
export type McpUpstreamPatch = z.infer<typeof McpUpstreamPatch>;

export const McpAcceptBody = z.object({ buildId: Id, environments: z.array(Id).min(1).max(50) });
export type McpAcceptBody = z.infer<typeof McpAcceptBody>;

export const McpSyncResult = z.object({
  unchanged: z.boolean(),
  revisionId: Id.nullable(),
  buildId: Id.nullable(),
  summary: z.object({ added: z.array(z.string()), removed: z.array(z.string()), changed: z.array(z.string()) }),
  changes: z.array(McpChangeItem),
  /** Environments that did not take the new build because it needs a review. */
  heldFor: z.array(z.string()),
});
export type McpSyncResult = z.infer<typeof McpSyncResult>;

/** What OAuth discovery found for an `mcp_oauth` (or client-credentials) environment. */
export const McpAuthDiscoveryView = z.object({
  status: z.enum(['ok', 'issuer_changed', 'failed', 'not_needed', 'unknown']),
  error: z.string().nullable(),
  resource: z.string().nullable(),
  issuer: z.string().nullable(),
  /** A newer discovery named another authorization server: accept it to re-register. */
  proposedIssuer: z.string().nullable(),
  authorizationEndpoint: z.string().nullable(),
  tokenEndpoint: z.string().nullable(),
  registrationMethods: z.array(z.enum(['preregistered', 'cimd', 'dcr'])),
  registered: z.object({ method: z.enum(['preregistered', 'cimd', 'dcr']), at: IsoDateTime }).nullable(),
  scopesSupported: z.array(z.string()),
  pkceS256: z.boolean(),
  issParameterSupported: z.boolean(),
  /** Give these to the authorization server's admin when it needs a pre-registered client. */
  redirectUri: z.string(),
  clientMetadataUrl: z.string(),
  fetchedAt: IsoDateTime.nullable(),
});
export type McpAuthDiscoveryView = z.infer<typeof McpAuthDiscoveryView>;

export const UpstreamConnectionView = z.object({
  userId: Id,
  email: z.string().nullable(),
  shared: z.boolean(),
  scopes: z.array(z.string()),
  status: z.enum(['active', 'refresh_failed', 'revoked']),
  connectedAt: IsoDateTime,
});
export type UpstreamConnectionView = z.infer<typeof UpstreamConnectionView>;

const ServerIdParams = z.object({ id: Id });
const ConnectionParams = z.object({ id: Id, userId: Id });

export const mcpUpstreamEndpoints = {
  sync: endpoint({
    method: 'POST', path: '/api/servers/:id/sync', kind: 'json', status: 202, access: ['servers:write'],
    summary: 'Take a snapshot of an MCP upstream now (job result: McpSyncResult; 409 when the server is not an MCP upstream)', params: ServerIdParams, response: JobAccepted,
  }),
  get: endpoint({
    method: 'GET', path: '/api/servers/:id/upstream', kind: 'json', access: ['servers:read'],
    summary: 'An MCP upstream: protocol, last sync, per-environment drift and pending review', params: ServerIdParams, response: McpUpstreamView,
  }),
  update: endpoint({
    method: 'PATCH', path: '/api/servers/:id/upstream', kind: 'json', access: ['servers:write'],
    summary: 'Sync interval, auto-accept, annotation trust (trust: admins only) and source environment', params: ServerIdParams, body: McpUpstreamPatch, response: McpUpstreamView,
  }),
  accept: endpoint({
    method: 'POST', path: '/api/servers/:id/upstream/accept', kind: 'json', access: ['environments:write'],
    summary: 'Accept a reviewed build of an MCP upstream for some environments (audited)', params: ServerIdParams, body: McpAcceptBody, response: McpUpstreamView,
  }),
  authDiscovery: endpoint({
    method: 'GET', path: '/api/environments/:id/upstream-auth', kind: 'json', access: ['environments:read'],
    summary: 'OAuth discovery of an MCP-upstream environment (resource, issuer, registration, PKCE)', params: IdParams, response: McpAuthDiscoveryView,
  }),
  authRefresh: endpoint({
    method: 'POST', path: '/api/environments/:id/upstream-auth/refresh', kind: 'json', access: ['environments:write'],
    summary: 'Run OAuth discovery again', params: IdParams, response: McpAuthDiscoveryView,
  }),
  acceptIssuer: endpoint({
    method: 'POST', path: '/api/environments/:id/upstream-auth/accept-issuer', kind: 'json', access: ['environments:write'],
    summary: 'Accept a changed authorization server (re-registers; existing grants must sign in again)', params: IdParams, response: McpAuthDiscoveryView,
  }),
  sharedConnect: endpoint({
    method: 'POST', path: '/api/environments/:id/shared-connection', kind: 'json', access: ['environments:write'],
    summary: 'Start the shared OAuth connection of an mcp_oauth environment (admins); open authorizeUrl in a browser', params: IdParams, response: z.object({ authorizeUrl: z.string() }),
  }),
  sharedDisconnect: endpoint({
    method: 'DELETE', path: '/api/environments/:id/shared-connection', kind: 'empty', access: ['environments:write'],
    summary: 'End the shared OAuth connection (admins)', params: IdParams,
  }),
  connections: endpoint({
    method: 'GET', path: '/api/environments/:id/upstream-connections', kind: 'json', access: ['environments:read'],
    summary: 'Who is connected to the upstream (per-user and shared grants, with their scopes)', params: IdParams, response: Items(UpstreamConnectionView),
  }),
  revokeConnection: endpoint({
    method: 'DELETE', path: '/api/environments/:id/upstream-connections/:userId', kind: 'empty', access: ['environments:write'],
    summary: "Sign a member out of the upstream (deletes their grant and sessions)", params: ConnectionParams,
  }),
};

/** An MCP server's tool snapshot preview source (`POST /api/spec-previews`). */
export const McpPreviewSource = z.object({
  mcpUrl: z.url({ protocol: /^https?$/ }),
  transport: McpTransport.optional(),
  /** Headers for this import only (never stored), e.g. `Authorization: Bearer …` to list a token-protected server. */
  headers: z.array(z.object({ name: z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/), value: z.string().max(8192) })).max(10).optional(),
  /** One header whose value comes from an `env:NAME` reference (stored with the server). */
  headerRef: z.object({ name: z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/), secretRef: z.string() }).optional(),
  annotationTrust: McpAnnotationTrust.optional(),
  /** A previous preview of this URL whose OAuth sign-in (`mcp.auth.authorizeUrl`) lists the server now. */
  signedInPreviewId: Id.optional(),
});
export type McpPreviewSource = z.infer<typeof McpPreviewSource>;

/** What the import found about an MCP upstream (`SpecPreview.mcp`). */
export const McpPreviewInfo = z.object({
  url: z.string(),
  probe: McpProbeView.nullable(),
  auth: z.object({
    /** none: lists without a credential; token: a key or token is needed; oauth: signs in with OAuth */
    kind: z.enum(['none', 'token', 'oauth', 'unknown']),
    issuer: z.string().nullable(),
    registrationMethods: z.array(z.enum(['preregistered', 'cimd', 'dcr'])),
    scopes: z.array(z.string()),
    /** Open in a browser to sign in and list tools (the preview lists again after the callback). */
    authorizeUrl: z.string().nullable(),
    connected: z.boolean(),
  }),
  /** The server's instructions (display only; never shown to agents). */
  instructions: z.string().nullable(),
  error: z.string().nullable(),
});
export type McpPreviewInfo = z.infer<typeof McpPreviewInfo>;

