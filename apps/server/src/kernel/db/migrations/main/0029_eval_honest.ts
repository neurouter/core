import { columnTypes } from '../../columns.js';
import type { DialectMigration } from '../types.js';

/**
 * More honest eval results (evals spec C1, C3, C4), all nullable so older runs read as "not measured":
 *  - `eval_task_runs.claim`: what the attempt's final answer claims (`done`, `partial`, `declined`, `asked`, `none`);
 *    `claim_version`: `<claim prompt version>/<model>` (rates are never pooled across versions);
 *  - `eval_runs.stats`: the run's rates with ranges (JSON), written when the run finishes;
 *  - `eval_runs.estimate`: the cost estimate made before the run started (JSON).
 */
export const m0029_eval_honest: DialectMigration = {
  name: '0029_eval_honest',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema.alterTable('eval_task_runs').addColumn('claim', T.text).execute();
    await db.schema.alterTable('eval_task_runs').addColumn('claim_version', T.text).execute();
    await db.schema.alterTable('eval_runs').addColumn('stats', T.text).execute();
    await db.schema.alterTable('eval_runs').addColumn('estimate', T.text).execute();
  },
  async down(db) {
    await db.schema.alterTable('eval_runs').dropColumn('estimate').execute();
    await db.schema.alterTable('eval_runs').dropColumn('stats').execute();
    await db.schema.alterTable('eval_task_runs').dropColumn('claim_version').execute();
    await db.schema.alterTable('eval_task_runs').dropColumn('claim').execute();
  },
};
