import type { Kysely } from 'kysely';
import { diffOverlays } from '@neurouter/compiler';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { MainDB } from '../../kernel/db/schema.js';
import { toJsonColumn } from '../../kernel/lib/json.js';

/** Coordination channel of overlay events (console SSE: `overlay.published`, `overlay.draft_changed`). */
export const OVERLAY_EVENTS = 'events.overlay';

export type OverlayEvent = { event: 'overlay.published'; serverId: string; rev: number } | { event: 'overlay.draft_changed'; serverId: string };

export async function emitOverlayEvent(coord: CoordinationStore, tenantId: string, e: OverlayEvent): Promise<void> {
  await coord.publish(OVERLAY_EVENTS, { tenantId, ...e }).catch(() => undefined);
}

/**
 * Keeps the shared draft over a publish made by another path (revert, suggestion, config sync): based on the new
 * revision with its change list recomputed, or dropped when it holds nothing the new revision lacks.
 */
export async function rebaseDraft(db: Kysely<MainDB>, coord: CoordinationStore, s: { id: string; tenant_id: string }, rev: number, publishedYaml: string): Promise<{ kept: boolean; basedOnRev: number | null }> {
  const d = await db.selectFrom('overlay_drafts').select(['yaml']).where('tenant_id', '=', s.tenant_id).where('server_id', '=', s.id).executeTakeFirst();
  if (!d) return { kept: false, basedOnRev: rev };
  const changes = diffOverlays(publishedYaml, d.yaml);
  if (!changes.length) {
    await db.deleteFrom('overlay_drafts').where('tenant_id', '=', s.tenant_id).where('server_id', '=', s.id).execute();
    await emitOverlayEvent(coord, s.tenant_id, { event: 'overlay.draft_changed', serverId: s.id });
    return { kept: false, basedOnRev: rev };
  }
  await db.updateTable('overlay_drafts').set({ based_on_rev: rev, change_count: changes.length, changes: toJsonColumn(changes) }).where('tenant_id', '=', s.tenant_id).where('server_id', '=', s.id).execute();
  await emitOverlayEvent(coord, s.tenant_id, { event: 'overlay.draft_changed', serverId: s.id });
  return { kept: true, basedOnRev: rev };
}
