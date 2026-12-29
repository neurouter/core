import type { ContractVersion, OutputSchemaMode, Scope, TaskFraming, Via } from '@neurouter/shared';
import type { IdpAttributes } from '../../kernel/identity/claims.js';
import type { CallTrace } from '../../kernel/observability/tracing.js';
import type { AdminOAuthScope } from '@neurouter/shared';
import type { AdminTarget } from '../../kernel/admin-mcp/policies.js';
import type { RuntimeBundle } from '../../kernel/runtime-config.js';
import type { TenantRef } from '../../kernel/tenancy/types.js';
import type { PriorCall } from './cedar-request.js';

/**
 * A member's account in the organization (gateway-set, Cedar `principal.role` / `principal.email_domain`): the
 * organization role of an active membership, and the domain of the account's email (lower case). Absent when the user
 * is not an active member (customers, external principals: never).
 */
export interface AccountAttributes {
  role?: 'owner' | 'admin' | 'viewer';
  emailDomain?: string;
}

export type Principal =
  /** `owner`: the owning user's IdP groups and claims in this organization (the key itself has none); `account`: the owner's. */
  | { type: 'api_key'; userId: string; apiKeyId: string; scopes: Scope[]; profile: string | null; purpose: 'user' | 'eval'; name: string; rateLimit: { perMinute: number; burst: number } | null; owner?: IdpAttributes; account?: AccountAttributes }
  /** An OAuth token, or a console user acting in the console (`via: console`: no token or client, both null). */
  | ({ type: 'user'; userId: string; oauthTokenId: string | null; oauthClientId: string | null; scopes: Scope[]; familyId: string; name: string; /** a customer of the environment (no Neurouter account) */ customer?: boolean; account?: AccountAttributes } & Partial<IdpAttributes>)
  /** IdP `groups` and allow-listed `claims` (mapped per organization at authentication; never from tool arguments). */
  | ({ type: 'external'; subject: string; issuer: string; scopes: Scope[]; bearer: string; name: string } & Partial<IdpAttributes>);

export interface ClientInfo {
  name: string | null;
  version: string | null;
  protocolVersion: string | null;
  era: 'modern' | 'legacy';
  caps: Record<string, unknown> | null;
}

/**
 * Where the traffic comes from: `eval` for the eval runner's per-attempt keys (`api_keys.purpose = 'eval'`),
 * `live` for everything else. Derived once at authentication (`originOf`). Eval traffic gets the same
 * agent-facing behaviour, but never feeds product signals: no inbox rows (unmet needs, issues, need
 * groups), no ops/task metrics, no `usage_daily`; tasks carry `tasks.origin`.
 */
export type TrafficOrigin = 'live' | 'eval';

export function originOf(p: Principal): TrafficOrigin {
  return p.type === 'api_key' && p.purpose === 'eval' ? 'eval' : 'live';
}

/** Fixed at authentication; never taken from tool arguments (§9.2). */
/** A call in a dry run's own history. */
export type RunCall = PriorCall & { planned?: true };

export interface RunContext {
  tenantId: string;
  /** The resolved tenant (MCP route); absent on internal callers (console), which the pipeline resolves by id when it needs it. */
  tenant?: TenantRef;
  server: { id: string; slug: string };
  environment: { id: string; slug: string; kind: 'dev' | 'qa' | 'prod' };
  principal: Principal;
  /** api_key id | oauth token family id | `ext:${iss}|${sub}` */
  credentialKey: string;
  /** Fixed at authentication from the principal (`originOf`). */
  origin: TrafficOrigin;
  client: ClientInfo;
  bundle: RuntimeBundle;
  taskId: string | null;
  /** Framing of the resolved task (one-time begin_task tip for inferred tasks). */
  framing?: TaskFraming | null;
  /** The MCP session id the client sent (the task key of its conversation). */
  sessionKey?: string;
  /**
   * The request names no conversation: no MCP session id and no `_meta` task id. Its data-flow history is every open
   * task of the credential in the environment, not only the task it was put in: a client can't escape a data-flow rule
   * by dropping its session id (docs/policies.md).
   */
  unattributed?: boolean;
  via: Via;
  mode: 'tool' | 'code';
  scriptRunId?: string;
  dryRun?: boolean;
  /**
   * A script dry run's own calls, in order (`planned`: a write it planned, counted as made): its later calls see them
   * in the data-flow history; the task's history gets only what the run executed, and only when its answer is the
   * agent's (see `ScriptRunner`).
   */
  runHistory?: RunCall[];
  /** Execute run bound to an approved plan (prod code mode, §9.7): `${tool}|${argsHash}` → calls left (each call uses one). */
  approvedPlan?: Map<string, number>;
  traceparent: string | null;
  /** Gateway span of the MCP request (audit `span_id`); inner script calls share it. */
  spanId?: string | null;
  /** The request's trace (tools/call): upstream calls run in their own client span under it. */
  trace?: CallTrace;
  ip: string | null;
  userAgent: string | null;
  /** Mock state namespace name (`MockNs.name`) when not `env`: an accepted eval/gen `X-Neurouter-Mock-State` (G13), or a console preview. */
  mockNamespace?: string;
  /**
   * Route API calls to the environment's mock even when its upstream is a real API (P3-03): eval sessions with a bound
   * eval namespace (reference replay, calibration, generation) and eval reference sessions. Their keys may hold
   * `tools:write`, and a replayed reference write must never reach the API.
   */
  mockUpstream?: boolean;
  /** Exposure override (`X-Neurouter-Exposure: tools|code`), any credential; code falls back to tools when unavailable. */
  exposureOverride?: 'tools' | 'code';
  /** Eval reference session (`X-Neurouter-Reference`, eval keys): results without the overlay `include` projection (B7), and no rate limits (ground truth). */
  fullObjects?: boolean;
  /**
   * Set by the pipeline when a call needs the user to sign in to the API (per-user upstream sign-in): the MCP
   * route then asks a client that supports URL elicitation to open the sign-in page (`-32042`).
   */
  signIn?: { needed: string | null };
  /**
   * Set by run_script when it asks for a new batch approval: the MCP route then asks a client that supports URL
   * elicitation to open the approval page (`-32042`); every client also gets the link in the tool result.
   */
  approvalLink?: { url: string | null; message?: string; /** the error message of the -32042 (default: a batch approval) */ title?: string };
  /**
   * Admin MCP calls (docs/admin-mcp.md): the scopes in effect (granted ∩ the organization ceiling ∩ the deployment
   * mode) and, once resolved, what the call changes. Cedar reads both (`context.scopes`, `context.target`).
   */
  admin?: { scopes: AdminOAuthScope[]; target?: AdminTarget };
  /**
   * A batch-approval dry run (docs/approvals.md): writes an approval policy matches are planned (with the approval they need)
   * instead of refused, and each planned write returns a placeholder marked `nr:pending:<tool>`.
   */
  batchPlan?: boolean;
  /** A resumed batch (docs/approvals.md): the approval it runs under. Every write must be in `approvedPlan`. */
  batch?: BatchRun;
  /**
   * A composite tool's script run (docs/overlays.md, "Composites"): the composite, the tools its overlay `calls` lists
   * (callable from this run even when hidden or outside the key's profile) and the overlay `lib` put before the script.
   */
  composite?: { name: string; calls: readonly string[]; lib?: string };
  /** Negotiated agent contract of the session (contract-v2 §1); absent = 1 (console and internal callers). */
  contract?: ContractVersion;
  /** `exposure.outputSchema` in effect for this session. */
  outputSchema?: OutputSchemaMode;
  requestId: string;
}

export const RC_KEY = 'neurouter.rc';

/** A resumed, approved batch (`run_script(resume=…)`). */
export interface BatchRun {
  approvalId: string;
  /** The approval policy ids the approval satisfies; an approval policy outside them still refuses the call. */
  approved: ReadonlySet<string>;
  /** Each write the run attempted, in order (the result's `done` / `failed`). */
  writes: Array<{ tool: string; argsHash: string; arguments: Record<string, unknown>; ok: boolean; error?: string }>;
  /** A write outside the approved plan was refused. */
  deviated?: { tool: string; reason: string };
}

export function principalUserId(p: Principal): string | null {
  return p.type === 'external' ? null : p.userId;
}

export function principalId(p: Principal): string {
  return p.type === 'api_key' ? p.apiKeyId : p.type === 'user' ? p.userId : `${p.issuer}|${p.subject}`;
}

/** W3C traceparent → trace id. */
export function traceIdOf(traceparent: string | null | undefined): string | null {
  const m = /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}$/.exec(traceparent?.trim().toLowerCase() ?? '');
  return m && !/^0+$/.test(m[1]!) ? m[1]! : null;
}
