import * as z from 'zod';
import { DEFAULT_EVAL_MODEL, isSafeReturnTo } from '@neurouter/shared';

/** "true"/"false"/"1"/"0"/"yes"/"no" (env strings) → boolean. */
export const zBool = z.preprocess((v) => {
  if (typeof v === 'boolean') return v;
  if (typeof v !== 'string') return v;
  const s = v.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off', ''].includes(s)) return false;
  return v;
}, z.boolean());

/** Comma-separated list → trimmed, non-empty strings. */
export const zCsv = z.preprocess(
  (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : v),
  z.array(z.string()),
);

/** Empty strings in env files mean "unset". */
const opt = <T extends z.ZodType>(s: T) => z.preprocess((v) => (v === '' ? undefined : v), s.optional());

export const MASTER_KEY_BYTES = 32;

/** Default NEUROUTER_ISSUE_URL: new issue in the public repository. */
export const DEFAULT_ISSUE_URL = 'https://github.com/neurouter/core/issues/new';

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname !== '';
  } catch {
    return false;
  }
}

/**
 * Policy settings removed when Cedar became the only engine: the engine choice (`NEUROUTER_POLICY_ENGINE`), the fix
 * flags (now always on) and the authoring gate (native Cedar is always available). Set, they are ignored with one
 * warning at boot.
 */
export const REMOVED_POLICY_ENV = ['NEUROUTER_POLICY_ENGINE', 'NEUROUTER_POLICY_COMPOSITES', 'NEUROUTER_POLICY_REPLAY_CHECK', 'NEUROUTER_POLICY_PERSIST_HISTORY', 'NEUROUTER_POLICY_EMPTY_LISTS', 'NEUROUTER_CEDAR_AUTHORING'] as const;

/** NEUROUTER_ISSUE_URL as the console sees it (`AuthConfig.issueUrl`): null when `off`. */
export function issueUrlOf(env: { NEUROUTER_ISSUE_URL: string }): string | null {
  return env.NEUROUTER_ISSUE_URL === 'off' ? null : env.NEUROUTER_ISSUE_URL;
}

/** Parses `"k1:<base64 32B>[,k2:<base64 32B>]"`. Throws with a readable message. */
export function parseMasterKeys(value: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const part of value.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(':');
    if (i <= 0) throw new Error('each key must look like "<id>:<base64>"');
    const id = part.slice(0, i);
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw new Error(`invalid key id "${id}"`);
    const key = Buffer.from(part.slice(i + 1), 'base64');
    if (key.length !== MASTER_KEY_BYTES) throw new Error(`key "${id}" must decode to ${MASTER_KEY_BYTES} bytes (got ${key.length})`);
    if (out.has(id)) throw new Error(`duplicate key id "${id}"`);
    out.set(id, key);
  }
  if (out.size === 0) throw new Error('at least one key is required');
  return out;
}

/** Sign-in providers `AUTH_PROVIDERS` may list. */
export const AUTH_PROVIDER_IDS = ['google', 'github', 'microsoft', 'oidc'] as const;
export type AuthProviderId = (typeof AUTH_PROVIDER_IDS)[number];

/** Client id/secret variables of each social provider. */
export const SOCIAL_PROVIDER_ENV = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
  microsoft: ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'],
} as const;

/** The sign-in providers an env enables: `AUTH_PROVIDERS` when set, else `oidc` when OIDC_* is configured. */
export function enabledAuthProviders(e: { AUTH_PROVIDERS?: readonly AuthProviderId[] | undefined; OIDC_ISSUER?: string | undefined; OIDC_CLIENT_ID?: string | undefined; OIDC_CLIENT_SECRET?: string | undefined }): AuthProviderId[] {
  if (e.AUTH_PROVIDERS !== undefined) return [...new Set(e.AUTH_PROVIDERS)];
  return e.OIDC_ISSUER && e.OIDC_CLIENT_ID && e.OIDC_CLIENT_SECRET ? ['oidc'] : [];
}

/** Env fields (Neurouter backend spec §6.1; names shared with Hub keep Hub's names), before cross-field checks. */
export const EnvFields = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    /** e.g. https://mcp.acme.internal (no trailing slash). Resource URI = PUBLIC_URL + '/mcp'. Defaults to http://localhost:PORT outside production. */
    PUBLIC_URL: opt(z.url()),
    TRUST_PROXY: z.string().default('loopback'),
    INSTANCE_ID: opt(z.string().max(100)),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    LOG_PRETTY: zBool.default(false),
    ORG_NAME: z.string().default('Neurouter'),
    /**
     * Name shown on signed-out pages (the sign-in page, `/api/auth/config` `orgName`). Unset: the organization's
     * name (single-organization installs; multi-tenant deployments: the organization the public request resolves
     * to), else ORG_NAME. Set it on a multi-tenant deployment so visitors see the product, not an organization.
     */
    NEUROUTER_PUBLIC_NAME: opt(z.string().trim().min(1).max(100)),
    /**
     * Where a signed-in user without any organization can create one: a same-origin path (`/signup`) or an
     * http(s) URL. The "not a member of any organization" page links to it. Unset: no link.
     */
    NEUROUTER_SIGNUP_URL: opt(z.string().trim().refine((s) => isSafeReturnTo(s) || isHttpUrl(s), 'NEUROUTER_SIGNUP_URL must be a same-origin path (/signup) or an http(s) URL')),
    /**
     * Target of the console's "Report an issue" button (a GitHub new-issue URL; the console appends a prefilled
     * `title` and `body`). An http(s) URL, or `off` to hide the button.
     */
    NEUROUTER_ISSUE_URL: z.preprocess(
      (v) => {
        if (v === undefined || v === null) return DEFAULT_ISSUE_URL;
        if (typeof v !== 'string') return v;
        const s = v.trim();
        return s === '' ? DEFAULT_ISSUE_URL : s.toLowerCase() === 'off' ? 'off' : s;
      },
      z.string().refine((s) => s === 'off' || isHttpUrl(s), 'NEUROUTER_ISSUE_URL must be an http(s) URL or "off"'),
    ),

    DATABASE_URL: z.string().min(1).default('sqlite:./data/neurouter.db'),
    /** Optional separate DB for audit, sessions and metric rollups. Defaults to DATABASE_URL. */
    AUDIT_DATABASE_URL: opt(z.string().min(1)),
    /** Optional archive target for retention (`file:`, `s3://`, `gs://`, `azblob://`). */
    AUDIT_ARCHIVE_URL: opt(z.string().min(1)),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(500).default(20),
    AUDIT_DB_POOL_MAX: z.coerce.number().int().min(1).max(500).default(10),
    MIGRATE_ON_START: zBool.default(true),

    NEUROUTER_MASTER_KEYS: opt(z.string()),
    NEUROUTER_ACTIVE_KEY_ID: opt(z.string()),
    HASH_PEPPER: opt(z.string().min(32, 'HASH_PEPPER must be at least 32 characters')),

    OIDC_ISSUER: opt(z.url()),
    OIDC_CLIENT_ID: opt(z.string()),
    OIDC_CLIENT_SECRET: opt(z.string()),
    OIDC_DISPLAY_NAME: z.string().default('Single sign-on'),
    OIDC_SCOPES: z.string().default('openid email profile'),
    OIDC_GROUPS_CLAIM: z.string().default('groups'),
    OIDC_ADMIN_GROUPS: zCsv.default([]),
    OIDC_ALLOWED_EMAIL_DOMAINS: zCsv.default([]),
    /**
     * Treat a missing `email_verified` claim from the OIDC_* provider as verified (default false: refused). Only for an
     * IdP that never sends the claim and only issues email addresses its admins control (a single-tenant enterprise IdP).
     */
    OIDC_ASSUME_EMAIL_VERIFIED: zBool.default(false),
    /** Role for OIDC users not in OIDC_ADMIN_GROUPS (NEW). */
    OIDC_DEFAULT_ROLE: z.enum(['admin', 'viewer']).default('viewer'),
    BOOTSTRAP_ADMIN_EMAIL: opt(z.email()),
    /**
     * Console sign-in providers, comma-separated: `google`, `github`, `microsoft`, `oidc` (the OIDC_* provider).
     * Unset: the OIDC_* provider when configured (0.5.1 behaviour). See docs/sign-in.md.
     */
    AUTH_PROVIDERS: opt(zCsv.pipe(z.array(z.enum(AUTH_PROVIDER_IDS)))),
    GOOGLE_CLIENT_ID: opt(z.string()),
    GOOGLE_CLIENT_SECRET: opt(z.string()),
    GITHUB_CLIENT_ID: opt(z.string()),
    GITHUB_CLIENT_SECRET: opt(z.string()),
    MICROSOFT_CLIENT_ID: opt(z.string()),
    MICROSOFT_CLIENT_SECRET: opt(z.string()),
    /** Microsoft Entra tenant: `common` (work, school and personal accounts), `organizations`, `consumers`, or a directory (tenant) id. */
    MICROSOFT_TENANT: z.preprocess(
      (v) => (v === '' ? undefined : typeof v === 'string' ? v.trim().toLowerCase() : v),
      z.string().regex(/^(common|organizations|consumers|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/, 'MICROSOFT_TENANT must be common, organizations, consumers or a directory (tenant) id').default('common'),
    ),
    /** Jupyter-style one-time console sign-in link (§13.1). Default: true outside production. */
    NEUROUTER_LOCAL_LINK: opt(zBool),
    SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
    SESSION_IDLE_MINUTES: z.coerce.number().positive().default(120),

    MCP_ALLOWED_ORIGINS: zCsv.default([]),
    OAUTH_ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(3600),
    OAUTH_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),

    COORDINATION_BACKEND: z.enum(['auto', 'memory', 'postgres']).default('auto'),

    /**
     * Heap cap of a spec compile worker (MB). A compile that needs more fails with `spec_too_large` instead of the
     * container running out of memory. Default: a quarter of the container's memory, between 512 and 2048.
     */
    COMPILE_MAX_HEAP_MB: z.coerce.number().int().min(128).max(16384).optional(),
    /**
     * Share of one CPU a spec compile process may use (N-6), 0.1 to 1. A compile runs without V8 background threads
     * (one CPU at most) and is paused for the rest of each 100 ms. Default 0.75: on a 2 vCPU instance a large compile
     * then keeps the instance under ~40% CPU, where the deployment keeps routing requests to it; compiles take longer
     * (GitHub's spec, 2 vCPU: about 1.6× as long as on a worker thread). 1 = no pause.
     */
    COMPILE_CPU_SHARE: z.coerce.number().min(0.1).max(1).default(0.75),

    EMBEDDINGS_ENABLED: zBool.default(true),
    EMBEDDINGS_MODEL: z.string().default('onnx-community/granite-embedding-small-english-r2-ONNX'),
    EMBEDDINGS_DTYPE: z.enum(['fp32', 'fp16', 'q8', 'q4']).default('q8'),
    EMBEDDINGS_DIMS: z.coerce.number().int().positive().default(384),
    /**
     * Threads the embedding model may use (ONNX Runtime intra-op threads; inter-op is 1). Default 1: ONNX Runtime
     * otherwise starts one thread per core the host reports, which in a CPU-limited container (Cloud Run, Docker
     * `--cpus`) can be several times the CPUs the container may use, and the container's whole CPU quota, the
     * request thread's included, goes to indexing (R-04).
     */
    EMBEDDINGS_THREADS: z.coerce.number().int().min(1).max(64).default(1),
    /**
     * `search_tools` (contract 2): the best top-3 cosine similarity below which a hybrid search has no strong match.
     * Default: the floor calibrated for EMBEDDINGS_MODEL + EMBEDDINGS_DTYPE (granite-embedding-small-english-r2 q8:
     * 0.86), none for other models (the keyword-coverage rule applies). 0 turns the similarity rule off.
     */
    EMBEDDINGS_WEAK_SIMILARITY: z.coerce.number().min(0).max(1).optional(),
    MODELS_DIR: z.string().default('./models'),
    EMBEDDINGS_ALLOW_REMOTE: zBool.default(true),

    UPSTREAM_ALLOW_PRIVATE_NETWORKS: zBool.default(true),
    /** Added to the cloud-metadata floor (kernel/lib/net/policy.ts), never replacing it. */
    UPSTREAM_DENY_CIDRS: zCsv.default(['169.254.0.0/16', 'fd00:ec2::/32']),
    /** Hosts no upstream may target (multi-tenancy spec §9.1), e.g. the gateway's own domain. Default: the PUBLIC_URL host. Set to `none` to disable. */
    NEUROUTER_DENY_HOSTS: zCsv.optional(),
    /**
     * Allow-list for `env:NAME` secret references in environments and GraphQL imports (spec §4.9 G12): exact names or
     * `PREFIX*` patterns. Unset = any name that is not a gateway-internal variable (those are always refused).
     */
    NEUROUTER_SECRET_ENV_ALLOW: zCsv.default([]),
    /** Opt out of the cloud-metadata deny floor (only for deliberately proxied metadata services). */
    UPSTREAM_ALLOW_METADATA: zBool.default(false),
    OUTBOUND_ALLOW_PRIVATE_NETWORKS: zBool.default(false),
    OUTBOUND_ALLOW_HTTP_LOOPBACK: zBool.default(false),
    /** Egress proxy for upstream APIs, spec URLs, OIDC/JWKS, webhooks and LLM providers (NO_PROXY respected). */
    HTTPS_PROXY: opt(z.url({ protocol: /^https?$/ })),
    HTTP_PROXY: opt(z.url({ protocol: /^https?$/ })),
    NO_PROXY: zCsv.default([]),

    /**
     * Policies at pipeline step 6, decided by the Cedar engine: `on` (default) or `off`. Off skips the policy step
     * (shorthand rules, native Cedar, the org layer, the default effect and approvals); kill switches, scopes, the
     * read-only default and argument validation still apply. See docs/policy-engine.md.
     */
    NEUROUTER_POLICIES: z.preprocess((v) => {
      if (v === '' || v === undefined) return undefined;
      const s = typeof v === 'string' ? v.trim().toLowerCase() : v;
      return s === 'true' || s === '1' || s === 'yes' ? 'on' : s === 'false' || s === '0' || s === 'no' ? 'off' : s;
    }, z.enum(['on', 'off']).default('on')),
    /**
     * MCP upstreams (docs/mcp-upstreams.md): Neurouter in front of an existing MCP server. `off` (default) or `on`.
     * Off: importing an MCP server answers 422 `feature_disabled`, and the tools of MCP servers already imported answer
     * `executor_unavailable`.
     */
    NEUROUTER_MCP_UPSTREAMS: z.preprocess((v) => {
      if (v === '' || v === undefined) return undefined;
      const s = typeof v === 'string' ? v.trim().toLowerCase() : v;
      return s === 'true' || s === '1' || s === 'yes' ? 'on' : s === 'false' || s === '0' || s === 'no' ? 'off' : s;
    }, z.enum(['on', 'off']).default('off')),
    /**
     * The Admin MCP (docs/admin-mcp.md): `off` (default; no admin endpoint), `read` (organizations can turn on
     * read-only admin tools), `on` (organizations can also allow changes, within their ceiling). Setting it to `read`
     * is also the deployment-wide way to stop every admin change at once.
     */
    NEUROUTER_ADMIN_MCP: z.preprocess((v) => (v === '' || v === undefined ? undefined : typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['off', 'read', 'on']).default('off')),
    /** Admin MCP OAuth access tokens: lifetime in seconds (default 15 minutes; refresh tokens follow OAUTH_REFRESH_TOKEN_TTL_DAYS). */
    ADMIN_MCP_ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().positive().max(3600).default(900),
    /** Admin MCP rate limits: calls per minute per credential (reads, writes) and per organization; 0 turns one off. */
    ADMIN_MCP_READS_PER_MINUTE: z.coerce.number().int().min(0).default(120),
    ADMIN_MCP_WRITES_PER_MINUTE: z.coerce.number().int().min(0).default(30),
    ADMIN_MCP_ORG_PER_MINUTE: z.coerce.number().int().min(0).default(600),
    /** Removed: read only to warn at boot that they are set and ignored (`REMOVED_POLICY_ENV`). */
    NEUROUTER_POLICY_ENGINE: opt(z.string()),
    NEUROUTER_POLICY_COMPOSITES: opt(z.string()),
    NEUROUTER_POLICY_REPLAY_CHECK: opt(z.string()),
    NEUROUTER_POLICY_PERSIST_HISTORY: opt(z.string()),
    NEUROUTER_POLICY_EMPTY_LISTS: opt(z.string()),
    NEUROUTER_CEDAR_AUTHORING: opt(z.string()),

    METRICS_ENABLED: zBool.default(true),
    /** `server`/`environment` labels on Prometheus series (spec §12.1; the cloud turns them off: slugs repeat across tenants). */
    METRICS_PER_SERVER_LABELS: zBool.default(true),
    /**
     * Optional bearer token for `/metrics`: when set, Prometheus must send `Authorization: Bearer <token>`; unset,
     * `/metrics` stays open (expose it only on a private network). Multi-tenant and public deployments should set it.
     */
    NEUROUTER_METRICS_TOKEN: opt(z.string()),
    /** The older name of NEUROUTER_METRICS_TOKEN (still read; NEUROUTER_METRICS_TOKEN wins). */
    METRICS_TOKEN: opt(z.string()),
    OTEL_SDK_DISABLED: zBool.default(true),
    /** Built web app. Relative paths resolve against the server package directory. */
    /** Console build dir. Default: `web-dist` inside the published package, else the monorepo's `../web/dist`. */
    WEB_DIST_DIR: opt(z.string()),
    /** Serve WEB_DIST_DIR. Defaults to true in production only (in dev Vite serves the SPA). */
    SERVE_WEB: opt(zBool),

    /* ---------------- Neurouter-specific (§6.1) */
    NEUROUTER_CONFIG: opt(z.string()),
    NEUROUTER_CONFIG_MODE: z.enum(['file', 'hybrid', 'console']).default('hybrid'),
    NEUROUTER_ROLE: z.enum(['all']).default('all'),
    NEUROUTER_EXECUTOR_MODE: z.enum(['embedded', 'remote', 'local', 'off']).default('embedded'),
    /** Mock state (multi-tenancy spec §7): `db` (shared by every instance) or `memory` (one process; the CLI). */
    NEUROUTER_MOCK_STORE: z.enum(['db', 'memory']).default('db'),
    /** Remote executor: `unix:///path.sock`, `tcp://host:port`, or `ws://` / `wss://` (WebSocket, e.g. a Cloud Run service). */
    NEUROUTER_EXECUTOR_URL: opt(z.string()),
    NEUROUTER_EXECUTOR_TOKEN: opt(z.string()),
    /** WebSocket executor only: `gcp-id-token` also sends a Google ID token from the metadata server (Cloud Run IAM invoker). */
    NEUROUTER_EXECUTOR_AUTH: z.enum(['none', 'gcp-id-token']).default('none'),
    /** WebSocket executor only: close the connection after this many idle seconds, so the executor can scale to zero (0 = keep it open). */
    NEUROUTER_EXECUTOR_IDLE_SEC: z.coerce.number().int().min(0).max(86_400).default(60),
    NEUROUTER_EXECUTOR_SOCKET: z.string().default('/tmp/neurouter-executor.sock'),
    NEUROUTER_EXECUTOR_POOL_MAX: z.coerce.number().int().min(1).max(256).default(4),
    NEUROUTER_EXECUTOR_PREWARM: z.coerce.number().int().min(0).max(256).default(2),
    /**
     * Run each script's worker process in its own network namespace (Linux user namespaces): `auto` when the
     * platform allows it, `required` refuses scripts when it doesn't, `off` never. Embedded and local executors.
     */
    NEUROUTER_EXECUTOR_NETWORK_ISOLATION: z.enum(['auto', 'required', 'off']).default('auto'),
    MONTY_BINARY_PATH: opt(z.string()),
    MONTY_BINARY_SHA256: opt(z.string()),
    /** BYOK model provider keys (each optional; an env key wins over a key stored in the console). */
    OPENAI_API_KEY: opt(z.string()),
    ANTHROPIC_API_KEY: opt(z.string()),
    GEMINI_API_KEY: opt(z.string()),
    NEUROUTER_EVAL_MODEL: z.string().default(DEFAULT_EVAL_MODEL),
    /** Test/dev only: `stub` (deterministic heuristic provider) or `fake:<fixture dir>` (NODE_ENV=test). */
    NEUROUTER_EVAL_LLM: opt(z.string()),
    NEUROUTER_EVAL_FAKE_LLM: opt(z.string()),
    NEUROUTER_DEMO_READ_ONLY: zBool.default(false),
    NEUROUTER_PUBLIC_REPORTS: zBool.default(true),
    NEUROUTER_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
    /** Former public base URLs whose `/mcp/...` resource URIs stay valid for OAuth tokens (spec §11 M4), comma-separated. */
    NEUROUTER_RESOURCE_ALIASES: zCsv.default([]),
    /** Maintenance window (spec §11 M3): 503 on `/mcp` and on mutating `/api` calls. */
    NEUROUTER_MAINTENANCE: zBool.default(false),
    /**
     * Agent contract written to servers created from now on (contract-v2 D4): `2` (default; one envelope for
     * every tool result) or `1`. Servers created before contract 2 keep `1` until switched (`exposure.contract`).
     * The per-tool outputSchema setting is `exposure.outputSchema` (server/environment; replaces NEUROUTER_OUTPUT_SCHEMA).
     */
    NEUROUTER_NEW_SERVER_CONTRACT: z.coerce.number().pipe(z.union([z.literal(1), z.literal(2)])).default(2),
  });

const DB_URL = /^(sqlite:|postgres:\/\/|postgresql:\/\/)/;

/** Env schema of the server process. */
export const Env = EnvFields.superRefine((e, ctx) => {
    const prod = e.NODE_ENV === 'production';
    if (prod && !e.PUBLIC_URL) ctx.addIssue({ code: 'custom', path: ['PUBLIC_URL'], message: 'PUBLIC_URL is required in production' });
    if (prod && e.PUBLIC_URL && !e.PUBLIC_URL.startsWith('https://'))
      ctx.addIssue({ code: 'custom', path: ['PUBLIC_URL'], message: 'PUBLIC_URL must be https in production' });
    if (e.PUBLIC_URL?.endsWith('/')) ctx.addIssue({ code: 'custom', path: ['PUBLIC_URL'], message: 'PUBLIC_URL must not end with a slash' });
    if (prod && e.NEUROUTER_EXECUTOR_MODE === 'local')
      ctx.addIssue({ code: 'custom', path: ['NEUROUTER_EXECUTOR_MODE'], message: 'NEUROUTER_EXECUTOR_MODE=local is refused in production (use embedded or remote)' });
    if (e.NEUROUTER_EXECUTOR_MODE === 'remote') {
      if (!e.NEUROUTER_EXECUTOR_URL) ctx.addIssue({ code: 'custom', path: ['NEUROUTER_EXECUTOR_URL'], message: 'NEUROUTER_EXECUTOR_URL is required when NEUROUTER_EXECUTOR_MODE=remote' });
      if (e.NEUROUTER_EXECUTOR_AUTH === 'gcp-id-token' && e.NEUROUTER_EXECUTOR_URL && !/^wss?:\/\//.test(e.NEUROUTER_EXECUTOR_URL))
        ctx.addIssue({ code: 'custom', path: ['NEUROUTER_EXECUTOR_AUTH'], message: 'NEUROUTER_EXECUTOR_AUTH=gcp-id-token needs a ws:// or wss:// NEUROUTER_EXECUTOR_URL' });
      if (!e.NEUROUTER_EXECUTOR_TOKEN || e.NEUROUTER_EXECUTOR_TOKEN.length < 32)
        ctx.addIssue({ code: 'custom', path: ['NEUROUTER_EXECUTOR_TOKEN'], message: 'NEUROUTER_EXECUTOR_TOKEN (≥ 32 chars) is required when NEUROUTER_EXECUTOR_MODE=remote' });
    }
    if (e.NEUROUTER_EVAL_FAKE_LLM && e.NODE_ENV !== 'test')
      ctx.addIssue({ code: 'custom', path: ['NEUROUTER_EVAL_FAKE_LLM'], message: 'NEUROUTER_EVAL_FAKE_LLM is only allowed when NODE_ENV=test' });
    const oidcSet = [e.OIDC_ISSUER, e.OIDC_CLIENT_ID, e.OIDC_CLIENT_SECRET].filter(Boolean).length;
    if (oidcSet > 0 && oidcSet < 3)
      ctx.addIssue({ code: 'custom', path: ['OIDC_ISSUER'], message: 'OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET must be set together' });
    if (e.AUTH_PROVIDERS !== undefined) {
      for (const p of e.AUTH_PROVIDERS) {
        if (p === 'oidc') {
          if (oidcSet < 3) ctx.addIssue({ code: 'custom', path: ['AUTH_PROVIDERS'], message: 'AUTH_PROVIDERS lists oidc: OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are required' });
          continue;
        }
        for (const k of SOCIAL_PROVIDER_ENV[p]) if (!e[k]) ctx.addIssue({ code: 'custom', path: [k], message: `AUTH_PROVIDERS lists ${p}: ${k} is required` });
      }
    }
    // production needs a sign-in method other than the local link (§6.1). A read-only public demo
    // may run with none: visitors get the anonymous viewer session, admins use the CLI against the DB.
    if (prod && enabledAuthProviders(e).length === 0 && e.NEUROUTER_LOCAL_LINK !== true && !e.NEUROUTER_DEMO_READ_ONLY)
      ctx.addIssue({ code: 'custom', path: ['OIDC_ISSUER'], message: 'OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET (or AUTH_PROVIDERS) are required in production (or set NEUROUTER_LOCAL_LINK=true explicitly, or NEUROUTER_DEMO_READ_ONLY=true for a sign-in-free read-only demo)' });
    if (prod) {
      for (const k of ['NEUROUTER_MASTER_KEYS', 'NEUROUTER_ACTIVE_KEY_ID', 'HASH_PEPPER'] as const)
        if (!e[k]) ctx.addIssue({ code: 'custom', path: [k], message: `${k} is required in production` });
    }
    if (e.NEUROUTER_MASTER_KEYS) {
      try {
        const keys = parseMasterKeys(e.NEUROUTER_MASTER_KEYS);
        if (e.NEUROUTER_ACTIVE_KEY_ID && !keys.has(e.NEUROUTER_ACTIVE_KEY_ID))
          ctx.addIssue({ code: 'custom', path: ['NEUROUTER_ACTIVE_KEY_ID'], message: 'NEUROUTER_ACTIVE_KEY_ID must name one of NEUROUTER_MASTER_KEYS' });
      } catch (err) {
        ctx.addIssue({ code: 'custom', path: ['NEUROUTER_MASTER_KEYS'], message: (err as Error).message });
      }
    }
    checkDatabaseUrls(e, ctx);
  });

export type Env = z.infer<typeof Env>;

function checkDatabaseUrls(e: { DATABASE_URL: string; AUDIT_DATABASE_URL?: string | undefined }, ctx: z.RefinementCtx): void {
  if (!DB_URL.test(e.DATABASE_URL)) ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'DATABASE_URL must start with sqlite: or postgres://' });
  if (e.AUDIT_DATABASE_URL && !DB_URL.test(e.AUDIT_DATABASE_URL))
    ctx.addIssue({ code: 'custom', path: ['AUDIT_DATABASE_URL'], message: 'AUDIT_DATABASE_URL must start with sqlite: or postgres://' });
}

/**
 * The env subset the migration runner needs (`migrate.js`, a Cloud Run job / Helm Job): the database
 * URLs and pool sizes, the embedding dims (vector column) and NODE_ENV. No PUBLIC_URL, OIDC, master
 * keys or pepper, so a migrate job can run with only the database secret.
 */
export const MigrateEnv = EnvFields.pick({ NODE_ENV: true, DATABASE_URL: true, AUDIT_DATABASE_URL: true, EMBEDDINGS_DIMS: true }).superRefine(checkDatabaseUrls);

export type MigrateEnv = z.infer<typeof MigrateEnv>;
