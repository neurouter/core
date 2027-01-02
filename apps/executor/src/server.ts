import { createHash, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { createWebSocketStream, WebSocketServer } from 'ws';
import { encodeFrame, FrameDecoder, FrameError, MAX_CALL_RESULT_BYTES, MAX_FRAME_BYTES, parseFrame, SnapshotJoin, snapshotParts, ToExecutorFrame, type RunFrame } from './frames.js';
import { montyVersion } from './monty-info.js';
import type { MontyRunner } from './monty-runner.js';
import { silentLogger } from './logger.js';
import { PROTOCOL_VERSION, type ExecLogger, type HostCallResult, type RunRequest, type RunResult } from './types.js';
import { EXECUTOR_VERSION } from './version.js';

export interface ExecutorServerOptions {
  /** null: the executor refuses every run (with `unavailable` as the reason) but still answers `hello` and health. */
  runner: MontyRunner | null;
  /** Why scripts are refused (when `runner` is null). */
  unavailable?: string;
  /** The Monty binary's sha256 when `runner` is null. */
  montyBinarySha256?: string;
  /** Shared secret the server must present in `hello`. */
  token: string;
  logger?: ExecLogger;
}

/**
 * Where the executor listens: a Unix socket, raw TCP, or WebSocket (`ws`: an HTTP server that accepts WebSocket
 * upgrades on any path and answers `GET /healthz`; for platforms that only route HTTP, such as Cloud Run).
 */
export type ListenAddress = { socketPath: string } | { host: string; port: number; ws?: boolean };

/** Largest WebSocket message either side accepts: one protocol frame plus its length prefix, with headroom. */
export const MAX_WS_MESSAGE_BYTES = MAX_FRAME_BYTES * 2;

interface RunState {
  capability: string;
  ac: AbortController;
  nextCallId: number;
  pending: Map<number, (r: HostCallResult) => void>;
  /** call_result_part frames received so far, per call (M2). */
  parts: Map<number, { chunks: string[]; bytes: number; next: number }>;
}

function tokenEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/**
 * The executor side of the frame protocol (§10.6): authenticates the server with `hello`, then runs
 * scripts multiplexed by `runId`, forwarding each host call as a `call` frame.
 */
export class ExecutorServer {
  private server: net.Server | http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly sockets = new Set<Duplex>();
  private readonly log: ExecLogger;

  constructor(private readonly opts: ExecutorServerOptions) {
    this.log = opts.logger ?? silentLogger;
  }

  async listen(addr: ListenAddress): Promise<string> {
    if ('ws' in addr && addr.ws) return this.listenWs(addr.host, addr.port);
    const server = net.createServer((sock) => this.onConnection(sock));
    this.server = server;
    if ('socketPath' in addr) {
      if (existsSync(addr.socketPath)) unlinkSync(addr.socketPath);
      await new Promise<void>((res, rej) => {
        server.once('error', rej);
        server.listen(addr.socketPath, () => res());
      });
      chmodSync(addr.socketPath, 0o600);
      return addr.socketPath;
    }
    await new Promise<void>((res, rej) => {
      server.once('error', rej);
      server.listen(addr.port, addr.host, () => res());
    });
    const a = server.address();
    return typeof a === 'object' && a ? `${a.address}:${a.port}` : String(a);
  }

  /** WebSocket transport: each connection carries the same byte stream of frames as a socket. */
  private async listenWs(host: string, port: number): Promise<string> {
    const server = http.createServer((req, res) => {
      const ok = req.method === 'GET' && (req.url === '/healthz' || req.url === '/');
      res.writeHead(ok ? 200 : 426, { 'content-type': 'text/plain' }).end(ok ? 'ok\n' : 'WebSocket upgrade required\n');
    });
    const wss = new WebSocketServer({ server, maxPayload: MAX_WS_MESSAGE_BYTES, perMessageDeflate: false });
    wss.on('connection', (ws) => this.onConnection(createWebSocketStream(ws)));
    this.server = server;
    this.wss = wss;
    await new Promise<void>((res, rej) => {
      server.once('error', rej);
      server.listen(port, host, () => res());
    });
    const a = server.address();
    return typeof a === 'object' && a ? `ws://${a.address}:${a.port}` : String(a);
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    if (this.wss) await new Promise<void>((res) => this.wss!.close(() => res()));
    if (this.server instanceof http.Server) this.server.closeAllConnections();
    await new Promise<void>((res) => (this.server ? this.server.close(() => res()) : res()));
  }

  private onConnection(sock: Duplex): void {
    this.sockets.add(sock);
    const decoder = new FrameDecoder();
    const runs = new Map<string, RunState>();
    /** snapshots arriving for a resumed run (`snapshot_part` frames before its `run`) */
    const incoming = new Map<string, SnapshotJoin>();
    let authed = false;
    const send = (frame: object) => {
      if (sock.destroyed) return;
      sock.write(encodeFrame(frame));
    };
    const fail = (message: string) => {
      this.log.warn({ message }, 'closing executor connection');
      try {
        send({ type: 'error', message });
      } catch {
        /* ignore */
      }
      sock.destroy();
    };
    const helloTimer = setTimeout(() => !authed && fail('hello timeout'), 10_000);

    sock.on('data', (chunk: Buffer) => {
      let raws: unknown[];
      try {
        raws = decoder.push(chunk);
      } catch (err) {
        return fail(err instanceof Error ? err.message : 'protocol error');
      }
      for (const raw of raws) {
        let frame: ToExecutorFrame;
        try {
          frame = parseFrame(ToExecutorFrame, raw);
        } catch (err) {
          return fail(err instanceof FrameError ? err.message : 'invalid frame');
        }
        if (!authed) {
          if (frame.type !== 'hello' || !tokenEquals(frame.token, this.opts.token)) return fail('unauthorized');
          authed = true;
          clearTimeout(helloTimer);
          send({
            type: 'hello_ack',
            protocol: PROTOCOL_VERSION,
            executorVersion: EXECUTOR_VERSION,
            montyVersion: this.opts.runner?.montyVersion ?? montyVersion(),
            montyBinarySha256: this.opts.runner?.binarySha256 ?? this.opts.montyBinarySha256 ?? '',
            poolMax: this.opts.runner?.poolMax ?? 0,
            features: ['call_result_parts', 'snapshots'],
            ...(this.opts.runner ? { workerNetwork: this.opts.runner.workerNetwork } : { unavailable: this.opts.unavailable ?? 'scripts are refused' }),
          });
          continue;
        }
        switch (frame.type) {
          case 'hello':
            return fail('duplicate hello');
          case 'ping':
            send({ type: 'pong', ...(frame.t !== undefined ? { t: frame.t } : {}) });
            break;
          case 'pong':
            break;
          case 'run': {
            if (runs.has(frame.runId)) return fail(`duplicate runId ${frame.runId}`);
            let snapshot: Buffer | null = null;
            if (frame.resume) {
              snapshot = incoming.get(frame.runId)?.bytes(frame.resume) ?? null;
              incoming.delete(frame.runId);
              if (!snapshot) {
                send({ type: 'done', runId: frame.runId, status: 'crashed', valueBytes: 0, error: { type: 'snapshot_invalid', message: 'the snapshot to resume from did not arrive whole (size or sha256 mismatch)' }, stats: { wallMs: 0, suspensions: 0, toolCalls: 0 }, stdout: '' });
                break;
              }
            }
            this.startRun(frame, runs, send, snapshot);
            break;
          }
          case 'snapshot_part': {
            if (runs.has(frame.runId)) return fail('snapshot_part for a running run');
            let join = incoming.get(frame.runId);
            if (!join) {
              if (incoming.size >= 16) return fail('too many snapshots in flight');
              join = new SnapshotJoin();
              incoming.set(frame.runId, join);
            }
            if (!join.push(frame)) return fail('snapshot_part out of order or over the limit');
            break;
          }
          case 'call_result': {
            const run = runs.get(frame.runId);
            const resolve = run?.pending.get(frame.callId);
            if (!run || !resolve) break; // late answer for a finished/cancelled run
            run.pending.delete(frame.callId);
            const cp = frame.checkpoint ? { checkpoint: true as const } : {};
            resolve(frame.ok ? { ok: true, value: frame.value, ...cp } : { ok: false, error: frame.error, ...cp });
            break;
          }
          case 'call_result_part': {
            // M2: a result over one frame, joined here (at most MAX_CALL_RESULT_BYTES per call)
            const run = runs.get(frame.runId);
            const resolve = run?.pending.get(frame.callId);
            if (!run || !resolve) break;
            const acc = run.parts.get(frame.callId) ?? { chunks: [], bytes: 0, next: 0 };
            const done = (r: HostCallResult) => {
              run.parts.delete(frame.callId);
              run.pending.delete(frame.callId);
              resolve(r);
            };
            if (frame.seq !== acc.next) {
              done({ ok: false, error: { code: 'response_too_large', message: 'the tool result arrived out of order' } });
              break;
            }
            acc.chunks.push(frame.part);
            acc.bytes += Buffer.byteLength(frame.part);
            acc.next++;
            if (acc.bytes > MAX_CALL_RESULT_BYTES) {
              done({ ok: false, error: { code: 'response_too_large', message: `the tool result is over the ${MAX_CALL_RESULT_BYTES}-byte limit for one call inside a script; ask for less (a smaller page size, fields or a filter)` } });
              break;
            }
            run.parts.set(frame.callId, acc);
            if (!frame.last) break;
            const joined = ((): { ok?: unknown; value?: unknown; error?: unknown; checkpoint?: unknown } | null => {
              try {
                const v: unknown = JSON.parse(acc.chunks.join(''));
                return v && typeof v === 'object' ? (v as { ok?: unknown; value?: unknown; error?: unknown; checkpoint?: unknown }) : null;
              } catch {
                return null;
              }
            })();
            const err = joined && joined.ok === false && joined.error && typeof joined.error === 'object' ? (joined.error as { code?: unknown; message?: unknown }) : null;
            if (joined && joined.ok === true) done({ ok: true, value: joined.value, ...(joined.checkpoint === true ? { checkpoint: true as const } : {}) });
            else if (err) done({ ok: false, error: { code: String(err.code ?? 'tool_error').slice(0, 200), message: String(err.message ?? '').slice(0, 64 * 1024) } });
            else done({ ok: false, error: { code: 'response_too_large', message: 'the tool result could not be joined (malformed parts)' } });
            break;
          }
          case 'cancel':
            runs.get(frame.runId)?.ac.abort(frame.reason);
            break;
        }
      }
    });
    sock.on('error', () => {});
    sock.on('end', () => sock.destroy());
    sock.on('close', () => {
      clearTimeout(helloTimer);
      this.sockets.delete(sock);
      for (const run of runs.values()) {
        run.ac.abort('server disconnected');
        for (const resolve of run.pending.values()) resolve({ ok: false, error: { code: 'executor_disconnected', message: 'server disconnected' } });
      }
      runs.clear();
      incoming.clear();
    });
  }

  private startRun(frame: RunFrame, runs: Map<string, RunState>, send: (f: object) => void, snapshot: Buffer | null = null): void {
    const state: RunState = { capability: frame.capability, ac: new AbortController(), nextCallId: 1, pending: new Map(), parts: new Map() };
    runs.set(frame.runId, state);
    const bridge = {
      call: (fn: string, kwargs: Record<string, unknown>) =>
        new Promise<HostCallResult>((resolve) => {
          if (state.ac.signal.aborted) return resolve({ ok: false, error: { code: 'cancelled', message: 'run cancelled' } });
          const callId = state.nextCallId++;
          state.pending.set(callId, resolve);
          try {
            send({ type: 'call', runId: frame.runId, capability: state.capability, callId, fn, kwargs });
          } catch (err) {
            state.pending.delete(callId);
            resolve({ ok: false, error: { code: 'invalid_args', message: err instanceof Error ? err.message : 'call too large' } });
          }
        }),
    };
    const { type: _t, resume: _r, ...rest } = frame;
    const req: RunRequest = { ...rest, ...(snapshot ? { resume: { snapshot } } : {}) };
    const t0 = Date.now();
    const runner = this.opts.runner;
    if (!runner) {
      runs.delete(frame.runId);
      send({ type: 'done', runId: frame.runId, status: 'crashed', valueBytes: 0, error: { type: 'executor_unavailable', message: this.opts.unavailable ?? 'scripts are refused' }, stats: { wallMs: 0, suspensions: 0, toolCalls: 0 }, stdout: '' });
      return;
    }
    void runner
      .run(req, bridge, state.ac.signal)
      .then((result: RunResult) => {
        runs.delete(frame.runId);
        this.log.debug({ runId: frame.runId, status: result.status, ms: Date.now() - t0, toolCalls: result.stats.toolCalls }, 'run finished');
        // a checkpoint's bytes go first, as snapshot_part frames; `done` carries their size and sha256
        const { checkpoint: cp, ...rest } = result;
        let checkpoint: object | undefined;
        if (cp && 'snapshot' in cp) {
          for (const part of snapshotParts(frame.runId, cp.snapshot)) send(part);
          checkpoint = { bytes: cp.bytes, sha256: createHash('sha256').update(cp.snapshot).digest('hex'), atCall: cp.atCall, dumpMs: cp.dumpMs };
        } else if (cp) checkpoint = cp;
        const out = { type: 'done', runId: frame.runId, ...rest, ...(checkpoint ? { checkpoint } : {}) };
        try {
          send(out);
        } catch {
          send({ ...out, value: undefined, truncated: true, preview: '' });
        }
      })
      .catch((err: unknown) => {
        runs.delete(frame.runId);
        this.log.error({ runId: frame.runId, err }, 'run failed unexpectedly');
        send({ type: 'done', runId: frame.runId, status: 'crashed', valueBytes: 0, error: { type: 'executor_error', message: String(err) }, stats: { wallMs: Date.now() - t0, suspensions: 0, toolCalls: 0 }, stdout: '' });
      });
  }
}
