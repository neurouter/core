import { afterEach, describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { newId } from '../../../lib/ids.js';
import { createDatabases, type Databases } from '../../index.js';
import { StaticMigrationProvider } from '../../migrator.js';
import { MAIN_MIGRATIONS, MIGRATION_TABLES } from '../index.js';
import type { MigrationContext } from '../types.js';

/**
 * 0027 on a database at 0024: the widened CHECK lists accept MCP rows, the rows of the rebuilt tables (and every
 * child row pointing at them) survive, and down refuses while an MCP server exists.
 */
const BEFORE = MAIN_MIGRATIONS.filter((m) => m.name <= '0024_batch_approvals');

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
  const env = newId();
  const rev = newId();
  const build = newId();
  await db.insertInto('servers').values({ id: srv, tenant_id: DEFAULT_TENANT_ID, slug: 'petstore', name: 'Petstore', kind: 'openapi', created_at: now, updated_at: now }).execute();
  await db.insertInto('environments').values({ id: env, tenant_id: DEFAULT_TENANT_ID, server_id: srv, slug: 'prod', name: 'Prod', kind: 'prod', base_url: 'https://api.example.test', created_at: now, updated_at: now }).execute();
  await db.insertInto('spec_revisions').values({ id: rev, tenant_id: DEFAULT_TENANT_ID, server_id: srv, rev: 1, format: 'openapi-3.1', content_type: 'application/json', content_hash: 'h', content: Buffer.from('{}'), content_bytes: 2, operation_count: 1, created_at: now }).execute();
  await db.insertInto('builds').values({ id: build, tenant_id: DEFAULT_TENANT_ID, server_id: srv, spec_revision_id: rev, compiler_version: '1', hash: 'b', status: 'ok', created_at: now }).execute();
  await db.insertInto('tools').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, build_id: build, server_id: srv, key: 'GET /pets', name: 'list_pets', py_name: 'list_pets', title: 'List pets', description: 'Lists pets', kind: 'http', write: 0, hidden: 0, tags: '[]', def: '{}', def_hash: 'd', search_text: 'list pets' }).execute();
  await db.updateTable('environments').set({ build_id: build }).where('id', '=', env).execute();
  if (ctx.dialect === 'sqlite') await sql`insert into tools_fts (rowid, name, title, description, search_text) select seq, name, title, description, search_text from tools`.execute(db);
  // MCP rows are refused before 0027
  await expect(db.insertInto('servers').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, slug: 'early', name: 'Early', kind: 'mcp', created_at: now, updated_at: now }).execute()).rejects.toThrow();

  const r1 = await migrator(db, ctx).migrateToLatest();
  if (r1.error) throw r1.error;
  expect((r1.results ?? []).map((r) => r.migrationName)).toContain('0027_mcp_upstreams');

  // everything survived the rebuild, children still point at their parents
  expect(await db.selectFrom('servers').select('id').execute()).toHaveLength(1);
  expect((await db.selectFrom('environments').select('build_id').where('id', '=', env).executeTakeFirstOrThrow()).build_id).toBe(build);
  expect(await db.selectFrom('tools').select('name').where('build_id', '=', build).execute()).toEqual([{ name: 'list_pets' }]);
  expect(await db.selectFrom('spec_revisions').select('id').execute()).toHaveLength(1);
  if (ctx.dialect === 'sqlite') {
    expect((await sql`pragma foreign_key_check`.execute(db)).rows).toEqual([]);
    // the full-text index still finds the copied tool
    const hits = await sql<{ name: string }>`select t.name from tools_fts f join tools t on t.seq = f.rowid where tools_fts match 'pets'`.execute(db);
    expect(hits.rows.map((r) => r.name)).toEqual(['list_pets']);
  }
  // deleting a server still cascades to its environments (foreign keys of the rebuilt table)
  const tmp = newId();
  await db.insertInto('servers').values({ id: tmp, tenant_id: DEFAULT_TENANT_ID, slug: 'tmp', name: 'Tmp', kind: 'openapi', created_at: now, updated_at: now }).execute();
  await db.insertInto('environments').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, server_id: tmp, slug: 'x', name: 'X', kind: 'dev', base_url: 'mock:', created_at: now, updated_at: now }).execute();
  if (ctx.dialect === 'sqlite') await sql`pragma foreign_keys = on`.execute(db);
  await db.deleteFrom('servers').where('id', '=', tmp).execute();
  expect(await db.selectFrom('environments').select('id').where('server_id', '=', tmp).execute()).toEqual([]);

  // MCP rows are accepted now; the new columns and tables exist
  const mcp = newId();
  await db.insertInto('servers').values({ id: mcp, tenant_id: DEFAULT_TENANT_ID, slug: 'tracker', name: 'Tracker', kind: 'mcp', created_at: now, updated_at: now }).execute();
  await db.insertInto('spec_revisions').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, server_id: mcp, rev: 1, format: 'mcp-tools', content_type: 'application/json', content_hash: 'm', content: Buffer.from('{}'), content_bytes: 2, operation_count: 0, created_at: now }).execute();
  const st = await db.selectFrom('environments').select('upstream_state').where('id', '=', env).executeTakeFirstOrThrow();
  expect(st.upstream_state === null || typeof st.upstream_state === 'string' || typeof st.upstream_state === 'object').toBe(true);
  for (const t of ['upstream_auth_servers', 'upstream_oauth_clients', 'upstream_mcp_states', 'upstream_mcp_sessions']) expect(await db.selectFrom(t).selectAll().execute()).toEqual([]);

  // later migrations first
  for (const later of ['0030_eval_heldout', '0029_eval_honest', '0028_admin_mcp']) {
    const r = await migrator(db, ctx).migrateDown();
    if (r.error) throw r.error;
    expect((r.results ?? []).map((x) => x.migrationName)).toEqual([later]);
  }
  // down refuses while an MCP server exists
  const refused = await migrator(db, ctx).migrateDown();
  expect(String(refused.error)).toMatch(/MCP upstream servers exist/);
  await db.deleteFrom('spec_revisions').where('server_id', '=', mcp).execute();
  await db.deleteFrom('servers').where('id', '=', mcp).execute();
  const down = await migrator(db, ctx).migrateDown();
  if (down.error) throw down.error;
  expect((down.results ?? []).map((r) => r.migrationName)).toEqual(['0027_mcp_upstreams']);
  await expect(db.selectFrom('upstream_mcp_sessions').selectAll().execute()).rejects.toThrow();
  expect(await db.selectFrom('tools').select('name').where('build_id', '=', build).execute()).toEqual([{ name: 'list_pets' }]);
  await expect(db.insertInto('servers').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, slug: 'late', name: 'Late', kind: 'mcp', created_at: now, updated_at: now }).execute()).rejects.toThrow();
  // and up again
  const again = await migrator(db, ctx).migrateToLatest();
  if (again.error) throw again.error;
  expect(await db.selectFrom('servers').select('id').execute()).toHaveLength(1);
}

describe('0027_mcp_upstreams', () => {
  let dbs: Databases | undefined;
  afterEach(async () => {
    await dbs?.close();
    dbs = undefined;
  });

  it('SQLite: CHECK lists widened by a table rebuild; rows and children survive; down refuses with MCP servers', async () => {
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
    dbs = createDatabases({ databaseUrl: await resetPg(process.env.NEUROUTER_TEST_PG_URL!, 'nr_test_m0027') });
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
