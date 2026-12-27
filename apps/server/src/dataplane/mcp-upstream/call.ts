/**
 * One call of an MCP-upstream tool, from credential to mapped result (docs/mcp-upstreams.md, "Errors"): the
 * pipeline gets either a response it shapes like any other API answer, or the error it reports. Retries here are
 * the ones the spec allows without running a tool twice: after a 401 (the token is refreshed; nothing ran), after
 * an era change (-32022; nothing ran) and, for legacy sessions, once after a 404 on the session (the client).
 */
import type { ErrorCode, McpBinding, ToolDef } from '@neurouter/shared';
import type { AuditDecision, AuditStatus } from '@neurouter/shared';
import type { CredentialResolver } from '../http/credentials.js';
import type { UpstreamResponse } from '../http/invoker.js';
import type { UpstreamAuthDescriptor } from '../../kernel/runtime-config.js';
import { upstreamConnectUrl } from '../../kernel/connect-url.js';
import { bearerChallenge, canonicalResource } from '../../kernel/mcp-upstream/oauth-discovery.js';
import { RPC, type McpWireError } from '../../kernel/mcp-upstream/client.js';
import { upstreamRetryAfterMs } from '../http/upstream-backoff.js';
import type { McpInvoker, McpInvokeOutcome } from './invoker.js';
import { mapMcpResult, mcpErrorText, type McpMappedResult } from './result.js';

/** Hooks into the control side (wired in deps; absent in unit tests that do not need them). */
export interface McpUpstreamHooks {
  /** The upstream refused an owner's token with 401: expire it so the next resolve refreshes it. */
  tokenRejected?: (tenantId: string, environmentId: string, owner: { kind: 'user'; userId: string } | { kind: 'shared' }) => Promise<void>;
  /** Per-user step-up: records the scopes the server asked for; the connect URL, or null over the hourly cap. */
  stepUp?: (tenantId: string, environmentId: string, userId: string, scopes: string[]) => Promise<string | null>;
  /** The server's tools changed under a call (unknown tool, list changed): sync soon (debounced by the hook). */
  syncSoon?: (tenantId: string, environmentId: string, reason: 'unknown_tool' | 'header_mismatch' | 'list_changed') => void;
}

export interface McpCallInput {
  tenantId: string;
  environmentId: string;
  environmentSlug: string;
  url: string;
  allowHttp: boolean;
  auth: UpstreamAuthDescriptor;
  staticHeaders: Record<string, string>;
  tool: ToolDef & { binding: McpBinding };
  args: Record<string, unknown>;
  userId: string | null;
  inbound: { bearer: string; audiences: string[] } | null;
  conversation: string;
  timeoutMs: number;
  maxBytes: number;
  maxConcurrent: number | null;
  signal?: AbortSignal;
  trace: Record<string, string>;
}

export type McpCallOutcome =
  | { kind: 'ok'; upstream: UpstreamResponse; mapped: McpMappedResult; note: string }
  | { kind: 'fail'; decision?: AuditDecision; status: AuditStatus; code: ErrorCode; message: string; detail: Record<string, unknown>; retryAfterMs?: number; upstreamStatus?: number; latencyMs?: number; cancelled?: boolean; step: string };

export async function runMcpCall(
  d: { invoker: McpInvoker; credentials: CredentialResolver; publicUrl: string; version: string; now: () => number; hooks?: McpUpstreamHooks },
  i: McpCallInput,
): Promise<McpCallOutcome> {
  const resource = canonicalResource(i.url);
  const owner = (o: string | undefined): { kind: 'user'; userId: string } | { kind: 'shared' } | null => (o === 'shared' ? { kind: 'shared' } : o?.startsWith('user:') ? { kind: 'user', userId: o.slice(5) } : null);
  for (let attempt = 0; attempt < 2; attempt++) {
    const cred = await d.credentials.resolve(i.auth, { tenantId: i.tenantId, environmentId: i.environmentId, userId: i.userId, inbound: i.inbound, publicUrl: d.publicUrl, resource });
    if (!cred.ok) {
      if (cred.code === 'credential_missing') return { kind: 'fail', status: 'tool_error', code: 'credential_missing', message: `The ${i.environmentSlug} environment has no credential configured.`, detail: { ref: cred.ref }, step: 'credential_missing' };
      return { kind: 'fail', status: 'tool_error', code: 'upstream_auth_required', message: `Connect your account first: ${cred.connectUrl}`, detail: { connectUrl: cred.connectUrl }, step: 'upstream_auth_required' };
    }
    // a query credential (auth.type: query) goes on the request URL only; the era cache and state keep the bare URL
    const headers: Record<string, string> = { 'user-agent': `neurouter/${d.version}`, ...lowerKeys(i.staticHeaders), ...cred.headers };
    const out: McpInvokeOutcome = await d.invoker.call({
      tenantId: i.tenantId,
      environmentId: i.environmentId,
      url: i.url,
      allowHttp: i.allowHttp,
      binding: i.tool.binding,
      args: i.args,
      headers,
      ...(Object.keys(cred.query).length ? { query: cred.query } : {}),
      owner: cred.owner ?? (cred.required ? 'service' : 'anonymous'),
      conversation: i.conversation,
      timeoutMs: i.timeoutMs,
      maxBytes: i.maxBytes,
      maxConcurrent: i.maxConcurrent,
      ...(i.signal ? { signal: i.signal } : {}),
      trace: i.trace,
    });
    if (out.ok) return success(i, out);
    const e = out.error;
    // 401: the token was refused before the tool ran; refresh once (per user and shared tokens), then ask to sign in
    if (e.kind === 'http' && e.detail.status === 401) {
      const o = owner(cred.owner);
      if (attempt === 0 && o && i.auth.type === 'mcp_oauth' && d.hooks?.tokenRejected) {
        await d.hooks.tokenRejected(i.tenantId, i.environmentId, o).catch(() => undefined);
        continue;
      }
      if (i.auth.type === 'mcp_oauth' && i.auth.mode !== 'shared' && i.userId) {
        const url = upstreamConnectUrl(d.publicUrl, i.environmentId, i.auth);
        return { kind: 'fail', status: 'tool_error', code: 'upstream_auth_required', message: `Your sign-in to this MCP server expired or was revoked. Ask the user to reconnect: ${url}`, detail: { connectUrl: url, status: 401 }, upstreamStatus: 401, latencyMs: out.latencyMs, step: '401' };
      }
      return { kind: 'fail', status: 'tool_error', code: 'upstream_auth', message: `The MCP server refused the environment's credential (401) for ${i.tool.name}.`, detail: { status: 401 }, upstreamStatus: 401, latencyMs: out.latencyMs, step: '401' };
    }
    return failure(d, i, out, e);
  }
  return { kind: 'fail', status: 'tool_error', code: 'upstream_auth', message: `The MCP server refused the credential for ${i.tool.name}.`, detail: {}, step: 'auth' };
}

function lowerKeys(h: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
}

function success(i: McpCallInput, out: Extract<McpInvokeOutcome, { ok: true }>): McpCallOutcome {
  const r = out.result;
  if (r.inputRequired) {
    // v1: Neurouter relays no elicitation from an upstream; the agent is told what the server wanted
    const why = r.inputRequired.message ? `: ${r.inputRequired.message.slice(0, 300)}` : '';
    return { kind: 'fail', status: 'tool_error', code: 'upstream_input_required', message: `The MCP server asked for user input that Neurouter does not relay yet${why}`, detail: { message: r.inputRequired.message.slice(0, 300) }, latencyMs: out.latencyMs, step: 'input_required' };
  }
  if (r.isError) {
    const text = mcpErrorText(r);
    return { kind: 'fail', status: 'tool_error', code: 'upstream_tool_error', message: `${i.tool.name} reported an error: ${text.slice(0, 500)}`, detail: { detail: text.slice(0, 1000) }, latencyMs: out.latencyMs, step: 'is_error' };
  }
  const mapped = mapMcpResult(r, i.maxBytes);
  const json = JSON.stringify(mapped.value ?? null);
  const note = `${out.era} ${out.protocolVersion}${out.session ? ` session ${out.session}` : ''}`;
  return { kind: 'ok', upstream: { status: 200, body: mapped.value, bytes: Buffer.byteLength(json), headers: {}, latencyMs: out.latencyMs }, mapped, note };
}

function failure(d: { publicUrl: string; now: () => number; hooks?: McpUpstreamHooks }, i: McpCallInput, out: Extract<McpInvokeOutcome, { ok: false }>, e: McpWireError): McpCallOutcome | Promise<McpCallOutcome> {
  const base = { latencyMs: out.latencyMs, ...(e.detail.status ? { upstreamStatus: e.detail.status } : {}) };
  const name = i.tool.name;
  switch (e.kind) {
    case 'cancelled':
      return { kind: 'fail', status: 'cancelled', code: 'upstream_error', message: 'The call was cancelled.', detail: {}, cancelled: true, step: 'cancelled', ...base };
    case 'timeout':
      return { kind: 'fail', status: 'timeout', code: 'timeout', message: `The MCP server did not answer within ${i.timeoutMs} ms.`, detail: { timeoutMs: i.timeoutMs }, step: 'timeout', ...base };
    case 'too_large':
      return { kind: 'fail', status: 'limit_exceeded', code: 'response_too_large', message: `The MCP server's answer exceeded ${i.maxBytes} bytes.`, detail: { maxBytes: i.maxBytes }, step: 'too_large', ...base };
    case 'blocked':
      return { kind: 'fail', decision: 'denied_policy', status: 'blocked', code: 'policy_denied', message: 'The upstream address is not allowed by the outbound network policy.', detail: { policy: 'ssrf-guard', message: 'blocked address' }, step: 'blocked', ...base };
    case 'redirect':
      return { kind: 'fail', decision: 'denied_policy', status: 'blocked', code: 'policy_denied', message: 'The MCP server redirected to another origin; Neurouter does not follow it.', detail: { policy: 'redirect', message: e.message.slice(0, 200) }, step: 'redirect', ...base };
    case 'transport':
    case 'protocol':
    case 'unsupported':
      return { kind: 'fail', status: 'upstream_error', code: 'upstream_error', message: `The MCP server is unreachable or answered something Neurouter cannot read (${e.kind}): ${e.message.slice(0, 200)}`, detail: { detail: e.message.slice(0, 300) }, step: e.kind, ...base };
    case 'rpc': {
      const code = e.detail.rpc?.code;
      const msg = (e.detail.rpc?.message ?? e.message).slice(0, 300);
      if (code === RPC.INVALID_PARAMS) {
        if (/unknown tool|tool .*not found|no such tool|tool not found/i.test(msg)) {
          d.hooks?.syncSoon?.(i.tenantId, i.environmentId, 'unknown_tool');
          return { kind: 'fail', status: 'tool_error', code: 'upstream_not_found', message: `The MCP server no longer has ${name} (${msg}). Neurouter will check its tools again.`, detail: { detail: msg }, step: 'unknown_tool', ...base };
        }
        return { kind: 'fail', status: 'tool_error', code: 'upstream_validation', message: `The MCP server rejected the arguments: ${msg}`, detail: { detail: msg }, step: 'invalid_params', ...base };
      }
      if (code === RPC.HEADER_MISMATCH) {
        d.hooks?.syncSoon?.(i.tenantId, i.environmentId, 'header_mismatch');
        return { kind: 'fail', status: 'upstream_error', code: 'upstream_error', message: `The MCP server refused the request headers of ${name} (${msg}). Neurouter will check its tools again.`, detail: { detail: msg }, step: 'header_mismatch', ...base };
      }
      return { kind: 'fail', status: 'upstream_error', code: 'upstream_error', message: `The MCP server failed ${name}: ${msg}`, detail: { detail: msg, rpc: code ?? null }, step: `rpc ${code ?? '?'}`, ...base };
    }
    case 'http': {
      const st = e.detail.status ?? 0;
      if (st === 403) return forbidden(d, i, e, base);
      if (st === 429 || st === 503) {
        const retryAfterMs = (e.detail.retryAfter ? upstreamRetryAfterMs(st, { 'retry-after': e.detail.retryAfter }, d.now()) : null) || undefined;
        if (st === 429 || retryAfterMs) return { kind: 'fail', status: 'tool_error', code: 'upstream_rate_limited', message: `The MCP server answered ${st} (rate limited).`, detail: { retryAfterSec: retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 60 }, ...(retryAfterMs ? { retryAfterMs } : {}), step: String(st), ...base };
      }
      if (st === 404) return { kind: 'fail', status: 'tool_error', code: 'upstream_not_found', message: `The MCP endpoint answered 404 for ${name}.`, detail: { status: st }, step: '404', ...base };
      if (st === 400 || st === 422) return { kind: 'fail', status: 'tool_error', code: 'upstream_validation', message: `The MCP server rejected the request (${st}): ${(e.detail.body ?? '').slice(0, 300)}`, detail: { detail: (e.detail.body ?? '').slice(0, 300) }, step: String(st), ...base };
      return { kind: 'fail', status: 'upstream_error', code: 'upstream_error', message: `The MCP server failed with ${st}.`, detail: { detail: `${st} ${(e.detail.body ?? '').slice(0, 200)}` }, step: String(st), ...base };
    }
  }
}

/** 403 `insufficient_scope`: a per-user connection asks the user to grant more (step-up); anything else is refused. */
async function forbidden(d: { publicUrl: string; hooks?: McpUpstreamHooks }, i: McpCallInput, e: McpWireError, base: { latencyMs: number; upstreamStatus?: number }): Promise<McpCallOutcome> {
  const ch = bearerChallenge(e.detail.wwwAuthenticate);
  if (ch?.error === 'insufficient_scope' && i.auth.type === 'mcp_oauth' && i.auth.mode !== 'shared' && i.userId && d.hooks?.stepUp) {
    const scopes = (ch.scope ?? '').split(/\s+/).filter(Boolean);
    const url = await d.hooks.stepUp(i.tenantId, i.environmentId, i.userId, scopes).catch(() => null);
    if (url) return { kind: 'fail', status: 'tool_error', code: 'upstream_auth_required', message: `${i.tool.name} needs more access than the user granted${scopes.length ? ` (${scopes.join(' ')})` : ''}. Ask the user to approve it: ${url}`, detail: { connectUrl: url, scopes: scopes.join(' ') }, step: 'step_up', ...base };
  }
  const why = ch?.error === 'insufficient_scope' ? `the credential lacks the scope${ch.scope ? ` ${ch.scope}` : ''}` : 'access denied';
  return { kind: 'fail', status: 'tool_error', code: 'upstream_auth', message: `The MCP server refused ${i.tool.name} (403: ${why}).`, detail: { status: 403, ...(ch?.scope ? { scopes: ch.scope } : {}) }, step: '403', ...base };
}
