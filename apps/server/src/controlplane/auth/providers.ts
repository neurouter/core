import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

/** Built-in sign-in providers (besides the generic OIDC_* provider). */
export type SocialProviderId = 'google' | 'github' | 'microsoft';

/**
 * What a provider vouches for after a successful code exchange. `email` is null unless the provider
 * says the address is verified (`emailUnverifiedReason` then says why it was dropped).
 */
export interface ProviderIdentity {
  /** Stable, provider-scoped user id (`user_identities.subject`). */
  subject: string;
  /** Issuer recorded on the user row (`users.oidc_issuer`). */
  issuer: string;
  email: string | null;
  emailUnverifiedReason: string | null;
  name: string | null;
  /** The verified ID token's claims (Google, Microsoft), for the IdP groups mapping; GitHub has no ID token (none). */
  claims?: Record<string, unknown>;
}

export interface SocialProvider {
  readonly id: SocialProviderId;
  readonly displayName: string;
  authorizationUrl(p: { redirectUri: string; state: string; nonce: string; codeChallenge: string }): string;
  /** Exchanges the code (PKCE verifier, nonce for ID tokens) and returns the verified identity. Throws on any check failure. */
  exchange(p: { code: string; redirectUri: string; codeVerifier: string; nonce: string }): Promise<ProviderIdentity>;
}

export class ProviderError extends Error {}

type Fetch = typeof fetch;

export interface ProviderOptions {
  clientId: string;
  clientSecret: string;
  /** Tests: a fetch that reaches the mocked endpoints. */
  fetch?: Fetch;
  /** Tests: endpoint overrides (mock token endpoint, JWKS, API). */
  endpoints?: Partial<Record<'authorize' | 'token' | 'jwks' | 'api', string>>;
  timeoutMs?: number;
}

const TIMEOUT_MS = 10_000;

async function postForm(f: Fetch, url: string, form: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown>> {
  const res = await f(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ProviderError(`token endpoint answered ${res.status} without JSON`);
  }
  if (!res.ok || typeof body.error === 'string') throw new ProviderError(`token endpoint: ${String(body.error ?? res.status).slice(0, 64)}`);
  return body;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const truthy = (v: unknown): boolean => v === true || v === 'true' || v === 1;

/** Shared authorization-code + PKCE + ID-token flow of the two OIDC providers. */
abstract class IdTokenProvider implements SocialProvider {
  abstract readonly id: SocialProviderId;
  abstract readonly displayName: string;
  protected readonly f: Fetch;
  private jwks: JWTVerifyGetKey | null = null;

  constructor(
    protected readonly o: ProviderOptions,
    private readonly ep: { authorize: string; token: string; jwks: string },
    private readonly scope: string,
  ) {
    this.f = o.fetch ?? fetch;
  }

  authorizationUrl(p: { redirectUri: string; state: string; nonce: string; codeChallenge: string }): string {
    const u = new URL(this.ep.authorize);
    u.search = new URLSearchParams({ response_type: 'code', client_id: this.o.clientId, redirect_uri: p.redirectUri, scope: this.scope, state: p.state, nonce: p.nonce, code_challenge: p.codeChallenge, code_challenge_method: 'S256', ...this.extraAuthParams() }).toString();
    return u.toString();
  }

  protected extraAuthParams(): Record<string, string> {
    return {};
  }

  private keys(): JWTVerifyGetKey {
    this.jwks ??= createRemoteJWKSet(new URL(this.ep.jwks), { timeoutDuration: this.o.timeoutMs ?? TIMEOUT_MS, ...(this.o.fetch ? { [customFetch]: this.o.fetch } : {}) });
    return this.jwks;
  }

  async exchange(p: { code: string; redirectUri: string; codeVerifier: string; nonce: string }): Promise<ProviderIdentity> {
    const tokens = await postForm(this.f, this.ep.token, { grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, client_id: this.o.clientId, client_secret: this.o.clientSecret, code_verifier: p.codeVerifier }, this.o.timeoutMs ?? TIMEOUT_MS);
    const idToken = str(tokens.id_token);
    if (!idToken) throw new ProviderError('no id_token in the token response');
    let claims: JWTPayload;
    try {
      // signature (provider JWKS), audience = our client id, exp/nbf/iat; the issuer is checked per provider below
      ({ payload: claims } = await jwtVerify(idToken, this.keys(), { audience: this.o.clientId, algorithms: ['RS256'], clockTolerance: 60, requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat'] }));
    } catch (err) {
      throw new ProviderError(`id_token rejected: ${(err as Error).message.slice(0, 100)}`);
    }
    if (claims.nonce !== p.nonce) throw new ProviderError('id_token nonce mismatch');
    // an ID token issued to several audiences must name us as the authorized party (OIDC Core §3.1.3.7)
    if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== this.o.clientId) throw new ProviderError('id_token azp mismatch');
    this.checkIssuer(claims);
    return { ...this.identity(claims), claims: { ...claims } };
  }

  protected abstract checkIssuer(claims: JWTPayload): void;
  protected abstract identity(claims: JWTPayload): ProviderIdentity;
}

/** Google (OpenID Connect). Only `email_verified: true` addresses are accepted. */
export class GoogleProvider extends IdTokenProvider {
  readonly id = 'google' as const;
  readonly displayName = 'Google';
  static readonly ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

  constructor(o: ProviderOptions) {
    super(o, { authorize: o.endpoints?.authorize ?? 'https://accounts.google.com/o/oauth2/v2/auth', token: o.endpoints?.token ?? 'https://oauth2.googleapis.com/token', jwks: o.endpoints?.jwks ?? 'https://www.googleapis.com/oauth2/v3/certs' }, 'openid email profile');
  }

  protected override extraAuthParams(): Record<string, string> {
    return { prompt: 'select_account' };
  }

  protected checkIssuer(claims: JWTPayload): void {
    if (!GoogleProvider.ISSUERS.includes(String(claims.iss))) throw new ProviderError('id_token issuer is not Google');
  }

  protected identity(claims: JWTPayload): ProviderIdentity {
    const email = str(claims.email)?.toLowerCase() ?? null;
    const verified = truthy(claims.email_verified);
    return { subject: claims.sub!, issuer: 'https://accounts.google.com', email: email && verified ? email : null, emailUnverifiedReason: !email ? 'no_email' : verified ? null : 'google_email_not_verified', name: str(claims.name) };
  }
}

/** The Microsoft personal-account (MSA) tenant id. */
export const MSA_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Microsoft identity platform v2.0 (Entra ID work/school and personal accounts).
 *
 * - Issuer: with `common`/`organizations`/`consumers` the issuer is per tenant. The token's `iss` must be
 *   exactly `https://login.microsoftonline.com/{tid}/v2.0` for the token's own `tid` claim (the documented
 *   multi-tenant check), and `tid` must fit MICROSOFT_TENANT (a tenant id: equal; `consumers`: the MSA
 *   tenant; `organizations`: anything else).
 * - Subject: `{tid}:{oid}` (the immutable object id within its tenant, not the per-app pairwise `sub`).
 * - Email: Microsoft's `email` claim is not verified by default (the "nOAuth" account-takeover class).
 *   It is used only when the token carries the `xms_edov` optional claim ("email domain owner verified")
 *   set to true; otherwise the sign-in is refused. The app registration must add the `email` and
 *   `xms_edov` optional claims to the ID token (docs/sign-in.md).
 */
export class MicrosoftProvider extends IdTokenProvider {
  readonly id = 'microsoft' as const;
  readonly displayName = 'Microsoft';
  private readonly loginBase: string;

  constructor(
    o: ProviderOptions,
    private readonly tenant: string = 'common',
    /** Tests: the issuer host (`https://login.microsoftonline.com`). */
    issuerBase = 'https://login.microsoftonline.com',
  ) {
    const base = issuerBase.replace(/\/$/, '');
    const t = encodeURIComponent(tenant);
    super(o, { authorize: o.endpoints?.authorize ?? `${base}/${t}/oauth2/v2.0/authorize`, token: o.endpoints?.token ?? `${base}/${t}/oauth2/v2.0/token`, jwks: o.endpoints?.jwks ?? `${base}/${t}/discovery/v2.0/keys` }, 'openid email profile');
    this.loginBase = base;
  }

  protected override extraAuthParams(): Record<string, string> {
    return { prompt: 'select_account', response_mode: 'query' };
  }

  protected checkIssuer(claims: JWTPayload): void {
    const tid = typeof claims.tid === 'string' ? claims.tid.toLowerCase() : '';
    if (!GUID.test(tid)) throw new ProviderError('id_token has no tenant id (tid)');
    if (claims.iss !== `${this.loginBase}/${tid}/v2.0`) throw new ProviderError('id_token issuer does not match its tenant');
    const t = this.tenant.toLowerCase();
    if (t === 'consumers' && tid !== MSA_TENANT_ID) throw new ProviderError('only personal Microsoft accounts may sign in');
    if (t === 'organizations' && tid === MSA_TENANT_ID) throw new ProviderError('only work or school accounts may sign in');
    if (GUID.test(t) && tid !== t) throw new ProviderError('id_token is from another tenant');
  }

  protected identity(claims: JWTPayload): ProviderIdentity {
    const tid = String(claims.tid).toLowerCase();
    const oid = str(claims.oid);
    if (!oid) throw new ProviderError('id_token has no object id (oid); request the profile scope');
    const email = str(claims.email)?.toLowerCase() ?? null;
    const verified = truthy(claims.xms_edov);
    return { subject: `${tid}:${oid.toLowerCase()}`, issuer: String(claims.iss), email: email && verified ? email : null, emailUnverifiedReason: !email ? 'no_email' : verified ? null : 'microsoft_email_not_verified', name: str(claims.name) };
  }
}

/**
 * GitHub (OAuth 2.0 with PKCE; there is no ID token, so no nonce). The user is `/user`'s numeric `id`;
 * the email is the account's **primary, verified** address from `/user/emails` (scope `user:email`),
 * never the public profile email.
 */
export class GitHubProvider implements SocialProvider {
  readonly id = 'github' as const;
  readonly displayName = 'GitHub';
  private readonly f: Fetch;
  private readonly ep: { authorize: string; token: string; api: string };

  constructor(private readonly o: ProviderOptions) {
    this.f = o.fetch ?? fetch;
    this.ep = { authorize: o.endpoints?.authorize ?? 'https://github.com/login/oauth/authorize', token: o.endpoints?.token ?? 'https://github.com/login/oauth/access_token', api: (o.endpoints?.api ?? 'https://api.github.com').replace(/\/$/, '') };
  }

  authorizationUrl(p: { redirectUri: string; state: string; nonce: string; codeChallenge: string }): string {
    const u = new URL(this.ep.authorize);
    u.search = new URLSearchParams({ client_id: this.o.clientId, redirect_uri: p.redirectUri, scope: 'read:user user:email', state: p.state, code_challenge: p.codeChallenge, code_challenge_method: 'S256', allow_signup: 'true' }).toString();
    return u.toString();
  }

  private async api<T>(path: string, token: string): Promise<T> {
    const res = await this.f(`${this.ep.api}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'neurouter' },
        signal: AbortSignal.timeout(this.o.timeoutMs ?? TIMEOUT_MS),
    });
    if (!res.ok) throw new ProviderError(`GitHub API ${path} answered ${res.status}`);
    return (await res.json()) as T;
  }

  async exchange(p: { code: string; redirectUri: string; codeVerifier: string; nonce: string }): Promise<ProviderIdentity> {
    const tokens = await postForm(this.f, this.ep.token, { client_id: this.o.clientId, client_secret: this.o.clientSecret, code: p.code, redirect_uri: p.redirectUri, code_verifier: p.codeVerifier }, this.o.timeoutMs ?? TIMEOUT_MS);
    const token = str(tokens.access_token);
    if (!token) throw new ProviderError('no access_token in the token response');
    const user = await this.api<{ id?: unknown; login?: unknown; name?: unknown }>('/user', token);
    if (typeof user.id !== 'number' && typeof user.id !== 'string') throw new ProviderError('GitHub /user has no id');
    const emails = await this.api<Array<{ email?: unknown; primary?: unknown; verified?: unknown }>>('/user/emails', token);
    const list = Array.isArray(emails) ? emails : [];
    const primary = list.find((e) => e.primary === true);
    const email = primary && primary.verified === true ? (str(primary.email)?.toLowerCase() ?? null) : null;
    return { subject: String(user.id), issuer: 'https://github.com', email, emailUnverifiedReason: email ? null : primary ? 'github_primary_email_not_verified' : 'no_email', name: str(user.name) ?? str(user.login) };
  }
}

/** Builds the enabled social providers from the env (client ids and secrets validated by the env schema); `fetchImpl`: the gateway's outbound fetch (SSRF guard, egress proxy). */
export function socialProvidersFromEnv(env: Record<string, unknown>, enabled: readonly string[], fetchImpl?: Fetch): Map<SocialProviderId, SocialProvider> {
  const out = new Map<SocialProviderId, SocialProvider>();
  const cred = (id: string, secret: string) => ({ clientId: String(env[id] ?? ''), clientSecret: String(env[secret] ?? ''), ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  if (enabled.includes('google')) out.set('google', new GoogleProvider(cred('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET')));
  if (enabled.includes('github')) out.set('github', new GitHubProvider(cred('GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET')));
  if (enabled.includes('microsoft')) out.set('microsoft', new MicrosoftProvider(cred('MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'), String(env.MICROSOFT_TENANT ?? 'common')));
  return out;
}
