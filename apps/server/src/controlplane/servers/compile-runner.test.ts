import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import type { CompileResult } from '@neurouter/compiler';
import { CompileRunner, defaultCompileHeapMb, OFF_THREAD_MIN_BYTES, packResult, unpackResult, type CompileJob, type CompileWorkerLike, type CompileWorkerMessage } from './compile-runner.js';

const spec = (title: string, pad = 0) => Buffer.from(`openapi: 3.1.0\ninfo: {title: ${title}, version: "1"}\npaths:\n  /a:\n    get: {operationId: listA, description: "${'x'.repeat(pad)}", responses: {"200": {description: ok}}}\n`);
const job = (bytes: Buffer, fromTitle = true): CompileJob => ({ input: { spec: { bytes }, namespace: 'preview' }, ...(fromTitle ? { namespaceFromTitle: { graphqlEndpointHost: null } } : {}) });
const fakeResult = (title: string) => ({ ok: true, title, tools: [], baseTools: [{ key: 'x' }], diagnostics: [] }) as unknown as CompileResult;

class FakeWorker extends EventEmitter implements CompileWorkerLike {
  terminated = false;
  limits: unknown = null;
  async terminate() {
    this.terminated = true;
    return 0;
  }
  send(m: CompileWorkerMessage) {
    this.emit('message', m);
  }
  done(r: CompileResult) {
    const packed = packResult(r);
    this.send({ type: 'done', packed: new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength) });
  }
}

describe('CompileRunner (P1-22, R-02, R-04)', () => {
  it('compiles a small spec in place, named after its title, outside the queue', async () => {
    const runner = new CompileRunner({ workerFactory: () => { throw new Error('no worker for small specs'); } });
    const stages: string[] = [];
    const { result: r, packed } = await runner.compile(job(spec('Small Pets')), { onStage: (s, st) => stages.push(`${s}:${st}`) });
    expect(r.ok).toBe(true);
    expect(r.tools[0]!.pyName).toBe('small_pets.list_a');
    expect(unpackResult(packed).tools[0]!.pyName).toBe('small_pets.list_a');
    expect(stages).toEqual(['parse:running', 'parse:ok', 'validate:running', 'validate:ok', 'normalize:running', 'normalize:ok', 'generate:running', 'generate:ok']);
  });

  it('runs a large spec on a heap-capped worker, forwarding stages; the packed result drops baseTools', async () => {
    const w = new FakeWorker();
    const runner = new CompileRunner({ maxHeapMb: 777, workerFactory: (_j, limits) => ((w.limits = limits), w) });
    const stages: string[] = [];
    const p = runner.compile(job(spec('Big', OFF_THREAD_MIN_BYTES)), { onStage: (s, st) => stages.push(`${s}:${st}`) });
    await new Promise((r) => setImmediate(r));
    expect(w.limits).toEqual({ maxOldGenerationSizeMb: 777 });
    w.send({ type: 'stage', stage: 'parse', status: 'running' });
    w.send({ type: 'stage', stage: 'parse', status: 'ok' });
    w.done(fakeResult('Big'));
    const out = await p;
    expect(out.result).toMatchObject({ ok: true, title: 'Big', baseTools: [] });
    expect(unpackResult(out.packed).title).toBe('Big');
    expect(stages).toEqual(['parse:running', 'parse:ok']);
    expect(w.terminated).toBe(true);
  });

  it('runs one large compile at a time per process (FIFO), and a failed one does not block the next', async () => {
    const workers: FakeWorker[] = [];
    const runner = new CompileRunner({ workerFactory: () => (workers.push(new FakeWorker()), workers.at(-1)!) });
    const order: string[] = [];
    const a = runner.compile(job(spec('A', OFF_THREAD_MIN_BYTES))).then((c) => order.push(c.result.title), () => order.push('A failed'));
    const b = runner.compile(job(spec('B', OFF_THREAD_MIN_BYTES))).then((c) => order.push(c.result.title));
    const c = runner.compile(job(spec('C', OFF_THREAD_MIN_BYTES))).then((x) => order.push(x.result.title));
    await new Promise((r) => setImmediate(r));
    // only the first has a worker; the others wait
    expect(workers).toHaveLength(1);
    expect(runner.load).toEqual({ running: 1, queued: 2 });
    workers[0]!.send({ type: 'stage', stage: 'parse', status: 'running' });
    workers[0]!.emit('exit', 1);
    await a;
    await new Promise((r) => setImmediate(r));
    expect(workers).toHaveLength(2);
    workers[1]!.done(fakeResult('B'));
    await b;
    await new Promise((r) => setImmediate(r));
    workers[2]!.done(fakeResult('C'));
    await c;
    await runner.idle();
    expect(order).toEqual(['A failed', 'B', 'C']);
    expect(runner.load).toEqual({ running: 0, queued: 0 });
  });

  it('refuses a large compile with 503 when the queue is full', async () => {
    const w = new FakeWorker();
    const runner = new CompileRunner({ maxQueued: 1, workerFactory: () => w });
    const first = runner.compile(job(spec('One', OFF_THREAD_MIN_BYTES)));
    await new Promise((r) => setImmediate(r));
    const second = runner.compile(job(spec('Two', OFF_THREAD_MIN_BYTES)));
    await expect(runner.compile(job(spec('Three', OFF_THREAD_MIN_BYTES)))).rejects.toMatchObject({ code: 'service_unavailable', status: 503 });
    w.done(fakeResult('One'));
    await first;
    await new Promise((r) => setImmediate(r));
    w.done(fakeResult('Two'));
    await second;
  });

  it('compiles in place when the worker cannot start, and fails when it dies mid-compile', async () => {
    const w = new FakeWorker();
    const runner = new CompileRunner({ workerFactory: () => w });
    const p = runner.compile(job(spec('Fallback Pets', OFF_THREAD_MIN_BYTES)));
    await new Promise((r) => setImmediate(r));
    w.emit('error', new Error('Cannot find module'));
    const { result: r } = await p;
    expect(r.ok).toBe(true);
    expect(r.tools[0]!.pyName).toBe('fallback_pets.list_a');
    const w2 = new FakeWorker();
    const runner2 = new CompileRunner({ workerFactory: () => w2 });
    const p2 = runner2.compile(job(spec('Dies', OFF_THREAD_MIN_BYTES)));
    await new Promise((r) => setImmediate(r));
    w2.send({ type: 'stage', stage: 'parse', status: 'running' });
    w2.emit('exit', 134);
    await expect(p2).rejects.toThrow(/exited \(134\)/);
  });

  it('R-02: a worker that runs out of its heap fails the compile with spec_too_large; the process lives on', async () => {
    // a real worker thread with the runner's resource limits, allocating until V8 stops it
    const runner = new CompileRunner({
      maxHeapMb: 64,
      workerFactory: (_j, limits) => new Worker('const a = []; for (;;) a.push(new Array(1e5).fill({ x: Math.random() }));', { eval: true, resourceLimits: limits }) as unknown as CompileWorkerLike,
    });
    const err = await runner.compile(job(spec('Huge', OFF_THREAD_MIN_BYTES))).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'spec_too_large', status: 422, extensions: { reason: 'compile_memory', maxHeapMb: 64 } });
    expect((err as Error).message).toMatch(/^The spec is too large to compile in this deployment's memory: .*64 MB/);
    // the next compile still runs
    const { result } = await runner.compile(job(spec('Small After')));
    expect(result.ok).toBe(true);
  }, 30_000);

  it('caps the worker heap at a quarter of the memory, between 512 MB and 2 GB', () => {
    const GiB = 1024 ** 3;
    expect(defaultCompileHeapMb(4 * GiB)).toBe(1024);
    expect(defaultCompileHeapMb(1 * GiB)).toBe(512);
    expect(defaultCompileHeapMb(32 * GiB)).toBe(2048);
  });
});
