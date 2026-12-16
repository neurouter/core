import type { Kysely } from 'kysely';
import type { ShorthandPolicy } from '@neurouter/shared/policy';
import type { MainDB } from '../db/schema.js';
import { parseJsonColumn } from '../lib/json.js';

/** The published revision of one layer, as the runtime reads it. */
export interface PublishedLayer {
  setId: string;
  rev: number;
  defaultEffect: 'allow' | 'deny';
  shorthand: ShorthandPolicy[];
  cedar: string | null;
}

export interface PublishedLayers {
  org: PublishedLayer | null;
  env: PublishedLayer | null;
}

/**
 * The published org layer and environment layer of an environment (one query). A layer without a set, or a set without
 * a published revision, is null: an environment with no set falls back to `environments.policies`.
 */
export async function loadPublishedLayers(db: Kysely<MainDB>, tenantId: string, environmentId: string): Promise<PublishedLayers> {
  const rows = await db
    .selectFrom('policy_sets as s')
    .innerJoin('policy_revisions as r', (j) => j.onRef('r.set_id', '=', 's.id').onRef('r.rev', '=', 's.published_rev'))
    .select(['s.id', 's.scope', 'r.rev', 'r.default_effect', 'r.shorthand', 'r.cedar_text'])
    .where('s.tenant_id', '=', tenantId)
    .where('r.tenant_id', '=', tenantId)
    .where((w) => w.or([w('s.scope', '=', 'org'), w('s.environment_id', '=', environmentId)]))
    .execute();
  const out: PublishedLayers = { org: null, env: null };
  for (const r of rows) {
    const layer: PublishedLayer = { setId: r.id, rev: r.rev, defaultEffect: r.default_effect, shorthand: parseJsonColumn<ShorthandPolicy[]>(r.shorthand) ?? [], cedar: r.cedar_text?.trim() ? r.cedar_text : null };
    if (r.scope === 'org') out.org = layer;
    else out.env = layer;
  }
  return out;
}
