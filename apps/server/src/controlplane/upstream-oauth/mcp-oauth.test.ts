import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { AuditStore } from '../../kernel/audit/store.js';
import { MemoryCoordination } from '../../kernel/coordination/memory.js';
import type { Databases } from '../../kernel/db/index.js';
import { EnvelopeService } from '../../kernel/secrets/envelope.service.js';
import { EnvKeyring } from '../../kernel/secrets/keyring.js';
import { probe } from '../../kernel/mcp-upstream/client.js';
import { FakeClock } from '../../test/fakes/context.js';
import { fakeAuthServer, ISSUER, MCP_URL, type FakeAuth, type FakeAuthOptions } from '../../test/fakes/mcp-auth-server.js';
import { createTestDatabases } from '../../test/fakes/test-db.js';
import { clientMetadataDocument, McpOAuthService, registrationMethods } from './mcp-oauth.service.js';

const T = DEFAULT_TENANT_ID;
const PUBLIC = 'https://nr.example.test';

describe('mcp_oauth: Neurouter as an OAuth client of an MCP server', () => {
  let dbs: Databases;
  let clock: FakeClock;
  let as: FakeAuth;
  let svc: McpOAuthService;
  let audits: string[];

  async function setup(o: FakeAuthOptions = {}, auth: Record<string, unknown> = {}) {
    as = fakeAuthServer(o);
    const db = dbs.main.db;
    await db.updateTable('environments').set({ auth: JSON.stringify({ type: 'mcp_oauth', ...auth }) }).where('id', '=', 'e1').execute();
    const keyring = new EnvKeyring(new Map([['k1', randomBytes(32)]]), 'k1');
    const store = { record: () => true, canAccept: () => true } as unknown as AuditStore;
    const recorder = new AuditRecorder(store, clock, { debug: () => {}, warn: () => {} });
    const origAdmin = recorder.admin.bind(recorder);
    recorder.admin = ((i: { action: string }) => {
      audits.push(i.action);
      return origAdmin(i as never);
    }) as never;
    svc = new McpOAuthService({
      db,
      clock,
      envelope: new EnvelopeService(db, keyring, clock),
      coord: new MemoryCoordination(clock),
      audit: recorder,
      secrets: async (ref) => (ref === 'env:PRE_SECRET' ? 'pre-secret' : null),
      fetch: () => as.fetch,
      publicUrl: PUBLIC,
      pepper: 'p'.repeat(40),
      version: 'test',
      isMember: async (_t, u) => u === 'u1' || u === 'u2' || u === 'admin',
      log: { warn: () => {}, info: () => {} },
    });
  }

  beforeEach(async () => {
    dbs = await createTestDatabases();
    clock = new FakeClock(Date.now());
    audits = [];
    const db = dbs.main.db;
    const now = clock.now();
    for (const id of ['u1', 'u2', 'admin']) await db.insertInto('users').values({ id, tenant_id: T, email: `${id}@x.test`, created_at: now, updated_at: now }).execute();
    await db.insertInto('servers').values({ id: 's1', tenant_id: T, slug: 'tracker', name: 'Tracker', kind: 'mcp', created_at: now, updated_at: now }).execute();
    await db.insertInto('environments').values({ id: 'e1', tenant_id: T, server_id: 's1', slug: 'prod', name: 'Prod', kind: 'prod', base_url: MCP_URL, auth: JSON.stringify({ type: 'mcp_oauth' }), created_at: now, updated_at: now }).execute();
  });
  afterEach(async () => {
    await dbs.close();
  });

  async function signIn(user = 'u1', purpose: 'connect' | 'shared' | 'step_up' = 'connect') {
    const url = await svc.authorizeUrl('e1', { id: user }, '/connect', purpose);
    const q = as.approve(url, user);
    return { url: new URL(url), redirect: await svc.callback(q, { id: user }) };
  }

  const call = async (token: string, name: string, args: Record<string, unknown>) => {
    const ep = { url: MCP_URL, fetch: as.fetch, headers: { authorization: `Bearer ${token}` }, clientInfo: { name: 'nr', version: 't' }, timeoutMs: 5000, maxBytes: 1 << 20 };
    const { callTool } = await import('../../kernel/mcp-upstream/client.js');
    const p = await probe(ep);
    return callTool(ep, { info: p.info }, name, args);
  };

  it('discovery: protected resource metadata, the issuer pinned, registration methods', async () => {
    await setup();
    const v = await svc.discoveryView(T, 'e1', { force: true });
    expect(v).toMatchObject({ status: 'ok', resource: MCP_URL, issuer: ISSUER, pkceS256: true, issParameterSupported: true, redirectUri: `${PUBLIC}/oauth/upstream/callback`, clientMetadataUrl: `${PUBLIC}/oauth/client-metadata.json` });
    expect(v.registrationMethods).toEqual(['cimd', 'dcr']);
    const row = await dbs.main.db.selectFrom('upstream_auth_servers').selectAll().executeTakeFirstOrThrow();
    expect(row.pinned).toBe(1);
  });

  it('CIMD: client_id is the metadata URL; PKCE S256 and resource in the request; the code exchange proves the verifier', async () => {
    await setup();
    const { url, redirect } = await signIn('u1');
    expect(url.searchParams.get('client_id')).toBe(`${PUBLIC}/oauth/client-metadata.json`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('resource')).toBe(MCP_URL);
    expect(url.searchParams.get('scope')).toBe('read write offline_access');
    expect(redirect).toBe('/connect?connected=e1');
    const tr = as.tokenRequests[0]!;
    expect(tr.params).toMatchObject({ grant_type: 'authorization_code', resource: MCP_URL, client_id: `${PUBLIC}/oauth/client-metadata.json` });
    expect(tr.params.code_verifier).toBeTruthy();
    expect(as.registrations).toHaveLength(0);
    const token = await svc.token(T, 'e1', { kind: 'user', userId: 'u1' });
    expect(as.tokens.get(token!)?.user).toBe('u1');
    // the token is sealed at rest
    const row = await dbs.main.db.selectFrom('upstream_tokens').selectAll().executeTakeFirstOrThrow();
    expect(Buffer.from(row.access_ciphertext).toString()).not.toContain(token!);
    expect(row).toMatchObject({ owner_kind: 'user', issuer: ISSUER, resource: MCP_URL });
    expect(await svc.connected(T, 'e1', 'u1')).toBe(true);
    // and the MCP server accepts it
    const r = await call(token!, 'get_issue', { number: 1 });
    expect(r.isError).toBe(false);
  });

  it('DCR: registers once as a public client and reuses the registration', async () => {
    await setup({ cimd: false });
    await signIn('u1');
    await signIn('u2');
    expect(as.registrations).toHaveLength(1);
    expect(as.registrations[0]).toMatchObject({ token_endpoint_auth_method: 'none', redirect_uris: [`${PUBLIC}/oauth/upstream/callback`], grant_types: ['authorization_code', 'refresh_token'] });
    expect(as.authorizeParams.map((p) => p.client_id)).toEqual(['dcr-1', 'dcr-1']);
    expect(audits).toContain('upstream_auth.register');
  });

  it('pre-registered client with a secret: client_secret_basic at the token endpoint', async () => {
    await setup({ cimd: false, dcr: false, clients: { 'my-app': 'pre-secret' } }, { clientId: 'my-app', clientSecret: 'env:PRE_SECRET', registration: 'preregistered' });
    const { url, redirect } = await signIn('u1');
    expect(url.searchParams.get('client_id')).toBe('my-app');
    expect(redirect).toBe('/connect?connected=e1');
    expect(as.tokenRequests[0]!.authorization).toBe(`Basic ${Buffer.from('my-app:pre-secret').toString('base64')}`);
    expect(as.tokenRequests[0]!.params.client_secret).toBeUndefined();
  });

  it('no registration method: a clear error naming the redirect URI', async () => {
    await setup({ cimd: false, dcr: false });
    await expect(svc.authorizeUrl('e1', { id: 'u1' }, '/connect')).rejects.toThrow(/redirect URI https:\/\/nr\.example\.test\/oauth\/upstream\/callback/);
  });

  it('iss check (RFC 9207): a mismatch or a missing iss when advertised is refused; no token is stored', async () => {
    await setup();
    const url = await svc.authorizeUrl('e1', { id: 'u1' }, '/connect');
    expect(await svc.callback(as.approve(url, 'u1', { iss: 'https://evil.example.test' }), { id: 'u1' })).toBe('/connect?error=iss_mismatch&environment=e1');
    const url2 = await svc.authorizeUrl('e1', { id: 'u1' }, '/connect');
    expect(await svc.callback(as.approve(url2, 'u1', { iss: null }), { id: 'u1' })).toBe('/connect?error=iss_missing&environment=e1');
    expect(as.tokenRequests).toHaveLength(0);
    expect(await svc.token(T, 'e1', { kind: 'user', userId: 'u1' })).toBeNull();
  });

  it('iss not advertised and absent: accepted', async () => {
    await setup({ iss: false });
    expect((await signIn('u1')).redirect).toBe('/connect?connected=e1');
  });

  it('state: single use, bound to the user who started it', async () => {
    await setup();
    const url = await svc.authorizeUrl('e1', { id: 'u1' }, '/connect');
    const q = as.approve(url, 'u1');
    expect(await svc.callback(q, { id: 'u2' })).toBe('/connect?error=session_mismatch&environment=e1');
    // the state was consumed by the failed attempt
    expect(await svc.callback(q, { id: 'u1' })).toBe('/connect?error=invalid_state');
    expect(await svc.token(T, 'e1', { kind: 'user', userId: 'u2' })).toBeNull();
  });

  it('an expired state is refused', async () => {
    await setup();
    const url = await svc.authorizeUrl('e1', { id: 'u1' }, '/connect');
    clock.advance(11 * 60_000);
    expect(await svc.callback(as.approve(url, 'u1'), { id: 'u1' })).toBe('/connect?error=expired&environment=e1');
  });

  it('one user’s token is never used for another (or as the shared one)', async () => {
    await setup();
    await signIn('u1');
    expect(await svc.token(T, 'e1', { kind: 'user', userId: 'u1' })).toBeTruthy();
    expect(await svc.token(T, 'e1', { kind: 'user', userId: 'u2' })).toBeNull();
    expect(await svc.token(T, 'e1', { kind: 'shared' })).toBeNull();
    // another tenant's lookup of the same environment id finds nothing
    expect(await svc.token('other-tenant', 'e1', { kind: 'user', userId: 'u1' })).toBeNull();
  });

  it('refresh: sent with resource, rotated; invalid_grant marks the grant failed (sign in again)', async () => {
    await setup({ expiresIn: 30 });
    await signIn('u1');
    const first = await svc.token(T, 'e1', { kind: 'user', userId: 'u1' });
    // expires within the skew: the next read refreshes first
    const refreshed = await svc.token(T, 'e1', { kind: 'user', userId: 'u1' });
    expect(refreshed).not.toBe(first);
    const rt = as.tokenRequests.find((r) => r.params.grant_type === 'refresh_token')!;
    expect(rt.params.resource).toBe(MCP_URL);
    // the authorization server forgets every refresh token
    as.refreshTokens.clear();
    clock.advance(60_000);
    expect(await svc.refresh(T, 'e1', { kind: 'user', userId: 'u1' })).toBe('failed');
    const row = await dbs.main.db.selectFrom('upstream_tokens').select('status').executeTakeFirstOrThrow();
    expect(row.status).toBe('refresh_failed');
    expect(await svc.token(T, 'e1', { kind: 'user', userId: 'u1' })).toBeNull();
    expect(await svc.connected(T, 'e1', 'u1')).toBe(false);
  });

  it('a rejected token (401) is refreshed at once', async () => {
    await setup();
    await signIn('u1');
    const before = await svc.token(T, 'e1', { kind: 'user', userId: 'u1' });
    await svc.tokenRejected(T, 'e1', { kind: 'user', userId: 'u1' });
    const after = await svc.token(T, 'e1', { kind: 'user', userId: 'u1' });
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
  });

  it('step-up on insufficient_scope: the next sign-in asks for the union; at most twice an hour', async () => {
    await setup({ scopesSupported: ['read', 'write'] });
    // the user granted only `read`
    const url = await svc.authorizeUrl('e1', { id: 'u1' }, '/connect');
    const narrowed = new URL(url);
    narrowed.searchParams.set('scope', 'read');
    await svc.callback(as.approve(narrowed.toString(), 'u1'), { id: 'u1' });
    const token = (await svc.token(T, 'e1', { kind: 'user', userId: 'u1' }))!;
    await expect(call(token, 'create_issue', { title: 'x' })).rejects.toMatchObject({ detail: { status: 403 } });
    const link = await svc.stepUp(T, 'e1', 'u1', ['write']);
    expect(link).toBe(`${PUBLIC}/oauth/upstream/e1/connect?step_up=1`);
    const row = await dbs.main.db.selectFrom('upstream_tokens').select(['pending_scopes', 'granted_scopes']).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ pending_scopes: 'write', granted_scopes: 'read' });
    const { url: again } = await signIn('u1', 'step_up');
    expect(again.searchParams.get('scope')!.split(' ').sort()).toEqual(['read', 'write']);
    const wider = (await svc.token(T, 'e1', { kind: 'user', userId: 'u1' }))!;
    expect((await call(wider, 'create_issue', { title: 'x' })).isError).toBe(false);
    expect(await svc.stepUp(T, 'e1', 'u1', ['write'])).toBeTruthy();
    expect(await svc.stepUp(T, 'e1', 'u1', ['write'])).toBeNull();
    clock.advance(3_600_001);
    expect(await svc.stepUp(T, 'e1', 'u1', ['write'])).toBeTruthy();
  });

  it('shared mode: an admin connects one account for everybody; members cannot start their own sign-in', async () => {
    await setup({}, { mode: 'shared' });
    await expect(svc.authorizeUrl('e1', { id: 'u1' }, '/connect')).rejects.toThrow(/shared upstream account/);
    const url = await svc.sharedConnect(T, 'e1', { id: 'admin' });
    const redirect = await svc.callback(as.approve(url, 'admin'), { id: 'admin' });
    expect(redirect).toBe('/environments/e1?connected=e1');
    const shared = await svc.token(T, 'e1', { kind: 'shared' });
    expect(as.tokens.get(shared!)?.user).toBe('admin');
    // the admin's own per-user lookup does not return the shared token
    expect(await svc.token(T, 'e1', { kind: 'user', userId: 'admin' })).toBeNull();
    // revoking the admin's own per-user grant leaves the shared account alone
    await svc.revoke(T, 'e1', 'admin', 'admin');
    expect(await svc.token(T, 'e1', { kind: 'shared' })).toBe(shared);
    await svc.sharedDisconnect(T, 'e1', 'admin');
    expect(await svc.token(T, 'e1', { kind: 'shared' })).toBeNull();
  });

  it('issuer change: refused until an admin accepts it; accepting drops registrations and grants', async () => {
    await setup();
    await signIn('u1');
    as.opts.authorizationServers = ['https://auth2.example.test'];
    await expect(svc.discovered(T, 'e1', { force: true })).rejects.toThrow(/changed its authorization server/);
    expect(audits).toContain('upstream_auth.issuer_changed');
    const v = await svc.discoveryView(T, 'e1');
    expect(v).toMatchObject({ status: 'issuer_changed', issuer: ISSUER, proposedIssuer: 'https://auth2.example.test' });
    await svc.acceptIssuer(T, 'e1', 'admin');
    expect(audits).toContain('upstream_auth.accept_issuer');
    expect(await dbs.main.db.selectFrom('upstream_tokens').selectAll().execute()).toHaveLength(0);
    expect(await dbs.main.db.selectFrom('upstream_oauth_clients').selectAll().execute()).toHaveLength(0);
  });

  it('discovery failures: a resource that does not name the endpoint, or no PKCE S256', async () => {
    await setup({ prmResource: 'https://other.example.test/mcp' });
    await expect(svc.discovered(T, 'e1', { force: true })).rejects.toThrow(/not https:\/\/mcp\.example\.test\/mcp; refused/);
    await setup({ pkce: ['plain'] });
    await expect(svc.discovered(T, 'e1', { force: true })).rejects.toThrow(/PKCE S256/);
    await setup({ pkce: null });
    await expect(svc.discovered(T, 'e1', { force: true })).rejects.toThrow(/PKCE cannot be confirmed/);
  });

  it('allowHttp: a plain-http authorization server is refused for a prod environment, allowed for dev', async () => {
    await setup({ issuer: 'http://auth.example.test' });
    await dbs.main.db.updateTable('environments').set({ allow_http: 1 }).where('id', '=', 'e1').execute();
    await expect(svc.discovered(T, 'e1', { force: true })).rejects.toThrow(/not https; refused \(plain http is allowed only for non-production environments/);
    await dbs.main.db.updateTable('environments').set({ kind: 'dev' }).where('id', '=', 'e1').execute();
    expect((await svc.discovered(T, 'e1', { force: true })).issuer).toBe('http://auth.example.test');
    // the discovery cached for dev is not used once the environment is prod again
    await dbs.main.db.updateTable('environments').set({ kind: 'prod' }).where('id', '=', 'e1').execute();
    await expect(svc.discovered(T, 'e1')).rejects.toThrow(/non-production/);
  });

  it('a token for another resource is not accepted by the MCP server (audience binding)', async () => {
    await setup();
    as.tokens.set('foreign', { user: 'u1', scope: 'read', resource: 'https://other.example.test/mcp' });
    await expect(call('foreign', 'get_issue', { number: 1 })).rejects.toMatchObject({ detail: { status: 401 } });
  });

  it('DCR sends application_type "web" (MCP 2026-07-28: clients MUST specify it)', async () => {
    await setup({ cimd: false });
    await signIn('u1');
    expect(as.registrations[0]).toMatchObject({ application_type: 'web' });
  });

  it('a token is only sent to the resource it was issued for: a changed endpoint URL needs a new sign-in', async () => {
    await setup();
    await signIn('u1');
    expect(await svc.token(T, 'e1', { kind: 'user', userId: 'u1' })).toBeTruthy();
    // an operator points the environment at another MCP server (same authorization server or not)
    await dbs.main.db.updateTable('environments').set({ base_url: 'https://elsewhere.example.test/mcp' }).where('id', '=', 'e1').execute();
    expect(await svc.token(T, 'e1', { kind: 'user', userId: 'u1' })).toBeNull();
    expect(await svc.connected(T, 'e1', 'u1')).toBe(false);
  });

  it('a cached discovery for another endpoint URL is not reused', async () => {
    await setup();
    await svc.discovered(T, 'e1');
    await dbs.main.db.updateTable('environments').set({ base_url: 'https://elsewhere.example.test/mcp' }).where('id', '=', 'e1').execute();
    // the fake serves no metadata for the other host: a fresh discovery is attempted (and fails) instead of the cache
    await expect(svc.discovered(T, 'e1')).rejects.toThrow(/discovery/i);
  });

  it('the import sign-in keeps no client secret in clear text in its state row', async () => {
    await setup({ cimd: false, dcrSecret: true });
    await dbs.main.db.insertInto('spec_previews').values({ id: 'pv1', tenant_id: T, status: 'needs_authorization', created_by: 'u1', created_at: clock.now(), expires_at: clock.now() + 3_600_000 } as never).execute().catch(() => undefined);
    const r = await svc.importAuthorizeUrl(T, 'pv1', { id: 'u1' }, MCP_URL, false, '/servers/new');
    expect(r?.authorizeUrl).toBeTruthy();
    const row = await dbs.main.db.selectFrom('upstream_mcp_states').selectAll().executeTakeFirstOrThrow();
    expect(String(row.client)).not.toContain('dcr-secret');
  });

  it('the import sign-in token is only read for the user who signed in', async () => {
    await setup();
    await dbs.main.db.insertInto('spec_previews').values({ id: 'pv2', tenant_id: T, server_id: null, status: 'failed', content: null, source_url: MCP_URL, source_kind: 'mcp', state: '{}', created_by: 'u1', created_at: clock.now(), expires_at: clock.now() + 3_600_000 } as never).execute();
    const r = await svc.importAuthorizeUrl(T, 'pv2', { id: 'u1' }, MCP_URL, false, '/servers/new');
    const redirect = await svc.callback(as.approve(r!.authorizeUrl, 'u1'), { id: 'u1' });
    expect(redirect).toContain('connected=1');
    expect(await svc.previewToken(T, 'pv2', 'u1')).toBeTruthy();
    // another member who learns the preview id gets nothing
    expect(await svc.previewToken(T, 'pv2', 'u2')).toBeNull();
  });

  it('token and registration requests to the authorization server carry a deadline', async () => {
    await setup({ cimd: false });
    const signals: Array<AbortSignal | undefined> = [];
    const inner = as.fetch;
    as.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST' && /\/(token|register)$/.test(new URL(String(input)).pathname)) signals.push(init.signal ?? undefined);
      return inner(input, init);
    }) as typeof as.fetch;
    await signIn('u1');
    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });

  it('the client metadata document and registration preference order', () => {
    const doc = clientMetadataDocument(PUBLIC, '1.2.3');
    expect(doc).toMatchObject({ client_id: `${PUBLIC}/oauth/client-metadata.json`, token_endpoint_auth_method: 'none', redirect_uris: [`${PUBLIC}/oauth/upstream/callback`] });
    const as = { issuer: ISSUER, token_endpoint: 't', client_id_metadata_document_supported: true, registration_endpoint: 'r' };
    expect(registrationMethods(as, PUBLIC, true)).toEqual(['preregistered', 'cimd', 'dcr']);
    // CIMD needs an https deployment URL
    expect(registrationMethods(as, 'http://localhost:3000', false)).toEqual(['dcr']);
  });
});
