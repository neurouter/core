import { createHash } from 'node:crypto';
import { STATIC_HEADER_SECRET_RE } from '@neurouter/shared';
import type { UpstreamAuthDescriptor } from '../../kernel/runtime-config.js';
import { upstreamConnectUrl } from '../../kernel/connect-url.js';
import type { FetchLike } from '../../kernel/lib/net/safe-fetch.js';

/** Resolves a secret reference (`env:NAME` | `secret:NAME`) at call time; null when missing. */
export type SecretResolver = (ref: string, scope: { tenantId: string; environmentId: string }) => Promise<string | null>;

/** Returns the end user's delegated upstream token for an `oauth_passthrough` environment (broker mode). */
export type UpstreamTokenSource = (tenantId: string, environmentId: string, userId: string) => Promise<string | null>;

/** An `mcp_oauth` token owner: the calling user, or the environment's shared connection. */
export type McpTokenOwner = { kind: 'user'; userId: string } | { kind: 'shared' };
/** Returns the upstream token of an `mcp_oauth` environment for an owner (refreshed when about to expire). */
export type McpTokenSource = (tenantId: string, environmentId: string, owner: McpTokenOwner) => Promise<string | null>;
/** The token endpoint and resource of an MCP-upstream environment whose client-credentials token URL is discovered. */
export type TokenEndpointDiscovery = (tenantId: string, environmentId: string) => Promise<{ tokenUrl: string; resource: string } | null>;

export type CredentialOutcome =
  /** `owner`: whose credential this is (`user:<id>`, `shared` or `service`): upstream MCP sessions never cross owners */
  | { ok: true; headers: Record<string, string>; query: Record<string, string>; required: boolean; owner?: string }
  | { ok: false; code: 'credential_missing'; ref: string }
  | { ok: false; code: 'upstream_auth_required'; connectUrl: string };

export interface CredentialContext {
  tenantId: string;
  environmentId: string;
  userId: string | null;
  /** Inbound external-AS bearer and its audiences (forwardInboundToken, §13.4). */
  inbound?: { bearer: string; audiences: string[] } | null;
  publicUrl: string;
  /** MCP upstreams: the canonical resource URI of the environment's endpoint (audience of a forwarded token). */
  resource?: string;
}

/** The token endpoint answered an HTTP error (the network itself worked). */
export class TokenEndpointError extends Error {
  constructor(
    readonly status: number,
    readonly oauthError: string | null,
  ) {
    super(`token endpoint answered ${status}${oauthError ? ` (${oauthError})` : ''}`);
    this.name = 'TokenEndpointError';
  }
}

/**
 * Fetches a client-credentials token (RFC 6749 §4.4). An HTTP error is a TokenEndpointError; a network failure
 * rejects as the fetch does (`fetch failed` with its cause, AbortError, TimeoutError).
 */
export function clientCredentialsFetcher(fetch: () => FetchLike): (d: UpstreamAuthDescriptor, clientSecret: string, resource?: string) => Promise<{ access_token: string; expires_in?: number }> {
  return async (d, secret, resource) => {
    // RFC 8707 `resource` (MCP upstreams): the token is for exactly that server
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: d.clientId ?? '', client_secret: secret, ...(d.scopes?.length ? { scope: d.scopes.join(' ') } : {}), ...(resource ? { resource } : {}) });
    const res = await fetch()(d.tokenUrl ?? '', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: body.toString() });
    if (!res.ok) {
      const json = (await res.json().catch(() => null)) as { error?: unknown } | null;
      throw new TokenEndpointError(res.status, typeof json?.error === 'string' ? json.error : null);
    }
    return (await res.json()) as { access_token: string; expires_in?: number };
  };
}

/** Client-credentials tokens cached per environment, in memory only, until expires_in − 60 s. */
export class ClientCredentialsCache {
  private readonly cache = new Map<string, { token: string; exp: number }>();
  constructor(private readonly fetchToken: (d: UpstreamAuthDescriptor, clientSecret: string, resource?: string) => Promise<{ access_token: string; expires_in?: number }>) {}

  /** Keyed by environment, plus resource and scopes when a resource is given (MCP upstreams). */
  async get(envId: string, d: UpstreamAuthDescriptor, clientSecret: string, now: number, resource?: string): Promise<string> {
    const key = resource ? `${envId}|${resource}|${(d.scopes ?? []).join(' ')}` : envId;
    const hit = this.cache.get(key);
    if (hit && hit.exp > now) return hit.token;
    const t = await this.fetchToken(d, clientSecret, resource);
    this.cache.set(key, { token: t.access_token, exp: now + Math.max(0, (t.expires_in ?? 3600) - 60) * 1000 });
    return t.access_token;
  }

  clear(envId?: string): void {
    if (!envId) return this.cache.clear();
    for (const k of [...this.cache.keys()]) if (k === envId || k.startsWith(`${envId}|`)) this.cache.delete(k);
  }
}

/**
 * Upstream credential injection per environment (§13.5). Secrets never leave this module except as
 * request headers/query to the upstream; they are not logged, audited or returned.
 */
/**
 * The owner of a forwarded inbound token: its user, else the token itself (hashed). Upstream MCP sessions are keyed
 * by owner, so two callers' tokens never share one.
 */
function inboundOwner(ctx: CredentialContext): string {
  return ctx.userId ? `user:${ctx.userId}` : `inbound:${createHash('sha256').update(ctx.inbound?.bearer ?? '').digest('hex').slice(0, 32)}`;
}

export class CredentialResolver {
  constructor(
    private readonly secrets: SecretResolver,
    private readonly opts: { upstreamTokens?: UpstreamTokenSource; mcpTokens?: McpTokenSource; tokenEndpoint?: TokenEndpointDiscovery; clientCredentials?: ClientCredentialsCache; now?: () => number } = {},
  ) {}

  async resolve(auth: UpstreamAuthDescriptor, ctx: CredentialContext): Promise<CredentialOutcome> {
    const sec = async (ref: string | undefined): Promise<string | null> => (ref ? this.secrets(ref, { tenantId: ctx.tenantId, environmentId: ctx.environmentId }) : null);
    const missing = (ref: string | undefined): CredentialOutcome => ({ ok: false, code: 'credential_missing', ref: ref ?? '(none)' });
    switch (auth.type) {
      case 'none':
        return { ok: true, headers: {}, query: {}, required: false };
      case 'bearer': {
        const v = await sec(auth.secret);
        return v ? { ok: true, headers: { authorization: `Bearer ${v}` }, query: {}, required: true } : missing(auth.secret);
      }
      case 'header': {
        const v = await sec(auth.header?.secret ?? auth.secret);
        const name = auth.header?.name ?? 'x-api-key';
        return v ? { ok: true, headers: { [name.toLowerCase()]: v }, query: {}, required: true } : missing(auth.header?.secret ?? auth.secret);
      }
      case 'query': {
        const v = await sec(auth.query?.secret ?? auth.secret);
        const name = auth.query?.name ?? 'api_key';
        return v ? { ok: true, headers: {}, query: { [name]: v }, required: true } : missing(auth.query?.secret ?? auth.secret);
      }
      case 'basic': {
        const v = await sec(auth.secret);
        if (!v) return missing(auth.secret);
        return { ok: true, headers: { authorization: `Basic ${Buffer.from(`${auth.username ?? ''}:${v}`).toString('base64')}` }, query: {}, required: true };
      }
      case 'oauth_client_credentials': {
        const cs = await sec(auth.clientSecret);
        if (!cs || !this.opts.clientCredentials) return missing(auth.clientSecret);
        // MCP upstreams: the token URL may be discovered (protected resource + authorization server metadata), and
        // the token is asked for the server's resource
        let d = auth;
        let resource: string | undefined;
        if (ctx.resource) {
          const found = this.opts.tokenEndpoint ? await this.opts.tokenEndpoint(ctx.tenantId, ctx.environmentId) : null;
          resource = found?.resource ?? ctx.resource;
          if (!auth.tokenUrl) {
            if (!found) return missing('tokenUrl (not discovered)');
            d = { ...auth, tokenUrl: found.tokenUrl };
          }
        }
        const token = await this.opts.clientCredentials.get(ctx.environmentId, d, cs, (this.opts.now ?? Date.now)(), resource);
        return { ok: true, headers: { authorization: `Bearer ${token}` }, query: {}, required: true, owner: 'service' };
      }
      case 'mcp_oauth': {
        // a token the client already holds for the upstream: only an external-issuer token whose audience names it
        if (auth.forwardInboundToken && ctx.inbound) {
          const audience = auth.upstreamAudience ?? ctx.resource;
          if (audience && ctx.inbound.audiences.includes(audience)) return { ok: true, headers: { authorization: `Bearer ${ctx.inbound.bearer}` }, query: {}, required: true, owner: inboundOwner(ctx) };
        }
        if (auth.mode === 'shared') {
          const token = this.opts.mcpTokens ? await this.opts.mcpTokens(ctx.tenantId, ctx.environmentId, { kind: 'shared' }) : null;
          return token ? { ok: true, headers: { authorization: `Bearer ${token}` }, query: {}, required: true, owner: 'shared' } : missing('the shared upstream connection (an admin connects it on the environment page)');
        }
        const token = ctx.userId && this.opts.mcpTokens ? await this.opts.mcpTokens(ctx.tenantId, ctx.environmentId, { kind: 'user', userId: ctx.userId }) : null;
        if (!token) return { ok: false, code: 'upstream_auth_required', connectUrl: upstreamConnectUrl(ctx.publicUrl, ctx.environmentId, auth) };
        return { ok: true, headers: { authorization: `Bearer ${token}` }, query: {}, required: true, owner: `user:${ctx.userId}` };
      }
      case 'oauth_passthrough': {
        // external-AS mode: forward the inbound token only when its audience includes the upstream (§13.4)
        if (auth.forwardInboundToken && ctx.inbound) {
          if (auth.upstreamAudience && ctx.inbound.audiences.includes(auth.upstreamAudience)) return { ok: true, headers: { authorization: `Bearer ${ctx.inbound.bearer}` }, query: {}, required: true, owner: inboundOwner(ctx) };
          return { ok: false, code: 'upstream_auth_required', connectUrl: `${ctx.publicUrl}/oauth/upstream/${ctx.environmentId}/connect` };
        }
        const token = ctx.userId && this.opts.upstreamTokens ? await this.opts.upstreamTokens(ctx.tenantId, ctx.environmentId, ctx.userId) : null;
        if (!token) return { ok: false, code: 'upstream_auth_required', connectUrl: `${ctx.publicUrl}/oauth/upstream/${ctx.environmentId}/connect` };
        return { ok: true, headers: { authorization: `Bearer ${token}` }, query: {}, required: true, owner: `user:${ctx.userId}` };
      }
      case 'login_exchange': {
        // per-user sign-in through the API's login call; an API key acts as its owner (ctx.userId)
        const token = ctx.userId && this.opts.upstreamTokens ? await this.opts.upstreamTokens(ctx.tenantId, ctx.environmentId, ctx.userId) : null;
        if (!token) return { ok: false, code: 'upstream_auth_required', connectUrl: upstreamConnectUrl(ctx.publicUrl, ctx.environmentId, auth) };
        return { ok: true, headers: { [(auth.login?.headerName ?? 'authorization').toLowerCase()]: `${auth.login?.prefix ?? 'Bearer '}${token}` }, query: {}, required: true, owner: `user:${ctx.userId}` };
      }
    }
  }

  /**
   * Static headers with their `secret:NAME` values resolved (P1-16); other values are sent as they are. A missing
   * secret is reported like a missing credential.
   */
  async staticHeaders(headers: Record<string, string>, scope: { tenantId: string; environmentId: string }): Promise<{ ok: true; headers: Record<string, string> } | { ok: false; ref: string }> {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (!STATIC_HEADER_SECRET_RE.test(value)) {
        out[name] = value;
        continue;
      }
      const v = await this.secrets(value, scope);
      if (!v) return { ok: false, ref: value };
      out[name] = v;
    }
    return { ok: true, headers: out };
  }

  /** Credential presence for environment health / console (`ok | missing | not_required`). */
  async presence(auth: UpstreamAuthDescriptor, environmentId: string, tenantId: string): Promise<'ok' | 'missing' | 'not_required'> {
    if (auth.type === 'none') return 'not_required';
    if (auth.type === 'oauth_passthrough' || auth.type === 'login_exchange' || auth.type === 'mcp_oauth') return 'ok';
    const ref = auth.type === 'header' ? (auth.header?.secret ?? auth.secret) : auth.type === 'query' ? (auth.query?.secret ?? auth.secret) : auth.type === 'oauth_client_credentials' ? auth.clientSecret : auth.secret;
    if (!ref) return 'missing';
    return (await this.secrets(ref, { tenantId, environmentId })) ? 'ok' : 'missing';
  }
}
