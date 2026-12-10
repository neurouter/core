import { EventEmitter } from 'node:events';
import { compile } from '@neurouter/compiler';
import { compileRunner, packBuild, packResult, type CompileJob, type CompileWorkerLike } from '../../controlplane/servers/compile-runner.js';
import { previewNamespace } from '../../controlplane/servers/preview-naming.js';

/**
 * Tests compile large specs in this thread, through the runner's queue and message protocol, instead of a child
 * process: under the test runner a compile process loads the TypeScript sources (about a second each, more on a
 * busy CI machine). `compile-runner.test.ts` covers the child process itself with its own runners.
 */
export function inProcessCompileWorker(job: CompileJob): CompileWorkerLike {
  const ee = new EventEmitter();
  setImmediate(() => {
    compile(job.input, {
      onStage: (stage, status) => ee.emit('message', { type: 'stage', stage, status }),
      ...(job.namespaceFromTitle ? { namespaceFor: (t: string) => previewNamespace(t, job.namespaceFromTitle!.graphqlEndpointHost) } : {}),
    }).then(
      (r) => ee.emit('message', { type: 'done', packed: packResult(r), build: packBuild(r) }),
      (err: Error) => ee.emit('error', err),
    );
  });
  return { on: (event: string, fn: (...a: never[]) => void) => ee.on(event, fn as (...a: unknown[]) => void), terminate: async () => 0 } as CompileWorkerLike;
}

compileRunner.configure({ workerFactory: inProcessCompileWorker });
