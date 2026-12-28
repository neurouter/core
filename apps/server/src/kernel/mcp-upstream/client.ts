/**
 * Neurouter's client for upstream MCP servers (docs/mcp-upstreams.md, "Protocol versions and transports"). Written
 * to the MCP specification pages (read 2026-12-28):
 *
 * - 2026-07-28 streamable HTTP (modern): every request is a stateless POST with `MCP-Protocol-Version`,
 *   `Mcp-Method` (and `Mcp-Name` for tools/call), the `_meta` protocol version, client capabilities and client info;
 *   `server/discover` tells the era; results carry `resultType`; cancelling is closing the response stream.
 * - 2025-11-25, 2025-06-18 and 2025-03-26 streamable HTTP (legacy): `initialize` + `notifications/initialized`,
 *   an optional `Mcp-Session-Id`, `MCP-Protocol-Version` on later requests (not on 2025-03-26), cancelling with
 *   `notifications/cancelled`.
 * - 2024-11-05 HTTP+SSE (deprecated): GET opens a stream whose first `endpoint` event names the POST URL; replies
 *   arrive as `message` events. Neurouter opens one stream per operation, so no replica holds a connection.
 *
 * Stateless by design: the caller keeps the probe result (era, version) and legacy sessions, and passes them in.
 * Every request goes through the caller's `fetch` (safe-fetch: SSRF policy, pinned DNS). Redirects are followed only
 * to the same origin (307/308), so a credential never reaches another host.
 */
import { randomUUID } from 'node:crypto';
import type { FetchLike } from '../lib/net/safe-fetch.js';
import { readSse, SSE_LIMITS, SseLimitError, type SseEvent } from './sse.js';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const SSE_VERSION = '2024-11-05';
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS, SSE_VERSION] as const;

/** Modern error codes (2026-07-28 basic/index): their presence in a 400 body means the server is modern. */
export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  HEADER_MISMATCH: -32020,
  MISSING_CLIENT_CAPABILITY: -32021,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
  /** 2025-11-25 only: URL elicitation required */
  URL_ELICITATION_REQUIRED: -32042,
  /** legacy resource not found (clients still accept it) */
  RESOURCE_NOT_FOUND: -32002,
} as const;
const MODERN_ERRORS = new Set<number>([RPC.HEADER_MISMATCH, RPC.MISSING_CLIENT_CAPABILITY, RPC.UNSUPPORTED_PROTOCOL_VERSION]);

export type McpEra = 'modern' | 'legacy' | 'sse';

export interface McpEraInfo {
  era: McpEra;
  protocolVersion: string;
  transport: 'streamable_http' | 'sse';
  serverInfo: { name: string; title?: string; version?: string; description?: string; websiteUrl?: string } | null;
  capabilities: Record<string, unknown>;
  instructions: string | null;
  /** modern `ttlMs` of the discover result (a lower bound for re-probing) */
  ttlMs?: number;
}

export interface LegacySession {
  /** `Mcp-Session-Id` (null: the server assigned none) */
  id: string | null;
  protocolVersion: string;
  capabilities: Record<string, unknown>;
}

export interface McpEndpoint {
  url: string;
  fetch: FetchLike;
  /** Credential, the environment's static headers and the user agent (never an inbound Neurouter token). */
  headers: Record<string, string>;
  clientInfo: { name: string; version: string; websiteUrl?: string };
  /** Deadline per request (ms). */
  timeoutMs: number;
  /** Progress notifications extend the deadline, up to this (ms; default = timeoutMs). */
  maxTimeoutMs?: number;
  /** Largest response body (ms bytes) a request reads. */
  maxBytes: number;
  signal?: AbortSignal;
  /** W3C trace context, sent as headers and (modern) in `_meta`. */
  trace?: { traceparent?: string; tracestate?: string };
  /** Upstream notifications and server requests seen on a response stream (progress, log messages …). */
  onEvent?: (e: McpStreamEvent) => void;
}

export type McpStreamEvent = { type: 'progress'; progress: number; total?: number; message?: string } | { type: 'log'; level: string; data: string } | { type: 'server_request'; method: string; answered: string };

export type McpWireErrorKind = 'http' | 'rpc' | 'transport' | 'timeout' | 'cancelled' | 'too_large' | 'protocol' | 'redirect' | 'unsupported' | 'blocked';

export class McpWireError extends Error {
  constructor(
    message: string,
    readonly kind: McpWireErrorKind,
    readonly detail: {
      status?: number;
      rpc?: { code: number; message: string; data?: unknown };
      wwwAuthenticate?: string | null;
      retryAfter?: string | null;
      body?: string;
      /** the request reached the server (a write may have run) */
      sent?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'McpWireError';
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `Mcp-Name` / `Mcp-Param-*` value encoding (2026-07-28): plain when safe, else `=?base64?…?=`. */
export function encodeHeaderValue(v: string): string {
  const safe = /^[\x20-\x7e]*$/.test(v) && v === v.trim() && !/^=\?base64\?.*\?=$/i.test(v);
  return safe ? v : `=?base64?${Buffer.from(v, 'utf8').toString('base64')}?=`;
}

/* ------------------------------------------------------------------ one HTTP exchange */

interface Exchange {
  status: number;
  headers: Headers;
  /** the JSON-RPC response to our request (absent for 202 / notifications) */
  response?: Json;
  /** the parsed body when it was not a stream (errors) */
  body?: unknown;
  text?: string;
}

class Deadline {
  readonly controller = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private readonly hardEnd: number;
  timedOut = false;
  constructor(private readonly ms: number, max: number | undefined, outer?: AbortSignal) {
    this.hardEnd = Date.now() + Math.max(ms, max ?? ms);
    this.arm(ms);
    if (outer) {
      if (outer.aborted) this.controller.abort(outer.reason);
      else outer.addEventListener('abort', () => this.controller.abort(outer.reason), { once: true });
    }
  }
  private arm(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.controller.abort(new Error('timeout'));
    }, Math.max(1, ms));
    this.timer.unref?.();
  }
  /** Progress: the deadline moves `ms` ahead again, never past the maximum. */
  extend() {
    const left = this.hardEnd - Date.now();
    if (left > 0) this.arm(Math.min(this.ms, left));
  }
  done() {
    if (this.timer) clearTimeout(this.timer);
  }
}

/** A fetch failure: the outbound network policy refused the address (safe-fetch), or the network failed. */
function fetchFailure(e: unknown, sent: boolean): McpWireError {
  const err = e as { name?: string; message?: string; cause?: { name?: string; message?: string } };
  const msg = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`;
  if (err?.name === 'SsrfError' || err?.cause?.name === 'SsrfError' || /blocked|forbidden address|not allowed/i.test(msg)) return new McpWireError('the upstream address is not allowed by the outbound network policy', 'blocked', { sent: false });
  return new McpWireError(`could not reach the upstream MCP server: ${err?.message ?? String(e)}`, 'transport', { sent });
}

function abortKind(d: Deadline, outer?: AbortSignal): McpWireError {
  if (d.timedOut) return new McpWireError('the upstream MCP server did not answer in time', 'timeout', { sent: true });
  if (outer?.aborted) return new McpWireError('the call was cancelled', 'cancelled', { sent: true });
  return new McpWireError('the request was aborted', 'cancelled', { sent: true });
}

const MAX_REDIRECTS = 3;

/** fetch with same-origin 307/308 redirects only (every hop through the caller's fetch). */
async function fetchSameOrigin(ep: McpEndpoint, url: string, init: RequestInit): Promise<{ res: Response; url: string }> {
  let current = url;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const res = await ep.fetch(current, { ...init, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400 || res.status === 304) return { res, url: current };
    const loc = res.headers.get('location');
    await res.body?.cancel().catch(() => {});
    if (!loc) throw new McpWireError(`the upstream answered ${res.status} without a Location`, 'redirect', { status: res.status });
    const next = new URL(loc, current);
    if (next.origin !== new URL(current).origin) throw new McpWireError(`the upstream redirected to another origin (${next.origin}); refused so the credential is not sent there`, 'redirect', { status: res.status });
    if (res.status !== 307 && res.status !== 308) throw new McpWireError(`the upstream answered ${res.status}; only 307/308 redirects keep the request`, 'redirect', { status: res.status });
    current = next.toString();
  }
  throw new McpWireError('too many redirects', 'redirect');
}

async function readText(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw new McpWireError(`the upstream response is larger than ${max} bytes`, 'too_large', { sent: true });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function rpcErrorOf(body: unknown): { code: number; message: string; data?: unknown } | null {
  const one = Array.isArray(body) ? body.find((m) => isObj(m) && isObj(m.error)) : body;
  if (!isObj(one) || !isObj(one.error) || typeof one.error.code !== 'number') return null;
  return { code: one.error.code, message: typeof one.error.message === 'string' ? one.error.message : '', ...('data' in one.error ? { data: one.error.data } : {}) };
}

/** Answers a server-to-client request seen on a legacy response stream (v1 declares no client capabilities). */
function answerFor(method: string): Json {
  if (method === 'ping') return { result: {} };
  // elicitation is declined: Neurouter does not relay upstream elicitation yet (docs/mcp-upstreams.md)
  if (method === 'elicitation/create') return { result: { action: 'decline' } };
  return { error: { code: RPC.METHOD_NOT_FOUND, message: `${method} is not supported by this client` } };
}

interface PostOptions {
  /** extra request headers (protocol version, session, Mcp-Method …) */
  headers: Record<string, string>;
  /** POST target (HTTP+SSE: the endpoint event's URL) */
  url?: string;
  /** the request id to wait for on a stream (absent: a notification) */
  id?: string | number;
  deadline: Deadline;
  /** reply to server requests on the stream (legacy) */
  reply?: (msg: Json) => Promise<void>;
  /**
   * legacy streamable HTTP: a response stream closed before the response is resumed with GET + `Last-Event-ID`
   * (2025-11-25 "Resumability and Redelivery"); these are the session headers of that GET
   */
  resume?: { headers: Record<string, string> };
}

/** Reconnects of one response stream (each needs an event id from the server). */
const MAX_RESUMES = 10;
/** Longest `retry` delay honoured before a reconnect (the call's deadline still applies). */
const MAX_RETRY_DELAY_MS = 30_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error);
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason as Error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function post(ep: McpEndpoint, message: unknown, o: PostOptions): Promise<Exchange> {
  const headers: Record<string, string> = {
    ...ep.headers,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    ...(ep.trace?.traceparent ? { traceparent: ep.trace.traceparent } : {}),
    ...(ep.trace?.tracestate ? { tracestate: ep.trace.tracestate } : {}),
    ...o.headers,
  };
  let res: Response;
  try {
    ({ res } = await fetchSameOrigin(ep, o.url ?? ep.url, { method: 'POST', headers, body: JSON.stringify(message), signal: o.deadline.controller.signal }));
  } catch (e) {
    if (e instanceof McpWireError) throw e;
    if (o.deadline.controller.signal.aborted) throw abortKind(o.deadline, ep.signal);
    throw fetchFailure(e, false);
  }
  const ct = res.headers.get('content-type') ?? '';
  if (res.status === 202 || res.status === 204) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, headers: res.headers };
  }
  if (res.status >= 200 && res.status < 300 && /text\/event-stream/i.test(ct) && res.body) {
    try {
      const response = await responseFromStream(ep, res.body, o);
      return { status: res.status, headers: res.headers, ...(response ? { response } : {}) };
    } catch (e) {
      if (e instanceof McpWireError) throw e;
      if (o.deadline.controller.signal.aborted) throw abortKind(o.deadline, ep.signal);
      if (e instanceof SseLimitError) throw new McpWireError(`the upstream stream was too large: ${e.message}`, 'too_large', { sent: true });
      throw new McpWireError(`the upstream stream failed: ${(e as Error).message}`, 'transport', { sent: true });
    }
  }
  let text: string;
  try {
    text = await readText(res, res.ok ? ep.maxBytes : 64 * 1024);
  } catch (e) {
    if (e instanceof McpWireError) throw e;
    if (o.deadline.controller.signal.aborted) throw abortKind(o.deadline, ep.signal);
    throw new McpWireError(`the upstream response failed: ${(e as Error).message}`, 'transport', { sent: true });
  }
  const body = parseJson(text);
  if (res.ok && o.id !== undefined) {
    const msgs = Array.isArray(body) ? body : [body];
    const response = msgs.find((m) => isObj(m) && m.id === o.id && ('result' in m || 'error' in m));
    if (!isObj(response)) throw new McpWireError(`the upstream answered ${res.status} without a JSON-RPC response`, 'protocol', { status: res.status, body: text.slice(0, 500), sent: true });
    return { status: res.status, headers: res.headers, response, body, text };
  }
  return { status: res.status, headers: res.headers, body, text };
}

async function responseFromStream(ep: McpEndpoint, stream: ReadableStream<Uint8Array>, o: PostOptions): Promise<Json | undefined> {
  let current = stream;
  let lastId: string | undefined;
  let retryMs = 0;
  const budget = { left: ep.maxBytes };
  const onMeta = (m: { id?: string; retry?: number }) => {
    if (m.id !== undefined) lastId = m.id;
    if (m.retry !== undefined) retryMs = m.retry;
  };
  for (let resumes = 0; ; resumes++) {
    for await (const ev of readSse(current, { ...SSE_LIMITS, budget, onMeta })) {
      const msg = handleEvent(ep, ev, o);
      if (msg === 'continue') continue;
      if (isObj(msg) && 'method' in msg && 'id' in msg) {
        // a server request on the stream (legacy): answer it, then keep reading
        const method = String(msg.method);
        const answer = answerFor(method);
        ep.onEvent?.({ type: 'server_request', method, answered: 'error' in answer ? 'error' : 'declined' });
        await o.reply?.({ jsonrpc: '2.0', id: msg.id, ...answer }).catch(() => {});
        continue;
      }
      if (isObj(msg)) return msg;
    }
    if (o.id === undefined) return undefined;
    // the connection closed before the response: a legacy server that sent an event id lets the client resume
    // (2025-11-25); the request already reached it, so it is never sent again
    if (!o.resume || lastId === undefined || resumes >= MAX_RESUMES) throw new McpWireError('the upstream closed the stream before answering', 'transport', { sent: true });
    await sleep(Math.min(retryMs, MAX_RETRY_DELAY_MS), o.deadline.controller.signal);
    const { res } = await fetchSameOrigin(ep, ep.url, { method: 'GET', headers: { ...ep.headers, ...o.resume.headers, accept: 'text/event-stream', 'last-event-id': lastId }, signal: o.deadline.controller.signal });
    if (!res.ok || !/text\/event-stream/i.test(res.headers.get('content-type') ?? '') || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new McpWireError(`the upstream closed the stream before answering and could not resume it (HTTP ${res.status})`, 'transport', { sent: true, status: res.status });
    }
    current = res.body;
  }
}

/** One SSE event: our response, a server request, or `continue` (notifications, other ids, keep-alives). */
function handleEvent(ep: McpEndpoint, ev: SseEvent, o: PostOptions): Json | 'continue' {
  if (ev.event !== 'message' || !ev.data) return 'continue';
  const parsed = parseJson(ev.data);
  for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isObj(m)) continue;
    if ('method' in m && !('id' in m)) {
      notification(ep, m, o.deadline);
      continue;
    }
    if ('method' in m && 'id' in m) return m;
    if (o.id !== undefined && m.id === o.id && ('result' in m || 'error' in m)) return m;
  }
  return 'continue';
}

function notification(ep: McpEndpoint, m: Json, deadline: Deadline) {
  const p = isObj(m.params) ? m.params : {};
  if (m.method === 'notifications/progress') {
    deadline.extend();
    ep.onEvent?.({ type: 'progress', progress: Number(p.progress ?? 0), ...(typeof p.total === 'number' ? { total: p.total } : {}), ...(typeof p.message === 'string' ? { message: p.message.slice(0, 200) } : {}) });
  } else if (m.method === 'notifications/message') {
    ep.onEvent?.({ type: 'log', level: String(p.level ?? 'info'), data: JSON.stringify(p.data ?? null).slice(0, 1024) });
  }
}

/* ------------------------------------------------------------------ modern era */

function modernMeta(ep: McpEndpoint, version: string): Json {
  return {
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
    'io.modelcontextprotocol/clientInfo': ep.clientInfo,
    ...(ep.trace?.traceparent ? { traceparent: ep.trace.traceparent } : {}),
    ...(ep.trace?.tracestate ? { tracestate: ep.trace.tracestate } : {}),
  };
}

/** `Mcp-Name` source: `params.name` (tools/call, prompts/get) or `params.uri` (resources/read). */
function nameOf(method: string, params: Json): string | null {
  if (method === 'tools/call' || method === 'prompts/get') return typeof params.name === 'string' ? params.name : null;
  if (method === 'resources/read') return typeof params.uri === 'string' ? params.uri : null;
  return null;
}

async function modernRequest(ep: McpEndpoint, version: string, method: string, params: Json, extraHeaders: Record<string, string>, deadline: Deadline): Promise<Exchange> {
  const id = randomUUID();
  const { _meta, ...rest } = params as { _meta?: Json };
  const body = { jsonrpc: '2.0', id, method, params: { ...rest, _meta: { ...(isObj(_meta) ? _meta : {}), ...modernMeta(ep, version) } } };
  const name = nameOf(method, params);
  return post(ep, body, { id, deadline, headers: { 'mcp-protocol-version': version, 'mcp-method': method, ...(name !== null ? { 'mcp-name': encodeHeaderValue(name) } : {}), ...extraHeaders } });
}

/* ------------------------------------------------------------------ errors from an exchange */

function httpError(ex: Exchange, what: string): McpWireError {
  const rpc = rpcErrorOf(ex.body);
  return new McpWireError(rpc ? `${what}: ${rpc.message || `error ${rpc.code}`}` : `${what}: HTTP ${ex.status}`, 'http', {
    status: ex.status,
    ...(rpc ? { rpc } : {}),
    wwwAuthenticate: ex.headers.get('www-authenticate'),
    retryAfter: ex.headers.get('retry-after'),
    body: (ex.text ?? '').slice(0, 1000),
    sent: true,
  });
}

/** A failed POST that means "not this era/transport" (legacy fallback): 400/404/405 and other 4xx but auth, timeouts and rate limits. */
function isFallbackStatus(s: number): boolean {
  return s >= 400 && s < 500 && s !== 401 && s !== 403 && s !== 408 && s !== 429;
}

/* ------------------------------------------------------------------ probe */

export interface ProbeResult {
  info: McpEraInfo;
  /** legacy: the session `initialize` opened (end it with `endSession` when not kept) */
  session?: LegacySession;
}

/**
 * Finds the era (MCP 2026-07-28 basic/versioning, "dual-era" clients): a modern `server/discover` first; a 400 (or
 * another fallback status) whose body is not a recognized modern error means a legacy server, so `initialize`
 * follows; if that POST also fails the same way, the deprecated HTTP+SSE transport is tried. 401/403 are thrown
 * (the caller reads the auth challenge).
 */
export async function probe(ep: McpEndpoint, opts: { transport?: 'auto' | 'streamable_http' | 'sse' } = {}): Promise<ProbeResult> {
  if (opts.transport === 'sse') return sseProbe(ep);
  const d = new Deadline(ep.timeoutMs, undefined, ep.signal);
  try {
    let version: string = MODERN_VERSION;
    for (let attempt = 0; attempt < 2; attempt++) {
      const ex = await modernRequest(ep, version, 'server/discover', {}, {}, d);
      if (ex.response) {
        const err = rpcErrorOf(ex.response);
        if (!err) return { info: discoverInfo(ex.response.result, version) };
        if (err.code === RPC.UNSUPPORTED_PROTOCOL_VERSION) {
          const supported = isObj(err.data) && Array.isArray(err.data.supported) ? (err.data.supported as unknown[]).map(String) : [];
          if (supported.includes(MODERN_VERSION) && version !== MODERN_VERSION) {
            version = MODERN_VERSION;
            continue;
          }
          break; // only legacy versions in common: initialize
        }
        if (MODERN_ERRORS.has(err.code)) throw new McpWireError(`the server refused discovery: ${err.message}`, 'rpc', { rpc: err, sent: true });
        break; // a 200 with another error (e.g. method not found from a stateless legacy server): legacy
      }
      if (ex.status === 401 || ex.status === 403) throw httpError(ex, 'the upstream MCP server needs authorization');
      const err = rpcErrorOf(ex.body);
      if (err && err.code === RPC.UNSUPPORTED_PROTOCOL_VERSION) {
        const supported = isObj(err.data) && Array.isArray(err.data.supported) ? (err.data.supported as unknown[]).map(String) : [];
        if (supported.includes(MODERN_VERSION) && attempt === 0) continue;
        break;
      }
      if (err && MODERN_ERRORS.has(err.code)) throw httpError(ex, 'the upstream MCP server refused discovery');
      if (isFallbackStatus(ex.status)) break;
      throw httpError(ex, 'the upstream MCP server failed');
    }
  } finally {
    d.done();
  }
  if (opts.transport !== 'streamable_http') {
    try {
      return await legacyInitialize(ep);
    } catch (e) {
      if (e instanceof McpWireError && e.kind === 'http' && e.detail.status !== undefined && isFallbackStatus(e.detail.status)) return sseProbe(ep);
      throw e;
    }
  }
  return legacyInitialize(ep);
}

function discoverInfo(result: unknown, version: string): McpEraInfo {
  const r = isObj(result) ? result : {};
  if (r.resultType !== undefined && r.resultType !== 'complete') throw new McpWireError(`unexpected discover resultType ${JSON.stringify(r.resultType)}`, 'protocol');
  const meta = isObj(r._meta) ? r._meta : {};
  const si = isObj(meta['io.modelcontextprotocol/serverInfo']) ? (meta['io.modelcontextprotocol/serverInfo'] as Json) : isObj(r.serverInfo) ? r.serverInfo : null;
  return {
    era: 'modern',
    protocolVersion: version,
    transport: 'streamable_http',
    serverInfo: serverInfoOf(si),
    capabilities: isObj(r.capabilities) ? r.capabilities : {},
    instructions: typeof r.instructions === 'string' ? r.instructions : null,
    ...(typeof r.ttlMs === 'number' ? { ttlMs: r.ttlMs } : {}),
  };
}

function serverInfoOf(si: unknown): McpEraInfo['serverInfo'] {
  if (!isObj(si)) return null;
  const s = (k: string) => (typeof si[k] === 'string' ? (si[k] as string).slice(0, 200) : undefined);
  return { name: s('name') ?? '', ...(s('title') ? { title: s('title') } : {}), ...(s('version') ? { version: s('version') } : {}), ...(s('description') ? { description: s('description') } : {}), ...(s('websiteUrl') ? { websiteUrl: s('websiteUrl') } : {}) };
}

/* ------------------------------------------------------------------ legacy era */

function legacyHeaders(session: LegacySession | null): Record<string, string> {
  if (!session) return {};
  return {
    ...(session.protocolVersion !== '2025-03-26' ? { 'mcp-protocol-version': session.protocolVersion } : {}),
    ...(session.id ? { 'mcp-session-id': session.id } : {}),
  };
}

/** `initialize` (offering 2025-11-25; accepting 2025-06-18 and 2025-03-26 too) and `notifications/initialized`. */
export async function legacyInitialize(ep: McpEndpoint): Promise<ProbeResult> {
  const d = new Deadline(ep.timeoutMs, undefined, ep.signal);
  try {
    const id = randomUUID();
    const ex = await post(ep, { jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: LEGACY_VERSIONS[0], capabilities: {}, clientInfo: ep.clientInfo } }, { id, deadline: d, headers: {} });
    if (!ex.response) throw httpError(ex, 'the upstream MCP server refused initialize');
    const err = rpcErrorOf(ex.response);
    if (err) throw new McpWireError(`the upstream MCP server refused initialize: ${err.message}`, 'rpc', { rpc: err, sent: true });
    const r = isObj(ex.response.result) ? ex.response.result : {};
    const version = String(r.protocolVersion ?? '');
    if (!(LEGACY_VERSIONS as readonly string[]).includes(version)) throw new McpWireError(`the upstream MCP server speaks protocol ${version || '(none)'}, which Neurouter does not support`, 'unsupported', { sent: true });
    const sid = ex.headers.get('mcp-session-id');
    if (sid !== null && !/^[\x21-\x7e]+$/.test(sid)) throw new McpWireError('the upstream sent an invalid Mcp-Session-Id', 'protocol');
    const session: LegacySession = { id: sid, protocolVersion: version, capabilities: isObj(r.capabilities) ? r.capabilities : {} };
    const n = await post(ep, { jsonrpc: '2.0', method: 'notifications/initialized' }, { deadline: d, headers: legacyHeaders(session) });
    if (n.status >= 400) throw httpError(n, 'the upstream MCP server refused notifications/initialized');
    return {
      info: { era: 'legacy', protocolVersion: version, transport: 'streamable_http', serverInfo: serverInfoOf(r.serverInfo), capabilities: session.capabilities, instructions: typeof r.instructions === 'string' ? r.instructions : null },
      session,
    };
  } finally {
    d.done();
  }
}

/** Ends a legacy session (best effort; a server may answer 405). */
export async function endSession(ep: McpEndpoint, session: LegacySession): Promise<void> {
  if (!session.id) return;
  try {
    const res = await ep.fetch(ep.url, { method: 'DELETE', headers: { ...ep.headers, ...legacyHeaders(session) }, redirect: 'manual', signal: AbortSignal.timeout(Math.min(ep.timeoutMs, 5000)) });
    await res.body?.cancel().catch(() => {});
  } catch {
    // best effort
  }
}

/** A legacy request that also answers server requests on its stream and cancels with `notifications/cancelled`. */
async function legacyRequest(ep: McpEndpoint, session: LegacySession, method: string, params: Json, extraHeaders: Record<string, string>, deadline: Deadline): Promise<Exchange> {
  const id = randomUUID();
  const headers = { ...legacyHeaders(session), ...extraHeaders };
  const reply = async (msg: Json) => {
    await post(ep, msg, { deadline: new Deadline(5000, undefined), headers: legacyHeaders(session) }).catch(() => undefined);
  };
  const onAbort = () => {
    // disconnecting is not cancelling in the legacy era: say so (best effort, after the abort)
    void post(ep, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: deadline.timedOut ? 'timeout' : 'cancelled' } }, { deadline: new Deadline(5000, undefined), headers: legacyHeaders(session) }).catch(() => undefined);
  };
  deadline.controller.signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await post(ep, { jsonrpc: '2.0', id, method, params: { ...params, _meta: { ...(isObj(params._meta) ? params._meta : {}), progressToken: id } } }, { id, deadline, headers, reply, resume: { headers: legacyHeaders(session) } });
  } finally {
    deadline.controller.signal.removeEventListener('abort', onAbort);
  }
}

/* ------------------------------------------------------------------ HTTP+SSE (2024-11-05) */

interface SseChannel {
  postUrl: string;
  next: (id: string | number, deadline: Deadline) => Promise<Json>;
  close: () => void;
}

/** Opens the stream and waits for the `endpoint` event (the POST URL; must stay on the same origin). */
async function openSse(ep: McpEndpoint, deadline: Deadline): Promise<SseChannel> {
  let res: Response;
  try {
    ({ res } = await fetchSameOrigin(ep, ep.url, { method: 'GET', headers: { ...ep.headers, accept: 'text/event-stream' }, signal: deadline.controller.signal }));
  } catch (e) {
    if (e instanceof McpWireError) throw e;
    if (deadline.controller.signal.aborted) throw abortKind(deadline, ep.signal);
    throw fetchFailure(e, false);
  }
  if (!res.ok || !/text\/event-stream/i.test(res.headers.get('content-type') ?? '') || !res.body) {
    const text = await readText(res, 64 * 1024).catch(() => '');
    throw httpError({ status: res.status, headers: res.headers, body: parseJson(text), text }, res.ok ? 'the upstream did not open an event stream' : 'the upstream MCP server refused the event stream');
  }
  const events = readSse(res.body, { ...SSE_LIMITS, maxTotalBytes: Math.max(ep.maxBytes, 1024 * 1024) });
  const first = await events.next();
  if (first.done || first.value.event !== 'endpoint') throw new McpWireError('the upstream event stream did not start with an endpoint event', 'protocol');
  const postUrl = new URL(first.value.data.trim(), ep.url);
  if (postUrl.origin !== new URL(ep.url).origin) throw new McpWireError(`the upstream endpoint event names another origin (${postUrl.origin}); refused`, 'protocol');
  const pending: Json[] = [];
  return {
    postUrl: postUrl.toString(),
    next: async (id, d) => {
      const o: PostOptions = { id, deadline: d, headers: {} };
      for (;;) {
        const hit = pending.findIndex((m) => m.id === id);
        if (hit >= 0) return pending.splice(hit, 1)[0]!;
        const r = await events.next();
        if (r.done) throw new McpWireError('the upstream closed the event stream before answering', 'transport', { sent: true });
        const msg = handleEvent(ep, r.value, o);
        if (msg === 'continue') continue;
        if ('method' in msg && 'id' in msg) {
          const answer = answerFor(String(msg.method));
          await post(ep, { jsonrpc: '2.0', id: msg.id, ...answer }, { url: postUrl.toString(), deadline: new Deadline(5000, undefined), headers: {} }).catch(() => undefined);
          continue;
        }
        if (msg.id === id) return msg;
        pending.push(msg);
      }
    },
    close: () => {
      void events.return(undefined);
      deadline.controller.abort();
    },
  };
}

async function sseSend(ep: McpEndpoint, ch: SseChannel, method: string, params: Json | undefined, d: Deadline): Promise<Json | null> {
  const id = params === undefined && method.startsWith('notifications/') ? undefined : randomUUID();
  const ex = await post(ep, { jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, ...(params ? { params } : {}) }, { url: ch.postUrl, deadline: d, headers: {} });
  if (ex.status >= 400) throw httpError(ex, `the upstream refused ${method}`);
  if (id === undefined) return null;
  // the reply arrives on the event stream (a server may also answer the POST directly)
  if (ex.response) return ex.response;
  return ch.next(id, d);
}

/** One HTTP+SSE session: open, initialize (2024-11-05), run `work`, close. */
async function withSse<T>(ep: McpEndpoint, work: (send: (method: string, params?: Json) => Promise<Json>, info: McpEraInfo) => Promise<T>): Promise<T> {
  const streamDeadline = new Deadline(Math.max(ep.timeoutMs, ep.maxTimeoutMs ?? 0) + 5000, undefined, ep.signal);
  const ch = await openSse(ep, streamDeadline);
  try {
    const d = new Deadline(ep.timeoutMs, ep.maxTimeoutMs, ep.signal);
    try {
      const init = await sseSend(ep, ch, 'initialize', { protocolVersion: SSE_VERSION, capabilities: {}, clientInfo: ep.clientInfo }, d);
      const err = rpcErrorOf(init);
      if (err) throw new McpWireError(`the upstream refused initialize: ${err.message}`, 'rpc', { rpc: err });
      const r = isObj(init?.result) ? init.result : {};
      const version = String(r.protocolVersion ?? SSE_VERSION);
      if (version !== SSE_VERSION && !(LEGACY_VERSIONS as readonly string[]).includes(version)) throw new McpWireError(`the upstream speaks protocol ${version}, which Neurouter does not support`, 'unsupported');
      await sseSend(ep, ch, 'notifications/initialized', undefined, d);
      const info: McpEraInfo = { era: 'sse', protocolVersion: version, transport: 'sse', serverInfo: serverInfoOf(r.serverInfo), capabilities: isObj(r.capabilities) ? r.capabilities : {}, instructions: typeof r.instructions === 'string' ? r.instructions : null };
      return await work(async (method, params) => {
        const res = await sseSend(ep, ch, method, params ?? {}, d);
        return res ?? {};
      }, info);
    } finally {
      d.done();
    }
  } finally {
    ch.close();
    streamDeadline.done();
  }
}

async function sseProbe(ep: McpEndpoint): Promise<ProbeResult> {
  return withSse(ep, async (_send, info) => ({ info }));
}

/* ------------------------------------------------------------------ operations */

/** What a request needs to reach the server in its era (legacy: a session provider). */
export interface McpConnection {
  info: McpEraInfo;
  /** legacy era: the session to use, created on demand; `fresh` after a 404 for an ended session */
  session?: (fresh: boolean) => Promise<LegacySession>;
  /** legacy era: forget a session the server ended (404) */
  dropSession?: () => Promise<void>;
}

export interface RpcOutcome {
  result: Json;
  /** a legacy session was re-initialized after a 404 */
  reinitialized?: boolean;
}

/**
 * One request in the connection's era. Legacy: a 404 for a request that carried a session id means the session
 * ended, so a new one is started and the request is sent once more (the server did not process it).
 */
export async function rpc(ep: McpEndpoint, conn: McpConnection, method: string, params: Json, extraHeaders: Record<string, string> = {}): Promise<RpcOutcome> {
  if (conn.info.era === 'sse') {
    return withSse(ep, async (send) => {
      const res = await send(method, params);
      const err = rpcErrorOf(res);
      if (err) throw new McpWireError(err.message || `error ${err.code}`, 'rpc', { rpc: err, sent: true });
      return { result: isObj(res.result) ? res.result : {} };
    });
  }
  const d = new Deadline(ep.timeoutMs, ep.maxTimeoutMs, ep.signal);
  try {
    let reinitialized = false;
    for (let attempt = 0; ; attempt++) {
      let ex: Exchange;
      let sentSession = false;
      if (conn.info.era === 'modern') ex = await modernRequest(ep, conn.info.protocolVersion, method, params, extraHeaders, d);
      else {
        const session = await conn.session!(attempt > 0);
        sentSession = !!session.id;
        ex = await legacyRequest(ep, session, method, params, extraHeaders, d);
      }
      if (ex.status === 404 && sentSession && attempt === 0) {
        await conn.dropSession?.();
        reinitialized = true;
        continue;
      }
      if (!ex.response) throw httpError(ex, `the upstream MCP server answered ${method} with HTTP ${ex.status}`);
      const err = rpcErrorOf(ex.response);
      if (err) throw new McpWireError(err.message || `error ${err.code}`, 'rpc', { rpc: err, status: ex.status, sent: true });
      return { result: isObj(ex.response.result) ? ex.response.result : {}, ...(reinitialized ? { reinitialized } : {}) };
    }
  } catch (e) {
    if (e instanceof McpWireError) throw e;
    if (d.controller.signal.aborted) throw abortKind(d, ep.signal);
    throw new McpWireError((e as Error).message, 'transport', { sent: true });
  } finally {
    d.done();
  }
}

export const LIST_LIMITS = { maxPages: 50, maxTools: 2000, maxBytes: 16 * 1024 * 1024, timeoutMs: 30_000 } as const;

/** Lists every tool (`tools/list` with cursors), within the page, tool, size and time limits. */
export async function listTools(ep: McpEndpoint, conn: McpConnection, limits: { maxPages: number; maxTools: number; maxBytes: number; timeoutMs: number } = LIST_LIMITS): Promise<unknown[]> {
  const started = Date.now();
  const tools: unknown[] = [];
  let bytes = 0;
  let cursor: string | undefined;
  const run = async (send: (params: Json) => Promise<Json>) => {
    for (let page = 0; ; page++) {
      if (page >= limits.maxPages) throw new McpWireError(`the tool list has more than ${limits.maxPages} pages`, 'too_large');
      if (Date.now() - started > limits.timeoutMs) throw new McpWireError(`listing tools took longer than ${limits.timeoutMs / 1000} s`, 'timeout');
      const result = await send(cursor ? { cursor } : {});
      if (result.resultType !== undefined && result.resultType !== 'complete') throw new McpWireError(`tools/list answered resultType ${JSON.stringify(result.resultType)}`, 'protocol');
      const list = Array.isArray(result.tools) ? result.tools : [];
      bytes += JSON.stringify(list).length;
      if (bytes > limits.maxBytes) throw new McpWireError(`the tool list is larger than ${limits.maxBytes} bytes`, 'too_large');
      tools.push(...list);
      if (tools.length > limits.maxTools) throw new McpWireError(`the server lists more than ${limits.maxTools} tools`, 'too_large');
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) return;
    }
  };
  if (conn.info.era === 'sse') {
    await withSse({ ...ep, timeoutMs: limits.timeoutMs }, async (send) => {
      await run(async (params) => {
        const res = await send('tools/list', params);
        const err = rpcErrorOf(res);
        if (err) throw new McpWireError(err.message, 'rpc', { rpc: err });
        return isObj(res.result) ? res.result : {};
      });
    });
    return tools;
  }
  await run(async (params) => (await rpc(ep, conn, 'tools/list', params)).result);
  return tools;
}

export interface ToolCallResult {
  content: unknown[];
  structuredContent?: unknown;
  isError: boolean;
  /** MRTR `input_required` that Neurouter cannot fulfil (v1 relays no elicitation) */
  inputRequired?: { message: string; url?: string };
  reinitialized?: boolean;
}

/**
 * `tools/call`. A modern `input_required` result with only `requestState` is retried once (the server may just be
 * shedding load); with input requests it is reported, since v1 relays no elicitation.
 */
export async function callTool(ep: McpEndpoint, conn: McpConnection, name: string, args: Record<string, unknown>, paramHeaders: Record<string, string> = {}): Promise<ToolCallResult> {
  let params: Json = { name, arguments: args };
  for (let round = 0; round < 2; round++) {
    const out = await rpc(ep, conn, 'tools/call', params, paramHeaders);
    const r = out.result;
    const rt = r.resultType;
    if (rt === 'input_required') {
      const requests = isObj(r.inputRequests) ? Object.values(r.inputRequests) : [];
      if (!requests.length && typeof r.requestState === 'string' && round === 0) {
        params = { name, arguments: args, requestState: r.requestState };
        continue;
      }
      return { content: [], isError: true, inputRequired: describeInputRequest(requests[0]) };
    }
    if (rt !== undefined && rt !== 'complete') throw new McpWireError(`tools/call answered an unknown resultType ${JSON.stringify(rt)}`, 'protocol', { sent: true });
    return { content: Array.isArray(r.content) ? r.content : [], ...('structuredContent' in r ? { structuredContent: r.structuredContent } : {}), isError: r.isError === true, ...(out.reinitialized ? { reinitialized: true } : {}) };
  }
  return { content: [], isError: true, inputRequired: { message: 'the server kept asking for more input' } };
}

function describeInputRequest(req: unknown): { message: string; url?: string } {
  if (!isObj(req)) return { message: 'the server asked for more input' };
  const p = isObj(req.params) ? req.params : req;
  const message = typeof p.message === 'string' ? p.message.slice(0, 500) : 'the server asked for more input';
  const url = typeof p.url === 'string' && /^https:\/\//i.test(p.url) ? p.url.slice(0, 2000) : undefined;
  return { message, ...(url ? { url } : {}) };
}

/** True when the error says the cached era is wrong (probe again). */
export function eraMismatch(e: unknown, era: McpEra): boolean {
  if (!(e instanceof McpWireError)) return false;
  const code = e.detail.rpc?.code;
  if (era === 'modern') return e.kind === 'http' && e.detail.status !== undefined && isFallbackStatus(e.detail.status) && (code === undefined || !MODERN_ERRORS.has(code)) && e.detail.status !== 404;
  return code !== undefined && MODERN_ERRORS.has(code);
}
