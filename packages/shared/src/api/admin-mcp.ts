import * as z from 'zod';
import { SecretName } from '../config/secret-ref.js';
import { AdminMcpMode, AdminOAuthScope, AdminScopeName } from '../domain/admin-mcp.js';
import { Id, IdParams, IsoDateTime } from './common.js';
import { endpoint } from './endpoint.js';

/**
 * Admin MCP (docs/admin-mcp.md): the organization switch and its ceiling, admin keys and connected agents (Settings →
 * Agents), secret requests and key reveals (the pages an agent links its user to), and the generated OpenAPI
 * document. Every endpoint here is console-only except `secretRequests.create`, which `request_secret` calls.
 */

export const AdminKeyRow = z.object({
  id: Id,
  name: z.string(),
  displayPrefix: z.string(),
  scopes: z.array(AdminOAuthScope),
  profile: z.string().nullable(),
  owner: z.object({ id: Id, name: z.string() }),
  expiresAt: IsoDateTime.nullable(),
  revokedAt: IsoDateTime.nullable(),
  lastUsedAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
});
export type AdminKeyRow = z.infer<typeof AdminKeyRow>;

export const AdminGrantRow = z.object({
  id: Id,
  user: z.object({ id: Id, name: z.string(), email: z.string() }),
  client: z.object({ id: Id, name: z.string() }),
  scopes: z.array(z.string()),
  lastUsedAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
});
export type AdminGrantRow = z.infer<typeof AdminGrantRow>;

export const AdminMcpView = z.object({
  /** `NEUROUTER_ADMIN_MCP`: `off` hides the feature, `read` ignores write scopes. */
  mode: AdminMcpMode,
  enabled: z.boolean(),
  maxScopes: z.array(AdminScopeName),
  /** Set from neurouter.yaml (`org.adminMcp`): read-only here. */
  configManaged: z.boolean(),
  /** The MCP URL agents connect to (null while off). */
  url: z.string().nullable(),
  /** The system build: tool count, lint score, when it was built. */
  build: z.object({ id: Id, toolCount: z.number().int(), lintScore: z.number().int(), createdAt: IsoDateTime }).nullable(),
  /** Every admin write is stopped (the emergency switch). */
  emergencyStop: z.boolean(),
  /** The built-in approval rules (read-only Cedar). */
  builtinPolicies: z.string(),
  keys: z.array(AdminKeyRow),
  grants: z.array(AdminGrantRow),
});
export type AdminMcpView = z.infer<typeof AdminMcpView>;

export const AdminMcpPatch = z.object({ enabled: z.boolean().optional(), maxScopes: z.array(AdminScopeName).max(4).optional() });
export type AdminMcpPatch = z.infer<typeof AdminMcpPatch>;

export const AdminKeyCreate = z.object({
  name: z.string().min(1).max(100),
  scopes: z.array(AdminOAuthScope).min(1).default(['admin:read']),
  profile: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).optional(),
  /** Default 30 days, at most 90. */
  expiresInDays: z.number().int().min(1).max(90).optional(),
});
export type AdminKeyCreate = z.infer<typeof AdminKeyCreate>;

export const AdminKeyCreated = z.object({ key: AdminKeyRow, token: z.string() });
export type AdminKeyCreated = z.infer<typeof AdminKeyCreated>;

export const EmergencyStopBody = z.object({ enabled: z.boolean(), reason: z.string().max(500).optional() });

/* ------------------------------------------------------------------ secret requests */

export const SecretRequestCreate = z.object({
  /** The environment the secret belongs to. */
  environmentId: Id,
  /** The name the environment references as `secret:<name>`. */
  name: SecretName,
});
export type SecretRequestCreate = z.infer<typeof SecretRequestCreate>;

export const SecretRequestStatus = z.enum(['pending', 'set', 'expired']);

export const SecretRequestResult = z.object({
  id: Id,
  status: SecretRequestStatus,
  /** The reference to use in environment auth and headers. */
  ref: z.string(),
  /** The page where the user enters the value (pending only). The agent never sees the value. */
  url: z.string().nullable(),
  expiresAt: IsoDateTime,
  updatedAt: IsoDateTime.nullable(),
});
export type SecretRequestResult = z.infer<typeof SecretRequestResult>;

export const SecretRequestView = z.object({
  id: Id,
  status: SecretRequestStatus,
  name: z.string(),
  ref: z.string(),
  organization: z.object({ id: Id, name: z.string() }),
  server: z.object({ id: Id, slug: z.string(), name: z.string() }),
  /** `baseUrl`: where the environment sends its credential (the page shows it, so the user sees where the value goes). */
  environment: z.object({ id: Id, slug: z.string(), name: z.string(), kind: z.string(), baseUrl: z.string() }),
  /** The agent that asked (client name), when known. */
  client: z.string().nullable(),
  expiresAt: IsoDateTime,
  createdAt: IsoDateTime,
});
export type SecretRequestView = z.infer<typeof SecretRequestView>;

/* ------------------------------------------------------------------ key reveals */

export const KeyRevealView = z.object({
  id: Id,
  status: z.enum(['available', 'revealed', 'expired']),
  key: z.object({ id: Id, name: z.string(), displayPrefix: z.string(), server: z.string(), environment: z.string(), scopes: z.array(z.string()) }),
  client: z.string().nullable(),
  expiresAt: IsoDateTime,
});
export type KeyRevealView = z.infer<typeof KeyRevealView>;

export const KeyRevealed = z.object({ token: z.string(), key: KeyRevealView.shape.key });
export type KeyRevealed = z.infer<typeof KeyRevealed>;

const SecretRequestParams = IdParams;

export const adminMcpEndpoints = {
  get: endpoint({
    method: 'GET', path: '/api/admin-mcp', kind: 'json', access: ['settings:read'],
    summary: 'The Admin MCP of the organization: switch, scope ceiling, URL, admin keys and connected agents', response: AdminMcpView,
  }),
  update: endpoint({
    method: 'PATCH', path: '/api/admin-mcp', kind: 'json', access: ['settings:write'],
    summary: 'Turn the Admin MCP on or off and set its scope ceiling (off revokes admin tokens; 409 config_managed)', body: AdminMcpPatch, response: AdminMcpView,
  }),
  createKey: endpoint({
    method: 'POST', path: '/api/admin-mcp/keys', kind: 'json', access: ['settings:write'],
    summary: 'Create an admin key for a headless agent (scopes within your role and the ceiling; token shown once)', body: AdminKeyCreate, response: AdminKeyCreated,
  }),
  revokeKey: endpoint({
    method: 'POST', path: '/api/admin-mcp/keys/:id/revoke', kind: 'json', access: ['settings:write'],
    summary: 'Revoke an admin key', params: IdParams, response: AdminKeyRow,
  }),
  revokeGrant: endpoint({
    method: 'DELETE', path: '/api/admin-mcp/grants/:id', kind: 'empty', access: ['settings:write'],
    summary: 'Disconnect an agent: revoke its admin grant and tokens', params: IdParams,
  }),
  emergencyStop: endpoint({
    method: 'PUT', path: '/api/admin-mcp/emergency-stop', kind: 'json', access: ['settings:write'],
    summary: 'Stop (or allow again) every write through the Admin MCP of the organization', body: EmergencyStopBody, response: AdminMcpView,
  }),
  openapi: endpoint({
    method: 'GET', path: '/api/openapi.json', kind: 'json', access: ['user'], tenant: false,
    summary: 'The console API as an OpenAPI 3.1 document, generated from its contract (signed-in users)', response: z.record(z.string(), z.unknown()),
  }),
} as const;

export const secretRequestEndpoints = {
  create: endpoint({
    method: 'POST', path: '/api/secret-requests', kind: 'json', access: ['environments:write'],
    summary: 'Ask the user to enter a secret value in Neurouter (pending: a page link; set: the reference). Repeat the call to check',
    body: SecretRequestCreate, response: SecretRequestResult,
  }),
  get: endpoint({
    method: 'GET', path: '/api/secret-requests/:id', kind: 'json', access: ['user'],
    summary: 'A secret request (only for the user who started it)', params: SecretRequestParams, response: SecretRequestView,
  }),
} as const;

export const keyRevealEndpoints = {
  get: endpoint({
    method: 'GET', path: '/api/key-reveals/:id', kind: 'json', access: ['user'],
    summary: 'A new API key waiting to be shown (only to the user whose agent created it)', params: IdParams, response: KeyRevealView,
  }),
  reveal: endpoint({
    method: 'POST', path: '/api/key-reveals/:id/reveal', kind: 'json', access: ['user'],
    summary: 'Show the new key token once (console session of the same user)', params: IdParams, response: KeyRevealed,
  }),
} as const;
