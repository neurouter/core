import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { createFakeIdp, type FakeIdp, type Grant } from '../../test/fakes/idp.js';
import { GitHubProvider, GoogleProvider, MSA_TENANT_ID, MicrosoftProvider, type SocialProvider } from './providers.js';

const TID = '11111111-2222-3333-4444-555555555555';
const OTHER_TID = '99999999-8888-7777-6666-555555555555';
const REDIRECT = 'https://console.test/auth/callback/x';
const verifier = 'v'.repeat(64);
const challenge = createHash('sha256').update(verifier).digest('base64url');

describe('sign-in providers (mocked endpoints)', () => {
  let idp: FakeIdp;
  beforeAll(async () => {
    idp = await createFakeIdp();
  });
  const opts = () => ({ clientId: 'client-1', clientSecret: 'secret-1', fetch: idp.fetch });

  /** authorization URL → fake IdP code → exchange (as the callback does). */
  async function signIn(p: SocialProvider, grant: Grant, nonce = 'nonce-1', exchangeNonce = nonce) {
    const url = p.authorizationUrl({ redirectUri: REDIRECT, state: 'state-1', nonce, codeChallenge: challenge });
    const code = idp.authorize(url, grant);
    return p.exchange({ code, redirectUri: REDIRECT, codeVerifier: verifier, nonce: exchangeNonce });
  }

  it('authorization URLs carry state, PKCE S256 and the redirect URI (nonce on the ID-token providers)', () => {
    for (const p of [new GoogleProvider(opts()), new MicrosoftProvider(opts()), new GitHubProvider(opts())]) {
      const u = new URL(p.authorizationUrl({ redirectUri: REDIRECT, state: 'st', nonce: 'nn', codeChallenge: challenge }));
      expect(u.searchParams.get('state')).toBe('st');
      expect(u.searchParams.get('code_challenge')).toBe(challenge);
      expect(u.searchParams.get('code_challenge_method')).toBe('S256');
      expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT);
      expect(u.searchParams.get('client_id')).toBe('client-1');
      expect(u.searchParams.get('nonce')).toBe(p.id === 'github' ? null : 'nn');
    }
    expect(new MicrosoftProvider(opts(), TID).authorizationUrl({ redirectUri: REDIRECT, state: 's', nonce: 'n', codeChallenge: challenge })).toMatch(`https://login.microsoftonline.com/${TID}/oauth2/v2.0/authorize?`);
  });

  describe('Google', () => {
    it('accepts a verified email; the token request carries the PKCE verifier', async () => {
      const id = await signIn(new GoogleProvider(opts()), { claims: { sub: 'g-1', email: 'Ann@Acme.dev', email_verified: true, name: 'Ann' } });
      expect(id).toEqual({ subject: 'g-1', issuer: 'https://accounts.google.com', email: 'ann@acme.dev', emailUnverifiedReason: null, name: 'Ann', claims: expect.objectContaining({ iss: 'https://accounts.google.com', sub: 'g-1', email_verified: true }) });
      expect(idp.tokenRequests.at(-1)).toMatchObject({ code_verifier: verifier, redirect_uri: REDIRECT, grant_type: 'authorization_code' });
    });

    it('drops an unverified email', async () => {
      const id = await signIn(new GoogleProvider(opts()), { claims: { sub: 'g-2', email: 'eve@acme.dev', email_verified: false } });
      expect(id).toMatchObject({ email: null, emailUnverifiedReason: 'google_email_not_verified' });
    });

    it('rejects a wrong issuer, audience, nonce or signing key', async () => {
      const g = new GoogleProvider(opts());
      await expect(signIn(g, { claims: { email: 'a@b.c', email_verified: true, iss: 'https://evil.example' } })).rejects.toThrow(/issuer is not Google/);
      await expect(signIn(g, { claims: { email: 'a@b.c', email_verified: true, aud: 'other-client' } })).rejects.toThrow(/id_token rejected/);
      await expect(signIn(g, { claims: { email: 'a@b.c', email_verified: true } }, 'nonce-1', 'nonce-2')).rejects.toThrow(/nonce mismatch/);
      await expect(signIn(g, { claims: { email: 'a@b.c', email_verified: true }, foreignKey: true })).rejects.toThrow(/id_token rejected/);
    });

    it('fails when the PKCE verifier does not match', async () => {
      const g = new GoogleProvider(opts());
      const code = idp.authorize(g.authorizationUrl({ redirectUri: REDIRECT, state: 's', nonce: 'n', codeChallenge: challenge }), { claims: {} });
      await expect(g.exchange({ code, redirectUri: REDIRECT, codeVerifier: 'w'.repeat(64), nonce: 'n' })).rejects.toThrow(/token endpoint: invalid_grant/);
    });
  });

  describe('Microsoft', () => {
    const ms = { tid: TID, oid: 'AAAAAAAA-0000-0000-0000-000000000001', sub: 'pairwise-sub', name: 'Mia' };

    it('accepts the email only with xms_edov=true; subject is tid:oid', async () => {
      const id = await signIn(new MicrosoftProvider(opts()), { claims: { ...ms, email: 'mia@contoso.example', xms_edov: true } });
      expect(id).toEqual({ subject: `${TID}:aaaaaaaa-0000-0000-0000-000000000001`, issuer: `https://login.microsoftonline.com/${TID}/v2.0`, email: 'mia@contoso.example', emailUnverifiedReason: null, name: 'Mia', claims: expect.objectContaining({ tid: TID, xms_edov: true }) });
    });

    it('treats the email as unverified without xms_edov, or with xms_edov=false (nOAuth)', async () => {
      const p = new MicrosoftProvider(opts());
      expect(await signIn(p, { claims: { ...ms, email: 'boss@acme.dev' } })).toMatchObject({ email: null, emailUnverifiedReason: 'microsoft_email_not_verified' });
      expect(await signIn(p, { claims: { ...ms, email: 'boss@acme.dev', xms_edov: false } })).toMatchObject({ email: null, emailUnverifiedReason: 'microsoft_email_not_verified' });
      // preferred_username / upn are never used as the email
      expect(await signIn(p, { claims: { ...ms, preferred_username: 'boss@acme.dev', upn: 'boss@acme.dev' } })).toMatchObject({ email: null, emailUnverifiedReason: 'no_email' });
    });

    it('common: the issuer must be the token tenant’s issuer (tid), not any tenant', async () => {
      const p = new MicrosoftProvider(opts());
      await expect(signIn(p, { claims: { ...ms, email: 'a@b.c', xms_edov: true, iss: `https://login.microsoftonline.com/${OTHER_TID}/v2.0` } })).rejects.toThrow(/issuer does not match its tenant/);
      await expect(signIn(p, { claims: { ...ms, email: 'a@b.c', xms_edov: true, iss: 'https://login.microsoftonline.com/{tenantid}/v2.0' } })).rejects.toThrow(/issuer does not match its tenant/);
      await expect(signIn(p, { claims: { ...ms, tid: 'not-a-guid', iss: 'https://login.microsoftonline.com/not-a-guid/v2.0' } })).rejects.toThrow(/no tenant id/);
      await expect(signIn(p, { claims: { ...ms, oid: undefined, email: 'a@b.c', xms_edov: true } })).rejects.toThrow(/no object id/);
    });

    it('MICROSOFT_TENANT restricts the tenant (id, organizations, consumers)', async () => {
      await expect(signIn(new MicrosoftProvider(opts(), OTHER_TID), { claims: { ...ms, email: 'a@b.c', xms_edov: true } })).rejects.toThrow(/another tenant/);
      expect(await signIn(new MicrosoftProvider(opts(), TID), { claims: { ...ms, email: 'a@b.c', xms_edov: true } })).toMatchObject({ email: 'a@b.c' });
      await expect(signIn(new MicrosoftProvider(opts(), 'consumers'), { claims: { ...ms, email: 'a@b.c', xms_edov: true } })).rejects.toThrow(/only personal/);
      await expect(signIn(new MicrosoftProvider(opts(), 'organizations'), { claims: { ...ms, tid: MSA_TENANT_ID, email: 'a@b.c', xms_edov: true } })).rejects.toThrow(/only work or school/);
    });
  });

  describe('GitHub', () => {
    const user = { id: 4242, login: 'octo', name: 'Octo Cat', email: 'public@else.example' };

    it('uses the primary verified email from /user/emails (never the public profile email)', async () => {
      const id = await signIn(new GitHubProvider(opts()), { github: { user, emails: [{ email: 'old@acme.dev', primary: false, verified: true }, { email: 'Octo@Acme.dev', primary: true, verified: true }] } });
      expect(id).toEqual({ subject: '4242', issuer: 'https://github.com', email: 'octo@acme.dev', emailUnverifiedReason: null, name: 'Octo Cat' });
      expect(idp.tokenRequests.at(-1)).toMatchObject({ code_verifier: verifier, redirect_uri: REDIRECT, client_id: 'client-1' });
      expect(idp.calls).toEqual(expect.arrayContaining(['GET https://api.github.com/user', 'GET https://api.github.com/user/emails']));
    });

    it('an unverified primary email is not replaced by another verified one', async () => {
      const id = await signIn(new GitHubProvider(opts()), { github: { user, emails: [{ email: 'boss@acme.dev', primary: true, verified: false }, { email: 'me@else.example', primary: false, verified: true }] } });
      expect(id).toMatchObject({ subject: '4242', email: null, emailUnverifiedReason: 'github_primary_email_not_verified' });
    });

    it('a failed token exchange throws', async () => {
      await expect(new GitHubProvider(opts()).exchange({ code: 'nope', redirectUri: REDIRECT, codeVerifier: verifier, nonce: '' })).rejects.toThrow(/invalid_grant/);
    });
  });
});
