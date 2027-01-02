import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MontyRunner } from './monty-runner.js';
import { ExecutorServer } from './server.js';
import { fakeHost, request, STALE_SCRIPT } from './test/helpers.js';
import { GcpIdTokenSource, jwtExp, WebSocketExecutor } from './ws-client.js';

const TOKEN = 't'.repeat(40);
const signal = () => new AbortController().signal;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(20);
  return cond();
};
const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;

describe('ExecutorServer + WebSocketExecutor over WebSocket', () => {
  let runner: MontyRunner;
  let server: ExecutorServer;
  let url: string;
  let port: number;

  beforeAll(async () => {
    runner = await MontyRunner.create({ poolMax: 2, prewarm: 1 });
    server = new ExecutorServer({ runner, token: TOKEN });
    const where = await server.listen({ host: '127.0.0.1', port: 0, ws: true });
    port = Number(new URL(where).port);
    url = `ws://127.0.0.1:${port}/`;
  });
  afterAll(async () => {
    await server.close();
    await runner.close();
  });

  it('answers GET /healthz and refuses plain HTTP elsewhere', async () => {
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/x`)).status).toBe(426);
  });

  it('runs scripts with host calls, and multiplexes concurrent runs on one connection', async () => {
    const client = new WebSocketExecutor({ url, token: TOKEN });
    try {
      const host = fakeHost();
      const r = await client.run(request(STALE_SCRIPT), host, signal());
      expect(r).toMatchObject({ status: 'ok', value: { checked: 30, labelled: [1, 2] } });
      expect(host.calls).toHaveLength(3);
      const results = await Promise.all([1, 2, 3].map((n) => client.run(request(`return github.get_issue(owner="o", repo="r", issue_number=${n})["number"] if ${n} != 3 else ${n}`), fakeHost(), signal())));
      expect(results.map((x) => x.value)).toEqual([1, 2, 3]);
      expect(client.connections).toBe(1);
      expect(await client.health()).toMatchObject({ ok: true, montyVersion: '1.7.0', poolSize: 2, busy: 0, detail: 'connected' });
      expect(await client.identity()).toMatchObject({ montyVersion: '1.7.0', snapshots: true });
    } finally {
      await client.close();
    }
  });

  it('cancels a run', async () => {
    const client = new WebSocketExecutor({ url, token: TOKEN });
    const ac = new AbortController();
    const p = client.run(request('while True:\n    pass'), fakeHost(), ac.signal);
    setTimeout(() => ac.abort('stop'), 150);
    expect((await p).status).toBe('cancelled');
    await client.close();
  });

  it('rejects a client with the wrong token', async () => {
    const bad = new WebSocketExecutor({ url, token: 'w'.repeat(40), connectTimeoutMs: 300 });
    const r = await bad.run(request('return 1'), fakeHost(), signal());
    expect(r).toMatchObject({ status: 'crashed', error: { type: 'executor_unavailable' } });
    expect(r.error?.message).toMatch(/unauthorized/);
    expect(await bad.health()).toMatchObject({ ok: false });
    await bad.close();
  });

  it('closes an idle connection, stays healthy without reconnecting, and reconnects for the next run', async () => {
    const client = new WebSocketExecutor({ url, token: TOKEN, idleCloseMs: 100 });
    try {
      expect((await client.run(request('return 1'), fakeHost(), signal())).value).toBe(1);
      expect(client.connections).toBe(1);
      expect(await until(() => client.connections === 0)).toBe(true);
      expect(await client.health()).toMatchObject({ ok: true, montyVersion: '1.7.0', detail: 'idle (connects on demand)' });
      expect(client.connections).toBe(0);
      expect((await client.run(request('return 2'), fakeHost(), signal())).value).toBe(2);
    } finally {
      await client.close();
    }
  });

  it('health() before any connection connects and waits for it; a slow executor shows as connecting', async () => {
    const client = new WebSocketExecutor({ url, token: TOKEN });
    try {
      expect(await client.health()).toMatchObject({ ok: true, poolSize: 2, detail: 'connected' });
    } finally {
      await client.close();
    }
    // an upgrade that never answers: health gives up after healthWaitMs, the connection attempt goes on
    const hang = http.createServer();
    const held: Array<{ destroy(): void }> = [];
    hang.on('upgrade', (_req, sock) => void held.push(sock));
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', () => r()));
    const slow = new WebSocketExecutor({ url: `ws://127.0.0.1:${(hang.address() as AddressInfo).port}`, token: TOKEN, healthWaitMs: 100, connectTimeoutMs: 400 });
    try {
      expect(await slow.health()).toMatchObject({ ok: false, detail: 'connecting' });
    } finally {
      await slow.close();
      for (const h of held) h.destroy();
      await new Promise<void>((r) => hang.close(() => r()));
    }
  });

  it('retires a connection past its maximum age: new runs go to a fresh one, the old one closes after its runs', async () => {
    const client = new WebSocketExecutor({ url, token: TOKEN, maxConnectionAgeMs: 200, idleCloseMs: 0 });
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = client.run(request('return github.get_issue(owner="o", repo="r", issue_number=7)["number"]'), fakeHost(async () => (await gate, { ok: true, value: { number: 7 } })), signal());
      await sleep(300);
      const fast = await client.run(request('return 8'), fakeHost(), signal());
      expect(fast.value).toBe(8);
      expect(client.connections).toBe(2);
      release();
      expect((await slow).value).toBe(7);
      expect(await until(() => client.connections === 1)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('fails in-flight runs when the executor goes away, and reconnects once it is back', async () => {
    const r2 = await MontyRunner.create({ poolMax: 1, prewarm: 0 });
    let s2 = new ExecutorServer({ runner: r2, token: TOKEN });
    const p2 = Number(new URL(await s2.listen({ host: '127.0.0.1', port: 0, ws: true })).port);
    const client = new WebSocketExecutor({ url: `ws://127.0.0.1:${p2}`, token: TOKEN, connectTimeoutMs: 3000 });
    try {
      const inflight = client.run(request('while True:\n    pass'), fakeHost(), signal());
      await sleep(300);
      await s2.close();
      expect(await inflight).toMatchObject({ status: 'crashed', error: { type: 'executor_disconnected' } });
      expect((await client.health()).ok).toBe(false);
      s2 = new ExecutorServer({ runner: r2, token: TOKEN });
      await s2.listen({ host: '127.0.0.1', port: p2, ws: true });
      expect((await client.run(request('return 3'), fakeHost(), signal())).value).toBe(3);
      expect((await client.health()).ok).toBe(true);
    } finally {
      await client.close();
      await s2.close();
      await r2.close();
    }
  });

  it('sends the bearer token on the upgrade and drops a refused one', async () => {
    const seen: Array<string | undefined> = [];
    const front = http.createServer();
    front.on('upgrade', (req, sock) => {
      seen.push(req.headers.authorization);
      sock.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
    });
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', () => r()));
    let invalidated = 0;
    const client = new WebSocketExecutor({ url: `ws://127.0.0.1:${(front.address() as AddressInfo).port}`, token: TOKEN, connectTimeoutMs: 200, bearer: { token: async () => 'id-token-1', invalidate: () => void invalidated++ } });
    try {
      const r = await client.run(request('return 1'), fakeHost(), signal());
      expect(r).toMatchObject({ status: 'crashed', error: { type: 'executor_unavailable' } });
      expect(r.error?.message).toMatch(/HTTP 403/);
      expect(seen[0]).toBe('Bearer id-token-1');
      expect(invalidated).toBeGreaterThan(0);
    } finally {
      await client.close();
      await new Promise<void>((r) => front.close(() => r()));
    }
  });

  it('refuses a URL that is not ws:// or wss://', () => {
    expect(() => new WebSocketExecutor({ url: 'tcp://x:1', token: TOKEN })).toThrow(/ws:\/\//);
  });
});

describe('GcpIdTokenSource', () => {
  it('fetches an ID token for the audience from the metadata server and caches it until shortly before expiry', async () => {
    let now = 1_000_000_000_000;
    const calls: string[] = [];
    const f = (async (u: string | URL | Request, init?: RequestInit) => {
      calls.push(String(u));
      expect((init?.headers as Record<string, string>)['Metadata-Flavor']).toBe('Google');
      return new Response(jwt(Math.floor(now / 1000) + 3600));
    }) as typeof fetch;
    const src = new GcpIdTokenSource(GcpIdTokenSource.audienceFor('wss://exec-abc.a.run.app/'), f, () => now);
    expect(src.audience).toBe('https://exec-abc.a.run.app');
    const [a, b] = await Promise.all([src.token(), src.token()]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('audience=https%3A%2F%2Fexec-abc.a.run.app');
    now += 50 * 60_000;
    await src.token();
    expect(calls).toHaveLength(1);
    now += 6 * 60_000;
    await src.token();
    expect(calls).toHaveLength(2);
    src.invalidate();
    await src.token();
    expect(calls).toHaveLength(3);
  });

  it('fails when the metadata server has no token', async () => {
    const src = new GcpIdTokenSource('https://x', (async () => new Response('nope', { status: 404 })) as typeof fetch);
    await expect(src.token()).rejects.toThrow(/HTTP 404/);
    const src2 = new GcpIdTokenSource('https://x', (async () => new Response('not-a-jwt')) as typeof fetch);
    await expect(src2.token()).rejects.toThrow(/no ID token/);
  });

  it('jwtExp reads exp, or null', () => {
    expect(jwtExp(jwt(123))).toBe(123);
    expect(jwtExp('x.y')).toBeNull();
  });
});
