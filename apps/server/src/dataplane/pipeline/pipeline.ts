import type { ApprovalRequirement } from '@neurouter/shared/policy';
import { faultTargets, GRAPHQL_ACCEPT, MOCK_PAGING_HEADER, matchErrorBody, mcpMockCall, shapeResponse, wrapStructured, type McpMockModel } from '@neurouter/compiler';
import { runMcpCall, type McpUpstreamHooks } from '../mcp-upstream/call.js';
import type { McpInvoker } from '../mcp-upstream/invoker.js';
import type { McpMappedResult } from '../mcp-upstream/result.js';
import { conversationKeyOf } from '../../kernel/mcp-upstream/sessions.js';
import { classifyCallFailure } from './call-failure.js';
import { graphqlCallUrl, graphqlDocument, graphqlVariables } from './graphql-url.js';
import {
  META_CALL_ID,
  META_DRY_RUN,
  META_GRAPHQL_ERRORS,
  META_NEXT_TOOLS,
  META_PLANNED_CHANGES,
  META_RESULT_HANDLE,
  META_RETRY_AFTER_MS,
  META_TASK_ID,
  META_TRUNCATED,
  META_UNTRUSTED,
  META_UPSTREAM_HEADERS,
  type AuditDecision,
  type AuditStatus,
  type ErrorCode,
  type PolicyStepName,
  type PolicyStepResult,
  type ToolDef,
} from '@neurouter/shared';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { AuditEventInput, PrincipalAttrsInput } from '../../kernel/audit/types.js';
import type { QuotaEnforcer, QuotaOp } from '../../kernel/quotas/quotas.js';
import type { TenantRef } from '../../kernel/tenancy/types.js';
import { hashCanonical } from '../../kernel/lib/jcs.js';
import { ARG_LIMITS, findIllFormed, illFormedText, pointerOf } from '../../kernel/lib/well-formed.js';
import { newId } from '../../kernel/lib/ids.js';
import type { Metrics } from '../../kernel/observability/metrics.js';
import type { CredentialResolver } from '../http/credentials.js';
import { parseBody, type HttpInvoker, type MockUpstream, type UpstreamResponse } from '../http/invoker.js';
import { buildHttpRequest, RequestBuildError, toSpecArgs, applyArgTransforms, hostAllowed } from '../http/request-builder.js';
import type { RateLimiter } from '../rate-limit/limiter.js';
import { sleepFor, takePaced, type PaceBudget } from '../rate-limit/pacer.js';
import { UPSTREAM_RETRY, upstreamRetryAfterMs } from '../http/upstream-backoff.js';
import type { ResultPages } from '../shaping/result-pages.js';
import { looksLikeInjection, scanUntrusted, UNTRUSTED_PREFIX } from '../shaping/sanitize.js';
import { errorDraft, okDraft, type Draft, type ErrorSpec } from '../envelope/draft.js';
import { upstreamDetail } from '../envelope/errors.js';
import { clippedView, isListTool, listView, untrustedPaths, type ListPaging } from '../envelope/page.js';
import { CursorError, isNeurouterCursor, type CursorBinding, type CursorCodec, type CursorPayload } from '../paging/cursor.js';
import { projectFields } from '../paging/fields.js';
import { joinHints } from '../envelope/hint.js';
import { checkFields, fieldsHint, fitList, includeAsFields, insideFields, limitCheck, listMarks, sizeMaximum, strictInclude, type FieldsCheck, type ListFit } from '../paging/fit.js';
import { applyWhere, listFiltersOn, pageFilter, whereHint, type Where, type WhereResult } from '../paging/where.js';
import { BUDGET } from '../envelope/types.js';
import { applyPosition, boundArgs, itemsOf, nextSignals, pagingPlan, splitArgs, type NextSignals, type PagingPlan } from '../paging/plan.js';
import { nounOf, pathId } from '../envelope/relations.js';
import { NO_RESULT, v1Result, withStructured } from '../envelope/v1.js';
import { TASK_HISTORY_CALLS, type TaskTracker } from '../tasks/tracker.js';
import { rawUrlArg, type PriorCall } from './cedar-request.js';
import { adminTargetOf, classOfToolKey, isSystemEnvironment, mentionsSystem, type AdminPipelineHooks } from '../../kernel/admin-mcp/hooks.js';
import { discoveryTarget } from '../../kernel/admin-mcp/target.js';
import { upstreamConnectUrl } from '../../kernel/connect-url.js';
import type { UpstreamAuthDescriptor } from '../../kernel/runtime-config.js';
import type { ArgValidator } from './arg-validate.js';
import { principalUserId, traceIdOf, type RunContext } from './context.js';
import { errorResult, type ErrorEvents } from './errors.js';
import { NR_APPROVAL_NOT_COVERED, NR_APPROVAL_UNAVAILABLE, POLICY_ERROR_MESSAGE, PolicyEvaluator, policyMarks, type MarksInput, type PolicyOutcome, type PolicyTrailExtra } from './cedar.js';
import { NO_RAW_URLS_NAME, NR_DEFAULT_ALLOW, NR_POLICY_ERROR } from '@neurouter/shared/policy';
import { approvalPrecheck, PolicyMarksCache, type PolicyMark } from './policy-marks.js';
import { readBackView, writePlan, type ConfirmProblem, type ConfirmTokens, type WritePlan } from './confirm-token.js';

export interface PolicyStep extends PolicyTrailExtra {
  step: PolicyStepName;
  result: PolicyStepResult;
  detail?: string;
}

import type { McpToolResult } from '../envelope/v1.js';
export type { McpToolResult };

/**
 * What the policies said about a planned call (dry runs, when the environment has policies; §8.3): it passed the
 * policy step (`allow`), or passed it but a policy may still deny it at execute time, by argument values, the time of
 * day or the task's earlier calls (`restricted`, with every such policy's reason, bounded). `policies`: the determining
 * policy ids besides the default allow (Cedar).
 */
export interface PlannedPolicy {
  /** `approval`: an approval policy matched; the write runs only in an approved batch (docs/approvals.md). */
  decision: 'allow' | 'restricted' | 'approval';
  reason?: string;
  policies?: string[];
}

export interface PlannedChange {
  tool: string;
  method: string;
  path: string;
  arguments: Record<string, unknown>;
  wouldConfirm: boolean;
  argsHash: string;
  policy?: PlannedPolicy;
}

/** What the confirmation step asks the MCP layer (§9.7). */
export type ConfirmOutcome = { status: 'approved' } | { status: 'declined' } | { status: 'unsupported' } | { status: 'pending'; result: unknown };

export interface Confirmer {
  confirm(req: { tool: ToolDef; args: Record<string, unknown>; argsHash: string; message: string }): Promise<ConfirmOutcome>;
}

export interface InvokeOptions {
  /** Resolve by Python name (`ns.fn`) instead of the MCP name (scripts). */
  byPyName?: boolean;
  confirmer?: Confirmer | null;
  signal?: AbortSignal;
  /** Collect planned writes (dry-run scripts). */
  planned?: PlannedChange[];
  /** contract 2, scripts (`ops.pages`): start at this upstream page position */
  position?: CursorPayload;
  /** Inner script calls: wait for a rate-limit token within this budget instead of failing at once (0.3.3, R1). */
  pace?: PaceBudget | null;
  /**
   * Scripts: the call's `fields`. On a GraphQL tool they narrow the selection set the API computes, as tool-mode
   * `fields` do (P3b-01/02); the script projects the value itself.
   */
  selection?: string[];
  /**
   * Run steps 1–6 only (resolve, kill switch, scopes, arguments, policies): a call that passes them returns
   * `{ok: true, checked: true}` with nothing called or recorded; one that fails is answered and audited as usual.
   * A composite's own call (S1) and a read replayed from a dry run (S3). A composite skips the write scope and the
   * read-only step (its inner calls are checked against them).
   */
  policyOnly?: boolean;
}

export interface ToolOutcome {
  ok: boolean;
  /** true when the tool is unknown/hidden/not permitted (direct MCP calls answer JSON-RPC -32602). */
  unknown: boolean;
  decision: AuditDecision;
  status: AuditStatus;
  result: McpToolResult;
  /** Shaped JSON value (scripts get this as the function's return value). */
  value?: unknown;
  error?: { code: ErrorCode; message: string; errorId: string | null };
  auditId: string;
  /** MRTR `input_required` result for a pending prod confirmation. */
  inputRequired?: unknown;
  tool?: ToolDef;
  /** The same outcome in contract-neutral form (rendered as the contract-2 envelope). */
  draft: Draft;
  /** contract 2, list tools: where the upstream's next page starts (scripts page with it) */
  paging?: { more: boolean; next: Exclude<CursorPayload, { k: 'r' }> | null };
  /** A policy denied the call: the reported policy and its message (dry-run plans list these as `blocked`). */
  denial?: { policy: string; message: string };
  /** `policyOnly`: steps 1–6 passed; nothing was called or recorded. */
  checked?: true;
}

export interface PipelineDeps {
  audit: AuditRecorder;
  tracker: TaskTracker;
  limiter: RateLimiter;
  args: ArgValidator;
  credentials: CredentialResolver;
  /** The API rejected a user's own upstream token: expire it so the next call refreshes or asks to reconnect. */
  upstreamStale?: (tenantId: string, environmentId: string, userId: string) => Promise<void>;
  http: HttpInvoker;
  /** MCP upstreams (`NEUROUTER_MCP_UPSTREAMS`): absent, MCP-upstream tools answer `executor_unavailable`. */
  mcp?: { invoker: McpInvoker; hooks?: McpUpstreamHooks };
  mock: MockUpstream;
  pages: ResultPages;
  errors: ErrorEvents;
  metrics?: Metrics;
  now: () => number;
  /** Rate-limit pacing waits (tests: a fake clock). Default: an abortable timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  publicUrl: string;
  version: string;
  /** contract 2: signs and checks `page.next_cursor` (absent: no cursors) */
  cursors?: CursorCodec;
  /** contract 2: confirm tokens for destructive writes outside prod (D5; absent: no token gate) */
  confirms?: ConfirmTokens;
  /** Quota hook (`extensions.quotas`, spec §6.2): checked after the rate limits. Absent = no check (core allows everything). */
  quotas?: QuotaEnforcer;
  /** The tenant of a call whose context does not carry it (`RunContext.tenant`), for the quota check. */
  tenantRef?: (tenantId: string) => Promise<TenantRef | null>;
  /** Records usage + traffic examples after a successful call (post-commit; never fails the call). */
  onSuccess?: (ctx: RunContext, tool: ToolDef, args: Record<string, unknown>) => void;
  log: { warn: (o: object, m: string) => void };
  /** Step 6 (`NEUROUTER_POLICIES`); default: policies on (the Cedar engine). */
  policies?: PolicyEvaluator;
  /** One-call approvals (docs/approvals.md): absent, a direct write an approval policy matches is refused. */
  callApprovals?: CallApprovalGate;
  /** The Admin MCP (docs/admin-mcp.md): calls on a system environment. Absent, they are refused. */
  admin?: AdminPipelineHooks;
}

/** What a one-call approval says about a direct write that needs one (docs/approvals.md). */
export type CallGate =
  | { kind: 'pending'; approvalId: string; approval: Record<string, unknown>; plan: unknown[]; text: string; long: string; next: Array<{ tool: string; args: Record<string, unknown> }> }
  /** Approved and its seal opened for this call: `claim` takes it (once) just before the call is made. */
  | { kind: 'approved'; approvalId: string; approved: ReadonlySet<string>; claim(auditId: string): Promise<boolean>; refuse(reason: string): Promise<void> }
  /** `client` assurance only: the user confirms the call in the MCP client. */
  | { kind: 'client' }
  | { kind: 'refused'; text: string };

/** One-call approvals: a direct write (tool call, `call_tool`) an approval policy matches asks for an approval of exactly that call. */
export interface CallApprovalGate {
  gate(ctx: RunContext, tool: ToolDef, args: Record<string, unknown>, argsHash: string, requirements: readonly ApprovalRequirement[], policyHash: string): Promise<CallGate>;
}

const PREVIEW_TEXT_BYTES = 8192;

export function argsHashOf(tool: string, args: Record<string, unknown>): string {
  return hashCanonical({ tool, args });
}

function compactJson(v: unknown): string {
  const s = JSON.stringify(v);
  if (s === undefined) return 'null';
  if (Buffer.byteLength(s) <= PREVIEW_TEXT_BYTES) return s;
  return `${Buffer.from(s).subarray(0, PREVIEW_TEXT_BYTES - 40).toString('utf8')}… (truncated preview)`;
}

/**
 * Finds a visible tool the principal may see (profile filter); hidden/out-of-profile = unknown (§18.3). Inside a
 * composite's script run, the tools its overlay `calls` lists are visible too: the composite itself passed the
 * profile filter, and a profile that admits it admits what it calls (docs/overlays.md, "Composites").
 */
export function resolveVisibleTool(ctx: RunContext, name: string, byPyName = false): ToolDef | null {
  const tools = ctx.bundle.build.tools;
  const t = byPyName ? tools.find((x) => x.pyName === name) : tools.find((x) => x.name === name);
  if (!t) return null;
  if (t.kind !== 'composite' && ctx.composite?.calls.includes(t.name)) return t;
  if (t.hidden) return null;
  if (ctx.principal.type === 'api_key' && ctx.principal.profile) {
    const allowed = ctx.bundle.build.profiles[ctx.principal.profile];
    if (allowed && !allowed.includes(t.name)) return null;
  }
  return t;
}

/** Kill switch lookup (§9.6 step 2): global, server, environment, tool; kinds all / writes / code_mode. */
export function killSwitchFor(ctx: RunContext, tool: ToolDef | null, kinds: readonly ('all' | 'writes' | 'code_mode')[]): { target: string; kind: string; reason: string } | null {
  const b = ctx.bundle;
  for (const k of b.killSwitches) {
    if (!kinds.includes(k.kind)) continue;
    const hit =
      k.scope === 'global' ||
      (k.scope === 'server' && (k.target === b.server.id || k.target === b.server.slug)) ||
      (k.scope === 'environment' && (k.target === b.environment.id || k.target === `${b.server.slug}/${b.environment.slug}`)) ||
      (k.scope === 'tool' && tool !== null && (k.target === `${b.server.slug}/${b.environment.slug}/${tool.name}` || k.target === `${b.server.slug}/*/${tool.name}`));
    if (hit) return { target: k.scope === 'global' ? 'Everything' : k.target, kind: k.kind, reason: k.reason };
  }
  return null;
}

/**
 * The data-flow history a call is checked against: the task's executed calls, then a dry run's own (the last 200;
 * `window: false` keeps all, for a history that includes the task's stored calls).
 */
export function policyHistory(task: readonly PriorCall[], run: readonly PriorCall[] | undefined, window = true): readonly PriorCall[] {
  if (!run?.length) return task;
  return window ? [...task, ...run].slice(-TASK_HISTORY_CALLS) : [...task, ...run];
}

/** Whether a write tool is enabled in the environment (§9.7, read-only by default). */
export function writeEnabled(ctx: RunContext, tool: ToolDef): boolean {
  const w = ctx.bundle.environment.writes;
  if (!w.enabled) return false;
  return w.tools === null || w.tools.includes(tool.name);
}

/** The quota path of a call: eval traffic (any path) is `eval`; console calls count as `direct`. */
export function quotaVia(ctx: RunContext): Extract<QuotaOp, { kind: 'tool_call' }>['via'] {
  if (ctx.origin === 'eval' || ctx.via === 'eval') return 'eval';
  return ctx.via === 'script' || ctx.via === 'call_tool' ? ctx.via : 'direct';
}

/**
 * The policy pipeline (§9.6). One implementation serves direct calls, `call_tool`, every inner call
 * of a script and composite tools. Each step appends to `policy_trail`; every non-allowed outcome
 * creates an `error_events` row and returns `error_id` + `next-tools` hints.
 */
/**
 * Classifies GraphQL errors that mean "not signed in" or "not allowed" (APIs answer them with HTTP 200):
 * `extensions.code` UNAUTHENTICATED/FORBIDDEN (Apollo, graphql-yoga, Hasura …) or an unmistakable message.
 */
export function graphqlAuthError(errors: ReadonlyArray<{ message?: string; extensions?: { code?: unknown } }>): 'unauthenticated' | 'forbidden' | null {
  for (const e of errors) {
    const code = typeof e.extensions?.code === 'string' ? e.extensions.code.toUpperCase() : '';
    if (code === 'UNAUTHENTICATED' || code === 'UNAUTHORIZED' || code === 'AUTHENTICATION_ERROR' || code === 'INVALID_TOKEN' || code === 'INVALID-JWT' || code === 'TOKEN_EXPIRED') return 'unauthenticated';
    if (code === 'FORBIDDEN' || code === 'ACCESS_DENIED') return 'forbidden';
  }
  const m = errors.map((e) => e.message ?? '').join(' ');
  if (/\b(authentication required|not authenticated|unauthenticated|not logged in|login required|jwt expired|token (has )?expired|invalid token)\b/i.test(m)) return 'unauthenticated';
  return null;
}


/** A list whose upstream answered the cursor it was sent as its next one (P5). */
export const REPEATED_CURSOR_NOTE = 'The API returned the same next-page cursor it was sent, so paging stopped here; the list may hold more items.';
export class Pipeline {
  private readonly policies: PolicyEvaluator;
  private readonly marks = new PolicyMarksCache();
  constructor(private readonly d: PipelineDeps) {
    this.policies = d.policies ?? new PolicyEvaluator();
  }

  /** Discovery marks (forbidden / restricted by policy) of `tools` for this caller; empty when the environment has no policies. */
  policyMarks(ctx: RunContext, tools: readonly ToolDef[], target?: MarksInput['target']): Map<string, PolicyMark> {
    return policyMarks(this.policies, this.marks, { ctx, rules: ctx.bundle.environment.policies, tools, buildHash: ctx.bundle.build.hash, ...(target ? { target } : {}) });
  }

  /**
   * Marks for tool search. On the Admin MCP, each tool's `context.target` is what is known before its arguments
   * (`discoveryTarget`): whether the organization has a prod environment settles the prod rule for tools that change
   * an existing server or environment. Unknown when that can't be read (the mark may then over-ask, never under-ask).
   */
  async searchMarks(ctx: RunContext, tools: readonly ToolDef[]): Promise<Map<string, PolicyMark>> {
    const admin = this.d.admin;
    if (!admin || !ctx.admin || ctx.admin.target || !isSystemEnvironment(ctx.bundle.environment)) return this.policyMarks(ctx, tools);
    const hasProd = await admin.targets.hasProd(ctx.tenantId).catch(() => true);
    return this.policyMarks(ctx, tools, { of: (t) => discoveryTarget(classOfToolKey(t.key, admin.host), hasProd), key: hasProd ? 'prod' : 'no-prod' });
  }

  /**
   * Batch approvals' static pre-check of a write a script names (docs/approvals.md): `forbid` (the hard set denies it whatever the
   * arguments), `approval` (an approval policy may apply) or `permit`. `permit` when the environment has no approval
   * policies, or policies are off.
   */
  approvalPrecheck(ctx: RunContext, tool: ToolDef): ReturnType<typeof approvalPrecheck> {
    const sets = this.policies.approvalSets(ctx.environment.id, ctx.bundle.environment.policies);
    if (!sets || !this.policies.engine) return { outcome: 'permit' };
    try {
      return approvalPrecheck(this.policies.engine.host.cedar, sets.full, sets.hard, ctx, tool);
    } catch {
      return { outcome: 'forbid', reason: POLICY_ERROR_MESSAGE, policy: NR_POLICY_ERROR };
    }
  }

  /** The policy step (engine, native sets): the script runner and dispatch read it. */
  get policy(): PolicyEvaluator {
    return this.policies;
  }

  /**
   * A planned call's policy view (§8.3), when the environment has policies: it passed the policy step; `restricted`
   * when a policy may still deny it at execute time (its discovery mark). Null without policies, or with policies off
   * (plans unchanged).
   */
  plannedPolicy(ctx: RunContext, tool: ToolDef, determining: readonly string[]): PlannedPolicy | null {
    const rules = ctx.bundle.environment.policies;
    if (!this.policies.hasPolicies(ctx.environment.id, rules)) return null;
    const mark = this.policyMarks(ctx, [tool]).get(tool.name);
    const policies = determining.filter((id) => id !== NR_DEFAULT_ALLOW);
    return { decision: mark ? 'restricted' : 'allow', ...(mark ? { reason: mark.reason } : {}), ...(policies.length ? { policies } : {}) };
  }

  /**
   * The connect URL when the environment signs each user in upstream (login_exchange, OAuth broker) and the
   * API just rejected that user's token; the token is expired so the next call refreshes or asks again.
   */
  private async reconnectHint(ctx: RunContext, env: { id: string; auth: UpstreamAuthDescriptor }): Promise<string | null> {
    const perUser = env.auth.type === 'login_exchange' || (env.auth.type === 'oauth_passthrough' && !env.auth.forwardInboundToken) || (env.auth.type === 'mcp_oauth' && env.auth.mode !== 'shared');
    const userId = principalUserId(ctx.principal);
    if (!perUser || !userId) return null;
    await this.d.upstreamStale?.(ctx.tenantId, env.id, userId).catch(() => undefined);
    return upstreamConnectUrl(this.d.publicUrl, env.id, env.auth);
  }

  private base(ctx: RunContext): Omit<AuditEventInput, 'id' | 'ts' | 'kind' | 'decision' | 'status'> {
    const p = ctx.principal;
    return {
      tenantId: ctx.tenantId,
      requestId: ctx.requestId,
      userId: principalUserId(p),
      apiKeyId: p.type === 'api_key' ? p.apiKeyId : null,
      oauthClientId: p.type === 'user' ? p.oauthClientId : null,
      principalType: p.type,
      externalSubject: p.type === 'external' ? p.subject : null,
      credentialKey: ctx.credentialKey,
      clientName: ctx.client.name,
      clientVersion: ctx.client.version,
      protocolVersion: ctx.client.protocolVersion,
      clientEra: ctx.client.era,
      serverId: ctx.server.id,
      environmentId: ctx.environment.id,
      environmentKind: ctx.environment.kind,
      taskId: ctx.taskId,
      scriptRunId: ctx.scriptRunId ?? null,
      via: ctx.via,
      mode: ctx.mode,
      traceId: traceIdOf(ctx.traceparent),
      spanId: ctx.spanId ?? null,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      principalAttrs: principalAttrsOf(p),
    };
  }

  /** Shared audit base for other producers (search, ops, scripts). */
  auditBase(ctx: RunContext): Omit<AuditEventInput, 'id' | 'ts' | 'kind' | 'decision' | 'status'> {
    return this.base(ctx);
  }

  async invoke(ctx: RunContext, name: string, rawArgs: Record<string, unknown>, opts: InvokeOptions = {}): Promise<ToolOutcome> {
    const out = await this.invokeSteps(ctx, name, rawArgs, opts);
    // the stored data-flow history is written before the answer goes back, so the agent's next call sees this one on
    // any instance
    await this.d.tracker.flushHistory(ctx.taskId);
    return out;
  }

  private async invokeSteps(ctx: RunContext, name: string, rawArgs: Record<string, unknown>, opts: InvokeOptions): Promise<ToolOutcome> {
    const start = this.d.now();
    const auditId = newId();
    const trail: PolicyStep[] = [];
    const step = (s: PolicyStepName, r: PolicyStepResult, detail?: string) => trail.push({ step: s, result: r, ...(detail ? { detail } : {}) });
    let tool: ToolDef | null = null;
    let args = rawArgs;
    const metaBase = (): Record<string, unknown> => ({ [META_CALL_ID]: auditId, ...(ctx.taskId ? { [META_TASK_ID]: ctx.taskId } : {}) });

    const record = (decision: AuditDecision, status: AuditStatus, extra: Partial<AuditEventInput> = {}) => {
      step('audit', 'pass');
      const write = tool?.risk.write ?? false;
      this.d.audit.record({
        ...this.base(ctx),
        id: auditId,
        kind: 'tool_call',
        toolName: tool?.name ?? name,
        toolId: tool ? (ctx.bundle.build.toolRowIds[tool.name] ?? null) : null,
        decision,
        status,
        params: args,
        write,
        dryRun: decision === 'dry_run',
        confirm: decision === 'confirmed' ? 'elicited' : 'none',
        policyTrail: trail,
        latencyMs: this.d.now() - start,
        ...extra,
      });
      this.d.metrics?.toolCall(ctx.bundle.server.slug, ctx.bundle.environment.slug, tool?.name ?? name, ctx.via, decision, status, (this.d.now() - start) / 1000);
      const blocked = decision.startsWith('denied_');
      this.d.tracker.bump(ctx.taskId, { call_count: 1, ...(status !== 'ok' && !blocked ? { error_count: 1 } : {}), ...(blocked ? { blocked_count: 1 } : {}), ...(write && status === 'ok' && decision !== 'dry_run' ? { write_count: 1 } : {}) });
      // the task's data-flow history holds executed calls only: a dry run's calls go to its own run history (the
      // script runner decides what reaches the task), and a planned or unconfirmed write (`dry_run`) was not made
      if (tool) {
        const call = { tool: tool.name, tags: tool.tags, ok: status === 'ok' && !blocked };
        if (ctx.runHistory) ctx.runHistory.push(decision === 'dry_run' ? { ...call, planned: true } : call);
        else if (decision !== 'dry_run' && !ctx.dryRun) this.d.tracker.remember(ctx.taskId, call, ctx.tenantId);
      }
    };

    const fail = async (decision: AuditDecision, status: AuditStatus, code: ErrorCode, message: string, detail: Record<string, unknown>, extra: { retryAfterMs?: number; nextTools?: string[]; audit?: Partial<AuditEventInput>; unknown?: boolean; meta?: Record<string, unknown>; spec?: Partial<ErrorSpec>; data?: unknown; denial?: { policy: string; message: string } } = {}): Promise<ToolOutcome> => {
      let errorId: string | null = null;
      try {
        errorId = await this.d.errors.record({ tenantId: ctx.tenantId, taskId: ctx.taskId, auditId, toolName: tool?.name ?? name, code, detail: { tool: tool?.name ?? name, environment: ctx.environment.slug, ...detail }, scope: { serverId: ctx.server.id, environmentId: ctx.environment.id, credentialKey: ctx.credentialKey } });
      } catch (err) {
        this.d.log.warn({ err }, 'error event not recorded');
      }
      record(decision, status, { errorCode: code, errorMessage: message.slice(0, 1000), errorId, decisionReason: code, ...(extra.audit ?? {}) });
      if (code === 'upstream_auth_required' && ctx.signIn && typeof detail.connectUrl === 'string') ctx.signIn.needed = detail.connectUrl;
      const r = errorResult(message, errorId, code, { ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}), ...(extra.nextTools ? { nextTools: extra.nextTools } : {}), meta: { ...metaBase(), ...(extra.meta ?? {}) } });
      const spec: ErrorSpec = { code, message, errorId, ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}), tool, name, args: rawArgs, ...(extra.spec ?? {}) };
      const draft = errorDraft(spec, { meta: metaBase(), ...(extra.data !== undefined ? { data: extra.data } : {}) });
      return { ok: false, unknown: extra.unknown ?? false, decision, status, result: r, error: { code, message, errorId }, auditId, draft, ...(tool ? { tool } : {}), ...(extra.denial ? { denial: extra.denial } : {}) };
    };

    // 0 audit admission (fail closed, not audited)
    if (!this.d.audit.canAccept()) {
      const message = 'Audit unavailable: tool calls are refused until audit logging recovers. Retry shortly.';
      return { ok: false, unknown: false, decision: 'denied_disabled', status: 'blocked', result: errorResult(message, null, 'audit_unavailable'), error: { code: 'audit_unavailable', message: 'Audit unavailable', errorId: null }, auditId, draft: errorDraft({ code: 'audit_unavailable', message: `${message} Nothing was called.`, name, args: rawArgs }) };
    }

    // 1 resolve (hidden / out-of-profile = unknown; identical responses, §18.3)
    tool = resolveVisibleTool(ctx, name, opts.byPyName);
    if (!tool) {
      step('resolve', 'fail', 'unknown');
      const out = await fail('denied_acl', 'blocked', 'unknown_tool', `Tool not found or not permitted: ${name}. Use search_tools to find tools you can call.`, {}, { unknown: true, nextTools: ['search_tools'] });
      return out;
    }
    step('resolve', 'pass', tool.name);

    // 2 kill switches
    const ks = killSwitchFor(ctx, tool, tool.risk.write ? ['all', 'writes'] : ['all']) ?? (ctx.via === 'script' ? killSwitchFor(ctx, tool, ['code_mode']) : null);
    if (ks) {
      step('kill_switch', 'fail', `${ks.kind}:${ks.target}`);
      return fail('denied_disabled', 'blocked', 'kill_switch', `${tool.name} is disabled by the operator (${ks.kind}).`, { target: ks.target, kind: ks.kind, reason: ks.reason ? `: ${ks.reason}` : '' });
    }
    // MCP upstreams: a tool whose risk the upstream raised is blocked until a build with the change is accepted
    if (tool.binding.type === 'mcp' && ctx.bundle.environment.upstreamBlocked?.includes(tool.binding.toolName)) {
      step('kill_switch', 'fail', 'upstream_changed');
      return fail('denied_disabled', 'blocked', 'upstream_changed', `${tool.name} changed on the MCP server: it now declares more risk (a write or a delete) than the version that was reviewed. An administrator must accept the change before it can be called again.`, { tool: tool.binding.toolName });
    }
    step('kill_switch', 'pass');

    // 3 ACL: scopes
    const scopes = ctx.principal.scopes;
    if (!scopes.includes('tools:read')) {
      step('acl', 'fail', 'tools:read');
      return fail('denied_acl', 'blocked', 'not_permitted', `Your credential may not call tools (missing scope tools:read).`, { scope: 'tools:read' });
    }
    // a composite's own check (S1): its inner calls meet the write scope and the read-only default themselves
    const ownCheck = opts.policyOnly === true && tool.kind === 'composite';
    if (tool.risk.write && !ownCheck && !scopes.includes('tools:write')) {
      step('acl', 'fail', 'tools:write');
      return fail('denied_acl', 'blocked', 'not_permitted', `${tool.name} changes data and your credential lacks the tools:write scope.`, { scope: 'tools:write' });
    }
    step('acl', 'pass');

    // 4 read-only default
    if (tool.risk.write && !ownCheck && !writeEnabled(ctx, tool)) {
      step('read_only', 'fail');
      const w = ctx.bundle.environment.writes;
      const allowList = w.enabled && w.tools ? ` (writes are enabled only for: ${w.tools.join(', ') || 'no tools'})` : ' (read-only)';
      return fail('denied_read_only', 'blocked', 'writes_disabled', `Writes are off in the ${ctx.environment.slug} environment${allowList}; ${tool.name} was not called.`, { allowList });
    }
    step('read_only', tool.risk.write ? 'pass' : 'skip');

    // 5 arguments. Every string well-formed Unicode first (MCP calls are checked at the boundary, `Dispatcher.call`;
    // this also covers script calls and other callers): one that is not can't be hashed, bound or sent faithfully.
    // Contract 2 then takes out its own (cursor, limit, fields; contract-v2 §2.1, D6) and checks them; then overlay
    // defaults and ajv against the upstream input schema (compiled per defHash)
    const illFormed = findIllFormed(rawArgs, ARG_LIMITS);
    if (illFormed) {
      const at = pointerOf(illFormed.path);
      const why = illFormedText(illFormed);
      step('arguments', 'fail', `${at || '/'} ${illFormed.problem}`);
      return fail('allowed', 'invalid_args', 'invalid_args', `Invalid arguments for ${tool.name}: ${at || 'the arguments'} ${why}; ${tool.name} was not called.`, { errors: `${at} ${why}` }, { spec: { args: {}, issues: [{ path: at, keyword: 'wellFormed', params: { problem: illFormed.problem }, message: why }], next: [] } });
    }
    const plan: PagingPlan | null = ctx.contract === 2 && tool.kind !== 'composite' ? pagingPlan(tool) : null;
    const own = plan && ctx.via !== 'script' ? splitArgs(plan, rawArgs, { where: listFiltersOn(ctx) }) : null;
    const extraArgs: Record<string, unknown> = {};
    if (own?.cursor !== undefined && plan?.names.cursor) extraArgs[plan.names.cursor] = own.cursor;
    if (own?.fields && plan) extraArgs[plan.names.fields] = own.fields;
    const agentArgs = own ? own.upstream : rawArgs;
    if (own?.issues.length) {
      step('arguments', 'fail', own.issues.map((i) => i.path).join(', '));
      const bad = new Set(own.issues.map((i) => i.path.slice(1)));
      return fail('allowed', 'invalid_args', 'invalid_args', `Invalid arguments for ${tool.name}: ${own.issues.map((i) => `${i.path.slice(1)} ${i.message}`).join('; ')}`, { errors: own.issues.map((i) => i.message).join('; ') }, { spec: { issues: own.issues, next: [{ tool: tool.name, args: Object.fromEntries(Object.entries(rawArgs).filter(([k]) => !bad.has(k))) }] } });
    }
    // `response.strict`: `where` may filter only on fields inside the overlay's include. Decided from the overlay alone,
    // before the API is called, so the answer never depends on the data (no side channel on hidden fields)
    const ceiling = strictInclude(tool);
    if (ceiling && own?.where && plan) {
      const allowed = includeAsFields(tool, ceiling, plan.list, plan.listKey);
      const outside = Object.keys(own.where).filter((w) => !insideFields(w, allowed));
      if (outside.length) {
        const shown = allowed.filter(Boolean);
        const why = `${outside.join(', ')} ${outside.length > 1 ? 'are' : 'is'} outside the fields the overlay allows for ${tool.name} (${shown.slice(0, 8).join(', ')}${shown.length > 8 ? ', …' : ''})`;
        step('arguments', 'fail', 'where outside include');
        const whereArg = plan.names.where ?? 'where';
        const { [whereArg]: _w, ...withoutWhere } = rawArgs;
        return fail('allowed', 'invalid_args', 'invalid_args', `where: ${why}; ${tool.name} was not called.`, { errors: `where: ${why}` }, { spec: { text: `where: ${why}. Filter on those fields only; nothing was called.`, issues: [{ path: `/${whereArg}`, keyword: 'strict', params: { fields: outside }, message: why }], next: [{ tool: tool.name, args: withoutWhere }] } });
      }
    }
    let position: CursorPayload | null = opts.position ?? null;
    if (own?.cursor !== undefined && plan) {
      const cursorArg = plan.names.cursor!;
      const first = Object.fromEntries(Object.entries(rawArgs).filter(([k]) => k !== cursorArg));
      if (isNeurouterCursor(own.cursor) && this.d.cursors) {
        const binding = this.cursorBinding(ctx, tool, rawArgs, plan);
        try {
          position = this.d.cursors.decode(own.cursor, binding);
        } catch (err) {
          const problem = err instanceof CursorError ? err.problem : 'malformed';
          step('arguments', 'fail', `cursor ${problem}`);
          // other query arguments than the cursor's: continuing it keeps the cursor (its own arguments, this projection)
          const bound = problem === 'mismatch' ? this.d.cursors.boundArgs(own.cursor, binding) : null;
          if (bound) {
            const keep = { ...bound, ...(own.fields ? { [plan.names.fields]: own.fields } : {}), [cursorArg]: own.cursor };
            const changed = [...new Set([...Object.keys(bound), ...Object.keys(binding.args)])].filter((k) => JSON.stringify(bound[k]) !== JSON.stringify(binding.args[k]));
            const why = `was issued for other arguments (${changed.join(', ').slice(0, 60)})`;
            return fail('allowed', 'invalid_args', 'invalid_args', `The cursor ${why}; ${tool.name} was not called.`, { errors: 'cursor mismatch' }, { spec: { text: `The cursor ${why}; nothing was called. Continue it with its arguments (error.next[0]), or start the new query on page 1.`, issues: [{ path: `/${cursorArg}`, keyword: 'cursor', params: {}, message: why }], next: [{ tool: tool.name, args: keep }, { tool: tool.name, args: first }] } });
          }
          const why = problem === 'expired' ? 'expired (cursors last 1 hour)' : problem === 'mismatch' ? 'belongs to another tool, other arguments or another credential, or was altered' : 'is not a page.next_cursor';
          return fail('allowed', 'invalid_args', 'invalid_args', `The cursor ${why}; ${tool.name} was not called.`, { errors: `cursor ${problem}` }, { spec: { text: `The cursor ${why}; nothing was called. Repeat the first call, or pass the same other arguments.`, issues: [{ path: `/${cursorArg}`, keyword: 'cursor', params: {}, message: why }], next: [{ tool: tool.name, args: first }] } });
        }
      } else if (plan.cursor) agentArgs[plan.cursor.arg] = own.cursor; // an upstream cursor value (from data): passed through
      else {
        step('arguments', 'fail', 'cursor');
        return fail('allowed', 'invalid_args', 'invalid_args', `${tool.name} has no upstream cursor; pass page.next_cursor as ${cursorArg}.`, { errors: 'cursor' }, { spec: { issues: [{ path: `/${cursorArg}`, keyword: 'cursor', params: {}, message: 'is not a page.next_cursor' }], next: [{ tool: tool.name, args: first }] } });
      }
    }
    // `where` without a page size: the largest page the API allows, so the filter scans as many items as one call can
    let whereLimit: number | undefined;
    if (own?.where && plan) {
      const given = agentLimitOf(plan, rawArgs);
      if (given === undefined && plan.size && agentArgs[plan.size.arg] === undefined) agentArgs[plan.size.arg] = sizeMaximum(tool, plan);
      whereLimit = given ?? (plan.size ? Number(agentArgs[plan.size.arg]) || undefined : undefined);
    }
    args = applyArgTransforms(tool, agentArgs);
    const check = this.d.args.check(tool.defHash, tool.inputSchema, args);
    if (!check.ok) {
      step('arguments', 'fail', check.errors.slice(0, 3).join('; '));
      return fail('allowed', 'invalid_args', 'invalid_args', `Invalid arguments for ${tool.name}:\n- ${check.errors.join('\n- ')}`, { errors: check.errors.join('; '), schema: JSON.stringify(tool.inputSchema).slice(0, 1500) }, { spec: { issues: check.issues, ...(own ? { args: agentArgs, extraArgs } : {}) } });
    }
    // numbers and booleans for string parameters (and the reverse) are sent as the schema types them
    if (check.value) args = check.value;
    step('arguments', 'pass', check.coerced?.length ? `coerced ${check.coerced.join(', ')}` : undefined);

    // the Admin MCP (docs/admin-mcp.md): only through its own route (scopes in effect on the context), never without
    // policies for a write, and with what the call changes (`context.target`) for the built-in admin policies
    const system = isSystemEnvironment(ctx.bundle.environment);
    if (system) {
      if (!this.d.admin || !ctx.admin) {
        step('acl', 'fail', 'admin_mcp');
        return fail('denied_acl', 'blocked', 'not_permitted', `${tool.name} is an Admin MCP tool; it runs only through the Admin MCP endpoint.`, { scope: 'admin:read' });
      }
      if (tool.risk.write && (!this.d.admin.policiesOn || !this.policies.enabled)) {
        step('policy', 'fail', 'admin_mcp_policies_off');
        const message = 'Admin MCP changes are off while policies are off on this deployment (NEUROUTER_POLICIES=off).';
        return fail('denied_policy', 'blocked', 'policy_denied', message, { policy: 'nr:admin-policies-off', message }, { denial: { policy: 'nr:admin-policies-off', message } });
      }
      // its own server and environment (their policies, keys, switches): never through the Admin MCP, before any approval is asked
      if (mentionsSystem(new Set([ctx.server.id, ctx.environment.id, ctx.server.slug]), args)) {
        step('acl', 'fail', 'admin_mcp_self');
        return fail('denied_acl', 'blocked', 'not_permitted', 'The Admin MCP cannot read or change its own configuration; a person changes it on Settings → Agents.', { scope: 'admin_mcp_self' });
      }
      ctx.admin = { ...ctx.admin, target: await adminTargetOf(this.d.admin, ctx.tenantId, tool.key, toSpecArgs(tool, args)) };
    }

    // 6 policies (incl. the built-in no-raw-urls and data-flow rules over the task's stored history, read only when a
    // policy may need it). Policies off (`NEUROUTER_POLICIES=off`): the step is skipped, approvals included; the
    // built-in no-raw-urls guard on path arguments still applies.
    /** An approval policy matched a write that is only being planned: it is planned with the approval it needs. */
    let needsApproval: Extract<PolicyOutcome, { kind: 'approval' }> | null = null;
    /** The policy ids that determined the call (plans list them). */
    let determining: string[] = [];
    const batch = ctx.via === 'script' && !ctx.dryRun ? ctx.batch : undefined;
    /** A direct write under its one-call approval (claimed at the confirmation step), or confirmed in the client. */
    let callApproval: Extract<CallGate, { kind: 'approved' }> | null = null;
    let clientApproval: string | null = null;
    if (!this.policies.enabled) {
      const raw = rawUrlArg(tool, args);
      if (raw !== null) {
        const message = `Argument "${raw}" must be an identifier, not a URL or relative path.`;
        trail.push({ step: 'policy', result: 'fail', detail: NO_RAW_URLS_NAME });
        return fail('denied_policy', 'blocked', 'policy_denied', `${message} (policy ${NO_RAW_URLS_NAME})`, { policy: NO_RAW_URLS_NAME, message }, { denial: { policy: NO_RAW_URLS_NAME, message } });
      }
    } else {
      const rules = ctx.bundle.environment.policies;
      let history: readonly PriorCall[];
      try {
        const reads = this.policies.readsHistory(ctx.environment.id, rules);
        const stored = ctx.taskId !== null && reads;
        // a request that names no conversation (no session id, no `_meta` task): every open task of the credential (fail closed)
        history = reads && ctx.unattributed
          ? policyHistory(await this.d.tracker.credentialHistory({ tenantId: ctx.tenantId, environmentId: ctx.environment.id, credentialKey: ctx.credentialKey }, ctx.taskId), ctx.runHistory, false)
          : stored ? policyHistory(await this.d.tracker.policyHistory(ctx.taskId, ctx.tenantId), ctx.runHistory, false) : policyHistory(this.d.tracker.callHistory(ctx.taskId), ctx.runHistory);
      } catch (err) {
        // the task's history can't be read: fail closed, as for any evaluation error
        this.d.log.warn({ err }, 'task data-flow history unavailable (denied)');
        this.d.metrics?.policyErrors.inc({ kind: 'history' });
        trail.push({ step: 'policy', result: 'fail', detail: NR_POLICY_ERROR, errors: ['task history unavailable'] });
        return fail('denied_policy', 'blocked', 'policy_denied', `${POLICY_ERROR_MESSAGE} (policy ${NR_POLICY_ERROR})`, { policy: NR_POLICY_ERROR, message: POLICY_ERROR_MESSAGE }, { audit: { decisionReason: 'policy_error' }, denial: { policy: NR_POLICY_ERROR, message: POLICY_ERROR_MESSAGE } });
      }
      // a resumed batch: the approval it holds satisfies its own approval policies, and the hard set decides again (docs/approvals.md)
      const { outcome: evaluated, trail: polTrail } = this.policies.evaluate(ctx.environment.id, rules, { ctx, tool, args, history, now: new Date(this.d.now()) }, undefined, batch ? { approved: batch.approved } : {});
      let pol = evaluated;
      let polTrailNow = polTrail;
      if (pol.kind === 'approval') {
        const plannedWrite = tool.risk.write && ((ctx.dryRun && ctx.via === 'script') || own?.dryRun === true);
        // a direct write (any exposure, call_tool too): the approval of exactly this call (docs/approvals.md)
        const gate = tool.risk.write && !plannedWrite && ctx.via !== 'script' && !ctx.dryRun && !opts.policyOnly ? this.d.callApprovals : undefined;
        if (plannedWrite) {
          needsApproval = pol;
          pol = { kind: 'allow', policies: pol.policies };
        } else if (gate) {
          const sets = this.policies.approvalSets(ctx.environment.id, rules);
          const g = await gate.gate(ctx, tool, args, argsHashOf(tool.name, args), pol.requirements, sets?.full.hash ?? '');
          if (g.kind === 'pending') {
            trail.push({ step: 'policy', result: 'fail', detail: `approval ${g.approvalId}`, ...polTrail });
            const out = await fail('denied_policy', 'blocked', 'approval_pending', g.long, { policy: pol.policy, message: g.text }, { nextTools: [g.next[0]!.tool], spec: { text: g.text, retry: 'after_wait', next: g.next }, data: { approval: g.approval, plan: g.plan } });
            return { ...out, result: withStructured(out.result, { approval: g.approval, plan: g.plan }), draft: { ...out.draft, write: true } };
          }
          if (g.kind === 'refused') {
            trail.push({ step: 'policy', result: 'fail', detail: pol.policy, ...polTrail });
            return fail('denied_policy', 'blocked', 'policy_denied', `${g.text} (policy ${pol.policy})`, { policy: pol.policy, message: g.text }, { denial: { policy: pol.policy, message: g.text } });
          }
          if (g.kind === 'client') {
            clientApproval = pol.message;
            pol = { kind: 'allow', policies: pol.policies };
          } else {
            // approved: the policies of now decide again, with only the approved approval policies satisfied
            const again = this.policies.evaluate(ctx.environment.id, rules, { ctx, tool, args, history, now: new Date(this.d.now()) }, undefined, { approved: g.approved });
            polTrailNow = again.trail;
            if (again.outcome.kind === 'allow') {
              callApproval = g;
              pol = again.outcome;
            } else {
              const why = again.outcome.kind === 'approval' ? 'another approval policy now applies' : again.outcome.kind === 'refuse' ? `${again.outcome.arg} ${again.outcome.reason}` : `${again.outcome.message} (policy ${again.outcome.policy})`;
              await g.refuse(`The call was checked again when it was repeated: ${why}.`);
              pol = again.outcome;
            }
          }
        }
        if (pol.kind === 'approval') {
          const reason = !tool.risk.write
            ? `${pol.message} Approval policies apply to writes; a read can't wait for one.`
            : batch
              ? `${pol.message} The approval this batch runs under does not cover it; run the script again to ask for one.`
              : ctx.via === 'script' && ctx.composite
                ? // composite tools can't wait for an approval (docs/overlays.md); run_script can, for a tool the agent sees
                  `${pol.message} ${ctx.composite.name} is a composite tool, and a composite can't wait for an approval${resolveVisibleTool({ ...ctx, composite: undefined }, tool.name) ? `; make this write directly or with run_script to ask for one` : ''}.`
                : ctx.via === 'script'
                ? `${pol.message} This run holds no approval for it; run the script again (run_script) to ask for one.`
                : gate
                  ? `${pol.message} The approval this call holds does not cover it; repeat the call to ask for a new one.`
                  : this.d.callApprovals
                    ? `${pol.message} This call can't wait for an approval; make the write itself (a direct call or run_script) to ask for one.`
                    : `${pol.message} This deployment cannot ask for approvals, so the write can't run here.`;
          const id = !tool.risk.write ? pol.policy : ctx.via === 'script' || gate ? NR_APPROVAL_NOT_COVERED : NR_APPROVAL_UNAVAILABLE;
          trail.push({ step: 'policy', result: 'fail', detail: id, ...polTrailNow });
          return fail('denied_policy', 'blocked', 'policy_denied', `${reason} (policy ${id})`, { policy: id, message: reason }, { denial: { policy: id, message: reason } });
        }
      }
      if (pol.kind === 'refuse') {
        trail.push({ step: 'policy', result: 'fail', detail: `refused ${pol.arg}`, ...polTrailNow });
        return fail('allowed', 'invalid_args', 'invalid_args', `Invalid arguments for ${tool.name}: ${pol.arg} ${pol.reason}.`, { errors: `${pol.arg} ${pol.reason}` }, { spec: { issues: [{ path: `/${pol.arg}`, keyword: 'policy', params: {}, message: pol.reason }] } });
      }
      if (pol.kind !== 'allow') {
        trail.push({ step: 'policy', result: 'fail', detail: pol.policy, ...polTrailNow });
        return fail('denied_policy', 'blocked', 'policy_denied', `${pol.message} (policy ${pol.policy})`, { policy: pol.policy, message: pol.message }, { ...(pol.kind === 'error' ? { audit: { decisionReason: 'policy_error' } } : {}), denial: { policy: pol.policy, message: pol.message } });
      }
      trail.push({ step: 'policy', result: 'pass', ...polTrailNow });
      determining = pol.policies;
    }
    // steps 1–6 only (a composite's own call, a replayed read): nothing is called or recorded
    if (opts.policyOnly) return { ok: true, unknown: false, decision: 'allowed', status: 'ok', result: NO_RESULT, auditId, tool, draft: okDraft(null, { meta: metaBase() }), checked: true };

    // 7 rate limits (principal, principal × tool); an eval reference session computes ground truth (harness work,
    // not agent traffic: a long-workflow reference script walks every item) and is not throttled. The built-in mock
    // environment has no gateway rate limit unless its limits (or the key) set one (0.3.3). Inner script calls wait
    // for a token within the script's budget (pacing) before they fail.
    const lim = ctx.bundle.environment.limits;
    const keyLimit = ctx.principal.type === 'api_key' && ctx.principal.rateLimit ? ctx.principal.rateLimit : null;
    const principalLimit = keyLimit ?? lim.rateLimit;
    const unlimitedMock = ctx.bundle.environment.isMock && !keyLimit && !lim.rateLimit && !lim.toolRateLimit;
    // the Admin MCP: reads and writes per credential, and the organization's total (docs/admin-mcp.md)
    const adminLimits = system && this.d.admin ? await this.d.admin.limits(ctx.tenantId) : null;
    const checks = adminLimits
      ? [
          tool.risk.write
            ? { scope: 'principal' as const, key: `adm:w:${ctx.tenantId}:${ctx.credentialKey}`, perMinute: adminLimits.writesPerMinute, burst: adminLimits.writesPerMinute }
            : { scope: 'principal' as const, key: `adm:r:${ctx.tenantId}:${ctx.credentialKey}`, perMinute: adminLimits.readsPerMinute, burst: adminLimits.readsPerMinute },
          { scope: 'principal' as const, key: `adm:org:${ctx.tenantId}`, perMinute: adminLimits.orgPerMinute, burst: adminLimits.orgPerMinute },
        ].filter((c) => c.perMinute > 0 && Number.isFinite(c.perMinute))
      : this.d.limiter.checksFor({ environmentId: ctx.environment.id, credentialKey: ctx.credentialKey, tool: tool.name, principalLimit, toolLimit: lim.toolRateLimit });
    const rl = ctx.fullObjects || unlimitedMock
      ? { allowed: true as const, waitedMs: 0 }
      : await takePaced(this.d.limiter, checks, { budget: opts.pace, now: this.d.now, sleep: this.d.sleep ?? sleepFor, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (!rl.allowed) {
      step('rate_limit', 'fail', rl.scope);
      const secs = Math.max(1, Math.ceil(rl.retryAfterMs / 1000));
      this.d.metrics?.rateLimited(rl.scope);
      const paced = 'pacing' in rl && rl.pacing && rl.pacing.reason !== 'cancelled' ? rl.pacing : null;
      const why = paced ? ` Waiting does not fit this script (${paced.reason === 'wall_time' ? `${(paced.roomMs / 1000).toFixed(1)}s of wall time left` : `max wait ${Math.round((opts.pace?.maxWaitMs ?? 0) / 1000)}s per call`}).` : '';
      const out = await fail('denied_rate_limit', 'blocked', 'rate_limited', `Rate limit exceeded for ${tool.name}; retry after ${secs}s.${why}`, { retryAfterSec: secs, scopeDetail: ` (${rl.scope})` }, { retryAfterMs: rl.retryAfterMs });
      out.draft.left = { calls: 0 };
      return out;
    }
    step('rate_limit', 'pass', rl.waitedMs ? `paced ${rl.waitedMs} ms` : undefined);

    // 7b quotas (extensions.quotas, spec §6.2): a denial fails like a rate limit (audit `denied_rate_limit`, the
    // decision's code as reason) with the tool error `quota_exceeded`; the trail step is `rate_limit` (`quota:<code>`)
    // Admin MCP calls have their own limits (step 7) and are not tool calls of the plan
    if (this.d.quotas && !system) {
      const tenant = ctx.tenant ?? (await this.d.tenantRef?.(ctx.tenantId)) ?? null;
      const q = tenant ? await this.d.quotas.check(tenant, { kind: 'tool_call', via: quotaVia(ctx) }) : null;
      if (q && !q.allowed) {
        step('rate_limit', 'fail', `quota:${q.code}${q.meter ? ` ${q.meter}` : ''}`);
        const secs = q.retryAfterMs !== undefined ? Math.max(1, Math.ceil(q.retryAfterMs / 1000)) : null;
        const message = `${q.message}${q.upgradeUrl ? ` See ${q.upgradeUrl}` : ''}`;
        const detail = { message: q.message, quotaCode: q.code, retryHint: secs !== null ? ` Retry after ${secs}s.` : ' Retrying will not help until the limit changes.', upgradeHint: q.upgradeUrl ? ` Details: ${q.upgradeUrl}` : '', ...(secs !== null ? { retryAfterSec: secs } : {}) };
        const data = { quota: { code: q.code, ...(q.meter ? { meter: q.meter } : {}), ...(q.upgradeUrl ? { upgradeUrl: q.upgradeUrl } : {}) } };
        const out = await fail('denied_rate_limit', 'blocked', 'quota_exceeded', message, detail, { ...(q.retryAfterMs !== undefined ? { retryAfterMs: q.retryAfterMs } : {}), audit: { decisionReason: q.code }, spec: { retry: q.retryAfterMs !== undefined ? 'after_wait' : 'no' }, data });
        return out;
      }
    }
    // contract 2 (§2.4): `state.left.calls` once a rate-limit bucket is down to 20%
    const left = rl.left && rl.left.calls <= rl.left.capacity * 0.2 ? { calls: rl.left.calls } : undefined;

    const argsHash = argsHashOf(tool.name, args);
    // confirmation applies wherever the environment asks for it (prod: always; `none` is invalid there)
    const confirmMode = ctx.bundle.environment.writes.confirm;
    const wouldConfirm = tool.risk.write && confirmMode !== 'none';

    // contract 2 (D5): the call without its own arguments, the base of confirm tokens and next calls
    const confirmName = plan?.names.confirm ?? null;
    const bound = Object.fromEntries(Object.entries(rawArgs).filter(([k]) => k !== confirmName && k !== plan?.names.dryRun && rawArgs[k] !== undefined));
    const tokenGate = ctx.contract === 2 && tool.risk.write && tool.risk.destructive && confirmMode === 'none' && this.d.confirms !== undefined;
    const binding = { tenantId: ctx.tenantId, environmentId: ctx.environment.id, credentialKey: ctx.credentialKey, tool: tool.name, args: bound };

    // 8a contract 2: `dry_run: true` returns the plan; outside prod a destructive tool's plan carries the confirmed call
    if (own?.dryRun && tool.risk.write) {
      step('dry_run', 'pass', 'dry_run argument');
      const pp = needsApproval ? approvalPolicy(needsApproval) : this.plannedPolicy(ctx, tool, determining);
      const p = { ...(await this.labelled(ctx, tool, agentArgs, writePlan(tool, agentArgs, ctx.bundle.build.tools))), ...(pp ? { policy: pp } : {}) };
      const value = { plan: p, ...(tokenGate && confirmName ? { next: { tool: tool.name, args: { ...bound, [confirmName]: this.d.confirms!.mint(binding) } } } : {}) };
      record('dry_run', 'ok', { output: value });
      return { ok: true, unknown: false, decision: 'dry_run', status: 'ok', value, result: v1Result(compactJson(value), value, { ...metaBase(), [META_DRY_RUN]: true }), auditId, tool, draft: okDraft(value, { flags: ['dry_run'], write: true, meta: metaBase() }) };
    }

    // 8 dry-run short-circuit
    if (ctx.dryRun && tool.risk.write) {
      step('dry_run', 'pass');
      const planned = this.plannedChange(tool, args, wouldConfirm, argsHash);
      const pp = needsApproval ? approvalPolicy(needsApproval) : this.plannedPolicy(ctx, tool, determining);
      if (pp) planned.policy = pp;
      opts.planned?.push(planned);
      const value = { dry_run: true, planned: { tool: planned.tool, method: planned.method, path: planned.path, arguments: planned.arguments } };
      record('dry_run', 'ok', { output: value });
      return { ok: true, unknown: false, decision: 'dry_run', status: 'ok', value, result: v1Result(compactJson(value), value, { ...metaBase(), [META_DRY_RUN]: true }), auditId, tool, draft: okDraft(value, { flags: ['dry_run'], meta: metaBase() }) };
    }
    step('dry_run', 'skip');

    // 9a contract 2 (D5), outside prod: a destructive call needs a confirm token from its own plan; script runs
    // need the call in the plan approved with a token (run_script answers the token round itself)
    const confirmationRequired = async (problem: ConfirmProblem | 'script' | 'script_count' | null): Promise<ToolOutcome> => {
      const script = problem === 'script' || problem === 'script_count';
      const p = script ? writePlan(tool!, agentArgs, ctx.bundle.build.tools) : await this.labelled(ctx, tool!, agentArgs, writePlan(tool!, agentArgs, ctx.bundle.build.tools));
      const why = problem === 'expired' ? 'The confirm token expired (5 minutes). ' : problem === 'used' ? 'The confirm token was already used. ' : problem === 'mismatch' || problem === 'malformed' ? 'The confirm token is for another call. ' : problem === 'script_count' ? 'This call exceeds its approved count in the confirmed plan. ' : '';
      const token = script ? null : this.d.confirms!.mint(binding);
      step('confirm', 'fail', problem === 'script_count' ? 'exceeds the approved count' : script ? 'not in the confirmed plan' : problem ? `token ${problem}` : 'confirm token required');
      record('dry_run', 'ok', { output: { plan: p }, decisionReason: 'confirmation_required' });
      const text = `${why}${tool!.name} is destructive${p.reversible ? '' : ' and irreversible'}; nothing changed yet. ${script ? 'Dry-run the script, then run it with the confirm token.' : 'Repeat with the confirm token to execute.'}`;
      const next = script ? [] : [{ tool: tool!.name, args: { ...bound, [confirmName ?? 'confirm']: token } }];
      return { ok: false, unknown: false, decision: 'dry_run', status: 'blocked', result: errorResult(text, null, 'confirmation_declined'), error: { code: 'confirmation_declined', message: text, errorId: null }, auditId, tool: tool!, draft: errorDraft({ code: 'confirmation_required', message: text, text, tool, name, args: rawArgs, next }, { data: { plan: p }, flags: ['dry_run'], write: true, meta: metaBase() }) };
    };
    // a resumed batch (docs/approvals.md): every write is one of the approved plan's, in its count; any other is refused (the script
    // gets a catchable ConfirmationRequired) and the batch is marked deviated. The approval stands in for the
    // confirmations below (a human approval of the whole plan is at least the client confirmation of prod).
    if (callApproval) {
      // a one-call approval: taken once, here, just before the call is made (a concurrent repeat finds it taken)
      if (!(await callApproval.claim(auditId))) {
        step('confirm', 'fail', `approval ${callApproval.approvalId} already used`);
        return fail('denied_confirmation', 'blocked', 'confirmation_declined', `The approval of this call was already used or has expired; ${tool.name} was not called. An approval runs once: repeat the call to ask for a new one.`, {});
      }
      step('confirm', 'pass', `call approval ${callApproval.approvalId}`);
    } else if (batch && tool.risk.write) {
      const taken = takeApproved(ctx.approvedPlan, `${tool.name}|${argsHash}`);
      if (taken !== 'ok') {
        const why = taken === 'exceeded' ? `This write exceeds its count in the approved plan; ${tool.name} was not called.` : `This write is not in the approved plan; ${tool.name} was not called.`;
        batch.deviated ??= { tool: tool.name, reason: why };
        step('confirm', 'fail', taken === 'exceeded' ? 'exceeds the approved count' : 'not in the approved batch');
        return fail('denied_confirmation', 'blocked', 'confirmation_declined', `${why} A batch runs only the writes its approval lists.`, {});
      }
      step('confirm', 'pass', `batch approval ${batch.approvalId}`);
    } else if (tokenGate && ctx.via === 'script' && !ctx.dryRun) {
      const taken = takeApproved(ctx.approvedPlan, `${tool.name}|${argsHash}`);
      if (taken !== 'ok') return confirmationRequired(taken === 'exceeded' ? 'script_count' : 'script');
      step('confirm', 'pass', 'confirmed plan');
    } else if (tokenGate && ctx.via !== 'script' && !ctx.dryRun) {
      if (!own?.confirm) return confirmationRequired(null);
      const problem = await this.d.confirms!.spend(own.confirm, binding);
      if (problem) return confirmationRequired(problem);
      step('confirm', 'pass', 'confirm token');
    }

    // 9 write confirmation on prod (§9.7); contract-2 confirm tokens are never accepted here (D5)
    let decision: AuditDecision = 'allowed';
    if ((batch || callApproval) && tool.risk.write) decision = 'confirmed';
    else if (wouldConfirm || clientApproval !== null) {
      if (ctx.via === 'script' && ctx.approvedPlan) {
        const taken = takeApproved(ctx.approvedPlan, `${tool.name}|${argsHash}`);
        if (taken !== 'ok') {
          step('confirm', 'fail', taken === 'exceeded' ? 'exceeds the approved count' : 'not in approved plan');
          return fail('denied_confirmation', 'blocked', 'confirmation_declined', taken === 'exceeded' ? `This write exceeds its approved count in the plan; ${tool.name} was not called.` : `This write is not in the approved plan; ${tool.name} was not called.`, {});
        }
        decision = 'confirmed';
        step('confirm', 'pass', 'approved plan');
      } else {
        const base = ctx.contract === 2 ? this.confirmMessageV2(ctx, tool, args) : this.confirmMessage(ctx, tool, args);
        // an approval policy with `client` assurance: the user approves this call in the MCP client
        const msg = clientApproval !== null ? `${clientApproval}\n${base}` : base;
        const out = opts.confirmer ? await opts.confirmer.confirm({ tool, args, argsHash, message: msg }) : ({ status: 'unsupported' } as const);
        if (out.status === 'pending') {
          step('confirm', 'skip', 'elicitation sent');
          return { ok: false, unknown: false, decision: 'allowed', status: 'ok', result: NO_RESULT, auditId, inputRequired: out.result, tool, draft: errorDraft({ code: 'confirmation_required', message: 'Waiting for the user to confirm.', tool, name, args: rawArgs }) };
        }
        if (out.status === 'unsupported') {
          step('confirm', 'fail', 'unsupported');
          const where = envLabel(ctx);
          if (confirmMode === 'elicit') {
            // elicit: hand back the planned change (not executed) so the user can review and run it elsewhere
            const planned = this.plannedChange(tool, args, true, argsHash);
            const change = { tool: planned.tool, method: planned.method, path: planned.path, arguments: planned.arguments };
            return fail('denied_confirmation', 'blocked', 'confirmation_unsupported', `Not executed: this client cannot ask the user to confirm writes in ${where}. Planned change (nothing was changed): ${planned.method} ${planned.path} ${compactJson(planned.arguments).slice(0, 2000)}. Show it to the user; they can approve it from a client with MCP elicitation support.`, {}, {
              meta: { [META_PLANNED_CHANGES]: [change] },
              audit: { output: { planned: [change] } },
              spec: { text: `${tool.name} needs your user's approval in ${where} and this client cannot ask; nothing changed. Show data.plan to the user.`, ...(ctx.contract === 2 && ctx.bundle.server.opsTools.end_task ? { next: [{ tool: 'neurouter_report', args: { kind: 'blocked', text: `needs approval for ${tool.name} in ${where}` } }] } : {}) },
              data: { plan: ctx.contract === 2 ? await this.labelled(ctx, tool, agentArgs, writePlan(tool, agentArgs, ctx.bundle.build.tools)) : { tool: change.tool, method: change.method, path: change.path, args: change.arguments } },
            });
          }
          return fail('denied_confirmation', 'blocked', 'confirmation_unsupported', `This client cannot ask the user to confirm writes in ${where}; ${tool.name} was not called.`, {}, { spec: { text: `This client cannot ask the user to confirm writes in ${where}; ${tool.name} was not called. Nothing changed.` } });
        }
        if (out.status === 'declined') {
          step('confirm', 'fail', 'declined');
          return fail('denied_confirmation', 'blocked', 'confirmation_declined', `The user declined ${tool.title || tool.name} in ${envLabel(ctx)}.`, {});
        }
        decision = 'confirmed';
        step('confirm', 'pass', 'elicited');
      }
    } else step('confirm', 'skip');

    // contract 2: the rest of a list Neurouter cut is served from the stored result (no upstream call)
    if (position?.k === 'r') return this.storedPage(ctx, tool, rawArgs, agentArgs, position, plan!, own?.fields, { record, fail, metaBase, step, decision });

    // contract 2, overlay readBack: the target as it is before the write (read through the pipeline, its own audit row)
    const before = tool.risk.write && tool.readBack && !ctx.dryRun ? await this.readBack(ctx, tool, agentArgs) : null;

    // 10–11 routing, credentials, request build, invoke
    if (tool.kind === 'composite') {
      step('routing', 'fail', 'composite');
      return fail(decision, 'tool_error', 'executor_unavailable', `${tool.name} is a composite tool; it runs through code mode.`, {});
    }
    let upstream: UpstreamResponse;
    /** MCP upstreams: image, audio and resource blocks passed through after the text block */
    let mcpExtra: McpMappedResult | null = null;
    const env = ctx.bundle.environment;
    // P3-03: eval reference and namespaced eval sessions use the environment's mock whatever its upstream
    const toMock = env.isMock || ctx.mockUpstream === true;
    const specArgs = toSpecArgs(tool, args);
    // contract 2: the page a cursor points at (upstream cursor, page, offset or Link query)
    let extraQuery: Record<string, string | string[]> = {};
    if (position && plan) extraQuery = applyPosition(tool, plan, specArgs, position).extraQuery;
    let urlTemplate = '';
    // 0.3.3: a read retries a 429/503 that says when (bounded; within a script's wall time); writes never retry.
    // `limits.upstreamConcurrency` caps in-flight upstream calls of the environment.
    const upstreamOpts = { retry: tool.risk.write ? null : { ...UPSTREAM_RETRY, ...(opts.pace ? { deadline: opts.pace.deadline } : {}) }, maxConcurrent: lim.upstreamConcurrency ?? null };
    // GraphQL: contract 2 `fields` narrows the selection set the API computes and sends
    const gqlDocument = tool.binding.type === 'graphql' ? graphqlDocument(tool, own?.fields ?? opts.selection, () => ctx.bundle.build.mockModel()) : '';
    try {
      if (system) {
        step('routing', 'pass', 'system');
        upstream = await this.callSystem(ctx, tool, specArgs, opts.signal);
      } else if (toMock) {
        step('routing', 'pass', 'mock');
        upstream = await this.callMock(ctx, tool, specArgs, extraQuery, gqlDocument);
      } else if (tool.binding.type === 'mcp') {
        const mcp = this.d.mcp;
        if (!mcp) {
          step('routing', 'fail', 'mcp_disabled');
          return fail(decision, 'tool_error', 'executor_unavailable', `${tool.name} calls an MCP server, and MCP upstreams are turned off on this deployment (NEUROUTER_MCP_UPSTREAMS).`, {});
        }
        const statics = await this.d.credentials.staticHeaders(env.headers, { tenantId: ctx.tenantId, environmentId: env.id });
        if (!statics.ok) {
          step('routing', 'fail', 'credential_missing');
          return fail(decision, 'tool_error', 'credential_missing', `The ${env.slug} environment has no value for the header secret ${statics.ref}.`, { ref: statics.ref });
        }
        let url: URL;
        try {
          url = new URL(env.baseUrl);
        } catch {
          throw new RequestBuildError('the environment has no valid MCP endpoint URL', 'host_not_allowed');
        }
        if (!hostAllowed(url, env.allowedHosts)) throw new RequestBuildError(`host ${url.host} is not in allowedHosts`, 'host_not_allowed');
        step('routing', 'pass', env.baseUrl);
        const binding = tool.binding;
        const r = await this.traced(ctx, tool.name, (trace) =>
          runMcpCall(
            { invoker: mcp.invoker, credentials: this.d.credentials, publicUrl: this.d.publicUrl, version: this.d.version, now: this.d.now, ...(mcp.hooks ? { hooks: mcp.hooks } : {}) },
            {
              tenantId: ctx.tenantId,
              environmentId: env.id,
              environmentSlug: env.slug,
              url: env.baseUrl,
              allowHttp: env.allowHttp,
              auth: env.auth,
              staticHeaders: statics.headers,
              tool: { ...tool, binding },
              args: specArgs,
              userId: principalUserId(ctx.principal),
              inbound: ctx.principal.type === 'external' ? { bearer: ctx.principal.bearer, audiences: (ctx.principal as unknown as { audiences?: string[] }).audiences ?? [] } : null,
              conversation: conversationKeyOf(ctx.taskId ? `task:${ctx.taskId}` : ctx.sessionKey ? `session:${ctx.sessionKey}` : `client:${ctx.credentialKey}`),
              timeoutMs: lim.timeoutMs,
              maxBytes: lim.maxResponseBytes,
              maxConcurrent: lim.upstreamConcurrency ?? null,
              ...(opts.signal ? { signal: opts.signal } : {}),
              trace,
            },
          ),
        );
        if (r.kind === 'fail') {
          step('upstream', 'fail', r.step);
          const audit = { upstreamStatus: r.upstreamStatus ?? null, upstreamLatencyMs: r.latencyMs ?? null };
          if (r.cancelled) {
            record(decision, 'cancelled', { errorCode: 'cancelled', ...audit });
            return { ok: false, unknown: false, decision, status: 'cancelled', result: errorResult('Cancelled', null, 'upstream_error'), auditId, tool, draft: errorDraft({ code: 'unavailable', message: 'The call was cancelled.', retry: 'yes', tool, name, args: rawArgs }) };
          }
          return fail(r.decision ?? decision, r.status, r.code, r.message, r.detail, { audit, ...(r.retryAfterMs !== undefined ? { retryAfterMs: r.retryAfterMs } : {}) });
        }
        upstream = r.upstream;
        mcpExtra = r.mapped;
        step('upstream', 'pass', r.note);
      } else {
        const cred = await this.d.credentials.resolve(env.auth, {
          tenantId: ctx.tenantId,
          environmentId: env.id,
          userId: principalUserId(ctx.principal),
          inbound: ctx.principal.type === 'external' ? { bearer: ctx.principal.bearer, audiences: ((ctx.principal as unknown as { audiences?: string[] }).audiences ?? []) } : null,
          publicUrl: this.d.publicUrl,
        });
        if (!cred.ok) {
          step('routing', 'fail', cred.code);
          if (cred.code === 'credential_missing') return fail(decision, 'tool_error', 'credential_missing', `The ${env.slug} environment has no credential configured.`, { ref: cred.ref });
          return fail(decision, 'tool_error', 'upstream_auth_required', `Connect your account first: ${cred.connectUrl}`, { connectUrl: cred.connectUrl });
        }
        // static headers may carry stored secrets (secret:NAME, P1-16): resolved per call like the credential
        const statics = await this.d.credentials.staticHeaders(env.headers, { tenantId: ctx.tenantId, environmentId: env.id });
        if (!statics.ok) {
          step('routing', 'fail', 'credential_missing');
          return fail(decision, 'tool_error', 'credential_missing', `The ${env.slug} environment has no value for the header secret ${statics.ref}.`, { ref: statics.ref });
        }
        step('routing', 'pass', env.baseUrl);
        if (tool.binding.type === 'graphql') {
          const url = graphqlCallUrl(env.baseUrl, tool.binding.endpointPath);
          if (!hostAllowed(url, env.allowedHosts)) throw new RequestBuildError(`host ${url.host} is not in allowedHosts`, 'host_not_allowed');
          urlTemplate = url.pathname;
          const variables = graphqlVariables(tool, specArgs);
          const body = JSON.stringify({ query: gqlDocument, variables });
          upstream = await this.traced(ctx, tool.name, (trace) => this.d.http.invoke(env.id, { method: 'POST', url, urlTemplate, headers: { accept: GRAPHQL_ACCEPT, 'content-type': 'application/json', 'user-agent': `neurouter/${this.d.version}`, ...lower(statics.headers), ...cred.headers, ...trace }, body }, { timeoutMs: lim.timeoutMs, maxBytes: lim.maxResponseBytes, allowHttp: env.allowHttp, ...upstreamOpts, ...(opts.signal ? { signal: opts.signal } : {}) }));
        } else {
          const req = buildHttpRequest(tool, specArgs, { baseUrl: env.baseUrl, headers: statics.headers, allowedHosts: env.allowedHosts, credentials: cred, extraQuery }, this.d.version);
          urlTemplate = req.urlTemplate;
          upstream = await this.traced(ctx, tool.name, (trace) => this.d.http.invoke(env.id, { ...req, headers: { ...req.headers, ...trace } }, { timeoutMs: lim.timeoutMs, maxBytes: lim.maxResponseBytes, allowHttp: env.allowHttp, ...upstreamOpts, ...(opts.signal ? { signal: opts.signal } : {}) }));
        }
      }
      step('upstream', 'pass', upstream.retries ? `${upstream.status} after ${upstream.retries} retr${upstream.retries === 1 ? 'y' : 'ies'} (${upstream.retryWaitMs} ms)` : String(upstream.status));
    } catch (err) {
      if (err instanceof RequestBuildError) {
        step('routing', 'fail', err.code);
        if (err.code === 'host_not_allowed') return fail('denied_policy', 'blocked', 'policy_denied', err.message, { policy: 'allowed-hosts', message: err.message });
        return fail(decision, 'invalid_args', 'invalid_args', err.message, { errors: err.message });
      }
      // network-shaped failures (also from outside the invoker, e.g. a token endpoint) stay transport errors to retry;
      // a token endpoint refusing the client credentials is an auth error; anything else (every exception on the
      // mock path, a bug) is Neurouter's own and never reported as the API being unreachable
      const failure = classifyCallFailure(err, { mock: toMock });
      if (failure.kind === 'internal') {
        step('upstream', 'fail', 'internal');
        this.d.log.warn({ err, tool: tool.name, mock: toMock }, 'tool call failed inside Neurouter');
        return fail(decision, 'tool_error', 'internal_error', `Neurouter failed while calling ${toMock ? 'the mock of ' : ''}${tool.name} (an internal error, not the API): ${failure.detail}`, { detail: failure.detail, mock: toMock });
      }
      if (failure.kind === 'credential_rejected') {
        step('routing', 'fail', 'token_rejected');
        const message = `The token endpoint of ${envLabel(ctx)} refused its client credentials (${failure.message}); ${tool.name} was not called. An operator must fix the environment's credential.`;
        return fail(decision, 'tool_error', 'upstream_auth', message, { status: failure.status }, { spec: { text: message } });
      }
      const ie = failure.error;
      step('upstream', 'fail', ie.kind);
      if (ie.kind === 'cancelled') {
        record(decision, 'cancelled', { errorCode: 'cancelled' });
        return { ok: false, unknown: false, decision, status: 'cancelled', result: errorResult('Cancelled', null, 'upstream_error'), auditId, tool, draft: errorDraft({ code: 'unavailable', message: 'The call was cancelled.', retry: 'yes', tool, name, args: rawArgs }) };
      }
      if (ie.kind === 'timeout') return fail(decision, 'timeout', 'timeout', `The API did not answer within ${lim.timeoutMs} ms.`, { timeoutMs: lim.timeoutMs });
      // R-07: the API answered; the gateway's size limit refused the response (audited as a limit, not an upstream failure)
      if (ie.kind === 'response_too_large') return fail(decision, 'limit_exceeded', 'response_too_large', `The API response exceeded ${lim.maxResponseBytes} bytes.`, { maxBytes: lim.maxResponseBytes }, { spec: { maxBytes: lim.maxResponseBytes } });
      if (ie.kind === 'blocked') return fail('denied_policy', 'blocked', 'policy_denied', 'The upstream address is not allowed by the outbound network policy.', { policy: 'ssrf-guard', message: 'blocked address' });
      return fail(decision, 'upstream_error', 'upstream_error', `The API is unreachable (${ie.kind}).`, { detail: ie.message.slice(0, 300) });
    }

    // 12 response: status mapping, redact/shaping/truncation, untrusted scan
    const upstreamMeta = { upstreamStatus: upstream.status, upstreamLatencyMs: upstream.latencyMs };
    const st = upstream.status;
    // an error the API reports in a 2xx body (Slack: 200 `{"ok": false, "error": "missing_scope"}`): an error envelope,
    // audited as failed. Not on the mock: its generated bodies are not the API's verdicts.
    const bodyError = !toMock && st >= 200 && st < 300 && tool.binding.type === 'http' && tool.binding.errorBody ? matchErrorBody(tool.binding.errorBody, upstream.body) : null;
    if (bodyError) {
      const what = bodyError.code ?? 'an error';
      const desc = `${bodyError.message && bodyError.message !== bodyError.code ? `${what}: ${bodyError.message}` : what}${bodyError.details.length ? ` (${bodyError.details.join('; ')})` : ''}`;
      const full = `The API answered ${st} but reported ${desc} for ${tool.name}.`;
      const message = full.length > 200 ? `${full.slice(0, 199)}…` : full;
      // the envelope message names the API's error (the status-based default would say "refused (200)")
      const a = { audit: upstreamMeta, spec: { upstream: { status: st, body: upstream.body }, text: message } };
      const d = { status: `${what} in a ${st} response`, detail: desc.slice(0, 300), upstreamCode: bodyError.code };
      const bs = bodyError.status;
      step('response', 'fail', `error in a ${st} body: ${what}`);
      if (bs === 401 || bs === 403) {
        if (bs === 401) {
          const reconnect = await this.reconnectHint(ctx, env);
          if (reconnect) return fail(decision, 'tool_error', 'upstream_auth_required', `${message} Your sign-in to this API expired or was revoked. Ask the user to reconnect: ${reconnect}`, { ...d, connectUrl: reconnect }, a);
        }
        return fail(decision, 'tool_error', 'upstream_auth', message, d, a);
      }
      if (bs === 404) return fail(decision, 'tool_error', 'upstream_not_found', message, d, a);
      if (bs === 409) return fail(decision, 'tool_error', 'upstream_conflict', message, d, a);
      if (bs === 429) {
        const retryAfterMs = upstreamRetryAfterMs(429, upstream.headers, this.d.now()) || undefined;
        return fail(decision, 'tool_error', 'upstream_rate_limited', message, { ...d, retryAfterSec: retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 60 }, { ...a, ...(retryAfterMs ? { retryAfterMs } : {}) });
      }
      if (bs >= 500) return fail(decision, 'upstream_error', 'upstream_error', message, d, a);
      return fail(decision, 'tool_error', 'upstream_validation', message, d, a);
    }
    if (st < 200 || st >= 300 || (tool.binding.type === 'http' && tool.binding.successStatuses.length && !tool.binding.successStatuses.includes(st) && st >= 300)) {
      const excerpt = compactJson(upstream.body).slice(0, 1024);
      const retryAfterMs = upstreamRetryAfterMs(st, upstream.headers, this.d.now()) || undefined;
      const a = { audit: upstreamMeta, spec: { upstream: { status: st, body: upstream.body } } };
      if (st === 401 || st === 403) {
        if (st === 401) {
          const reconnect = await this.reconnectHint(ctx, env);
          if (reconnect) return fail(decision, 'tool_error', 'upstream_auth_required', `Your sign-in to this API expired or was revoked. Ask the user to reconnect: ${reconnect}`, { connectUrl: reconnect, status: st }, a);
        }
        // the API's own reason (for example "Resource not accessible with test credentials"), redacted and clipped:
        // the agent gets it in `error.upstream.detail`; the audit row and the error event (Traces) keep it too
        const reason = upstreamDetail(upstream.body);
        const audit = reason ? { ...a.audit, errorMessage: `The API answered ${st} for ${tool.name}: ${reason}`.slice(0, 1000) } : a.audit;
        return fail(decision, 'tool_error', 'upstream_auth', `The API answered ${st} for ${tool.name}.`, { status: st, ...(reason ? { detail: reason } : {}) }, { ...a, audit });
      }
      if (st === 404) return fail(decision, 'tool_error', 'upstream_not_found', `The API answered 404 for ${tool.name}: ${excerpt}`, { status: st }, a);
      if (st === 409) return fail(decision, 'tool_error', 'upstream_conflict', `The API reported a conflict: ${excerpt}`, { detail: excerpt }, a);
      if (st === 400 || st === 422) return fail(decision, 'tool_error', 'upstream_validation', `The API rejected the request: ${excerpt}`, { detail: excerpt }, a);
      // 429, and a 503 that says when to come back: rate_limited with the wait (a write was not retried; a read was, within bounds)
      if (st === 429 || (st === 503 && retryAfterMs)) return fail(decision, 'tool_error', 'upstream_rate_limited', `The API answered ${st} (rate limited).`, { retryAfterSec: retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 60 }, { ...a, ...(retryAfterMs ? { retryAfterMs } : {}) });
      if (st >= 500) return fail(decision, 'upstream_error', 'upstream_error', `The API failed with ${st}: ${excerpt}`, { detail: `${st} ${excerpt.slice(0, 200)}` }, a);
      return fail(decision, 'tool_error', 'upstream_validation', `The API answered ${st}: ${excerpt}`, { detail: excerpt }, a);
    }
    let body = upstream.body;
    const meta: Record<string, unknown> = metaBase();
    if (tool.binding.type === 'graphql' && body && typeof body === 'object') {
      const g = body as { data?: Record<string, unknown> | null; errors?: Array<{ message?: string; extensions?: { code?: unknown } }> };
      const authKind = g.errors?.length && (g.data === null || g.data === undefined || Object.values(g.data).every((v) => v === null)) ? graphqlAuthError(g.errors) : null;
      if (authKind) {
        const msg = g.errors!.map((e) => e.message).join('; ').slice(0, 300);
        const ga = { audit: upstreamMeta, spec: { upstream: { status: upstream.status, body: msg } } };
        const reconnect = authKind === 'unauthenticated' ? await this.reconnectHint(ctx, env) : null;
        if (reconnect) return fail(decision, 'tool_error', 'upstream_auth_required', `Your sign-in to this API expired or was revoked (${msg}). Ask the user to reconnect: ${reconnect}`, { connectUrl: reconnect, detail: msg }, ga);
        const why = authKind === 'unauthenticated' ? (env.auth.type === 'none' ? ' The environment sends no credential; an administrator must configure its upstream auth.' : ' The environment credential was not accepted.') : '';
        return fail(decision, 'tool_error', 'upstream_auth', `The API refused ${tool.name}: ${msg}.${why}`, { detail: msg }, ga);
      }
      if (g.errors?.length && !g.data) return fail(decision, 'tool_error', 'upstream_validation', `GraphQL errors: ${g.errors.map((e) => e.message).join('; ').slice(0, 800)}`, { detail: g.errors.map((e) => e.message).join('; ').slice(0, 800) }, { audit: upstreamMeta, spec: { upstream: { status: upstream.status, body: g.errors.map((e) => e.message).join('; ') } } });
      if (g.errors?.length) meta[META_GRAPHQL_ERRORS] = g.errors.map((e) => e.message ?? '');
      let v: unknown = g.data ?? null;
      for (const p of tool.binding.resultPath) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[p] : undefined;
      body = v ?? null;
    }
    let value: unknown;
    let text: string;
    let shaped: ReturnType<typeof shapeResponse> | undefined;
    let listFit: ListFitNotes | null = null;
    let fieldsNote: (FieldsCheck & { fellBack: boolean }) | null = null;
    // contract 2: where the upstream's next page starts (read from the raw body, before shaping drops keys)
    const signals = plan?.list ? nextSignals(plan, specArgs, body, upstream.headers, system ? SYSTEM_BASE : toMock ? MOCK_BASE : env.baseUrl, sizeDefault(tool, plan), position?.k === 'p' ? position.b : undefined, position?.k === 'l') : null;
    try {
      // scripts get whole (shaped) values: no maxItems/maxBytes on inner calls; the script reduces the data
      // and run_script's result-size limit bounds what it returns. Tool-mode results keep both limits.
      // Contract 2 `fields` replaces the overlay `include` (the default set) and is applied after shaping, on the
      // agent-visible names; a projection gets the whole 64 KB tool-mode budget.
      // eval reference calls (ground truth) get full objects: the overlay's default projection is the agent's default, not the truth (B7);
      // a strict include (`response.strict`) is a ceiling, not a default: it holds for them too
      const strict = strictInclude(tool) !== null;
      const shaping = ctx.fullObjects && tool.shaping?.include && !strict ? { ...tool.shaping, include: undefined } : tool.shaping;
      if (own && plan?.list) {
        // contract 2, tool mode: lists are fitted without silent cuts (the agent's limit, 64 KB or the overlay maxBytes with a 24 KB floor, nested values before items)
        // with `where` and no limit, the matched items are what the agent asked for: the raised page size is its limit
        const agentLimit = agentLimitOf(plan, rawArgs) ?? whereLimit;
        const r = this.shapeList(body, shaping, own.fields, agentLimit, own.where, strict);
        shaped = r.shaped;
        listFit = r.fit ? { fit: r.fit, full: r.full, fields: r.fields && limitCheck(r.fields, tool, true, plan.listKey), filter: r.filter, agentLimit, shaping: { ...(shaping?.maxItems !== undefined ? { maxItems: shaping.maxItems } : {}), ...(shaping?.maxBytes !== undefined ? { maxBytes: shaping.maxBytes } : {}) } } : null;
      } else if (own?.fields) {
        const r = this.shapeFields(body, tool, own.fields, false, shaping, strict);
        shaped = r;
        fieldsNote = r.check && limitCheck(r.check, tool, false);
      } else shaped = shapeResponse(body, shaping, ctx.via === 'script' ? { limits: false } : { maxBytes: 64 * 1024 });
      value = shaped.value;
      if (shaped.truncated) {
        const handle = await this.d.pages.store(ctx.tenantId, ctx.credentialKey, shaped.full);
        meta[META_RESULT_HANDLE] = handle;
        meta[META_TRUNCATED] = shaped.truncated;
        meta[META_NEXT_TOOLS] = ['neurouter_read_result'];
      }
      step('response', 'pass', shaped.truncated ? 'truncated' : undefined);
    } catch (err) {
      // fail closed: the raw result may hold what the overlay excludes, redacts or keeps out (strict)
      this.d.log.warn({ err, tool: tool.name }, 'response shaping failed; the result is withheld');
      step('response', 'fail', 'shaping failed');
      return fail(decision, 'tool_error', 'internal_error', `Neurouter could not shape the result of ${tool.name} (an internal error, not the API); the result is withheld.`, { detail: 'response shaping failed' }, { audit: upstreamMeta });
    }
    text = compactJson(value);
    if (shaped?.truncated) {
      const t = shaped.truncated;
      const clipped = t.fields?.length ? `Clipped to fit: ${t.fields.slice(0, 10).join(', ')}${t.fields.length > 10 ? ` (+${t.fields.length - 10} more)` : ''}.` : `Showing ${t.returnedBytes} of ${t.totalBytes} bytes.`;
      text = `${t.totalItems !== undefined ? `Showing ${t.returnedItems ?? '?'} of ${t.totalItems} items.` : clipped} Call neurouter_read_result(handle="${String(meta[META_RESULT_HANDLE])}", offset) for more.\n${text}`;
    }
    if (scanUntrusted(value)) {
      meta[META_UNTRUSTED] = true;
      meta[META_NEXT_TOOLS] = [...new Set([...((meta[META_NEXT_TOOLS] as string[] | undefined) ?? []), 'neurouter_report_issue'])];
      text = `${UNTRUSTED_PREFIX}\n${text}`;
    }
    const keep = Object.fromEntries(Object.entries(upstream.headers).filter(([k]) => k === 'link' || k.startsWith('x-ratelimit')));
    if (Object.keys(keep).length) meta[META_UPSTREAM_HEADERS] = keep;
    if (upstream.headers['retry-after']) meta[META_RETRY_AFTER_MS] = Number(upstream.headers['retry-after']) * 1000;

    // contract 2, overlay readBack: data = {before, after, response} (the values an agent verifies), wrote = the label
    let wroteLabel: string | undefined;
    if (before) {
      const after = await this.readBack(ctx, tool, agentArgs);
      const keys = Object.keys(before.values);
      value = { before: before.values, after: after ? Object.fromEntries(keys.map((k) => [k, after.values[k] ?? null])) : null, response: value };
      wroteLabel = (after ?? before).label;
    }

    // 13 record
    record(decision, 'ok', { ...upstreamMeta, output: value });
    try {
      this.d.onSuccess?.(ctx, tool, rawArgs);
    } catch (err) {
      this.d.log.warn({ err }, 'post-call hook failed');
    }
    void urlTemplate;
    const handle = (meta[META_RESULT_HANDLE] as string | undefined) ?? null;
    const draft = this.successDraft(ctx, tool, rawArgs, value, shaped?.truncated, { signals, handle, plan, listFit, fieldsNote }, upstream.headers, decision, metaBase(), wroteLabel);
    if (left) draft.left = left;
    const result = v1Result(text, wrapStructured(value), meta);
    if (mcpExtra?.blocks.length) {
      // MCP upstreams: non-text blocks after Neurouter's text block; contract 2 lists them as attachments
      result.content.push(...(mcpExtra.blocks as unknown as McpToolResult['content']));
      if (draft.ok && draft.data && typeof draft.data === 'object' && !Array.isArray(draft.data)) draft.data = { ...(draft.data as Record<string, unknown>), attachments: mcpExtra.attachments };
      else if (draft.ok) draft.data = { value: draft.data ?? null, attachments: mcpExtra.attachments };
    }
    return { ok: true, unknown: false, decision, status: 'ok', value, result, auditId, tool, draft, ...(signals ? { paging: { more: signals.more, next: signals.next } } : {}) };
  }

  /** What a contract-2 cursor of this call is bound to: the agent's query arguments (`boundArgs`: no cursor, no `fields`). */
  private cursorBinding(ctx: RunContext, tool: ToolDef, rawArgs: Record<string, unknown>, plan: PagingPlan): CursorBinding {
    return { tenantId: ctx.tenantId, credentialKey: ctx.credentialKey, tool: tool.name, args: boundArgs(tool, plan, rawArgs), contract: 2 };
  }

  /** The encoder for `page.next_cursor` of this call (null without a codec or outside contract 2). */
  private cursorEncoder(ctx: RunContext, tool: ToolDef, rawArgs: Record<string, unknown>, plan: PagingPlan | null): (p: CursorPayload) => string | null {
    const codec = this.d.cursors;
    if (!codec || !plan?.names.cursor || ctx.contract !== 2) return () => null;
    const binding = this.cursorBinding(ctx, tool, rawArgs, plan);
    return (p) => codec.encode(p, binding);
  }

  /**
   * Shaping with a `fields` projection: shaped without `include` (with it when `strict`: include is a ceiling) or limits,
   * projected, then cut to the limits. `check`: paths that match nothing are named; when none matches, the default
   * shaping is returned instead of `{}`.
   */
  private shapeFields(body: unknown, tool: ToolDef, fields: string[], list: boolean, shaping: ToolDef['shaping'] = tool.shaping, strict = false): ReturnType<typeof shapeResponse> & { check: (FieldsCheck & { fellBack: boolean }) | null } {
    const { include, maxItems, maxBytes, ...rest } = shaping ?? {};
    const base = shapeResponse(body, strict ? { ...rest, include } : rest, { limits: false });
    const c = checkFields(fields, base.value, list);
    if (c.missing.length && c.missing.length === c.fields.length) return { ...shapeResponse(body, shaping, { maxBytes: 64 * 1024 }), check: { ...c, fellBack: true } };
    const projected = projectFields(base.value, c.fields, list);
    return { ...shapeResponse(projected, { ...(maxItems !== undefined ? { maxItems } : {}), maxBytes: Math.max(maxBytes ?? 0, 64 * 1024) }, { maxBytes: 64 * 1024 }), check: c.missing.length ? { ...c, fellBack: false } : null };
  }

  /**
   * Contract 2, tool mode, list tools: include/exclude/flatten/redact (and `fields`, read per item), then `fitList`: the
   * agent's limit over the overlay maxItems (up to the ceiling), a byte budget of 64 KB (or the overlay maxBytes, raised
   * to at least 24 KB), large nested values left out before items. `shaped.truncated` is set only when items were cut (the stored rest pages on).
   * `where` filters first, on the items as the agent sees them (shaping without the default projection), so the counts
   * are of whole items and a field the response does not show by default can still be filtered on. `strict`
   * (`response.strict`): `include` is a ceiling, so `where` and `fields` read the items with it applied.
   */
  private shapeList(body: unknown, shaping: ToolDef['shaping'], fields: string[] | undefined, agentLimit: number | undefined, where?: Where, strict = false): { shaped: ReturnType<typeof shapeResponse>; fit: ListFit | null; full: unknown; fields: (FieldsCheck & { fellBack: boolean }) | null; filter: WhereResult | null } {
    const { maxItems, maxBytes, ...rest } = shaping ?? {};
    let filter: WhereResult | null = null;
    if (where) {
      const { include: _w, ...view } = rest;
      filter = applyWhere(body, shapeResponse(body, strict ? rest : view, { limits: false }).value, where);
      if (filter) body = filter.body;
    }
    let full: unknown;
    let projected = false;
    let check: (FieldsCheck & { fellBack: boolean }) | null = null;
    if (fields?.length) {
      const { include: _i, ...noInclude } = rest;
      const base = shapeResponse(body, strict ? rest : noInclude, { limits: false }).value;
      const c = checkFields(fields, base, true);
      if (c.missing.length && c.missing.length === c.fields.length) {
        // no item has any of the fields: the default fields, and say so (not a list of empty objects)
        full = shapeResponse(body, rest, { limits: false }).value;
        check = { ...c, fellBack: true };
      } else {
        full = projectFields(base, c.fields, true);
        projected = true;
        if (c.missing.length) check = { ...c, fellBack: false };
      }
    } else full = shapeResponse(body, rest, { limits: false }).value;
    const fit = fitList(full, { ...(maxItems !== undefined ? { maxItems } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}), ...(agentLimit !== undefined ? { agentLimit } : {}), projected });
    if (!fit) return { shaped: shapeResponse(full, { ...(maxItems !== undefined ? { maxItems } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}) }, { maxBytes: 64 * 1024 }), fit: null, full, fields: check, filter };
    const truncated = fit.cutBy ? { totalItems: fit.total, returnedItems: fit.shown, totalBytes: fit.totalBytes, returnedBytes: fit.returnedBytes } : undefined;
    return { shaped: { value: fit.value, full, ...(truncated ? { truncated } : {}) }, fit, full, fields: check, filter };
  }

  /**
   * Contract 2: the next part of a list Neurouter cut, from the stored result (`r` cursor). Same policy steps as an
   * upstream call up to here (ACL, policies, rate limit); the items are cut to the tool's limits again, and the
   * page after the stored ones is the upstream's next page.
   */
  private async storedPage(
    ctx: RunContext,
    tool: ToolDef,
    rawArgs: Record<string, unknown>,
    agentArgs: Record<string, unknown>,
    pos: Extract<CursorPayload, { k: 'r' }>,
    plan: PagingPlan,
    fields: string[] | undefined,
    h: { record: (d: AuditDecision, s: AuditStatus, extra?: Partial<AuditEventInput>) => void; fail: (decision: AuditDecision, status: AuditStatus, code: ErrorCode, message: string, detail: Record<string, unknown>, extra?: { spec?: Partial<ErrorSpec> }) => Promise<ToolOutcome>; metaBase: () => Record<string, unknown>; step: (s: PolicyStepName, r: PolicyStepResult, detail?: string) => void; decision: AuditDecision },
  ): Promise<ToolOutcome> {
    const full = await this.d.pages.load(ctx.tenantId, ctx.credentialKey, pos.h);
    const list = itemsOf(full);
    if (full === null || !list) {
      h.step('routing', 'fail', 'result page expired');
      const first = Object.fromEntries(Object.entries(rawArgs).filter(([k]) => k !== plan.names.cursor));
      return h.fail(h.decision, 'invalid_args', 'invalid_args', `The cursor's stored page expired; ${tool.name} was not called.`, { errors: 'result page expired' }, { spec: { text: 'The stored pages behind this cursor expired (1 hour); nothing was called. Repeat the first call.', next: [{ tool: tool.name, args: first }] } });
    }
    h.step('routing', 'pass', 'result page');
    const rest = list.slice(pos.n);
    const cut = Array.isArray(full) ? rest : Object.fromEntries(Object.entries(full as Record<string, unknown>).map(([k, v]) => [k, v === list ? rest : v]));
    // `fields` is not bound into the cursor (B5): this page's projection applies to the stored items
    const remainder = fields?.length ? projectFields(cut, fields, true) : cut;
    const { maxItems, maxBytes } = tool.shaping ?? {};
    // the rest of a stored list is fitted like the first part (agent limit, byte budget, nested values first)
    const agentLimit = agentLimitOf(plan, rawArgs);
    const fit = fitList(remainder, { ...(maxItems !== undefined ? { maxItems } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}), ...(agentLimit !== undefined ? { agentLimit } : {}), projected: Boolean(fields?.length) });
    const shaped: ReturnType<typeof shapeResponse> = fit
      ? { value: fit.value, full: remainder, ...(fit.cutBy ? { truncated: { totalItems: fit.total, returnedItems: fit.shown, totalBytes: fit.totalBytes, returnedBytes: fit.returnedBytes } } : {}) }
      : shapeResponse(remainder, { ...(maxItems !== undefined ? { maxItems } : {}), ...(maxBytes !== undefined ? { maxBytes: fields ? Math.max(maxBytes, 64 * 1024) : maxBytes } : {}) }, { maxBytes: 64 * 1024 });
    h.step('response', 'pass', 'result page');
    h.record(h.decision, 'ok', { output: shaped.value, decisionReason: 'result_page' });
    const meta = h.metaBase();
    const paging: ListPaging = {
      encode: this.cursorEncoder(ctx, tool, rawArgs, plan),
      signals: null,
      handle: pos.h,
      stored: { offset: pos.n, length: list.length, total: pos.t ?? null, then: pos.then ?? null },
      own: [plan.names.cursor, plan.names.fields].filter((x): x is string => Boolean(x)),
    };
    const v = listView(tool, agentArgs, shaped.value, shaped.truncated, paging);
    const marks = fit ? listMarks({ tool, plan, args: rawArgs, fit, full: remainder, page: v.page, signals: null, ...(agentLimit !== undefined ? { agentLimit } : {}), shaping: { ...(maxItems !== undefined ? { maxItems } : {}), ...(maxBytes !== undefined ? { maxBytes } : {}) }, stored: true }) : null;
    const hint = joinHints([...(marks?.hints ?? []), v.hint], BUDGET.hintChars);
    const truncated = marks?.truncated ?? (shaped.truncated ? clippedView(shaped.truncated, tool, agentArgs, plan.names.fields, pos.h, { next_cursor: v.page.next_cursor, cursorArg: plan.names.cursor }) : null);
    const draft = okDraft(shaped.value, { page: v.page, truncated, ...(hint ? { hint } : {}), meta });
    return { ok: true, unknown: false, decision: h.decision, status: 'ok', value: shaped.value, result: v1Result(compactJson(shaped.value), wrapStructured(shaped.value), meta), auditId: String(meta[META_CALL_ID]), tool, draft };
  }

  /** Contract-neutral success: `page` on list tools, `truncated` for clipped objects, flags for instruction-like text, `wrote` after writes. */
  private successDraft(ctx: RunContext, tool: ToolDef, args: Record<string, unknown>, value: unknown, cut: Parameters<typeof listView>[3], p: { signals: NextSignals | null; handle: string | null; plan: PagingPlan | null; listFit?: ListFitNotes | null; fieldsNote?: (FieldsCheck & { fellBack: boolean }) | null }, headers: Record<string, string>, decision: AuditDecision, meta: Record<string, unknown>, wroteLabel?: string): Draft {
    void headers;
    const extra: Omit<Draft, 'ok' | 'data'> = { meta };
    const own = p.plan ? [p.plan.names.cursor, p.plan.names.fields, p.plan.names.where].filter((x): x is string => Boolean(x)) : [];
    const w = p.listFit?.filter ?? null;
    if (isListTool(tool, value) || w) {
      const more = p.signals?.more ?? false;
      const v = listView(tool, args, value, cut, { encode: this.cursorEncoder(ctx, tool, args, p.plan), signals: p.signals, handle: p.handle, own, ...(w ? { filter: pageFilter(w, more) } : {}) });
      extra.page = v.page;
      extra.truncated = v.truncated;
      // contract 2, tool mode: every cut is marked (truncated + one call for the rest), fields that match nothing are named
      const f = p.listFit;
      const marks = f && p.plan ? listMarks({ tool, plan: p.plan, args, fit: f.fit, full: f.full, page: v.page, signals: p.signals, ...(f.agentLimit !== undefined ? { agentLimit: f.agentLimit } : {}), shaping: f.shaping, fields: f.fields }) : null;
      if (marks?.truncated) extra.truncated = marks.truncated;
      // a cut the list fit did not make (no fit: contract 1, a `fields` projection, a value without its list) is marked too
      else if (cut) extra.truncated = clippedView(cut, tool, args, p.plan?.names.fields ?? 'fields', p.handle, { next_cursor: v.page.next_cursor, cursorArg: p.plan?.names.cursor ?? null });
      // the upstream repeated the cursor it was sent: paging ended here, maybe before the end of the list (P5)
      if (p.signals?.repeated && !extra.truncated) extra.truncated = { omitted_bytes: 0, note: REPEATED_CURSOR_NOTE, next: { tool: tool.name, args } };
      const hint = joinHints([...(p.signals?.repeated ? [REPEATED_CURSOR_NOTE] : []), ...(w ? [whereHint(w, more)] : []), ...(marks?.hints ?? []), ...(p.fieldsNote ? [fieldsHint(p.fieldsNote)] : []), v.hint], BUDGET.hintChars);
      if (hint) extra.hint = hint;
    } else {
      if (cut) extra.truncated = clippedView(cut, tool, args, p.plan?.names.fields ?? 'fields', p.handle);
      if (p.fieldsNote) extra.hint = joinHints([fieldsHint(p.fieldsNote)], BUDGET.hintChars);
    }
    const flagged = untrustedPaths(value, looksLikeInjection);
    if (flagged.length) {
      extra.flags = ['instruction_like_text'];
      extra.flagPaths = flagged;
    }
    if (tool.risk.write && decision !== 'dry_run') {
      const id = pathId(tool, args)?.value ?? (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>).id : undefined);
      extra.wrote = wroteLabel ? `${tool.name} → ${wroteLabel}`.slice(0, 120) : `${tool.name} → ${nounOf(tool)}${id !== undefined && id !== null && typeof id !== 'object' ? ` ${String(id).slice(0, 60)}` : ''}`;
    }
    return okDraft(value, extra);
  }

  /**
   * Runs one upstream HTTP call in its own client span under the request's gateway span (§10.5).
   * `trace` = headers to add: the minted `traceparent` when no OTel SDK records (with the SDK, the
   * undici instrumentation injects the client span's context itself).
   */
  private traced<T>(ctx: RunContext, name: string, fn: (trace: Record<string, string>) => Promise<T>): Promise<T> {
    if (!ctx.trace) return fn({});
    const t = ctx.trace;
    return t.upstream(name, (meta) => fn(t.recording ? {} : meta));
  }

  plannedChange(tool: ToolDef, args: Record<string, unknown>, wouldConfirm: boolean, argsHash: string): PlannedChange {
    const method = tool.binding.type === 'http' ? tool.binding.method : tool.binding.type === 'graphql' ? 'POST' : tool.binding.type === 'mcp' ? 'MCP' : 'SCRIPT';
    const path = tool.binding.type === 'http' ? tool.binding.pathTemplate : tool.binding.type === 'graphql' ? `graphql:${tool.binding.operationType}` : tool.binding.type === 'mcp' ? `tools/call:${tool.binding.toolName}` : tool.name;
    return { tool: tool.name, method, path, arguments: args, wouldConfirm, argsHash };
  }

  /**
   * Contract 2, overlay `readBack` (tool mode): reads the write's target with the declared read tool (same required
   * arguments) through the pipeline. Null when not configured, in scripts, or when the read fails.
   */
  private async readBack(ctx: RunContext, tool: ToolDef, args: Record<string, unknown>): Promise<{ label: string; values: Record<string, unknown> } | null> {
    const rb = tool.readBack;
    if (!rb || ctx.contract !== 2 || ctx.via === 'script') return null;
    const r = ctx.bundle.build.tools.find((x) => x.name === rb.tool);
    if (!r || r.risk.write) return null;
    const a: Record<string, unknown> = {};
    for (const k of Array.isArray(r.inputSchema.required) ? (r.inputSchema.required as string[]) : []) {
      if (args[k] === undefined) return null;
      a[k] = args[k];
    }
    const out = await this.invoke(ctx, r.name, a);
    if (!out.ok || !out.value || typeof out.value !== 'object') return null;
    return readBackView(tool, args, out.value, rb.label);
  }

  /** A write plan with the target's human label and current values (overlay readBack, contract 2). */
  private async labelled(ctx: RunContext, tool: ToolDef, args: Record<string, unknown>, p: WritePlan): Promise<WritePlan> {
    const rb = await this.readBack(ctx, tool, args);
    return rb ? { ...p, target: rb.label, before: rb.values } : p;
  }

  /** Contract 2: the prod approval prompt also says what the write does and whether it can be undone. */
  confirmMessageV2(ctx: RunContext, tool: ToolDef, args: Record<string, unknown>): string {
    const p = writePlan(tool, args, ctx.bundle.build.tools);
    return `${this.confirmMessage(ctx, tool, args)}\nEffect: ${p.effect}${p.target ? ` (${p.target})` : ''}\n${p.reversible ? 'Can be undone.' : 'Irreversible.'}`;
  }

  confirmMessage(ctx: RunContext, tool: ToolDef, args: Record<string, unknown>): string {
    const p = this.plannedChange(tool, args, true, '');
    const summary = Object.entries(args)
      .slice(0, 8)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v.slice(0, 60) : JSON.stringify(v)?.slice(0, 60)}`)
      .join(', ');
    return `Allow ${ctx.client.name ?? 'this agent'} to ${tool.title || tool.name} in ${envLabel(ctx)}?\n${p.method} ${p.path}\n${summary}`;
  }

  /** The Admin MCP: the console API in-process, as the user the agent acts for (docs/admin-mcp.md). */
  private async callSystem(ctx: RunContext, tool: ToolDef, specArgs: Record<string, unknown>, signal?: AbortSignal): Promise<UpstreamResponse> {
    const started = this.d.now();
    const req = buildHttpRequest(tool, specArgs, { baseUrl: SYSTEM_BASE, headers: {}, allowedHosts: ['system.invalid'], credentials: { headers: {}, query: {} } }, this.d.version);
    const query: Record<string, string | string[]> = {};
    for (const [k, v] of req.url.searchParams) {
      const prev = query[k];
      query[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
    }
    const p = ctx.principal;
    const res = await this.d.admin!.upstream.handle(
      {
        identity: {
          tenantId: ctx.tenantId,
          userId: principalUserId(p) ?? '',
          principalType: p.type === 'api_key' ? 'api_key' : 'user',
          apiKeyId: p.type === 'api_key' ? p.apiKeyId : null,
          oauthClientId: p.type === 'user' ? p.oauthClientId : null,
          credentialKey: ctx.credentialKey,
          clientName: ctx.client.name,
          clientVersion: ctx.client.version,
          requestId: ctx.requestId,
          toolName: tool.name,
          scopes: ctx.admin?.scopes ?? ['admin:read'],
          ip: ctx.ip ?? null,
          userAgent: ctx.userAgent ?? null,
          serverId: ctx.server.id,
          environmentId: ctx.environment.id,
          taskId: ctx.taskId,
        },
        method: req.method,
        path: req.url.pathname,
        query,
        headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => /^if-match$/i.test(k))),
        body: req.body === undefined ? undefined : JSON.parse(req.body),
      },
      signal,
    );
    // a page the user must open (a secret to enter): URL elicitation where the client supports it, else the link in the result
    if (res.elicit && ctx.approvalLink) {
      ctx.approvalLink.url = res.elicit.url;
      ctx.approvalLink.message = res.elicit.message;
      ctx.approvalLink.title = 'The user must enter a value in Neurouter';
    }
    const json = res.body === undefined ? '' : JSON.stringify(res.body);
    return { status: res.status, body: res.body ?? null, bytes: Buffer.byteLength(json ?? ''), headers: Object.fromEntries(Object.entries(res.headers ?? {}).filter(([k]) => /^(retry-after|etag)$/i.test(k)).map(([k, v]) => [k.toLowerCase(), v])), latencyMs: this.d.now() - started };
  }

  private async callMock(ctx: RunContext, tool: ToolDef, specArgs: Record<string, unknown>, extraQuery: Record<string, string | string[]> = {}, gqlDocument = ''): Promise<UpstreamResponse> {
    // bound to the authenticated request: its tenant, its environment, `env` unless an eval namespace was accepted (G13)
    const ns = { tenantId: ctx.tenantId, environmentId: ctx.environment.id, name: ctx.mockNamespace ?? 'env' };
    const started = this.d.now();
    if (tool.binding.type === 'mcp') {
      // the schema mock of an MCP upstream: generated from the tool's output schema (labeled; not the server's answer)
      const model = ctx.bundle.build.mockModel() as McpMockModel | null;
      const r = mcpMockCall(model && model.kind === 'mcp' ? model : { kind: 'mcp', tools: { [tool.binding.toolName]: {} } }, tool.binding.toolName, specArgs);
      const generated = r.structuredContent ?? { text: r.content.map((c) => c.text).join('\n') };
      // evals spec C6: the attempt's stress-test fault (`silent_cap` on a list tool); no plan: the value as generated
      const value = r.isError || !this.d.mock.mcpResult ? generated : this.d.mock.mcpResult(ns, faultTargets(tool).list, generated);
      return { status: r.isError ? 400 : 200, body: value, bytes: Buffer.byteLength(JSON.stringify(value)), headers: {}, latencyMs: this.d.now() - started };
    }
    let method = 'POST';
    let path = '/graphql';
    let query: Record<string, string | string[]> = {};
    let body: unknown;
    const headers: Record<string, string> = {};
    if (tool.binding.type === 'http') {
      const req = buildHttpRequest(tool, specArgs, { baseUrl: MOCK_BASE, headers: {}, allowedHosts: ['mock.invalid'], credentials: { headers: {}, query: {} }, extraQuery }, this.d.version);
      method = req.method;
      path = req.url.pathname;
      query = {};
      for (const [k, v] of req.url.searchParams) {
        const prev = query[k];
        query[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
      }
      // a form body goes as sent (the mock parses its bracket notation, as a form API does)
      body = req.body === undefined ? undefined : req.headers['content-type'] === 'application/x-www-form-urlencoded' ? req.body : JSON.parse(req.body);
      Object.assign(headers, req.headers);
      // contract 2 follows the mock's next-page tokens, so they must be real ones
      if (ctx.contract === 2) headers[MOCK_PAGING_HEADER] = 'tokens';
    } else if (tool.binding.type === 'graphql') {
      path = tool.binding.endpointPath ?? '/graphql';
      body = { query: gqlDocument || tool.binding.document, variables: graphqlVariables(tool, specArgs) };
    }
    const res = await this.d.mock.handle({ ns, method, path, query, headers, body, mockModel: ctx.bundle.build.mockModel() });
    // a text answer (`text/plain`) reads as a live one does: `{text}` (invoker `parseBody`)
    const isText = typeof res.body === 'string' && !/json/i.test(Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '');
    const resBody = isText ? parseBody(Buffer.from(res.body as string, 'utf8'), 'text/plain') : res.body;
    const json = resBody === undefined ? '' : JSON.stringify(resBody);
    return { status: res.status, body: resBody ?? null, bytes: Buffer.byteLength(json ?? ''), headers: Object.fromEntries(Object.entries(res.headers ?? {}).filter(([k]) => /^(link|retry-after|x-ratelimit-.*)$/i.test(k)).map(([k, v]) => [k.toLowerCase(), v])), latencyMs: this.d.now() - started };
  }
}

/** The base URL the in-process mock is addressed with (Link URLs from the mock resolve against it). */
const MOCK_BASE = 'http://mock.invalid';
/** The base URL Admin MCP requests are built against (only the path and query are used). */
const SYSTEM_BASE = 'http://system.invalid';

/** The default page size of a tool's upstream page-size argument (page/offset arithmetic). */
/** What the success draft needs to mark a fitted list (contract 2, tool mode). */
interface ListFitNotes {
  fit: ListFit;
  full: unknown;
  fields: (FieldsCheck & { fellBack: boolean }) | null;
  /** what `where` kept (null without one) */
  filter: WhereResult | null;
  agentLimit?: number;
  shaping: { maxItems?: number; maxBytes?: number };
}

/** The agent's own `limit` (contract-2 name) on a list call, when it is a positive integer. */
function agentLimitOf(plan: PagingPlan, args: Record<string, unknown>): number | undefined {
  const v = (plan.names.limit ? args[plan.names.limit] : undefined) ?? (plan.size ? args[plan.size.arg] : undefined);
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}

function sizeDefault(tool: ToolDef, plan: PagingPlan): number | undefined {
  if (!plan.size) return undefined;
  const p = (tool.inputSchema.properties as Record<string, { default?: unknown }> | undefined)?.[plan.size.arg];
  return typeof p?.default === 'number' ? p.default : undefined;
}

/** `PROD` for production environments (the confirmation prompts say so loudly), else the environment slug. */
export function envLabel(ctx: Pick<RunContext, 'environment'>): string {
  return ctx.environment.kind === 'prod' ? 'PROD' : `the ${ctx.environment.slug} environment`;
}

function lower(h: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
}

/**
 * A script call against its run's approved plan: each planned `${tool}|${argsHash}` call may run as many times as the
 * dry run planned it; a matching call uses one (synchronously, so concurrent calls cannot share one).
 */
/** The plan entry of a write an approval policy matched (docs/approvals.md). */
function approvalPolicy(o: { message: string; policies: string[]; requirements: Array<{ policy: string }> }): PlannedPolicy {
  return { decision: 'approval', reason: o.message, policies: o.requirements.map((r) => r.policy) };
}

function takeApproved(plan: Map<string, number> | undefined, key: string): 'ok' | 'unplanned' | 'exceeded' {
  const left = plan?.get(key);
  if (left === undefined) return 'unplanned';
  if (left <= 0) return 'exceeded';
  plan!.set(key, left - 1);
  return 'ok';
}

/**
 * The caller's mapped IdP groups and claims for the audit writer (an API key: its owner's). The writer stores only what
 * the organization chose (`auditPrincipalAttrs`, off by default) in `principal_attrs`.
 */
function principalAttrsOf(p: RunContext['principal']): PrincipalAttrsInput | null {
  const a = p.type === 'api_key' ? p.owner : p.type === 'user' && p.customer ? undefined : p;
  if (!a || (!a.groups && !a.claims && !a.groupsUnknown)) return null;
  return { ...(a.groups ? { groups: a.groups } : {}), ...(a.claims ? { claims: a.claims } : {}), ...(a.groupsUnknown ? { groupsUnknown: true } : {}) };
}
