import { timingSafeEqual } from 'node:crypto';
import type { Kysely } from 'kysely';
import * as oidc from 'openid-client';
import { isSafeReturnTo, type LoginErrorCode, type Role } from '@neurouter/shared';
import { INSTANCE_SCOPE_ID } from '../../kernel/tenancy/index.js';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { MainDB } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { randomToken, sha256 } from '../../kernel/lib/crypto.js';
import { pack, unpack } from '../../kernel/secrets/envelope.js';
import type { EnvelopeService } from '../../kernel/secrets/envelope.service.js';
import type { IdentityService } from '../../kernel/identity/service.js';
import type { UsersService } from '../users/users.service.js';
import type { OidcProvider } from './oidc.js';
import type { ProviderIdentity, SocialProvider, SocialProviderId } from './providers.js';

export interface LoginConfig {
  /** Redirect URI of the 0.5.1 routes (`PUBLIC_URL/api/auth/oidc/callback`). */
  redirectUri: string;
  /** `PUBLIC_URL`: provider callbacks are `PUBLIC_URL/auth/callback/<provider>`. */
  publicUrl?: string;
  scopes: string;
  groupsClaim: string;
  adminGroups: readonly string[];
  defaultRole: Role;
  allowedEmailDomains: readonly string[];
  /** An email with a pending invite may sign in outside `allowedEmailDomains` (multi-tenancy spec §2.4). */
  invited?: (email: string) => Promise<boolean>;
  /** OIDC_* provider only: treat a missing `email_verified` claim as verified (OIDC_ASSUME_EMAIL_VERIFIED; default false). */
  assumeEmailVerified?: boolean;
}

/** A console sign-in provider: the OIDC_* provider or a built-in social one. */
export type LoginProvider = 'oidc' | SocialProviderId;

/**
 * Which flow a start/callback belongs to. `legacy`: the 0.5.1 routes `/api/auth/oidc/start|callback` (OIDC_*
 * provider, registered redirect URI `PUBLIC_URL/api/auth/oidc/callback`); otherwise `/auth/login/<provider>` and
 * `/auth/callback/<provider>`. `binding` is the browser-binding cookie value (the state is only accepted in the
 * browser that started the sign-in).
 */
export interface LoginFlow {
  provider: LoginProvider;
  legacy?: boolean;
  binding?: string | null;
}

export type LoginOutcome =
  | { ok: true; userId: string; returnTo: string; idToken: string | null; provider: LoginProvider }
  | { ok: false; error: Exclude<LoginErrorCode, 'session_expired'>; reason: string };

const STATE_TTL_MS = 10 * 60_000;
const stateAad = (stateHashHex: string) => `neurouter:oidc-state:${stateHashHex}`;
/** Browser-binding cookie values are random 32-byte tokens (base64url, 43 chars). */
const BINDING_RE = /^[A-Za-z0-9_-]{32,128}$/;

/** Role from claims (§13.1): admin when a group claim is in OIDC_ADMIN_GROUPS, else OIDC_DEFAULT_ROLE (bootstrap email handled by UsersService). */
export function roleFromClaims(claims: Record<string, unknown>, cfg: Pick<LoginConfig, 'groupsClaim' | 'adminGroups' | 'defaultRole'>): Role {
  const raw = claims[cfg.groupsClaim];
  const groups = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? raw.split(/[ ,]+/) : [];
  return groups.some((g) => cfg.adminGroups.includes(g)) ? 'admin' : cfg.defaultRole;
}

/**
 * Console sign-in (ADAPT Hub auth/web/login.ts): the OIDC_* provider and the built-in Google, GitHub and
 * Microsoft providers. Every flow: state + PKCE (verifier sealed with the envelope key) + nonce (ID-token
 * providers), single-use state bound to the starting browser, verified email only, email-domain allow-list,
 * user upsert by provider identity (then verified email).
 */
export class LoginService {
  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly clock: Clock,
    private readonly envelope: EnvelopeService,
    private readonly users: UsersService,
    private readonly audit: AuditRecorder,
    private readonly cfg: LoginConfig,
    private readonly provider: OidcProvider | null,
    private readonly social: ReadonlyMap<SocialProviderId, SocialProvider> = new Map(),
    /** Stores the verified claims of each sign-in for the IdP groups mapping (Cedar design §5.5). */
    private readonly identity: Pick<IdentityService, 'capture'> | null = null,
  ) {}

  get oidcEnabled(): boolean {
    return this.provider !== null;
  }

  /** Enabled providers in a stable order (the OIDC_* provider first, as in 0.5.1). */
  get providers(): LoginProvider[] {
    return [...(this.provider ? (['oidc'] as const) : []), ...(['google', 'github', 'microsoft'] as const).filter((p) => this.social.has(p))];
  }

  enabled(p: string): p is LoginProvider {
    return (this.providers as string[]).includes(p);
  }

  displayName(p: SocialProviderId): string {
    return this.social.get(p)?.displayName ?? p;
  }

  private redirectUriFor(flow: LoginFlow): string {
    if (flow.legacy) return this.cfg.redirectUri;
    const base = this.cfg.publicUrl ?? new URL(this.cfg.redirectUri).origin;
    return `${base}/auth/callback/${flow.provider}`;
  }

  /** A new browser-binding value (the route stores it in a short-lived cookie). */
  static newBinding(): string {
    return randomToken(32);
  }

  async start(returnTo: string | undefined, flow: LoginFlow = { provider: 'oidc', legacy: true }): Promise<{ url: string; binding: string }> {
    if (!this.enabled(flow.provider)) throw new Error(`sign-in provider ${flow.provider} is not configured`);
    const binding = flow.binding && BINDING_RE.test(flow.binding) ? flow.binding : LoginService.newBinding();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const stateHash = sha256(state);
    // sign-in happens before any tenant is known: the login state is sealed under the instance scope
    const sealed = await this.envelope.seal(INSTANCE_SCOPE_ID, Buffer.from(verifier), stateAad(stateHash.toString('hex')));
    await this.db
      .insertInto('oidc_login_states')
      .values({
        state_hash: stateHash,
        code_verifier_enc: Buffer.concat([Buffer.from(sealed.dekId.padEnd(36).slice(0, 36)), pack(sealed)]),
        nonce,
        return_to: isSafeReturnTo(returnTo) ? returnTo : '/',
        expires_at: this.clock.now() + STATE_TTL_MS,
        provider: flow.legacy ? null : flow.provider,
        browser_hash: sha256(binding),
      })
      .execute();
    const redirectUri = this.redirectUriFor(flow);
    const url =
      flow.provider === 'oidc'
        ? await this.provider!.authorizationUrl({ redirectUri, scope: this.cfg.scopes, state, nonce, codeChallenge: challenge })
        : this.social.get(flow.provider)!.authorizationUrl({ redirectUri, state, nonce, codeChallenge: challenge });
    return { url, binding };
  }

  async finish(currentUrl: URL, flow: LoginFlow = { provider: 'oidc', legacy: true }, meta: { ip?: string | null; userAgent?: string | null } = {}): Promise<LoginOutcome> {
    const fail = (error: Exclude<LoginErrorCode, 'session_expired'>, reason: string, userId: string | null = null): LoginOutcome => {
      this.audit.auth({ tenantId: null, userId, action: 'auth.login', status: 'blocked', reason: `${flow.provider}:${reason}`.slice(0, 200), ip: meta.ip ?? null, userAgent: meta.userAgent ?? null });
      return { ok: false, error, reason };
    };
    if (!this.enabled(flow.provider)) return fail('idp_error', `${flow.provider}_not_configured`);
    const state = currentUrl.searchParams.get('state');
    if (!state) return fail('idp_error', 'missing_state');
    const stateHash = sha256(state);
    const row = await this.db.selectFrom('oidc_login_states').selectAll().where('state_hash', '=', stateHash).executeTakeFirst();
    if (!row) return fail('idp_error', 'unknown_state');
    // single use: the row is gone before anything else is checked (a replayed callback reads as unknown_state)
    const del = await this.db.deleteFrom('oidc_login_states').where('state_hash', '=', stateHash).executeTakeFirst();
    if (Number(del.numDeletedRows ?? 0) !== 1) return fail('idp_error', 'unknown_state');
    if (row.expires_at <= this.clock.now()) return fail('idp_error', 'state_expired');
    if ((row.provider ?? null) !== (flow.legacy ? null : flow.provider)) return fail('idp_error', 'provider_mismatch');
    // the state is only valid in the browser that started the sign-in (login CSRF / leaked callback URLs)
    if (!row.browser_hash || !flow.binding || !BINDING_RE.test(flow.binding) || !timingSafeEqual(row.browser_hash, sha256(flow.binding))) return fail('idp_error', 'browser_mismatch');
    const idpError = currentUrl.searchParams.get('error');
    if (idpError) return fail(idpError === 'access_denied' ? 'access_denied' : 'idp_error', `idp:${idpError.slice(0, 64)}`);
    let verifier: string;
    try {
      const dekId = row.code_verifier_enc.subarray(0, 36).toString().trim();
      const sealed = unpack(row.code_verifier_enc.subarray(36));
      verifier = (await this.envelope.open(INSTANCE_SCOPE_ID, { dekId, ...sealed }, stateAad(stateHash.toString('hex')))).toString();
    } catch {
      return fail('idp_error', 'state_decrypt_failed');
    }
    if (flow.provider !== 'oidc') return this.finishSocial(currentUrl, flow.provider, row, verifier, fail, meta);

    let claims: Record<string, unknown>;
    let idToken: string | null;
    let idTokenClaims: Record<string, unknown> | undefined;
    try {
      ({ claims, idToken, idTokenClaims } = await this.provider!.callback(currentUrl, { codeVerifier: verifier, state, nonce: row.nonce }));
    } catch (err) {
      return fail('idp_error', `callback_failed:${(err as Error).message.slice(0, 120)}`);
    }
    const sub = typeof claims.sub === 'string' ? claims.sub : null;
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null;
    if (!sub || !email) return fail('access_denied', 'missing_sub_or_email');
    // a missing `email_verified` is unverified (0.5.2): some IdPs (Microsoft's `common` endpoint) let users put any
    // address in `email`. OIDC_ASSUME_EMAIL_VERIFIED=true is the operator's explicit opt-out for an IdP that
    // never sends the claim and only issues addresses it controls (e.g. a single-tenant enterprise IdP).
    const verified = claims.email_verified === true || claims.email_verified === 'true' || (claims.email_verified === undefined && this.cfg.assumeEmailVerified === true);
    if (!verified) return fail('email_not_verified', claims.email_verified === undefined ? 'email_verified_missing' : 'email_not_verified');
    if (!(await this.emailAllowed(email))) return fail('domain_not_allowed', 'email_domain_not_allowed');
    const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim().slice(0, 200) : email.split('@')[0]!;
    const user = await this.users.upsertOidc({ email, name, issuer: this.provider!.issuer, subject: sub, role: roleFromClaims(claims, this.cfg) });
    if (user.status !== 'active') return fail('disabled', 'user_disabled', user.id);
    // groups and mapped claims: the verified ID token only (userinfo is merged into `claims` above, never used here)
    const iss = typeof idTokenClaims?.iss === 'string' ? idTokenClaims.iss : this.provider!.issuer;
    await this.identity?.capture(user.id, { kind: 'oidc', issuer: iss }, idTokenClaims ?? {});
    this.audit.auth({ tenantId: await this.auditTenant(user.id), userId: user.id, action: 'auth.login', reason: 'oidc', ip: meta.ip ?? null, userAgent: meta.userAgent ?? null });
    return { ok: true, userId: user.id, returnTo: row.return_to, idToken, provider: 'oidc' };
  }

  private async finishSocial(
    currentUrl: URL,
    id: SocialProviderId,
    row: { nonce: string; return_to: string },
    verifier: string,
    fail: (error: Exclude<LoginErrorCode, 'session_expired'>, reason: string, userId?: string | null) => LoginOutcome,
    meta: { ip?: string | null; userAgent?: string | null },
  ): Promise<LoginOutcome> {
    const code = currentUrl.searchParams.get('code');
    if (!code) return fail('idp_error', 'missing_code');
    let ident: ProviderIdentity;
    try {
      ident = await this.social.get(id)!.exchange({ code, redirectUri: this.redirectUriFor({ provider: id }), codeVerifier: verifier, nonce: row.nonce });
    } catch (err) {
      return fail('idp_error', `callback_failed:${(err as Error).message.slice(0, 120)}`);
    }
    // only a provider-verified email is ever used: for sign-in, linking to an existing user and the domain allow-list
    if (!ident.email) return fail('email_not_verified', ident.emailUnverifiedReason ?? 'email_not_verified');
    const email = ident.email;
    if (!(await this.emailAllowed(email))) return fail('domain_not_allowed', 'email_domain_not_allowed');
    const name = ident.name ? ident.name.slice(0, 200) : email.split('@')[0]!;
    // social providers carry no group claims: OIDC_DEFAULT_ROLE (the bootstrap email is owner, UsersService)
    const user = await this.users.upsertOidc({ email, name, issuer: ident.issuer, subject: ident.subject, role: this.cfg.defaultRole, provider: id });
    if (user.status !== 'active') return fail('disabled', 'user_disabled', user.id);
    // Google and Microsoft: the verified ID token; GitHub: none (this sign-in still replaces an older snapshot)
    await this.identity?.capture(user.id, { kind: id, issuer: ident.issuer }, ident.claims ?? {});
    this.audit.auth({ tenantId: await this.auditTenant(user.id), userId: user.id, action: 'auth.login', reason: id, ip: meta.ip ?? null, userAgent: meta.userAgent ?? null });
    return { ok: true, userId: user.id, returnTo: row.return_to, idToken: null, provider: id };
  }

  /**
   * The organization a sign-in is audited under: the one the console opens first (the user's oldest active
   * membership, as `pickConsoleTenant` falls back to), or none for a user without a membership. Never the
   * deprecated `users.tenant_id` home column: a first sign-in on a multi-organization deployment must not land
   * in another organization's audit log.
   */
  private async auditTenant(userId: string): Promise<string | null> {
    // tenant-scope: user-scope
    const m = await this.db
      .selectFrom('memberships as m')
      .innerJoin('tenants as t', 't.id', 'm.tenant_id')
      .select('t.id')
      .where('m.user_id', '=', userId)
      .where('m.status', '=', 'active')
      .where('t.status', 'not in', ['deleted', 'pending_deletion'])
      .orderBy('m.created_at', 'asc')
      .orderBy('t.slug', 'asc')
      .executeTakeFirst();
    return m?.id ?? null;
  }

  private async emailAllowed(email: string): Promise<boolean> {
    return this.domainAllowed(email) || ((await this.cfg.invited?.(email)) ?? false);
  }

  private domainAllowed(email: string): boolean {
    if (this.cfg.allowedEmailDomains.length === 0) return true;
    const domain = email.slice(email.lastIndexOf('@') + 1);
    return this.cfg.allowedEmailDomains.some((d) => d.toLowerCase() === domain);
  }

  async purgeExpiredStates(): Promise<void> {
    await this.db.deleteFrom('oidc_login_states').where('expires_at', '<=', this.clock.now()).execute();
  }
}
