import { columnTypes } from '../../columns.js';
import { dropTables, type DialectMigration } from '../types.js';

/**
 * Customer access (0.6.0): an environment whose per-user sign-in is open to `customers` lets anyone who can
 * sign in to the API connect, without a Neurouter account. Each customer is a `users` row without a
 * membership (it can never open the console) and one identity per (tenant, environment, API subject):
 * the JWT `sub` of the API's token, else the sign-in name.
 */
export const m0017_customers: DialectMigration = {
  name: '0017_customers',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema
      .createTable('customer_identities')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull().references('tenants.id').onDelete('cascade'))
      .addColumn('environment_id', T.id, (c) => c.notNull().references('environments.id').onDelete('cascade'))
      .addColumn('user_id', T.id, (c) => c.notNull().references('users.id').onDelete('cascade'))
      .addColumn('subject', T.text, (c) => c.notNull())
      .addColumn('label', T.text, (c) => c.notNull())
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addColumn('last_sign_in_at', T.ts, (c) => c.notNull())
      .addUniqueConstraint('uq_customer_identities_subject', ['tenant_id', 'environment_id', 'subject'])
      .execute();
    await db.schema.createIndex('ix_customer_identities_user').on('customer_identities').columns(['user_id', 'environment_id']).execute();
  },
  async down(db) {
    await dropTables(db, ['customer_identities']);
  },
};
