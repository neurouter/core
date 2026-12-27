import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, loadMigrateConfig } from './load.js';
import { DEFAULT_ISSUE_URL, enabledAuthProviders, issueUrlOf, parseMasterKeys } from './env.js';
import { isInternalEnvName } from '../secrets/env-refs.js';

const key = () => randomBytes(32).toString('base64');
const prodEnv = () => ({
  NODE_ENV: 'production',
  PUBLIC_URL: 'https://mcp.acme.example',
  DATABASE_URL: 'postgres://u:p@db/n',
  NEUROUTER_MASTER_KEYS: `k1:${key()}`,
  NEUROUTER_ACTIVE_KEY_ID: 'k1',
  HASH_PEPPER: 'x'.repeat(40),
  OIDC_ISSUER: 'https://idp.example.com',
  OIDC_CLIENT_ID: 'client',
  OIDC_CLIENT_SECRET: 'secret',
});

describe('loadConfig', () => {
  it('applies development defaults with ephemeral keys and a warning', () => {
    const c = loadConfig({ NODE_ENV: 'development' });
    expect(c.env.PORT).toBe(3000);
    expect(c.publicUrl).toBe('http://localhost:3000');
    expect(c.resourceUri('petstore', 'dev')).toBe('http://localhost:3000/mcp/petstore/dev');
    expect(c.dialect).toBe('sqlite');
    expect(c.auditDatabaseUrl).toBe(c.databaseUrl);
    expect(c.separateAuditDb).toBe(false);
    expect(c.masterKeys.get(c.activeKeyId)?.length).toBe(32);
    expect(c.warnings.join('\n')).toMatch(/ephemeral key/);
    expect(c.cookieNames.session).toBe('neurouter_session');
    expect(c.serveWeb).toBe(false);
    expect(c.env.EMBEDDINGS_DIMS).toBe(384);
  });

  it('parses booleans, CSV lists and numbers from strings', () => {
    const c = loadConfig({ NODE_ENV: 'test', LOG_PRETTY: 'true', OIDC_ADMIN_GROUPS: 'admins, ops ,', PORT: '4100', MIGRATE_ON_START: '0', PUBLIC_URL: '' });
    expect(c.env.LOG_PRETTY).toBe(true);
    expect(c.env.OIDC_ADMIN_GROUPS).toEqual(['admins', 'ops']);
    expect(c.env.PORT).toBe(4100);
    expect(c.env.MIGRATE_ON_START).toBe(false);
    expect(c.publicUrl).toBe('http://localhost:4100');
  });

  it('accepts a full production config and uses __Host- cookies', () => {
    const c = loadConfig(prodEnv());
    expect(c.isProduction).toBe(true);
    expect(c.dialect).toBe('postgres');
    expect(c.cookieNames).toEqual({ session: '__Host-neurouter_session', consent: '__Host-neurouter_consent', login: '__Host-neurouter_login' });
    expect(c.serveWeb).toBe(true);
    expect(c.warnings).toEqual([]);
  });

  it('supports a separate AUDIT_DATABASE_URL', () => {
    const c = loadConfig({ ...prodEnv(), AUDIT_DATABASE_URL: 'postgres://u:p@audit/n' });
    expect(c.separateAuditDb).toBe(true);
    expect(c.auditDatabaseUrl).toBe('postgres://u:p@audit/n');
  });

  it.each([
    [{ PUBLIC_URL: 'http://mcp.acme.example' }, /https in production/],
    [{ PUBLIC_URL: 'https://mcp.acme.example/' }, /trailing|slash/],
    [{ OIDC_CLIENT_SECRET: '' }, /OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET/],
    [{ NEUROUTER_EXECUTOR_MODE: 'local' }, /refused in production/],
    [{ HASH_PEPPER: 'short' }, /at least 32/],
    [{ NEUROUTER_MASTER_KEYS: 'k1:dG9vc2hvcnQ=' }, /32 bytes/],
    [{ NEUROUTER_ACTIVE_KEY_ID: 'k9' }, /must name one of/],
    [{ DATABASE_URL: 'mysql://x' }, /sqlite: or postgres/],
    [{ NEUROUTER_MASTER_KEYS: '' }, /NEUROUTER_MASTER_KEYS is required in production/],
  ])('rejects invalid production config %#', (patch, message) => {
    expect(() => loadConfig({ ...prodEnv(), ...patch })).toThrow(message);
  });

  it('NEUROUTER_ISSUE_URL: defaults to the public repository, accepts http(s) URLs and "off", rejects anything else', () => {
    const dflt = loadConfig({ NODE_ENV: 'test' });
    expect(dflt.env.NEUROUTER_ISSUE_URL).toBe(DEFAULT_ISSUE_URL);
    expect(issueUrlOf(dflt.env)).toBe('https://github.com/neurouter/core/issues/new');
    expect(loadConfig({ NODE_ENV: 'test', NEUROUTER_ISSUE_URL: '' }).env.NEUROUTER_ISSUE_URL).toBe(DEFAULT_ISSUE_URL);
    const custom = loadConfig({ NODE_ENV: 'test', NEUROUTER_ISSUE_URL: ' https://git.acme.example/ops/neurouter/issues/new?labels=bug ' });
    expect(issueUrlOf(custom.env)).toBe('https://git.acme.example/ops/neurouter/issues/new?labels=bug');
    expect(issueUrlOf(loadConfig({ NODE_ENV: 'test', NEUROUTER_ISSUE_URL: 'http://localhost:8080/new' }).env)).toBe('http://localhost:8080/new');
    for (const off of ['off', 'OFF', ' Off ']) {
      const c = loadConfig({ NODE_ENV: 'test', NEUROUTER_ISSUE_URL: off });
      expect(c.env.NEUROUTER_ISSUE_URL).toBe('off');
      expect(issueUrlOf(c.env)).toBeNull();
    }
    for (const bad of ['github.com/neurouter/core/issues/new', 'javascript:alert(1)', 'ftp://example.com/x', 'false', 'none'])
      expect(() => loadConfig({ NODE_ENV: 'test', NEUROUTER_ISSUE_URL: bad }), bad).toThrow(/NEUROUTER_ISSUE_URL/);
  });

  it('NEUROUTER_PUBLIC_NAME and NEUROUTER_SIGNUP_URL: optional; the sign-up URL is a same-origin path or http(s)', () => {
    const dflt = loadConfig({ NODE_ENV: 'test' });
    expect(dflt.env.NEUROUTER_PUBLIC_NAME).toBeUndefined();
    expect(dflt.env.NEUROUTER_SIGNUP_URL).toBeUndefined();
    expect(loadConfig({ NODE_ENV: 'test', NEUROUTER_PUBLIC_NAME: ' Neurouter ' }).env.NEUROUTER_PUBLIC_NAME).toBe('Neurouter');
    expect(loadConfig({ NODE_ENV: 'test', NEUROUTER_PUBLIC_NAME: '' }).env.NEUROUTER_PUBLIC_NAME).toBeUndefined();
    for (const ok of ['/signup', '/join?from=console', 'https://example.com/start']) expect(loadConfig({ NODE_ENV: 'test', NEUROUTER_SIGNUP_URL: ok }).env.NEUROUTER_SIGNUP_URL, ok).toBe(ok);
    for (const bad of ['//evil.example/x', 'javascript:alert(1)', 'signup', '/\\evil'])
      expect(() => loadConfig({ NODE_ENV: 'test', NEUROUTER_SIGNUP_URL: bad }), bad).toThrow(/NEUROUTER_SIGNUP_URL/);
  });

  it('allows a production read-only demo without any sign-in method (no OIDC, no local link)', () => {
    const noOidc = { ...prodEnv(), OIDC_ISSUER: '', OIDC_CLIENT_ID: '', OIDC_CLIENT_SECRET: '', NEUROUTER_LOCAL_LINK: 'false' };
    expect(() => loadConfig(noOidc)).toThrow(/required in production/);
    const c = loadConfig({ ...noOidc, NEUROUTER_DEMO_READ_ONLY: 'true' });
    expect(c.localLink).toBe(false);
    expect(c.env.NEUROUTER_DEMO_READ_ONLY).toBe(true);
  });

  it('lists every problem in ConfigError', () => {
    try {
      loadConfig({ NODE_ENV: 'production' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).issues.length).toBeGreaterThanOrEqual(4);
    }
  });
});

describe('parseMasterKeys', () => {
  it('parses several keys', () => {
    const keys = parseMasterKeys(`k1:${key()}, k2:${key()}`);
    expect([...keys.keys()]).toEqual(['k1', 'k2']);
  });
  it.each(['', 'nocolon', `bad id:${key()}`, `k1:${key()},k1:${key()}`])('rejects %j', (v) => {
    expect(() => parseMasterKeys(v)).toThrow();
  });
});

describe('loadMigrateConfig', () => {
  it('production needs only the database settings (no PUBLIC_URL, OIDC, master keys or pepper)', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@db/n' })).toThrow(ConfigError);
    const c = loadMigrateConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@db/n', EMBEDDINGS_DIMS: '256' });
    expect(c).toMatchObject({ databaseUrl: 'postgres://u:p@db/n', auditDatabaseUrl: 'postgres://u:p@db/n', isProduction: true, env: { EMBEDDINGS_DIMS: 256 } });
    expect(loadMigrateConfig({ ...prodEnv(), AUDIT_DATABASE_URL: 'postgres://u:p@db/audit' }).auditDatabaseUrl).toBe('postgres://u:p@db/audit');
  });

  it('keeps the database URL checks', () => {
    expect(() => loadMigrateConfig({ DATABASE_URL: 'mysql://x' })).toThrow(/DATABASE_URL must start with/);
    expect(() => loadMigrateConfig({ DATABASE_URL: 'sqlite::memory:', AUDIT_DATABASE_URL: 'http://x' })).toThrow(/AUDIT_DATABASE_URL must start with/);
  });
});

describe('sign-in providers (AUTH_PROVIDERS)', () => {
  const noOidc = () => ({ ...prodEnv(), OIDC_ISSUER: '', OIDC_CLIENT_ID: '', OIDC_CLIENT_SECRET: '' });

  it('unset: the OIDC_* provider when configured, exactly as 0.5.1', () => {
    expect(enabledAuthProviders(loadConfig(prodEnv()).env)).toEqual(['oidc']);
    expect(enabledAuthProviders(loadConfig({ NODE_ENV: 'development' }).env)).toEqual([]);
  });

  it('enables the listed providers; each needs its client id and secret', () => {
    const c = loadConfig({ ...noOidc(), AUTH_PROVIDERS: 'google, github,microsoft', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs', GITHUB_CLIENT_ID: 'h', GITHUB_CLIENT_SECRET: 'hs', MICROSOFT_CLIENT_ID: 'm', MICROSOFT_CLIENT_SECRET: 'ms' });
    expect(enabledAuthProviders(c.env)).toEqual(['google', 'github', 'microsoft']);
    expect(c.env.MICROSOFT_TENANT).toBe('common');
    expect(() => loadConfig({ ...noOidc(), AUTH_PROVIDERS: 'github', GITHUB_CLIENT_ID: 'h' })).toThrow(/AUTH_PROVIDERS lists github: GITHUB_CLIENT_SECRET is required/);
    expect(() => loadConfig({ ...noOidc(), AUTH_PROVIDERS: 'oidc' })).toThrow(/AUTH_PROVIDERS lists oidc/);
    expect(() => loadConfig({ ...noOidc(), AUTH_PROVIDERS: 'facebook' })).toThrow(/AUTH_PROVIDERS/);
    expect(enabledAuthProviders(loadConfig({ ...prodEnv(), AUTH_PROVIDERS: 'oidc' }).env)).toEqual(['oidc']);
  });

  it('a social provider is a production sign-in method on its own', () => {
    expect(() => loadConfig({ ...noOidc(), NEUROUTER_LOCAL_LINK: 'false' })).toThrow(/required in production/);
    expect(() => loadConfig({ ...noOidc(), NEUROUTER_LOCAL_LINK: 'false', AUTH_PROVIDERS: 'google', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 'gs' })).not.toThrow();
  });

  it('MICROSOFT_TENANT: common, organizations, consumers or a tenant id', () => {
    for (const v of ['common', 'organizations', 'consumers', '11111111-2222-3333-4444-555555555555', 'COMMON']) expect(loadConfig({ NODE_ENV: 'development', MICROSOFT_TENANT: v }).env.MICROSOFT_TENANT).toBe(v.toLowerCase());
    for (const v of ['contoso.com', 'common/x', '../x']) expect(() => loadConfig({ NODE_ENV: 'development', MICROSOFT_TENANT: v })).toThrow(/MICROSOFT_TENANT/);
  });

  it('provider client secrets are gateway-internal: env: references can never read them', () => {
    for (const n of ['GOOGLE_CLIENT_SECRET', 'GITHUB_CLIENT_SECRET', 'MICROSOFT_CLIENT_SECRET', 'GITHUB_CLIENT_ID', 'AUTH_PROVIDERS']) expect(isInternalEnvName(n)).toBe(true);
  });
});

describe('NEUROUTER_MCP_UPSTREAMS', () => {
  it('is off by default and reads the usual switch spellings', () => {
    expect(loadConfig({ NODE_ENV: 'development' }).env.NEUROUTER_MCP_UPSTREAMS).toBe('off');
    for (const v of ['on', 'true', '1', 'yes', 'ON']) expect(loadConfig({ NODE_ENV: 'development', NEUROUTER_MCP_UPSTREAMS: v }).env.NEUROUTER_MCP_UPSTREAMS).toBe('on');
    for (const v of ['off', 'false', '0', 'no']) expect(loadConfig({ NODE_ENV: 'development', NEUROUTER_MCP_UPSTREAMS: v }).env.NEUROUTER_MCP_UPSTREAMS).toBe('off');
    expect(() => loadConfig({ NODE_ENV: 'development', NEUROUTER_MCP_UPSTREAMS: 'maybe' })).toThrow(ConfigError);
  });
});

describe('NEUROUTER_POLICIES', () => {
  it('defaults to on, accepts on/off and boolean spellings, and refuses anything else', () => {
    expect(loadConfig({ NODE_ENV: 'development' }).env.NEUROUTER_POLICIES).toBe('on');
    for (const v of ['off', 'false', '0', 'no', 'OFF']) expect(loadConfig({ NODE_ENV: 'development', NEUROUTER_POLICIES: v }).env.NEUROUTER_POLICIES).toBe('off');
    for (const v of ['on', 'true', '1', 'yes']) expect(loadConfig({ NODE_ENV: 'development', NEUROUTER_POLICIES: v }).env.NEUROUTER_POLICIES).toBe('on');
    expect(() => loadConfig({ NODE_ENV: 'development', NEUROUTER_POLICIES: 'maybe' })).toThrow(ConfigError);
  });

  it('still parses the removed policy settings (so the boot warning can name them) without acting on them', () => {
    const c = loadConfig({ NODE_ENV: 'development', NEUROUTER_POLICY_ENGINE: 'legacy', NEUROUTER_CEDAR_AUTHORING: 'false' });
    expect(c.env.NEUROUTER_POLICIES).toBe('on');
    expect(c.env.NEUROUTER_POLICY_ENGINE).toBe('legacy');
  });
});
