import { sql, type Kysely } from 'kysely';
import { columnTypes, type ColumnTypes } from '../../columns.js';
import type { DialectMigration } from '../types.js';

/** Overlay revision sources after this migration (the CLI's REST calls and the Admin MCP join console/file/suggestion/revert). */
export const OVERLAY_SOURCES = ['console', 'file', 'suggestion', 'revert', 'api', 'mcp'] as const;
const OLD_SOURCES = ['console', 'file', 'suggestion', 'revert'] as const;

const list = (v: readonly string[]) => `(${v.map((x) => `'${x}'`).join(', ')})`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function addColumns(db: Kysely<any>, T: ColumnTypes): Promise<void> {
  await db.schema.alterTable('overlay_revisions').addColumn('approval_id', T.id).execute();
  await db.schema.alterTable('overlay_revisions').addColumn('approved_by', T.id).execute();
  await db.schema.alterTable('servers').addColumn('overlay_file_hash', T.text).execute();
  await db.schema.createIndex('ix_tools_server_key').on('tools').columns(['server_id', 'key', 'build_id']).execute();
  await db.schema.createIndex('ix_tool_embeddings_hash').on('tool_embeddings').columns(['tenant_id', 'model_id', 'text_hash']).execute();
}

/**
 * Overlay editing from the console:
 * - `overlay_revisions.source` accepts `api` and `mcp`;
 * - `overlay_revisions.approval_id`, `approved_by`: who approved a change a host's publish gate held (unused by core yet);
 * - `servers.overlay_file_hash`: the hash of the overlay file config sync last published, so it republishes only when
 *   the file changed (never over a newer console revision by itself);
 * - `ix_tools_server_key`: a tool by its stable key (the console's tool page after a publish, "formerly" names);
 * - `ix_tool_embeddings_hash`: vectors reused by document hash when a build's tools are written.
 *
 * SQLite cannot alter a CHECK constraint: the table is rebuilt from its own DDL with only the list replaced. Nothing
 * references `overlay_revisions` by foreign key. Down (dev only): drops the columns and indexes, keeps the wider check.
 */
export const m0026_overlay_editing: DialectMigration = {
  name: '0026_overlay_editing',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    if (dialect === 'postgres') {
      const r = await sql<{ conname: string }>`select conname from pg_constraint where conrelid = 'overlay_revisions'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%source%'`.execute(db);
      for (const c of r.rows) await sql`alter table overlay_revisions drop constraint ${sql.id(c.conname)}`.execute(db);
      await sql.raw(`alter table overlay_revisions add constraint ck_overlay_revisions_source check (source in ${list(OVERLAY_SOURCES)})`).execute(db);
    } else {
      const r = await sql<{ sql: string }>`select sql from sqlite_master where type = 'table' and name = 'overlay_revisions'`.execute(db);
      const ddl = r.rows[0]?.sql;
      if (!ddl) throw new Error('0026: overlay_revisions not found');
      // already wide (up again after a down, which keeps the check)
      if (ddl.includes(list(OVERLAY_SOURCES))) return addColumns(db, T);
      if (!ddl.includes(list(OLD_SOURCES))) throw new Error('0026: unexpected overlay_revisions DDL (source check not found)');
      const next = ddl.replace(list(OLD_SOURCES), list(OVERLAY_SOURCES)).replace(/^CREATE TABLE ("?)overlay_revisions\1/i, 'CREATE TABLE "overlay_revisions_0026"');
      await sql.raw(next).execute(db);
      await sql`insert into overlay_revisions_0026 select * from overlay_revisions`.execute(db);
      await sql`drop table overlay_revisions`.execute(db);
      await sql`alter table overlay_revisions_0026 rename to overlay_revisions`.execute(db);
    }
    await addColumns(db, T);
  },
  async down(db) {
    await db.schema.dropIndex('ix_tool_embeddings_hash').ifExists().execute();
    await db.schema.dropIndex('ix_tools_server_key').ifExists().execute();
    await db.schema.alterTable('servers').dropColumn('overlay_file_hash').execute();
    await db.schema.alterTable('overlay_revisions').dropColumn('approved_by').execute();
    await db.schema.alterTable('overlay_revisions').dropColumn('approval_id').execute();
  },
};
