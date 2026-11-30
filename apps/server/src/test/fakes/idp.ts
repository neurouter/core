import { createHash, randomBytes } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair, type JWK, type JWTPayload } from 'jose';

/**
 * In-process mock of the Google, Microsoft and GitHub endpoints the sign-in providers call (token
 * endpoints, JWKS, GitHub REST API), served through a `fetch` function (pass it as the server's
 * `outboundFetch`, or to a provider). The token endpoints check the PKCE verifier against the challenge
 * of the authorization URL and the redirect URI, like the real ones.
 *
 * Flow in a test: `start` gives the provider's authorization URL → `idp.authorize(url, grant)` returns the
 * `code` the provider would put on the callback → the callback exchanges it here.
 */
export interface Grant {
  /** ID-token claims (Google/Microsoft): merged over defaults (iss, aud, sub, iat, exp, nonce from the URL). */
  claims?: JWTPayload & Record<string, unknown>;
  /** GitHub: `/user` and `/user/emails` bodies. */
  github?: { user: Record<string, unknown>; emails: Array<{ email: string; primary: boolean; verified: boolean }> };
  /** Sign the ID token with a key the JWKS does not publish. */
  foreignKey?: boolean;
}

interface Pending {
  host: 'google' | 'microsoft' | 'github';
  challenge: string;
  redirectUri: string;
  clientId: string;
  nonce: string | null;
  grant: Grant;
}

const b64url = (b: Buffer) => b.toString('base64url');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export interface FakeIdp {
  fetch: typeof fetch;
  authorize(authorizationUrl: string, grant: Grant): string;
  /** Every request the fake answered (method + URL), for assertions. */
  calls: string[];
  /** Token-endpoint form bodies received. */
  tokenRequests: Array<Record<string, string>>;
}

export async function createFakeIdp(): Promise<FakeIdp> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const foreign = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, Pending>();
  const tokens = new Map<string, Grant>();
  const calls: string[] = [];
  const tokenRequests: Array<Record<string, string>> = [];

  const hostOf = (u: URL): Pending['host'] | null => {
    if (u.host === 'accounts.google.com' || u.host === 'oauth2.googleapis.com' || u.host === 'www.googleapis.com') return 'google';
    if (u.host === 'login.microsoftonline.com') return 'microsoft';
    if (u.host === 'github.com' || u.host === 'api.github.com') return 'github';
    return null;
  };

  const authorize = (authorizationUrl: string, grant: Grant): string => {
    const u = new URL(authorizationUrl);
    const host = hostOf(u);
    if (!host) throw new Error(`not a fake-IdP URL: ${u.origin}`);
    const q = u.searchParams;
    if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || !q.get('state')) throw new Error('authorization URL without PKCE S256 or state');
    const code = b64url(randomBytes(16));
    codes.set(code, { host, challenge: q.get('code_challenge')!, redirectUri: q.get('redirect_uri')!, clientId: q.get('client_id')!, nonce: q.get('nonce'), grant });
    return code;
  };

  const idToken = async (p: Pending): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const iss = p.host === 'google' ? 'https://accounts.google.com' : `https://login.microsoftonline.com/${String(p.grant.claims?.tid ?? '')}/v2.0`;
    const claims: JWTPayload = { iss, aud: p.clientId, sub: 'sub-1', iat: now, exp: now + 600, ...(p.nonce ? { nonce: p.nonce } : {}), ...p.grant.claims };
    return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'JWT' }).sign(p.grant.foreignKey ? foreign.privateKey : privateKey);
  };

  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push(`${method} ${u.origin}${u.pathname}`);
    const host = hostOf(u);
    if (!host) return json({ error: 'unknown host' }, 404);
    // JWKS (Google certs, Microsoft discovery keys)
    if (u.pathname === '/oauth2/v3/certs' || u.pathname.endsWith('/discovery/v2.0/keys')) return json({ keys: [jwk] });
    const isToken = (host === 'google' && u.pathname === '/token') || (host === 'microsoft' && u.pathname.endsWith('/oauth2/v2.0/token')) || (host === 'github' && u.pathname === '/login/oauth/access_token');
    if (isToken && method === 'POST') {
      const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      tokenRequests.push(form);
      const p = codes.get(form.code ?? '');
      codes.delete(form.code ?? '');
      if (!p || p.host !== host) return json({ error: 'invalid_grant' }, 400);
      const challenge = b64url(createHash('sha256').update(form.code_verifier ?? '').digest());
      if (challenge !== p.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
      if (form.redirect_uri !== p.redirectUri || form.client_id !== p.clientId || !form.client_secret) return json({ error: 'invalid_client' }, 400);
      if (host === 'github') {
        const at = `gho_${b64url(randomBytes(12))}`;
        tokens.set(at, p.grant);
        return json({ access_token: at, token_type: 'bearer', scope: 'read:user,user:email' });
      }
      return json({ access_token: 'at', token_type: 'Bearer', id_token: await idToken(p) });
    }
    if (host === 'github' && u.host === 'api.github.com') {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      const g = tokens.get(auth.replace(/^Bearer /, ''));
      if (!g?.github) return json({ message: 'Bad credentials' }, 401);
      if (u.pathname === '/user') return json(g.github.user);
      if (u.pathname === '/user/emails') return json(g.github.emails);
    }
    return json({ error: 'not found' }, 404);
  };

  return { fetch: handler as typeof fetch, authorize, calls, tokenRequests };
}
