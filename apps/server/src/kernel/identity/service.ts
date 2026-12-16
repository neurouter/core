import type { Kysely } from 'kysely';
import { effectiveIdentityIssuers, IdentityMapping, parseIdentityMaxAge } from '@neurouter/shared';
import type { MainDB } from '../db/schema.js';
import type { Clock } from '../lib/clock.js';
import { parseJsonColumn, toJsonColumn } from '../lib/json.js';
import type { SettingsService } from '../settings/settings.service.js';
import { claimNamesFor, mapIdentity, parseSnapshot, snapshotClaims, type ClaimSnapshot, type IdentitySource, type IdpAttributes } from './claims.js';

/** The stored snapshot of a user's latest verified sign-in. */
export interface UserClaimSnapshot {
  provider: string;
  issuer: string;
  capturedAt: number;
  snapshot: ClaimSnapshot;
}

/**
 * IdP claims and groups (Cedar design §5.5). Sign-in stores a snapshot of the verified claims some organization's
 * mapping names (`user_claims`, one row per user: the latest sign-in replaces it, so groups never outlive a switch
 * to another provider). Principals are mapped per organization when they are built: `user` (OAuth token or
 * console) from the snapshot, `external` from its verified token, `api_key` from its owner's snapshot.
 * Customers and unverified tokens never get any.
 */
export class IdentityService {
  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly clock: Clock,
    private readonly settings: SettingsService,
    private readonly opts: { oidcGroupsClaim?: string } = {},
  ) {}

  /** The organization's mapping (null: built-in defaults). A stored value that no longer validates reads as the defaults. */
  async mapping(tenantId: string): Promise<IdentityMapping | null> {
    const v = await this.settings.get('identityMapping', tenantId);
    if (v === null || v === undefined) return null;
    const p = IdentityMapping.safeParse(v);
    return p.success ? p.data : null;
  }

  async setMapping(tenantId: string, m: IdentityMapping | null, by: string | null): Promise<void> {
    await this.settings.set('identityMapping', m === null ? null : IdentityMapping.parse(m), by, tenantId);
  }

  /**
   * Stores the claims of a verified sign-in (`verified`: the ID token's claims, never userinfo). Captured: the
   * claims the mappings of the user's organizations name for this source, plus the default groups claim.
   */
  async capture(userId: string, src: IdentitySource, verified: Record<string, unknown>): Promise<ClaimSnapshot> {
    // tenant-scope: user-scope (the mappings of the organizations this user belongs to)
    const rows = await this.db
      .selectFrom('memberships as m')
      .innerJoin('settings as s', 's.tenant_id', 'm.tenant_id')
      .select('s.value')
      .where('m.user_id', '=', userId)
      .where('m.status', '=', 'active')
      .where('s.key', '=', 'identityMapping')
      .execute();
    const mappings = rows.map((r) => IdentityMapping.safeParse(parseJsonColumn(r.value))).flatMap((p) => (p.success ? [p.data] : []));
    // the defaults too: a user who joins another organization later still has the default groups claim
    const names = claimNamesFor([...mappings, null], src, this.opts);
    const snapshot = snapshotClaims(verified, names);
    const row = { provider: src.kind, issuer: src.issuer, claims: toJsonColumn(snapshot), captured_at: this.clock.now() };
    await this.db
      .insertInto('user_claims')
      .values({ user_id: userId, ...row })
      .onConflict((oc) => oc.column('user_id').doUpdateSet(row))
      .execute();
    return snapshot;
  }

  async snapshotOf(userId: string): Promise<UserClaimSnapshot | null> {
    const r = await this.db.selectFrom('user_claims').selectAll().where('user_id', '=', userId).executeTakeFirst();
    if (!r) return null;
    return { provider: r.provider, issuer: r.issuer, capturedAt: Number(r.captured_at), snapshot: parseSnapshot(parseJsonColumn(r.claims)) };
  }

  /**
   * After a sign-in without IdP claims (a one-time local link): replaces the snapshot with an empty one, as any
   * later sign-in replaces an earlier one, so an earlier OIDC sign-in's groups don't carry over.
   */
  async clear(userId: string, provider: string): Promise<void> {
    const row = { provider, issuer: provider, claims: toJsonColumn({ values: {}, unresolved: [] }), captured_at: this.clock.now() };
    await this.db
      .insertInto('user_claims')
      .values({ user_id: userId, ...row })
      .onConflict((oc) => oc.column('user_id').doUpdateSet(row))
      .execute();
  }

  /**
   * A user's groups and claims in one organization. With the organization's `maxAge`, a snapshot older than that makes
   * both unknown (fail closed: no groups, no claims, `groupsUnknown` and the reason). Without a snapshot (the user
   * has not signed in since claims were recorded, or never interactively), groups are unknown too whenever the
   * organization's mapping (built-in defaults included) maps groups from some issuer: "no sign-in recorded" is not
   * "in no group". Every sign-in stores a snapshot, an empty one for sign-ins without claims (GitHub, a local link),
   * so those users are known to have no groups.
   */
  async forUser(tenantId: string, userId: string): Promise<IdpAttributes> {
    const s = await this.snapshotOf(userId);
    const m = await this.mapping(tenantId);
    if (!s) return effectiveIdentityIssuers(m, this.opts).some((e) => e.groups) ? { groups: [], claims: {}, groupsUnknown: true, unknownReason: NO_SIGN_IN_REASON } : { groups: [], claims: {} };
    const maxAge = m?.maxAge ? parseIdentityMaxAge(m.maxAge) : null;
    const age = this.clock.now() - s.capturedAt;
    if (maxAge !== null && age > maxAge) return { groups: [], claims: {}, groupsUnknown: true, unknownReason: `groups unknown: sign in again; last sign-in ${ageText(age)} ago (maxAge ${m!.maxAge})` };
    return mapIdentity(m, s.snapshot, { kind: s.provider, issuer: s.issuer }, this.opts);
  }

  /** An external token's groups and claims (`verified`: its payload after signature, issuer and audience checks). */
  async forExternal(tenantId: string, issuer: string, verified: Record<string, unknown>): Promise<IdpAttributes> {
    const m = await this.mapping(tenantId);
    const src = { kind: 'external', issuer };
    return mapIdentity(m, snapshotClaims(verified, claimNamesFor([m], src, this.opts)), src, this.opts);
  }
}

/** Why a user without a stored sign-in has unknown groups. */
export const NO_SIGN_IN_REASON = 'groups unknown: no IdP sign-in recorded; sign in to the console to record one';

/** `3 days`, `5 hours`, `12 minutes`. */
function ageText(ms: number): string {
  const [n, unit] = ms >= 86_400_000 ? [Math.floor(ms / 86_400_000), 'day'] : ms >= 3_600_000 ? [Math.floor(ms / 3_600_000), 'hour'] : [Math.max(1, Math.floor(ms / 60_000)), 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
