import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryCoordination } from '../../kernel/coordination/memory.js';
import { createTestContext, importPetstore, type TestContext } from '../../test/fakes/app-context.js';
import { FakeEmbedder } from '../../test/fakes/fake-embedder.js';
import { SearchIndexer } from './indexer.js';
import { createVectorIndex, type VectorIndex } from './vector-index.js';

describe('SearchIndexer.yieldTo (R-04)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    await importPetstore(t);
  }, 60_000);
  afterAll(async () => t?.close());

  it('embeds nothing while yieldTo holds it (a compile is running), then carries on', async () => {
    let upserts = 0;
    const vectors = { hashes: async () => new Map<string, string>(), upsert: async (rows: unknown[]) => void (upserts += rows.length) } as unknown as VectorIndex;
    let release!: () => void;
    let gate: Promise<void> | null = new Promise<void>((r) => (release = r));
    let waits = 0;
    const indexer = new SearchIndexer({
      db: t.s.services.dbs.main.db,
      embedder: new FakeEmbedder(),
      vectors,
      clock: { now: () => Date.now() },
      coord: new MemoryCoordination(),
      log: { info: () => {}, warn: () => {} },
      batchSize: 1,
      yieldTo: async () => {
        waits++;
        if (gate) await gate;
      },
    });
    const run = indexer.run({ force: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(upserts).toBe(0);
    gate = null;
    release();
    const out = await run;
    expect(out?.embedded).toBe(19);
    expect(upserts).toBe(19);
    // asked before every document
    expect(waits).toBe(19);
    indexer.close();
  });
});

describe('SqliteVectorIndex.covered', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
    await importPetstore(t);
  }, 60_000);
  afterAll(async () => t?.close());

  it('counts the allowed tools that have a vector for the model', async () => {
    const db = t.s.services.dbs.main.db;
    const vectors = createVectorIndex(db, 'sqlite');
    const tools = await db.selectFrom('tools').select(['id', 'tenant_id', 'seq']).where('hidden', '=', 0).orderBy('seq').limit(3).execute();
    expect(tools).toHaveLength(3);
    const v = new Float32Array([1, 0, 0]);
    await vectors.upsert(tools.slice(0, 2).map((x) => ({ tenantId: x.tenant_id, toolId: x.id, toolSeq: Number(x.seq), modelId: 'm-test', textHash: 'h', vector: v })), Date.now());
    const ids = tools.map((x) => x.id);
    expect(await vectors.covered!(ids, 'm-test')).toBe(2);
    expect(await vectors.covered!(ids, 'other-model')).toBe(0);
    expect(await vectors.covered!([], 'm-test')).toBe(0);
  });
});
