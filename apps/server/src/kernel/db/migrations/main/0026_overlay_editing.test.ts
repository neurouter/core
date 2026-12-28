import { afterEach, describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { newId } from '../../../lib/ids.js';
import { createDatabases, type Databases } from '../../index.js';
import { StaticMigrationProvider } from '../../migrator.js';
import { MAIN_MIGRATIONS, MIGRATION_TABLES } from '../index.js';
import type { MigrationContext } from '../types.js';

/** 0026 on a database at 0024: overlay revisions keep their rows and accept `api`/`mcp`; the new columns; down/up. */
const BEFORE = MAIN_MIGRATIONS.filter((m) => m.name <= '0024_batch_approvals');
/** up to and including 0026, so later migrations do not change what this test sees */
const UPTO = MAIN_MIGRATIONS.filter((m) => m.name <= '0026_overlay_editing');

type AnyDb = Kysely<any>;
const migrator = (db: AnyDb, ctx: MigrationContext, set = MAIN_MIGRATIONS) =>
  new Migrator({ db, provider: new StaticMigrationProvider(set, ctx), migrationTableName: MIGRATION_TABLES.main.table, migrationLockTableName: MIGRATION_TABLES.main.lock });

async function runScenario(db: AnyDb, ctx: MigrationContext) {
  const r0 = await migrator(db, ctx, BEFORE).migrateToLatest();
  if (r0.error) throw r0.error;
  const now = Date.UTC(2026, 11, 1);
  if (!(await db.selectFrom('tenants').select('id').where('id', '=', DEFAULT_TENANT_ID).executeTakeFirst())) {
    await db.insertInto('tenants').values({ id: DEFAULT_TENANT_ID, slug: 'default', name: 'Default', created_at: now }).execute();
  }
  const srv = newId();
  await db.insertInto('servers').values({ id: srv, tenant_id: DEFAULT_TENANT_ID, slug: 'petstore', name: 'Petstore', kind: 'openapi', created_at: now, updated_at: now }).execute();
  const rev = (n: number, source: string) => ({ id: newId(), tenant_id: DEFAULT_TENANT_ID, server_id: srv, rev: n, yaml: 'overlay: 1\n', hash: `h${n}`, message: `v${n}`, source, based_on_rev: null, created_by: null, created_at: now + n });
  const kept = rev(1, 'console');
  await db.insertInto('overlay_revisions').values(kept).execute();
  // before: the CLI's and the Admin MCP's sources are refused
  await expect(db.insertInto('overlay_revisions').values(rev(2, 'api')).execute()).rejects.toThrow();

  const r1 = await migrator(db, ctx, UPTO).migrateToLatest();
  if (r1.error) throw r1.error;
  expect((r1.results ?? []).map((r) => r.migrationName)).toEqual(['0026_overlay_editing']);
  expect(await db.selectFrom('overlay_revisions').select(['id', 'rev', 'source', 'approval_id', 'approved_by']).execute()).toEqual([{ id: kept.id, rev: 1, source: 'console', approval_id: null, approved_by: null }]);
  await db.insertInto('overlay_revisions').values(rev(2, 'api')).execute();
  await db.insertInto('overlay_revisions').values(rev(3, 'mcp')).execute();
  await expect(db.insertInto('overlay_revisions').values(rev(4, 'nope')).execute()).rejects.toThrow();
  // (server_id, rev) stays unique after the SQLite table rebuild
  await expect(db.insertInto('overlay_revisions').values(rev(3, 'console')).execute()).rejects.toThrow();
  await db.updateTable('servers').set({ overlay_file_hash: 'abc' }).where('id', '=', srv).execute();
  expect((await db.selectFrom('servers').select('overlay_file_hash').where('id', '=', srv).executeTakeFirstOrThrow()).overlay_file_hash).toBe('abc');

  const down = await migrator(db, ctx, UPTO).migrateDown();
  if (down.error) throw down.error;
  await expect(db.selectFrom('servers').select('overlay_file_hash').execute()).rejects.toThrow();
  const again = await migrator(db, ctx, UPTO).migrateToLatest();
  if (again.error) throw again.error;
  expect(await db.selectFrom('overlay_revisions').select('rev').orderBy('rev').execute()).toEqual([{ rev: 1 }, { rev: 2 }, { rev: 3 }]);
}

describe('0026_overlay_editing', () => {
  let dbs: Databases | undefined;
  afterEach(async () => {
    await dbs?.close();
    dbs = undefined;
  });

  it('SQLite: rows kept through the table rebuild, new sources, columns, down and up again', async () => {
    dbs = createDatabases({ databaseUrl: 'sqlite::memory:' });
    await runScenario(dbs.main.db as AnyDb, { dialect: 'sqlite', embeddingDims: 384 });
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

  it.skipIf(!process.env.NEUROUTER_TEST_PG_URL)('Postgres (real server, NEUROUTER_TEST_PG_URL): same result', async () => {
    const { resetPg } = await import('../../../../test/fakes/server.js');
    dbs = createDatabases({ databaseUrl: await resetPg(process.env.NEUROUTER_TEST_PG_URL!, 'nr_test_m0026') });
    await runScenario(dbs.main.db as AnyDb, { dialect: 'postgres', embeddingDims: 384 });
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
