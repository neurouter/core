import { columnTypes } from '../../columns.js';
import type { DialectMigration } from '../types.js';

/**
 * `audit_log.principal_attrs` (opt-in, per organization: setting `auditPrincipalAttrs`): a snapshot of the caller's
 * mapped IdP groups and the claims the organization chose, taken when the call was made and redacted like params.
 * It lets a policy over identity be replayed against past calls (policy simulation). Null when the organization
 * captures nothing (the default) and on every row written before this migration.
 *
 * The column is covered by the hash chain only when it is set (`chain.ts` OPTIONAL_CHAIN_FIELDS), so every row
 * written before it, and every row without a snapshot, keeps its hash.
 *
 * Down: `alter table audit_log drop column principal_attrs` (the snapshots are lost; rows that had one no longer
 * verify, so take an export first when they matter).
 */
export const m0025_audit_principal_attrs: DialectMigration = {
  name: '0025_audit_principal_attrs',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema.alterTable('audit_log').addColumn('principal_attrs', T.json).execute();
  },
  async down(db) {
    await db.schema.alterTable('audit_log').dropColumn('principal_attrs').execute();
  },
};
