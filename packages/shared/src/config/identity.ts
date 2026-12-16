import * as z from 'zod';

/**
 * IdP claims and groups mapping, per organization (Cedar design §5.5): which claim of each issuer holds groups,
 * how its values become Neurouter group names, and which other claims are exposed as principal attributes.
 *
 * Groups are issuer-qualified: an issuer's values get its `prefix` (default `<keyword>:`, e.g. `oidc:admins`), and
 * prefixes never overlap, so two issuers' groups can only meet in one name through an explicit `map` entry.
 */

export const IDENTITY_LIMITS = {
  /** Characters of one claim value (a group, an attribute string); a longer value is dropped, never cut. */
  valueChars: 256,
  /** Groups of one principal; more makes the set unknown (an incomplete set would let a `forbid` fail open). */
  groups: 100,
  /** Items of a set-valued attribute; more drops the attribute. */
  setItems: 100,
  /** Values captured per claim at sign-in; more marks the claim unresolved. */
  capturedItems: 1000,
  /** Claims captured per sign-in. */
  capturedClaims: 64,
  /** Issuer entries per organization. */
  issuers: 16,
  /** Attributes per issuer. */
  attributes: 32,
  /** Static `map` entries per issuer. */
  mapEntries: 1000,
} as const;

/**
 * Sign-in sources named by keyword: the console's providers (`oidc` = the OIDC_* provider) and `external` (bearer
 * tokens of the external authorization server). An issuer URL names one issuer exactly and wins over a keyword.
 */
export const IdentitySourceKeyword = z.enum(['oidc', 'google', 'github', 'microsoft', 'external']);
export type IdentitySourceKeyword = z.infer<typeof IdentitySourceKeyword>;

/** Control characters, bidi overrides and line/paragraph separators: never part of a claim value or group name. */
// eslint-disable-next-line no-control-regex
export const UNSAFE_CLAIM_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;

const IssuerUrl = z.url({ protocol: /^https?$/ }).max(512);
const ClaimPath = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\x21-\x7e]+$/, 'claim name: printable ASCII without spaces (a dotted path reaches nested claims)')
  .refine((s) => s !== '_claim_names' && s !== '_claim_sources', 'distributed-claim metadata is not a claim');
const AttributeName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'attribute name: lowercase letters, digits and _, starting with a letter');
export const IdentityGroupName = z
  .string()
  .min(1)
  .max(IDENTITY_LIMITS.valueChars)
  .refine((s) => s === s.trim() && !UNSAFE_CLAIM_CHARS.test(s), 'group name: no surrounding spaces, control or bidi characters');
const Prefix = z.string().regex(/^(|[A-Za-z0-9][A-Za-z0-9_.-]{0,31}:)$/, 'prefix: "" or 1–32 letters, digits, _ . - followed by ":"');

export const IdentityGroups = z.strictObject({
  /** The claim holding the groups (default: OIDC_GROUPS_CLAIM for `oidc`, else `groups`). A dotted path reaches nested claims (`realm_access.roles`). */
  claim: ClaimPath.optional(),
  /** Put before every unmapped value (default `<keyword>:`; required for an issuer URL). `""` = bare names, for at most one issuer. */
  prefix: Prefix.optional(),
  /** Static mapping: claim value → Neurouter group name (used as is, without the prefix). */
  map: z
    .record(z.string().min(1).max(IDENTITY_LIMITS.valueChars), IdentityGroupName)
    .refine((m) => Object.keys(m).length <= IDENTITY_LIMITS.mapEntries, `at most ${IDENTITY_LIMITS.mapEntries} map entries`)
    .optional(),
  /** Values without a `map` entry: `keep` (prefixed, the default) or `drop`. */
  unmapped: z.enum(['keep', 'drop']).optional(),
});
export type IdentityGroups = z.infer<typeof IdentityGroups>;

export const IdentityAttribute = z.strictObject({
  claim: ClaimPath,
  /** `string` (default): one value; `set`: a list (a single string becomes a one-item list). */
  type: z.enum(['string', 'set']).optional(),
});
export type IdentityAttribute = z.infer<typeof IdentityAttribute>;

export const IdentityIssuer = z.strictObject({
  /** A keyword (`oidc`, `google`, `github`, `microsoft`, `external`) or an exact issuer URL (`iss`). */
  issuer: z.union([IdentitySourceKeyword, IssuerUrl]),
  /** Where the groups come from; `false` turns groups off for this issuer. */
  groups: z.union([IdentityGroups, z.literal(false)]).optional(),
  /** Allow-list of other claims, exposed as `principal.claims.<name>`. */
  claims: z
    .record(AttributeName, IdentityAttribute)
    .refine((m) => Object.keys(m).length <= IDENTITY_LIMITS.attributes, `at most ${IDENTITY_LIMITS.attributes} attributes per issuer`)
    .optional(),
});
export type IdentityIssuer = z.infer<typeof IdentityIssuer>;

/** An issuer entry with its defaults applied (`groups: null` = this issuer yields no groups). */
export interface EffectiveIdentityIssuer {
  issuer: string;
  /** Not listed by the organization: a built-in default. */
  builtin: boolean;
  groups: { claim: string; prefix: string; map: Record<string, string>; unmapped: 'keep' | 'drop' } | null;
  claims: Record<string, { claim: string; type: 'string' | 'set' }>;
}

/**
 * Issuers that yield groups without any configuration: the OIDC_* provider and Microsoft (Entra `groups`).
 * Google and GitHub sign-ins carry no groups claim; external tokens need an entry.
 */
export const DEFAULT_GROUP_ISSUERS: readonly IdentitySourceKeyword[] = ['oidc', 'microsoft'];

const isKeyword = (s: string): s is IdentitySourceKeyword => (IdentitySourceKeyword.options as readonly string[]).includes(s);

/** The organization's entries plus the built-in defaults it doesn't override, with every default filled in. */
export function effectiveIdentityIssuers(m: Pick<IdentityMapping, 'issuers'> | null | undefined, opts: { oidcGroupsClaim?: string } = {}): EffectiveIdentityIssuer[] {
  const listed = m?.issuers ?? [];
  const defaultClaim = (issuer: string) => (issuer === 'oidc' && opts.oidcGroupsClaim ? opts.oidcGroupsClaim : 'groups');
  const out: EffectiveIdentityIssuer[] = listed.map((e) => ({
    issuer: e.issuer,
    builtin: false,
    groups:
      e.groups === false
        ? null
        : { claim: e.groups?.claim ?? defaultClaim(e.issuer), prefix: e.groups?.prefix ?? (isKeyword(e.issuer) ? `${e.issuer}:` : ''), map: e.groups?.map ?? {}, unmapped: e.groups?.unmapped ?? 'keep' },
    claims: Object.fromEntries(Object.entries(e.claims ?? {}).map(([k, a]) => [k, { claim: a.claim, type: a.type ?? 'string' }])),
  }));
  for (const k of DEFAULT_GROUP_ISSUERS) {
    if (!listed.some((e) => e.issuer === k)) out.push({ issuer: k, builtin: true, groups: { claim: defaultClaim(k), prefix: `${k}:`, map: {}, unmapped: 'keep' }, claims: {} });
  }
  return out;
}

const DURATION_UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
/** `30m`, `24h`, `30d` → milliseconds; null when not a duration. */
export function parseIdentityMaxAge(s: string): number | null {
  const m = /^([1-9][0-9]{0,4})([mhd])$/.exec(s);
  return m ? Number(m[1]) * DURATION_UNIT_MS[m[2] as keyof typeof DURATION_UNIT_MS] : null;
}
const MaxAge = z
  .string()
  .refine((s) => {
    const ms = parseIdentityMaxAge(s);
    return ms !== null && ms >= 5 * 60_000 && ms <= 365 * 86_400_000;
  }, 'maxAge: a duration such as "24h" or "30d" (minutes m, hours h, days d), between 5m and 365d');

export const IdentityMapping = z
  .strictObject({
    /**
     * Claims captured at a sign-in older than this make a user's groups and claims unknown until they sign in again
     * (e.g. someone removed from an IdP group keeps it in Neurouter only this long). Default: no limit.
     */
    maxAge: MaxAge.optional(),
    issuers: z.array(IdentityIssuer).max(IDENTITY_LIMITS.issuers).default([]),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    m.issuers.forEach((e, i) => {
      if (seen.has(e.issuer)) ctx.addIssue({ code: 'custom', path: ['issuers', i, 'issuer'], message: `issuer "${e.issuer}" is listed twice` });
      seen.add(e.issuer);
      // an issuer URL has no keyword to qualify its groups with: the admin chooses the namespace
      if (!isKeyword(e.issuer) && e.groups !== false && e.groups?.prefix === undefined) ctx.addIssue({ code: 'custom', path: ['issuers', i, 'groups', 'prefix'], message: 'groups from an issuer URL need an explicit prefix ("" for bare names)' });
    });
    // prefixes keep issuers apart: at most one bare ("") issuer, and no prefix may start another one
    const eff = effectiveIdentityIssuers(m).filter((e) => e.groups);
    const bare = eff.filter((e) => e.groups!.prefix === '');
    if (bare.length > 1) ctx.addIssue({ code: 'custom', path: ['issuers'], message: `only one issuer may use bare group names (prefix ""): ${bare.map((e) => e.issuer).join(', ')}` });
    for (const a of eff) {
      for (const b of eff) {
        if (a === b || !a.groups!.prefix || !b.groups!.prefix) continue;
        if (b.groups!.prefix.startsWith(a.groups!.prefix) && (a.groups!.prefix !== b.groups!.prefix || eff.indexOf(a) < eff.indexOf(b))) {
          ctx.addIssue({ code: 'custom', path: ['issuers'], message: `group prefixes overlap: "${a.groups!.prefix}" (${a.issuer}) and "${b.groups!.prefix}" (${b.issuer})` });
        }
      }
    }
  });
export type IdentityMapping = z.infer<typeof IdentityMapping>;
export type IdentityMappingInput = z.input<typeof IdentityMapping>;
