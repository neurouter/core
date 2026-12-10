import { fork, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { constants, setPriority, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import type { ResourceLimits } from 'node:worker_threads';
import { promisify } from 'node:util';
import { gunzip, gunzipSync, gzipSync } from 'node:zlib';
import { compile, type CompileResult, type CompileStage } from '@neurouter/compiler';
import type { CompileInput } from '@neurouter/shared';
import { AppError } from '../../kernel/lib/errors.js';
import { previewNamespace } from './preview-naming.js';

/** A compile to run: the compiler input, and whether to name the namespace after the API title (previews). */
export interface CompileJob {
  input: CompileInput;
  namespaceFromTitle?: { graphqlEndpointHost: string | null };
}

/** Messages of a compile process: its stages, then the result as `packResult` and `packBuild` make it. */
export type CompileWorkerMessage = { type: 'stage'; stage: CompileStage; status: 'running' | 'ok' } | { type: 'done'; packed: Uint8Array; build: Uint8Array };

/** Specs smaller than this compile on the calling thread (well under a second; a compile process costs more to start). */
export const OFF_THREAD_MIN_BYTES = 512 * 1024;

/** The compile process's scheduling priority (`nice`): the server process comes first when both want a CPU (N-6). */
export const COMPILE_NICE = 10;

/** Default share of one CPU a compile process may use (`COMPILE_CPU_SHARE`). */
export const DEFAULT_COMPILE_CPU_SHARE = 0.75;

/** What the runner asks of a compile process besides its heap cap. */
export interface CompileProcessOptions {
  /** share of one CPU (0..1]; below 1 the process is paused for the rest of each `DUTY_PERIOD_MS` */
  cpuShare?: number;
}

const DUTY_PERIOD_MS = 100;

/**
 * Holds a child process to `share` of one CPU (N-6): it runs for `share` of every 100 ms and is stopped (SIGSTOP)
 * for the rest, the way `cpulimit` does. Returns the function that ends it (and resumes the process). Not on Windows.
 */
export function dutyCycle(child: ChildProcess, share: number, periodMs = DUTY_PERIOD_MS): () => void {
  if (!(share > 0 && share < 1) || process.platform === 'win32' || !child.pid) return () => undefined;
  const runMs = Math.max(1, Math.round(periodMs * share));
  let running = true;
  let ended = false;
  const live = () => !ended && child.exitCode === null && child.signalCode === null;
  let timer = setTimeout(function tick() {
    if (!live()) return;
    try {
      child.kill(running ? 'SIGSTOP' : 'SIGCONT');
    } catch {
      return;
    }
    running = !running;
    timer = setTimeout(tick, running ? runMs : periodMs - runMs);
    timer.unref();
  }, runMs);
  timer.unref();
  return () => {
    ended = true;
    clearTimeout(timer);
    if (!running && child.exitCode === null && child.signalCode === null) child.kill('SIGCONT');
  };
}

/** The subset of a compile process (`childCompileWorker`) the runner uses. */
export interface CompileWorkerLike {
  on(event: 'message', fn: (m: CompileWorkerMessage) => void): unknown;
  on(event: 'error', fn: (e: Error & { code?: string }) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

/** A finished compile as the caches keep it: the result packed, and what a build stores from it (`packBuild`). */
export interface CompiledPack {
  packed: Buffer;
  build: Buffer;
  /** the result itself when this thread compiled it (a small spec): it costs nothing to keep */
  result?: CompileResult;
}

/** A finished compile: the result, the same result packed, and what a build stores from it (what the caches keep). */
export interface Compiled extends CompiledPack {
  result: CompileResult;
}

const MB = 1024 * 1024;

/**
 * Heap cap of a compile worker (MB): a quarter of the memory this process may use (the container's limit when
 * there is one), between 512 MB and 2 GB. A 4 GiB container gets 1 GB; Stripe's spec (8.3 MB, 612 operations)
 * compiles in under 400 MB of heap.
 */
export function defaultCompileHeapMb(memoryBytes = process.constrainedMemory?.() || totalmem()): number {
  const quarter = Math.floor(memoryBytes / MB / 4);
  return Math.max(512, Math.min(2048, quarter));
}

/**
 * The compact form of a result: V8-serialized and gzipped (Stripe: about 7 MB instead of ~280 MB of heap).
 * `baseTools` (the tools before the overlay) is dropped: the server never reads it.
 */
export function packResult(r: CompileResult): Buffer {
  return gzipSync(serialize({ ...r, baseTools: [] }), { level: 1 });
}

/**
 * Full results rebuilt on this thread (`unpackResult`, `unpackResultAsync`): what an import preview, an overlay
 * validation or a diff needs. A build never needs one (N-9: it builds from the `BuildPack`), and tests check that.
 */
export const resultUnpacks = { count: 0 };

export function unpackResult(b: Uint8Array): CompileResult {
  resultUnpacks.count++;
  return deserialize(gunzipSync(b)) as CompileResult;
}

const gunzipAsync = promisify(gunzip);

/** `unpackResult` with the gunzip on the libuv pool (R-04: only the deserialize runs on the request thread). */
export async function unpackResultAsync(b: Uint8Array): Promise<CompileResult> {
  const raw = await gunzipAsync(b);
  resultUnpacks.count++;
  return deserialize(raw) as CompileResult;
}

/**
 * What a build stores from a compile (N-8), in a form the request thread reads without rebuilding the result's object
 * graph: each tool as the JSON its `tools.def` column holds, the mock model gzipped as `builds.mock_model` holds it,
 * and the small parts as they are. A compile process makes it next to the result, so a build from a kept compile
 * (Finish from the wizard's preview) only parses one tool at a time. Stripe (612 tools): `deserialize` of the packed
 * result blocked the thread for ~0.4 s locally and over 1 s on a 2 vCPU instance; this deserializes in a few ms.
 */
export interface BuildPack {
  ok: boolean;
  /** the format the compile detected (or was told) */
  format?: string | null;
  hash: string;
  title: string;
  apiVersion: string | null;
  operationCount: number;
  diagnostics: CompileResult['diagnostics'];
  lint: CompileResult['lint'];
  orphanedOverlayKeys: string[];
  profiles: Record<string, string[]>;
  /** under the namespace the result was compiled with (a build renames them, `toolInNamespace`) */
  pythonStubs: Record<string, string>;
  toolCount: number;
  visibleCount: number;
  writeToolCount: number;
  /** each tool (`result.tools`, in order) as JSON */
  tools: string[];
  /** `gzip(JSON.stringify(result.mockModel))`, or null */
  mockModelGz: Uint8Array | null;
}

/** The small parts of a result a build records (`BuildPack` without its tools and mock model). */
export type BuildInfo = Omit<BuildPack, 'tools' | 'mockModelGz'>;

export function buildInfo(r: CompileResult): BuildInfo {
  const visible = r.tools.filter((t) => !t.hidden);
  return {
    ok: r.ok,
    format: r.format ?? null,
    hash: r.hash,
    title: r.title,
    apiVersion: r.apiVersion,
    operationCount: r.operationCount,
    diagnostics: r.diagnostics,
    lint: r.lint,
    orphanedOverlayKeys: r.orphanedOverlayKeys,
    profiles: r.profiles,
    pythonStubs: r.pythonStubs,
    toolCount: r.tools.length,
    visibleCount: visible.length,
    writeToolCount: visible.filter((t) => t.risk.write).length,
  };
}

export function packBuild(r: CompileResult): Buffer {
  const pack: BuildPack = { ...buildInfo(r), tools: r.tools.map((t) => JSON.stringify(t)), mockModelGz: r.mockModel ? gzipSync(Buffer.from(JSON.stringify(r.mockModel), 'utf8')) : null };
  return gzipSync(serialize(pack), { level: 1 });
}

/** A `packBuild` buffer, gunzipped on the libuv pool; the deserialize copies strings and buffers only. */
export async function unpackBuild(b: Uint8Array): Promise<BuildPack> {
  return deserialize(await gunzipAsync(b)) as BuildPack;
}

/** The error of a compile that ran out of its heap: a clear import error, never a dead instance (R-02). */
export function compileTooLarge(maxHeapMb: number, sizeBytes: number): AppError {
  return new AppError(
    'spec_too_large',
    `The spec is too large to compile in this deployment's memory: compiling it (${(sizeBytes / MB).toFixed(1)} MB) needed more than the ${maxHeapMb} MB the compiler may use. Give the server more memory (or set COMPILE_MAX_HEAP_MB), or import a smaller spec.`,
    { extensions: { reason: 'compile_memory', maxHeapMb } },
  );
}

/**
 * Node options of a compile process (N-6): the server's own (a dev server's TypeScript loader), without its heap
 * size, inspector and telemetry preload, plus
 * - `--max-old-space-size`: the heap cap (R-02), so a compile that needs more ends in `spec_too_large`;
 * - `--single-threaded`: no V8 background threads (parallel and concurrent GC, concurrent compilation). On a worker
 *   thread a large compile used ~1.4 CPUs (its thread plus the process's shared V8 helper threads): on a 2 vCPU
 *   instance that left too little for the deployment to keep routing requests to it. Here it uses at most one CPU,
 *   for a slower compile (GitHub's spec, 1,294 operations: about 30% longer locally). `dutyCycle` holds it further, to
 *   `COMPILE_CPU_SHARE` of one CPU.
 */
export function compileExecArgv(maxHeapMb: number, base: readonly string[] = process.execArgv, ts = false): string[] {
  const out: string[] = [];
  for (let i = 0; i < base.length; i++) {
    const a = base[i]!;
    if (/^--(max-old-space-size|max_old_space_size|single-threaded)(=|$)/.test(a) || /^--inspect/.test(a)) continue;
    // the OpenTelemetry preload (production CMD): a compile process exports nothing
    if ((a === '--import' || a === '--require' || a === '-r') && /instrumentation/.test(base[i + 1] ?? '')) {
      i++;
      continue;
    }
    if (/^--(import|require)=.*instrumentation/.test(a)) continue;
    out.push(a);
  }
  // the .ts sources outside a dev server (tests): the TypeScript loader and the workspace source condition
  if (ts && !out.some((a) => a.includes('tsx'))) out.push('--import', 'tsx', '--conditions=@neurouter/source');
  return [...out, `--max-old-space-size=${maxHeapMb}`, '--single-threaded'];
}

/** The runner's view of a compile child process: its messages, a failure (out of heap, or before it started), its exit. */
export function childCompileWorker(child: ChildProcess): CompileWorkerLike {
  const ee = new EventEmitter();
  let tail = '';
  let outOfHeap = false;
  let started = false;
  child.stderr?.setEncoding('utf8').on('data', (d: string) => {
    // V8's report ("FATAL ERROR: Reached heap limit … JavaScript heap out of memory") is followed by a long stack
    if (/Reached heap limit|heap out of memory/i.test(tail.slice(-64) + d)) outOfHeap = true;
    tail = (tail + d).slice(-4096);
  });
  child.on('message', (m: CompileWorkerMessage) => {
    started = true;
    ee.emit('message', m);
  });
  child.on('error', (err) => ee.emit('error', err));
  // `close`: after stderr is read, so an out-of-heap report is in `tail`
  child.on('close', (code, signal) => {
    const exit = code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0);
    if (outOfHeap) ee.emit('error', Object.assign(new Error('the compile process ran out of its heap'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
    else if (!started) ee.emit('error', new Error(`the compile process exited (${exit}) before it started: ${tail.trim().split('\n').slice(-3).join(' | ')}`));
    else ee.emit('exit', exit);
  });
  return {
    on: (event: string, fn: (...a: never[]) => void) => ee.on(event, fn as (...a: unknown[]) => void),
    terminate: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return 0;
    },
  } as CompileWorkerLike;
}

/** A compile in its own process (N-6), at a lower priority, with the runner's heap cap and CPU share. */
export function defaultCompileWorker(job: CompileJob, resourceLimits: ResourceLimits, opts: CompileProcessOptions = {}): CompileWorkerLike {
  // dev runs the .ts sources through tsx (inherited execArgv), production runs dist/*.js or the bundle's compile-worker.js
  const ts = import.meta.url.endsWith('.ts');
  const child = fork(fileURLToPath(new URL(`./compile-worker${ts ? '.ts' : '.js'}`, import.meta.url)), [], {
    execArgv: compileExecArgv(resourceLimits.maxOldGenerationSizeMb ?? defaultCompileHeapMb(), process.execArgv, ts),
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
  });
  try {
    if (child.pid) setPriority(child.pid, COMPILE_NICE);
  } catch {
    // not permitted here: the compile still runs, at the server's priority
  }
  const w = childCompileWorker(child);
  const stopDuty = dutyCycle(child, opts.cpuShare ?? DEFAULT_COMPILE_CPU_SHARE);
  // a server that exits takes its compile with it (never a paused orphan)
  const onExit = () => child.kill('SIGKILL');
  process.once('exit', onExit);
  child.once('close', () => {
    stopDuty();
    process.off('exit', onExit);
  });
  child.send({ type: 'compile', job });
  return w;
}

type OnStage = (stage: CompileStage, status: 'running' | 'ok') => void;

const inProcess = (job: CompileJob, onStage?: OnStage) =>
  compile(job.input, { ...(onStage ? { onStage } : {}), ...(job.namespaceFromTitle ? { namespaceFor: (t: string) => previewNamespace(t, job.namespaceFromTitle!.graphqlEndpointHost) } : {}) });

const compiledInPlace = async (job: CompileJob, onStage?: OnStage): Promise<Compiled> => {
  const result = await inProcess(job, onStage);
  return { result, packed: packResult(result), build: packBuild(result) };
};

export interface CompileRunnerOptions {
  /** Heap cap of a compile process (MB). Default: `defaultCompileHeapMb()`. */
  maxHeapMb?: number;
  /** Large compiles waiting beyond this many are refused (503) instead of queued. */
  maxQueued?: number;
  /** Share of one CPU a compile process may use (`COMPILE_CPU_SHARE`). Default `DEFAULT_COMPILE_CPU_SHARE`. */
  cpuShare?: number;
  workerFactory?: (job: CompileJob, limits: ResourceLimits, opts: CompileProcessOptions) => CompileWorkerLike;
  log?: { warn: (o: object, m: string) => void; info?: (o: object, m: string) => void };
}

/**
 * Every compile of the server (R-02, R-04, N-6): import previews, Finish, re-imports, overlay validation and
 * publish, rebuilds and the compiler-upgrade sweep. A large spec compiles in a child process (`compile-worker`), so
 * the replica keeps answering, one at a time per process (a FIFO queue), so two large compiles never hold memory
 * together. The child's heap is capped (`--max-old-space-size`): a compile that needs more fails with a
 * `spec_too_large` error instead of the container running out of memory; it runs without V8 background threads,
 * at a lower priority and paused for part of each 100 ms (`COMPILE_CPU_SHARE`), so it uses under one CPU. The result comes back packed (one buffer, not a structured clone
 * of the object graph). Small specs compile in place, outside the queue.
 */
export class CompileRunner {
  private maxHeapMb: number;
  private maxQueued: number;
  private cpuShare: number;
  private workerFactory: (job: CompileJob, limits: ResourceLimits, opts: CompileProcessOptions) => CompileWorkerLike;
  private log: CompileRunnerOptions['log'];
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private active = 0;

  constructor(opts: CompileRunnerOptions = {}) {
    this.maxHeapMb = opts.maxHeapMb ?? defaultCompileHeapMb();
    this.maxQueued = opts.maxQueued ?? 16;
    this.cpuShare = opts.cpuShare ?? DEFAULT_COMPILE_CPU_SHARE;
    this.workerFactory = opts.workerFactory ?? defaultCompileWorker;
    this.log = opts.log;
  }

  /** Boot-time settings (deps.ts); tests swap the worker factory. */
  configure(opts: CompileRunnerOptions): void {
    if (opts.maxHeapMb !== undefined) this.maxHeapMb = opts.maxHeapMb;
    if (opts.maxQueued !== undefined) this.maxQueued = opts.maxQueued;
    if (opts.cpuShare !== undefined) this.cpuShare = opts.cpuShare;
    if (opts.workerFactory) this.workerFactory = opts.workerFactory;
    if (opts.log) this.log = opts.log;
  }

  get heapLimitMb(): number {
    return this.maxHeapMb;
  }

  /** Large compiles running (0 or 1) and waiting. */
  get load(): { running: number; queued: number } {
    return { running: this.active, queued: this.waiting };
  }

  /** Resolves once no large compile is running or queued. */
  async idle(): Promise<void> {
    while (this.active || this.waiting) await this.tail.catch(() => undefined);
  }

  /** A compile and its result (unpacked on this thread when a compile process made it). */
  async compile(job: CompileJob, opts: { onStage?: OnStage } = {}): Promise<Compiled> {
    const c = await this.compilePacked(job, opts);
    return c.result ? (c as Compiled) : { ...c, result: await unpackResultAsync(c.packed) };
  }

  /**
   * A compile as its packs, without rebuilding the result on this thread (N-9): what a build needs (rebuilds, the
   * compiler-upgrade sweep, publish, re-import). A small spec compiles in place and keeps its result.
   */
  async compilePacked(job: CompileJob, opts: { onStage?: OnStage } = {}): Promise<CompiledPack> {
    if (job.input.spec.bytes.byteLength < OFF_THREAD_MIN_BYTES) return compiledInPlace(job, opts.onStage);
    if (this.waiting >= this.maxQueued) throw new AppError('service_unavailable', 'Too many large specs are compiling on this server; retry in a minute', { headers: { 'retry-after': '60' }, extensions: { reason: 'compile_queue_full' } });
    this.waiting++;
    const run = this.tail.catch(() => undefined).then(async () => {
      this.waiting--;
      this.active++;
      try {
        return await this.onWorker(job, opts.onStage);
      } finally {
        this.active--;
      }
    });
    this.tail = run;
    return run;
  }

  /** Compile one job in a compile process; its packs come back as they are (never unpacked here). */
  private async onWorker(job: CompileJob, onStage?: OnStage): Promise<CompiledPack> {
    const limits: ResourceLimits = { maxOldGenerationSizeMb: this.maxHeapMb };
    let w: CompileWorkerLike;
    try {
      w = this.workerFactory(job, limits, { cpuShare: this.cpuShare });
    } catch (err) {
      this.log?.warn({ err }, 'compile worker unavailable; compiling in place');
      return compiledInPlace(job, onStage);
    }
    const done = await new Promise<{ packed: Buffer; build: Buffer } | null>((resolve, reject) => {
      let started = false;
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        void w.terminate().catch(() => undefined);
        fn();
      };
      w.on('message', (m) => {
        started = true;
        if (m.type === 'stage') onStage?.(m.stage, m.status);
        else settle(() => resolve({ packed: asBuffer(m.packed), build: asBuffer(m.build) }));
      });
      w.on('error', (err) => {
        if (err.code === 'ERR_WORKER_OUT_OF_MEMORY') {
          this.log?.warn({ bytes: job.input.spec.bytes.byteLength, maxHeapMb: this.maxHeapMb }, 'compile ran out of its heap');
          return settle(() => reject(compileTooLarge(this.maxHeapMb, job.input.spec.bytes.byteLength)));
        }
        // a worker that failed before its first message never compiled anything: compile here instead
        if (!started) {
          this.log?.warn({ err }, 'compile worker failed to start; compiling in place');
          settle(() => resolve(null));
        } else settle(() => reject(err));
      });
      w.on('exit', (code) => settle(() => reject(new Error(`the compile worker exited (${code}) before it finished`))));
    });
    if (!done) return compiledInPlace(job, onStage);
    return done;
  }
}

const asBuffer = (b: Uint8Array): Buffer => (Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength));

/** The process-wide runner: one large compile at a time per process. Configured at boot (deps.ts). */
export const compileRunner = new CompileRunner();
