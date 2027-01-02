import net from 'node:net';
import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { callResultParts, encodeFrame, FrameDecoder, MAX_CALL_RESULT_BYTES, MAX_FRAME_BYTES, parseFrame, SnapshotJoin, snapshotParts, ToServerFrame, type CallFrame, type HelloAckFrame } from './frames.js';
import { silentLogger } from './logger.js';
import { PROTOCOL_VERSION, type ExecLogger, type Executor, type ExecutorHealth, type ExecutorIdentity, type HostBridge, type RunCheckpoint, type RunRequest, type RunResult } from './types.js';

export type ExecutorAddress = { socketPath: string } | { host: string; port: number };

export interface SocketExecutorOptions {
  /** Where to connect; not needed with `dial`. */
  address?: ExecutorAddress;
  /** Opens the byte stream instead of `address` (the WebSocket transport); resolves once it is open. */
  dial?: () => Promise<Duplex>;
  token: string;
  /** How long `run()`/`health()` keep retrying to connect (default 5000 ms). */
  connectTimeoutMs?: number;
  pingIntervalMs?: number;
  logger?: ExecLogger;
  /** Expected monty binary sha256; a mismatching `hello_ack` closes the connection. */
  expectedMontySha256?: string;
}

interface PendingRun {
  req: RunRequest;
  host: HostBridge;
  allowed: Set<string>;
  resolve: (r: RunResult) => void;
  t0: number;
  /** a checkpoint's `snapshot_part` frames, before `done` */
  snapshot?: SnapshotJoin;
}

/** Parses `unix:///path.sock` or `tcp://host:port` (`NEUROUTER_EXECUTOR_URL`). */
export function parseExecutorUrl(url: string): ExecutorAddress {
  if (url.startsWith('unix://')) return { socketPath: url.slice('unix://'.length) };
  const m = /^tcp:\/\/([^:/]+):(\d+)\/?$/.exec(url);
  if (m) return { host: m[1]!, port: Number(m[2]) };
  throw new Error(`invalid executor URL ${url} (expected unix:///path.sock, tcp://host:port, ws://host:port/ or wss://host/)`);
}

/** Opens a Unix or TCP socket; resolves once connected. */
function openSocket(addr: ExecutorAddress | undefined): Promise<Duplex> {
  if (!addr) return Promise.reject(new Error('no executor address'));
  return new Promise<Duplex>((resolve, reject) => {
    const sock = 'socketPath' in addr ? net.createConnection(addr.socketPath) : net.createConnection(addr.port, addr.host);
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.off('error', reject);
      resolve(sock);
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Server-side client of the executor (§10.6). One connection, multiplexed by `runId`; executor frames
 * are untrusted: every frame is schema-checked and each `call` must match its run's capability and
 * allowed function list. A lost connection fails in-flight runs with status `crashed`; the next call
 * reconnects.
 */
export class SocketExecutor implements Executor {
  readonly kind = 'socket' as const;
  private sock: Duplex | null = null;
  private connecting: Promise<void> | null = null;
  private ack: HelloAckFrame | null = null;
  private readonly runs = new Map<string, PendingRun>();
  private pingTimer: NodeJS.Timeout | null = null;
  private missedPongs = 0;
  private closed = false;
  private lastError: string | null = null;
  private readonly log: ExecLogger;

  constructor(private readonly opts: SocketExecutorOptions) {
    this.log = opts.logger ?? silentLogger;
  }

  get connected(): boolean {
    return !!this.sock && !!this.ack && !this.sock.destroyed;
  }

  get helloAck(): HelloAckFrame | null {
    return this.ack;
  }

  /** Connects (retrying until `timeoutMs`). */
  async connect(timeoutMs = this.opts.connectTimeoutMs ?? 5000): Promise<void> {
    if (this.closed) throw new Error('executor client closed');
    if (this.connected) return;
    this.connecting ??= this.connectLoop(timeoutMs).finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async connectLoop(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let delay = 50;
    for (;;) {
      try {
        await this.connectOnce();
        return;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        if (this.closed || Date.now() + delay > deadline) throw new Error(`executor unavailable: ${this.lastError}`, { cause: err });
        await sleep(delay);
        delay = Math.min(delay * 2, 500);
      }
    }
  }

  private async connectOnce(): Promise<void> {
    const sock = this.opts.dial ? await this.opts.dial() : await openSocket(this.opts.address);
    return this.handshake(sock);
  }

  /** Sends `hello` on an open stream and waits for `hello_ack`. */
  private handshake(sock: Duplex): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const decoder = new FrameDecoder();
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          sock.destroy();
          reject(err);
        } else resolve();
      };
      const timer = setTimeout(() => settle(new Error('hello timeout')), 5000);
      sock.write(encodeFrame({ type: 'hello', protocol: PROTOCOL_VERSION, token: this.opts.token }));
      sock.on('data', (chunk: Buffer) => {
        let raws: unknown[];
        try {
          raws = decoder.push(chunk);
        } catch (err) {
          return this.protocolError(sock, err);
        }
        for (const raw of raws) {
          let frame: ToServerFrame;
          try {
            frame = parseFrame(ToServerFrame, raw);
          } catch (err) {
            if (!settled) return settle(err as Error);
            return this.protocolError(sock, err);
          }
          if (!settled) {
            if (frame.type === 'error') return settle(new Error(`executor refused: ${frame.message}`));
            if (frame.type !== 'hello_ack') return settle(new Error(`unexpected ${frame.type} before hello_ack`));
            if (this.opts.expectedMontySha256 && frame.montyBinarySha256 !== this.opts.expectedMontySha256) {
              return settle(new Error('executor monty binary checksum mismatch'));
            }
            this.ack = frame;
            this.sock = sock;
            this.startPings(sock);
            this.lastError = null;
            settle();
            continue;
          }
          this.onFrame(sock, frame);
        }
      });
      sock.on('error', (err) => {
        this.lastError = err.message;
        settle(err);
      });
      // a WebSocket stream only ends its readable side when the peer closes: treat that as the close
      sock.on('end', () => sock.destroy());
      sock.on('close', () => {
        settle(new Error('connection closed'));
        if (this.sock === sock) this.onDisconnect('executor connection lost');
      });
    });
  }

  private startPings(sock: Duplex): void {
    this.missedPongs = 0;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.missedPongs >= 3) {
        this.log.warn({}, 'executor missed 3 pongs; resetting connection');
        sock.destroy();
        return;
      }
      this.missedPongs++;
      this.write({ type: 'ping', t: Date.now() });
    }, this.opts.pingIntervalMs ?? 10_000);
    this.pingTimer.unref();
  }

  private protocolError(sock: Duplex, err: unknown): void {
    this.log.warn({ err }, 'executor protocol error');
    const msg = err instanceof Error ? err.message : 'protocol error';
    this.failAll('executor_protocol_error', msg);
    sock.destroy();
  }

  private onDisconnect(reason: string): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.sock = null;
    this.ack = null;
    this.failAll('executor_disconnected', reason);
  }

  private failAll(type: string, message: string): void {
    for (const [runId, run] of this.runs) {
      this.runs.delete(runId);
      run.resolve({ status: 'crashed', valueBytes: 0, error: { type, message }, stats: { wallMs: Date.now() - run.t0, suspensions: 0, toolCalls: 0 }, stdout: '' });
    }
  }

  private write(frame: object): boolean {
    if (!this.sock || this.sock.destroyed) return false;
    this.sock.write(encodeFrame(frame));
    return true;
  }

  private onFrame(sock: Duplex, frame: ToServerFrame): void {
    switch (frame.type) {
      case 'pong':
        this.missedPongs = 0;
        return;
      case 'ping':
        this.write({ type: 'pong', ...(frame.t !== undefined ? { t: frame.t } : {}) });
        return;
      case 'print':
        return; // stdout is delivered with `done`
      case 'error':
        this.log.warn({ message: frame.message }, 'executor reported an error');
        return;
      case 'hello_ack':
        return this.protocolError(sock, new Error('duplicate hello_ack'));
      case 'call':
        void this.onCall(frame);
        return;
      case 'snapshot_part': {
        const run = this.runs.get(frame.runId);
        if (!run) return;
        run.snapshot ??= new SnapshotJoin();
        if (!run.snapshot.push(frame)) return this.protocolError(sock, new Error('snapshot_part out of order or over the limit'));
        return;
      }
      case 'done': {
        const run = this.runs.get(frame.runId);
        if (!run) return;
        this.runs.delete(frame.runId);
        const { type: _t, runId: _r, checkpoint: cp, ...result } = frame;
        let checkpoint: RunCheckpoint | undefined;
        if (cp && 'sha256' in cp) {
          const bytes = run.snapshot?.bytes(cp) ?? null;
          checkpoint = bytes ? { snapshot: bytes, bytes: cp.bytes, atCall: cp.atCall, dumpMs: cp.dumpMs } : { failed: 'the snapshot did not arrive whole (size or sha256 mismatch)', atCall: cp.atCall };
        } else if (cp) checkpoint = cp as RunCheckpoint;
        run.resolve({ ...(result as RunResult), ...(checkpoint ? { checkpoint } : {}) });
        return;
      }
    }
  }

  private async onCall(frame: CallFrame): Promise<void> {
    const run = this.runs.get(frame.runId);
    const reject = (code: string, message: string) => this.write({ type: 'call_result', runId: frame.runId, callId: frame.callId, ok: false, error: { code, message } });
    // defense in depth: the executor only exposes allowed functions, but its frames are untrusted
    if (!run || frame.capability !== run.req.capability) {
      this.log.warn({ runId: frame.runId, fn: frame.fn }, 'executor call rejected: unknown run or capability mismatch');
      return void reject('not_permitted', 'run capability mismatch');
    }
    if (!run.allowed.has(frame.fn)) {
      this.log.warn({ runId: frame.runId, fn: frame.fn }, 'executor call rejected: function not allowed');
      return void reject('unknown_tool', 'Tool not found or not permitted');
    }
    let result;
    try {
      result = await run.host.call(frame.fn, frame.kwargs);
    } catch (err) {
      result = { ok: false as const, error: { code: 'internal', message: err instanceof Error ? err.message : String(err) } };
    }
    if (!this.runs.has(frame.runId)) return;
    // M2 (0.3.3): a result over one frame goes as call_result_part frames, up to MAX_CALL_RESULT_BYTES per call
    const json = JSON.stringify(result) ?? 'null';
    const bytes = Buffer.byteLength(json);
    if (bytes > MAX_CALL_RESULT_BYTES) return void reject('response_too_large', `the tool result is ${bytes} bytes, over the ${MAX_CALL_RESULT_BYTES}-byte limit for one call inside a script; ask for less (a smaller page size, fields or a filter)`);
    try {
      if (bytes + 256 <= MAX_FRAME_BYTES) this.write({ type: 'call_result', runId: frame.runId, callId: frame.callId, ...result });
      else if (this.ack?.features?.includes('call_result_parts')) for (const part of callResultParts(frame.runId, frame.callId, json)) this.write(part);
      else reject('response_too_large', `the tool result (${bytes} bytes) is over the executor frame limit and this executor cannot take it in parts; upgrade the executor or ask for less`);
    } catch (err) {
      reject('response_too_large', `the tool result (${bytes} bytes) could not be sent to the executor: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async health(): Promise<ExecutorHealth> {
    try {
      await this.connect(1000);
    } catch (err) {
      return { ok: false, montyVersion: 'unknown', poolSize: 0, busy: this.runs.size, detail: err instanceof Error ? err.message : String(err) };
    }
    const a = this.ack;
    if (a?.unavailable) return { ok: false, montyVersion: a.montyVersion, poolSize: 0, busy: this.runs.size, detail: `executor refuses scripts: ${a.unavailable}` };
    return { ok: true, montyVersion: a?.montyVersion ?? 'unknown', poolSize: a?.poolMax ?? 0, busy: this.runs.size, ...(a?.workerNetwork ? { workerNetwork: a.workerNetwork } : {}) };
  }

  async identity(): Promise<ExecutorIdentity | null> {
    try {
      await this.connect(1000);
    } catch {
      return null;
    }
    const a = this.ack;
    return a ? { executorVersion: a.executorVersion, montyVersion: a.montyVersion, montyBinarySha256: a.montyBinarySha256, snapshots: a.features?.includes('snapshots') ?? false } : null;
  }

  async run(req: RunRequest, host: HostBridge, signal: AbortSignal): Promise<RunResult> {
    const t0 = Date.now();
    const crashed = (type: string, message: string): RunResult => ({ status: 'crashed', valueBytes: 0, error: { type, message }, stats: { wallMs: Date.now() - t0, suspensions: 0, toolCalls: 0 }, stdout: '' });
    if (signal.aborted) return { ...crashed('cancelled', 'cancelled'), status: 'cancelled' };
    try {
      await this.connect();
    } catch (err) {
      return crashed('executor_unavailable', err instanceof Error ? err.message : String(err));
    }
    if (this.ack?.unavailable) return crashed('executor_unavailable', `executor refuses scripts: ${this.ack.unavailable}`);
    if (this.runs.has(req.runId)) return crashed('executor_error', `duplicate runId ${req.runId}`);
    if (req.resume && !this.ack?.features?.includes('snapshots')) return crashed('executor_no_snapshots', 'this executor cannot resume from a snapshot; upgrade it');
    const allowed = new Set<string>();
    for (const [ns, spec] of Object.entries(req.modules)) for (const fn of spec.functions) allowed.add(`${ns}.${fn}`);
    return new Promise<RunResult>((resolve) => {
      let fallback: NodeJS.Timeout | null = null;
      const onAbort = () => {
        this.write({ type: 'cancel', runId: req.runId, reason: String(signal.reason ?? 'cancelled') });
        // the executor answers `done` (cancelled) after killing the worker; don't wait forever
        fallback = setTimeout(() => {
          if (!this.runs.delete(req.runId)) return;
          resolve({ ...crashed('cancelled', 'cancelled (executor did not confirm)'), status: 'cancelled' });
        }, 5000);
      };
      this.runs.set(req.runId, {
        req,
        host,
        allowed,
        t0,
        resolve: (r) => {
          signal.removeEventListener('abort', onAbort);
          if (fallback) clearTimeout(fallback);
          resolve(r);
        },
      });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const { resume, ...rest } = req;
        if (resume) {
          for (const part of snapshotParts(req.runId, resume.snapshot)) if (!this.write(part)) throw new Error('not connected');
        }
        const frame = { type: 'run', ...rest, ...(resume ? { resume: { bytes: resume.snapshot.byteLength, sha256: createHash('sha256').update(resume.snapshot).digest('hex') } } : {}) };
        if (!this.write(frame)) throw new Error('not connected');
      } catch (err) {
        this.runs.delete(req.runId);
        signal.removeEventListener('abort', onAbort);
        resolve(crashed('executor_error', err instanceof Error ? err.message : String(err)));
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll('executor_unavailable', 'executor client closed');
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.sock?.destroy();
    this.sock = null;
  }
}
