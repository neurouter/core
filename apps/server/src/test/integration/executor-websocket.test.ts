import { ExecutorServer, MontyRunner, WebSocketExecutor } from '@neurouter/executor';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executorTransport, remoteExecutor } from '../../deps.js';
import { loadConfig } from '../../kernel/config/load.js';
import { createTestContext, type TestContext } from '../fakes/app-context.js';
import { bootServer, keyFor, mcpClient } from '../fakes/server.js';
import type { RunningServer } from '../../server.js';

const TOKEN = 'x'.repeat(48);

/** `NEUROUTER_EXECUTOR_MODE=remote` with a `ws://` URL: the executor runs as its own service behind a WebSocket endpoint. */
describe('remote executor over WebSocket', () => {
  let runner: MontyRunner;
  let exec: ExecutorServer;
  let url: string;
  let s: RunningServer;
  let t: TestContext;

  beforeAll(async () => {
    runner = await MontyRunner.create({ poolMax: 2, prewarm: 1 });
    exec = new ExecutorServer({ runner, token: TOKEN });
    url = (await exec.listen({ host: '127.0.0.1', port: 0, ws: true })).replace(/\/?$/, '/');
    const env = { NEUROUTER_EXECUTOR_MODE: 'remote', NEUROUTER_EXECUTOR_URL: url, NEUROUTER_EXECUTOR_TOKEN: TOKEN };
    s = await bootServer(env);
    t = await createTestContext(env);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
    await t?.close();
    await exec?.close();
    await runner?.close();
  });

  it('is ready at boot, lists run_script and runs a script end to end', async () => {
    const ready = (await (await fetch(`${s.url}/readyz`)).json()) as { checks: Record<string, { ok: boolean }> };
    expect(ready.checks.executor?.ok).toBe(true);
    const c = await mcpClient(s, 'petstore', 'dev', await keyFor(s, 'petstore', 'dev', ['tools:read', 'code:run']));
    try {
      expect((await c.listTools()).tools.map((x) => x.name)).toContain('run_script');
      const r = await c.callTool({ name: 'run_script', arguments: { code: 'return 6 * 7' } });
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      expect((r.structuredContent as { result: unknown }).result).toBe(42);
    } finally {
      await c.close();
    }
  });

  it('the console shows remote mode over WebSocket', async () => {
    const st = await t.json(t.admin, { url: '/api/settings' }, 200);
    expect(st.codeMode.executor).toMatchObject({ mode: 'remote', transport: 'websocket', ok: true, montyVersion: '1.7.0', poolMax: 2 });
    const info = await t.json(t.admin, { url: '/api/system/info' }, 200);
    expect(info.executor).toMatchObject({ mode: 'remote', transport: 'websocket', ok: true });
  });
});

describe('remote executor config', () => {
  const config = (env: Record<string, string>) => loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'sqlite::memory:', ...env });

  it('picks the WebSocket client for ws:// and wss:// URLs, and names the transport', async () => {
    const c = config({ NEUROUTER_EXECUTOR_MODE: 'remote', NEUROUTER_EXECUTOR_URL: 'wss://exec.example.run.app/', NEUROUTER_EXECUTOR_TOKEN: TOKEN, NEUROUTER_EXECUTOR_AUTH: 'gcp-id-token' });
    const ex = remoteExecutor(c);
    expect(ex).toBeInstanceOf(WebSocketExecutor);
    await ex.close();
    expect(executorTransport(c)).toBe('websocket');
    expect(c.env.NEUROUTER_EXECUTOR_IDLE_SEC).toBe(60);
    expect(executorTransport(config({ NEUROUTER_EXECUTOR_MODE: 'remote', NEUROUTER_EXECUTOR_URL: 'tcp://exec:7777', NEUROUTER_EXECUTOR_TOKEN: TOKEN }))).toBe('tcp');
    expect(executorTransport(config({ NEUROUTER_EXECUTOR_MODE: 'embedded' }))).toBe('child');
    expect(executorTransport(config({ NEUROUTER_EXECUTOR_MODE: 'off' }))).toBeNull();
  });

  it('refuses gcp-id-token auth without a WebSocket URL', () => {
    expect(() => config({ NEUROUTER_EXECUTOR_MODE: 'remote', NEUROUTER_EXECUTOR_URL: 'tcp://exec:7777', NEUROUTER_EXECUTOR_TOKEN: TOKEN, NEUROUTER_EXECUTOR_AUTH: 'gcp-id-token' })).toThrow(/NEUROUTER_EXECUTOR_AUTH/);
  });
});
