import { sql } from 'kysely';
import type { DialectMigration } from '../types.js';

/** Columns that hold gzipped bytes: compressing them again only costs the database CPU. */
const GZIPPED = [
  ['builds', 'python_stubs'],
  ['builds', 'mock_model'],
  ['spec_revisions', 'content'],
] as const;

/**
 * Build storage on Postgres (N-8). Storing a large spec's build is mostly the database compressing what it is sent:
 * Stripe's 612 tool definitions are 27 MB of `jsonb`, which Postgres compresses with pglz on the way into TOAST. On a
 * shared-core instance that took ~6 s of the ~9 s a Finish took (locally, with Postgres limited to 0.2 CPU: 7.4 s for
 * the tool rows, 2.1 s with lz4). So:
 * - `tools.def` is compressed with lz4 (Postgres 14+ built with lz4), which is several times cheaper than pglz at a
 *   similar ratio. Where lz4 is not available the column keeps the default, and the migration still succeeds.
 * - Columns that hold gzipped bytes are stored without a second compression attempt (`storage external`).
 * Both only change how new values are written: no table rewrite, existing rows stay as they are.
 */
export const m0018_build_storage: DialectMigration = {
  name: '0018_build_storage',
  async up(db, { dialect }) {
    if (dialect !== 'postgres') return;
    await sql`do $$ begin execute 'alter table tools alter column def set compression lz4'; exception when others then raise notice 'tools.def keeps the default compression: %', sqlerrm; end $$`.execute(db);
    for (const [table, column] of GZIPPED) await sql`alter table ${sql.table(table)} alter column ${sql.ref(column)} set storage external`.execute(db);
  },
  async down(db, { dialect }) {
    if (dialect !== 'postgres') return;
    await sql`alter table tools alter column def set compression default`.execute(db);
    for (const [table, column] of GZIPPED) await sql`alter table ${sql.table(table)} alter column ${sql.ref(column)} set storage extended`.execute(db);
  },
};
