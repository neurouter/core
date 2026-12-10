/**
 * Compile process (P1-22, R-02, N-6). Compiling a large spec (Stripe: 612 operations) keeps a CPU busy for 20 s or
 * more, mostly in synchronous code; on the main thread that stalled every request of the replica, the wizard's
 * progress polling included. `CompileRunner` forks one process per compile (`defaultCompileWorker`) with a capped
 * heap, no V8 background threads and a lower priority, and sends it `{ type: 'compile', job }` (a `CompileJob`).
 *
 * Messages out: { type: 'stage', stage, status } | { type: 'done', packed, build }. The result is packed here
 * (`packResult`: serialized and gzipped; `packBuild`: what a build stores), so the server gets two compact buffers
 * instead of the whole object graph.
 */
import { compile } from '@neurouter/compiler';
import { packBuild, packResult, type CompileJob, type CompileWorkerMessage } from './compile-runner.js';
import { previewNamespace } from './preview-naming.js';

// the server went away (or gave up on this compile): nobody reads the result
process.on('disconnect', () => process.exit(0));

const send = (m: CompileWorkerMessage) => new Promise<void>((resolve, reject) => process.send!(m, undefined, undefined, (err: Error | null) => (err ? reject(err) : resolve())));

async function run(job: CompileJob): Promise<void> {
  const result = await compile(job.input, {
    onStage: (stage, status) => void send({ type: 'stage', stage, status }).catch(() => undefined),
    ...(job.namespaceFromTitle ? { namespaceFor: (title: string) => previewNamespace(title, job.namespaceFromTitle!.graphqlEndpointHost) } : {}),
  });
  const build = packBuild(result);
  const packed = packResult(result);
  await send({ type: 'done', packed, build });
}

process.once('message', (m: { type: 'compile'; job: CompileJob }) => {
  run(m.job).catch((err: unknown) => {
    process.stderr.write(`compile failed: ${(err as Error)?.stack ?? String(err)}\n`);
    process.exit(1);
  });
});
