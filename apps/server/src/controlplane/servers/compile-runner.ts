import { Worker } from 'node:worker_threads';
import { compile, type CompileResult, type CompileStage } from '@neurouter/compiler';
import type { CompileInput } from '@neurouter/shared';
import { previewNamespace } from './preview-naming.js';

/** A compile to run: the compiler input, and whether to name the namespace after the API title (previews). */
export interface CompileJob {
  input: CompileInput;
  namespaceFromTitle?: { graphqlEndpointHost: string | null };
}

export type CompileWorkerMessage = { type: 'stage'; stage: CompileStage; status: 'running' | 'ok' } | { type: 'done'; result: CompileResult };

/** Specs smaller than this compile on the calling thread (well under a second; a worker costs more to start). */
export const OFF_THREAD_MIN_BYTES = 512 * 1024;

/** The subset of `worker_threads.Worker` the runner uses. */
export interface CompileWorkerLike {
  on(event: 'message', fn: (m: CompileWorkerMessage) => void): unknown;
  on(event: 'error', fn: (e: Error) => void): unknown;
  on(event: 'exit', fn: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

export function defaultCompileWorker(job: CompileJob): CompileWorkerLike {
  // dev runs the .ts sources through tsx (inherited execArgv), production runs dist/*.js or the bundle's compile-worker.js
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return new Worker(new URL(`./compile-worker${ext}`, import.meta.url), { workerData: job }) as unknown as CompileWorkerLike;
}

const inProcess = (job: CompileJob, onStage?: (stage: CompileStage, status: 'running' | 'ok') => void) =>
  compile(job.input, { ...(onStage ? { onStage } : {}), ...(job.namespaceFromTitle ? { namespaceFor: (t: string) => previewNamespace(t, job.namespaceFromTitle!.graphqlEndpointHost) } : {}) });

/**
 * Compiles a large spec on a worker thread, so the replica keeps answering (the wizard polls the stages) while it
 * runs; small specs compile in place. A worker that cannot start (no worker support, a test runner without the
 * TypeScript loader) falls back to compiling in place.
 */
export async function compileOffThread(
  job: CompileJob,
  opts: { onStage?: (stage: CompileStage, status: 'running' | 'ok') => void; workerFactory?: (job: CompileJob) => CompileWorkerLike; log?: { warn: (o: object, m: string) => void } } = {},
): Promise<CompileResult> {
  if (job.input.spec.bytes.byteLength < OFF_THREAD_MIN_BYTES) return inProcess(job, opts.onStage);
  let w: CompileWorkerLike;
  try {
    w = (opts.workerFactory ?? defaultCompileWorker)(job);
  } catch (err) {
    opts.log?.warn({ err }, 'compile worker unavailable; compiling in place');
    return inProcess(job, opts.onStage);
  }
  return new Promise<CompileResult>((resolve, reject) => {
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
      if (m.type === 'stage') opts.onStage?.(m.stage, m.status);
      else settle(() => resolve(m.result));
    });
    w.on('error', (err) => {
      // a worker that failed before its first message never compiled anything: compile here instead
      if (!started) {
        opts.log?.warn({ err }, 'compile worker failed to start; compiling in place');
        settle(() => void inProcess(job, opts.onStage).then(resolve, reject));
      } else settle(() => reject(err));
    });
    w.on('exit', (code) => settle(() => reject(new Error(`the compile worker exited (${code}) before it finished`))));
  });
}
