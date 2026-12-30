import { describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { newId } from '../../../lib/ids.js';
import { createDatabases } from '../../index.js';
import { StaticMigrationProvider } from '../../migrator.js';
import { MAIN_MIGRATIONS, MIGRATION_TABLES } from '../index.js';
import type { MigrationContext } from '../types.js';

/** 0029 on a database with an eval run from before: the new columns exist, are null on old rows ("not measured"); down drops them. */
const BEFORE = MAIN_MIGRATIONS.filter((m) => m.name < '0029_eval_honest');
const THROUGH = MAIN_MIGRATIONS.filter((m) => m.name <= '0029_eval_honest');

type AnyDb = Kysely<any>;
const migrator = (db: AnyDb, ctx: MigrationContext, set: typeof MAIN_MIGRATIONS) =>
  new Migrator({ db, provider: new StaticMigrationProvider(set, ctx), migrationTableName: MIGRATION_TABLES.main.table, migrationLockTableName: MIGRATION_TABLES.main.lock });

async function runScenario(db: AnyDb, ctx: MigrationContext) {
  const r0 = await migrator(db, ctx, BEFORE).migrateToLatest();
  if (r0.error) throw r0.error;
  const now = Date.UTC(2026, 11, 1);
  const t = DEFAULT_TENANT_ID;
  if (!(await db.selectFrom('tenants').select('id').where('id', '=', t).executeTakeFirst())) await db.insertInto('tenants').values({ id: t, slug: 'default', name: 'Default', created_at: now }).execute();
  const ids = { server: newId(), env: newId(), build: newId(), rev: newId(), suite: newId(), task: newId(), run: newId(), tr: newId() };
  await db.insertInto('servers').values({ id: ids.server, tenant_id: t, slug: 'api', name: 'API', kind: 'openapi', created_at: now, updated_at: now }).execute();
  await db.insertInto('environments').values({ id: ids.env, tenant_id: t, server_id: ids.server, slug: 'mock', name: 'Mock', kind: 'dev', base_url: 'mock:', created_at: now, updated_at: now }).execute();
  await db.insertInto('spec_revisions').values({ id: ids.rev, tenant_id: t, server_id: ids.server, rev: 1, format: 'openapi-3.1', content_hash: 'h', content: Buffer.from('{}'), content_bytes: 2, created_at: now }).execute();
  await db.insertInto('builds').values({ id: ids.build, tenant_id: t, server_id: ids.server, spec_revision_id: ids.rev, compiler_version: '1', hash: 'b', status: 'ok', created_at: now }).execute();
  await db.insertInto('eval_suites').values({ id: ids.suite, tenant_id: t, server_id: ids.server, version: 1, status: 'draft', created_at: now }).execute();
  await db.insertInto('eval_tasks').values({ id: ids.task, tenant_id: t, suite_id: ids.suite, key: 'k', category: 'single', prompt: 'p' }).execute();
  await db.insertInto('eval_runs').values({ id: ids.run, tenant_id: t, server_id: ids.server, suite_id: ids.suite, environment_id: ids.env, build_id: ids.build, status: 'succeeded', trigger: 'cli', created_at: now }).execute();
  await db.insertInto('eval_task_runs').values({ id: ids.tr, tenant_id: t, run_id: ids.run, task_id: ids.task, model: 'm', mode: 'tool', attempt: 1, passed: 0, created_at: now }).execute();

  const r1 = await migrator(db, ctx, THROUGH).migrateToLatest();
  if (r1.error) throw r1.error;
  expect((r1.results ?? []).map((r) => r.migrationName)).toEqual(['0029_eval_honest']);
  expect(await db.selectFrom('eval_runs').select(['stats', 'estimate']).where('id', '=', ids.run).executeTakeFirstOrThrow()).toEqual({ stats: null, estimate: null });
  expect(await db.selectFrom('eval_task_runs').select(['claim', 'claim_version']).where('id', '=', ids.tr).executeTakeFirstOrThrow()).toEqual({ claim: null, claim_version: null });
  await db.updateTable('eval_task_runs').set({ claim: 'done', claim_version: 'claim-v1/m' }).where('id', '=', ids.tr).execute();
  await db.updateTable('eval_runs').set({ stats: '{"version":1}', estimate: '{"attempts":1}' }).where('id', '=', ids.run).execute();

  const down = await migrator(db, ctx, THROUGH).migrateDown();
  if (down.error) throw down.error;
  expect((down.results ?? []).map((r) => r.migrationName)).toEqual(['0029_eval_honest']);
  await expect(db.selectFrom('eval_task_runs').select('claim').execute()).rejects.toThrow();
  expect(await db.selectFrom('eval_task_runs').select('id').execute()).toEqual([{ id: ids.tr }]);
}

describe('0029_eval_honest', () => {
  it('SQLite: nullable columns, old rows read null, down drops them', async () => {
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
