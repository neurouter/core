import { columnTypes } from '../../columns.js';
import { dropTables, type DialectMigration } from '../types.js';

/**
 * IdP claims and groups (Cedar design §5.5): one row per user with the claims of their latest verified sign-in
 * (ID token of the OIDC_* provider, Google or Microsoft; GitHub has none). Only the claims some organization's
 * mapping names are kept, normalized and bounded; each organization maps them to groups and attributes when a
 * principal is built. A global table (user scope, like `user_identities`): the same snapshot serves every
 * organization the user belongs to.
 */
export const m0021_user_claims: DialectMigration = {
  name: '0021_user_claims',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema
      .createTable('user_claims')
      .addColumn('user_id', T.id, (c) => c.primaryKey().references('users.id').onDelete('cascade'))
      .addColumn('provider', T.text, (c) => c.notNull())
      .addColumn('issuer', T.text, (c) => c.notNull())
      .addColumn('claims', T.json, (c) => c.notNull())
      .addColumn('captured_at', T.ts, (c) => c.notNull())
      .execute();
  },
  async down(db) {
    await dropTables(db, ['user_claims']);
  },
};
