import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SocketExecutor } from './client.js';
import { parseNetworkIsolation, setupWorkerIsolation, verifyWorkerNamespaces, WorkerIsolationError } from './isolation.js';
import { resolveMontyBinary, sha256File } from './monty-info.js';
import { MontyRunner } from './monty-runner.js';
import { ExecutorServer } from './server.js';
import { fakeHost, request } from './test/helpers.js';
import type { ExecLogger } from './types.js';

const TOKEN = 't'.repeat(40);
const linux = process.platform === 'linux';
const silent: ExecLogger = { debug() {}, info() {}, warn() {}, error() {} };
/** Whether this machine lets the executor isolate workers (unprivileged user + network namespaces; not everywhere). */
const userns = ((): boolean => {
  if (!linux) return false;
  const iso = setupWorkerIsolation({ mode: 'auto', montyBinaryPath: '/bin/true', logger: silent });
  iso.dispose();
  return iso.active;
})();

function recordingLogger() {
  const lines: { level: string; msg: string; obj: object }[] = [];
  const at =
    (level: string) =>
    (obj: object, msg = '') =>
      void lines.push({ level, msg, obj });
  const log: ExecLogger = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
  return { log, lines };
}

describe('worker network isolation: settings', () => {
  it('parses the mode, defaulting to auto', () => {
    expect(parseNetworkIsolation(undefined)).toBe('auto');
    expect(parseNetworkIsolation('')).toBe('auto');
    expect(parseNetworkIsolation('Required')).toBe('required');
    expect(parseNetworkIsolation('off')).toBe('off');
    expect(() => parseNetworkIsolation('yes')).toThrow(/required, auto or off/);
  });

  it('off: workers start from the binary itself, with a warning', () => {
    const { log, lines } = recordingLogger();
    const iso = setupWorkerIsolation({ mode: 'off', montyBinaryPath: '/bin/monty', logger: log });
    expect(iso).toMatchObject({ active: false, binaryPath: '/bin/monty', detail: 'off' });
    expect(lines.some((l) => l.level === 'warn' && /isolation is off/.test(l.msg))).toBe(true);
  });

  it('where namespaces are missing: auto warns and runs unisolated, required refuses', () => {
    const { log, lines } = recordingLogger();
    const auto = setupWorkerIsolation({ mode: 'auto', montyBinaryPath: '/bin/monty', logger: log, platform: 'darwin' });
    expect(auto.active).toBe(false);
    expect(auto.detail).toMatch(/needs Linux namespaces/);
    expect(lines.some((l) => l.level === 'warn' && /share the executor's network/.test(l.msg))).toBe(true);
    expect(() => setupWorkerIsolation({ mode: 'required', montyBinaryPath: '/bin/monty', logger: log, platform: 'darwin' })).toThrow(WorkerIsolationError);
  });

  it('required without an unshare command refuses', () => {
    const { log } = recordingLogger();
    expect(() => setupWorkerIsolation({ mode: 'required', montyBinaryPath: '/bin/monty', logger: log, platform: 'linux', unsharePath: '/nonexistent/unshare' })).toThrow(/unshare command/);
  });

  it.runIf(linux)('the self-test catches a wrapper that does not isolate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nr-fake-unshare-'));
    try {
      // drops its options and runs the command in the current namespaces
      const fake = join(dir, 'unshare');
      writeFileSync(fake, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
      const { log } = recordingLogger();
      expect(() => setupWorkerIsolation({ mode: 'required', montyBinaryPath: '/bin/monty', logger: log, unsharePath: fake })).toThrow(/share the executor network namespace/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(userns)('worker network isolation: live (Linux with user namespaces)', () => {
  it('starts every worker in its own network namespace, and scripts still run', async () => {
    const runner = await MontyRunner.create({ poolMax: 2, prewarm: 1, networkIsolation: 'required' });
    try {
      expect(runner.workerNetwork).toBe('isolated');
      expect(verifyWorkerNamespaces(resolveMontyBinary())).toBeGreaterThan(0);
      const r = await runner.run(request('return 6 * 7'), fakeHost(), new AbortController().signal);
      expect(r).toMatchObject({ status: 'ok', value: 42 });
      expect(runner.health()).toMatchObject({ ok: true, workerNetwork: 'isolated' });
    } finally {
      await runner.close();
    }
  });

  it('writes a private wrapper that execs the pinned binary', () => {
    const { log } = recordingLogger();
    const iso = setupWorkerIsolation({ mode: 'required', montyBinaryPath: resolveMontyBinary(), logger: log });
    try {
      expect(iso.active).toBe(true);
      expect(statSync(iso.binaryPath).mode & 0o777).toBe(0o500);
      expect(iso.prefix).toContain('--net');
    } finally {
      iso.dispose();
    }
    expect(existsSync(iso.binaryPath)).toBe(false);
  });
});

describe.runIf(!userns)('worker network isolation: required where it is unavailable', () => {
  it('MontyRunner refuses to start, naming the binary checksum', async () => {
    const err = await MontyRunner.create({ poolMax: 1, prewarm: 0, networkIsolation: 'required' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkerIsolationError);
    expect((err as WorkerIsolationError).binarySha256).toBe(sha256File(resolveMontyBinary()));
  });
});

describe('an executor that refuses scripts (fail closed)', () => {
  let dir: string;
  let server: ExecutorServer;
  let client: SocketExecutor;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nr-exec-refuse-'));
    server = new ExecutorServer({ runner: null, token: TOKEN, unavailable: 'worker network isolation is required but unavailable: test', montyBinarySha256: 'abc' });
    await server.listen({ socketPath: join(dir, 'e.sock') });
    client = new SocketExecutor({ address: { socketPath: join(dir, 'e.sock') }, token: TOKEN, expectedMontySha256: 'abc' });
  });
  afterAll(async () => {
    await client.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers hello, and health says why it is unavailable', async () => {
    const h = await client.health();
    expect(h.ok).toBe(false);
    expect(h.detail).toMatch(/refuses scripts: worker network isolation is required but unavailable/);
  });

  it('refuses runs without running anything', async () => {
    const host = fakeHost();
    const r = await client.run(request('return 1'), host, new AbortController().signal);
    expect(r).toMatchObject({ status: 'crashed', error: { type: 'executor_unavailable' } });
    expect(r.error?.message).toMatch(/isolation/);
    expect(host.calls).toHaveLength(0);
  });

  it('the executor itself refuses a run from a client that ignores the refusal', async () => {
    await client.connect();
    // a client that doesn't know the field (an older server) still sends the run
    delete (client.helloAck as { unavailable?: string }).unavailable;
    const r = await client.run(request('return 1'), fakeHost(), new AbortController().signal);
    expect(r).toMatchObject({ status: 'crashed', error: { type: 'executor_unavailable', message: expect.stringMatching(/isolation/) } });
  });
});
