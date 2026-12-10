import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { CompileResult } from '@neurouter/compiler';
import { childCompileWorker, CompileRunner, compileExecArgv, defaultCompileHeapMb, defaultCompileWorker, dutyCycle, OFF_THREAD_MIN_BYTES, packBuild, packResult, unpackBuild, unpackResult, type CompileJob, type CompileWorkerLike, type CompileWorkerMessage } from './compile-runner.js';

const spec = (title: string, pad = 0) => Buffer.from(`openapi: 3.1.0\ninfo: {title: ${title}, version: "1"}\npaths:\n  /a:\n    get: {operationId: listA, description: "${'x'.repeat(pad)}", responses: {"200": {description: ok}}}\n`);
const job = (bytes: Buffer, fromTitle = true): CompileJob => ({ input: { spec: { bytes }, namespace: 'preview' }, ...(fromTitle ? { namespaceFromTitle: { graphqlEndpointHost: null } } : {}) });
const fakeResult = (title: string) => ({ ok: true, title, tools: [], baseTools: [{ key: 'x' }], diagnostics: [], pythonStubs: {}, lint: { score: 0 } }) as unknown as CompileResult;
const u8 = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
/** A real child process running `code`, as the runner sees a compile process. */
const child = (code: string, execArgv: string[] = []) => childCompileWorker(spawn(process.execPath, [...execArgv, '-e', code], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));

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
    this.send({ type: 'done', packed: u8(packResult(r)), build: u8(packBuild(r)) });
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

  it('R-02: a compile process that runs out of its heap fails the compile with spec_too_large; the server lives on', async () => {
    // a real child process with the runner's heap cap, allocating until V8 stops it
    const runner = new CompileRunner({
      maxHeapMb: 64,
      workerFactory: (_j, limits) => child('const a = []; for (;;) a.push(new Array(1e5).fill({ x: Math.random() }));', [`--max-old-space-size=${limits.maxOldGenerationSizeMb}`]),
    });
    const err = await runner.compile(job(spec('Huge', OFF_THREAD_MIN_BYTES))).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'spec_too_large', status: 422, extensions: { reason: 'compile_memory', maxHeapMb: 64 } });
    expect((err as Error).message).toMatch(/^The spec is too large to compile in this deployment's memory: .*64 MB/);
    // the next compile still runs
    const { result } = await runner.compile(job(spec('Small After')));
    expect(result.ok).toBe(true);
  }, 30_000);

  it('compiles in place when the compile process dies before it starts (a missing entry, a bad flag)', async () => {
    const runner = new CompileRunner({ workerFactory: () => child('process.exit(3)') });
    const { result } = await runner.compile(job(spec('Fallback Child', OFF_THREAD_MIN_BYTES)));
    expect(result.tools[0]!.pyName).toBe('fallback_child.list_a');
  }, 30_000);

  it('N-6: a compile process runs with the heap cap and without V8 background threads, not with the server\'s inspector or telemetry preload', () => {
    const prod = ['--max-semi-space-size=16', '--import', './apps/server/dist/instrumentation.js', '--max-old-space-size=3000', '--inspect=9229'];
    expect(compileExecArgv(1024, prod)).toEqual(['--max-semi-space-size=16', '--max-old-space-size=1024', '--single-threaded']);
    const dev = ['--require', '/x/tsx/dist/preflight.cjs', '--import', 'file:///x/tsx/dist/loader.mjs', '--conditions=@neurouter/source'];
    expect(compileExecArgv(512, dev, true)).toEqual([...dev, '--max-old-space-size=512', '--single-threaded']);
    // the .ts sources outside a dev server (tests) get the TypeScript loader
    expect(compileExecArgv(512, [], true)).toEqual(['--import', 'tsx', '--conditions=@neurouter/source', '--max-old-space-size=512', '--single-threaded']);
  });

  it('N-6: a large spec compiles in a child process (not a thread of the server), stages and result as before', async () => {
    const forked: string[][] = [];
    const warnings: string[] = [];
    const runner = new CompileRunner({ maxHeapMb: 512, log: { warn: (_o, m) => warnings.push(m) }, workerFactory: (j, limits) => (forked.push(compileExecArgv(limits.maxOldGenerationSizeMb!, process.execArgv, true)), defaultCompileWorker(j, limits)) });
    const stages: string[] = [];
    const { result, packed, build } = await runner.compile(job(spec('Child Pets', OFF_THREAD_MIN_BYTES)), { onStage: (s, st) => stages.push(`${s}:${st}`) });
    // compiled by the child, not in place after a failed start
    expect(warnings).toEqual([]);
    expect(forked).toHaveLength(1);
    expect(forked[0]!.slice(-2)).toEqual(['--max-old-space-size=512', '--single-threaded']);
    expect(result.tools[0]!.pyName).toBe('child_pets.list_a');
    expect(unpackResult(packed).title).toBe('Child Pets');
    expect(stages).toEqual(['parse:running', 'parse:ok', 'validate:running', 'validate:ok', 'normalize:running', 'normalize:ok', 'generate:running', 'generate:ok']);
    const pack = await unpackBuild(build);
    expect(pack).toMatchObject({ ok: true, title: 'Child Pets', toolCount: 1, visibleCount: 1 });
    expect(JSON.parse(pack.tools[0]!)).toMatchObject({ pyName: 'child_pets.list_a' });
  }, 60_000);

  it.skipIf(process.platform === 'win32')('N-6: a compile process gets its share of one CPU: paused for the rest of each period, resumed when it ends', async () => {
    // a busy child that reports the CPU it used over ~1.5 s of wall time
    const busy = spawn(process.execPath, ['-e', "const t0 = Date.now(); const c0 = process.cpuUsage(); while (Date.now() - t0 < 1500) {} const c = process.cpuUsage(c0); process.send((c.user + c.system) / 1000 / (Date.now() - t0), () => process.exit(0));"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const stop = dutyCycle(busy, 0.3, 50);
    const share = await new Promise<number>((resolve) => busy.once('message', (m) => resolve(m as number)));
    stop();
    await new Promise((r) => busy.once('close', r));
    // ~0.3 of the wall time on the CPU (never the whole of it); a loaded machine only gives it less
    expect(share).toBeLessThan(0.6);
    // a share of 1 (or more) changes nothing
    expect(dutyCycle(busy, 1)).toBeTypeOf('function');
  }, 30_000);

  it('caps the worker heap at a quarter of the memory, between 512 MB and 2 GB', () => {
    const GiB = 1024 ** 3;
    expect(defaultCompileHeapMb(4 * GiB)).toBe(1024);
    expect(defaultCompileHeapMb(1 * GiB)).toBe(512);
    expect(defaultCompileHeapMb(32 * GiB)).toBe(2048);
  });
});
