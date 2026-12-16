import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { columnTypes, inList, jsonDefault } from '../../columns.js';
import { dropTables, type DialectMigration } from '../types.js';
import { layerArtifact, policyContentHash } from '../../../policy/content.js';
import type { ShorthandPolicy } from '@neurouter/shared/policy';

/**
 * Policy storage (Cedar design §12.3): one policy set per environment and one per organization, immutable revisions
 * (rollback = a new revision copying an old one, as overlays do) and an editor draft per set.
 *
 * - `policy_sets`: `scope` org|environment, `environment_id` (null for the org), `published_rev`, `default_effect`
 *   (allow|deny, environments only), `managed_by` (console|file). One org set per tenant, one set per environment.
 * - `policy_revisions`: `rev` per set, `source` console|api|file|revert|migration, the content (`shorthand` rules,
 *   native `cedar_text`, `default_effect`), the compile artifact, content `hash`, `validation` at publish.
 * - `policy_drafts`: one draft per set (console editor; not used by the core API yet).
 * - `builds.policy_check`: the published sets re-validated against a new build (promotion gate).
 *
 * Data: every environment gets rev 1 (`source: 'migration'`) from `environments.policies`, which stays as a read-only
 * mirror of the published shorthand rules for one release.
 */
function artifactOf(content: { shorthand: ShorthandPolicy[]; cedar: null }) {
  try {
    return layerArtifact('env', content);
  } catch (err) {
    // a malformed stored rule: kept as-is (the evaluator sees the same rules); the artifact says why it is empty
    return { text: '', derived: [], zones: [], warnings: [`could not compile: ${(err as Error).message}`] };
  }
}

export const m0023_policy_sets: DialectMigration = {
  name: '0023_policy_sets',
  async up(db, { dialect }) {
    const T = columnTypes(dialect);
    const effect = ['allow', 'deny'];

    await db.schema
      .createTable('policy_sets')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull().references('tenants.id').onDelete('cascade'))
      .addColumn('scope', T.text, (c) => c.notNull().check(inList('scope', ['org', 'environment'])))
      .addColumn('environment_id', T.id, (c) => c.references('environments.id').onDelete('cascade'))
      .addColumn('published_rev', T.int)
      .addColumn('default_effect', T.text, (c) => c.notNull().defaultTo('allow').check(inList('default_effect', effect)))
      .addColumn('managed_by', T.text, (c) => c.notNull().defaultTo('console').check(inList('managed_by', ['file', 'console'])))
      .addColumn('config_path', T.text)
      .addColumn('config_line', T.int)
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addColumn('updated_at', T.ts, (c) => c.notNull())
      .addCheckConstraint('ck_policy_sets_scope', sql`(scope = 'org' and environment_id is null) or (scope = 'environment' and environment_id is not null)`)
      .execute();
    await db.schema.createIndex('uq_policy_sets_org').on('policy_sets').column('tenant_id').unique().where(sql.ref('scope'), '=', 'org').execute();
    await db.schema.createIndex('uq_policy_sets_environment').on('policy_sets').columns(['tenant_id', 'environment_id']).unique().where(sql.ref('environment_id'), 'is not', null).execute();

    await db.schema
      .createTable('policy_revisions')
      .addColumn('id', T.id, (c) => c.primaryKey())
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('set_id', T.id, (c) => c.notNull().references('policy_sets.id').onDelete('cascade'))
      .addColumn('rev', T.int, (c) => c.notNull())
      .addColumn('source', T.text, (c) => c.notNull().check(inList('source', ['console', 'api', 'file', 'revert', 'migration'])))
      .addColumn('default_effect', T.text, (c) => c.notNull().defaultTo('allow').check(inList('default_effect', effect)))
      .addColumn('shorthand', T.json, (c) => c.notNull().defaultTo(jsonDefault('[]')))
      .addColumn('cedar_text', T.text)
      .addColumn('compiled', T.json, (c) => c.notNull().defaultTo(jsonDefault('{}')))
      .addColumn('hash', T.text, (c) => c.notNull())
      .addColumn('validation', T.json)
      .addColumn('message', T.text, (c) => c.notNull().defaultTo(''))
      .addColumn('based_on_rev', T.int)
      .addColumn('created_by', T.id)
      .addColumn('created_at', T.ts, (c) => c.notNull())
      .addUniqueConstraint('uq_policy_revisions_rev', ['tenant_id', 'set_id', 'rev'])
      .execute();

    await db.schema
      .createTable('policy_drafts')
      .addColumn('set_id', T.id, (c) => c.primaryKey().references('policy_sets.id').onDelete('cascade'))
      .addColumn('tenant_id', T.id, (c) => c.notNull())
      .addColumn('default_effect', T.text, (c) => c.notNull().defaultTo('allow').check(inList('default_effect', effect)))
      .addColumn('shorthand', T.json, (c) => c.notNull().defaultTo(jsonDefault('[]')))
      .addColumn('cedar_text', T.text)
      .addColumn('based_on_rev', T.int)
      .addColumn('updated_by', T.id)
      .addColumn('updated_at', T.ts, (c) => c.notNull())
      .execute();

    await db.schema.alterTable('builds').addColumn('policy_check', T.json).execute();

    // data: rev 1 per environment from environments.policies (the column stays, as a read-only mirror)
    const envs = (await db.selectFrom('environments').select(['id', 'tenant_id', 'policies', 'managed_by', 'config_path', 'config_line']).execute()) as Array<{
      id: string; tenant_id: string; policies: unknown; managed_by: 'file' | 'console'; config_path: string | null; config_line: number | null;
    }>;
    const now = Date.now();
    for (const e of envs) {
      const raw = typeof e.policies === 'string' ? (JSON.parse(e.policies) as unknown) : e.policies;
      const shorthand = (Array.isArray(raw) ? raw : []) as ShorthandPolicy[];
      const content = { defaultEffect: 'allow' as const, shorthand, cedar: null };
      const setId = randomUUID();
      await db
        .insertInto('policy_sets')
        .values({ id: setId, tenant_id: e.tenant_id, scope: 'environment', environment_id: e.id, published_rev: 1, default_effect: 'allow', managed_by: e.managed_by, config_path: e.config_path, config_line: e.config_line, created_at: now, updated_at: now })
        .execute();
      await db
        .insertInto('policy_revisions')
        .values({
          id: randomUUID(),
          tenant_id: e.tenant_id,
          set_id: setId,
          rev: 1,
          source: 'migration',
          default_effect: 'allow',
          shorthand: JSON.stringify(shorthand),
          cedar_text: null,
          compiled: JSON.stringify(artifactOf(content)),
          hash: policyContentHash(content),
          validation: null,
          message: 'environments.policies at the upgrade to versioned policy sets',
          based_on_rev: null,
          created_by: null,
          created_at: now,
        })
        .execute();
    }
  },
  async down(db) {
    await db.schema.alterTable('builds').dropColumn('policy_check').execute();
    await dropTables(db, ['policy_drafts', 'policy_revisions', 'policy_sets']);
  },
};
