import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSchema, graphql } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer } from '../fakes/server.js';
import { sha256 } from '../../kernel/lib/crypto.js';

const SDL = `type User { id: ID! name: String! }
type Account { token: String refreshToken: String user: User }
type Query { "Current user" me: User }
type Mutation {
  "Sign in" login(login: String!, password: String!): Account
  "New tokens" refreshTokens(refreshToken: String!): Account
}`;
const REDIRECT = 'http://127.0.0.1:33419/callback';
const b64url = (b: Buffer) => b.toString('base64url');
type Json = Record<string, any>;

/**
 * Customer access (0.6.0) end to end: a SaaS publishes one MCP endpoint; its customers connect with the API's
 * own sign-in (no Neurouter account), each as themselves; the organization lists, signs out and blocks them;
 * switching the environment back to members ends customer access.
 */
describe('customer access (login_exchange, access: customers)', () => {
  let s: RunningServer;
  let api: Server;
  let clientId: string;
  let envId: string;
  // fake API: JWT-shaped tokens whose `sub` is the account (case-insensitive login), `me` needs a valid token
  const tokens = new Map<string, string>();
  const calls: Array<{ op: string; password?: boolean }> = [];
  let n = 0;
  const issue = (account: string) => {
    n++;
    const t = ['e30', Buffer.from(JSON.stringify({ sub: `u-${account}`, n })).toString('base64url'), 'sig'].join('.');
    tokens.set(t, account);
    return { token: t, refreshToken: `rt-${n}`, user: { id: `u-${account}`, name: account } };
  };
  const schema = buildSchema(SDL);
  const unauth = () => Object.assign(new Error('Authentication required'), { extensions: { code: 'UNAUTHENTICATED' } });
  const mcpUrl = () => `${s.url}/mcp/helpdesk/live`;

  beforeAll(async () => {
    api = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const { query, variables } = JSON.parse(body || '{}') as { query: string; variables?: Json };
      const user = tokens.get(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
      calls.push({ op: /\{\s*(\w+)/.exec(query)?.[1] ?? '?', ...(variables?.password ? { password: true } : {}) });
      const root = {
        me: () => {
          if (!user) throw unauth();
          return { id: `u-${user}`, name: user };
        },
        login: ({ login, password }: { login: string; password: string }) => {
          if (password !== 'right-password') throw Object.assign(new Error('Authentication failed'), { extensions: { code: 'UNAUTHENTICATED' } });
          return issue(login.toLowerCase());
        },
        refreshTokens: () => {
          throw unauth();
        },
      };
      const out = await graphql({ schema, source: query, variableValues: variables, rootValue: root });
      const json: Json = JSON.parse(JSON.stringify(out));
      if (out.errors) json.errors = out.errors.map((e) => ({ message: e.message, extensions: (e.originalError as { extensions?: unknown } | undefined)?.extensions ?? e.extensions }));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(json));
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    const port = (api.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'nr-customers-'));
    writeFileSync(join(dir, 'schema.graphql'), SDL);
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      `version: 1
servers:
  - slug: helpdesk
    name: Helpdesk
    spec: { path: ${join(dir, 'schema.graphql')}, graphql: { endpointPath: /api/graphql } }
    exposure: { mode: tools, discovery: auto }
    environments:
      - slug: live
        kind: prod
        baseUrl: http://127.0.0.1:${port}/api/graphql
        allowHttp: true
        codeMode: false
        auth:
          type: login_exchange
          access: customers
          login_exchange:
            query: "mutation ($username: String!, $password: String!) { login(login: $username, password: $password) { token refreshToken } }"
            tokenPath: data.login.token
            refreshTokenPath: data.login.refreshToken
            usernameLabel: Login
      - slug: team
        kind: dev
        baseUrl: http://127.0.0.1:${port}/api/graphql
        allowHttp: true
        codeMode: false
        auth:
          type: login_exchange
          login_exchange:
            query: "mutation ($username: String!, $password: String!) { login(login: $username, password: $password) { token refreshToken } }"
            tokenPath: data.login.token
`,
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true', NEUROUTER_EXECUTOR_MODE: 'off' });
    const reg = await fetch(`${s.url}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Customer Agent', redirect_uris: [REDIRECT] }) });
    clientId = ((await reg.json()) as { client_id: string }).client_id;
    envId = (await s.services.dbs.main.db.selectFrom('environments').select('id').where('slug', '=', 'live').executeTakeFirstOrThrow()).id;
  }, 90_000);
  afterAll(async () => {
    await s?.close();
    api?.close();
  });

  /** authorize (no Neurouter session) → the customer page; returns what the browser holds. */
  async function start(resource = mcpUrl()) {
    const verifier = b64url(randomBytes(48));
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource, scope: 'mcp:tools', state: 'st' });
    const a = await fetch(`${s.url}/oauth/authorize?${q}`, { redirect: 'manual' });
    return { a, verifier, resource, cookie: a.headers.get('set-cookie')?.split(';')[0] ?? '', location: a.headers.get('location') ?? '' };
  }

  async function signIn(login: string, password = 'right-password'): Promise<{ status: number; html: string; access?: string }> {
    const st = await start();
    expect(st.a.status).toBe(302);
    expect(st.location).toMatch(/^\/oauth\/customer\?request=/);
    const page = await fetch(`${s.url}${st.location}`, { headers: { cookie: st.cookie } });
    const html = await page.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const request = new URL(st.location, s.url).searchParams.get('request')!;
    const form = new URLSearchParams({ request, csrf, decision: 'approve', username: login, password, scope: 'mcp:tools' });
    const d = await fetch(`${s.url}/oauth/customer`, { method: 'POST', headers: { cookie: st.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), redirect: 'manual' });
    if (d.status !== 302) return { status: d.status, html: await d.text() };
    const back = new URL(d.headers.get('location')!);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    const t = await fetch(`${s.url}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: st.verifier, client_id: clientId, resource: st.resource }).toString() });
    expect(t.status).toBe(200);
    return { status: 302, html: '', access: ((await t.json()) as { access_token: string }).access_token };
  }

  const me = async (token: string) => {
    const c = rawMcp(mcpUrl(), token);
    await c.initialize();
    const r = await c.call('me');
    return { r, text: JSON.stringify(r) };
  };

  it('authorize needs no Neurouter session: the API sign-in page, with the client named and a CSP for the redirect', async () => {
    const st = await start();
    expect(st.a.status).toBe(302);
    expect(st.location).toMatch(/^\/oauth\/customer\?request=/);
    const page = await fetch(`${s.url}${st.location}`, { headers: { cookie: st.cookie } });
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('Sign in to Helpdesk');
    expect(html).toContain('<strong>Customer Agent</strong> wants to use Helpdesk as you');
    expect(html).toContain('>Login<input');
    expect(page.headers.get('content-security-policy')).toContain("form-action 'self' http://127.0.0.1:33419;");
    // without the browser-binding cookie the request can't be used
    expect((await fetch(`${s.url}${st.location}`)).status).toBe(403);
  });

  it('a wrong password shows the API message and keeps the request; the password reaches only the login call', async () => {
    const r = await signIn('alice', 'wrong');
    expect(r.status).toBe(400);
    expect(r.html).toContain('Sign-in failed: Authentication failed');
    expect(calls.filter((c) => c.password).every((c) => c.op === 'login')).toBe(true);
  });

  it('customers connect as themselves: alice and bob each get their own account', async () => {
    const alice = await signIn('alice');
    const bob = await signIn('bob');
    expect((await me(alice.access!)).text).toContain('u-alice');
    expect((await me(bob.access!)).text).toContain('u-bob');
    // the same account signing in again (another client, other case) is the same customer: keyed by the token's sub
    const again = await signIn('ALICE');
    expect((await me(again.access!)).text).toContain('u-alice');
    const rows = await s.services.customers.list((await s.services.dbs.main.db.selectFrom('environments').select('tenant_id').where('id', '=', envId).executeTakeFirstOrThrow()).tenant_id, envId);
    expect(rows.map((r) => [r.label, r.connections]).sort()).toEqual([
      ['ALICE', 2],
      ['bob', 1],
    ]);
    // customers have no membership: they can never open the console
    const ids = rows.map((r) => r.userId);
    expect(await s.services.dbs.main.db.selectFrom('memberships').select('user_id').where('user_id', 'in', ids).execute()).toEqual([]);
  });

  it("an expired API sign-in asks the customer to sign in again on the customer page, which renews it for the same MCP token", async () => {
    const carol = await signIn('carol');
    for (const [t, u] of tokens) if (u === 'carol') tokens.delete(t); // the API revokes carol's tokens
    const first = await me(carol.access!);
    expect(first.text).toContain(`/oauth/customer/${envId}/connect`);
    const get = await fetch(`${s.url}/oauth/customer/${envId}/connect`);
    const csrfCookie = get.headers.get('set-cookie')!.split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(await get.text())![1]!;
    const post = (login: string) => fetch(`${s.url}/oauth/customer/${envId}/connect`, { method: 'POST', headers: { cookie: csrfCookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, username: login, password: 'right-password' }).toString() });
    const ok = await post('carol');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('signed in to Helpdesk again');
    expect((await me(carol.access!)).text).toContain('u-carol');
    // that page never creates a customer: connecting starts in the AI client
    const stranger = await post('dave');
    expect(stranger.status).toBe(400);
    expect(await stranger.text()).toContain('Connect from your AI agent first');
  });

  it('a client that supports URL elicitation is asked to open the sign-in page (-32042), bound to that customer', async () => {
    const gina = await signIn('gina');
    await signIn('hank');
    for (const [t, u] of tokens) if (u === 'gina') tokens.delete(t);
    // without the capability: the tool error carries the link (unchanged)
    expect((await me(gina.access!)).text).toContain(`/oauth/customer/${envId}/connect`);
    const c = rawMcp(mcpUrl(), gina.access!);
    await c.initialize({ elicitation: { url: {} } });
    const r = (await c.call('me')) as Json;
    expect(r.error?.code).toBe(-32042);
    const el = r.error.data.elicitations[0];
    expect(el).toMatchObject({ mode: 'url' });
    expect(typeof el.elicitationId).toBe('string');
    expect(el.message).toContain('Sign in to Helpdesk');
    const url = new URL(el.url);
    expect(url.pathname).toBe(`/oauth/customer/${envId}/connect`);
    const ginaId = url.searchParams.get('for');
    expect(ginaId).toBeTruthy();
    // the page only renews gina's sign-in: another customer's account is refused
    const get = await fetch(el.url);
    const csrfCookie = get.headers.get('set-cookie')!.split(';')[0]!;
    const html = await get.text();
    expect(html).toContain(`name="for" value="${ginaId}"`);
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const post = (login: string) => fetch(`${s.url}/oauth/customer/${envId}/connect`, { method: 'POST', headers: { cookie: csrfCookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, for: ginaId!, username: login, password: 'right-password' }).toString() });
    const wrong = await post('hank');
    expect(await wrong.text()).toContain('different account than the one your AI agent uses');
    expect((await post('gina')).status).toBe(200);
    // the client retries: the same call now works
    expect(JSON.stringify(await c.call('me'))).toContain('u-gina');
  });

  it('blocking a customer ends their connections and refuses their sign-in; unblocking lets them connect again', async () => {
    const tenantId = (await s.services.dbs.main.db.selectFrom('environments').select('tenant_id').where('id', '=', envId).executeTakeFirstOrThrow()).tenant_id;
    const erin = await signIn('erin');
    const row = (await s.services.customers.list(tenantId, envId)).find((r) => r.label === 'erin')!;
    await s.services.customers.setBlocked(tenantId, envId, row.id, true, null);
    const c = await fetch(mcpUrl(), { method: 'POST', headers: { authorization: `Bearer ${erin.access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(c.status).toBe(401);
    const refused = await signIn('erin');
    expect(refused.status).toBe(400);
    expect(refused.html).toContain('turned off by its owner');
    await s.services.customers.setBlocked(tenantId, envId, row.id, false, null);
    expect((await me((await signIn('erin')).access!)).text).toContain('u-erin');
  });

  it('a members-only environment keeps the Neurouter sign-in', async () => {
    const st = await start(`${s.url}/mcp/helpdesk/team`);
    expect(st.location).toMatch(/^\/auth\/login\?returnTo=/);
  });

  it('members: consent no longer forces the API sign-in; it offers it, and a link for another account is refused', async () => {
    const db = s.services.dbs.main.db;
    const admin = await s.services.users.ensureBootstrapAdmin();
    const token = b64url(randomBytes(32));
    const csrf = b64url(randomBytes(24));
    const now = Date.now();
    await db.insertInto('web_sessions').values({ id_hash: sha256(token), user_id: admin.id, csrf_token: csrf, created_at: now, expires_at: now + 3_600_000, last_seen_at: now, ip: null, user_agent: null, id_token_hint: null }).execute();
    const cookie = `${s.config.cookieNames.session}=${token}`;
    const verifier = b64url(randomBytes(48));
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource: `${s.url}/mcp/helpdesk/team`, scope: 'mcp:tools' });
    const a = await fetch(`${s.url}/oauth/authorize?${q}`, { headers: { cookie }, redirect: 'manual' });
    const loc = a.headers.get('location')!;
    expect(loc).toMatch(/^\/oauth\/consent\?request=/);
    const page = await fetch(`${s.url}${loc}`, { headers: { cookie }, redirect: 'manual' });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Allow <strong>Customer Agent</strong>');
    expect(html).toContain('Your agent will ask for it the first time it needs Helpdesk');
    const teamId = (await db.selectFrom('environments').select('id').where('slug', '=', 'team').executeTakeFirstOrThrow()).id;
    const other = await fetch(`${s.url}/oauth/upstream/${teamId}/connect?for=someone-else`, { headers: { cookie }, redirect: 'manual' });
    expect(other.status).toBe(403);
    expect(await other.text()).toContain('for another Neurouter account');
    const mine = await fetch(`${s.url}/oauth/upstream/${teamId}/connect?for=${admin.id}`, { headers: { cookie }, redirect: 'manual' });
    expect(mine.status).toBe(200);
    expect(await mine.text()).toContain('Sign in to Helpdesk');
  });

  it("the console's connect config: the setup page link, and who may connect", async () => {
    const db = s.services.dbs.main.db;
    const admin = await s.services.users.ensureBootstrapAdmin();
    const token = b64url(randomBytes(32));
    const now = Date.now();
    await db.insertInto('web_sessions').values({ id_hash: sha256(token), user_id: admin.id, csrf_token: b64url(randomBytes(24)), created_at: now, expires_at: now + 3_600_000, last_seen_at: now, ip: null, user_agent: null, id_token_hint: null }).execute();
    const cookie = `${s.config.cookieNames.session}=${token}`;
    const envs = await db.selectFrom('environments').innerJoin('servers', 'servers.id', 'environments.server_id').select(['environments.id', 'environments.slug', 'servers.id as server_id']).where('servers.slug', '=', 'helpdesk').execute();
    for (const [slug, access] of [['live', 'customers'], ['team', 'members']] as const) {
      const e = envs.find((x) => x.slug === slug)!;
      const r = await fetch(`${s.url}/api/servers/${e.server_id}/connect?environmentId=${e.id}`, { headers: { cookie } });
      expect(r.status).toBe(200);
      const conn = (await r.json()) as { access: string; setupPageUrl: string; mcpUrl: string };
      expect(conn.access).toBe(access);
      expect(conn.setupPageUrl).toBe(conn.mcpUrl);
      // the link is the public setup page
      expect((await fetch(conn.setupPageUrl, { headers: { accept: 'text/html' } })).status).toBe(200);
    }
  });

  it('the MCP URL opened in a browser is a public setup page; MCP clients still get the OAuth challenge', async () => {
    const browser = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
    const page = await fetch(mcpUrl(), { headers: browser });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Use Helpdesk from your AI agent');
    expect(html).toContain(`claude mcp add --transport http helpdesk ${mcpUrl()}`);
    expect(html).toContain('sign in with your Helpdesk account');
    const csp = page.headers.get('content-security-policy')!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(csp).toContain("default-src 'none'");
    // members-only: the Neurouter sign-in, then the API's when first needed
    const team = await (await fetch(`${s.url}/mcp/helpdesk/team`, { headers: browser })).text();
    expect(team).toContain('This service is for members of');
    expect(team).toContain('later with your Helpdesk account when the agent first needs it');
    // unknown service: a plain 404 page
    expect((await fetch(`${s.url}/mcp/helpdesk/nope`, { headers: browser })).status).toBe(404);
    // an MCP client (event stream, or any credential) is unchanged
    const sse = await fetch(mcpUrl(), { headers: { accept: 'text/event-stream' } });
    expect(sse.status).toBe(401);
    expect(sse.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('switching the environment to members ends customer access (existing MCP tokens are refused)', async () => {
    const frank = await signIn('frank');
    expect((await me(frank.access!)).text).toContain('u-frank');
    const db = s.services.dbs.main.db;
    const e = await db.selectFrom('environments').select('auth').where('id', '=', envId).executeTakeFirstOrThrow();
    await db.updateTable('environments').set({ auth: JSON.stringify({ ...JSON.parse(e.auth), access: 'members' }) }).where('id', '=', envId).execute();
    s.services.runtime.invalidate();
    const c = await fetch(mcpUrl(), { method: 'POST', headers: { authorization: `Bearer ${frank.access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(c.status).toBe(401);
    expect(await c.text()).toContain('no longer open to customers');
    // and a new authorization goes to the Neurouter sign-in
    expect((await start()).location).toMatch(/^\/auth\/login\?returnTo=/);
  });
});
