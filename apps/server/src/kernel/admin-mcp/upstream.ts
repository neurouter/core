import type { AdminOAuthScope } from '@neurouter/shared';

/**
 * The port between the data plane and the control plane for the Admin MCP (docs/admin-mcp.md): the system
 * environment's upstream is the console API itself, called in-process as the user the agent acts for. Declared here,
 * implemented in `controlplane/admin-mcp/invoker.ts`, wired in `deps.ts` (the plane boundary stays intact).
 */

/** Who the call acts as and where it came from (recorded on the `admin_action` rows it causes). */
export interface SystemCallIdentity {
  tenantId: string;
  userId: string;
  principalType: 'api_key' | 'user';
  apiKeyId: string | null;
  oauthClientId: string | null;
  credentialKey: string;
  clientName: string | null;
  clientVersion: string | null;
  /** The outer `tool_call` row's request id (links the rows in the audit log). */
  requestId: string;
  toolName: string;
  /** Scopes in effect (granted ∩ ceiling ∩ deployment mode). */
  scopes: AdminOAuthScope[];
  ip: string | null;
  userAgent: string | null;
  serverId: string;
  environmentId: string;
  taskId: string | null;
}

export interface SystemRequest {
  identity: SystemCallIdentity;
  method: string;
  /** `/api/...` or `/_admin/...` (hand-written tools). */
  path: string;
  query: Record<string, string | string[]>;
  headers: Record<string, string>;
  body: unknown;
}

export interface SystemResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
  /** Ask the user to open a console page (URL elicitation, -32042; the link in the result for other clients). */
  elicit?: { url: string; message: string };
}

export interface SystemUpstream {
  handle(req: SystemRequest, signal?: AbortSignal): Promise<SystemResponse>;
}

/** Internal dispatch headers: a request from the network carrying either is refused with 400. */
export const INTERNAL_HEADER = 'x-neurouter-internal';
export const ADMIN_CALL_HEADER = 'x-neurouter-admin-call';
