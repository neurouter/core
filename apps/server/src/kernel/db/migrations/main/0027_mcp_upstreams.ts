import { sql, type Kysely } from 'kysely';
import { columnTypes, inList, isBool, jsonDefault } from '../../columns.js';
import type { Dialect } from '../../url.js';
import { dropTables, type DialectMigration } from '../types.js';

/**
 * MCP upstreams (docs/mcp-upstreams.md): an existing MCP server as a Neurouter server.
 *
 * - `servers.kind` + `mcp`, `spec_revisions.format` + `mcp-tools`, `tools.kind` + `mcp`. These are CHECK lists:
 *   Postgres replaces the constraint; SQLite rebuilds the three tables with the documented procedure (foreign keys
 *   off, copy, swap, foreign key check), because a plain `DROP TABLE servers` would cascade into every child table.
 * - `environments.upstream_state`: the era probe, drift and sync state of an MCP-upstream environment.
 * - `upstream_tokens` + `owner_kind` (`user` | `shared`: one admin-connected account everybody uses; `user_id` is
 *   the admin who connected it), `issuer`, `resource`, `granted_scopes`, `pending_scopes` (step-up).
 * - `spec_previews` + `connection` (a sealed token from signing in during an import) and `source_kind`.
 * - new `upstream_auth_servers` (OAuth discovery cache), `upstream_oauth_clients` (Neurouter's registration at an
 *   upstream authorization server, keyed by issuer), `upstream_mcp_states` (OAuth states of MCP sign-ins: their
 *   environment is optional, because an import signs in before any environment exists) and `upstream_mcp_sessions`
 *   (sessions of servers on protocol 2025-11-25 and earlier).
 *
 * Down refuses while an MCP server exists (its rows could not satisfy the narrower lists).
 */
const SERVER_KINDS_OLD = ['openapi', 'graphql'];
const SERVER_KINDS = [...SERVER_KINDS_OLD, 'mcp'];
const FORMATS_OLD = ['openapi-3.0', 'openapi-3.1', 'graphql-sdl', 'graphql-introspection'];
const FORMATS = [...FORMATS_OLD, 'mcp-tools'];
const TOOL_KINDS_OLD = ['http', 'graphql', 'composite'];
const TOOL_KINDS = [...TOOL_KINDS_OLD, 'mcp'];

const WIDEN: Array<{ table: string; column: string; from: string[]; to: string[] }> = [
  { table: 'servers', column: 'kind', from: SERVER_KINDS_OLD, to: SERVER_KINDS },
  { table: 'spec_revisions', column: 'format', from: FORMATS_OLD, to: FORMATS },
  { table: 'tools', column: 'kind', from: TOOL_KINDS_OLD, to: TOOL_KINDS },
];

const lits = (v: string[]) => v.map((x) => `'${x}'`).join(', ');

/** Postgres: replace the column's CHECK constraint (named by Postgres when the table was created). */
async function pgSetCheck(db: Kysely<unknown>, table: string, column: string, values: string[]): Promise<void> {
  const rows = await sql<{ conname: string }>`
    select conname from pg_constraint
    where conrelid = ${table}::regclass and contype = 'c' and pg_get_constraintdef(oid) like ${`%(${column} = ANY%`}`.execute(db);
  for (const r of rows.rows) await sql`alter table ${sql.table(table)} drop constraint ${sql.id(r.conname)}`.execute(db);
  await sql`alter table ${sql.table(table)} add constraint ${sql.id(`${table}_${column}_check`)} check (${sql.ref(column)} in (${sql.join(values.map((v) => sql.lit(v)))}))`.execute(db);
}

/**
 * SQLite: rebuild a table with one CHECK list changed (sqlite.org/lang_altertable.html, "other kinds of table
 * schema changes"). The table's own SQL is reused with only the list replaced; every row (and rowid, which the FTS
 * index of `tools` points at) is copied; indexes and triggers are re-created. Runs with foreign keys off, which
 * SQLite allows only outside a transaction: Kysely runs SQLite migrations outside one, and this refuses otherwise.
 */
async function sqliteSetCheck(db: Kysely<unknown>, table: string, column: string, from: string[], to: string[]): Promise<void> {
  const def = await sql<{ sql: string }>`select sql from sqlite_master where type = 'table' and name = ${table}`.execute(db);
  const create = def.rows[0]?.sql;
  if (!create) throw new Error(`0027: table ${table} not found`);
  const re = new RegExp(`("${column}"\\s+in\\s*\\()\\s*${from.map((v) => `'${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`).join('\\s*,\\s*')}\\s*\\)`, 'i');
  if (!re.test(create)) {
    if (new RegExp(`'${to[to.length - 1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`).test(create)) return; // already widened
    throw new Error(`0027: cannot find the ${table}.${column} CHECK list to widen`);
  }
  const widened = create.replace(re, `$1${lits(to)})`);
  const tmp = `${table}__0027`;
  const createTmp = widened.replace(/^CREATE TABLE\s+("?)[A-Za-z_]+\1/i, `CREATE TABLE "${tmp}"`);
  const extras = await sql<{ sql: string }>`select sql from sqlite_master where tbl_name = ${table} and type in ('index', 'trigger') and sql is not null`.execute(db);
  const cols = await sql<{ name: string }>`select name from pragma_table_info(${table})`.execute(db);
  const list = cols.rows.map((c) => `"${c.name}"`).join(', ');
  await sql.raw(createTmp).execute(db);
  await sql.raw(`insert into "${tmp}" (rowid, ${list}) select rowid, ${list} from "${table}"`).execute(db);
  await sql.raw(`drop table "${table}"`).execute(db);
  await sql.raw(`alter table "${tmp}" rename to "${table}"`).execute(db);
  for (const x of extras.rows) await sql.raw(x.sql).execute(db);
}

async function widenSqlite(db: Kysely<unknown>, lists: typeof WIDEN, dir: 'up' | 'down'): Promise<void> {
  await sql`pragma foreign_keys = off`.execute(db);
  try {
    const fk = await sql<{ foreign_keys: number }>`pragma foreign_keys`.execute(db);
    if (Number(fk.rows[0]?.foreign_keys ?? 1) !== 0) throw new Error('0027: foreign keys could not be turned off (inside a transaction?); refusing to rebuild tables');
    // sqlite.org/lang_altertable.html "other kinds of table schema changes": the rebuild runs in one transaction, so a
    // failure or a crash leaves the old tables, and with legacy_alter_table on the rename does not re-check views and
    // triggers that name the (just dropped) table, so those keep working.
    await sql`pragma legacy_alter_table = on`.execute(db);
    await sql`begin immediate`.execute(db);
    try {
      for (const w of lists) await sqliteSetCheck(db, w.table, w.column, dir === 'up' ? w.from : w.to, dir === 'up' ? w.to : w.from);
      const bad = await sql<{ table: string }>`pragma foreign_key_check`.execute(db);
      if (bad.rows.length) throw new Error(`0027: foreign key check failed after the rebuild (${bad.rows.length} rows)`);
      await sql`commit`.execute(db);
    } catch (e) {
      await sql`rollback`.execute(db);
      throw e;
    }
  } finally {
    await sql`pragma legacy_alter_table = off`.execute(db);
    await sql`pragma foreign_keys = on`.execute(db);
  }
}

async function widen(db: Kysely<unknown>, dialect: Dialect, dir: 'up' | 'down'): Promise<void> {
  if (dialect === 'postgres') {
    for (const w of WIDEN) await pgSetCheck(db, w.table, w.column, dir === 'up' ? w.to : w.from);
    return;
  }
  await widenSqlite(db, WIDEN, dir);
}

export const UPSTREAM_TOKEN_OWNER_KINDS = ['user', 'shared'] as const;
export const MCP_STATE_PURPOSES = ['connect', 'step_up', 'shared', 'import'] as const;
export const MCP_REGISTRATIONS = ['preregistered', 'cimd', 'dcr'] as const;

export const m0027_mcp_upstreams: DialectMigration = {
  name: '0027_mcp_upstreams',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await widen(db, dialect, 'up');

    await db.schema.alterTable('environments').addColumn('upstream_state', T.json).execute();
    await db.schema.alterTable('upstream_tokens').addColumn('owner_kind', T.text, (c) => c.notNull().defaultTo('user').check(inList('owner_kind', UPSTREAM_TOKEN_OWNER_KINDS))).execute();
    await db.schema.alterTable('upstream_tokens').addColumn('issuer', T.text).execute();
    await db.schema.alterTable('upstream_tokens').addColumn('resource', T.text).execute();
    await db.schema.alterTable('upstream_tokens').addColumn('granted_scopes', T.text).execute();
    await db.schema.alterTable('upstream_tokens').addColumn('pending_scopes', T.text).execute();
    await db.schema.alterTable('spec_previews').addColumn('connection', T.blob).execute();
    await db.schema.alterTable('spec_previews').addColumn('source_kind', T.text).execute();

    await db.schema
      .createTable('upstream_auth_servers')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('environment_id', T.id, (c) => c.notNull().references('environments.id').onDelete('cascade'))
      .addColumn('resource', T.text, (c) => c.notNull())
      .addColumn('prm', T.json)
      .addColumn('issuer', T.text)
      .addColumn('as_metadata', T.json)
      .addColumn('proposed_issuer', T.text)
      .addColumn('challenge_scopes', T.text)
      .addColumn('pinned', T.bool, (c) => c.notNull().defaultTo(0).check(isBool('pinned')))
      .addColumn('status', T.text, (c) => c.notNull().check(inList('status', ['ok', 'issuer_changed', 'failed', 'not_needed'])))
      .addColumn('error', T.text)
      .addColumn('fetched_at', T.ts, (c) => c.notNull())
      .addColumn('expires_at', T.ts, (c) => c.notNull())
      .addUniqueConstraint('uq_upstream_auth_servers', ['tenant_id', 'environment_id'])
      .execute();

    await db.schema
      .createTable('upstream_oauth_clients')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('environment_id', T.id, (c) => c.notNull().references('environments.id').onDelete('cascade'))
      .addColumn('issuer', T.text, (c) => c.notNull())
      .addColumn('registration', T.text, (c) => c.notNull().check(inList('registration', MCP_REGISTRATIONS)))
      .addColumn('client_id', T.text, (c) => c.notNull())
      .addColumn('dek_id', T.id)
      .addColumn('secret_nonce', T.blob)
      .addColumn('secret_ciphertext', T.blob)
      .addColumn('rat_nonce', T.blob)
      .addColumn('rat_ciphertext', T.blob)
      .addColumn('metadata', T.json, (c) => c.notNull().defaultTo(jsonDefault('{}')))
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addColumn('updated_at', T.ts, (c) => c.notNull())
      .addUniqueConstraint('uq_upstream_oauth_clients', ['tenant_id', 'environment_id', 'issuer'])
      .execute();

    await db.schema
      .createTable('upstream_mcp_states')
      .addColumn('state_hash', T.blob, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('user_id', T.id, (c) => c.notNull())
      .addColumn('environment_id', T.id)
      .addColumn('preview_id', T.id)
      .addColumn('purpose', T.text, (c) => c.notNull().check(inList('purpose', MCP_STATE_PURPOSES)))
      .addColumn('issuer', T.text, (c) => c.notNull())
      .addColumn('resource', T.text, (c) => c.notNull())
      .addColumn('scopes', T.text, (c) => c.notNull().defaultTo(''))
      .addColumn('client', T.json, (c) => c.notNull().defaultTo(jsonDefault('{}')))
      .addColumn('code_verifier_enc', T.blob, (c) => c.notNull())
      .addColumn('redirect_after', T.text, (c) => c.notNull())
      .addColumn('expires_at', T.ts, (c) => c.notNull())
      .execute();
    await db.schema.createIndex('idx_upstream_mcp_states_expires').on('upstream_mcp_states').column('expires_at').execute();

    await db.schema
      .createTable('upstream_mcp_sessions')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('environment_id', T.id, (c) => c.notNull().references('environments.id').onDelete('cascade'))
      .addColumn('owner_key', T.text, (c) => c.notNull())
      .addColumn('conversation_key', T.text, (c) => c.notNull())
      .addColumn('dek_id', T.id, (c) => c.notNull())
      .addColumn('session_nonce', T.blob, (c) => c.notNull())
      .addColumn('session_ciphertext', T.blob, (c) => c.notNull())
      .addColumn('protocol_version', T.text, (c) => c.notNull())
      .addColumn('capabilities', T.json, (c) => c.notNull().defaultTo(jsonDefault('{}')))
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addColumn('last_used_at', T.ts, (c) => c.notNull())
      .addColumn('expires_at', T.ts, (c) => c.notNull())
      .addUniqueConstraint('uq_upstream_mcp_sessions', ['tenant_id', 'environment_id', 'owner_key', 'conversation_key'])
      .execute();
    await db.schema.createIndex('idx_upstream_mcp_sessions_expires').on('upstream_mcp_sessions').column('expires_at').execute();
  },
  async down(db, { dialect }) {
    const n = await sql<{ n: number }>`select count(*) as n from servers where kind = 'mcp'`.execute(db);
    if (Number(n.rows[0]?.n ?? 0) > 0) throw new Error('0027 down: MCP upstream servers exist; delete them first');
    await dropTables(db, ['upstream_mcp_sessions', 'upstream_mcp_states', 'upstream_oauth_clients', 'upstream_auth_servers']);
    for (const c of ['source_kind', 'connection']) await db.schema.alterTable('spec_previews').dropColumn(c).execute();
    // shared connections have no per-user meaning after a downgrade
    await sql`delete from upstream_tokens where owner_kind = 'shared'`.execute(db);
    for (const c of ['pending_scopes', 'granted_scopes', 'resource', 'issuer', 'owner_kind']) await db.schema.alterTable('upstream_tokens').dropColumn(c).execute();
    await db.schema.alterTable('environments').dropColumn('upstream_state').execute();
    await sql`delete from spec_revisions where format = 'mcp-tools'`.execute(db);
    await sql`delete from tools where kind = 'mcp'`.execute(db);
    await widen(db, dialect, 'down');
  },
};
