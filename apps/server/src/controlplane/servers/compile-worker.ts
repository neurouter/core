/**
 * Compile worker thread (P1-22). Compiling a large spec (Stripe: 612 operations) keeps a CPU busy for 20 s or
 * more, mostly in synchronous code; on the main thread that stalled every request of the replica, the wizard's
 * progress polling included. One worker per compile: `workerData` is a `CompileJob`.
 *
 * Messages out: { type: 'stage', stage, status } | { type: 'done', result }
 */
import { parentPort, workerData } from 'node:worker_threads';
import { compile } from '@neurouter/compiler';
import type { CompileJob, CompileWorkerMessage } from './compile-runner.js';
import { previewNamespace } from './preview-naming.js';

const job = workerData as CompileJob;
const post = (m: CompileWorkerMessage) => parentPort!.postMessage(m);
const result = await compile(job.input, {
  onStage: (stage, status) => post({ type: 'stage', stage, status }),
  ...(job.namespaceFromTitle ? { namespaceFor: (title: string) => previewNamespace(title, job.namespaceFromTitle!.graphqlEndpointHost) } : {}),
});
post({ type: 'done', result });
