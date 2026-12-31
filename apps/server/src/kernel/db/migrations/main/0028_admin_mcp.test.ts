import { afterEach, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import { Migrator } from 'kysely/migration';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { newId } from '../../../lib/ids.js';
import { createDatabases, type Databases } from '../../index.js';
import { StaticMigrationProvider } from '../../migrator.js';
import { MAIN_MIGRATIONS, MIGRATION_TABLES } from '../index.js';
import type { MigrationContext } from '../types.js';

/**
 * 0028 on a database at the previous migration: existing OAuth rows become `environment`, the kind is constrained,
 * the hand-off tables exist; down revokes admin credentials (tokens, grants, keys of the system environment) before
 * the column goes, and up again works.
 */
const BEFORE = MAIN_MIGRATIONS.filter((m) => m.name < '0028_admin_mcp');

type AnyDb = Kysely<any>;
// up to 0028 only: later migrations have their own tests
const THROUGH = MAIN_MIGRATIONS.filter((m) => m.name <= '0028_admin_mcp');
const migrator = (db: AnyDb, ctx: MigrationContext, set = THROUGH) =>
  new Migrator({ db, provider: new StaticMigrationProvider(set, ctx), migrationTableName: MIGRATION_TABLES.main.table, migrationLockTableName: MIGRATION_TABLES.main.lock });

async function runScenario(db: AnyDb, ctx: MigrationContext) {
  const r0 = await migrator(db, ctx, BEFORE).migrateToLatest();
  if (r0.error) throw r0.error;
  const now = Date.UTC(2026, 11, 1);
  const t = DEFAULT_TENANT_ID;
  if (!(await db.selectFrom('tenants').select('id').where('id', '=', t).executeTakeFirst())) await db.insertInto('tenants').values({ id: t, slug: 'default', name: 'Default', created_at: now }).execute();
  const user = newId();
  await db.insertInto('users').values({ id: user, tenant_id: t, email: 'u@example.test', created_at: now, updated_at: now }).execute();
  const client = newId();
  await db.insertInto('oauth_clients').values({ id: client, tenant_id: t, client_id: 'c1', registration_type: 'dcr', client_name: 'Agent', redirect_uris: JSON.stringify(['http://127.0.0.1/cb']), token_endpoint_auth_method: 'none', created_at: now, updated_at: now }).execute();
  const ids = { gwServer: newId(), gwEnv: newId(), sysServer: newId(), sysEnv: newId() };
  await db.insertInto('servers').values({ id: ids.gwServer, tenant_id: t, slug: 'petstore', name: 'Petstore', kind: 'openapi', created_at: now, updated_at: now }).execute();
  await db.insertInto('environments').values({ id: ids.gwEnv, tenant_id: t, server_id: ids.gwServer, slug: 'dev', name: 'Dev', kind: 'dev', base_url: 'mock:', created_at: now, updated_at: now }).execute();
  await db.insertInto('servers').values({ id: ids.sysServer, tenant_id: t, slug: '_admin', name: 'Neurouter Admin', kind: 'openapi', created_at: now, updated_at: now }).execute();
  await db.insertInto('environments').values({ id: ids.sysEnv, tenant_id: t, server_id: ids.sysServer, slug: 'admin', name: 'Admin', kind: 'prod', base_url: 'system:admin', created_at: now, updated_at: now }).execute();
  const token = (id: string, env: string, server: string) => ({ id, tenant_id: t, token_hash: Buffer.from(id), kind: 'access', client_id: client, user_id: user, server_id: server, environment_id: env, scopes: 'mcp:tools', resource: 'http://x/mcp/petstore/dev', family_id: id, expires_at: now + 3_600_000, created_at: now });
  const gwToken = newId();
  await db.insertInto('oauth_tokens').values(token(gwToken, ids.gwEnv, ids.gwServer)).execute();

  const r1 = await migrator(db, ctx).migrateToLatest();
  if (r1.error) throw r1.error;
  expect((r1.results ?? []).map((r) => r.migrationName)).toEqual(['0028_admin_mcp']);
  // existing rows are gateway rows; the kind is constrained
  expect(await db.selectFrom('oauth_tokens').select('resource_kind').where('id', '=', gwToken).executeTakeFirstOrThrow()).toEqual({ resource_kind: 'environment' });
  await expect(db.insertInto('oauth_tokens').values({ ...token(newId(), ids.gwEnv, ids.gwServer), resource_kind: 'other' }).execute()).rejects.toThrow();
  await expect(db.insertInto('secret_requests').values({ id: newId(), tenant_id: t, user_id: user, server_id: ids.gwServer, environment_id: ids.gwEnv, name: 'X', status: 'other', created_at: now, expires_at: now }).execute()).rejects.toThrow();

  // admin credentials, then down
  const adminToken = newId();
  await db.insertInto('oauth_tokens').values({ ...token(adminToken, ids.sysEnv, ids.sysServer), scopes: 'admin:read admin:write', resource: 'http://x/mcp/_admin', resource_kind: 'admin' }).execute();
  const consent = newId();
  await db.insertInto('oauth_consents').values({ id: consent, tenant_id: t, user_id: user, client_id: client, environment_id: ids.sysEnv, scopes: 'admin:read', redirect_uri: 'http://127.0.0.1/cb', created_at: now, resource_kind: 'admin' }).execute();
  const key = (id: string, env: string, server: string, scopes: string[]) => ({ id, tenant_id: t, key_id: id.slice(-12), secret_hash: Buffer.from(id), display_prefix: 'nrk_live_x', name: id, owner_user_id: user, server_id: server, environment_id: env, scopes: JSON.stringify(scopes), created_at: now });
  const adminKey = newId();
  const gwKey = newId();
  await db.insertInto('api_keys').values(key(adminKey, ids.sysEnv, ids.sysServer, ['admin:read'])).execute();
  await db.insertInto('api_keys').values(key(gwKey, ids.gwEnv, ids.gwServer, ['tools:read'])).execute();
  await db.insertInto('key_reveals').values({ id: newId(), tenant_id: t, user_id: user, api_key_id: gwKey, kek_id: 'k1', sealed: Buffer.from('x'), created_at: now, expires_at: now }).execute();

  const down = await migrator(db, ctx).migrateDown();
  if (down.error) throw down.error;
  expect((down.results ?? []).map((r) => r.migrationName)).toEqual(['0028_admin_mcp']);
  await expect(db.selectFrom('key_reveals').selectAll().execute()).rejects.toThrow();
  await expect(db.selectFrom('secret_requests').selectAll().execute()).rejects.toThrow();
  await expect(db.selectFrom('oauth_tokens').select('resource_kind').execute()).rejects.toThrow();
  const revoked = async (table: string, id: string) => (await db.selectFrom(table).select('revoked_at').where('id', '=', id).executeTakeFirstOrThrow()).revoked_at;
  expect(await revoked('oauth_tokens', adminToken)).not.toBeNull();
  expect(await revoked('oauth_consents', consent)).not.toBeNull();
  expect(await revoked('api_keys', adminKey)).not.toBeNull();
  // gateway credentials are untouched
  expect(await revoked('oauth_tokens', gwToken)).toBeNull();
  expect(await revoked('api_keys', gwKey)).toBeNull();

  const again = await migrator(db, ctx).migrateToLatest();
  if (again.error) throw again.error;
  expect(await db.selectFrom('oauth_tokens').select('resource_kind').where('id', '=', adminToken).executeTakeFirstOrThrow()).toEqual({ resource_kind: 'environment' });
  expect(await db.selectFrom('key_reveals').selectAll().execute()).toEqual([]);
}

describe('0028_admin_mcp', () => {
  let dbs: Databases | undefined;
  afterEach(async () => {
    await dbs?.close();
    dbs = undefined;
  });

  it('SQLite: kinds, constraints, down revokes admin credentials, up again', async () => {
    dbs = createDatabases({ databaseUrl: 'sqlite::memory:' });
    await runScenario(dbs.main.db as AnyDb, { dialect: 'sqlite', embeddingDims: 384 });
  });

  it.skipIf(!process.env.NEUROUTER_TEST_PG_URL)('Postgres (real server, NEUROUTER_TEST_PG_URL): same result', async () => {
    const { resetPg } = await import('../../../../test/fakes/server.js');
    dbs = createDatabases({ databaseUrl: await resetPg(process.env.NEUROUTER_TEST_PG_URL!, 'nr_test_m0028') });
    await runScenario(dbs.main.db as AnyDb, { dialect: 'postgres', embeddingDims: 384 });
  }, 60_000);
});
