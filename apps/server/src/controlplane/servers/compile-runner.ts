import { totalmem } from 'node:os';
import { deserialize, serialize } from 'node:v8';
import { Worker, type ResourceLimits } from 'node:worker_threads';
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

/** `packed`: the result as `packResult` makes it, its buffer transferred (not cloned) to the main thread. */
export type CompileWorkerMessage = { type: 'stage'; stage: CompileStage; status: 'running' | 'ok' } | { type: 'done'; packed: Uint8Array };

/** Specs smaller than this compile on the calling thread (well under a second; a worker costs more to start). */
export const OFF_THREAD_MIN_BYTES = 512 * 1024;

/** The subset of `worker_threads.Worker` the runner uses. */
export interface CompileWorkerLike {
  on(event: 'message', fn: (m: CompileWorkerMessage) => void): unknown;
  on(event: 'error', fn: (e: Error & { code?: string }) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

/** A finished compile: the result, and the same result packed (what the wizard cache keeps). */
export interface Compiled {
  result: CompileResult;
  packed: Buffer;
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

export function unpackResult(b: Uint8Array): CompileResult {
  return deserialize(gunzipSync(b)) as CompileResult;
}

const gunzipAsync = promisify(gunzip);

/** `unpackResult` with the gunzip on the libuv pool (R-04: only the deserialize runs on the request thread). */
export async function unpackResultAsync(b: Uint8Array): Promise<CompileResult> {
  return deserialize(await gunzipAsync(b)) as CompileResult;
}

/** The error of a compile that ran out of its heap: a clear import error, never a dead instance (R-02). */
export function compileTooLarge(maxHeapMb: number, sizeBytes: number): AppError {
  return new AppError(
    'spec_too_large',
    `The spec is too large to compile in this deployment's memory: compiling it (${(sizeBytes / MB).toFixed(1)} MB) needed more than the ${maxHeapMb} MB the compiler may use. Give the server more memory (or set COMPILE_MAX_HEAP_MB), or import a smaller spec.`,
    { extensions: { reason: 'compile_memory', maxHeapMb } },
  );
}

export function defaultCompileWorker(job: CompileJob, resourceLimits: ResourceLimits): CompileWorkerLike {
  // dev runs the .ts sources through tsx (inherited execArgv), production runs dist/*.js or the bundle's compile-worker.js
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return new Worker(new URL(`./compile-worker${ext}`, import.meta.url), { workerData: job, resourceLimits }) as unknown as CompileWorkerLike;
}

type OnStage = (stage: CompileStage, status: 'running' | 'ok') => void;

const inProcess = (job: CompileJob, onStage?: OnStage) =>
  compile(job.input, { ...(onStage ? { onStage } : {}), ...(job.namespaceFromTitle ? { namespaceFor: (t: string) => previewNamespace(t, job.namespaceFromTitle!.graphqlEndpointHost) } : {}) });

export interface CompileRunnerOptions {
  /** Heap cap of a compile worker (MB). Default: `defaultCompileHeapMb()`. */
  maxHeapMb?: number;
  /** Large compiles waiting beyond this many are refused (503) instead of queued. */
  maxQueued?: number;
  workerFactory?: (job: CompileJob, limits: ResourceLimits) => CompileWorkerLike;
  log?: { warn: (o: object, m: string) => void; info?: (o: object, m: string) => void };
}

/**
 * Every compile of the server (R-02, R-04): import previews, Finish, re-imports, overlay validation and publish,
 * rebuilds and the compiler-upgrade sweep. A large spec compiles on a worker thread, so the replica keeps
 * answering, one at a time per process (a FIFO queue), so two large compiles never hold memory together. The
 * worker's heap is capped (`resourceLimits`): a compile that needs more fails with a `spec_too_large` error
 * instead of the container running out of memory. The result comes back packed (a transferred buffer, not a
 * structured clone of the object graph). Small specs compile in place, outside the queue.
 */
export class CompileRunner {
  private maxHeapMb: number;
  private maxQueued: number;
  private workerFactory: (job: CompileJob, limits: ResourceLimits) => CompileWorkerLike;
  private log: CompileRunnerOptions['log'];
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private active = 0;

  constructor(opts: CompileRunnerOptions = {}) {
    this.maxHeapMb = opts.maxHeapMb ?? defaultCompileHeapMb();
    this.maxQueued = opts.maxQueued ?? 16;
    this.workerFactory = opts.workerFactory ?? defaultCompileWorker;
    this.log = opts.log;
  }

  /** Boot-time settings (deps.ts); tests swap the worker factory. */
  configure(opts: CompileRunnerOptions): void {
    if (opts.maxHeapMb !== undefined) this.maxHeapMb = opts.maxHeapMb;
    if (opts.maxQueued !== undefined) this.maxQueued = opts.maxQueued;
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

  async compile(job: CompileJob, opts: { onStage?: OnStage } = {}): Promise<Compiled> {
    if (job.input.spec.bytes.byteLength < OFF_THREAD_MIN_BYTES) {
      const result = await inProcess(job, opts.onStage);
      return { result, packed: packResult(result) };
    }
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

  /** Compile one job on a worker; packed result unpacked here (the only full copy on this thread). */
  private async onWorker(job: CompileJob, onStage?: OnStage): Promise<Compiled> {
    const limits: ResourceLimits = { maxOldGenerationSizeMb: this.maxHeapMb };
    let w: CompileWorkerLike;
    try {
      w = this.workerFactory(job, limits);
    } catch (err) {
      this.log?.warn({ err }, 'compile worker unavailable; compiling in place');
      const result = await inProcess(job, onStage);
      return { result, packed: packResult(result) };
    }
    const packed = await new Promise<Buffer | null>((resolve, reject) => {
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
        else settle(() => resolve(Buffer.from(m.packed.buffer, m.packed.byteOffset, m.packed.byteLength)));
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
    if (!packed) {
      const result = await inProcess(job, onStage);
      return { result, packed: packResult(result) };
    }
    return { result: await unpackResultAsync(packed), packed };
  }
}

/** The process-wide runner: one large compile at a time per process. Configured at boot (deps.ts). */
export const compileRunner = new CompileRunner();
