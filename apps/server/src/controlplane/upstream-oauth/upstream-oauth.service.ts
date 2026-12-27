import type { Kysely } from 'kysely';
import { isSafeReturnTo, STATIC_HEADER_SECRET_RE } from '@neurouter/shared';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { MainDB } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { hmacSha256, randomToken } from '../../kernel/lib/crypto.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn } from '../../kernel/lib/json.js';
import type { FetchLike } from '../../kernel/lib/net/safe-fetch.js';
import type { UpstreamAuthDescriptor } from '../../kernel/runtime-config.js';
import { pack, unpack } from '../../kernel/secrets/envelope.js';
import type { EnvelopeService } from '../../kernel/secrets/envelope.service.js';
import { s256 } from '../oauth/pkce.js';
import { exchangeLogin, exchangeRefresh, LoginRejected } from './login-exchange.js';
import { CustomerBlocked, customerSubject, type CustomersService } from '../customers/customers.service.js';
import { isCustomerAccess } from '../../kernel/connect-url.js';
import type { McpOAuthService } from './mcp-oauth.service.js';

export const UPSTREAM_STATE_TTL_MS = 10 * 60_000;
/** Refresh on use when the access token expires within this window. */
export const REFRESH_SKEW_MS = 60_000;

/** `(environmentId, userId) → access token | null` consumed by the data plane's CredentialResolver. */
/** Auth types where each user connects their own upstream account (tokens in `upstream_tokens`). */
export function usesPerUserConnection(auth: UpstreamAuthDescriptor | null | undefined): boolean {
  if (!auth) return false;
  if (auth.type === 'login_exchange') return Boolean(auth.login);
  if (auth.type === 'mcp_oauth') return auth.mode !== 'shared';
  return auth.type === 'oauth_passthrough' && !auth.forwardInboundToken && Boolean(auth.authorizationUrl && auth.tokenUrl && auth.clientId);
}

export type UpstreamTokenSource = (tenantId: string, environmentId: string, userId: string) => Promise<string | null>;

const tokenAad = (envId: string, userId: string, kind: 'access' | 'refresh') => `neurouter-core:upstream-token:${envId}:${userId}:${kind}`;
const stateAad = (hashHex: string) => `neurouter-core:upstream-oauth-state:${hashHex}`;

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

/**
 * The user's token in a token response. Most servers answer at the top level; Slack's `oauth.v2.access` with only
 * `user_scope` puts the user token under `authed_user` (no top-level `access_token`). A top-level token wins.
 */
export function userTokenOf(json: Partial<TokenResponse> & { authed_user?: Partial<TokenResponse> }): TokenResponse | null {
  if (typeof json.access_token === 'string' && json.access_token) return json as TokenResponse;
  const u = json.authed_user;
  if (u && typeof u.access_token === 'string' && u.access_token) return { access_token: u.access_token, refresh_token: u.refresh_token, expires_in: u.expires_in, scope: u.scope, token_type: u.token_type };
  return null;
}

/**
 * Upstream OAuth broker (§13.5 `oauth_passthrough`, broker mode; ADAPT Hub upstream-oauth service):
 * the end user connects once per environment (authorization code + PKCE against the API's own AS
 * configured on the environment), tokens are stored encrypted in `upstream_tokens` and refreshed on
 * use under a cluster lock. The MCP client's Neurouter token never reaches the upstream.
 */
export class UpstreamOAuthService {
  constructor(
    private readonly d: {
      db: Kysely<MainDB>;
      clock: Clock;
      envelope: EnvelopeService;
      coord: CoordinationStore;
      audit: AuditRecorder;
      /** Resolves `env:` / `secret:` refs for the environment (client secret). */
      secrets: (ref: string, scope: { tenantId: string; environmentId: string }) => Promise<string | null>;
      fetch: (allowHttp: boolean) => FetchLike;
      publicUrl: string;
      pepper: string;
      /** Spec §3.5: the signed-in user must belong to the environment's tenant. */
      isMember: (tenantId: string, userId: string) => Promise<boolean>;
      /** Customer access: finds or creates the customer for a sign-in. */
      customers?: Pick<CustomersService, 'signIn' | 'isActiveCustomer'>;
      log: { warn: (o: object, m: string) => void; info: (o: object, m: string) => void };
      /** MCP upstreams: a user's legacy upstream sessions end with their sign-out. */
      sessionsGone?: (tenantId: string, environmentId: string, ownerKey: string) => Promise<unknown>;
    },
  ) {}

  /** MCP upstreams (`mcp_oauth`): sign-ins it runs share this service's connect page and callback. */
  private mcp: McpOAuthService | null = null;
  attachMcp(m: McpOAuthService): void {
    this.mcp = m;
  }

  get callbackUrl(): string {
    return `${this.d.publicUrl}/oauth/upstream/callback`;
  }

  private async environment(environmentId: string) {
    // tenant-scope: tenant-from-row (by environment id; every caller then checks the session user's membership in that tenant)
    const e = await this.d.db.selectFrom('environments').select(['id', 'tenant_id', 'slug', 'name', 'base_url', 'headers', 'auth', 'allow_http', 'status']).where('id', '=', environmentId).executeTakeFirst();
    if (!e) throw AppError.notFound('Environment');
    const auth = (parseJsonColumn<UpstreamAuthDescriptor>(e.auth) ?? { type: 'none' }) as UpstreamAuthDescriptor;
    if (!usesPerUserConnection(auth)) throw AppError.conflict('This environment does not use per-user upstream sign-in (oauth_passthrough broker or login_exchange)');
    // static headers may carry stored secrets (secret:NAME, P1-16); an unset one is left out of the login call
    const headers: Record<string, string> = {};
    for (const [k, val] of Object.entries(parseJsonColumn<Record<string, string>>(e.headers) ?? {})) {
      const v = STATIC_HEADER_SECRET_RE.test(val) ? await this.d.secrets(val, { tenantId: e.tenant_id, environmentId: e.id }) : val;
      if (v) headers[k] = v;
    }
    return { ...e, auth, upstream: { baseUrl: e.base_url, headers } };
  }

  /** The environment of a connect request, after the viewer's membership check (another tenant's reads as unknown). */
  private async environmentFor(environmentId: string, viewer: { id: string }) {
    // tenant-scope: tenant-from-row (the environment's tenant, then the viewer's membership in it)
    const owner = await this.d.db.selectFrom('environments').select('tenant_id').where('id', '=', environmentId).executeTakeFirst();
    if (!owner || !(await this.d.isMember(owner.tenant_id, viewer.id))) throw AppError.notFound('Environment');
    const env = await this.environment(environmentId);
    if (env.status !== 'active') throw AppError.conflict('This environment is disabled');
    return env;
  }

  /** How the viewer connects: the upstream AS (OAuth broker) or Neurouter's sign-in form (login_exchange). */
  async connectMode(environmentId: string, viewer: { id: string }): Promise<{ kind: 'oauth' } | { kind: 'login'; environment: { id: string; name: string; slug: string }; server: { name: string }; usernameLabel: string; host: string }> {
    const env = await this.environmentFor(environmentId, viewer);
    if (env.auth.type !== 'login_exchange') return { kind: 'oauth' };
    // tenant-scope: tenant-from-row (same environment, membership checked above)
    const srv = await this.d.db.selectFrom('environments as e').innerJoin('servers as s', 's.id', 'e.server_id').select('s.name').where('e.id', '=', env.id).where('e.tenant_id', '=', env.tenant_id).executeTakeFirst();
    let host = '';
    try {
      host = new URL(env.upstream.baseUrl).host;
    } catch {
      /* mock: or invalid */
    }
    return { kind: 'login', environment: { id: env.id, name: env.name, slug: env.slug }, server: { name: srv?.name ?? '' }, usernameLabel: env.auth.login?.usernameLabel ?? 'Username', host };
  }

  /**
   * `login_exchange` sign-in: posts the credentials to the API's login call once, stores only the returned
   * tokens. `rejected` carries the API's message for the form; the password is never stored or logged.
   */
  async login(environmentId: string, viewer: { id: string }, creds: { username: string; password: string }): Promise<{ ok: true } | { ok: false; rejected: string }> {
    const env = await this.environmentFor(environmentId, viewer);
    if (env.auth.type !== 'login_exchange' || !env.auth.login) throw AppError.conflict('This environment does not use login_exchange');
    try {
      const t = await exchangeLogin(this.d.fetch(env.allow_http === 1), env.upstream, env.auth.login, creds, this.d.clock.now());
      await this.save(env.tenant_id, env.id, viewer.id, t, null);
      this.d.audit.auth({ tenantId: env.tenant_id, userId: viewer.id, action: 'upstream_login.connect', reason: `environment ${env.id}` });
      return { ok: true };
    } catch (err) {
      if (err instanceof LoginRejected) {
        this.d.audit.auth({ tenantId: env.tenant_id, userId: viewer.id, action: 'upstream_login.rejected', reason: `environment ${env.id}` });
        return { ok: false, rejected: err.message };
      }
      this.d.log.warn({ err: { message: (err as Error).message }, environmentId: env.id }, 'upstream login failed');
      return { ok: false, rejected: `Sign-in could not be completed (${(err as Error).message.slice(0, 120)}). Contact your Neurouter administrator.` };
    }
  }

  /** The sign-in form of an environment open to customers (no Neurouter session: the API's own login decides). */
  async customerForm(environmentId: string): Promise<{ tenantId: string; environment: { id: string; name: string; slug: string }; server: { name: string }; usernameLabel: string; host: string }> {
    // tenant-scope: tenant-from-row (a public page: the environment id is the only input, and it must be open to customers)
    const owner = await this.d.db.selectFrom('environments').select(['tenant_id', 'auth']).where('id', '=', environmentId).executeTakeFirst();
    if (!owner || !isCustomerAccess(parseJsonColumn<UpstreamAuthDescriptor>(owner.auth))) throw AppError.notFound('Environment');
    const env = await this.environment(environmentId);
    if (env.status !== 'active') throw AppError.conflict('This service is not available right now');
    // tenant-scope: tenant-from-row (same environment)
    const srv = await this.d.db.selectFrom('environments as e').innerJoin('servers as s', 's.id', 'e.server_id').select(['s.name', 's.status']).where('e.id', '=', env.id).where('e.tenant_id', '=', env.tenant_id).executeTakeFirst();
    if (srv?.status !== 'active') throw AppError.conflict('This service is not available right now');
    let host = '';
    try {
      host = new URL(env.upstream.baseUrl).host;
    } catch {
      /* mock: or invalid */
    }
    return { tenantId: env.tenant_id, environment: { id: env.id, name: env.name, slug: env.slug }, server: { name: srv.name }, usernameLabel: env.auth.login?.usernameLabel ?? 'Username', host };
  }

  /**
   * Customer sign-in: the API's login call decides who the customer is (its JWT `sub`, else the name typed);
   * the customer is found or created and their API tokens stored. `existingOnly` (signing in again outside an
   * MCP authorization) refuses a first sign-in: a customer connects from their AI client first.
   */
  async customerLogin(environmentId: string, creds: { username: string; password: string }, opts: { existingOnly?: boolean; expectUserId?: string } = {}): Promise<{ ok: true; userId: string; tenantId: string } | { ok: false; rejected: string }> {
    const form = await this.customerForm(environmentId);
    const env = await this.environment(environmentId);
    if (!this.d.customers || env.auth.type !== 'login_exchange' || !env.auth.login) throw AppError.conflict('This environment is not open to customers');
    let tokens;
    try {
      tokens = await exchangeLogin(this.d.fetch(env.allow_http === 1), env.upstream, env.auth.login, creds, this.d.clock.now());
    } catch (err) {
      if (err instanceof LoginRejected) {
        this.d.audit.auth({ tenantId: env.tenant_id, userId: null, action: 'customer.sign_in_rejected', reason: `environment ${env.id}` });
        return { ok: false, rejected: err.message };
      }
      this.d.log.warn({ err: { message: (err as Error).message }, environmentId: env.id }, 'customer sign-in failed');
      return { ok: false, rejected: `Sign-in could not be completed (${(err as Error).message.slice(0, 120)}). Contact ${form.server.name || 'the service'}'s support.` };
    }
    const subject = customerSubject(tokens.access_token, creds.username);
    try {
      if (opts.existingOnly) {
        // tenant-scope: tenant-from-row (the environment's tenant)
        const known = await this.d.db.selectFrom('customer_identities').select('user_id').where('tenant_id', '=', env.tenant_id).where('environment_id', '=', env.id).where('subject', '=', subject).executeTakeFirst();
        if (!known || !(await this.d.customers.isActiveCustomer(env.tenant_id, env.id, known.user_id))) return { ok: false, rejected: known ? new CustomerBlocked().message : 'Connect from your AI agent first; this page only renews an existing connection.' };
        // a link from an agent (URL elicitation) is for the customer who runs it: another account would not help that agent
        if (opts.expectUserId && known.user_id !== opts.expectUserId) return { ok: false, rejected: 'You signed in with a different account than the one your AI agent uses.' };
      }
      const { userId } = await this.d.customers.signIn(env.tenant_id, env.id, subject, creds.username);
      await this.save(env.tenant_id, env.id, userId, tokens, null);
      this.d.audit.auth({ tenantId: env.tenant_id, userId, action: 'customer.sign_in', reason: `environment ${env.id}` });
      return { ok: true, userId, tenantId: env.tenant_id };
    } catch (err) {
      if (err instanceof CustomerBlocked) return { ok: false, rejected: err.message };
      throw err;
    }
  }

  /** Whether the user has a usable upstream connection (an active token that is unexpired or refreshable). */
  async connected(tenantId: string, environmentId: string, userId: string): Promise<boolean> {
    if (this.mcp) {
      // tenant-scope: tenant-from-row (filtered by the caller's resolved tenant)
      const e = await this.d.db.selectFrom('environments').select(['auth']).where('id', '=', environmentId).where('tenant_id', '=', tenantId).executeTakeFirst();
      if (parseJsonColumn<UpstreamAuthDescriptor>(e?.auth)?.type === 'mcp_oauth') return this.mcp.connected(tenantId, environmentId, userId);
    }
    const row = await this.d.db.selectFrom('upstream_tokens').select(['status', 'expires_at', 'refresh_ciphertext']).where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', userId).executeTakeFirst();
    if (!row || row.status !== 'active') return false;
    return row.expires_at === null || Number(row.expires_at) > this.d.clock.now() || row.refresh_ciphertext !== null;
  }

  /** True when the environment uses per-user upstream sign-in and this user has no usable connection yet. */
  async needsConnection(tenantId: string, environmentId: string, userId: string): Promise<boolean> {
    // tenant-scope: tenant-from-row (filtered by the caller's resolved tenant)
    const e = await this.d.db.selectFrom('environments').select(['auth']).where('id', '=', environmentId).where('tenant_id', '=', tenantId).executeTakeFirst();
    if (!e || !usesPerUserConnection(parseJsonColumn<UpstreamAuthDescriptor>(e.auth))) return false;
    return !(await this.connected(tenantId, environmentId, userId));
  }

  /** The API rejected the user's token (401 / UNAUTHENTICATED): expire it so the next call refreshes or asks to reconnect. */
  async markStale(tenantId: string, environmentId: string, userId: string): Promise<void> {
    await this.d.db.updateTable('upstream_tokens').set({ expires_at: this.d.clock.now(), updated_at: this.d.clock.now() }).where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', userId).execute();
  }

  private async clientSecret(env: { id: string; tenant_id: string }, auth: UpstreamAuthDescriptor): Promise<string | null> {
    return auth.clientSecret ? this.d.secrets(auth.clientSecret, { tenantId: env.tenant_id, environmentId: env.id }) : null;
  }

  /** Starts a connection: single-use state bound to the user (10 min) + PKCE S256. Returns the upstream authorize URL. */
  async authorizeUrl(environmentId: string, viewer: { id: string }, returnTo: string | undefined, opts: { stepUp?: boolean } = {}): Promise<string> {
    // membership of the environment's tenant first (spec §3.5): another tenant's environment reads exactly like an unknown one
    const env = await this.environmentFor(environmentId, viewer);
    if (env.auth.type === 'mcp_oauth') {
      if (!this.mcp) throw AppError.conflict('MCP upstreams are turned off on this deployment');
      return this.mcp.authorizeUrl(environmentId, viewer, returnTo, opts.stepUp ? 'step_up' : 'connect');
    }
    if (env.auth.type !== 'oauth_passthrough' || !env.auth.authorizationUrl || !env.auth.tokenUrl || !env.auth.clientId) throw AppError.conflict('This environment does not use per-user OAuth (oauth_passthrough broker mode)');
    const state = randomToken(32);
    const verifier = randomToken(48);
    const hash = hmacSha256(this.d.pepper, state);
    const sealed = await this.d.envelope.seal(env.tenant_id, Buffer.from(verifier), stateAad(hash.toString('hex')));
    await this.d.db
      .insertInto('upstream_oauth_states')
      .values({
        state_hash: hash,
        tenant_id: env.tenant_id,
        user_id: viewer.id,
        environment_id: env.id,
        code_verifier_enc: Buffer.concat([Buffer.from(sealed.dekId.padEnd(36).slice(0, 36)), pack(sealed)]),
        redirect_after: returnTo && isSafeReturnTo(returnTo) && !returnTo.startsWith('/api/') ? returnTo : '/connect',
        expires_at: this.d.clock.now() + UPSTREAM_STATE_TTL_MS,
      })
      .execute();
    const u = new URL(env.auth.authorizationUrl!);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', env.auth.clientId!);
    u.searchParams.set('redirect_uri', this.callbackUrl);
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', s256(verifier));
    u.searchParams.set('code_challenge_method', 'S256');
    if (env.auth.scopes?.length) u.searchParams.set('scope', env.auth.scopes.join(' '));
    return u.toString();
  }

  /** `/oauth/upstream/callback`: state (single use, same user) → code exchange with PKCE → encrypted tokens. Returns where to send the browser. */
  async callback(q: Record<string, string | undefined>, viewer: { id: string } | null): Promise<string> {
    const fail = (to: string, code: string, envId?: string) => {
      const u = new URL(to, 'http://x');
      u.searchParams.set('error', code);
      if (envId) u.searchParams.set('environment', envId);
      return `${u.pathname}${u.search}`;
    };
    if (!q.state) return fail('/connect', 'invalid_state');
    // an MCP sign-in's state lives in its own table (it carries the issuer, resource and client)
    if (this.mcp && (await this.mcp.ownsState(q.state))) return this.mcp.callback(q, viewer);
    const hash = hmacSha256(this.d.pepper, q.state);
    // tenant-scope: by-secret-hash
    const row = await this.d.db.selectFrom('upstream_oauth_states').selectAll().where('state_hash', '=', hash).executeTakeFirst();
    if (!row) return fail('/connect', 'invalid_state');
    // tenant-scope: by-secret-hash
    await this.d.db.deleteFrom('upstream_oauth_states').where('state_hash', '=', hash).execute();
    const back = row.redirect_after;
    if (!viewer || viewer.id !== row.user_id) return fail(back, 'session_mismatch', row.environment_id);
    if (Number(row.expires_at) <= this.d.clock.now()) return fail(back, 'expired', row.environment_id);
    if (q.error) return fail(back, /^[a-z_]{1,64}$/.test(q.error) ? q.error : 'upstream_error', row.environment_id);
    if (!q.code) return fail(back, 'invalid_request', row.environment_id);
    try {
      const env = await this.environment(row.environment_id);
      if (env.tenant_id !== row.tenant_id || !(await this.d.isMember(env.tenant_id, viewer.id))) return fail(back, 'session_mismatch', row.environment_id);
      const dekId = row.code_verifier_enc.subarray(0, 36).toString().trim();
      const verifier = (await this.d.envelope.open(row.tenant_id, { dekId, ...unpack(row.code_verifier_enc.subarray(36)) }, stateAad(hash.toString('hex')))).toString();
      const tokens = await this.tokenRequest(env, env.auth, env.allow_http === 1, { grant_type: 'authorization_code', code: q.code, redirect_uri: this.callbackUrl, code_verifier: verifier });
      await this.save(env.tenant_id, env.id, row.user_id, tokens, null);
      this.d.audit.auth({ tenantId: env.tenant_id, userId: viewer.id, action: 'upstream_oauth.connect', reason: `environment ${env.id}` });
      const u = new URL(back, 'http://x');
      u.searchParams.set('connected', env.id);
      return `${u.pathname}${u.search}`;
    } catch (err) {
      this.d.log.warn({ err, environmentId: row.environment_id }, 'upstream OAuth callback failed');
      return fail(back, 'token_exchange_failed', row.environment_id);
    }
  }

  private async tokenRequest(env: { id: string; tenant_id: string }, auth: UpstreamAuthDescriptor, allowHttp: boolean, params: Record<string, string>): Promise<TokenResponse> {
    const body = new URLSearchParams({ ...params, client_id: auth.clientId! });
    const secret = await this.clientSecret(env, auth);
    if (secret) body.set('client_secret', secret);
    const res = await this.d.fetch(allowHttp)(auth.tokenUrl!, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: body.toString() });
    const json = (await res.json().catch(() => ({}))) as Partial<TokenResponse> & { error?: string; authed_user?: Partial<TokenResponse> };
    const token = res.ok ? userTokenOf(json) : null;
    if (!token) throw Object.assign(new Error(`token endpoint answered ${res.status}${json.error ? ` (${json.error})` : res.ok ? ' without an access token' : ''}`), { oauthError: json.error ?? null });
    return token;
  }

  /** Encrypts and upserts the user's tokens (keeps the old refresh token when the AS does not rotate). */
  async save(tenantId: string, envId: string, userId: string, t: TokenResponse, previousRefresh: string | null): Promise<void> {
    const now = this.d.clock.now();
    const access = await this.d.envelope.seal(tenantId, Buffer.from(t.access_token), tokenAad(envId, userId, 'access'));
    const refreshValue = t.refresh_token ?? previousRefresh;
    const refresh = refreshValue ? await this.d.envelope.seal(tenantId, Buffer.from(refreshValue), tokenAad(envId, userId, 'refresh')) : null;
    const values = {
      dek_id: access.dekId,
      access_nonce: access.nonce,
      access_ciphertext: access.ciphertext,
      refresh_nonce: refresh?.nonce ?? null,
      refresh_ciphertext: refresh?.ciphertext ?? null,
      scopes: t.scope ?? '',
      expires_at: t.expires_in ? now + Number(t.expires_in) * 1000 : null,
      status: 'active' as const,
      updated_at: now,
    };
    await this.d.db
      .insertInto('upstream_tokens')
      .values({ id: newId(), tenant_id: tenantId, environment_id: envId, user_id: userId, created_at: now, ...values })
      .onConflict((oc) => oc.columns(['tenant_id', 'environment_id', 'user_id']).doUpdateSet(values))
      .execute();
  }

  private async readRefresh(row: { tenant_id: string; dek_id: string; refresh_nonce: Buffer | null; refresh_ciphertext: Buffer | null; environment_id: string; user_id: string }): Promise<string | null> {
    if (!row.refresh_ciphertext || !row.refresh_nonce) return null;
    return (await this.d.envelope.open(row.tenant_id, { dekId: row.dek_id, nonce: row.refresh_nonce, ciphertext: row.refresh_ciphertext }, tokenAad(row.environment_id, row.user_id, 'refresh'))).toString('utf8');
  }

  /** The data plane's `UpstreamTokenSource`: decrypts the user's token, refreshing it first when it is about to expire. */
  token: UpstreamTokenSource = async (tenantId, environmentId, userId) => {
    let row = await this.d.db.selectFrom('upstream_tokens').selectAll().where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', userId).executeTakeFirst();
    if (!row || row.status !== 'active') return null;
    if (row.expires_at !== null && Number(row.expires_at) - this.d.clock.now() <= REFRESH_SKEW_MS) {
      const r = await this.refresh(tenantId, environmentId, userId).catch((err: unknown) => {
        this.d.log.warn({ err, environmentId }, 'upstream token refresh failed');
        return 'failed' as const;
      });
      if (r === 'failed' || r === 'no_refresh_token') return Number(row.expires_at) > this.d.clock.now() ? this.decryptAccess(row) : null;
      row = await this.d.db.selectFrom('upstream_tokens').selectAll().where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', userId).executeTakeFirst();
      if (!row || row.status !== 'active') return null;
    }
    return this.decryptAccess(row);
  };

  private async decryptAccess(row: { tenant_id: string; dek_id: string; access_nonce: Buffer; access_ciphertext: Buffer; environment_id: string; user_id: string }): Promise<string> {
    return (await this.d.envelope.open(row.tenant_id, { dekId: row.dek_id, nonce: row.access_nonce, ciphertext: row.access_ciphertext }, tokenAad(row.environment_id, row.user_id, 'access'))).toString('utf8');
  }

  /** Refreshes one user's token under a cluster-wide lock. `invalid_grant` → `refresh_failed` (user must reconnect). */
  async refresh(tenantId: string, environmentId: string, userId: string): Promise<'refreshed' | 'fresh' | 'failed' | 'no_refresh_token'> {
    return this.d.coord.withLock(`upstream-refresh:${environmentId}:${userId}`, 30_000, async () => {
      const row = await this.d.db.selectFrom('upstream_tokens').selectAll().where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', userId).executeTakeFirst();
      if (!row || row.status !== 'active') return 'failed';
      if (row.expires_at === null || Number(row.expires_at) - this.d.clock.now() > REFRESH_SKEW_MS) return 'fresh';
      const refreshToken = await this.readRefresh(row);
      if (!refreshToken) return 'no_refresh_token';
      const env = await this.environment(environmentId);
      try {
        const t =
          env.auth.type === 'login_exchange' && env.auth.login
            ? await exchangeRefresh(this.d.fetch(env.allow_http === 1), env.upstream, env.auth.login, refreshToken, this.d.clock.now())
            : await this.tokenRequest(env, env.auth, env.allow_http === 1, { grant_type: 'refresh_token', refresh_token: refreshToken });
        await this.save(env.tenant_id, env.id, userId, t, refreshToken);
        return 'refreshed';
      } catch (err) {
        if (err instanceof LoginRejected) {
          await this.d.db.updateTable('upstream_tokens').set({ status: 'refresh_failed', updated_at: this.d.clock.now() }).where('id', '=', row.id).where('tenant_id', '=', tenantId).execute();
          return 'failed';
        }
        const code = (err as { oauthError?: string | null }).oauthError;
        if (code === 'invalid_grant' || code === 'invalid_client' || code === 'unauthorized_client') {
          await this.d.db.updateTable('upstream_tokens').set({ status: 'refresh_failed', updated_at: this.d.clock.now() }).where('id', '=', row.id).where('tenant_id', '=', tenantId).execute();
          return 'failed';
        }
        throw err;
      }
    });
  }

  async disconnect(tenantId: string, environmentId: string, userId: string): Promise<void> {
    if (this.mcp) await this.d.sessionsGone?.(tenantId, environmentId, `user:${userId}`);
    await this.d.db.deleteFrom('upstream_tokens').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', userId).execute();
    this.d.audit.auth({ tenantId, userId, action: 'upstream_oauth.disconnect', reason: `environment ${environmentId}` });
  }

  async cleanupStates(now = this.d.clock.now()): Promise<number> {
    // tenant-scope: system-job (expired states of every tenant)
    const res = await this.d.db.deleteFrom('upstream_oauth_states').where('expires_at', '<', now).executeTakeFirst();
    return Number(res.numDeletedRows) + (this.mcp ? await this.mcp.cleanupStates(now) : 0);
  }
}
