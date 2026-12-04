import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryCoordination } from '../../kernel/coordination/memory.js';
import { createTestContext, importPetstore, type TestContext } from '../../test/fakes/app-context.js';
import { FakeEmbedder } from '../../test/fakes/fake-embedder.js';
import { SearchIndexer } from './indexer.js';
import type { VectorIndex } from './vector-index.js';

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
