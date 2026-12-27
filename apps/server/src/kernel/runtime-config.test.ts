import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestContext, importPetstore, type TestContext } from '../test/fakes/app-context.js';
import { MemoryCoordination } from './coordination/memory.js';
import { CONFIG_CHANGED, DbRuntimeConfigSource, RESYNC } from './runtime-config.js';

/**
 * How fast a published change reaches every replica's runtime config (overlay editor, "publish lag"): a load overtaken
 * by an invalidation is not cached, a reconnected LISTEN connection drops the cache, and a change whose signal was
 * missed is found by the version check within `versionCheckMs`.
 */
describe('DbRuntimeConfigSource freshness', () => {
  let t: TestContext;
  let tenantId: string;
  let envId: string;
  let now = 1_000_000;
  const clock = { now: () => now };
  let coord: MemoryCoordination;
  let src: DbRuntimeConfigSource;
  let loads = 0;
  let gate: Promise<void> | null = null;

  beforeAll(async () => {
    t = await createTestContext();
    const s = await importPetstore(t);
    const env = (await t.s.services.servers.environments(s.id)).find((e) => e.slug === 'mock')!;
    envId = env.id;
    tenantId = env.tenant_id;
  }, 60_000);
  afterAll(async () => t?.close());

  beforeEach(() => {
    coord = new MemoryCoordination();
    src = new DbRuntimeConfigSource(t.s.services.dbs.main.db, clock, coord, { codeModeEnabled: async () => true });
    loads = 0;
    gate = null;
    // count loads; optionally hold one until the test releases it
    const load = (src as unknown as { load: (a: string, b: string) => Promise<unknown> }).load.bind(src);
    (src as unknown as { load: (a: string, b: string) => Promise<unknown> }).load = async (a, b) => {
      loads++;
      const r = await load(a, b);
      if (gate) await gate;
      return r;
    };
  });

  it('a load that an invalidation overtook is served once but not cached', async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const first = src.get(tenantId, 'petstore', 'mock');
    await new Promise((r) => setTimeout(r, 20));
    // the publish lands while the read is in flight: the bundle being built may predate it
    await coord.publish(CONFIG_CHANGED, { serverId: 'x', environmentId: envId });
    gate = null;
    release();
    expect(await first).not.toBeNull();
    await src.get(tenantId, 'petstore', 'mock');
    expect(loads).toBe(2);
    // and a load nothing overtook is cached
    await src.get(tenantId, 'petstore', 'mock');
    expect(loads).toBe(2);
  });

  it('a resync (LISTEN reconnected, signals may be lost) drops the cache', async () => {
    await src.get(tenantId, 'petstore', 'mock');
    await src.get(tenantId, 'petstore', 'mock');
    expect(loads).toBe(1);
    await coord.publish(RESYNC, {});
    await src.get(tenantId, 'petstore', 'mock');
    expect(loads).toBe(2);
  });

  it('a change whose signal never arrived is found by the version check within 2 s', async () => {
    await src.getByEnvironmentId(tenantId, envId);
    expect(loads).toBe(1);
    // another replica changed the environment; this one got no NOTIFY
    await t.s.services.dbs.main.db.updateTable('environments').set({ updated_at: Date.now() + 5 }).where('id', '=', envId).execute();
    now += 1_000;
    await src.getByEnvironmentId(tenantId, envId);
    expect(loads).toBe(1);
    now += 1_100;
    await src.getByEnvironmentId(tenantId, envId);
    expect(loads).toBe(2);
    // unchanged since: the check passes and the entry is kept
    now += 2_100;
    await src.getByEnvironmentId(tenantId, envId);
    expect(loads).toBe(2);
  });

  it('a signal naming one environment keeps the others cached', async () => {
    await src.get(tenantId, 'petstore', 'mock');
    await coord.publish(CONFIG_CHANGED, { environmentId: 'another-env' });
    await src.get(tenantId, 'petstore', 'mock');
    expect(loads).toBe(1);
    await coord.publish(CONFIG_CHANGED, { serverId: 'another-server' });
    await src.get(tenantId, 'petstore', 'mock');
    expect(loads).toBe(1);
    await coord.publish(CONFIG_CHANGED, {});
    await src.get(tenantId, 'petstore', 'mock');
    expect(loads).toBe(2);
  });
});
