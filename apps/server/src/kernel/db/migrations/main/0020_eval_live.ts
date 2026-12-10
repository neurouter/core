import { columnTypes } from '../../columns.js';
import type { DialectMigration } from '../types.js';

/**
 * Eval runs against an environment whose upstream is a real API (P3-03): `eval_runs.live` holds the run's explicit
 * opt-in as JSON (`{"writes": false}` or `{"writes": true}`), or null for a run on the mock. A live run has no ground
 * truth: it is graded by the judge and the audit log, and its attempt keys get `tools:write` only with `writes: true`.
 */
export const m0020_eval_live: DialectMigration = {
  name: '0020_eval_live',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema.alterTable('eval_runs').addColumn('live', T.text).execute();
  },
  async down(db) {
    await db.schema.alterTable('eval_runs').dropColumn('live').execute();
  },
};
