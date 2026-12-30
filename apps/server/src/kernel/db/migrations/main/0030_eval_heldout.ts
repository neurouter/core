import type { Kysely } from 'kysely';
import { assignSplits } from '@neurouter/evals';
import { columnTypes } from '../../columns.js';
import type { DialectMigration } from '../types.js';

/**
 * Proving fixes on tasks they never saw, and the stress test (evals spec C5, C6). All nullable:
 *  - `eval_tasks.split`: `dev` or `heldout` (null: not split); `eval_tasks.origin`: why a generated task exists
 *    (`suggestion:<id>` for test tasks generated for a fix's tools);
 *  - `eval_task_runs.fault`: the silent failure injected into a stress-test attempt (null: a normal attempt);
 *  - `eval_runs.faults`: the run's stress-test faults (JSON array; null: no stress test);
 *  - `suggestions.verdict` (`proven`, `worse`, `unclear`) and `suggestions.verdict_detail` (JSON).
 * Existing suites are split here, 70/30 per category seeded by the suite id (`assignSplits`); suites with fewer than 10
 * enabled tasks stay unsplit.
 */
export const m0030_eval_heldout: DialectMigration = {
  name: '0030_eval_heldout',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    await db.schema.alterTable('eval_tasks').addColumn('split', T.text).execute();
    await db.schema.alterTable('eval_tasks').addColumn('origin', T.text).execute();
    await db.schema.alterTable('eval_task_runs').addColumn('fault', T.text).execute();
    await db.schema.alterTable('eval_runs').addColumn('faults', T.text).execute();
    await db.schema.alterTable('suggestions').addColumn('verdict', T.text).execute();
    await db.schema.alterTable('suggestions').addColumn('verdict_detail', T.text).execute();
    await splitSuites(db as unknown as Kysely<SplitDb>);
  },
  async down(db) {
    await db.schema.alterTable('suggestions').dropColumn('verdict_detail').execute();
    await db.schema.alterTable('suggestions').dropColumn('verdict').execute();
    await db.schema.alterTable('eval_runs').dropColumn('faults').execute();
    await db.schema.alterTable('eval_task_runs').dropColumn('fault').execute();
    await db.schema.alterTable('eval_tasks').dropColumn('origin').execute();
    await db.schema.alterTable('eval_tasks').dropColumn('split').execute();
  },
};

/** The columns the split reads and writes (a migration does not use the current schema types). */
interface SplitDb {
  eval_suites: { id: string; tenant_id: string };
  eval_tasks: { id: string; tenant_id: string; suite_id: string; key: string; category: 'single' | 'multi' | 'ambiguous' | 'impossible'; enabled: number; split: string | null };
}

async function splitSuites(db: Kysely<SplitDb>): Promise<void> {
  const suites = await db.selectFrom('eval_suites').select(['id', 'tenant_id']).execute();
  for (const s of suites) {
    const tasks = await db.selectFrom('eval_tasks').select(['id', 'key', 'category', 'enabled']).where('suite_id', '=', s.id).where('tenant_id', '=', s.tenant_id).execute();
    const split = assignSplits(s.id, tasks.map((t) => ({ key: t.key, category: t.category, enabled: Number(t.enabled) === 1 })));
    if (!split) continue;
    for (const side of ['dev', 'heldout'] as const) {
      const ids = tasks.filter((t) => split.get(t.key) === side).map((t) => t.id);
      for (let i = 0; i < ids.length; i += 500) await db.updateTable('eval_tasks').set({ split: side }).where('id', 'in', ids.slice(i, i + 500)).execute();
    }
  }
}
