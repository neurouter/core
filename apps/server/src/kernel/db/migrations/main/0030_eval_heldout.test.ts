import { describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { assignSplits } from '@neurouter/evals';
import { newId } from '../../../lib/ids.js';
import { createDatabases } from '../../index.js';
import { StaticMigrationProvider } from '../../migrator.js';
import { MAIN_MIGRATIONS, MIGRATION_TABLES } from '../index.js';
import type { MigrationContext } from '../types.js';

/** 0030 on a database with suites from before: suites of 10+ enabled tasks are split 70/30 per category, the new columns are null on old rows; down drops them. */
const BEFORE = MAIN_MIGRATIONS.filter((m) => m.name < '0030_eval_heldout');
const THROUGH = MAIN_MIGRATIONS.filter((m) => m.name <= '0030_eval_heldout');

type AnyDb = Kysely<any>;
const migrator = (db: AnyDb, ctx: MigrationContext, set: typeof MAIN_MIGRATIONS) =>
  new Migrator({ db, provider: new StaticMigrationProvider(set, ctx), migrationTableName: MIGRATION_TABLES.main.table, migrationLockTableName: MIGRATION_TABLES.main.lock });

async function runScenario(db: AnyDb, ctx: MigrationContext) {
  const r0 = await migrator(db, ctx, BEFORE).migrateToLatest();
  if (r0.error) throw r0.error;
  const now = Date.UTC(2026, 11, 1);
  const t = DEFAULT_TENANT_ID;
  if (!(await db.selectFrom('tenants').select('id').where('id', '=', t).executeTakeFirst())) await db.insertInto('tenants').values({ id: t, slug: 'default', name: 'Default', created_at: now }).execute();
  const ids = { server: newId(), env: newId(), build: newId(), rev: newId(), big: newId(), small: newId(), run: newId(), tr: newId(), sg: newId() };
  await db.insertInto('servers').values({ id: ids.server, tenant_id: t, slug: 'api', name: 'API', kind: 'openapi', created_at: now, updated_at: now }).execute();
  await db.insertInto('environments').values({ id: ids.env, tenant_id: t, server_id: ids.server, slug: 'mock', name: 'Mock', kind: 'dev', base_url: 'mock:', created_at: now, updated_at: now }).execute();
  await db.insertInto('spec_revisions').values({ id: ids.rev, tenant_id: t, server_id: ids.server, rev: 1, format: 'openapi-3.1', content_hash: 'h', content: Buffer.from('{}'), content_bytes: 2, created_at: now }).execute();
  await db.insertInto('builds').values({ id: ids.build, tenant_id: t, server_id: ids.server, spec_revision_id: ids.rev, compiler_version: '1', hash: 'b', status: 'ok', created_at: now }).execute();
  // a 24-task suite (8/8/4/4) is split; a 9-task suite is not
  await db.insertInto('eval_suites').values({ id: ids.big, tenant_id: t, server_id: ids.server, version: 1, status: 'draft', created_at: now }).execute();
  await db.insertInto('eval_suites').values({ id: ids.small, tenant_id: t, server_id: ids.server, version: 2, status: 'draft', created_at: now }).execute();
  const big = (Object.entries({ single: 8, multi: 8, ambiguous: 4, impossible: 4 }) as Array<[string, number]>).flatMap(([category, n]) => Array.from({ length: n }, (_, i) => ({ key: `${category}-${i}`, category })));
  for (const x of big) await db.insertInto('eval_tasks').values({ id: newId(), tenant_id: t, suite_id: ids.big, key: x.key, category: x.category, prompt: 'p' }).execute();
  for (let i = 0; i < 9; i++) await db.insertInto('eval_tasks').values({ id: newId(), tenant_id: t, suite_id: ids.small, key: `s-${i}`, category: 'single', prompt: 'p' }).execute();
  const task = (await db.selectFrom('eval_tasks').select('id').where('suite_id', '=', ids.big).executeTakeFirstOrThrow()).id as string;
  await db.insertInto('eval_runs').values({ id: ids.run, tenant_id: t, server_id: ids.server, suite_id: ids.big, environment_id: ids.env, build_id: ids.build, status: 'succeeded', trigger: 'cli', created_at: now }).execute();
  await db.insertInto('eval_task_runs').values({ id: ids.tr, tenant_id: t, run_id: ids.run, task_id: task, model: 'm', mode: 'tool', attempt: 1, passed: 0, created_at: now }).execute();
  await db.insertInto('suggestions').values({ id: ids.sg, tenant_id: t, run_id: ids.run, server_id: ids.server, cause: 'wrong_tool', kind: 'describe', overlay_patch: 'overlay: 1', created_at: now, updated_at: now }).execute();

  const r1 = await migrator(db, ctx, THROUGH).migrateToLatest();
  if (r1.error) throw r1.error;
  expect((r1.results ?? []).map((r) => r.migrationName)).toEqual(['0030_eval_heldout']);
  const split = async (suite: string) => (await db.selectFrom('eval_tasks').select(['key', 'split', 'origin']).where('suite_id', '=', suite).execute()) as Array<{ key: string; split: string | null; origin: string | null }>;
  const b = await split(ids.big);
  expect(b.filter((x) => x.split === 'heldout').length).toBe(6);
  expect(b.filter((x) => x.split === 'dev').length).toBe(18);
  // the same split the generator gives a suite with this id
  const want = assignSplits(ids.big, big.map((x) => ({ key: x.key, category: x.category as 'single', enabled: true })))!;
  for (const x of b) expect(x.split).toBe(want.get(x.key));
  expect((await split(ids.small)).every((x) => x.split === null && x.origin === null)).toBe(true);
  expect(await db.selectFrom('eval_runs').select(['faults']).where('id', '=', ids.run).executeTakeFirstOrThrow()).toEqual({ faults: null });
  expect(await db.selectFrom('eval_task_runs').select(['fault']).where('id', '=', ids.tr).executeTakeFirstOrThrow()).toEqual({ fault: null });
  expect(await db.selectFrom('suggestions').select(['verdict', 'verdict_detail']).where('id', '=', ids.sg).executeTakeFirstOrThrow()).toEqual({ verdict: null, verdict_detail: null });
  await db.updateTable('suggestions').set({ verdict: 'proven', verdict_detail: '{"version":1}' }).where('id', '=', ids.sg).execute();

  const down = await migrator(db, ctx, THROUGH).migrateDown();
  if (down.error) throw down.error;
  expect((down.results ?? []).map((r) => r.migrationName)).toEqual(['0030_eval_heldout']);
  await expect(db.selectFrom('eval_tasks').select('split').execute()).rejects.toThrow();
  await expect(db.selectFrom('suggestions').select('verdict').execute()).rejects.toThrow();
  expect(await db.selectFrom('suggestions').select('id').execute()).toEqual([{ id: ids.sg }]);
}

describe('0030_eval_heldout', () => {
  it('SQLite: existing suites split, nullable columns, down drops them', async () => {
    const dbs = createDatabases({ databaseUrl: 'sqlite::memory:' });
    try {
      await runScenario(dbs.main.db as AnyDb, { dialect: 'sqlite', embeddingDims: 384 });
    } finally {
      await dbs.close();
    }
  });

  it('Postgres (PGlite): same result', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = await PGlite.create();
    const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: pgliteAsPool(pg) }) }) as AnyDb;
    try {
      await runScenario(db, { dialect: 'postgres', embeddingDims: 384 });
    } finally {
      await db.destroy();
    }
  }, 60_000);
});

/** pg.Pool facade over PGlite (no pgvector in this build: the extension and `vector(n)` columns are shimmed). */
function pgliteAsPool(pg: { query: (q: string, p?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }>; close: () => Promise<void> }) {
  const shim = (q: string) => (/^create extension if not exists vector/i.test(q.trim()) ? 'select 1' : q.replace(/\bvector\(\d+\)/g, 'bytea'));
  const client = {
    query: async (q: string, params?: unknown[]) => {
      const r = await pg.query(shim(q), params ?? []);
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length, command: q.trim().split(/\s+/)[0]!.toUpperCase() };
    },
    release: () => {},
  };
  return { connect: async () => client, end: async () => pg.close() } as never;
}
