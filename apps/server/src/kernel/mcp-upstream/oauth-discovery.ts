/**
 * OAuth discovery for upstream MCP servers (MCP 2026-07-28 basic/authorization and
 * basic/authorization/authorization-server-discovery; 2025-03-26 basic/authorization for older servers):
 *
 * 1. Protected resource metadata (RFC 9728): the `resource_metadata` URL of the 401 challenge, else the
 *    path-inserted well-known URL, else the root one. Its `resource` must name the MCP endpoint (same origin, the
 *    endpoint's path under it) and it must list `authorization_servers`.
 * 2. Authorization server metadata (RFC 8414 / OpenID Connect discovery), in the specification's probing order;
 *    the metadata `issuer` must be identical to the issuer the URL was built from, and
 *    `code_challenge_methods_supported` must list `S256` (absent = refuse).
 * 3. Servers on protocol 2025-03-26 (no protected resource metadata): the authorization base URL is the MCP URL
 *    without its path; `/.well-known/oauth-authorization-server` there, else the default `/authorize`, `/token`
 *    and `/register` endpoints.
 *
 * Every fetch is the caller's (safe-fetch with the environment's network policy); authorization server URLs must be
 * https.
 */
import type { FetchLike } from '../lib/net/safe-fetch.js';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export class OAuthDiscoveryError extends Error {
  constructor(message: string, readonly code: 'no_metadata' | 'resource_mismatch' | 'issuer_mismatch' | 'pkce_unsupported' | 'insecure' | 'fetch_failed' | 'invalid') {
    super(message);
    this.name = 'OAuthDiscoveryError';
  }
}

/* ------------------------------------------------------------------ WWW-Authenticate */

export interface AuthChallenge {
  scheme: string;
  params: Record<string, string>;
}

/** Parses a `WWW-Authenticate` header (RFC 9110 §11.6.1): challenges with auth-params, quoted strings unescaped. */
export function parseWwwAuthenticate(header: string | null | undefined): AuthChallenge[] {
  if (!header) return [];
  const out: AuthChallenge[] = [];
  const SCHEME = /[\s,]*([!#$%&'*+.^_`|~0-9A-Za-z-]+)/y;
  const PARAM = /[\s,]*([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s,"]*)/y;
  let pos = 0;
  while (pos < header.length) {
    SCHEME.lastIndex = pos;
    const m = SCHEME.exec(header);
    if (!m) break;
    pos = SCHEME.lastIndex;
    const ch: AuthChallenge = { scheme: m[1]!.toLowerCase(), params: {} };
    out.push(ch);
    for (;;) {
      PARAM.lastIndex = pos;
      const p = PARAM.exec(header);
      if (!p) break;
      pos = PARAM.lastIndex;
      const raw = p[2]!;
      ch.params[p[1]!.toLowerCase()] = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, '$1') : raw;
    }
    // skip a token68 or anything unparseable up to the next comma
    const rest = /^[^,]*/.exec(header.slice(pos))![0];
    if (rest.trim()) pos += rest.length;
  }
  return out;
}

/** The Bearer challenge's `resource_metadata`, `scope` and `error` (lower-cased names). */
export function bearerChallenge(header: string | null | undefined): { resourceMetadata?: string; scope?: string; error?: string; errorDescription?: string } | null {
  const c = parseWwwAuthenticate(header).find((x) => x.scheme === 'bearer');
  if (!c) return null;
  return {
    ...(c.params.resource_metadata ? { resourceMetadata: c.params.resource_metadata } : {}),
    ...(c.params.scope ? { scope: c.params.scope } : {}),
    ...(c.params.error ? { error: c.params.error } : {}),
    ...(c.params.error_description ? { errorDescription: c.params.error_description } : {}),
  };
}

/* ------------------------------------------------------------------ canonical resource (RFC 8707, MCP 2026-07-28) */

/** Lower-case scheme and host, no fragment, no trailing slash unless the path is `/`. */
export function canonicalResource(url: string): string {
  const u = new URL(url);
  u.hash = '';
  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
  return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${path}${u.search}`;
}

/** RFC 9728 §3.3: the metadata's resource names the endpoint (same origin; the endpoint path at or under it). */
export function resourceCovers(resource: string, endpoint: string): boolean {
  let r: URL;
  let e: URL;
  try {
    r = new URL(resource);
    e = new URL(endpoint);
  } catch {
    return false;
  }
  if (r.origin.toLowerCase() !== e.origin.toLowerCase()) return false;
  const rp = r.pathname.replace(/\/+$/, '');
  const ep = e.pathname.replace(/\/+$/, '');
  return rp === '' || ep === rp || ep.startsWith(`${rp}/`);
}

/* ------------------------------------------------------------------ fetching */

/** Metadata, registration and token responses are small: a body past this is refused unread. */
export const OAUTH_MAX_BODY_BYTES = 1024 * 1024;
/** Deadline of one request to a protected resource or an authorization server. */
export const OAUTH_TIMEOUT_MS = 15_000;

/**
 * Reads a JSON body of at most `max` bytes (the rest is never buffered); null when it is larger, not JSON, or the
 * stream fails.
 */
export async function readJsonLimited(res: Response, max = OAUTH_MAX_BODY_BYTES): Promise<unknown> {
  if (!res.body) return null;
  const len = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(len) && len > max) {
    await res.body.cancel().catch(() => {});
    return null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

async function getJson(fetch: FetchLike, url: string, headers: Record<string, string> = {}): Promise<{ status: number; json: Json | null }> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'GET', headers: { accept: 'application/json', ...headers }, redirect: 'manual', signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
  } catch (e) {
    throw new OAuthDiscoveryError(`could not fetch ${url}: ${(e as Error).message}`, 'fetch_failed');
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, json: null };
  }
  const v = await readJsonLimited(res);
  return { status: 200, json: isObj(v) ? v : null };
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported?: string[];
  /** where it was found */
  url: string;
}

/** The well-known URLs to try for an endpoint's protected resource metadata, in order. */
export function prmCandidates(endpoint: string, fromChallenge?: string): string[] {
  const u = new URL(endpoint);
  const out: string[] = [];
  if (fromChallenge) out.push(new URL(fromChallenge, endpoint).toString());
  const path = u.pathname.replace(/\/+$/, '');
  if (path && path !== '/') out.push(`${u.origin}/.well-known/oauth-protected-resource${path}`);
  out.push(`${u.origin}/.well-known/oauth-protected-resource`);
  return [...new Set(out)];
}

/** Fetches and checks the protected resource metadata; null when no candidate has any. */
export async function fetchProtectedResourceMetadata(fetch: FetchLike, endpoint: string, opts: { resourceMetadata?: string; protocolVersion?: string; allowHttp?: boolean } = {}): Promise<ProtectedResourceMetadata | null> {
  for (const url of prmCandidates(endpoint, opts.resourceMetadata)) {
    if (!opts.allowHttp && !url.startsWith('https://')) continue;
    const { json } = await getJson(fetch, url, opts.protocolVersion ? { 'mcp-protocol-version': opts.protocolVersion } : {});
    if (!json) continue;
    const resource = typeof json.resource === 'string' ? json.resource : '';
    if (!resource || !resourceCovers(resource, endpoint)) throw new OAuthDiscoveryError(`the protected resource metadata at ${url} names ${resource || 'no resource'}, not ${endpoint}; refused`, 'resource_mismatch');
    const servers = Array.isArray(json.authorization_servers) ? json.authorization_servers.filter((x): x is string => typeof x === 'string') : [];
    if (!servers.length) throw new OAuthDiscoveryError(`the protected resource metadata at ${url} lists no authorization_servers`, 'invalid');
    const scopes = Array.isArray(json.scopes_supported) ? json.scopes_supported.filter((x): x is string => typeof x === 'string') : undefined;
    return { resource, authorization_servers: servers, ...(scopes ? { scopes_supported: scopes } : {}), url };
  }
  return null;
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint?: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
  code_challenge_methods_supported?: string[];
  client_id_metadata_document_supported?: boolean;
  authorization_response_iss_parameter_supported?: boolean;
  token_endpoint_auth_methods_supported?: string[];
  grant_types_supported?: string[];
  [k: string]: unknown;
}

/** The metadata URLs for an issuer, in the 2026-07-28 probing order (path-aware). */
export function asMetadataCandidates(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, '');
  if (!path) return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  return [`${u.origin}/.well-known/oauth-authorization-server${path}`, `${u.origin}/.well-known/openid-configuration${path}`, `${u.origin}${path}/.well-known/openid-configuration`];
}

function strings(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

/** Why plain http is refused for an authorization server even with allowHttp set. */
export const PROD_HTTP_REFUSAL = 'plain http is allowed only for non-production environments, even with allowHttp';

function checkHttps(url: string | undefined, what: string, allowHttp: boolean, why?: string): void {
  if (url === undefined) return;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new OAuthDiscoveryError(`${what} is not a URL`, 'invalid');
  }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw new OAuthDiscoveryError(`${what} (${url}) is not https; refused${why ? ` (${why})` : ''}`, 'insecure');
}

/** Fetches an issuer's metadata and applies the mix-up and PKCE checks. */
export async function fetchAuthorizationServerMetadata(fetch: FetchLike, issuer: string, opts: { allowHttp?: boolean; httpRefusal?: string } = {}): Promise<AuthorizationServerMetadata> {
  checkHttps(issuer, 'the authorization server', !!opts.allowHttp, opts.httpRefusal);
  for (const url of asMetadataCandidates(issuer)) {
    const { json } = await getJson(fetch, url);
    if (!json) continue;
    return validateAsMetadata(json, issuer, !!opts.allowHttp, opts.httpRefusal);
  }
  throw new OAuthDiscoveryError(`no authorization server metadata for ${issuer}`, 'no_metadata');
}

/** The authorization server's endpoints are https (plain http only when allowed); throws otherwise. */
export function checkAsEndpoints(as: AuthorizationServerMetadata, allowHttp: boolean, httpRefusal?: string): void {
  checkHttps(as.issuer, 'the authorization server', allowHttp, httpRefusal);
  for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint'] as const) checkHttps(as[k], `${as.issuer} ${k}`, allowHttp, httpRefusal);
}

export function validateAsMetadata(json: Json, issuer: string, allowHttp: boolean, httpRefusal?: string): AuthorizationServerMetadata {
  // identical, no normalization (mix-up protection)
  if (json.issuer !== issuer) throw new OAuthDiscoveryError(`the authorization server metadata names issuer ${JSON.stringify(json.issuer)}, not ${issuer}; refused`, 'issuer_mismatch');
  const methods = strings(json.code_challenge_methods_supported);
  if (!methods) throw new OAuthDiscoveryError(`${issuer} does not advertise code_challenge_methods_supported; PKCE cannot be confirmed, so Neurouter refuses it`, 'pkce_unsupported');
  if (!methods.includes('S256')) throw new OAuthDiscoveryError(`${issuer} does not support PKCE S256`, 'pkce_unsupported');
  const token = typeof json.token_endpoint === 'string' ? json.token_endpoint : '';
  if (!token) throw new OAuthDiscoveryError(`${issuer} has no token_endpoint`, 'invalid');
  for (const k of ['authorization_endpoint', 'token_endpoint', 'registration_endpoint'] as const) checkHttps(typeof json[k] === 'string' ? (json[k] as string) : undefined, `${issuer} ${k}`, allowHttp, httpRefusal);
  return { ...(json as AuthorizationServerMetadata), issuer, token_endpoint: token, code_challenge_methods_supported: methods };
}

/** 2025-03-26 servers: metadata at the MCP URL's origin, else the default endpoints (PKCE assumed, S256). */
export async function legacyAuthorizationServer(fetch: FetchLike, endpoint: string, protocolVersion: string, opts: { allowHttp?: boolean; httpRefusal?: string } = {}): Promise<AuthorizationServerMetadata> {
  const base = new URL(endpoint).origin;
  const { json } = await getJson(fetch, `${base}/.well-known/oauth-authorization-server`, { 'mcp-protocol-version': protocolVersion });
  if (json) {
    const issuer = typeof json.issuer === 'string' ? json.issuer : base;
    // 2025-03-26 requires PKCE of every client; metadata without the field still gets S256
    return validateAsMetadata({ code_challenge_methods_supported: ['S256'], ...json, issuer }, issuer, !!opts.allowHttp, opts.httpRefusal);
  }
  checkHttps(base, 'the authorization server', !!opts.allowHttp, opts.httpRefusal);
  return { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ['S256'] };
}

/* ------------------------------------------------------------------ scopes, iss */

/** Scope selection: the challenge's scope, else the resource's scopes_supported, else none; plus the operator's; plus offline_access when the AS lists it. */
export function selectScopes(challengeScope: string | undefined, prm: ProtectedResourceMetadata | null, as: AuthorizationServerMetadata | null, extra: string[] = []): string[] {
  const base = challengeScope ? challengeScope.split(/\s+/).filter(Boolean) : (prm?.scopes_supported ?? []);
  const out = [...base, ...extra];
  if (as?.scopes_supported?.includes('offline_access')) out.push('offline_access');
  return [...new Set(out)];
}

/** The union of two scope lists (step-up: what was granted plus what the challenge asks for). */
export function scopeUnion(a: string[] | string, b: string[] | string): string[] {
  const split = (x: string[] | string) => (Array.isArray(x) ? x : x.split(/\s+/)).filter(Boolean);
  return [...new Set([...split(a), ...split(b)])];
}

/**
 * RFC 9207 `iss` check, with the table of MCP 2026-07-28: advertised + present = compare; advertised + absent =
 * reject; not advertised + present = compare; not advertised + absent = proceed. Simple string comparison.
 */
export function checkAuthorizationResponseIssuer(advertised: boolean, iss: string | null | undefined, expected: string): 'ok' | 'mismatch' | 'missing' {
  if (iss === null || iss === undefined) return advertised ? 'missing' : 'ok';
  return iss === expected ? 'ok' : 'mismatch';
}

/* ------------------------------------------------------------------ the whole discovery */

export interface DiscoveryResult {
  resource: string;
  prm: ProtectedResourceMetadata | null;
  issuer: string;
  as: AuthorizationServerMetadata;
  scopes: string[];
}

/**
 * Discovery for an endpoint that answered 401 (or that an operator configured for OAuth): protected resource
 * metadata, the issuer (the pinned one when listed; else the first), its metadata and the scopes to ask for.
 * `issuer_changed` when a pinned issuer is no longer listed.
 */
export async function discover(fetch: FetchLike, endpoint: string, opts: { challenge?: string | null; pinnedIssuer?: string; protocolVersion?: string; extraScopes?: string[]; allowHttp?: boolean; production?: boolean }): Promise<DiscoveryResult | { issuerChanged: string; listed: string[] }> {
  const ch = bearerChallenge(opts.challenge);
  // authorization, token and registration endpoints: plain http (allowHttp) only outside production
  const asOpts = { allowHttp: !!opts.allowHttp && !opts.production, ...(opts.allowHttp && opts.production ? { httpRefusal: PROD_HTTP_REFUSAL } : {}) };
  const prm = await fetchProtectedResourceMetadata(fetch, endpoint, { ...(ch?.resourceMetadata ? { resourceMetadata: ch.resourceMetadata } : {}), ...(opts.protocolVersion ? { protocolVersion: opts.protocolVersion } : {}), ...(opts.allowHttp ? { allowHttp: true } : {}) });
  if (!prm) {
    if (opts.protocolVersion === '2025-03-26') {
      const as = await legacyAuthorizationServer(fetch, endpoint, opts.protocolVersion, asOpts);
      return { resource: canonicalResource(endpoint), prm: null, issuer: as.issuer, as, scopes: selectScopes(ch?.scope, null, as, opts.extraScopes) };
    }
    throw new OAuthDiscoveryError(`${endpoint} publishes no protected resource metadata`, 'no_metadata');
  }
  let issuer = prm.authorization_servers[0]!;
  if (opts.pinnedIssuer) {
    if (!prm.authorization_servers.includes(opts.pinnedIssuer)) return { issuerChanged: issuer, listed: prm.authorization_servers };
    issuer = opts.pinnedIssuer;
  }
  const as = await fetchAuthorizationServerMetadata(fetch, issuer, asOpts);
  return { resource: prm.resource, prm, issuer, as, scopes: selectScopes(ch?.scope, prm, as, opts.extraScopes) };
}
