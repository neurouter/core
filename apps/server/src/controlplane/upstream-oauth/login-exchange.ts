import { GRAPHQL_ACCEPT } from '@neurouter/compiler';
import type { LoginExchangeConfig } from '@neurouter/shared';
import type { FetchLike } from '../../kernel/lib/net/safe-fetch.js';

/** Tokens obtained by a `login_exchange` sign-in or refresh (same shape the broker stores). */
export interface ExchangedTokens {
  access_token: string;
  refresh_token?: string;
  /** Seconds. */
  expires_in?: number;
}

/** A sign-in the API refused (wrong password, locked account …): shown to the user, never retried. */
export class LoginRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoginRejected';
  }
}

/** Reads a dot path (`data.login.token`) from a JSON value. */
export function readPath(v: unknown, path: string): unknown {
  let cur: unknown = v;
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** Seconds until a JWT's `exp`, without verifying it (only to schedule the refresh); null for non-JWTs. */
export function jwtExpiresIn(token: string, nowMs: number): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? Math.max(0, Math.floor(payload.exp - nowMs / 1000)) : null;
  } catch {
    return null;
  }
}

/** The login (or refresh) URL: absolute, or a path on the base URL's origin; default the base URL itself. */
export function loginCallUrl(baseUrl: string, url: string | undefined): string {
  if (!url) return baseUrl;
  if (/^https?:\/\//.test(url)) return url;
  return new URL(baseUrl).origin + url;
}

/** First error message of a GraphQL or JSON error body, for the user (clipped). */
function errorMessage(body: unknown, status: number): string {
  const b = body as { errors?: Array<{ message?: unknown }>; error_description?: unknown; error?: unknown; message?: unknown } | null;
  const m = b?.errors?.find((e) => typeof e.message === 'string')?.message ?? b?.error_description ?? b?.message ?? (typeof b?.error === 'string' ? b.error : null);
  return (typeof m === 'string' && m.trim() ? m.trim() : `the API answered ${status}`).slice(0, 200);
}

/**
 * A sign-in refused inside the payload (HTTP 200, no GraphQL `errors`, a null token and an `errors` /
 * `userErrors` / `customerUserErrors` list next to it): Saleor, Shopify and most Relay-style APIs.
 */
function payloadErrorMessage(body: unknown): string | null {
  const data = (body as { data?: unknown } | null)?.data;
  const seen: unknown[] = [];
  const visit = (v: unknown, depth: number): string | null => {
    if (!v || typeof v !== 'object' || depth > 3 || seen.includes(v)) return null;
    seen.push(v);
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (/errors$/i.test(k) && Array.isArray(x)) {
        const m = x.map((e) => (e as { message?: unknown } | null)?.message).find((m) => typeof m === 'string' && m.trim());
        if (typeof m === 'string') return m.trim().slice(0, 200);
      }
    }
    for (const x of Object.values(v as Record<string, unknown>)) {
      const m = Array.isArray(x) ? null : visit(x, depth + 1);
      if (m) return m;
    }
    return null;
  };
  return visit(data, 0);
}

function tokensFrom(body: unknown, paths: { tokenPath: string; refreshTokenPath?: string | undefined; expiresInPath?: string | undefined }, nowMs: number): ExchangedTokens | null {
  const token = readPath(body, paths.tokenPath);
  if (typeof token !== 'string' || !token) return null;
  const refresh = paths.refreshTokenPath ? readPath(body, paths.refreshTokenPath) : undefined;
  const exp = paths.expiresInPath ? Number(readPath(body, paths.expiresInPath)) : NaN;
  const expiresIn = Number.isFinite(exp) && exp > 0 ? exp : jwtExpiresIn(token, nowMs);
  return { access_token: token, ...(typeof refresh === 'string' && refresh ? { refresh_token: refresh } : {}), ...(expiresIn !== null ? { expires_in: expiresIn } : {}) };
}

/** Same Accept as tool calls: some servers answer 406 to an Accept list without a wildcard. */
const JSON_ACCEPT = 'application/json, */*;q=0.8';

async function post(fetch: FetchLike, url: string, headers: Record<string, string>, body: unknown, kind: LoginExchangeConfig['kind']): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, { method: 'POST', headers: { accept: kind === 'graphql' ? GRAPHQL_ACCEPT : JSON_ACCEPT, ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

/**
 * Signs the user in with the API's own login call. Throws {@link LoginRejected} when the API refuses the
 * credentials (its message is safe to show), and a plain Error for transport or configuration problems.
 * The password is sent once and never kept.
 */
export async function exchangeLogin(
  fetch: FetchLike,
  env: { baseUrl: string; headers: Record<string, string> },
  c: LoginExchangeConfig,
  creds: { username: string; password: string },
  nowMs: number,
): Promise<ExchangedTokens> {
  const url = loginCallUrl(env.baseUrl, c.url);
  const body = c.kind === 'graphql' ? { query: c.query, variables: { username: creds.username, password: creds.password } } : { [c.usernameField]: creds.username, [c.passwordField]: creds.password };
  const { status, json } = await post(fetch, url, env.headers, body, c.kind);
  const t = status >= 200 && status < 300 ? tokensFrom(json, c, nowMs) : null;
  if (t) return t;
  if (status === 400 || status === 401 || status === 403 || (status >= 200 && status < 300 && (json as { errors?: unknown[] } | null)?.errors?.length)) throw new LoginRejected(errorMessage(json, status));
  const refused = status >= 200 && status < 300 ? payloadErrorMessage(json) : null;
  if (refused) throw new LoginRejected(refused);
  throw new Error(status >= 200 && status < 300 ? `the login response has no token at ${c.tokenPath}` : `the login call answered ${status}`);
}

/** Exchanges a refresh token. Throws {@link LoginRejected} when the API refuses it (the user must sign in again). */
export async function exchangeRefresh(fetch: FetchLike, env: { baseUrl: string; headers: Record<string, string> }, c: LoginExchangeConfig, refreshToken: string, nowMs: number): Promise<ExchangedTokens> {
  const r = c.refresh;
  if (!r) throw new LoginRejected('this API has no refresh call configured');
  const url = loginCallUrl(env.baseUrl, r.url ?? c.url);
  const body = c.kind === 'graphql' ? { query: r.query, variables: { refreshToken } } : { [r.refreshTokenField]: refreshToken };
  const { status, json } = await post(fetch, url, env.headers, body, c.kind);
  const t = status >= 200 && status < 300 ? tokensFrom(json, r, nowMs) : null;
  if (t) return t;
  if (status === 400 || status === 401 || status === 403 || (status >= 200 && status < 300 && (json as { errors?: unknown[] } | null)?.errors?.length)) throw new LoginRejected(errorMessage(json, status));
  const refused = status >= 200 && status < 300 ? payloadErrorMessage(json) : null;
  if (refused) throw new LoginRejected(refused);
  throw new Error(`the refresh call answered ${status}`);
}
