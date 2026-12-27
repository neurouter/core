import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { consoleOn, importPetstore, type TestContext } from '../fakes/app-context.js';
import { bootServer, resetPg } from '../fakes/server.js';

const PG = process.env.NEUROUTER_TEST_PG_URL;

/**
 * Two people publish the same overlay draft at once through two replicas: exactly one revision goes live, the other
 * publish answers 409 `overlay_conflict` (never a 500, never two revisions where the second silently overwrites the
 * first).
 */
describe.each([['sqlite', ''], ...(PG ? [['postgres', PG]] : [])])('overlay publish race across replicas (%s)', (_dialect, pgUrl) => {
  let dir: string | null = null;
  const replicas: RunningServer[] = [];
  const consoles: TestContext[] = [];
  let serverId: string;

  beforeAll(async () => {
    let url: string;
    if (pgUrl) url = await resetPg(pgUrl, 'nr_it_overlay_race');
    else {
      dir = mkdtempSync(join(tmpdir(), 'nr-overlay-race-'));
      url = `sqlite:${join(dir, 'neurouter.db')}`;
    }
    const shared = { DATABASE_URL: url, NEUROUTER_MASTER_KEYS: `k1:${randomBytes(32).toString('base64')}`, HASH_PEPPER: randomBytes(32).toString('base64url'), NEUROUTER_EXECUTOR_MODE: 'off' };
    for (let i = 0; i < 2; i++) replicas.push(await bootServer(shared));
    for (const r of replicas) consoles.push(await consoleOn(r));
    serverId = (await importPetstore(consoles[0]!, 'race')).id;
  }, 120_000);
  afterAll(async () => {
    for (const c of consoles) await c.close().catch(() => {});
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('one of two simultaneous publishes of the same draft wins; the other is 409 overlay_conflict', async () => {
    const [a, b] = consoles as [TestContext, TestContext];
    const d0 = await a.json(a.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    const d = await a.json(a.admin, { method: 'PATCH', url: `/api/servers/${serverId}/overlay/draft`, payload: { yaml: 'overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Get a pet\n' }, headers: { 'if-match': d0.etag } }, 200);
    for (let round = 0; round < 3; round++) {
      const cur = round === 0 ? d : await a.json(a.admin, { method: 'PATCH', url: `/api/servers/${serverId}/overlay/draft`, payload: { yaml: `overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Get a pet (${round})\n` }, headers: { 'if-match': (await a.json(a.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200)).etag } }, 200);
      const send = (t: TestContext) => t.as(t.admin, { method: 'POST', url: `/api/servers/${serverId}/overlay/publish`, payload: { message: `round ${round}`, expectedRev: cur.basedOnRev ?? 0 }, headers: { 'if-match': cur.etag } });
      const [ra, rb] = await Promise.all([send(a), send(b)]);
      expect([ra.statusCode, rb.statusCode].sort(), `${ra.body}\n${rb.body}`).toEqual([200, 409]);
      expect(JSON.parse((ra.statusCode === 409 ? ra : rb).body).code).toBe('overlay_conflict');
      const versions = await b.json(b.admin, { url: `/api/servers/${serverId}/overlay/versions` }, 200);
      expect(versions.items.map((v: { rev: number }) => v.rev)).toEqual(Array.from({ length: round + 1 }, (_, i) => round + 1 - i));
    }
  });
});
