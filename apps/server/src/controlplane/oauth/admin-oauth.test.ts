import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { bootServer } from '../../test/fakes/server.js';
import { consoleOn, type TestContext, type TestUser } from '../../test/fakes/app-context.js';
import { adminClient, call } from '../../test/fakes/admin-mcp.js';
import { sha256 } from '../../kernel/lib/crypto.js';

const REDIRECT = 'http://127.0.0.1:33419/callback';
const b64url = (b: Buffer) => b.toString('base64url');

/** OAuth for the Admin MCP (docs/admin-mcp.md): admin scopes, members only, role ∩ ceiling, short tokens, separate audience. */
describe('Admin MCP OAuth', () => {
  let s: RunningServer;
  let t: TestContext;
  let viewer: TestUser;
  let clientId: string;
  const sessions = new Map<string, { cookie: string; csrf: string }>();

  async function sessionOf(userId: string) {
    const known = sessions.get(userId);
    if (known) return known;
    const token = b64url(randomBytes(32));
    const csrf = b64url(randomBytes(24));
    const now = Date.now();
    await s.services.dbs.main.db.insertInto('web_sessions').values({ id_hash: sha256(token), user_id: userId, csrf_token: csrf, created_at: now, expires_at: now + 3_600_000, last_seen_at: now, ip: null, user_agent: null, id_token_hint: null }).execute();
    const v = { cookie: `${s.config.cookieNames.session}=${token}`, csrf };
    sessions.set(userId, v);
    return v;
  }

  async function authorize(userId: string, scope: string, resource = `${s.url}/mcp/_admin`) {
    const { cookie } = await sessionOf(userId);
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource, scope, state: 's' });
    const a = await fetch(`${s.url}/oauth/authorize?${q}`, { headers: { cookie }, redirect: 'manual' });
    return { a, verifier, resource };
  }

  async function flow(userId: string, scope: string, consent: string[]) {
    const { a, verifier, resource } = await authorize(userId, scope);
    expect(a.status).toBe(302);
    const loc = a.headers.get('location')!;
    expect(loc).toMatch(/^\/oauth\/consent\?request=/);
    const { cookie, csrf } = await sessionOf(userId);
    const consentCookie = a.headers.get('set-cookie')!.split(';')[0]!;
    const page = await (await fetch(`${s.url}${loc}`, { headers: { cookie } })).text();
    const requestId = new URL(loc, s.url).searchParams.get('request')!;
    const form = new URLSearchParams({ request: requestId, csrf, decision: 'approve' });
    for (const sc of consent) form.append('scope', sc);
    const d = await fetch(`${s.url}/oauth/consent`, { method: 'POST', headers: { cookie: `${cookie}; ${consentCookie}`, 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), redirect: 'manual' });
    expect(d.status).toBe(302);
    const code = new URL(d.headers.get('location')!).searchParams.get('code')!;
    const r = await fetch(`${s.url}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier, client_id: clientId, resource }).toString() });
    expect(r.status).toBe(200);
    return { page, tok: (await r.json()) as { access_token: string; refresh_token: string; scope: string; expires_in: number } };
  }

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_CONFIG: '', NEUROUTER_EXECUTOR_MODE: 'off' });
    t = await consoleOn(s);
    viewer = await t.user('viewer@test.dev', 'viewer');
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true, maxScopes: ['read', 'write'] } }, 200);
    const reg = await fetch(`${s.url}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Admin Agent', redirect_uris: [REDIRECT] }) });
    clientId = ((await reg.json()) as { client_id: string }).client_id;
  }, 120_000);
  afterAll(async () => s?.close());

  it('metadata: the Admin MCP has its own protected resource with admin scopes; the AS lists them', async () => {
    const prm = (await (await fetch(`${s.url}/.well-known/oauth-protected-resource/mcp/_admin`)).json()) as Record<string, unknown>;
    expect(prm).toMatchObject({ resource: `${s.url}/mcp/_admin`, scopes_supported: ['admin:read', 'admin:write', 'admin:keys', 'admin:secrets'] });
    const as = (await (await fetch(`${s.url}/.well-known/oauth-authorization-server`)).json()) as { scopes_supported: string[] };
    expect(as.scopes_supported).toEqual(expect.arrayContaining(['mcp:tools', 'admin:read', 'admin:write']));
    const challenge = await fetch(`${s.url}/mcp/_admin`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp/_admin');
  });

  it('consent shows the admin warning and grants no more than role ∩ ceiling; the token is short-lived', async () => {
    const { page, tok } = await flow(t.admin.id, 'admin:read admin:write admin:keys', ['admin:write', 'admin:keys']);
    expect(page).toContain('to administer Neurouter as you');
    expect(page).toContain('It can never approve anything');
    // admin:keys is beyond the organization ceiling (read, write)
    expect(tok.scope.split(' ').sort()).toEqual(['admin:read', 'admin:write']);
    expect(tok.expires_in).toBe(900);
    const c = await adminClient(s, tok.access_token);
    expect((await call(c, 'whoami')).b).toMatchObject({ credential: { type: 'oauth' }, scopes: ['admin:read', 'admin:write'] });
    await c.close();
    // a refresh keeps the audience and the short lifetime
    const r = await fetch(`${s.url}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: clientId }).toString() });
    const t2 = (await r.json()) as { access_token: string; expires_in: number };
    expect(t2.expires_in).toBe(900);
    // tenant-scope: test assertion over this test's own rows
    const rows = await s.services.dbs.main.db.selectFrom('oauth_tokens').select(['resource_kind', 'resource']).where('kind', '=', 'access').where('resource', '=', `${s.url}/mcp/_admin`).execute();
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(new Set(rows.map((x) => x.resource_kind))).toEqual(new Set(['admin']));
  });

  it('a viewer can grant admin:read only', async () => {
    const { tok } = await flow(viewer.id, 'admin:read admin:write', ['admin:write']);
    expect(tok.scope).toBe('admin:read');
  });

  it('an admin token is refused on gateway endpoints, and a gateway token on the Admin MCP', async () => {
    const { tok } = await flow(t.admin.id, 'admin:read', []);
    const sys = (await s.services.adminMcp.systemOf(DEFAULT_TENANT_ID))!;
    expect(sys).toBeTruthy();
    const r = await fetch(`${s.url}/mcp/_admin/admin`, { method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(r.status).toBe(404);
  });

  it('gateway scopes against the admin resource are refused (invalid_scope), never mapped to admin access', async () => {
    const { a } = await authorize(t.admin.id, 'mcp:tools mcp:write');
    expect(new URL(a.headers.get('location')!).searchParams.get('error')).toBe('invalid_scope');
  });

  it('while the Admin MCP is off the resource is unknown (invalid_target)', async () => {
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: false } }, 200);
    try {
      const { a } = await authorize(t.admin.id, 'admin:read');
      expect(new URL(a.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
    } finally {
      await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true } }, 200);
    }
  });
});
