import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { CompileResult } from '@neurouter/compiler';
import { compileOffThread, OFF_THREAD_MIN_BYTES, type CompileJob, type CompileWorkerLike, type CompileWorkerMessage } from './compile-runner.js';

const spec = (title: string, pad = 0) => Buffer.from(`openapi: 3.1.0\ninfo: {title: ${title}, version: "1"}\npaths:\n  /a:\n    get: {operationId: listA, description: "${'x'.repeat(pad)}", responses: {"200": {description: ok}}}\n`);
const job = (bytes: Buffer, fromTitle = true): CompileJob => ({ input: { spec: { bytes }, namespace: 'preview' }, ...(fromTitle ? { namespaceFromTitle: { graphqlEndpointHost: null } } : {}) });

class FakeWorker extends EventEmitter implements CompileWorkerLike {
  terminated = false;
  async terminate() {
    this.terminated = true;
    return 0;
  }
  send(m: CompileWorkerMessage) {
    this.emit('message', m);
  }
}

describe('compileOffThread (P1-22)', () => {
  it('compiles a small spec in place, named after its title', async () => {
    const stages: string[] = [];
    const r = await compileOffThread(job(spec('Small Pets')), { onStage: (s, st) => stages.push(`${s}:${st}`), workerFactory: () => { throw new Error('no worker for small specs'); } });
    expect(r.ok).toBe(true);
    expect(r.tools[0]!.pyName).toBe('small_pets.list_a');
    expect(stages).toEqual(['parse:running', 'parse:ok', 'validate:running', 'validate:ok', 'normalize:running', 'normalize:ok', 'generate:running', 'generate:ok']);
  });

  it('runs a large spec on a worker, forwarding its stages, and stops the worker when done', async () => {
    const w = new FakeWorker();
    const stages: string[] = [];
    const p = compileOffThread(job(spec('Big', OFF_THREAD_MIN_BYTES)), { onStage: (s, st) => stages.push(`${s}:${st}`), workerFactory: () => w });
    w.send({ type: 'stage', stage: 'parse', status: 'running' });
    w.send({ type: 'stage', stage: 'parse', status: 'ok' });
    const result = { ok: true, tools: [] } as unknown as CompileResult;
    w.send({ type: 'done', result });
    expect(await p).toBe(result);
    expect(stages).toEqual(['parse:running', 'parse:ok']);
    expect(w.terminated).toBe(true);
  });

  it('compiles in place when the worker cannot start, and fails when it dies mid-compile', async () => {
    const w = new FakeWorker();
    const p = compileOffThread(job(spec('Fallback Pets', OFF_THREAD_MIN_BYTES)), { workerFactory: () => w });
    w.emit('error', new Error('Cannot find module'));
    const r = await p;
    expect(r.ok).toBe(true);
    expect(r.tools[0]!.pyName).toBe('fallback_pets.list_a');
    const w2 = new FakeWorker();
    const p2 = compileOffThread(job(spec('Dies', OFF_THREAD_MIN_BYTES)), { workerFactory: () => w2 });
    w2.send({ type: 'stage', stage: 'parse', status: 'running' });
    w2.emit('exit', 134);
    await expect(p2).rejects.toThrow(/exited \(134\)/);
  });
});
