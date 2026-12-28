/**
 * The upstream call of an MCP-upstream tool (docs/mcp-upstreams.md, "What passes through"): `tools/call` on the
 * environment's MCP endpoint in the era the server speaks, with the legacy session of (credential owner,
 * conversation), the `Mcp-Param-*` headers of the tool's `x-mcp-header` arguments, a circuit breaker and the
 * environment's upstream concurrency cap.
 */
import { headerParamHeaders, type HeaderParam } from '@neurouter/compiler';
import type { McpBinding } from '@neurouter/shared';
import type { FetchLike } from '../../kernel/lib/net/safe-fetch.js';
import { callTool, endSession, eraMismatch, legacyInitialize, McpWireError, probe, type LegacySession, type McpConnection, type McpEndpoint, type McpEraInfo, type McpStreamEvent, type ToolCallResult } from '../../kernel/mcp-upstream/client.js';
import { conversationKeyOf, type McpSessionStore, type SessionKey } from '../../kernel/mcp-upstream/sessions.js';
import type { UpstreamStateStore } from '../../kernel/mcp-upstream/state.js';
import { CircuitBreaker } from '../http/circuit-breaker.js';
import { Gate } from '../http/upstream-backoff.js';

export interface McpInvokeInput {
  tenantId: string;
  environmentId: string;
  url: string;
  allowHttp: boolean;
  binding: McpBinding;
  /** upstream-named arguments (after the overlay's renames and defaults are mapped back) */
  args: Record<string, unknown>;
  /** credential, static headers, user agent */
  headers: Record<string, string>;
  /** a query-parameter credential (`auth.type: query`): added to the request URL only, never stored */
  query?: Record<string, string>;
  /** `user:<id>`, `shared`, `service` */
  owner: string;
  /** Neurouter's own conversation (task or session) key */
  conversation: string;
  timeoutMs: number;
  maxBytes: number;
  maxConcurrent?: number | null;
  transport?: 'auto' | 'streamable_http' | 'sse';
  signal?: AbortSignal;
  trace?: { traceparent?: string; tracestate?: string };
  onEvent?: (e: McpStreamEvent) => void;
}

export type McpInvokeOutcome =
  | { ok: true; result: ToolCallResult; latencyMs: number; era: McpEraInfo['era']; protocolVersion: string; session?: 'created' | 'reused' | 'reinitialized' }
  | { ok: false; error: McpWireError; latencyMs: number; era?: McpEraInfo['era'] };

/** How long an era probe is trusted before it is repeated (a failure re-probes sooner). */
const ERA_TTL_MS = 6 * 3_600_000;
/** Progress may extend a call up to this (spec: 10 minutes). */
const MAX_PROGRESS_MS = 10 * 60_000;

export class McpInvoker {
  private readonly eras = new Map<string, { info: McpEraInfo; url: string; at: number }>();
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly gates = new Map<string, Gate>();

  constructor(
    private readonly d: {
      fetchFor: (allowHttp: boolean) => FetchLike;
      sessions: McpSessionStore;
      state: UpstreamStateStore;
      now: () => number;
      clientInfo: { name: string; version: string; websiteUrl?: string };
      onSession?: (event: 'created' | 'reused' | 'reinitialized' | 'expired') => void;
    },
  ) {}

  private endpoint(i: McpInvokeInput): McpEndpoint {
    let url = i.url;
    if (i.query && Object.keys(i.query).length) {
      const u = new URL(i.url);
      for (const [k, v] of Object.entries(i.query)) u.searchParams.set(k, v);
      url = u.toString();
    }
    return {
      url,
      fetch: this.d.fetchFor(i.allowHttp),
      headers: i.headers,
      clientInfo: this.d.clientInfo,
      timeoutMs: i.timeoutMs,
      maxTimeoutMs: Math.max(i.timeoutMs, MAX_PROGRESS_MS),
      maxBytes: i.maxBytes,
      ...(i.signal ? { signal: i.signal } : {}),
      ...(i.trace ? { trace: i.trace } : {}),
      ...(i.onEvent ? { onEvent: i.onEvent } : {}),
    };
  }

  /** The cached era of an environment (memory, then `upstream_state`), or a fresh probe. */
  private async era(i: McpInvokeInput, ep: McpEndpoint, fresh: boolean): Promise<{ info: McpEraInfo; session?: LegacySession }> {
    const hit = this.eras.get(i.environmentId);
    const now = this.d.now();
    if (!fresh && hit && hit.url === i.url && now - hit.at < ERA_TTL_MS) return { info: hit.info };
    if (!fresh && !hit) {
      const st = await this.d.state.get(i.tenantId, i.environmentId);
      if (st.probe && st.probe.url === i.url && now - st.probe.probedAt < ERA_TTL_MS) {
        this.eras.set(i.environmentId, { info: st.probe, url: i.url, at: st.probe.probedAt });
        return { info: st.probe };
      }
    }
    const p = await probe(ep, { transport: i.transport ?? 'auto' });
    this.eras.set(i.environmentId, { info: p.info, url: i.url, at: now });
    await this.d.state.patch(i.tenantId, i.environmentId, { probe: { ...p.info, probedAt: now, url: i.url } }).catch(() => undefined);
    return p;
  }

  /** Forgets the cached era (the next call probes again): a modern error from a legacy server or the reverse. */
  forget(environmentId: string): void {
    this.eras.delete(environmentId);
  }

  private breaker(envId: string): CircuitBreaker {
    let b = this.breakers.get(envId);
    if (!b) this.breakers.set(envId, (b = new CircuitBreaker({ now: this.d.now })));
    return b;
  }

  async call(i: McpInvokeInput): Promise<McpInvokeOutcome> {
    const started = this.d.now();
    let gate: Gate | undefined;
    if (i.maxConcurrent && i.maxConcurrent > 0) {
      gate = this.gates.get(i.environmentId);
      if (!gate) this.gates.set(i.environmentId, (gate = new Gate(i.maxConcurrent)));
      gate.max = i.maxConcurrent;
    }
    let release: (() => void) | undefined;
    try {
      release = gate ? await gate.acquire(i.signal) : undefined;
    } catch {
      return { ok: false, error: new McpWireError('the call was cancelled', 'cancelled', { sent: false }), latencyMs: 0 };
    }
    const breaker = this.breaker(i.environmentId);
    try {
      if (!breaker.tryAcquire()) return { ok: false, error: new McpWireError('the upstream circuit is open after repeated failures', 'transport', { sent: false }), latencyMs: 0 };
      const out = await this.callOnce(i, false).catch(async (e: unknown) => {
        // the cached era is wrong (a server upgraded or downgraded): probe again and retry once; nothing ran
        if (e instanceof McpWireError && e.detail.rpc?.code === -32022) {
          this.forget(i.environmentId);
          return this.callOnce(i, true);
        }
        const hit = this.eras.get(i.environmentId);
        if (hit && eraMismatch(e, hit.info.era)) {
          this.forget(i.environmentId);
          return this.callOnce(i, true);
        }
        throw e;
      });
      breaker.onSuccess();
      return { ...out, latencyMs: this.d.now() - started };
    } catch (e) {
      const err = e instanceof McpWireError ? e : new McpWireError((e as Error).message, 'transport', { sent: true });
      if (err.kind === 'transport' || err.kind === 'timeout' || (err.kind === 'http' && (err.detail.status ?? 0) >= 500)) breaker.onFailure();
      else breaker.onSuccess();
      return { ok: false, error: err, latencyMs: this.d.now() - started, ...(this.eras.get(i.environmentId) ? { era: this.eras.get(i.environmentId)!.info.era } : {}) };
    } finally {
      release?.();
    }
  }

  private async callOnce(i: McpInvokeInput, fresh: boolean): Promise<Omit<Extract<McpInvokeOutcome, { ok: true }>, 'latencyMs'>> {
    const ep = this.endpoint(i);
    const { info, session: probed } = await this.era(i, ep, fresh);
    const paramHeaders = headerParamHeaders(i.binding.headerParams as HeaderParam[] | undefined, i.args);
    if (info.era !== 'legacy') {
      const conn: McpConnection = { info };
      const result = await callTool(ep, conn, i.binding.toolName, i.args, paramHeaders);
      return { ok: true, result, era: info.era, protocolVersion: info.protocolVersion };
    }
    // a session belongs to the server it was opened on: an environment moved to another URL starts new ones
    const key: SessionKey = { tenantId: i.tenantId, environmentId: i.environmentId, ownerKey: i.owner, conversationKey: conversationKeyOf(`${i.url}\n${i.conversation}`) };
    let event: 'created' | 'reused' | 'reinitialized' = 'reused';
    // a session the probe just opened was started without this call's conversation in mind, but with its
    // credential: it becomes this conversation's session
    let pending: LegacySession | undefined = probed;
    const conn: McpConnection = {
      info,
      session: async (freshSession) => {
        if (!freshSession) {
          if (pending) {
            const s = pending;
            pending = undefined;
            await this.d.sessions.put(key, s);
            event = 'created';
            return s;
          }
          const stored = await this.d.sessions.get(key);
          if (stored) return stored;
        }
        const init = await legacyInitialize(ep);
        await this.d.sessions.put(key, init.session!);
        event = freshSession ? 'reinitialized' : 'created';
        return init.session!;
      },
      dropSession: async () => {
        await this.d.sessions.delete(key);
      },
    };
    const result = await callTool(ep, conn, i.binding.toolName, i.args, paramHeaders);
    this.d.onSession?.(result.reinitialized ? 'reinitialized' : event);
    return { ok: true, result, era: info.era, protocolVersion: info.protocolVersion, session: result.reinitialized ? 'reinitialized' : event };
  }

  /** Ends a stored legacy session upstream (expiry, sign-out); best effort. */
  async end(url: string, allowHttp: boolean, headers: Record<string, string>, session: LegacySession): Promise<void> {
    await endSession({ url, fetch: this.d.fetchFor(allowHttp), headers, clientInfo: this.d.clientInfo, timeoutMs: 5000, maxBytes: 64 * 1024 }, session);
  }
}
