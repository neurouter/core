import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { bootServer } from '../../test/fakes/server.js';
import { sha256 } from '../../kernel/lib/crypto.js';

// Behind https the cookies get the `__Host-` prefix, and a browser silently drops a `__Host-` cookie unless it is
// Secure, has Path=/ and no Domain (RFC 6265bis §4.1.3.2). Tests that pass cookies by hand never notice, so this
// suite checks every Set-Cookie the OAuth pages send against those rules, as a browser would.
const PUBLIC = 'https://neurouter.example';
const REDIRECT = 'http://127.0.0.1:33418/callback';
const b64url = (b: Buffer) => b.toString('base64url');

/** Why a browser would refuse this Set-Cookie header, or null if it would store it. */
function browserRejects(header: string): string | null {
  const [pair, ...attrs] = header.split(';').map((x) => x.trim());
  const name = pair!.slice(0, pair!.indexOf('='));
  const attr = (k: string) => attrs.find((a) => a.toLowerCase().startsWith(k.toLowerCase()));
  if (name.startsWith('__Host-') || name.startsWith('__Secure-')) {
    if (!attr('Secure')) return `${name} without Secure`;
  }
  if (name.startsWith('__Host-')) {
    if (attr('Domain')) return `${name} with Domain`;
    if (attr('Path=')?.slice(5) !== '/') return `${name} with ${attr('Path=') ?? 'no Path'} (must be Path=/)`;
  }
  return null;
}

describe('cookies behind https satisfy the browser prefix rules', () => {
  let s: RunningServer;
  let cookie: string;
  let clientId: string;

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_EXECUTOR_MODE: 'off', PUBLIC_URL: PUBLIC });
    expect(s.config.cookieNames.consent).toBe('__Host-neurouter_consent');
    const admin = await s.services.users.ensureBootstrapAdmin();
    const token = b64url(randomBytes(32));
    const now = Date.now();
    await s.services.dbs.main.db.insertInto('web_sessions').values({ id_hash: sha256(token), user_id: admin.id, csrf_token: b64url(randomBytes(24)), created_at: now, expires_at: now + 3_600_000, last_seen_at: now, ip: null, user_agent: null, id_token_hint: null }).execute();
    cookie = `${s.config.cookieNames.session}=${token}`;
    const reg = await fetch(`${s.url}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Prefix Test Client', redirect_uris: [REDIRECT] }) });
    clientId = ((await reg.json()) as { client_id: string }).client_id;
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it('the rule check itself refuses what browsers refuse', () => {
    expect(browserRejects('__Host-x=1; Path=/oauth; HttpOnly; Secure')).toMatch(/must be Path=\//);
    expect(browserRejects('__Host-x=1; Path=/; HttpOnly')).toMatch(/without Secure/);
    expect(browserRejects('__Host-x=1; Path=/; Secure; Domain=example.com')).toMatch(/with Domain/);
    expect(browserRejects('__Host-x=1; Path=/; HttpOnly; Secure; SameSite=Lax')).toBeNull();
    expect(browserRejects('plain=1; Path=/oauth/customer; HttpOnly; Secure')).toBeNull();
  });

  it('the consent cookie set by /oauth/authorize, and the one clearing it after the decision', async () => {
    const challenge = b64url(createHash('sha256').update(b64url(randomBytes(48))).digest());
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource: `${PUBLIC}/mcp/petstore/dev`, scope: 'mcp:tools', state: 'st' });
    const a = await fetch(`${s.url}/oauth/authorize?${q}`, { headers: { cookie }, redirect: 'manual' });
    expect(a.headers.get('location')).toMatch(/^\/oauth\/consent\?request=/);
    const set = a.headers.getSetCookie();
    expect(set.some((c) => c.startsWith('__Host-neurouter_consent='))).toBe(true);
    for (const c of set) expect(browserRejects(c), c).toBeNull();

    const requestId = new URL(a.headers.get('location')!, PUBLIC).searchParams.get('request')!;
    const consent = set.find((c) => c.startsWith('__Host-neurouter_consent='))!.split(';')[0]!;
    const page = await (await fetch(`${s.url}/oauth/consent?request=${requestId}`, { headers: { cookie: `${cookie}; ${consent}` } })).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1];
    expect(csrf).toBeTruthy();
    const d = await fetch(`${s.url}/oauth/consent`, { method: 'POST', redirect: 'manual', headers: { cookie: `${cookie}; ${consent}`, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, body: new URLSearchParams({ request: requestId, decision: 'approve', csrf: csrf!, scope: 'mcp:tools' }).toString() });
    expect(d.headers.get('location')).toMatch(/^http:\/\/127\.0\.0\.1:33418\/callback\?code=/);
    const cleared = d.headers.getSetCookie();
    expect(cleared.some((c) => c.startsWith('__Host-neurouter_consent=;'))).toBe(true);
    for (const c of cleared) expect(browserRejects(c), c).toBeNull();
  });
});
