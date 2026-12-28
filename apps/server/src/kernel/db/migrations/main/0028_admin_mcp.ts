import { columnTypes, inList } from '../../columns.js';
import { dropTables, type DialectMigration } from '../types.js';

/**
 * Admin MCP (docs/admin-mcp.md):
 * - `oauth_tokens`, `oauth_codes`, `oauth_consents` get `resource_kind` (`environment` | `admin`, default
 *   `environment`). A token minted for the admin resource authenticates only there, and a gateway token only on a
 *   gateway environment, even if a bug elsewhere let a token reach the other door;
 * - `secret_requests`: an agent asked its user to enter a secret value in the console (the value never passes
 *   through the agent); bound to the tenant, the user, the environment, the name and an expiry;
 * - `key_reveals`: the token of an API key an agent created, sealed (AES-256-GCM under the keyring) for 15 minutes
 *   and shown once, to the same user, on the console's reveal page.
 *
 * The system server and environment are ordinary `servers` / `environments` rows (slug `_admin`, base URL
 * `system:admin`), so no column becomes nullable. Down: revoke admin tokens, grants and keys, then drop the tables and
 * the columns.
 */
export const RESOURCE_KINDS = ['environment', 'admin'] as const;
export const SECRET_REQUEST_STATUSES = ['pending', 'set', 'expired'] as const;

export const m0028_admin_mcp: DialectMigration = {
  name: '0028_admin_mcp',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    for (const table of ['oauth_tokens', 'oauth_codes', 'oauth_consents']) {
      await db.schema
        .alterTable(table)
        .addColumn('resource_kind', T.text, (c) => c.notNull().defaultTo('environment').check(inList('resource_kind', RESOURCE_KINDS)))
        .execute();
    }
    await db.schema
      .createTable('secret_requests')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('user_id', T.id, (c) => c.notNull())
      .addColumn('server_id', T.id, (c) => c.notNull())
      .addColumn('environment_id', T.id, (c) => c.notNull())
      .addColumn('name', T.text, (c) => c.notNull())
      .addColumn('credential_key', T.text)
      .addColumn('client_name', T.text)
      .addColumn('status', T.text, (c) => c.notNull().defaultTo('pending').check(inList('status', SECRET_REQUEST_STATUSES)))
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addColumn('expires_at', T.ts, (c) => c.notNull())
      .addColumn('fulfilled_at', T.ts)
      .execute();
    await db.schema.createIndex('idx_secret_requests_lookup').on('secret_requests').columns(['tenant_id', 'user_id', 'environment_id', 'name']).execute();
    await db.schema
      .createTable('key_reveals')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('user_id', T.id, (c) => c.notNull())
      .addColumn('api_key_id', T.id, (c) => c.notNull())
      .addColumn('kek_id', T.text, (c) => c.notNull())
      .addColumn('sealed', T.blob)
      .addColumn('client_name', T.text)
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addColumn('expires_at', T.ts, (c) => c.notNull())
      .addColumn('revealed_at', T.ts)
      .execute();
    await db.schema.createIndex('idx_key_reveals_tenant').on('key_reveals').columns(['tenant_id', 'created_at']).execute();
  },
  async down(db) {
    // admin credentials stop working explicitly: without `resource_kind` an admin token would read as a gateway token,
    // and admin keys stay bound to the system environment (its base URL is the in-process console API)
    const now = Date.now();
    await db.updateTable('oauth_tokens').set({ revoked_at: now }).where('resource_kind', '=', 'admin').where('revoked_at', 'is', null).execute();
    await db.updateTable('oauth_consents').set({ revoked_at: now }).where('resource_kind', '=', 'admin').where('revoked_at', 'is', null).execute();
    await db
      .updateTable('api_keys')
      .set({ revoked_at: now })
      .where('revoked_at', 'is', null)
      .where('environment_id', 'in', db.selectFrom('environments').select('id').where('base_url', '=', 'system:admin'))
      .execute();
    await dropTables(db, ['key_reveals', 'secret_requests']);
    for (const table of ['oauth_consents', 'oauth_codes', 'oauth_tokens']) await db.schema.alterTable(table).dropColumn('resource_kind').execute();
  },
};
