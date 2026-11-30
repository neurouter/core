import { columnTypes } from '../../columns.js';
import type { DialectMigration } from '../types.js';

/**
 * Multi-provider console sign-in (0.5.2): a login state remembers which provider started it
 * (`google`, `github`, `microsoft`, `oidc`; null = the 0.5.1 `/api/auth/oidc/*` routes) and the hash of
 * the browser-binding cookie set when the sign-in started, so a callback is only accepted in the browser
 * that began it. Identities (`user_identities`, provider + subject) already exist since 0014.
 */
export const m0016_login_providers: DialectMigration = {
  name: '0016_login_providers',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema.alterTable('oidc_login_states').addColumn('provider', T.text).execute();
    await db.schema.alterTable('oidc_login_states').addColumn('browser_hash', T.blob).execute();
  },
  async down(db) {
    await db.schema.alterTable('oidc_login_states').dropColumn('browser_hash').execute();
    await db.schema.alterTable('oidc_login_states').dropColumn('provider').execute();
  },
};
