import type { Duplex } from 'node:stream';
import WebSocket, { createWebSocketStream } from 'ws';
import { SocketExecutor } from './client.js';
import type { HelloAckFrame } from './frames.js';
import { silentLogger } from './logger.js';
import { MAX_WS_MESSAGE_BYTES } from './server.js';
import type { ExecLogger, Executor, ExecutorHealth, ExecutorIdentity, HostBridge, RunRequest, RunResult } from './types.js';

/** Where a bearer token for the WebSocket upgrade comes from (e.g. Google ID tokens for Cloud Run IAM). */
export interface BearerTokenSource {
  token(): Promise<string>;
  /** Forget a cached token (the executor's front door refused it). */
  invalidate(): void;
}

export interface WebSocketExecutorOptions {
  /** `ws://host:port/` or `wss://host/`. */
  url: string;
  /** Shared secret sent in the protocol's `hello` frame (always required, also behind IAM). */
  token: string;
  /** Sent as `Authorization: Bearer …` on the upgrade request (see `GcpIdTokenSource`). */
  bearer?: BearerTokenSource;
  /** How long a run or a health check waits for a connection, including a cold start of the executor (default 30 s). */
  connectTimeoutMs?: number;
  /** Close the connection after this long with no run in flight, so a scale-to-zero executor can stop (default 60 s; 0 = never). */
  idleCloseMs?: number;
  /** Replace a connection older than this (default 50 min: below the usual 60 min request timeout of HTTP platforms). */
  maxConnectionAgeMs?: number;
  /** How long `health()` waits for a connection it had to open (default 5 s). */
  healthWaitMs?: number;
  pingIntervalMs?: number;
  logger?: ExecLogger;
  expectedMontySha256?: string;
}

interface Conn {
  exec: SocketExecutor;
  openedAt: number;
  inflight: number;
  idle: NodeJS.Timeout | null;
}

/**
 * Client of an executor behind a WebSocket endpoint (`NEUROUTER_EXECUTOR_URL=ws(s)://…`). The frame protocol is the
 * same as over a socket: one connection per server process, runs multiplexed by `runId`, each `call` checked against
 * its run's capability. Connections open on demand and close when idle, so an executor that scales to zero can. A
 * connection past `maxConnectionAgeMs` takes no new runs: the next run opens a fresh one, and the old one closes
 * once its runs finish. A dropped connection fails its in-flight runs (`crashed`); the next run reconnects.
 */
export class WebSocketExecutor implements Executor {
  readonly kind = 'websocket' as const;
  private active: Conn | null = null;
  private readonly draining = new Set<Conn>();
  private lastAck: HelloAckFrame | null = null;
  private lastError: string | null = null;
  private probing: Promise<void> | null = null;
  private closed = false;
  private readonly log: ExecLogger;

  constructor(private readonly opts: WebSocketExecutorOptions) {
    const u = new URL(opts.url);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new Error(`invalid executor URL ${opts.url} (expected ws:// or wss://)`);
    this.log = opts.logger ?? silentLogger;
  }

  private get connectTimeoutMs(): number {
    return this.opts.connectTimeoutMs ?? 30_000;
  }

  /** Open connections (the active one and any still draining). */
  get connections(): number {
    return (this.active ? 1 : 0) + this.draining.size;
  }

  private async dial(conn: Conn): Promise<Duplex> {
    const headers: Record<string, string> = {};
    if (this.opts.bearer) headers.authorization = `Bearer ${await this.opts.bearer.token()}`;
    const ws = new WebSocket(this.opts.url, { headers, perMessageDeflate: false, maxPayload: MAX_WS_MESSAGE_BYTES, handshakeTimeout: this.connectTimeoutMs });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        ws.off('error', reject);
        resolve();
      });
      ws.once('error', reject);
      ws.once('unexpected-response', (req, res) => {
        if (res.statusCode === 401 || res.statusCode === 403) this.opts.bearer?.invalidate();
        res.resume();
        req.destroy();
        reject(new Error(`executor answered HTTP ${res.statusCode ?? '?'} to the WebSocket upgrade`));
      });
    });
    conn.openedAt = Date.now();
    return createWebSocketStream(ws);
  }

  private newConn(): Conn {
    const conn: Conn = { exec: null as unknown as SocketExecutor, openedAt: Date.now(), inflight: 0, idle: null };
    conn.exec = new SocketExecutor({
      dial: () => this.dial(conn),
      token: this.opts.token,
      connectTimeoutMs: this.connectTimeoutMs,
      ...(this.opts.pingIntervalMs !== undefined ? { pingIntervalMs: this.opts.pingIntervalMs } : {}),
      logger: this.log,
      ...(this.opts.expectedMontySha256 ? { expectedMontySha256: this.opts.expectedMontySha256 } : {}),
    });
    return conn;
  }

  /** The connection new runs go to; retires one past its maximum age. */
  private current(): Conn {
    const a = this.active;
    if (a && a.exec.connected && Date.now() - a.openedAt > (this.opts.maxConnectionAgeMs ?? 50 * 60_000)) {
      this.active = null;
      if (a.inflight === 0) void this.closeConn(a);
      else this.draining.add(a);
    }
    this.active ??= this.newConn();
    return this.active;
  }

  private async closeConn(conn: Conn): Promise<void> {
    if (conn.idle) clearTimeout(conn.idle);
    conn.idle = null;
    this.draining.delete(conn);
    if (this.active === conn) this.active = null;
    await conn.exec.close();
  }

  /** After a run or a probe: remember the executor's answer, and close the connection once it is idle. */
  private settle(conn: Conn): void {
    if (conn.exec.connected) {
      this.lastAck = conn.exec.helloAck ?? this.lastAck;
      this.lastError = null;
    }
    if (conn.inflight > 0) return;
    if (this.draining.has(conn)) return void this.closeConn(conn);
    const idleMs = this.opts.idleCloseMs ?? 60_000;
    if (idleMs <= 0 || this.active !== conn) return;
    if (conn.idle) clearTimeout(conn.idle);
    conn.idle = setTimeout(() => {
      if (conn.inflight === 0 && this.active === conn) void this.closeConn(conn);
    }, idleMs);
    conn.idle.unref();
  }

  async run(req: RunRequest, host: HostBridge, signal: AbortSignal): Promise<RunResult> {
    if (this.closed) return { status: 'crashed', valueBytes: 0, error: { type: 'executor_unavailable', message: 'executor client closed' }, stats: { wallMs: 0, suspensions: 0, toolCalls: 0 }, stdout: '' };
    const conn = this.current();
    conn.inflight++;
    if (conn.idle) clearTimeout(conn.idle);
    conn.idle = null;
    try {
      const r = await conn.exec.run(req, host, signal);
      if (r.status === 'crashed' && (r.error?.type === 'executor_unavailable' || r.error?.type === 'executor_disconnected')) this.lastError = r.error.message;
      return r;
    } finally {
      conn.inflight--;
      this.settle(conn);
    }
  }

  /** Connects once in the background (deduplicated); the result shows in the next `health()`. */
  private probe(): Promise<void> {
    this.probing ??= (async () => {
      const conn = this.current();
      try {
        await conn.exec.connect(this.connectTimeoutMs);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      } finally {
        this.settle(conn);
      }
    })().finally(() => (this.probing = null));
    return this.probing;
  }

  /**
   * Healthy while connected, or when the last connection succeeded and nothing failed since: an idle client does not
   * wake the executor just to check it. Otherwise (never connected, or a run could not connect) it connects, waiting
   * up to `healthWaitMs` for the answer (a cold executor may take longer: the connection goes on in the background and
   * the next check sees it).
   */
  async health(): Promise<ExecutorHealth> {
    const h = this.snapshot();
    if (h.ok || this.closed) return h;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.probe(), new Promise<void>((r) => (timer = setTimeout(r, this.opts.healthWaitMs ?? 5000)))]);
    clearTimeout(timer);
    return this.snapshot();
  }

  private snapshot(): ExecutorHealth {
    const busy = (this.active?.inflight ?? 0) + [...this.draining].reduce((n, c) => n + c.inflight, 0);
    const a = this.active;
    const ack = (a?.exec.connected ? a.exec.helloAck : null) ?? this.lastAck;
    if (ack?.unavailable && (a?.exec.connected || this.lastError === null)) return { ok: false, montyVersion: ack.montyVersion, poolSize: 0, busy, detail: `executor refuses scripts: ${ack.unavailable}` };
    const net = ack?.workerNetwork ? { workerNetwork: ack.workerNetwork } : {};
    if (a?.exec.connected) return { ok: true, montyVersion: ack?.montyVersion ?? 'unknown', poolSize: ack?.poolMax ?? 0, busy, detail: 'connected', ...net };
    if (this.lastAck && this.lastError === null) return { ok: true, montyVersion: this.lastAck.montyVersion, poolSize: this.lastAck.poolMax, busy, detail: 'idle (connects on demand)', ...net };
    return { ok: false, montyVersion: this.lastAck?.montyVersion ?? 'unknown', poolSize: this.lastAck?.poolMax ?? 0, busy, detail: this.lastError ?? 'connecting' };
  }

  async identity(): Promise<ExecutorIdentity | null> {
    if (!this.lastAck && !this.closed) await this.probe();
    const a = this.lastAck;
    return a ? { executorVersion: a.executorVersion, montyVersion: a.montyVersion, montyBinarySha256: a.montyBinarySha256, snapshots: a.features?.includes('snapshots') ?? false } : null;
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.draining, ...(this.active ? [this.active] : [])];
    await Promise.all(all.map((c) => this.closeConn(c)));
  }
}

const METADATA_IDENTITY = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';

/**
 * Google-signed ID tokens from the metadata server of the runtime's service account (for a private Cloud Run
 * service: IAM `roles/run.invoker`). The audience is the executor's `https://` origin. Cached until 5 minutes before
 * expiry; concurrent callers share one fetch.
 */
export class GcpIdTokenSource implements BearerTokenSource {
  private cached: { token: string; renewAt: number } | null = null;
  private inflight: Promise<string> | null = null;

  constructor(
    readonly audience: string,
    private readonly f: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  /** The ID token audience for an executor URL: its origin with `https:` (`wss://x/` → `https://x`). */
  static audienceFor(url: string): string {
    const u = new URL(url);
    return `${u.protocol === 'ws:' ? 'http:' : 'https:'}//${u.host}`;
  }

  invalidate(): void {
    this.cached = null;
  }

  token(): Promise<string> {
    if (this.cached && this.now() < this.cached.renewAt) return Promise.resolve(this.cached.token);
    this.inflight ??= this.fetchToken().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async fetchToken(): Promise<string> {
    const res = await this.f(`${METADATA_IDENTITY}?audience=${encodeURIComponent(this.audience)}&format=full`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new Error(`metadata server answered HTTP ${res.status}`);
    const token = (await res.text()).trim();
    const exp = jwtExp(token);
    if (exp === null) throw new Error('metadata server returned no ID token');
    this.cached = { token, renewAt: Math.min(exp * 1000 - 5 * 60_000, this.now() + 55 * 60_000) };
    return token;
  }
}

/** The `exp` claim (seconds) of a JWT, or null. The signature is the receiving side's to check. */
export function jwtExp(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const exp = (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp : null;
  } catch {
    return null;
  }
}
