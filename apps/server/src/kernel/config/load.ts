import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import type { Scope } from '@neurouter/shared';
import { Env, MigrateEnv, parseMasterKeys } from './env.js';
import { dialectOf, type Dialect } from '../db/url.js';

export interface Config {
  env: Env;
  publicUrl: string;
  /** MCP resource URI for one server + environment (RFC 8707 audience). */
  resourceUri: (serverSlug: string, envSlug: string) => string;
  localLink: boolean;
  /** External AS passthrough (§13.4), from neurouter.yaml `auth.externalAs`; set after config load. */
  externalAs: { issuer: string; jwksUri?: string; audience: string; requiredScopes: string[]; scopeMap?: Record<string, Scope> } | null;
  configMode: 'file' | 'hybrid' | 'console';
  instanceId: string;
  dialect: Dialect;
  databaseUrl: string;
  auditDatabaseUrl: string;
  /** True when audit data lives in a separate database. */
  separateAuditDb: boolean;
  masterKeys: Map<string, Buffer>;
  activeKeyId: string;
  hashPepper: string;
  cookieNames: { session: string; consent: string; /** Browser binding of an in-flight console sign-in (state is only accepted with it). */ login: string };
  isProduction: boolean;
  serveWeb: boolean;
  webDistDir: string;
  /** Embedding model cache / local model directory (relative MODELS_DIR resolves against the server package). */
  modelsDir: string;
  /** Non-fatal configuration warnings to log at boot. */
  warnings: string[];
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Directory of the `@neurouter/server` package (`apps/server`, or `node_modules/@neurouter/server`):
 * the nearest ancestor of `from` whose package.json is named `@neurouter/server`. Works from `src/`
 * (tsx), `dist/` and the production bundle `dist-bundle/`. `NEUROUTER_SERVER_DIR` overrides it.
 */
export function findServerPackageDir(from: string, override = process.env.NEUROUTER_SERVER_DIR): string {
  if (override) return resolve(override);
  for (let dir = resolve(from); ; ) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        if ((JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string }).name === '@neurouter/server') return dir;
      } catch {
        // unreadable package.json: keep walking up
      }
    }
    const up = dirname(dir);
    if (up === dir) throw new Error(`@neurouter/server package.json not found above ${from} (set NEUROUTER_SERVER_DIR)`);
    dir = up;
  }
}

export const SERVER_PACKAGE_DIR = findServerPackageDir(dirname(fileURLToPath(import.meta.url)));

/**
 * Loads `.env` files outside production: `$NEUROUTER_ENV_FILE`, else the first of
 * `<cwd>/.env` and `<repo root>/.env`. Existing process env always wins.
 */
export function loadDotenv(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NODE_ENV === 'production') return null;
  const candidates = env.NEUROUTER_ENV_FILE
    ? [env.NEUROUTER_ENV_FILE]
    : [resolve(process.cwd(), '.env'), resolve(SERVER_PACKAGE_DIR, '..', '..', '.env')];
  for (const file of candidates) {
    if (existsSync(file)) {
      loadEnvFile(file);
      return file;
    }
  }
  return null;
}

/** What the migration runner needs (see `loadMigrateConfig`). */
export interface MigrateConfig {
  env: MigrateEnv;
  databaseUrl: string;
  auditDatabaseUrl: string;
  isProduction: boolean;
}

/**
 * Config for the migration runner only: database URLs (same checks as `loadConfig`), pool sizes,
 * EMBEDDINGS_DIMS and NODE_ENV. Unlike `loadConfig` it does not require the production-only server
 * settings (PUBLIC_URL, OIDC, master keys, pepper), so a migrate job needs only the database secret.
 */
export function loadMigrateConfig(source: Record<string, string | undefined> = process.env): MigrateConfig {
  const parsed = MigrateEnv.safeParse(source);
  if (!parsed.success) throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`));
  const env = parsed.data;
  return { env, databaseUrl: env.DATABASE_URL, auditDatabaseUrl: env.AUDIT_DATABASE_URL ?? env.DATABASE_URL, isProduction: env.NODE_ENV === 'production' };
}

/** Parses and derives the runtime config. Throws ConfigError with every problem listed. */
export function loadConfig(source: Record<string, string | undefined> = process.env): Config {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`));
  }
  const env = parsed.data;
  const warnings: string[] = [];
  const isProduction = env.NODE_ENV === 'production';

  const publicUrl = env.PUBLIC_URL ?? `http://localhost:${env.PORT}`;

  let masterKeys: Map<string, Buffer>;
  let activeKeyId: string;
  if (env.NEUROUTER_MASTER_KEYS) {
    masterKeys = parseMasterKeys(env.NEUROUTER_MASTER_KEYS);
    activeKeyId = env.NEUROUTER_ACTIVE_KEY_ID ?? [...masterKeys.keys()][0]!;
  } else {
    // dev/test only (production is rejected by the schema): ephemeral key, secrets won't survive a restart
    activeKeyId = 'dev-ephemeral';
    masterKeys = new Map([[activeKeyId, randomBytes(32)]]);
    if (env.NODE_ENV === 'development')
      warnings.push('NEUROUTER_MASTER_KEYS is not set: using an ephemeral key; stored secrets will not decrypt after a restart (run `npm run keys -- gen`)');
  }
  let hashPepper = env.HASH_PEPPER;
  if (!hashPepper) {
    hashPepper = randomBytes(32).toString('base64url');
    if (env.NODE_ENV === 'development') warnings.push('HASH_PEPPER is not set: using an ephemeral pepper; API keys will stop working after a restart');
  }

  const auditDatabaseUrl = env.AUDIT_DATABASE_URL ?? env.DATABASE_URL;
  const dialect = dialectOf(env.DATABASE_URL);
  if (isProduction && dialect === 'sqlite') warnings.push('SQLite is intended for local development; use Postgres in production');

  const secureCookies = publicUrl.startsWith('https://');
  const webDistDir = env.WEB_DIST_DIR
    ? isAbsolute(env.WEB_DIST_DIR)
      ? env.WEB_DIST_DIR
      : resolve(SERVER_PACKAGE_DIR, env.WEB_DIST_DIR)
    : ([resolve(SERVER_PACKAGE_DIR, 'web-dist'), resolve(SERVER_PACKAGE_DIR, '../web/dist')].find((d) => existsSync(resolve(d, 'index.html'))) ?? resolve(SERVER_PACKAGE_DIR, '../web/dist'));

  return {
    env,
    publicUrl,
    resourceUri: (server: string, envSlug: string) => `${publicUrl}/mcp/${server}/${envSlug}`,
    localLink: env.NEUROUTER_LOCAL_LINK ?? !isProduction,
    externalAs: null,
    configMode: env.NEUROUTER_CONFIG_MODE,
    instanceId: env.INSTANCE_ID ?? `${hostname()}-${randomBytes(3).toString('hex')}`,
    dialect,
    databaseUrl: env.DATABASE_URL,
    auditDatabaseUrl,
    separateAuditDb: auditDatabaseUrl !== env.DATABASE_URL,
    masterKeys,
    activeKeyId,
    hashPepper,
    // `__Host-` requires Secure; plain names on http://localhost (backend §7.1, R12)
    cookieNames: secureCookies
      ? { session: '__Host-neurouter_session', consent: '__Host-neurouter_consent', login: '__Host-neurouter_login' }
      : { session: 'neurouter_session', consent: 'neurouter_consent', login: 'neurouter_login' },
    isProduction,
    serveWeb: env.SERVE_WEB ?? isProduction,
    webDistDir,
    modelsDir: isAbsolute(env.MODELS_DIR) ? env.MODELS_DIR : resolve(SERVER_PACKAGE_DIR, env.MODELS_DIR),
    warnings,
  };
}
