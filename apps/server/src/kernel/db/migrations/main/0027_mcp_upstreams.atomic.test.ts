import { afterEach, describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import { createDatabases, type Databases } from '../../index.js';
import { StaticMigrationProvider } from '../../migrator.js';
import { MAIN_MIGRATIONS, MIGRATION_TABLES } from '../index.js';
import type { MigrationContext } from '../types.js';

const BEFORE = MAIN_MIGRATIONS.filter((m) => m.name <= '0024_batch_approvals');
type AnyDb = Kysely<any>;
const migrator = (db: AnyDb, ctx: MigrationContext, set = MAIN_MIGRATIONS) =>
  new Migrator({ db, provider: new StaticMigrationProvider(set, ctx), migrationTableName: MIGRATION_TABLES.main.table, migrationLockTableName: MIGRATION_TABLES.main.lock });

/**
 * The SQLite table rebuild of 0027 must be all-or-nothing. A view on `servers` (an operator's reporting view, say)
 * made `alter table servers__0027 rename to servers` fail after `drop table servers` had already run, which left
 * the database without a servers table. SQLite's documented rebuild procedure (one transaction, legacy_alter_table
 * on) keeps the view working.
 */
describe('0027_mcp_upstreams: SQLite rebuild is atomic', () => {
  let dbs: Databases | undefined;
  afterEach(async () => {
    await dbs?.close();
    dbs = undefined;
  });

  it('a view on servers neither breaks the migration nor loses the servers table', async () => {
    dbs = createDatabases({ databaseUrl: 'sqlite::memory:' });
    const db = dbs.main.db as AnyDb;
    const ctx: MigrationContext = { dialect: 'sqlite', embeddingDims: 384 };
    const r0 = await migrator(db, ctx, BEFORE).migrateToLatest();
    if (r0.error) throw r0.error;
    const now = Date.UTC(2026, 11, 1);
    await db.insertInto('servers').values({ id: 'srv-1', slug: 'petstore', name: 'Petstore', kind: 'openapi', created_at: now, updated_at: now }).execute();
    await sql`create view server_slugs as select slug from servers`.execute(db);

    const up = await migrator(db, ctx).migrateToLatest();
    const tables = await sql<{ name: string }>`select name from sqlite_master where type = 'table' and name like 'servers%' order by name`.execute(db);
    expect(tables.rows.map((r) => r.name)).toEqual(['servers']);
    expect(up.error).toBeUndefined();
    expect(await db.selectFrom('servers').select('id').execute()).toEqual([{ id: 'srv-1' }]);
    expect((await sql<{ slug: string }>`select slug from server_slugs`.execute(db)).rows).toEqual([{ slug: 'petstore' }]);
    expect((await sql`pragma foreign_key_check`.execute(db)).rows).toEqual([]);
  });
});
