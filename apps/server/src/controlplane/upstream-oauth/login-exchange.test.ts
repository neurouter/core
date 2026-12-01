import { DEFAULT_TENANT_ID, LoginExchangeConfig } from '@neurouter/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { AuditStore } from '../../kernel/audit/store.js';
import { MemoryCoordination } from '../../kernel/coordination/memory.js';
import type { Databases } from '../../kernel/db/index.js';
import { EnvelopeService } from '../../kernel/secrets/envelope.service.js';
import { EnvKeyring } from '../../kernel/secrets/keyring.js';
import { FakeClock } from '../../test/fakes/context.js';
import { createTestDatabases } from '../../test/fakes/test-db.js';
import { exchangeLogin, jwtExpiresIn, LoginRejected, loginCallUrl, readPath } from './login-exchange.js';
import { UpstreamOAuthService } from './upstream-oauth.service.js';

/** A typical GraphQL login: `login(login, password) { token refreshToken }`, `refreshTokens(refreshToken)`. */
const LOGIN = LoginExchangeConfig.parse({
  query: 'mutation ($username: String!, $password: String!) { login(login: $username, password: $password) { token refreshToken } }',
  tokenPath: 'data.login.token',
  refreshTokenPath: 'data.login.refreshToken',
  refresh: { query: 'mutation ($refreshToken: String!) { refreshTokens(refreshToken: $refreshToken) { token refreshToken } }', tokenPath: 'data.refreshTokens.token', refreshTokenPath: 'data.refreshTokens.refreshToken' },
  usernameLabel: 'Login',
});
const jwt = (expSec: number, sub = 'x') => ['e30', Buffer.from(JSON.stringify({ sub, exp: expSec })).toString('base64url'), 'sig'].join('.');

describe('login_exchange upstream sign-in', () => {
  let dbs: Databases;
  let clock: FakeClock;
  let svc: UpstreamOAuthService;
  let calls: Array<{ url: string; headers: Record<string, string>; body: { query?: string; variables?: Record<string, string> } }>;
  let issued: number;

  beforeEach(async () => {
    dbs = await createTestDatabases();
    clock = new FakeClock(1_800_000_000_000);
    calls = [];
    issued = 0;
    const db = dbs.main.db;
    const now = clock.now();
    await db.insertInto('users').values({ id: 'u1', tenant_id: DEFAULT_TENANT_ID, email: 'a@x.test', created_at: now, updated_at: now }).execute();
    await db.insertInto('servers').values({ id: 's1', tenant_id: DEFAULT_TENANT_ID, slug: 'rc', name: 'Staffing API', kind: 'graphql', created_at: now, updated_at: now }).execute();
    await db
      .insertInto('environments')
      .values({ id: 'e1', tenant_id: DEFAULT_TENANT_ID, server_id: 's1', slug: 'next', name: 'Next', kind: 'dev', base_url: 'https://api.test/api/graphql', headers: JSON.stringify({ 'x-client': 'nr' }), auth: JSON.stringify({ type: 'login_exchange', login: LOGIN }), created_at: now, updated_at: now })
      .execute();
    const keyring = new EnvKeyring(new Map([['k1', randomBytes(32)]]), 'k1');
    const store = { record: () => true, canAccept: () => true } as unknown as AuditStore;
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    svc = new UpstreamOAuthService({
      db,
      clock,
      envelope: new EnvelopeService(db, keyring, clock),
      coord: new MemoryCoordination(clock),
      audit: new AuditRecorder(store, clock, { debug: () => {}, warn: () => {} }),
      secrets: async () => null,
      fetch: () => async (url, init) => {
        const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, string> };
        calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body });
        if (body.query.includes('login(')) {
          if (body.variables.password !== 'right') return json({ data: null, errors: [{ message: 'Authentication failed', extensions: { code: 'UNAUTHENTICATED' } }] });
          issued++;
          return json({ data: { login: { token: jwt(clock.now() / 1000 + 900, `t${issued}`), refreshToken: `rt-${issued}` } } });
        }
        if (body.variables.refreshToken === 'revoked') return json({ data: null, errors: [{ message: 'Invalid refresh token', extensions: { code: 'UNAUTHENTICATED' } }] });
        issued++;
        return json({ data: { refreshTokens: { token: jwt(clock.now() / 1000 + 900, `t${issued}`), refreshToken: `rt-${issued}` } } });
      },
      publicUrl: 'https://nr.test',
      pepper: 'p'.repeat(40),
      isMember: async (_t, u) => u === 'u1',
      log: { warn: () => {}, info: () => {} },
    });
  });
  afterEach(async () => {
    await dbs.close();
  });

  it('signs in through the API login call and stores only the tokens', async () => {
    expect(await svc.needsConnection(DEFAULT_TENANT_ID, 'e1', 'u1')).toBe(true);
    expect(await svc.connectMode('e1', { id: 'u1' })).toMatchObject({ kind: 'login', usernameLabel: 'Login', host: 'api.test', server: { name: 'Staffing API' } });
    expect(await svc.login('e1', { id: 'u1' }, { username: 'vlad', password: 'right' })).toEqual({ ok: true });
    expect(calls[0]!.url).toBe('https://api.test/api/graphql');
    expect(calls[0]!.headers['x-client']).toBe('nr');
    // a wildcard in Accept: some GraphQL servers answer 406 to application/json alone
    expect(calls[0]!.headers.accept).toContain('*/*');
    expect(calls[0]!.body.variables).toEqual({ username: 'vlad', password: 'right' });
    const row = await dbs.main.db.selectFrom('upstream_tokens').selectAll().executeTakeFirstOrThrow();
    // encrypted, and the password is stored nowhere
    expect(Buffer.concat([row.access_ciphertext, row.refresh_ciphertext!]).toString('latin1')).not.toMatch(/right|rt-1/);
    expect(Number(row.expires_at)).toBe(clock.now() + 900_000);
    expect(await svc.token(DEFAULT_TENANT_ID, 'e1', 'u1')).toContain('.');
    expect(await svc.needsConnection(DEFAULT_TENANT_ID, 'e1', 'u1')).toBe(false);
  });

  it('shows the API message for wrong credentials and stores nothing', async () => {
    expect(await svc.login('e1', { id: 'u1' }, { username: 'vlad', password: 'wrong' })).toEqual({ ok: false, rejected: 'Authentication failed' });
    expect(await dbs.main.db.selectFrom('upstream_tokens').selectAll().execute()).toHaveLength(0);
  });

  it('refreshes with the refresh call when the JWT is about to expire', async () => {
    await svc.login('e1', { id: 'u1' }, { username: 'vlad', password: 'right' });
    clock.advance(860_000);
    const t = await svc.token(DEFAULT_TENANT_ID, 'e1', 'u1');
    expect(calls[1]!.body.variables).toEqual({ refreshToken: 'rt-1' });
    expect(JSON.parse(Buffer.from(t!.split('.')[1]!, 'base64url').toString()).sub).toBe('t2');
  });

  it('a rejected refresh ends the connection (the user must sign in again)', async () => {
    await svc.login('e1', { id: 'u1' }, { username: 'vlad', password: 'right' });
    const row = await dbs.main.db.selectFrom('upstream_tokens').selectAll().executeTakeFirstOrThrow();
    await svc.save(row.tenant_id, 'e1', 'u1', { access_token: 'old', refresh_token: 'revoked', expires_in: 10 }, null);
    clock.advance(20_000);
    expect(await svc.token(DEFAULT_TENANT_ID, 'e1', 'u1')).toBeNull();
    expect((await dbs.main.db.selectFrom('upstream_tokens').select('status').executeTakeFirstOrThrow()).status).toBe('refresh_failed');
    expect(await svc.needsConnection(DEFAULT_TENANT_ID, 'e1', 'u1')).toBe(true);
  });

  it('markStale forces a refresh on the next call (the API rejected the token)', async () => {
    await svc.login('e1', { id: 'u1' }, { username: 'vlad', password: 'right' });
    await svc.markStale(DEFAULT_TENANT_ID, 'e1', 'u1');
    await svc.token(DEFAULT_TENANT_ID, 'e1', 'u1');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.variables).toEqual({ refreshToken: 'rt-1' });
  });

  it("refuses another tenant's members", async () => {
    await expect(svc.login('e1', { id: 'u2' }, { username: 'vlad', password: 'right' })).rejects.toThrow(/not found/i);
  });
});

describe('login_exchange helpers', () => {
  it('reads dot paths, resolves URLs, and reads JWT exp', () => {
    expect(readPath({ data: { login: { token: 't' } } }, 'data.login.token')).toBe('t');
    expect(readPath({ data: null }, 'data.login.token')).toBeUndefined();
    expect(loginCallUrl('https://a.test/api/graphql', undefined)).toBe('https://a.test/api/graphql');
    expect(loginCallUrl('https://a.test/api/graphql', '/auth/login')).toBe('https://a.test/auth/login');
    expect(jwtExpiresIn(jwt(1_000_100), 1_000_000_000)).toBe(100);
    expect(jwtExpiresIn('opaque-token', 0)).toBeNull();
  });

  it('treats an error list in the payload (HTTP 200, null token) as a refused sign-in', async () => {
    const cfg = LoginExchangeConfig.parse({
      query: 'mutation ($username: String!, $password: String!) { customerAccessTokenCreate(input: { email: $username, password: $password }) { customerAccessToken { accessToken } } }',
      tokenPath: 'data.customerAccessTokenCreate.customerAccessToken.accessToken',
    });
    const answer = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as never;
    const env = { baseUrl: 'https://shop.test/api/graphql', headers: {} };
    const refused = { data: { customerAccessTokenCreate: { customerAccessToken: null, customerUserErrors: [{ code: 'UNIDENTIFIED_CUSTOMER', message: 'Unidentified customer' }] } } };
    await expect(exchangeLogin(answer(refused), env, cfg, { username: 'a@b.test', password: 'x' }, 0)).rejects.toThrow(new LoginRejected('Unidentified customer'));
    const ok = { data: { customerAccessTokenCreate: { customerAccessToken: { accessToken: 'tok' }, customerUserErrors: [] } } };
    await expect(exchangeLogin(answer(ok), env, cfg, { username: 'a@b.test', password: 'x' }, 0)).resolves.toMatchObject({ access_token: 'tok' });
    // no token and no error list: a configuration problem, not the user's password
    await expect(exchangeLogin(answer({ data: { customerAccessTokenCreate: null } }), env, cfg, { username: 'a@b.test', password: 'x' }, 0)).rejects.toThrow(/no token at/);
  });
});
