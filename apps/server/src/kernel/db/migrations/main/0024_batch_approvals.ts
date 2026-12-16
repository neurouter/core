import { columnTypes, inList, isBool, jsonDefault } from '../../columns.js';
import { dropTables, type DialectMigration } from '../types.js';

/**
 * Batch approvals for code mode (docs/approvals.md):
 * - `script_suspensions`: a script paused at its first write (the Monty snapshot, sealed with AES-256-GCM under a key
 *   derived from the keyring; its associated data binds it to the run, the credential, the plan and the versions);
 * - `approvals`: what was asked (the plan, its hash, the approval policies and who may approve), the decisions, and
 *   a hash over them that each decision's audit event carries.
 *
 * Self-contained (two new tables, no change to existing ones), so it can be renumbered if another migration lands
 * first. Down: drop both tables.
 */
export const SUSPENSION_STATUSES = ['pending', 'approved', 'resumed', 'expired', 'refused', 'deviated'] as const;
export const APPROVAL_STATUSES = ['pending', 'approved', 'declined', 'expired', 'cancelled'] as const;

export const m0024_batch_approvals: DialectMigration = {
  name: '0024_batch_approvals',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema
      .createTable('script_suspensions')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('approval_id', T.id, (c) => c.notNull().unique())
      .addColumn('server_id', T.id, (c) => c.notNull())
      .addColumn('environment_id', T.id, (c) => c.notNull())
      .addColumn('credential_key', T.text, (c) => c.notNull())
      .addColumn('principal_type', T.text, (c) => c.notNull())
      .addColumn('principal_id', T.text, (c) => c.notNull())
      .addColumn('task_id', T.id)
      .addColumn('dry_run_id', T.id, (c) => c.notNull())
      .addColumn('resumed_run_id', T.id)
      .addColumn('code_hash', T.text, (c) => c.notNull())
      .addColumn('inputs_hash', T.text, (c) => c.notNull())
      .addColumn('plan_hash', T.text, (c) => c.notNull())
      .addColumn('binding', T.json, (c) => c.notNull())
      .addColumn('kek_id', T.text, (c) => c.notNull())
      .addColumn('sealed', T.blob, (c) => c.notNull())
      .addColumn('sealed_bytes', T.int, (c) => c.notNull())
      .addColumn('snapshot_bytes', T.int, (c) => c.notNull())
      .addColumn('status', T.text, (c) => c.notNull().check(inList('status', SUSPENSION_STATUSES)))
      .addColumn('reason', T.text)
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addColumn('expires_at', T.ts, (c) => c.notNull())
      .addColumn('updated_at', T.ts, (c) => c.notNull())
      .execute();
    await db.schema.createIndex('idx_script_suspensions_lookup').on('script_suspensions').columns(['tenant_id', 'credential_key', 'code_hash']).execute();
    await db.schema
      .createTable('approvals')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('suspension_id', T.id, (c) => c.notNull())
      .addColumn('server_id', T.id, (c) => c.notNull())
      .addColumn('environment_id', T.id, (c) => c.notNull())
      .addColumn('status', T.text, (c) => c.notNull().check(inList('status', APPROVAL_STATUSES)))
      .addColumn('assurance', T.text, (c) => c.notNull().check(inList('assurance', ['client', 'human', 'step_up'])))
      .addColumn('quorum', T.int, (c) => c.notNull())
      .addColumn('self_approve', T.bool, (c) => c.notNull().check(isBool('self_approve')))
      .addColumn('requirements', T.json, (c) => c.notNull())
      .addColumn('policy_ids', T.json, (c) => c.notNull())
      .addColumn('plan', T.json, (c) => c.notNull())
      .addColumn('plan_hash', T.text, (c) => c.notNull())
      .addColumn('write_count', T.int, (c) => c.notNull())
      .addColumn('requested_by', T.json, (c) => c.notNull())
      .addColumn('decisions', T.json, (c) => c.notNull().defaultTo(jsonDefault('[]')))
      .addColumn('record_hash', T.text, (c) => c.notNull())
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addColumn('expires_at', T.ts, (c) => c.notNull())
      .addColumn('decided_at', T.ts)
      .execute();
    await db.schema.createIndex('idx_approvals_tenant_status').on('approvals').columns(['tenant_id', 'status', 'created_at']).execute();
  },
  async down(db) {
    await dropTables(db, ['approvals', 'script_suspensions']);
  },
};
