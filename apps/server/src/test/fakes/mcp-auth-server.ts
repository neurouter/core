/**
 * A fake OAuth-protected MCP server and its authorization server (docs/mcp-upstreams.md, "Authentication"), as one
 * `fetch`: protected resource metadata (RFC 9728), authorization server metadata (RFC 8414), dynamic registration
 * (RFC 7591), client ID metadata documents, the authorization endpoint (driven by `approve`), the token endpoint
 * (authorization code with PKCE S256 and `resource`, refresh with rotation), and the MCP endpoint itself (401 with
 * a challenge without a valid token; 403 `insufficient_scope` for writes without the `write` scope).
 */
import { createHash, randomUUID } from 'node:crypto';
import { sdkServer, type FakeServer } from './mcp-upstream.js';

export const MCP_URL = 'https://mcp.example.test/mcp';
export const ISSUER = 'https://auth.example.test';

export interface FakeAuthOptions {
  issuer?: string;
  cimd?: boolean;
  dcr?: boolean;
  /** advertises and sends `iss` in the authorization response */
  iss?: boolean;
  /** `code_challenge_methods_supported` (default ['S256']; null leaves it out) */
  pkce?: string[] | null;
  /** the resource the metadata names (default the MCP URL) */
  prmResource?: string;
  /** authorization servers the metadata lists (default [issuer]) */
  authorizationServers?: string[];
  /** pre-registered clients: id → secret */
  clients?: Record<string, string>;
  /** access token lifetime (s) */
  expiresIn?: number;
  scopesSupported?: string[];
  /** DCR answers with a client_secret (a confidential registration) */
  dcrSecret?: boolean;
}

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string | null;
  scope: string;
  user: string;
}

export interface FakeAuth {
  fetch: FakeServer['fetch'];
  mcp: FakeServer;
  /** the user approves at the authorization endpoint: returns the callback query */
  approve: (authorizeUrl: string, user?: string, extra?: { iss?: string | null }) => Record<string, string>;
  /** the last authorize request's parameters */
  authorizeParams: Array<Record<string, string>>;
  tokenRequests: Array<{ params: Record<string, string>; authorization: string | null }>;
  registrations: Array<Record<string, unknown>>;
  /** access tokens issued: token → (user, scope, resource) */
  tokens: Map<string, { user: string; scope: string; resource: string | null }>;
  /** refresh tokens still valid */
  refreshTokens: Map<string, { user: string; scope: string; resource: string | null; clientId: string }>;
  /** tokens the MCP server saw */
  seenTokens: string[];
  opts: Required<Pick<FakeAuthOptions, 'issuer'>> & FakeAuthOptions;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export function fakeAuthServer(o: FakeAuthOptions = {}): FakeAuth {
  const opts = { issuer: ISSUER, cimd: true, dcr: true, iss: true, expiresIn: 3600, ...o };
  const mcp = sdkServer({ legacy: 'reject' });
  const grants = new Map<string, Grant>();
  const self: FakeAuth = {
    mcp,
    opts,
    authorizeParams: [],
    tokenRequests: [],
    registrations: [],
    tokens: new Map(),
    refreshTokens: new Map(),
    seenTokens: [],
    approve: (authorizeUrl, user = 'alice', extra = {}) => {
      const u = new URL(authorizeUrl);
      const p = Object.fromEntries(u.searchParams);
      self.authorizeParams.push(p);
      const code = randomUUID();
      grants.set(code, { clientId: p.client_id!, redirectUri: p.redirect_uri!, challenge: p.code_challenge!, resource: p.resource ?? null, scope: p.scope ?? '', user });
      const iss = extra.iss === undefined ? (opts.iss ? opts.issuer : undefined) : extra.iss;
      return { code, state: p.state!, ...(iss ? { iss } : {}) };
    },
    fetch: async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const at = `${url.origin}${url.pathname}`;
      const prmUrl = 'https://mcp.example.test/.well-known/oauth-protected-resource/mcp';
      if (at === prmUrl) return json(200, { resource: opts.prmResource ?? MCP_URL, authorization_servers: opts.authorizationServers ?? [opts.issuer], scopes_supported: ['read', 'write'] });
      if (at === `${new URL(opts.issuer).origin}/.well-known/oauth-authorization-server`) {
        return json(200, {
          issuer: opts.issuer,
          authorization_endpoint: `${opts.issuer}/authorize`,
          token_endpoint: `${opts.issuer}/token`,
          ...(opts.dcr ? { registration_endpoint: `${opts.issuer}/register` } : {}),
          ...(opts.pkce === null ? {} : { code_challenge_methods_supported: opts.pkce ?? ['S256'] }),
          ...(opts.cimd ? { client_id_metadata_document_supported: true } : {}),
          ...(opts.iss ? { authorization_response_iss_parameter_supported: true } : {}),
          scopes_supported: opts.scopesSupported ?? ['read', 'write', 'offline_access'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
        });
      }
      if (at === `${opts.issuer}/register` && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        self.registrations.push(body);
        return json(201, { ...body, client_id: `dcr-${self.registrations.length}`, client_id_issued_at: 1, ...(opts.dcrSecret ? { client_secret: 'dcr-secret' } : {}) });
      }
      if (at === `${opts.issuer}/token` && req.method === 'POST') {
        const params = Object.fromEntries(new URLSearchParams(await req.text()));
        const authorization = req.headers.get('authorization');
        self.tokenRequests.push({ params, authorization });
        let clientId = params.client_id;
        if (authorization?.startsWith('Basic ')) {
          const [id, secret] = Buffer.from(authorization.slice(6), 'base64').toString().split(':').map(decodeURIComponent);
          if (!opts.clients || opts.clients[id!] !== secret) return json(401, { error: 'invalid_client' });
          clientId = id;
        } else if (params.client_secret && opts.clients?.[clientId!] !== params.client_secret) return json(401, { error: 'invalid_client' });
        const issue = (user: string, scope: string, resource: string | null) => {
          const access = `at-${randomUUID()}`;
          const refresh = `rt-${randomUUID()}`;
          self.tokens.set(access, { user, scope, resource });
          self.refreshTokens.set(refresh, { user, scope, resource, clientId: clientId! });
          return json(200, { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: opts.expiresIn, scope });
        };
        if (params.grant_type === 'authorization_code') {
          const g = grants.get(params.code ?? '');
          if (!g) return json(400, { error: 'invalid_grant' });
          grants.delete(params.code!);
          if (g.clientId !== clientId || g.redirectUri !== params.redirect_uri) return json(400, { error: 'invalid_grant', error_description: 'client or redirect mismatch' });
          const challenge = createHash('sha256').update(params.code_verifier ?? '', 'ascii').digest('base64url');
          if (challenge !== g.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
          if ((params.resource ?? null) !== g.resource) return json(400, { error: 'invalid_target' });
          return issue(g.user, g.scope, g.resource);
        }
        if (params.grant_type === 'refresh_token') {
          const r = self.refreshTokens.get(params.refresh_token ?? '');
          if (!r) return json(400, { error: 'invalid_grant' });
          if ((params.resource ?? null) !== r.resource) return json(400, { error: 'invalid_target' });
          self.refreshTokens.delete(params.refresh_token!); // rotation
          return issue(r.user, r.scope, r.resource);
        }
        return json(400, { error: 'unsupported_grant_type' });
      }
      if (at === MCP_URL) {
        const challenge = `Bearer resource_metadata="${prmUrl}", scope="read write"`;
        const auth = req.headers.get('authorization') ?? '';
        const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        if (token) self.seenTokens.push(token);
        const t = self.tokens.get(token);
        if (!t || (t.resource !== null && t.resource !== MCP_URL)) return json(401, { error: 'invalid_token' }, { 'www-authenticate': challenge });
        if (req.method === 'POST') {
          const body = (await req.clone().json().catch(() => null)) as { method?: string; params?: { name?: string } } | null;
          if (body?.method === 'tools/call' && body.params?.name === 'create_issue' && !t.scope.split(' ').includes('write')) {
            return json(403, { error: 'insufficient_scope' }, { 'www-authenticate': `Bearer error="insufficient_scope", scope="read write", resource_metadata="${prmUrl}"` });
          }
        }
        return mcp.fetch(req);
      }
      return new Response('not found', { status: 404 });
    },
  };
  return self;
}
