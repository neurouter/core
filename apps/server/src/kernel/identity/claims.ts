import { effectiveIdentityIssuers, IDENTITY_LIMITS, UNSAFE_CLAIM_CHARS, type EffectiveIdentityIssuer, type IdentityMapping } from '@neurouter/shared';

/** Mapped attributes: `principal.claims.<name>`, always a string or a list of strings. */
export type Claims = Record<string, string | string[]>;

/**
 * What a principal carries from its IdP (Cedar design §5.1, §5.5): Neurouter group names (issuer-qualified or
 * mapped) and the allow-listed claims. `groupsUnknown`: the IdP did not send the whole set (Entra overage,
 * distributed claims, too many or invalid values); policies must treat it as unknown, never as "no groups".
 */
export interface IdpAttributes {
  groups: string[];
  claims: Claims;
  groupsUnknown?: true;
  /** Why the groups are unknown, for errors and traces (e.g. "groups unknown: sign in again; last sign-in 31 days ago"). */
  unknownReason?: string;
}

/**
 * The claims kept from one verified sign-in (`user_claims.claims`): only the claims some mapping names, each value
 * normalized and bounded. `unresolved`: claims the IdP did not include in the token (Entra's groups overage, OIDC
 * distributed claims) or that had too many values; a mapping reads them as unknown.
 */
export interface ClaimSnapshot {
  values: Claims;
  unresolved: string[];
}

export const EMPTY_SNAPSHOT: ClaimSnapshot = Object.freeze({ values: {}, unresolved: [] }) as unknown as ClaimSnapshot;

/** One claim value as a safe string (NFC, trimmed, bounded, no control or bidi characters), else null. */
export function normalizeClaimValue(v: unknown): string | null {
  let s: string;
  if (typeof v === 'string') s = v;
  else if (typeof v === 'number' && Number.isFinite(v)) s = String(v);
  else if (typeof v === 'boolean') s = String(v);
  else return null;
  s = s.normalize('NFC').trim();
  if (!s || s.length > IDENTITY_LIMITS.valueChars || UNSAFE_CLAIM_CHARS.test(s)) return null;
  return s;
}

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** A claim by exact name, else by dotted path through nested objects (`realm_access.roles`). Own properties only. */
function readClaim(claims: Record<string, unknown>, name: string): unknown {
  if (own(claims, name)) return claims[name];
  if (!name.includes('.')) return undefined;
  let cur: unknown = claims;
  for (const seg of name.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !own(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * A claim the token only points to (OIDC Core §5.6.2 aggregated/distributed claims). Entra ID does this for
 * `groups` when a user is in too many groups (`_claim_names: {groups: "src1"}`; `hasgroups: true` in implicit
 * flows): the claim is then unknown, not empty.
 */
function isDistributed(claims: Record<string, unknown>, name: string): boolean {
  const names = claims._claim_names;
  if (names && typeof names === 'object' && !Array.isArray(names) && own(names, name.split('.')[0]!)) return true;
  return name === 'groups' && claims.hasgroups === true;
}

/**
 * Keeps the named claims of a **verified** token (ID token or access token whose signature, issuer and audience
 * were checked): never userinfo, never request data. Values are normalized; an invalid list item or a list longer
 * than {@link IDENTITY_LIMITS.capturedItems} marks the claim unresolved (an incomplete group list must not read as
 * complete), as does a value that is present but unusable (an object).
 */
export function snapshotClaims(verified: Record<string, unknown>, names: Iterable<string>): ClaimSnapshot {
  const values: Claims = {};
  const unresolved: string[] = [];
  const wanted = [...new Set(names)].slice(0, IDENTITY_LIMITS.capturedClaims);
  for (const name of wanted) {
    if (isDistributed(verified, name)) {
      unresolved.push(name);
      continue;
    }
    const raw = readClaim(verified, name);
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(raw)) {
      if (raw.length > IDENTITY_LIMITS.capturedItems) {
        unresolved.push(name);
        continue;
      }
      const items = raw.map(normalizeClaimValue);
      if (items.some((x) => x === null)) {
        unresolved.push(name);
        continue;
      }
      values[name] = [...new Set(items as string[])];
      continue;
    }
    const one = normalizeClaimValue(raw);
    // present but unusable (an object, an invalid string): unknown, never absent
    if (one === null) unresolved.push(name);
    else values[name] = one;
  }
  return { values, unresolved };
}

/** Which sign-in an identity came from: a console provider or an external token, and the token's `iss`. */
export interface IdentitySource {
  /** `oidc` | `google` | `github` | `microsoft` | `external` */
  kind: string;
  issuer: string;
}

/** The organization's entry for a source: an exact issuer URL first, else the source's keyword; null = no entry. */
export function issuerEntry(eff: readonly EffectiveIdentityIssuer[], src: IdentitySource): EffectiveIdentityIssuer | null {
  return eff.find((e) => e.issuer === src.issuer) ?? eff.find((e) => e.issuer === src.kind) ?? null;
}

/** The claim names a sign-in from `src` must capture so that any of these organizations' mappings can be applied. */
export function claimNamesFor(mappings: ReadonlyArray<IdentityMapping | null>, src: IdentitySource, opts: { oidcGroupsClaim?: string } = {}): string[] {
  const out = new Set<string>();
  for (const m of mappings.length ? mappings : [null]) {
    const e = issuerEntry(effectiveIdentityIssuers(m, opts), src);
    if (!e) continue;
    if (e.groups) out.add(e.groups.claim);
    for (const a of Object.values(e.claims)) out.add(a.claim);
  }
  return [...out];
}

/**
 * Applies one organization's mapping to a snapshot (Cedar design §5.5, §13 S8). Groups come only from the entry
 * of the snapshot's own issuer:
 * - a `map` hit becomes the mapped name as is (the only way two issuers' groups meet in one name);
 * - any other value gets the issuer's prefix, or is dropped with `unmapped: drop`;
 * - with a bare prefix (`""`), a value that starts with another issuer's prefix is dropped (it would pose as
 *   that issuer's group);
 * - an unresolved claim or more than {@link IDENTITY_LIMITS.groups} groups make the set unknown (empty, flagged).
 * Attributes: only the allow-listed claims, coerced to their declared type; a value that doesn't fit is left out.
 */
export function mapIdentity(m: IdentityMapping | null, snap: ClaimSnapshot, src: IdentitySource, opts: { oidcGroupsClaim?: string } = {}): IdpAttributes {
  const eff = effectiveIdentityIssuers(m, opts);
  const e = issuerEntry(eff, src);
  if (!e) return { groups: [], claims: {} };
  const out: IdpAttributes = { groups: [], claims: {} };
  if (e.groups) {
    const g = e.groups;
    if (snap.unresolved.includes(g.claim)) {
      out.groupsUnknown = true;
      out.unknownReason = `groups unknown: the IdP did not send a usable "${g.claim}" claim (too many groups, a distributed claim or an invalid value)`;
    } else {
      const raw = snap.values[g.claim];
      const values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
      const others = eff.filter((x) => x !== e && x.groups?.prefix).map((x) => x.groups!.prefix);
      const groups = new Set<string>();
      for (const v of values) {
        if (Object.prototype.hasOwnProperty.call(g.map, v)) {
          groups.add(g.map[v]!);
          continue;
        }
        if (g.unmapped === 'drop') continue;
        if (!g.prefix && others.some((p) => v.startsWith(p))) continue;
        const name = `${g.prefix}${v}`;
        if (name.length <= IDENTITY_LIMITS.valueChars) groups.add(name);
        else {
          out.groupsUnknown = true;
          out.unknownReason = `groups unknown: a group name is longer than ${IDENTITY_LIMITS.valueChars} characters with its prefix`;
          break;
        }
      }
      if (!out.groupsUnknown && groups.size > IDENTITY_LIMITS.groups) {
        out.groupsUnknown = true;
        out.unknownReason = `groups unknown: more than ${IDENTITY_LIMITS.groups} groups`;
      } else if (!out.groupsUnknown) out.groups = [...groups].sort();
    }
  }
  for (const [name, a] of Object.entries(e.claims)) {
    if (snap.unresolved.includes(a.claim)) continue;
    const v = snap.values[a.claim];
    if (v === undefined) continue;
    if (a.type === 'string') {
      if (typeof v === 'string') out.claims[name] = v;
    } else {
      const list = Array.isArray(v) ? v : [v];
      if (list.length <= IDENTITY_LIMITS.setItems) out.claims[name] = [...list];
    }
  }
  return out;
}

/** A stored snapshot (JSON column), re-validated: a malformed value reads as unresolved (unknown), never as absent. */
export function parseSnapshot(v: unknown): ClaimSnapshot {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return EMPTY_SNAPSHOT;
  const o = v as { values?: unknown; unresolved?: unknown };
  const values: Claims = {};
  const bad: string[] = [];
  if (o.values && typeof o.values === 'object' && !Array.isArray(o.values)) {
    for (const [k, x] of Object.entries(o.values as Record<string, unknown>)) {
      if (typeof x === 'string' && normalizeClaimValue(x) === x) values[k] = x;
      else if (Array.isArray(x) && x.length <= IDENTITY_LIMITS.capturedItems && x.every((i) => typeof i === 'string' && normalizeClaimValue(i) === i)) values[k] = x as string[];
      else bad.push(k);
    }
  }
  const unresolved = [...(Array.isArray(o.unresolved) ? o.unresolved.filter((x): x is string => typeof x === 'string') : []), ...bad];
  return { values, unresolved };
}
