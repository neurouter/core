import { DEFAULT_TENANT_ID, NeurouterYaml } from '@neurouter/shared';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalLinkService } from '../../controlplane/auth/local-link.js';
import { LoginService } from '../../controlplane/auth/login.js';
import type { OidcProvider } from '../../controlplane/auth/oidc.js';
import { GitHubProvider, MicrosoftProvider, type SocialProvider, type SocialProviderId } from '../../controlplane/auth/providers.js';
import { McpAuthenticator, type AuthTarget } from '../../dataplane/auth/authenticate.js';
import { ExternalJwtVerifier } from '../../dataplane/auth/external-jwt.js';
import type { Principal } from '../../dataplane/pipeline/context.js';
import { hmacSha256 } from '../../kernel/lib/crypto.js';
import { newId } from '../../kernel/lib/ids.js';
import { createTestContext, importPetstore, type TestContext } from '../fakes/app-context.js';
import { createFakeIdp, type FakeIdp, type Grant } from '../fakes/idp.js';

const ISSUER = 'https://idp.acme.test';
const EXT_ISS = 'https://auth.acme.test';
const TID = '11111111-2222-3333-4444-555555555555';
const CB = 'http://console.test/api/auth/oidc/callback';
const cfg = { redirectUri: CB, publicUrl: 'http://console.test', scopes: 'openid email', groupsClaim: 'groups', adminGroups: [], defaultRole: 'viewer' as const, allowedEmailDomains: [] };

/** The OIDC_* provider: `idToken` = the verified ID token's claims; `userinfo` = what userinfo adds (merged into `claims`). */
function oidcProvider(idToken: Record<string, unknown>, userinfo: Record<string, unknown> = {}): OidcProvider & { lastState: string } {
  const p = {
    issuer: ISSUER,
    lastState: '',
    async authorizationUrl(x: { state: string }) {
      p.lastState = x.state;
      return `${ISSUER}/authorize?state=${x.state}`;
    },
    async callback() {
      return { claims: { ...idToken, ...userinfo }, idToken: 'id-token', idTokenClaims: idToken };
    },
    async endSessionUrl() {
      return null;
    },
  };
  return p;
}

describe('IdP claims and groups: capture at sign-in, principals, API', () => {
  let t: TestContext;
  let idp: FakeIdp;
  let target: AuthTarget;
  let clientId: string;
  beforeAll(async () => {
    t = await createTestContext();
    idp = await createFakeIdp();
    const server = await importPetstore(t);
    const env = await t.s.services.dbs.main.db.selectFrom('environments').select('id').where('server_id', '=', server.id).where('slug', '=', 'mock').executeTakeFirstOrThrow();
    target = { tenantId: DEFAULT_TENANT_ID, serverId: server.id, environmentId: env.id, resourceUri: 'http://console.test/mcp/petstore/mock' };
    clientId = newId();
    const now = Date.now();
    await t.s.services.dbs.main.db.insertInto('oauth_clients').values({ id: clientId, client_id: 'nrc_idp_groups', registration_type: 'preregistered', client_name: 'Test client', redirect_uris: '["http://127.0.0.1/cb"]', grant_types: '["authorization_code"]', response_types: '["code"]', token_endpoint_auth_method: 'none', status: 'active', created_at: now, updated_at: now }).execute();
  }, 60_000);
  afterAll(async () => t?.close());

  const s = () => t.s.services;
  const social = (): Map<SocialProviderId, SocialProvider> => {
    const o = { clientId: 'cid', clientSecret: 'cs', fetch: idp.fetch };
    return new Map<SocialProviderId, SocialProvider>([['github', new GitHubProvider(o)], ['microsoft', new MicrosoftProvider(o)]]);
  };
  const loginService = (provider: OidcProvider | null) => new LoginService(s().dbs.main.db, s().clock, s().envelope, s().users, s().audit, cfg, provider, social(), s().identity);

  async function oidcSignIn(idToken: Record<string, unknown>, userinfo: Record<string, unknown> = {}): Promise<string> {
    const provider = oidcProvider(idToken, userinfo);
    const login = loginService(provider);
    const { binding } = await login.start('/');
    const out = await login.finish(new URL(`${CB}?code=x&state=${provider.lastState}`), { provider: 'oidc', legacy: true, binding });
    if (!out.ok) throw new Error(out.reason);
    return out.userId;
  }
  async function socialSignIn(provider: 'github' | 'microsoft', grant: Grant) {
    const login = loginService(null);
    const { url, binding } = await login.start('/', { provider });
    const code = idp.authorize(url, grant);
    return login.finish(new URL(`http://console.test/auth/callback/${provider}?code=${code}&state=${new URL(url).searchParams.get('state')}`), { provider, binding });
  }
  /** An OAuth access token of `userId` for the petstore mock endpoint. */
  async function accessToken(userId: string): Promise<string> {
    const token = `nrk_at_${newId().replace(/-/g, '')}${'x'.repeat(11)}`;
    await s().dbs.main.db.insertInto('oauth_tokens').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, token_hash: hmacSha256(t.s.config.hashPepper, token), kind: 'access', client_id: clientId, user_id: userId, server_id: target.serverId, environment_id: target.environmentId, scopes: 'mcp:tools', resource: target.resourceUri, family_id: newId(), expires_at: Date.now() + 3_600_000, created_at: Date.now() }).execute();
    return token;
  }
  async function principalOf(token: string, authenticator = s().authenticator): Promise<Principal> {
    authenticator.clearCache();
    const out = await authenticator.authenticate(`Bearer ${token}`, target);
    if (!out.ok) throw new Error(out.reason);
    expect(out).not.toHaveProperty('verifiedClaims');
    return out.principal;
  }

  it('OIDC sign-in captures the verified ID token claims only (not userinfo); an OAuth token principal carries the mapped groups', async () => {
    await s().identity.setMapping(DEFAULT_TENANT_ID, { issuers: [{ issuer: 'oidc', claims: { department: { claim: 'dept' }, level: { claim: 'level' } } }] }, null);
    const userId = await oidcSignIn({ sub: 'u-1', email: 'ann@acme.dev', email_verified: true, iss: ISSUER, groups: ['eng', 'oncall'], dept: 'R&D' }, { level: 'L9', groups: ['admins'] });
    const row = await s().dbs.main.db.selectFrom('user_claims').selectAll().where('user_id', '=', userId).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ provider: 'oidc', issuer: ISSUER });
    expect(JSON.parse(row.claims)).toEqual({ values: { groups: ['eng', 'oncall'], dept: 'R&D' }, unresolved: [] });
    const p = await principalOf(await accessToken(userId));
    expect(p).toMatchObject({ type: 'user', groups: ['oidc:eng', 'oidc:oncall'], claims: { department: 'R&D' } });
    expect(p).not.toHaveProperty('groupsUnknown');
  });

  it('re-auth refreshes the snapshot; a GitHub sign-in (no claims) replaces it, so older groups never linger', async () => {
    const userId = await oidcSignIn({ sub: 'u-2', email: 'bo@acme.dev', email_verified: true, iss: ISSUER, groups: ['eng'] });
    const token = await accessToken(userId);
    expect((await principalOf(token)) as { groups?: string[] }).toMatchObject({ groups: ['oidc:eng'] });
    await oidcSignIn({ sub: 'u-2', email: 'bo@acme.dev', email_verified: true, iss: ISSUER, groups: ['support'] });
    expect((await principalOf(token)) as { groups?: string[] }).toMatchObject({ groups: ['oidc:support'] });
    const gh = await socialSignIn('github', { github: { user: { id: 4242, login: 'bo' }, emails: [{ email: 'bo@acme.dev', primary: true, verified: true }] } });
    expect(gh).toMatchObject({ ok: true, userId });
    expect(await principalOf(token)).toMatchObject({ groups: [], claims: {} });
  });

  it('Microsoft: Entra groups from the verified ID token; the overage case is unknown, not empty; an unverified token captures nothing', async () => {
    const ms = await socialSignIn('microsoft', { claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-000000000001', email: 'mo@acme.dev', xms_edov: true, groups: ['0b1f-guid'] } });
    if (!ms.ok) throw new Error(ms.reason);
    const token = await accessToken(ms.userId);
    expect(await principalOf(token)).toMatchObject({ groups: ['microsoft:0b1f-guid'] });
    await socialSignIn('microsoft', { claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-000000000001', email: 'mo@acme.dev', xms_edov: true, _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'https://graph.microsoft.com/v1.0/users/x/getMemberObjects' } } } });
    expect(await principalOf(token)).toMatchObject({ groups: [], groupsUnknown: true });
    const forged = await socialSignIn('microsoft', { foreignKey: true, claims: { tid: TID, oid: 'aaaaaaaa-0000-0000-0000-000000000001', email: 'mo@acme.dev', xms_edov: true, groups: ['admins'] } });
    expect(forged).toMatchObject({ ok: false, error: 'idp_error' });
    expect(await principalOf(token)).toMatchObject({ groups: [], groupsUnknown: true });
  });

  it('maxAge: claims older than the organization allows make groups and claims unknown, with the reason', async () => {
    await s().identity.setMapping(DEFAULT_TENANT_ID, { issuers: [{ issuer: 'oidc', claims: { department: { claim: 'dept' } } }] }, null);
    const userId = await oidcSignIn({ sub: 'u-age', email: 'old@acme.dev', email_verified: true, iss: ISSUER, groups: ['finance'], dept: 'Finance' });
    const token = await accessToken(userId);
    const age = async (days: number) => s().dbs.main.db.updateTable('user_claims').set({ captured_at: Date.now() - days * 86_400_000 }).where('user_id', '=', userId).execute();
    await age(31);
    // no maxAge (the default): unchanged behaviour
    expect(await principalOf(token)).toMatchObject({ groups: ['oidc:finance'], claims: { department: 'Finance' } });
    await s().identity.setMapping(DEFAULT_TENANT_ID, { maxAge: '30d', issuers: [{ issuer: 'oidc', claims: { department: { claim: 'dept' } } }] }, null);
    expect(await principalOf(token)).toEqual(expect.objectContaining({ groups: [], claims: {}, groupsUnknown: true, unknownReason: 'groups unknown: sign in again; last sign-in 31 days ago (maxAge 30d)' }));
    await age(29);
    expect(await principalOf(token)).toMatchObject({ groups: ['oidc:finance'], claims: { department: 'Finance' } });
    // a new sign-in makes them fresh again
    await age(40);
    await oidcSignIn({ sub: 'u-age', email: 'old@acme.dev', email_verified: true, iss: ISSUER, groups: ['support'] });
    expect(await principalOf(token)).toMatchObject({ groups: ['oidc:support'] });
    await s().identity.setMapping(DEFAULT_TENANT_ID, null, null);
  });

  it('a one-time local-link sign-in replaces the stored claims, so earlier OIDC groups don\'t carry over', async () => {
    const links = new LocalLinkService(s().dbs.main.db, s().clock, s().users, s().audit, 'http://console.test');
    const link = await links.create();
    await s().identity.capture(link.userId, { kind: 'oidc', issuer: ISSUER }, { groups: ['finance'] });
    expect(await s().identity.forUser(DEFAULT_TENANT_ID, link.userId)).toMatchObject({ groups: ['oidc:finance'] });
    await t.json(null, { method: 'POST', url: '/api/auth/link', payload: { token: link.token } }, 200);
    expect(await s().identity.snapshotOf(link.userId)).toMatchObject({ provider: 'local', snapshot: { values: {}, unresolved: [] } });
    expect(await s().identity.forUser(DEFAULT_TENANT_ID, link.userId)).toEqual({ groups: [], claims: {} });
  });

  it('no sign-in recorded: groups are unknown with the reason (users and API key owners), unless no issuer maps groups', async () => {
    const owner = await t.user('nosnap@acme.dev', 'admin');
    expect(await s().identity.snapshotOf(owner.id)).toBeNull();
    const reason = 'groups unknown: no IdP sign-in recorded; sign in to the console to record one';
    // the built-in mapping maps oidc and microsoft groups
    expect(await principalOf(await accessToken(owner.id))).toEqual(expect.objectContaining({ groups: [], claims: {}, groupsUnknown: true, unknownReason: reason }));
    const key = await t.json(owner, { method: 'POST', url: '/api/keys', payload: { name: 'nosnap-key', serverId: target.serverId, environmentId: target.environmentId, scopes: ['tools:read'] } }, 201);
    expect(await principalOf(key.token)).toMatchObject({ type: 'api_key', owner: { groups: [], claims: {}, groupsUnknown: true, unknownReason: reason } });
    expect(await t.json(owner, { url: '/api/me/identity' }, 200)).toMatchObject({ source: null, groups: [], groupsUnknown: true, unknownReason: reason });
    // no issuer maps groups: none can exist, so "none" is known
    await s().identity.setMapping(DEFAULT_TENANT_ID, { issuers: [{ issuer: 'oidc', groups: false }, { issuer: 'microsoft', groups: false }] }, null);
    expect(await s().identity.forUser(DEFAULT_TENANT_ID, owner.id)).toEqual({ groups: [], claims: {} });
    await s().identity.setMapping(DEFAULT_TENANT_ID, null, null);
    // any sign-in records a snapshot: a GitHub sign-in (no claims) makes the groups known (none)
    await s().identity.capture(owner.id, { kind: 'github', issuer: 'https://github.com' }, {});
    expect(await s().identity.forUser(DEFAULT_TENANT_ID, owner.id)).toEqual({ groups: [], claims: {} });
  });

  it('API keys carry nothing themselves; the owner\'s groups are under `owner`', async () => {
    await s().identity.capture(t.admin.id, { kind: 'oidc', issuer: ISSUER }, { groups: ['platform'] });
    const key = await t.json(t.admin, { method: 'POST', url: '/api/keys', payload: { name: 'groups-key', serverId: target.serverId, environmentId: target.environmentId, scopes: ['tools:read'] } }, 201);
    const p = await principalOf(key.token);
    expect(p).toMatchObject({ type: 'api_key', owner: { groups: ['oidc:platform'], claims: {} } });
    expect(p).not.toHaveProperty('groups');
  });

  it('audit principal_attrs: off by default; once an admin opts in, tool calls keep the chosen claims and groups', async () => {
    await s().identity.setMapping(DEFAULT_TENANT_ID, { issuers: [{ issuer: 'oidc', claims: { department: { claim: 'dept' }, level: { claim: 'level' } } }] }, null);
    const userId = await oidcSignIn({ sub: 'u-pa', email: 'pa@acme.dev', email_verified: true, iss: ISSUER, groups: ['finance'], dept: 'Payments', level: 'L3' });
    const token = await accessToken(userId);
    const callTool = async () => {
      const r = await t.as(null, { method: 'POST', url: '/mcp/petstore/mock', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_pet_by_id', arguments: { pet_id: 1 } } } });
      expect(r.statusCode).toBe(200);
      await s().auditStore.flush();
      const row = await s().dbs.audit.db.selectFrom('audit_log').select(['principal_attrs']).where('kind', '=', 'tool_call').where('user_id', '=', userId).orderBy('seq', 'desc').executeTakeFirstOrThrow();
      return row.principal_attrs === null ? null : JSON.parse(row.principal_attrs);
    };
    expect((await t.json(t.admin, { url: '/api/settings' }, 200)).audit.principalAttrs).toEqual({ groups: false, claims: [] });
    expect(await callTool()).toBeNull();
    const bad = await t.as(t.admin, { method: 'PATCH', url: '/api/settings', payload: { audit: { principalAttrs: { groups: true, claims: ['not a name'] } } } });
    expect(bad.statusCode).toBe(422);
    await t.json(t.admin, { method: 'PATCH', url: '/api/settings', payload: { audit: { principalAttrs: { groups: true, claims: ['department', 'department'] } } } }, 200);
    expect((await t.json(t.admin, { url: '/api/settings' }, 200)).audit.principalAttrs).toEqual({ groups: true, claims: ['department'] });
    expect(await callTool()).toEqual({ v: 1, captured: { groups: true, claims: ['department'] }, groups: ['oidc:finance'], claims: { department: 'Payments' } });
    await t.json(t.admin, { method: 'PATCH', url: '/api/settings', payload: { audit: { principalAttrs: { groups: false, claims: [] } } } }, 200);
  });

  it('customers get no groups or claims, even with a snapshot', async () => {
    const userId = await oidcSignIn({ sub: 'u-3', email: 'cy@acme.dev', email_verified: true, iss: ISSUER, groups: ['eng'] });
    await s().dbs.main.db.insertInto('customer_identities').values({ id: newId(), tenant_id: DEFAULT_TENANT_ID, environment_id: target.environmentId, user_id: userId, subject: 'name:cy', label: 'cy', created_at: Date.now(), last_sign_in_at: Date.now() }).execute();
    const p = await principalOf(await accessToken(userId));
    expect(p).toMatchObject({ type: 'user', customer: true });
    expect(p).not.toHaveProperty('groups');
    expect(p).not.toHaveProperty('claims');
  });

  it('external tokens: groups from the verified token, in their own namespace; a token with a bad signature is refused', async () => {
    const kp = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'RS256' };
    const verifier = new ExternalJwtVerifier({ issuer: EXT_ISS, audience: 'auto', requiredScopes: [] }, { keySource: createLocalJWKSet({ keys: [jwk] }) });
    const auth = new McpAuthenticator(s().dbs.main.db, s().clock, { pepper: t.s.config.hashPepper, external: verifier, identity: s().identity });
    const sign = (claims: Record<string, unknown>, key = kp.privateKey) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(EXT_ISS).setAudience(target.resourceUri).setSubject('svc-7').setIssuedAt().setExpirationTime('5m').sign(key);
    const claims = { scope: 'mcp:tools', groups: ['eng', 'oidc:eng'], dept: 'Ops' };
    // no entry for external tokens: no groups
    await s().identity.setMapping(DEFAULT_TENANT_ID, null, null);
    expect(await principalOf(await sign(claims), auth)).toMatchObject({ type: 'external', groups: [], claims: {} });
    await s().identity.setMapping(DEFAULT_TENANT_ID, { issuers: [{ issuer: EXT_ISS, groups: { prefix: 'svc:' }, claims: { department: { claim: 'dept' } } }] }, null);
    expect(await principalOf(await sign(claims), auth)).toMatchObject({ type: 'external', groups: ['svc:eng', 'svc:oidc:eng'], claims: { department: 'Ops' } });
    auth.clearCache();
    const forged = await auth.authenticate(`Bearer ${await sign({ ...claims, groups: ['admins'] }, (await generateKeyPair('RS256')).privateKey)}`, target);
    expect(forged).toMatchObject({ ok: false, error: 'invalid_token' });
  });

  it('API: admins read and set the mapping (viewers may not); invalid mappings are refused; /api/me/identity shows what policies see', async () => {
    const viewer = await t.user('vi@acme.dev', 'viewer');
    expect((await t.as(viewer, { url: '/api/settings/identity' })).statusCode).toBe(403);
    expect((await t.as(viewer, { method: 'PUT', url: '/api/settings/identity', payload: { mapping: null } })).statusCode).toBe(403);
    await t.json(t.admin, { method: 'PUT', url: '/api/settings/identity', payload: { mapping: null } }, 200);
    const def = await t.json(t.admin, { url: '/api/settings/identity' }, 200);
    expect(def).toMatchObject({ mapping: null, configManaged: false });
    expect(def.effective.map((e: { issuer: string }) => e.issuer)).toEqual(['oidc', 'microsoft']);
    const bad = await t.as(t.admin, { method: 'PUT', url: '/api/settings/identity', payload: { mapping: { issuers: [{ issuer: 'oidc', groups: { prefix: '' } }, { issuer: 'microsoft', groups: { prefix: '' } }] } } });
    expect(bad.statusCode).toBe(422);
    expect(bad.body).toMatch(/only one issuer may use bare group names/);
    const set = await t.json(t.admin, { method: 'PUT', url: '/api/settings/identity', payload: { mapping: { issuers: [{ issuer: 'oidc', groups: { prefix: '', map: { platform: 'admins' } } }] } } }, 200);
    expect(set.effective[0]).toMatchObject({ issuer: 'oidc', builtin: false, groups: { claim: 'groups', prefix: '', map: { platform: 'admins' }, unmapped: 'keep' } });
    const me = await t.json(t.admin, { url: '/api/me/identity' }, 200);
    expect(me).toMatchObject({ source: { provider: 'oidc', issuer: ISSUER }, captured: { groups: ['platform'] }, unresolved: [], groups: ['admins'], groupsUnknown: false, unknownReason: null, claims: {} });
    expect((await t.json(viewer, { url: '/api/me/identity' }, 200)).source).toBeNull();
  });

  it('neurouter.yaml: `identity` validates with the same rules', () => {
    expect(NeurouterYaml.safeParse({ version: 1, identity: { issuers: [{ issuer: 'microsoft', groups: { map: { '0b1f-guid': 'finance' }, unmapped: 'drop' } }] } }).success).toBe(true);
    expect(NeurouterYaml.safeParse({ version: 1, identity: { issuers: [{ issuer: 'https://idp.acme.test', groups: { claim: 'groups' } }] } }).success).toBe(false);
  });
});
