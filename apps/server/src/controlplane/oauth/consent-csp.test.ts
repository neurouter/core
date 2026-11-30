import { describe, expect, it } from 'vitest';
import { formActionSource } from './redirect-uri.js';
import { consentCsp } from './routes.js';

describe('consent page form-action (the POST 302s to the redirect URI)', () => {
  it('names the redirect origin for http(s) and loopback URIs', () => {
    expect(formActionSource('https://claude.ai/api/mcp/auth_callback')).toBe('https://claude.ai');
    expect(formActionSource('http://127.0.0.1:33418/callback')).toBe('http://127.0.0.1:33418');
    expect(formActionSource('http://localhost:6274/oauth/callback?x=1')).toBe('http://localhost:6274');
  });

  it('names only the scheme for private-use schemes and IPv6 loopback', () => {
    expect(formActionSource('cursor://anysphere.cursor-mcp/oauth/callback')).toBe('cursor:');
    expect(formActionSource('com.example.app:/cb')).toBe('com.example.app:');
    expect(formActionSource('http://[::1]:8080/cb')).toBe('http:');
  });

  it('adds nothing for an unparsable URI', () => {
    expect(formActionSource('not a uri')).toBeNull();
    expect(consentCsp('not a uri')).toContain("form-action 'self';");
  });

  it('keeps the rest of the policy locked down', () => {
    expect(consentCsp('https://claude.ai/api/mcp/auth_callback')).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai; frame-ancestors 'none'",
    );
  });
});
