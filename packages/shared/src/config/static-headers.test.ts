import { describe, expect, it } from 'vitest';
import { EnvironmentPatch } from '../api/environments.js';
import { looksLikeSecretValue, staticHeaderProblem } from './static-headers.js';

describe('static environment headers (P1-16)', () => {
  it('refuses Authorization and Cookie (the credential belongs under Authentication) and headers Neurouter sets', () => {
    expect(staticHeaderProblem('Authorization', 'Bearer x')).toMatch(/set the credential under Authentication/);
    expect(staticHeaderProblem('cookie', 'a=b')).toMatch(/under Authentication/);
    expect(staticHeaderProblem('Proxy-Authorization', 'x')).toMatch(/under Authentication/);
    expect(staticHeaderProblem('Host', 'x')).toMatch(/set by Neurouter/);
    expect(staticHeaderProblem('Bad Name', 'x')).toMatch(/not a valid header name/);
    expect(staticHeaderProblem('X-Note', 'a\r\nInjected: 1')).toMatch(/line break/);
    expect(staticHeaderProblem('X-Note', 'env:HOME')).toMatch(/env: reference/);
  });

  it('allows readable values, and credential-like names only with a secret reference', () => {
    expect(staticHeaderProblem('X-Client-Name', 'my-app')).toBeNull();
    expect(staticHeaderProblem('X-GitHub-Api-Version', '2022-11-28')).toBeNull();
    expect(staticHeaderProblem('X-Api-Key', 'abc')).toMatch(/looks like a credential/);
    expect(staticHeaderProblem('X-Api-Key', 'secret:acme_key')).toBeNull();
    expect(staticHeaderProblem('X-Client-Secret', 'secret:cs')).toBeNull();
  });

  it('spots secret-looking values', () => {
    for (const v of ['sk_test_51Hx8sdfKJH2k3j4h5', 'ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ012345', 'eyJhbGciOi.eyJzdWIiOi.sig', 'Bearer abcdefghijkl', 'f3Kq9ZxP2mLw8RtY7vBn4HsD'])
      expect(looksLikeSecretValue(v), v).toBe(true);
    for (const v of ['my-app', '2022-11-28', 'application/json', 'ops@example.com', 'secret:already_stored', 'my app name with spaces and more'])
      expect(looksLikeSecretValue(v), v).toBe(false);
  });

  it('is enforced by the environment API body', () => {
    expect(EnvironmentPatch.safeParse({ headers: { Authorization: 'Bearer x' } }).success).toBe(false);
    expect(EnvironmentPatch.safeParse({ headers: { 'X-Client-Name': 'me', 'X-Api-Key': 'secret:k' } }).success).toBe(true);
  });
});
