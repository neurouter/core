import { columnTypes } from '../../columns.js';
import { dropTables, type DialectMigration } from '../types.js';

/**
 * The data-flow history of a task for `sequence` policies (Cedar design §9), shared by every instance and kept across
 * restarts (`NEUROUTER_POLICY_PERSIST_HISTORY`): one row per tool the task called successfully, with the tool's tags
 * at that call. A set, not a log: its size is bounded by the number of tools of the build, and a policy only asks
 * "did an earlier successful call use one of these tools or tags". Rows go when the task closes.
 *
 * Self-contained (one new table, no change to existing ones), so it can be renumbered if another migration lands first.
 */
export const m0022_task_policy_history: DialectMigration = {
  name: '0022_task_policy_history',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema
      .createTable('task_policy_history')
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('task_id', T.id, (c) => c.notNull().references('tasks.id').onDelete('cascade'))
      .addColumn('tool', T.text, (c) => c.notNull())
      .addColumn('tags', T.json, (c) => c.notNull())
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addPrimaryKeyConstraint('pk_task_policy_history', ['task_id', 'tool'])
      .execute();
  },
  async down(db) {
    await dropTables(db, ['task_policy_history']);
  },
};
