import { describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { createDatabases } from '../../index.js';
import { StaticMigrationProvider } from '../../migrator.js';
import { MAIN_MIGRATIONS, MIGRATION_TABLES } from '../index.js';
import { m0018_build_storage } from './0018_build_storage.js';

type AnyDb = Kysely<any>;

const migrator = (db: AnyDb) => new Migrator({ db, provider: new StaticMigrationProvider(MAIN_MIGRATIONS, { dialect: 'postgres', embeddingDims: 384 }), migrationTableName: MIGRATION_TABLES.main.table, migrationLockTableName: MIGRATION_TABLES.main.lock });

/** pg.Pool facade over PGlite (no pgvector: the two base statements that need it are shimmed, as in 0010's test). */
function pglitePool(pg: { query: (q: string, p?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }>; close: () => Promise<void> }) {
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

const storage = async (db: AnyDb) =>
  (
    await sql<{ col: string; storage: string; compression: string }>`select c.relname || '.' || a.attname as col, a.attstorage as storage, a.attcompression as compression from pg_attribute a join pg_class c on c.oid = a.attrelid where (c.relname, a.attname) in (('tools', 'def'), ('builds', 'python_stubs'), ('builds', 'mock_model'), ('spec_revisions', 'content')) order by 1`.execute(db)
  ).rows;

describe('0018_build_storage (N-8)', () => {
  it('Postgres (PGlite): gzipped columns are not compressed again; tools.def gets lz4 where the server has it, and the migration succeeds where it does not', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const pg = await PGlite.create();
    const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool: pglitePool(pg) }) }) as AnyDb;
    try {
      const res = await migrator(db).migrateToLatest();
      expect(res.error).toBeUndefined();
      expect(res.results?.find((r) => r.migrationName === '0018_build_storage')).toMatchObject({ status: 'Success' });
      const lz4 = (await sql<{ ok: boolean }>`select exists (select 1 from pg_settings where name = 'default_toast_compression' and 'lz4' = any(enumvals)) as ok`.execute(db)).rows[0]!.ok;
      expect(await storage(db)).toEqual([
        { col: 'builds.mock_model', storage: 'e', compression: '' },
        { col: 'builds.python_stubs', storage: 'e', compression: '' },
        { col: 'spec_revisions.content', storage: 'e', compression: '' },
        { col: 'tools.def', storage: 'x', compression: lz4 ? 'l' : '' },
      ]);
      await m0018_build_storage.down(db, { dialect: 'postgres', embeddingDims: 384 });
      expect((await storage(db)).map((r) => [r.storage, r.compression])).toEqual([
        ['x', ''],
        ['x', ''],
        ['x', ''],
        ['x', ''],
      ]);
    } finally {
      await db.destroy();
    }
  }, 60_000);

  it('SQLite: nothing to change', async () => {
    const dbs = createDatabases({ databaseUrl: 'sqlite::memory:' });
    try {
      await expect(m0018_build_storage.up(dbs.main.db as AnyDb, { dialect: 'sqlite', embeddingDims: 384 })).resolves.toBeUndefined();
    } finally {
      await dbs.close();
    }
  });
});
