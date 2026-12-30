import { afterEach, describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect } from 'kysely';
import { Migrator } from 'kysely/migration';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { newId } from '../../../lib/ids.js';
import { policyContentHash } from '../../../policy/content.js';
import { createDatabases, type Databases } from '../../index.js';
import { StaticMigrationProvider } from '../../migrator.js';
import { MAIN_MIGRATIONS, MIGRATION_TABLES } from '../index.js';
import type { MigrationContext } from '../types.js';

/** 0023 on a database at 0022: a policy set + rev 1 per environment from `environments.policies`; down drops it all. */
const BEFORE = MAIN_MIGRATIONS.filter((m) => m.name <= '0022_task_policy_history');

type AnyDb = Kysely<any>;
const migrator = (db: AnyDb, ctx: MigrationContext, set = MAIN_MIGRATIONS) =>
  new Migrator({ db, provider: new StaticMigrationProvider(set, ctx), migrationTableName: MIGRATION_TABLES.main.table, migrationLockTableName: MIGRATION_TABLES.main.lock });

const RULES = [{ name: 'no-deletes', deny: { tools: ['delete_pet'] }, message: 'No deletes.' }];

async function runScenario(db: AnyDb, ctx: MigrationContext) {
  const r0 = await migrator(db, ctx, BEFORE).migrateToLatest();
  if (r0.error) throw r0.error;
  const now = Date.UTC(2026, 11, 1);
  if (!(await db.selectFrom('tenants').select('id').where('id', '=', DEFAULT_TENANT_ID).executeTakeFirst())) {
    await db.insertInto('tenants').values({ id: DEFAULT_TENANT_ID, slug: 'default', name: 'Default', created_at: now }).execute();
  }
  const srv = newId();
  const withRules = newId();
  const empty = newId();
  await db.insertInto('servers').values({ id: srv, tenant_id: DEFAULT_TENANT_ID, slug: 'petstore', name: 'Petstore', kind: 'openapi', created_at: now, updated_at: now }).execute();
  await db.insertInto('environments').values({ id: withRules, tenant_id: DEFAULT_TENANT_ID, server_id: srv, slug: 'prod', name: 'Prod', kind: 'prod', base_url: 'https://api.example.test', policies: JSON.stringify(RULES), managed_by: 'file', config_path: 'neurouter.yaml', config_line: 12, created_at: now, updated_at: now }).execute();
  await db.insertInto('environments').values({ id: empty, tenant_id: DEFAULT_TENANT_ID, server_id: srv, slug: 'mock', name: 'Mock', kind: 'dev', base_url: 'mock:', created_at: now, updated_at: now }).execute();

  const r1 = await migrator(db, ctx).migrateToLatest();
  if (r1.error) throw r1.error;
  expect((r1.results ?? []).map((r) => r.migrationName)).toEqual(['0023_policy_sets', '0024_batch_approvals', '0026_overlay_editing', '0027_mcp_upstreams', '0028_admin_mcp', '0029_eval_honest', '0030_eval_heldout']);

  const sets = await db.selectFrom('policy_sets').selectAll().orderBy('environment_id').execute();
  expect(sets).toHaveLength(2);
  const set = sets.find((s) => s.environment_id === withRules)!;
  expect(set).toMatchObject({ tenant_id: DEFAULT_TENANT_ID, scope: 'environment', published_rev: 1, default_effect: 'allow', managed_by: 'file', config_path: 'neurouter.yaml', config_line: 12 });
  const rev = await db.selectFrom('policy_revisions').selectAll().where('set_id', '=', set.id).executeTakeFirstOrThrow();
  const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
  expect(rev).toMatchObject({ rev: 1, source: 'migration', default_effect: 'allow', cedar_text: null, based_on_rev: null, created_by: null });
  expect(json(rev.shorthand)).toEqual(RULES);
  expect(rev.hash).toBe(policyContentHash({ defaultEffect: 'allow', shorthand: RULES, cedar: null }));
  expect(json(rev.compiled).text).toContain('@id("env:no-deletes")');
  const emptyRev = await db.selectFrom('policy_revisions as r').innerJoin('policy_sets as s', 's.id', 'r.set_id').select(['r.shorthand', 's.managed_by']).where('s.environment_id', '=', empty).executeTakeFirstOrThrow();
  expect(json(emptyRev.shorthand)).toEqual([]);
  // the mirror column is untouched
  const env = await db.selectFrom('environments').select('policies').where('id', '=', withRules).executeTakeFirstOrThrow();
  expect(json(env.policies)).toEqual(RULES);
  // one set per environment, one org set per tenant
  await expect(db.insertInto('policy_sets').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, scope: 'environment', environment_id: withRules, created_at: now, updated_at: now }).execute()).rejects.toThrow();
  await db.insertInto('policy_sets').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, scope: 'org', environment_id: null, created_at: now, updated_at: now }).execute();
  await expect(db.insertInto('policy_sets').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, scope: 'org', environment_id: null, created_at: now, updated_at: now }).execute()).rejects.toThrow();
  await expect(db.insertInto('policy_sets').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, scope: 'org', environment_id: empty, created_at: now, updated_at: now }).execute()).rejects.toThrow();

  // down: tables and the builds column are gone; environments.policies still holds the rules
  // later migrations first (0030_eval_heldout, 0029_eval_honest, 0028_admin_mcp, 0027_mcp_upstreams, 0026_overlay_editing, 0024_batch_approvals), then 0023
  for (const name of ['0030_eval_heldout', '0029_eval_honest', '0028_admin_mcp', '0027_mcp_upstreams', '0026_overlay_editing', '0024_batch_approvals']) {
    const later = await migrator(db, ctx).migrateDown();
    if (later.error) throw later.error;
    expect((later.results ?? []).map((r) => r.migrationName)).toEqual([name]);
  }
  const down = await migrator(db, ctx).migrateDown();
  if (down.error) throw down.error;
  expect((down.results ?? []).map((r) => r.migrationName)).toEqual(['0023_policy_sets']);
  await expect(db.selectFrom('policy_sets').selectAll().execute()).rejects.toThrow();
  await expect(db.selectFrom('builds').select('policy_check').execute()).rejects.toThrow();
  expect(json((await db.selectFrom('environments').select('policies').where('id', '=', withRules).executeTakeFirstOrThrow()).policies)).toEqual(RULES);
  // and up again
  const again = await migrator(db, ctx).migrateToLatest();
  if (again.error) throw again.error;
  expect(await db.selectFrom('policy_sets').select('id').execute()).toHaveLength(2);
}

describe('0023_policy_sets', () => {
  let dbs: Databases | undefined;
  afterEach(async () => {
    await dbs?.close();
    dbs = undefined;
  });

  it('SQLite: rev 1 per environment, constraints, down and up again', async () => {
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
    dbs = createDatabases({ databaseUrl: await resetPg(process.env.NEUROUTER_TEST_PG_URL!, 'nr_test_m0023') });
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
