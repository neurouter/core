/**
 * `mcp_oauth` (docs/mcp-upstreams.md, "Authentication"): Neurouter as an OAuth client of an MCP server's
 * authorization server, as the MCP authorization spec describes it. Discovery (protected resource metadata,
 * RFC 9728; authorization server metadata, RFC 8414, or OpenID Connect discovery), registration (a pre-registered
 * client, a client ID metadata document, or dynamic client registration, RFC 7591), the authorization code grant
 * with PKCE S256 and the `resource` parameter (RFC 8707), the `iss` check of the authorization response (RFC 9207),
 * refresh, step-up on `insufficient_scope`, and one shared admin-connected account as the alternative to per-user
 * sign-in. Tokens are sealed in `upstream_tokens` like the other per-user connections.
 */
import type { Kysely } from 'kysely';
import { isSafeReturnTo } from '@neurouter/shared';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { MainDB } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { toIso } from '../../kernel/lib/clock.js';
import { hmacSha256, randomToken } from '../../kernel/lib/crypto.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import type { FetchLike } from '../../kernel/lib/net/safe-fetch.js';
import type { UpstreamAuthDescriptor } from '../../kernel/runtime-config.js';
import { pack, unpack } from '../../kernel/secrets/envelope.js';
import type { EnvelopeService } from '../../kernel/secrets/envelope.service.js';
import { McpWireError, probe } from '../../kernel/mcp-upstream/client.js';
import { canonicalResource, checkAsEndpoints, checkAuthorizationResponseIssuer, discover, PROD_HTTP_REFUSAL, OAUTH_TIMEOUT_MS, OAuthDiscoveryError, readJsonLimited, resourceCovers, scopeUnion, type AuthorizationServerMetadata, type DiscoveryResult } from '../../kernel/mcp-upstream/oauth-discovery.js';
import type { McpSessionStore } from '../../kernel/mcp-upstream/sessions.js';
import { s256 } from '../oauth/pkce.js';

export const MCP_CLIENT_METADATA_PATH = '/oauth/client-metadata.json';
/** Discovery results are reused for this long (a 401 naming other metadata, or a refresh, fetches again). */
export const DISCOVERY_TTL_MS = 3_600_000;
export const MCP_STATE_TTL_MS = 10 * 60_000;
const REFRESH_SKEW_MS = 60_000;
/** Step-up prompts per user and environment per hour (a server that keeps asking is not followed forever). */
const STEP_UPS_PER_HOUR = 2;

export type RegistrationMethod = 'preregistered' | 'cimd' | 'dcr';
export type McpTokenOwner = { kind: 'user'; userId: string } | { kind: 'shared' };

const tokenAad = (envId: string, userId: string, kind: 'access' | 'refresh') => `neurouter-core:upstream-token:${envId}:${userId}:${kind}`;
const stateAad = (hashHex: string) => `neurouter-core:upstream-mcp-state:${hashHex}`;
const clientAad = (envId: string, issuer: string, kind: 'secret' | 'rat') => `neurouter-core:upstream-oauth-client:${envId}:${issuer}:${kind}`;
const previewAad = (previewId: string) => `neurouter-core:preview-connection:${previewId}`;

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

/** The client metadata document Neurouter publishes (one per deployment) at `MCP_CLIENT_METADATA_PATH`. */
export function clientMetadataDocument(publicUrl: string, version: string): Record<string, unknown> {
  return {
    client_id: `${publicUrl}${MCP_CLIENT_METADATA_PATH}`,
    client_name: 'Neurouter',
    client_uri: publicUrl,
    software_id: 'neurouter',
    software_version: version,
    redirect_uris: [`${publicUrl}/oauth/upstream/callback`],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

/** The registration methods an authorization server allows Neurouter (in `auto` preference order). */
export function registrationMethods(as: AuthorizationServerMetadata | null, publicUrl: string, hasClientId: boolean): RegistrationMethod[] {
  const out: RegistrationMethod[] = [];
  if (hasClientId) out.push('preregistered');
  if (as?.client_id_metadata_document_supported === true && publicUrl.startsWith('https://')) out.push('cimd');
  if (as?.registration_endpoint) out.push('dcr');
  return out;
}

interface EnvRow {
  id: string;
  tenant_id: string;
  slug: string;
  base_url: string;
  allow_http: number;
  kind: string;
  status: string;
  auth: UpstreamAuthDescriptor;
}

interface Discovered {
  resource: string;
  issuer: string;
  as: AuthorizationServerMetadata;
  scopes: string[];
}

interface ClientReg {
  clientId: string;
  secret: string | null;
  method: RegistrationMethod;
}

export class McpOAuthService {
  private readonly stepUps = new Map<string, number[]>();

  constructor(
    private readonly d: {
      db: Kysely<MainDB>;
      clock: Clock;
      envelope: EnvelopeService;
      coord: CoordinationStore;
      audit: AuditRecorder;
      secrets: (ref: string, scope: { tenantId: string; environmentId: string }) => Promise<string | null>;
      fetch: (allowHttp: boolean) => FetchLike;
      publicUrl: string;
      pepper: string;
      version: string;
      isMember: (tenantId: string, userId: string) => Promise<boolean>;
      sessions?: McpSessionStore;
      log: { warn: (o: object, m: string) => void; info: (o: object, m: string) => void };
    },
  ) {}

  get callbackUrl(): string {
    return `${this.d.publicUrl}/oauth/upstream/callback`;
  }

  get clientMetadataUrl(): string {
    return `${this.d.publicUrl}${MCP_CLIENT_METADATA_PATH}`;
  }

  private async env(tenantId: string, environmentId: string): Promise<EnvRow> {
    const e = await this.d.db.selectFrom('environments').select(['id', 'tenant_id', 'slug', 'base_url', 'allow_http', 'kind', 'status', 'auth']).where('tenant_id', '=', tenantId).where('id', '=', environmentId).executeTakeFirst();
    if (!e) throw AppError.notFound('Environment');
    return { ...e, auth: (parseJsonColumn<UpstreamAuthDescriptor>(e.auth) ?? { type: 'none' }) as UpstreamAuthDescriptor };
  }

  private mcpEnv(e: EnvRow): EnvRow & { auth: UpstreamAuthDescriptor & { type: 'mcp_oauth' } } {
    if (e.auth.type !== 'mcp_oauth') throw AppError.conflict('This environment does not use MCP OAuth (mcp_oauth)');
    return e as EnvRow & { auth: UpstreamAuthDescriptor & { type: 'mcp_oauth' } };
  }

  /* ------------------------------------------------------------------ discovery */

  /**
   * The 401 challenge of an endpoint: an unauthenticated probe. `null` when the server answers without a credential
   * (no OAuth needed).
   */
  private async challenge(url: string, allowHttp: boolean): Promise<{ challenge: string | null; protocolVersion?: string } | null> {
    try {
      await probe({ url, fetch: this.d.fetch(allowHttp), headers: { 'user-agent': `neurouter/${this.d.version}` }, clientInfo: { name: 'neurouter', version: this.d.version }, timeoutMs: 15_000, maxBytes: 1024 * 1024 });
      return null;
    } catch (e) {
      if (e instanceof McpWireError && e.kind === 'http' && e.detail.status === 401) return { challenge: e.detail.wwwAuthenticate ?? null };
      if (e instanceof McpWireError && e.kind === 'http' && e.detail.status === 403) return { challenge: e.detail.wwwAuthenticate ?? null };
      throw e;
    }
  }

  /** Discovery for a URL with no environment (the import wizard). */
  async discoverUrl(url: string, allowHttp: boolean): Promise<{ needed: false } | ({ needed: true } & Discovered)> {
    const ch = await this.challenge(url, allowHttp);
    if (!ch) return { needed: false };
    const r = await discover(this.d.fetch(allowHttp), url, { challenge: ch.challenge, allowHttp });
    if ('issuerChanged' in r) throw new OAuthDiscoveryError('unexpected issuer change', 'issuer_mismatch');
    return { needed: true, resource: r.resource, issuer: r.issuer, as: r.as, scopes: r.scopes };
  }

  /** The stored (or a fresh) discovery of an environment's endpoint. Issuer pinned at first success. */
  async discovered(tenantId: string, environmentId: string, opts: { force?: boolean; challenge?: string | null } = {}): Promise<Discovered> {
    const e = await this.env(tenantId, environmentId);
    const now = this.d.clock.now();
    const row = await this.d.db.selectFrom('upstream_auth_servers').selectAll().where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).executeTakeFirst();
    // a cached discovery is for the endpoint it was made for: a changed environment URL discovers again
    if (!opts.force && row && row.status === 'ok' && Number(row.expires_at) > now && row.issuer && row.as_metadata && resourceCovers(row.resource, e.base_url)) {
      const as = parseJsonColumn<AuthorizationServerMetadata>(row.as_metadata)!;
      // an environment that became prod no longer uses plain-http endpoints discovered before
      try {
        checkAsEndpoints(as, e.allow_http === 1 && e.kind !== 'prod', e.allow_http === 1 && e.kind === 'prod' ? PROD_HTTP_REFUSAL : undefined);
      } catch (err) {
        throw AppError.conflict(`OAuth discovery of the MCP server failed: ${(err as Error).message}`);
      }
      return { resource: row.resource, issuer: row.issuer, as, scopes: (row.challenge_scopes ?? '').split(' ').filter(Boolean) };
    }
    const pinned = row?.pinned ? (row.issuer ?? undefined) : e.auth.type === 'mcp_oauth' ? e.auth.issuer : undefined;
    const write = async (v: Partial<{ resource: string; prm: string | null; issuer: string | null; as_metadata: string | null; proposed_issuer: string | null; challenge_scopes: string | null; pinned: 0 | 1; status: 'ok' | 'issuer_changed' | 'failed' | 'not_needed'; error: string | null }>) => {
      const values = { fetched_at: now, expires_at: now + DISCOVERY_TTL_MS, ...v };
      await this.d.db
        .insertInto('upstream_auth_servers')
        .values({ id: newId(), tenant_id: tenantId, environment_id: environmentId, resource: v.resource ?? row?.resource ?? canonicalResource(e.base_url), status: v.status ?? 'failed', ...values })
        .onConflict((oc) => oc.columns(['tenant_id', 'environment_id']).doUpdateSet(values))
        .execute();
    };
    try {
      const ch = opts.challenge !== undefined ? { challenge: opts.challenge } : await this.challenge(e.base_url, e.allow_http === 1);
      // a server that needs no credential: client credentials and mcp_oauth still discover from its metadata
      const r = await discover(this.d.fetch(e.allow_http === 1), e.base_url, { challenge: ch?.challenge ?? null, ...(pinned ? { pinnedIssuer: pinned } : {}), ...(e.auth.scopes?.length ? { extraScopes: e.auth.scopes } : {}), allowHttp: e.allow_http === 1, production: e.kind === 'prod' });
      if ('issuerChanged' in r) {
        await write({ status: 'issuer_changed', proposed_issuer: r.issuerChanged, error: `The server now names ${r.listed.join(', ')} as its authorization server, not ${pinned}.` });
        this.d.audit.admin({ tenantId, actorUserId: null, action: 'upstream_auth.issuer_changed', targetType: 'environment', targetId: environmentId, after: { pinned, proposed: r.issuerChanged } });
        throw AppError.conflict(`The MCP server changed its authorization server (to ${r.issuerChanged}). An administrator must accept the change on the environment page.`);
      }
      await write({ resource: r.resource, prm: r.prm ? toJsonColumn(r.prm) : null, issuer: r.issuer, as_metadata: toJsonColumn(r.as), proposed_issuer: null, challenge_scopes: r.scopes.join(' '), pinned: 1, status: 'ok', error: null });
      return { resource: r.resource, issuer: r.issuer, as: r.as, scopes: r.scopes };
    } catch (err) {
      if (err instanceof AppError) throw err;
      const msg = (err as Error).message.slice(0, 500);
      await write({ status: 'failed', error: msg });
      throw AppError.conflict(`OAuth discovery of the MCP server failed: ${msg}`);
    }
  }

  /** `GET /api/environments/:id/upstream-auth` */
  async discoveryView(tenantId: string, environmentId: string, opts: { force?: boolean } = {}) {
    const e = await this.env(tenantId, environmentId);
    if (opts.force) await this.discovered(tenantId, environmentId, { force: true }).catch(() => undefined);
    const row = await this.d.db.selectFrom('upstream_auth_servers').selectAll().where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).executeTakeFirst();
    const as = row?.as_metadata ? parseJsonColumn<AuthorizationServerMetadata>(row.as_metadata) : null;
    const client = await this.d.db.selectFrom('upstream_oauth_clients').select(['registration', 'created_at']).where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).orderBy('updated_at', 'desc').executeTakeFirst();
    return {
      status: (row?.status ?? 'unknown') as 'ok' | 'issuer_changed' | 'failed' | 'not_needed' | 'unknown',
      error: row?.error ?? null,
      resource: row?.resource ?? null,
      issuer: row?.issuer ?? null,
      proposedIssuer: row?.proposed_issuer ?? null,
      authorizationEndpoint: as?.authorization_endpoint ?? null,
      tokenEndpoint: as?.token_endpoint ?? null,
      registrationMethods: registrationMethods(as, this.d.publicUrl, Boolean(e.auth.clientId)),
      registered: client ? { method: client.registration, at: toIso(client.created_at) } : null,
      scopesSupported: as?.scopes_supported ?? [],
      pkceS256: Boolean(as?.code_challenge_methods_supported?.includes('S256')),
      issParameterSupported: as?.authorization_response_iss_parameter_supported === true,
      redirectUri: this.callbackUrl,
      clientMetadataUrl: this.clientMetadataUrl,
      fetchedAt: row ? toIso(row.fetched_at) : null,
    };
  }

  /** Accepts a changed authorization server: re-pins, drops the old registration and every grant (users sign in again). */
  async acceptIssuer(tenantId: string, environmentId: string, actorUserId: string) {
    const row = await this.d.db.selectFrom('upstream_auth_servers').selectAll().where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).executeTakeFirst();
    if (!row || row.status !== 'issuer_changed' || !row.proposed_issuer) throw AppError.conflict('No authorization server change to accept');
    const old = row.issuer;
    const proposed = row.proposed_issuer;
    // the new issuer is pinned; the next discovery fetches its metadata
    await this.d.db.updateTable('upstream_auth_servers').set({ issuer: proposed, pinned: 1, proposed_issuer: null, status: 'failed', expires_at: 0 }).where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).execute();
    const e = await this.env(tenantId, environmentId);
    if (e.auth.type === 'mcp_oauth' && e.auth.issuer) {
      await this.d.db.updateTable('environments').set({ auth: toJsonColumn({ ...e.auth, issuer: proposed }) }).where('tenant_id', '=', tenantId).where('id', '=', environmentId).execute();
    }
    // the old registration and every grant were for the old authorization server: users sign in again
    await this.d.db.deleteFrom('upstream_oauth_clients').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).execute();
    await this.d.db.deleteFrom('upstream_tokens').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).execute();
    await this.d.sessions?.deleteOwner(tenantId, environmentId);
    this.d.audit.admin({ tenantId, actorUserId, action: 'upstream_auth.accept_issuer', targetType: 'environment', targetId: environmentId, before: { issuer: old }, after: { issuer: proposed } });
    await this.discovered(tenantId, environmentId, { force: true }).catch(() => undefined);
    return this.discoveryView(tenantId, environmentId);
  }

  /** Client credentials against an MCP server: the token endpoint and resource from discovery. */
  tokenEndpoint = async (tenantId: string, environmentId: string): Promise<{ tokenUrl: string; resource: string } | null> => {
    try {
      const d = await this.discovered(tenantId, environmentId);
      return { tokenUrl: d.as.token_endpoint, resource: d.resource };
    } catch (err) {
      this.d.log.warn({ err, environmentId }, 'token endpoint discovery failed');
      return null;
    }
  };

  /* ------------------------------------------------------------------ registration */

  /** The client of an environment at an issuer: stored, or registered now (pre-registered, CIMD, DCR). */
  private async client(e: EnvRow, disc: Discovered): Promise<ClientReg> {
    const auth = e.auth;
    const pref = auth.registration ?? 'auto';
    const row = await this.d.db.selectFrom('upstream_oauth_clients').selectAll().where('tenant_id', '=', e.tenant_id).where('environment_id', '=', e.id).where('issuer', '=', disc.issuer).executeTakeFirst();
    if (row && (pref === 'auto' || pref === row.registration) && (row.registration !== 'preregistered' || row.client_id === auth.clientId)) {
      const secret = row.secret_ciphertext && row.secret_nonce && row.dek_id ? (await this.d.envelope.open(e.tenant_id, { dekId: row.dek_id, nonce: row.secret_nonce, ciphertext: row.secret_ciphertext }, clientAad(e.id, disc.issuer, 'secret'))).toString('utf8') : null;
      const configured = row.registration === 'preregistered' && auth.clientSecret ? await this.d.secrets(auth.clientSecret, { tenantId: e.tenant_id, environmentId: e.id }) : null;
      return { clientId: row.client_id, secret: configured ?? secret, method: row.registration };
    }
    const methods = registrationMethods(disc.as, this.d.publicUrl, Boolean(auth.clientId));
    const method: RegistrationMethod | undefined = pref === 'auto' ? methods[0] : methods.includes(pref) ? pref : undefined;
    if (!method) {
      const why = pref === 'auto' ? 'The authorization server supports neither client ID metadata documents nor dynamic registration' : `The authorization server does not support ${pref === 'cimd' ? 'client ID metadata documents' : pref === 'dcr' ? 'dynamic client registration' : 'a pre-registered client without a client ID'}`;
      throw AppError.conflict(`${why}. Register a client with it (redirect URI ${this.callbackUrl}) and set its client ID on the environment.`);
    }
    let reg: ClientReg & { rat?: string; metadata?: unknown };
    if (method === 'preregistered') {
      const secret = auth.clientSecret ? await this.d.secrets(auth.clientSecret, { tenantId: e.tenant_id, environmentId: e.id }) : null;
      reg = { clientId: auth.clientId!, secret, method };
    } else if (method === 'cimd') reg = { clientId: this.clientMetadataUrl, secret: null, method };
    else reg = await this.register(disc.as.registration_endpoint!, e.allow_http === 1);
    const now = this.d.clock.now();
    const sealedSecret = reg.method === 'dcr' && reg.secret ? await this.d.envelope.seal(e.tenant_id, Buffer.from(reg.secret), clientAad(e.id, disc.issuer, 'secret')) : null;
    const sealedRat = reg.rat ? await this.d.envelope.seal(e.tenant_id, Buffer.from(reg.rat), clientAad(e.id, disc.issuer, 'rat')) : null;
    const values = {
      registration: reg.method,
      client_id: reg.clientId,
      dek_id: sealedSecret?.dekId ?? sealedRat?.dekId ?? null,
      secret_nonce: sealedSecret?.nonce ?? null,
      secret_ciphertext: sealedSecret?.ciphertext ?? null,
      rat_nonce: sealedRat?.nonce ?? null,
      rat_ciphertext: sealedRat?.ciphertext ?? null,
      metadata: toJsonColumn(reg.metadata ?? {}),
      updated_at: now,
    };
    await this.d.db
      .insertInto('upstream_oauth_clients')
      .values({ id: newId(), tenant_id: e.tenant_id, environment_id: e.id, issuer: disc.issuer, created_at: now, ...values })
      .onConflict((oc) => oc.columns(['tenant_id', 'environment_id', 'issuer']).doUpdateSet(values))
      .execute();
    this.d.audit.admin({ tenantId: e.tenant_id, actorUserId: null, action: 'upstream_auth.register', targetType: 'environment', targetId: e.id, after: { issuer: disc.issuer, method: reg.method } });
    return reg;
  }

  /** Dynamic client registration (RFC 7591): a public client using PKCE. */
  private async register(endpoint: string, allowHttp: boolean): Promise<ClientReg & { rat?: string; metadata?: unknown }> {
    const meta = clientMetadataDocument(this.d.publicUrl, this.d.version);
    const { client_id: _ignored, ...rest } = meta;
    // MCP 2026-07-28: a DCR request MUST name its application_type; Neurouter is a web application
    const body = { ...rest, application_type: 'web' };
    const res = await this.d.fetch(allowHttp)(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
    const parsed = await readJsonLimited(res);
    const json = (parsed && typeof parsed === 'object' ? parsed : {}) as { client_id?: unknown; client_secret?: unknown; registration_access_token?: unknown; error?: unknown; error_description?: unknown };
    if (!res.ok || typeof json.client_id !== 'string' || !json.client_id) {
      const why = typeof json.error === 'string' ? `${json.error}${typeof json.error_description === 'string' ? `: ${json.error_description.slice(0, 200)}` : ''}` : `HTTP ${res.status}`;
      throw AppError.conflict(`Dynamic client registration at the authorization server failed (${why}).`);
    }
    return { clientId: json.client_id, secret: typeof json.client_secret === 'string' ? json.client_secret : null, method: 'dcr', ...(typeof json.registration_access_token === 'string' ? { rat: json.registration_access_token } : {}), metadata: { ...json, client_secret: undefined, registration_access_token: undefined } };
  }

  /* ------------------------------------------------------------------ authorization */

  private async sealState(tenantId: string, hashHex: string, verifier: string): Promise<Buffer> {
    const sealed = await this.d.envelope.seal(tenantId, Buffer.from(verifier), stateAad(hashHex));
    return Buffer.concat([Buffer.from(sealed.dekId.padEnd(36).slice(0, 36)), pack(sealed)]);
  }

  private async openState(tenantId: string, hashHex: string, blob: Buffer): Promise<string> {
    const dekId = blob.subarray(0, 36).toString().trim();
    return (await this.d.envelope.open(tenantId, { dekId, ...unpack(blob.subarray(36)) }, stateAad(hashHex))).toString('utf8');
  }

  private authorizeUrlOf(disc: Discovered, client: ClientReg, state: string, verifier: string, scopes: string[]): string {
    if (!disc.as.authorization_endpoint) throw AppError.conflict('The authorization server publishes no authorization endpoint');
    const u = new URL(disc.as.authorization_endpoint);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', client.clientId);
    u.searchParams.set('redirect_uri', this.callbackUrl);
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', s256(verifier));
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('resource', disc.resource);
    if (scopes.length) u.searchParams.set('scope', scopes.join(' '));
    return u.toString();
  }

  /**
   * Starts a sign-in: the user's own (`connect`, `step_up`) or the shared account (`shared`, admins). The state is
   * single use, bound to the user, 10 minutes. Scopes: what the server names, the environment's extra scopes and,
   * after a step-up, the scopes the server asked for.
   */
  async authorizeUrl(environmentId: string, viewer: { id: string }, returnTo: string | undefined, purpose: 'connect' | 'step_up' | 'shared' = 'connect'): Promise<string> {
    // tenant-scope: tenant-from-row (the environment's tenant, then the viewer's membership in it)
    const owner = await this.d.db.selectFrom('environments').select('tenant_id').where('id', '=', environmentId).executeTakeFirst();
    if (!owner || !(await this.d.isMember(owner.tenant_id, viewer.id))) throw AppError.notFound('Environment');
    const e = this.mcpEnv(await this.env(owner.tenant_id, environmentId));
    if (e.status !== 'active') throw AppError.conflict('This environment is disabled');
    if (purpose !== 'shared' && e.auth.mode === 'shared') throw AppError.conflict('This environment uses one shared upstream account; an administrator connects it on the environment page');
    const disc = await this.discovered(e.tenant_id, e.id);
    const client = await this.client(e, disc);
    const pending = await this.d.db.selectFrom('upstream_tokens').select(['pending_scopes', 'granted_scopes']).where('tenant_id', '=', e.tenant_id).where('environment_id', '=', e.id).where('user_id', '=', viewer.id).executeTakeFirst();
    const scopes = scopeUnion(scopeUnion(disc.scopes, pending?.granted_scopes ?? ''), pending?.pending_scopes ?? '');
    const state = randomToken(32);
    const verifier = randomToken(48);
    const hash = hmacSha256(this.d.pepper, state);
    await this.d.db
      .insertInto('upstream_mcp_states')
      .values({
        state_hash: hash,
        tenant_id: e.tenant_id,
        user_id: viewer.id,
        environment_id: e.id,
        preview_id: null,
        purpose,
        issuer: disc.issuer,
        resource: disc.resource,
        scopes: scopes.join(' '),
        client: toJsonColumn({ clientId: client.clientId, method: client.method }),
        code_verifier_enc: await this.sealState(e.tenant_id, hash.toString('hex'), verifier),
        redirect_after: returnTo && isSafeReturnTo(returnTo) && !returnTo.startsWith('/api/') ? returnTo : purpose === 'shared' ? `/environments/${e.id}` : '/connect',
        expires_at: this.d.clock.now() + MCP_STATE_TTL_MS,
      })
      .execute();
    return this.authorizeUrlOf(disc, client, state, verifier, scopes);
  }

  /**
   * The import wizard's sign-in (no environment yet): registers by client ID metadata document or dynamic
   * registration only (nothing to store a pre-registered client on), and keeps the token sealed on the preview.
   */
  async importAuthorizeUrl(tenantId: string, previewId: string, viewer: { id: string }, url: string, allowHttp: boolean, returnTo: string): Promise<{ authorizeUrl: string; issuer: string; scopes: string[]; methods: RegistrationMethod[] } | null> {
    const r = await this.discoverUrl(url, allowHttp);
    if (!r.needed) return null;
    const methods = registrationMethods(r.as, this.d.publicUrl, false);
    if (!methods.length) return { authorizeUrl: '', issuer: r.issuer, scopes: r.scopes, methods };
    const client: ClientReg = methods[0] === 'cimd' ? { clientId: this.clientMetadataUrl, secret: null, method: 'cimd' } : await this.register(r.as.registration_endpoint!, allowHttp);
    const state = randomToken(32);
    const verifier = randomToken(48);
    const hash = hmacSha256(this.d.pepper, state);
    await this.d.db
      .insertInto('upstream_mcp_states')
      .values({
        state_hash: hash,
        tenant_id: tenantId,
        user_id: viewer.id,
        environment_id: null,
        preview_id: previewId,
        purpose: 'import',
        issuer: r.issuer,
        resource: r.resource,
        scopes: r.scopes.join(' '),
        // a DCR client secret is sealed like the code verifier (never clear text at rest)
        client: toJsonColumn({ clientId: client.clientId, method: client.method, ...(client.secret ? { secretEnc: (await this.sealState(tenantId, `${hash.toString('hex')}:client-secret`, client.secret)).toString('base64') } : {}), as: r.as, allowHttp }),
        code_verifier_enc: await this.sealState(tenantId, hash.toString('hex'), verifier),
        redirect_after: isSafeReturnTo(returnTo) && !returnTo.startsWith('/api/') ? returnTo : '/servers/new',
        expires_at: this.d.clock.now() + MCP_STATE_TTL_MS,
      })
      .execute();
    return { authorizeUrl: this.authorizeUrlOf({ resource: r.resource, issuer: r.issuer, as: r.as, scopes: r.scopes }, client, state, verifier, r.scopes), issuer: r.issuer, scopes: r.scopes, methods };
  }

  /** Whether a callback's state is one of these sign-ins (`/oauth/upstream/callback` serves both kinds). */
  async ownsState(state: string): Promise<boolean> {
    const hash = hmacSha256(this.d.pepper, state);
    // tenant-scope: by-secret-hash
    const row = await this.d.db.selectFrom('upstream_mcp_states').select('state_hash').where('state_hash', '=', hash).executeTakeFirst();
    return Boolean(row);
  }

  /** `/oauth/upstream/callback` for an MCP sign-in: state, `iss`, code exchange with PKCE and `resource`. */
  async callback(q: Record<string, string | undefined>, viewer: { id: string } | null): Promise<string> {
    const fail = (to: string, code: string, envId?: string | null) => {
      const u = new URL(to, 'http://x');
      u.searchParams.set('error', code);
      if (envId) u.searchParams.set('environment', envId);
      return `${u.pathname}${u.search}`;
    };
    if (!q.state) return fail('/connect', 'invalid_state');
    const hash = hmacSha256(this.d.pepper, q.state);
    // tenant-scope: by-secret-hash
    const row = await this.d.db.selectFrom('upstream_mcp_states').selectAll().where('state_hash', '=', hash).executeTakeFirst();
    if (!row) return fail('/connect', 'invalid_state');
    // tenant-scope: by-secret-hash
    await this.d.db.deleteFrom('upstream_mcp_states').where('state_hash', '=', hash).execute();
    const back = row.redirect_after;
    if (!viewer || viewer.id !== row.user_id) return fail(back, 'session_mismatch', row.environment_id);
    if (Number(row.expires_at) <= this.d.clock.now()) return fail(back, 'expired', row.environment_id);
    if (!(await this.d.isMember(row.tenant_id, viewer.id))) return fail(back, 'session_mismatch', row.environment_id);
    const client = parseJsonColumn<{ clientId: string; method: RegistrationMethod; secretEnc?: string; as?: AuthorizationServerMetadata; allowHttp?: boolean }>(row.client)!;
    try {
      let as: AuthorizationServerMetadata;
      let allowHttp: boolean;
      let secret: string | null = client.secretEnc ? await this.openState(row.tenant_id, `${hash.toString('hex')}:client-secret`, Buffer.from(client.secretEnc, 'base64')) : null;
      let e: EnvRow | null = null;
      if (row.environment_id) {
        e = this.mcpEnv(await this.env(row.tenant_id, row.environment_id));
        const disc = await this.discovered(row.tenant_id, row.environment_id);
        if (disc.issuer !== row.issuer) return fail(back, 'issuer_changed', row.environment_id);
        as = disc.as;
        allowHttp = e.allow_http === 1;
        secret = (await this.client(e, disc)).secret;
      } else {
        as = client.as!;
        allowHttp = Boolean(client.allowHttp);
      }
      // RFC 9207: the authorization response names the issuer when it says it does; a mix-up is refused
      const iss = checkAuthorizationResponseIssuer(as.authorization_response_iss_parameter_supported === true, q.iss, row.issuer);
      if (iss !== 'ok') return fail(back, iss === 'missing' ? 'iss_missing' : 'iss_mismatch', row.environment_id);
      if (q.error) return fail(back, /^[a-z_]{1,64}$/.test(q.error) ? q.error : 'upstream_error', row.environment_id);
      if (!q.code) return fail(back, 'invalid_request', row.environment_id);
      const verifier = await this.openState(row.tenant_id, hash.toString('hex'), row.code_verifier_enc);
      const t = await this.tokenRequest(as, { clientId: client.clientId, secret }, allowHttp, { grant_type: 'authorization_code', code: q.code, redirect_uri: this.callbackUrl, code_verifier: verifier, resource: row.resource });
      if (row.purpose === 'import') {
        await this.sealPreview(row.tenant_id, row.preview_id!, row.user_id, t.access_token);
        const u = new URL(back, 'http://x');
        u.searchParams.set('preview', row.preview_id!);
        u.searchParams.set('connected', '1');
        return `${u.pathname}${u.search}`;
      }
      const shared = row.purpose === 'shared';
      if (shared) {
        // one shared grant per environment: the previous one (anyone's) goes
        await this.d.db.deleteFrom('upstream_tokens').where('tenant_id', '=', row.tenant_id).where('environment_id', '=', e!.id).where((eb) => eb.or([eb('owner_kind', '=', 'shared'), eb('user_id', '=', viewer.id)])).execute();
        await this.d.sessions?.deleteOwner(row.tenant_id, e!.id, 'shared');
      }
      await this.save(row.tenant_id, e!.id, viewer.id, t, null, { ownerKind: shared ? 'shared' : 'user', issuer: row.issuer, resource: row.resource, requested: row.scopes });
      this.d.audit.auth({ tenantId: row.tenant_id, userId: viewer.id, action: shared ? 'upstream_oauth.shared_connect' : row.purpose === 'step_up' ? 'upstream_oauth.step_up' : 'upstream_oauth.connect', reason: `environment ${e!.id}` });
      const u = new URL(back, 'http://x');
      u.searchParams.set('connected', e!.id);
      return `${u.pathname}${u.search}`;
    } catch (err) {
      this.d.log.warn({ err, environmentId: row.environment_id }, 'MCP OAuth callback failed');
      return fail(back, 'token_exchange_failed', row.environment_id);
    }
  }

  /** Token request with the client's authentication: none (public, PKCE), client_secret_basic or client_secret_post. */
  private async tokenRequest(as: AuthorizationServerMetadata, client: { clientId: string; secret: string | null }, allowHttp: boolean, params: Record<string, string>): Promise<TokenResponse> {
    const body = new URLSearchParams(params);
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    const methods = as.token_endpoint_auth_methods_supported;
    if (client.secret && (!methods || methods.includes('client_secret_basic'))) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.secret)}`).toString('base64')}`;
    else {
      body.set('client_id', client.clientId);
      if (client.secret) body.set('client_secret', client.secret);
    }
    const res = await this.d.fetch(allowHttp)(as.token_endpoint, { method: 'POST', headers, body: body.toString(), signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) });
    const parsed = await readJsonLimited(res);
    const json = (parsed && typeof parsed === 'object' ? parsed : {}) as Partial<TokenResponse> & { error?: string };
    if (!res.ok || typeof json.access_token !== 'string' || !json.access_token) throw Object.assign(new Error(`token endpoint answered ${res.status}${json.error ? ` (${json.error})` : res.ok ? ' without an access token' : ''}`), { oauthError: json.error ?? null });
    return json as TokenResponse;
  }

  async save(tenantId: string, envId: string, userId: string, t: TokenResponse, previousRefresh: string | null, o: { ownerKind: 'user' | 'shared'; issuer: string; resource: string; requested: string }): Promise<void> {
    const now = this.d.clock.now();
    const access = await this.d.envelope.seal(tenantId, Buffer.from(t.access_token), tokenAad(envId, userId, 'access'));
    const refreshValue = t.refresh_token ?? previousRefresh;
    const refresh = refreshValue ? await this.d.envelope.seal(tenantId, Buffer.from(refreshValue), tokenAad(envId, userId, 'refresh')) : null;
    // the scopes granted: the token response's `scope` when present (RFC 6749 §5.1), else what was asked for
    const granted = typeof t.scope === 'string' ? t.scope : o.requested;
    const values = {
      dek_id: access.dekId,
      access_nonce: access.nonce,
      access_ciphertext: access.ciphertext,
      refresh_nonce: refresh?.nonce ?? null,
      refresh_ciphertext: refresh?.ciphertext ?? null,
      scopes: granted,
      expires_at: t.expires_in ? now + Number(t.expires_in) * 1000 : null,
      status: 'active' as const,
      updated_at: now,
      owner_kind: o.ownerKind,
      issuer: o.issuer,
      resource: o.resource,
      granted_scopes: granted,
      pending_scopes: null,
    };
    await this.d.db
      .insertInto('upstream_tokens')
      .values({ id: newId(), tenant_id: tenantId, environment_id: envId, user_id: userId, created_at: now, ...values })
      .onConflict((oc) => oc.columns(['tenant_id', 'environment_id', 'user_id']).doUpdateSet(values))
      .execute();
  }

  private async tokenRow(tenantId: string, environmentId: string, owner: McpTokenOwner) {
    let q = this.d.db.selectFrom('upstream_tokens').selectAll().where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId);
    q = owner.kind === 'shared' ? q.where('owner_kind', '=', 'shared') : q.where('user_id', '=', owner.userId).where('owner_kind', '=', 'user');
    return q.executeTakeFirst();
  }

  /**
   * The data plane's `McpTokenSource`: one owner's token (a user's own, or the shared one), refreshed first when it
   * is about to expire. A user's token is only ever read for that user.
   */
  /** The environment's current MCP endpoint URL. */
  private async endpointOf(tenantId: string, environmentId: string): Promise<string | null> {
    const e = await this.d.db.selectFrom('environments').select('base_url').where('tenant_id', '=', tenantId).where('id', '=', environmentId).executeTakeFirst();
    return e?.base_url ?? null;
  }

  /**
   * A token is used only with the resource it was issued for (RFC 8707; MCP: a client MUST NOT send a token to a
   * server it was not issued for). An environment pointed at another endpoint needs a new sign-in.
   */
  private static boundTo(row: { resource: string | null }, endpoint: string | null): boolean {
    if (!row.resource) return true;
    return endpoint !== null && resourceCovers(row.resource, endpoint);
  }

  token = async (tenantId: string, environmentId: string, owner: McpTokenOwner): Promise<string | null> => {
    let row = await this.tokenRow(tenantId, environmentId, owner);
    if (!row || row.status !== 'active') return null;
    if (!McpOAuthService.boundTo(row, await this.endpointOf(tenantId, environmentId))) return null;
    if (row.expires_at !== null && Number(row.expires_at) - this.d.clock.now() <= REFRESH_SKEW_MS) {
      const r = await this.refresh(tenantId, environmentId, owner).catch((err: unknown) => {
        this.d.log.warn({ err, environmentId }, 'upstream MCP token refresh failed');
        return 'failed' as const;
      });
      if (r === 'failed' || r === 'no_refresh_token') return Number(row.expires_at) > this.d.clock.now() ? this.decryptAccess(row) : null;
      row = await this.tokenRow(tenantId, environmentId, owner);
      if (!row || row.status !== 'active') return null;
    }
    return this.decryptAccess(row);
  };

  private async decryptAccess(row: { tenant_id: string; dek_id: string; access_nonce: Buffer; access_ciphertext: Buffer; environment_id: string; user_id: string }): Promise<string> {
    return (await this.d.envelope.open(row.tenant_id, { dekId: row.dek_id, nonce: row.access_nonce, ciphertext: row.access_ciphertext }, tokenAad(row.environment_id, row.user_id, 'access'))).toString('utf8');
  }

  /** Refresh with `resource` (RFC 8707), under a cluster lock. `invalid_grant` → `refresh_failed` (sign in again). */
  async refresh(tenantId: string, environmentId: string, owner: McpTokenOwner, opts: { force?: boolean } = {}): Promise<'refreshed' | 'fresh' | 'failed' | 'no_refresh_token'> {
    const lockKey = `upstream-refresh:${environmentId}:${owner.kind === 'shared' ? 'shared' : owner.userId}`;
    return this.d.coord.withLock(lockKey, 30_000, async () => {
      const row = await this.tokenRow(tenantId, environmentId, owner);
      if (!row || row.status !== 'active') return 'failed';
      if (!opts.force && (row.expires_at === null || Number(row.expires_at) - this.d.clock.now() > REFRESH_SKEW_MS)) return 'fresh';
      if (!row.refresh_ciphertext || !row.refresh_nonce) return 'no_refresh_token';
      const refreshToken = (await this.d.envelope.open(row.tenant_id, { dekId: row.dek_id, nonce: row.refresh_nonce, ciphertext: row.refresh_ciphertext }, tokenAad(row.environment_id, row.user_id, 'refresh'))).toString('utf8');
      const e = this.mcpEnv(await this.env(tenantId, environmentId));
      const disc = await this.discovered(tenantId, environmentId);
      const client = await this.client(e, disc);
      try {
        const t = await this.tokenRequest(disc.as, client, e.allow_http === 1, { grant_type: 'refresh_token', refresh_token: refreshToken, resource: row.resource ?? disc.resource });
        await this.save(tenantId, environmentId, row.user_id, t, refreshToken, { ownerKind: row.owner_kind, issuer: disc.issuer, resource: row.resource ?? disc.resource, requested: row.granted_scopes ?? row.scopes });
        return 'refreshed';
      } catch (err) {
        const code = (err as { oauthError?: string | null }).oauthError;
        if (code === 'invalid_grant' || code === 'invalid_client' || code === 'unauthorized_client') {
          await this.d.db.updateTable('upstream_tokens').set({ status: 'refresh_failed', updated_at: this.d.clock.now() }).where('id', '=', row.id).where('tenant_id', '=', tenantId).execute();
          return 'failed';
        }
        throw err;
      }
    });
  }

  /** The upstream refused an owner's token (401): refresh it now; without a refresh token it is expired. */
  tokenRejected = async (tenantId: string, environmentId: string, owner: McpTokenOwner): Promise<void> => {
    const r = await this.refresh(tenantId, environmentId, owner, { force: true }).catch(() => 'failed' as const);
    if (r === 'refreshed') return;
    let q = this.d.db.updateTable('upstream_tokens').set({ expires_at: this.d.clock.now(), updated_at: this.d.clock.now() }).where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId);
    q = owner.kind === 'shared' ? q.where('owner_kind', '=', 'shared') : q.where('user_id', '=', owner.userId).where('owner_kind', '=', 'user');
    await q.execute();
  };

  /**
   * Step-up (403 `insufficient_scope`): remembers the scopes the server asked for and returns the sign-in link that
   * asks for them. At most `STEP_UPS_PER_HOUR` per user and environment per hour; null beyond.
   */
  stepUp = async (tenantId: string, environmentId: string, userId: string, scopes: string[]): Promise<string | null> => {
    const key = `${tenantId}|${environmentId}|${userId}`;
    const now = this.d.clock.now();
    const recent = (this.stepUps.get(key) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= STEP_UPS_PER_HOUR) return null;
    recent.push(now);
    this.stepUps.set(key, recent);
    if (this.stepUps.size > 10_000) this.stepUps.delete(this.stepUps.keys().next().value!);
    const row = await this.tokenRow(tenantId, environmentId, { kind: 'user', userId });
    if (row) await this.d.db.updateTable('upstream_tokens').set({ pending_scopes: scopeUnion(row.pending_scopes ?? '', scopes).join(' '), updated_at: now }).where('id', '=', row.id).where('tenant_id', '=', tenantId).execute();
    return `${this.d.publicUrl}/oauth/upstream/${environmentId}/connect?step_up=1`;
  };

  /* ------------------------------------------------------------------ shared connection, connections */

  async sharedConnect(tenantId: string, environmentId: string, admin: { id: string }): Promise<string> {
    const e = this.mcpEnv(await this.env(tenantId, environmentId));
    if (e.auth.mode !== 'shared') throw AppError.conflict('This environment uses per-user sign-in (mode: per_user)');
    return this.authorizeUrl(environmentId, admin, `/environments/${environmentId}`, 'shared');
  }

  async sharedDisconnect(tenantId: string, environmentId: string, actorUserId: string): Promise<void> {
    await this.d.db.deleteFrom('upstream_tokens').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('owner_kind', '=', 'shared').execute();
    await this.d.sessions?.deleteOwner(tenantId, environmentId, 'shared');
    this.d.audit.admin({ tenantId, actorUserId, action: 'upstream_oauth.shared_disconnect', targetType: 'environment', targetId: environmentId });
  }

  async connections(tenantId: string, environmentId: string) {
    await this.env(tenantId, environmentId);
    const rows = await this.d.db
      .selectFrom('upstream_tokens')
      .leftJoin('users', 'users.id', 'upstream_tokens.user_id')
      .select(['upstream_tokens.user_id', 'users.email', 'upstream_tokens.owner_kind', 'upstream_tokens.granted_scopes', 'upstream_tokens.scopes', 'upstream_tokens.status', 'upstream_tokens.created_at'])
      .where('upstream_tokens.tenant_id', '=', tenantId)
      .where('upstream_tokens.environment_id', '=', environmentId)
      .orderBy('upstream_tokens.created_at')
      .limit(500)
      .execute();
    return rows.map((r) => ({ userId: r.user_id, email: r.email ?? null, shared: r.owner_kind === 'shared', scopes: (r.granted_scopes ?? r.scopes ?? '').split(' ').filter(Boolean), status: r.status, connectedAt: toIso(r.created_at) }));
  }

  /** Signs a member out of the upstream: their grant and their legacy sessions. */
  async revoke(tenantId: string, environmentId: string, userId: string, actorUserId: string): Promise<void> {
    await this.env(tenantId, environmentId);
    // the user's own grant only: a shared account they connected is ended with sharedDisconnect
    await this.d.db.deleteFrom('upstream_tokens').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', userId).where('owner_kind', '=', 'user').execute();
    await this.d.sessions?.deleteOwner(tenantId, environmentId, `user:${userId}`);
    this.d.audit.admin({ tenantId, actorUserId, action: 'upstream_oauth.revoke', targetType: 'environment', targetId: environmentId, after: { userId } });
  }

  /** A user signs out (Connect page): their own grant and sessions. */
  async disconnect(tenantId: string, environmentId: string, userId: string): Promise<void> {
    await this.d.db.deleteFrom('upstream_tokens').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', userId).where('owner_kind', '=', 'user').execute();
    await this.d.sessions?.deleteOwner(tenantId, environmentId, `user:${userId}`);
    this.d.audit.auth({ tenantId, userId, action: 'upstream_oauth.disconnect', reason: `environment ${environmentId}` });
  }

  async connected(tenantId: string, environmentId: string, userId: string): Promise<boolean> {
    const row = await this.tokenRow(tenantId, environmentId, { kind: 'user', userId });
    if (!row || row.status !== 'active') return false;
    if (!McpOAuthService.boundTo(row, await this.endpointOf(tenantId, environmentId))) return false;
    return row.expires_at === null || Number(row.expires_at) > this.d.clock.now() || row.refresh_ciphertext !== null;
  }

  /* ------------------------------------------------------------------ import previews */

  private async sealPreview(tenantId: string, previewId: string, userId: string, accessToken: string): Promise<void> {
    const sealed = await this.d.envelope.seal(tenantId, Buffer.from(accessToken), previewAad(previewId));
    const blob = Buffer.concat([Buffer.from(sealed.dekId.padEnd(36).slice(0, 36)), pack(sealed)]);
    await this.d.db.updateTable('spec_previews').set({ connection: blob }).where('tenant_id', '=', tenantId).where('id', '=', previewId).where('created_by', '=', userId).execute();
  }

  /** The import sign-in's token of a preview (null when none): only for the member who signed in. */
  async previewToken(tenantId: string, previewId: string, userId: string): Promise<string | null> {
    const row = await this.d.db.selectFrom('spec_previews').select('connection').where('tenant_id', '=', tenantId).where('id', '=', previewId).where('created_by', '=', userId).executeTakeFirst();
    const b = row?.connection;
    if (!b) return null;
    try {
      const dekId = b.subarray(0, 36).toString().trim();
      return (await this.d.envelope.open(tenantId, { dekId, ...unpack(b.subarray(36)) }, previewAad(previewId))).toString('utf8');
    } catch {
      return null;
    }
  }

  async cleanupStates(now = this.d.clock.now()): Promise<number> {
    // tenant-scope: system-job (expired states of every tenant)
    const res = await this.d.db.deleteFrom('upstream_mcp_states').where('expires_at', '<', now).executeTakeFirst();
    return Number(res.numDeletedRows);
  }
}

export type { DiscoveryResult };
