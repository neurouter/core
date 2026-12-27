import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/client';
import type { RunningServer } from '../../server.js';
import { consoleOn, importPetstore, type TestContext } from '../fakes/app-context.js';
import { bootServer, keyFor, mcpClient, resetPg } from '../fakes/server.js';

const PG = process.env.NEUROUTER_TEST_PG_URL;

async function until(fn: () => Promise<boolean>, timeoutMs: number): Promise<number> {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return Date.now() - t0;
    if (Date.now() - t0 > timeoutMs) return Infinity;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * A published overlay change is live on every replica within 2 s (overlay editor, publish lag): replicas sharing a
 * database see it through `config.changed` (Postgres LISTEN/NOTIFY) or, when a signal is missed (or SQLite, where
 * each process has its own coordination), through the runtime config's version check. Each MCP client hears one
 * `tools/list_changed` per change, not one per replica, and may cache `tools/list` for 10 s at most.
 */
describe.each([['sqlite', ''], ...(PG ? [['postgres', PG]] : [])])('publish lag across replicas (%s)', (dialect, pgUrl) => {
  let dir: string | null = null;
  const replicas: RunningServer[] = [];
  let cons: TestContext;
  let serverId: string;
  const clients: Client[] = [];
  /** legacy-era clients: no client-side tools/list cache, so they show what the replica serves */
  const plain: Client[] = [];

  beforeAll(async () => {
    let url: string;
    if (pgUrl) url = await resetPg(pgUrl, 'nr_it_publish_lag');
    else {
      dir = mkdtempSync(join(tmpdir(), 'nr-publish-lag-'));
      url = `sqlite:${join(dir, 'neurouter.db')}`;
    }
    const shared = { DATABASE_URL: url, NEUROUTER_MASTER_KEYS: `k1:${randomBytes(32).toString('base64')}`, HASH_PEPPER: randomBytes(32).toString('base64url'), NEUROUTER_EXECUTOR_MODE: 'off' };
    for (let i = 0; i < 3; i++) replicas.push(await bootServer(shared));
    cons = await consoleOn(replicas[0]!);
    serverId = (await importPetstore(cons, 'zoo')).id;
    const key = await keyFor(replicas[0]!, 'zoo', 'mock', ['tools:read']);
    for (const r of replicas) clients.push(await mcpClient(r, 'zoo', 'mock', key, { era: 'modern' }));
    for (const r of replicas) plain.push(await mcpClient(r, 'zoo', 'mock', key));
  }, 120_000);
  afterAll(async () => {
    for (const c of [...clients, ...plain]) await c.close().catch(() => {});
    await cons?.close();
    for (const r of replicas.slice(1)) await r.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('tools/list may be cached for 10 s, not 60 s', async () => {
    const r = (await clients[0]!.listTools()) as unknown as { ttlMs?: number; tools: unknown[] };
    expect(r.tools.length).toBeGreaterThan(0);
    expect(r.ttlMs).toBe(10_000);
  });

  it('a published rename is listed by every replica within 2 s; each replica tells its clients once', async () => {
    const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
    // every replica has the bundle cached
    for (const c of plain) expect(await names(c)).toContain('get_inventory');
    const heard = replicas.map(() => 0);
    const seen: string[] = [];
    let t0 = Date.now();
    const offs = replicas.map((r, i) => r.services.bus.subscribe((e) => {
      heard[i]!++;
      seen.push(`replica ${i} +${Date.now() - t0}ms ${JSON.stringify(e)}`);
    }));
    // earlier changes (the import, its key) may still be on their way: start from a quiet moment
    for (let i = 0; i < 20; i++) {
      heard.fill(0);
      await new Promise((r) => setTimeout(r, 600));
      if (heard.every((n) => n === 0)) break;
    }
    seen.length = 0;
    t0 = Date.now();
    try {
      const d = await cons.json(cons.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
      await cons.json(cons.admin, { method: 'PATCH', url: `/api/servers/${serverId}/overlay/draft`, payload: { yaml: 'overlay: 1\ntools:\n  "operationId:getInventory":\n    name: stock_levels\n' }, headers: { 'if-match': d.etag } }, 200);
      const d2 = await cons.json(cons.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
      await cons.json(cons.admin, { method: 'POST', url: `/api/servers/${serverId}/overlay/publish`, payload: { message: 'rename' }, headers: { 'if-match': d2.etag } }, 200);
      const lags = await Promise.all(plain.map((c) => until(async () => (await names(c)).includes('stock_levels'), 5_000)));
      for (const lag of lags) expect(lag).toBeLessThanOrEqual(2_500);
      if (dialect === 'postgres') {
        // every replica got the change signal: one tools_list_changed each for its own listeners (was one per replica)
        await new Promise((r) => setTimeout(r, 500));
        expect(heard, seen.join('\n')).toEqual([1, 1, 1]);
      } else expect(heard[0], seen.join('\n')).toBe(1);
    } finally {
      for (const off of offs) off();
    }
  }, 30_000);
});
