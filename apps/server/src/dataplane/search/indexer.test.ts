import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryCoordination } from '../../kernel/coordination/memory.js';
import { consoleOn, createTestContext, importPetstore, type TestContext } from '../../test/fakes/app-context.js';
import { bootServer, resetPg } from '../../test/fakes/server.js';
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

const PG = process.env.NEUROUTER_TEST_PG_URL;

describe.each([['sqlite', ''], ...(PG ? [['postgres', PG]] : [])])('vectors of a new build (publish lag, %s)', (_dialect, pgUrl) => {
  let t: TestContext;
  const fake = new FakeEmbedder();
  let id: string;
  const indexed = () => fake.calls.filter((c) => c.kind === 'index').reduce((n, c) => n + c.texts.length, 0);
  beforeAll(async () => {
    // Postgres: pgvector columns (vectors are copied as stored, not re-encoded through JS arrays)
    t = pgUrl ? await consoleOn(await bootServer({ DATABASE_URL: await resetPg(pgUrl, 'nr_it_vector_reuse'), NEUROUTER_EXECUTOR_MODE: 'off', NEUROUTER_CONFIG: '' }, undefined, { embedder: fake })) : await createTestContext({}, { embedder: fake });
    id = (await importPetstore(t, 'zoo')).id;
  }, 90_000);
  afterAll(async () => t?.close());

  it('the first build is embedded as it is written; a publish copies unchanged vectors and embeds only the changed tool', async () => {
    // 19 visible tools, embedded before the import returned (no periodic pass ran: jobs are off)
    expect(indexed()).toBe(19);
    fake.calls.length = 0;
    const d = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${id}/overlay/draft`, payload: { yaml: 'overlay: 1\ntools:\n  "operationId:getInventory":\n    description: Count the animals in stock per status.\n' }, headers: { 'if-match': d.etag } }, 200);
    const d2 = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    const pub = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/publish`, payload: { message: 'inventory wording' }, headers: { 'if-match': d2.etag } }, 200);
    expect(fake.calls.filter((c) => c.kind === 'index').flatMap((c) => c.texts)).toEqual([expect.stringContaining('Count the animals in stock')]);
    // every visible tool of the new build has a vector already
    const db = t.s.services.dbs.main.db;
    const tools = await db.selectFrom('tools').select('id').where('build_id', '=', pub.build.id).where('hidden', '=', 0).execute();
    const vecs = await db.selectFrom('tool_embeddings').select('tool_id').where('tool_id', 'in', tools.map((x) => x.id)).execute();
    expect(vecs).toHaveLength(tools.length);
  });

  it('search is hybrid right after the publish (no wait for the periodic pass)', async () => {
    const mock = (await t.json(t.admin, { url: `/api/servers/${id}/environments` }, 200)).items.find((e: { slug: string }) => e.slug === 'mock');
    const r = await t.json(t.admin, { url: `/api/servers/${id}/tools/search?q=${encodeURIComponent('animals in stock')}&environmentId=${mock.id}` }, 200);
    expect(r.mode).toBe('hybrid');
    expect(r.tools[0].name).toBe('get_inventory');
  });
});
