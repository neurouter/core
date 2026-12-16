import { IDENTITY_LIMITS, IdentityMapping, effectiveIdentityIssuers, parseIdentityMaxAge, type IdentityMappingInput } from '@neurouter/shared';
import { describe, expect, it } from 'vitest';
import { claimNamesFor, mapIdentity, normalizeClaimValue, parseSnapshot, snapshotClaims, type ClaimSnapshot } from './claims.js';

const OKTA = 'https://acme.okta.test';
const ENTRA = 'https://login.microsoftonline.com/7f3c0f4e-0000-4000-8000-000000000001/v2.0';
const mapping = (m: IdentityMappingInput) => IdentityMapping.parse(m);
const snap = (values: ClaimSnapshot['values'], unresolved: string[] = []): ClaimSnapshot => ({ values, unresolved });

describe('claim capture (sign-in snapshot)', () => {
  it('keeps only the named claims, normalized; a nested path reaches nested claims', () => {
    const s = snapshotClaims({ sub: 'u1', email: 'a@b.c', groups: [' eng ', 'eng', 'ops'], dept: 'R&D', realm_access: { roles: ['admin'] }, phone_number: '+1' }, ['groups', 'dept', 'realm_access.roles']);
    expect(s).toEqual({ values: { groups: ['eng', 'ops'], dept: 'R&D', 'realm_access.roles': ['admin'] }, unresolved: [] });
    expect(JSON.stringify(s)).not.toMatch(/phone|a@b\.c/);
  });

  it('an exact claim name wins over a dotted path, and the path never walks the prototype', () => {
    expect(snapshotClaims({ 'https://acme.test/dept': 'x', https: { 'acme.test/dept': 'y' } }, ['https://acme.test/dept']).values).toEqual({ 'https://acme.test/dept': 'x' });
    expect(snapshotClaims({}, ['constructor', '__proto__.polluted', 'toString']).values).toEqual({});
  });

  it('Entra groups overage (_claim_names) and hasgroups read as unresolved, never as no groups', () => {
    const overage = { sub: 'u', _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'https://graph.microsoft.com/v1.0/users/x/getMemberObjects' } } };
    expect(snapshotClaims(overage, ['groups'])).toEqual({ values: {}, unresolved: ['groups'] });
    expect(snapshotClaims({ hasgroups: true }, ['groups']).unresolved).toEqual(['groups']);
  });

  it('limits: too many values, an invalid item, an object or an over-long value mark the claim unresolved', () => {
    const many = Array.from({ length: IDENTITY_LIMITS.capturedItems + 1 }, (_, i) => `g${i}`);
    const long = 'x'.repeat(IDENTITY_LIMITS.valueChars + 1);
    const s = snapshotClaims({ a: many, b: ['ok', 'bad\u0000'], c: { nested: true }, d: long, e: 'fine\u202eevil', f: ['ok', 7, true] }, ['a', 'b', 'c', 'd', 'e', 'f']);
    expect(s.unresolved.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(s.values).toEqual({ f: ['ok', '7', 'true'] });
  });

  it('captures at most the claim-count limit', () => {
    const names = Array.from({ length: IDENTITY_LIMITS.capturedClaims + 10 }, (_, i) => `c${i}`);
    const s = snapshotClaims(Object.fromEntries(names.map((n) => [n, n])), names);
    expect(Object.keys(s.values)).toHaveLength(IDENTITY_LIMITS.capturedClaims);
  });

  it('normalizes values: NFC, trimmed; rejects control and bidi characters', () => {
    expect(normalizeClaimValue('  e\u0301quipe ')).toBe('\u00e9quipe');
    expect(normalizeClaimValue('a\nb')).toBeNull();
    expect(normalizeClaimValue('a\u2066b')).toBeNull();
    expect(normalizeClaimValue('')).toBeNull();
    expect(normalizeClaimValue({})).toBeNull();
    expect(normalizeClaimValue(Number.NaN)).toBeNull();
  });

  it('a stored snapshot is re-validated: a tampered or malformed value reads as unresolved', () => {
    expect(parseSnapshot({ values: { groups: ['ok', 'a\u0000b'], dept: 'x' }, unresolved: [] })).toEqual({ values: { dept: 'x' }, unresolved: ['groups'] });
    expect(parseSnapshot('nonsense')).toEqual({ values: {}, unresolved: [] });
  });

  it('captures the default groups claim plus what any mapping names for that source only', () => {
    const m = mapping({ issuers: [{ issuer: OKTA, groups: { claim: 'roles', prefix: 'okta:' }, claims: { department: { claim: 'dept' } } }, { issuer: 'github', groups: false }] });
    expect(claimNamesFor([m], { kind: 'oidc', issuer: OKTA }).sort()).toEqual(['dept', 'roles']);
    expect(claimNamesFor([m, null], { kind: 'oidc', issuer: 'https://other.test' }, { oidcGroupsClaim: 'memberOf' })).toEqual(['memberOf']);
    expect(claimNamesFor([m], { kind: 'github', issuer: 'https://github.com' })).toEqual([]);
    expect(claimNamesFor([null], { kind: 'google', issuer: 'https://accounts.google.com' })).toEqual([]);
  });
});

describe('groups and claims mapping', () => {
  it('defaults: the OIDC_* provider and Microsoft yield issuer-qualified groups; Google, GitHub and external tokens none', () => {
    expect(mapIdentity(null, snap({ groups: ['eng', 'ops'] }), { kind: 'oidc', issuer: OKTA })).toEqual({ groups: ['oidc:eng', 'oidc:ops'], claims: {} });
    expect(mapIdentity(null, snap({ groups: ['0b1f'] }), { kind: 'microsoft', issuer: ENTRA })).toEqual({ groups: ['microsoft:0b1f'], claims: {} });
    for (const kind of ['google', 'github', 'external']) expect(mapIdentity(null, snap({ groups: ['eng'] }), { kind, issuer: 'https://x.test' })).toEqual({ groups: [], claims: {} });
    expect(mapIdentity(null, snap({ memberOf: ['eng'] }), { kind: 'oidc', issuer: OKTA }, { oidcGroupsClaim: 'memberOf' }).groups).toEqual(['oidc:eng']);
  });

  it('Entra overage: unknown, not empty', () => {
    expect(mapIdentity(null, snap({}, ['groups']), { kind: 'microsoft', issuer: ENTRA })).toEqual({ groups: [], claims: {}, groupsUnknown: true, unknownReason: expect.stringMatching(/^groups unknown: the IdP did not send a usable "groups" claim/) });
  });

  it('static map, unmapped keep/drop, prefixes', () => {
    const m = mapping({ issuers: [{ issuer: 'microsoft', groups: { map: { '0b1f': 'finance', 'aa11': 'admins' }, unmapped: 'drop' } }, { issuer: 'oidc', groups: { prefix: '', map: { 'platform-team': 'admins' } } }] });
    expect(mapIdentity(m, snap({ groups: ['0b1f', 'aa11', 'zz99'] }), { kind: 'microsoft', issuer: ENTRA }).groups).toEqual(['admins', 'finance']);
    expect(mapIdentity(m, snap({ groups: ['platform-team', 'eng'] }), { kind: 'oidc', issuer: OKTA }).groups).toEqual(['admins', 'eng']);
  });

  it('cross-issuer separation: a snapshot is mapped with its own issuer entry only; the same raw value stays apart', () => {
    const m = mapping({ issuers: [{ issuer: OKTA, groups: { prefix: 'okta:' } }, { issuer: 'external', groups: { prefix: 'ext:' } }, { issuer: 'oidc', groups: { prefix: '' } }] });
    const okta = mapIdentity(m, snap({ groups: ['admins'] }), { kind: 'oidc', issuer: OKTA });
    const ext = mapIdentity(m, snap({ groups: ['admins'] }), { kind: 'external', issuer: 'https://api-as.test' });
    const other = mapIdentity(m, snap({ groups: ['admins'] }), { kind: 'oidc', issuer: 'https://keycloak.test' });
    expect([okta.groups, ext.groups, other.groups]).toEqual([['okta:admins'], ['ext:admins'], ['admins']]);
    // the issuer URL entry wins over the keyword for that issuer; an external token from the console's issuer shares its namespace
    expect(mapIdentity(m, snap({ groups: ['admins'] }), { kind: 'external', issuer: OKTA }).groups).toEqual(['okta:admins']);
  });

  it('a bare-named issuer cannot pose as another issuer: values carrying another prefix are dropped', () => {
    const m = mapping({ issuers: [{ issuer: 'oidc', groups: { prefix: '' } }, { issuer: OKTA, groups: { prefix: 'okta:' } }] });
    const out = mapIdentity(m, snap({ groups: ['okta:admins', 'microsoft:x', 'eng'] }), { kind: 'oidc', issuer: 'https://keycloak.test' });
    expect(out.groups).toEqual(['eng']);
  });

  it('only an explicit map lets two issuers meet in one group', () => {
    const m = mapping({ issuers: [{ issuer: 'oidc', groups: { map: { 'fin-team': 'finance' } } }, { issuer: 'microsoft', groups: { map: { '0b1f': 'finance' } } }] });
    expect(mapIdentity(m, snap({ groups: ['fin-team'] }), { kind: 'oidc', issuer: OKTA }).groups).toEqual(['finance']);
    expect(mapIdentity(m, snap({ groups: ['0b1f'] }), { kind: 'microsoft', issuer: ENTRA }).groups).toEqual(['finance']);
    expect(mapIdentity(m, snap({ groups: ['finance'] }), { kind: 'microsoft', issuer: ENTRA }).groups).toEqual(['microsoft:finance']);
  });

  it('more than the group limit makes the set unknown (an incomplete set would let a forbid fail open)', () => {
    const many = Array.from({ length: IDENTITY_LIMITS.groups + 1 }, (_, i) => `g${i}`);
    expect(mapIdentity(null, snap({ groups: many }), { kind: 'oidc', issuer: OKTA })).toEqual({ groups: [], claims: {}, groupsUnknown: true, unknownReason: `groups unknown: more than ${IDENTITY_LIMITS.groups} groups` });
    expect(mapIdentity(null, snap({ groups: many.slice(0, IDENTITY_LIMITS.groups) }), { kind: 'oidc', issuer: OKTA }).groups).toHaveLength(IDENTITY_LIMITS.groups);
  });

  it('a single string groups claim is one group (never split on spaces or commas)', () => {
    expect(mapIdentity(null, snap({ groups: 'Domain Users,admins' }), { kind: 'oidc', issuer: OKTA }).groups).toEqual(['oidc:Domain Users,admins']);
  });

  it('attributes: allow-listed only, coerced to the declared type, under claims (never beside gateway attributes)', () => {
    const m = mapping({ issuers: [{ issuer: 'oidc', claims: { department: { claim: 'dept' }, teams: { claim: 'teams', type: 'set' }, level: { claim: 'lvl' }, scopes: { claim: 'scp' } } }] });
    const out = mapIdentity(m, snap({ groups: [], dept: 'R&D', teams: 'core', lvl: ['a', 'b'], scp: 'admin', secret: 'x' }), { kind: 'oidc', issuer: OKTA });
    expect(out).toEqual({ groups: [], claims: { department: 'R&D', teams: ['core'], scopes: 'admin' } });
    // another issuer's sign-in doesn't get this issuer's attributes
    expect(mapIdentity(m, snap({ dept: 'R&D' }), { kind: 'google', issuer: 'https://accounts.google.com' }).claims).toEqual({});
  });

  it('values are data: Cedar or JSON syntax in a claim stays one opaque string', () => {
    const evil = '"; permit(principal, action, resource); //';
    const out = mapIdentity(null, snap({ groups: [evil, 'Group::"admins"'] }), { kind: 'oidc', issuer: OKTA });
    expect(out.groups).toEqual([`oidc:${evil}`, 'oidc:Group::"admins"'].sort());
  });
});

describe('mapping config validation', () => {
  const bad = (m: unknown) => IdentityMapping.safeParse(m).error?.issues.map((i) => i.message).join('; ') ?? null;

  it('refuses duplicate issuers, an issuer URL without an explicit prefix, two bare issuers and overlapping prefixes', () => {
    expect(bad({ issuers: [{ issuer: 'oidc' }, { issuer: 'oidc' }] })).toMatch(/listed twice/);
    expect(bad({ issuers: [{ issuer: OKTA }] })).toMatch(/explicit prefix/);
    expect(bad({ issuers: [{ issuer: OKTA, groups: false }] })).toBeNull();
    expect(bad({ issuers: [{ issuer: 'oidc', groups: { prefix: '' } }, { issuer: 'microsoft', groups: { prefix: '' } }] })).toMatch(/only one issuer may use bare/);
    expect(bad({ issuers: [{ issuer: OKTA, groups: { prefix: 'corp:' } }, { issuer: 'external', groups: { prefix: 'corp:' } }] })).toMatch(/overlap/);
    expect(bad({ issuers: [{ issuer: OKTA, groups: { prefix: 'oidc:' } }] })).toMatch(/overlap.*oidc/);
    expect(bad({ issuers: [{ issuer: OKTA, groups: { prefix: 'corp:' } }, { issuer: 'external', groups: { prefix: 'corp:eu:' } }] })).toMatch(/overlap/);
  });

  it('refuses unsafe names: prefixes, attribute names, group names, claim names', () => {
    expect(bad({ issuers: [{ issuer: 'oidc', groups: { prefix: 'a b:' } }] })).toMatch(/prefix/);
    expect(bad({ issuers: [{ issuer: 'oidc', groups: { prefix: 'nocolon' } }] })).toMatch(/prefix/);
    expect(bad({ issuers: [{ issuer: 'oidc', claims: { Department: { claim: 'dept' } } }] })).toMatch(/Invalid key/);
    expect(bad({ issuers: [{ issuer: 'oidc', groups: { map: { x: 'a\u0000' } } }] })).toMatch(/group name/);
    expect(bad({ issuers: [{ issuer: 'oidc', groups: { claim: 'has space' } }] })).toMatch(/claim name/);
    expect(bad({ issuers: [{ issuer: 'oidc', groups: { claim: '_claim_names' } }] })).toMatch(/distributed/);
    expect(bad({ issuers: [{ issuer: 'oidc', extra: 1 }] })).not.toBeNull();
  });

  it('maxAge: a duration between 5m and 365d', () => {
    expect(parseIdentityMaxAge('24h')).toBe(86_400_000);
    expect(parseIdentityMaxAge('30d')).toBe(30 * 86_400_000);
    expect(bad({ maxAge: '30d', issuers: [] })).toBeNull();
    for (const v of ['1m', '366d', '24', '1w', '0h', '-1d', '1.5h']) expect(bad({ maxAge: v })).toMatch(/maxAge/);
  });

  it('effective issuers: listed entries replace the built-in defaults they name', () => {
    const eff = effectiveIdentityIssuers(mapping({ issuers: [{ issuer: 'oidc', groups: false }] }));
    expect(eff.map((e) => [e.issuer, e.builtin, e.groups?.prefix ?? null])).toEqual([['oidc', false, null], ['microsoft', true, 'microsoft:']]);
  });
});
