/**
 * Compile worker thread (P1-22, R-02). Compiling a large spec (Stripe: 612 operations) keeps a CPU busy for 20 s or
 * more, mostly in synchronous code; on the main thread that stalled every request of the replica, the wizard's
 * progress polling included. One worker per compile, run by `CompileRunner` with a capped heap: `workerData` is
 * a `CompileJob`.
 *
 * Messages out: { type: 'stage', stage, status } | { type: 'done', packed }. The result is packed here
 * (`packResult`: serialized and gzipped) and its buffer transferred, so the main thread gets one compact copy
 * instead of a structured clone of the whole object graph.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { compile } from '@neurouter/compiler';
import { packResult, type CompileJob, type CompileWorkerMessage } from './compile-runner.js';
import { previewNamespace } from './preview-naming.js';

const job = workerData as CompileJob;
const post = (m: CompileWorkerMessage, transfer: ArrayBuffer[] = []) => parentPort!.postMessage(m, transfer);
// packed straight away: the result object is garbage once serialized
const packed = packResult(
  await compile(job.input, {
    onStage: (stage, status) => post({ type: 'stage', stage, status }),
    ...(job.namespaceFromTitle ? { namespaceFor: (title: string) => previewNamespace(title, job.namespaceFromTitle!.graphqlEndpointHost) } : {}),
  }),
);
// a buffer of its own (a small Buffer can sit in a shared pool), so it can be transferred
const own = packed.byteOffset === 0 && packed.byteLength === packed.buffer.byteLength ? packed : Buffer.from(packed);
post({ type: 'done', packed: own }, [own.buffer as ArrayBuffer]);
