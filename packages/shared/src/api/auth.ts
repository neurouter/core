import * as z from 'zod';
import { Capability } from '../domain/capabilities.js';
import { ConfigMode } from '../domain/enums.js';
import { Role } from '../domain/roles.js';
import { Id } from './common.js';
import { TenantSummary } from './members.js';
import { endpoint } from './endpoint.js';

/* ------------------------------------------------------------------ auth (§14.2) */

/** Console sign-in providers (`AUTH_PROVIDERS`): `oidc` is the OIDC_* provider. */
export const AuthProviderId = z.enum(['google', 'github', 'microsoft', 'oidc']);
export type AuthProviderId = z.infer<typeof AuthProviderId>;

/** One sign-in button: a full-page navigation to `startUrl` (append `?returnTo=`). */
export const AuthProviderButton = z.object({ id: AuthProviderId, displayName: z.string(), startUrl: z.string() });
export type AuthProviderButton = z.infer<typeof AuthProviderButton>;

export const AuthConfig = z.object({
  oidc: z.object({ enabled: z.boolean(), displayName: z.string() }),
  /** Every enabled sign-in provider, in display order (0.5.2; the OIDC_* provider, when on, is listed too). */
  providers: z.array(AuthProviderButton).optional(),
  /** One-time console sign-in links (`npx neurouter console-link`) are enabled. */
  localLink: z.boolean(),
  demoReadOnly: z.boolean(),
  orgName: z.string(),
  /** Target of the console's "Report an issue" button (`NEUROUTER_ISSUE_URL`); null when `off`. Absent from older servers: no button. */
  issueUrl: z.string().nullable().optional(),
  /**
   * Where a signed-in user without an organization can create one (`NEUROUTER_SIGNUP_URL`, a same-origin path or an
   * http(s) URL); the "not a member of any organization" page links to it. Null or absent: no link.
   */
  signupUrl: z.string().nullable().optional(),
  /** Deployment feature flags from server extensions (multi-tenancy spec §1.4, e.g. `{ tenancy: { multi: true } }`); `{}` in OSS. */
  features: z.record(z.string(), z.unknown()).optional(),
});
export type AuthConfig = z.infer<typeof AuthConfig>;

/** `:provider` of the provider routes; unknown or disabled providers answer 404 (checked by the handler). */
export const ProviderParams = z.object({ provider: z.string().max(32) });
export type ProviderParams = z.infer<typeof ProviderParams>;

export const OidcStartQuery = z.object({ returnTo: z.string().max(2048).optional() });
export type OidcStartQuery = z.infer<typeof OidcStartQuery>;

/** Error codes the backend puts on `/auth/login?error=`. `session_expired` is set by the SPA itself. */
export const LoginErrorCode = z.enum(['access_denied', 'no_account', 'disabled', 'domain_not_allowed', 'email_not_verified', 'idp_error', 'link_invalid', 'session_expired']);
export type LoginErrorCode = z.infer<typeof LoginErrorCode>;

/** The token from the `PUBLIC_URL/auth/link#t=<token>` fragment. */
export const LinkLoginBody = z.object({ token: z.string().min(16).max(256) });
export type LinkLoginBody = z.infer<typeof LinkLoginBody>;

export const LogoutResult = z.object({ endSessionUrl: z.string().nullable() });
export type LogoutResult = z.infer<typeof LogoutResult>;

/**
 * True when `returnTo` is a same-origin, path-only target (`/x`, not `//x`, `/\x`, `https://…`, `javascript:`).
 * Used by both the backend (callback redirect) and the SPA (login page). COPY Hub.
 */
export function isSafeReturnTo(value: string | null | undefined): value is string {
  if (!value || typeof value !== 'string' || value.length > 2048) return false;
  if (!value.startsWith('/')) return false;
  if (value.startsWith('//') || value.startsWith('/\\')) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  if (value.includes('\\')) return false;
  return true;
}

/* ------------------------------------------------------------------ me */

export const Features = z.object({
  codeMode: z.boolean(),
  embeddings: z.enum(['ready', 'loading', 'disabled', 'error']),
  /** A model provider key (OpenAI, Anthropic or Gemini; env or stored) is configured. */
  evals: z.boolean(),
  oauthBroker: z.boolean(),
  externalAs: z.boolean(),
  events: z.boolean(),
  configMode: ConfigMode,
  /** Policies are evaluated (`NEUROUTER_POLICIES=on`, the Cedar engine). Absent from older servers. */
  policies: z.boolean().optional(),
  /**
   * Policy tools of the host this organization can use (`extensions.policies`, narrowed by the plan): a policy editor
   * (`editorUrl`, a same-origin path), simulation against the audit log, formal analysis, and whether publishes may
   * wait for approval (`publishGate`). Absent from older servers: none.
   */
  policyTools: z.object({ editorUrl: z.string().nullable(), simulate: z.boolean(), analyze: z.boolean(), publishGate: z.boolean() }).optional(),
  /** The Admin MCP (docs/admin-mcp.md): the deployment mode (`NEUROUTER_ADMIN_MCP`) and whether the organization turned it on. Absent from older servers: off. */
  adminMcp: z.object({ mode: z.enum(['off', 'read', 'on']), enabled: z.boolean() }).optional(),
});
export type Features = z.infer<typeof Features>;

export const Badges = z.object({ inboxOpen: z.number().int().nonnegative(), evalsRunning: z.number().int().nonnegative() });
export type Badges = z.infer<typeof Badges>;

/** `role` is the user's role in the active organization (`viewer` with no capabilities when there is none). */
export const MeUser = z.object({ id: Id, email: z.string(), name: z.string(), role: Role, anonymous: z.boolean() });
export type MeUser = z.infer<typeof MeUser>;

export const Me = z.object({
  user: MeUser,
  /** The active organization of this request (multi-tenancy spec §3.3); null when the user has no membership. */
  tenant: TenantSummary.nullable(),
  /** Every organization the user belongs to (the switcher lists them when `tenancy.multi`). */
  tenants: z.array(TenantSummary),
  /** Several organizations on this deployment (cloud); false on a self-hosted install. */
  tenancy: z.object({ multi: z.boolean() }),
  capabilities: z.array(Capability),
  csrfToken: z.string(),
  features: Features,
  badges: Badges,
  instance: z.object({ name: z.string(), version: z.string(), demoReadOnly: z.boolean() }),
});
export type Me = z.infer<typeof Me>;

export const authEndpoints = {
  config: endpoint({
    method: 'GET', path: '/api/auth/config', kind: 'json', access: ['public'],
    summary: 'Login page configuration (OIDC, local link, demo mode)', response: AuthConfig,
  }),
  oidcStart: endpoint({
    method: 'GET', path: '/api/auth/oidc/start', kind: 'navigation', status: 302, access: ['public'],
    summary: 'Start OIDC sign-in (302 to the IdP; 404 when OIDC is off)', query: OidcStartQuery,
  }),
  oidcCallback: endpoint({
    method: 'GET', path: '/api/auth/oidc/callback', kind: 'navigation', status: 302, access: ['public'],
    summary: 'OIDC callback (302 to returnTo or /auth/login?error=)',
  }),
  providerStart: endpoint({
    method: 'GET', path: '/auth/login/:provider', kind: 'navigation', status: 302, access: ['public'],
    summary: 'Start sign-in with a provider (google, github, microsoft, oidc; 302 to the provider; 404 when it is not enabled)', params: ProviderParams, query: OidcStartQuery,
  }),
  providerCallback: endpoint({
    method: 'GET', path: '/auth/callback/:provider', kind: 'navigation', status: 302, access: ['public'],
    summary: 'Provider callback (redirect URI PUBLIC_URL/auth/callback/<provider>; 302 to returnTo or /auth/login?error=)', params: ProviderParams,
  }),
  link: endpoint({
    method: 'POST', path: '/api/auth/link', kind: 'json', access: ['public'],
    summary: 'Exchange a one-time local sign-in link token for a session (401 when expired or used)', body: LinkLoginBody, response: Me,
  }),
  logout: endpoint({
    method: 'POST', path: '/api/auth/logout', kind: 'json', access: ['user'], tenant: false,
    summary: 'Sign out of the current session', response: LogoutResult,
  }),
} as const;

/** Current count and plan limit of one resource. */
export const ResourceLimit = z.object({ used: z.number().int().nonnegative(), limit: z.number().int().nonnegative() });
export type ResourceLimit = z.infer<typeof ResourceLimit>;

/**
 * What the active organization's plan includes (0.5.3; the host's `entitlements` extension). On a self-hosted
 * install everything is available and nothing is limited (`plan: null`, `limits: {}`).
 */
export const PlanEntitlements = z.object({
  /** Display name of the plan (e.g. "Free"); null when the deployment has no plans. */
  plan: z.string().nullable(),
  /** Code mode is part of the plan (the organization's own switch is `features.codeMode` / Settings). */
  codeMode: z.object({ available: z.boolean() }),
  /** Resources the plan limits, with the current count; a resource that is not listed is not limited. */
  limits: z.object({ server: ResourceLimit, environment: ResourceLimit, api_key: ResourceLimit, member: ResourceLimit }).partial(),
  /** Where an owner can upgrade (http(s) URL or same-origin path); null when the deployment has none. */
  upgradeUrl: z.string().nullable(),
});
export type PlanEntitlements = z.infer<typeof PlanEntitlements>;

/**
 * The signed-in user's IdP groups and claims in the active organization (`/api/me/identity`), for debugging a
 * mapping: what the latest sign-in captured and what the mapping makes of it (what policies see).
 */
export const MeIdentity = z.object({
  /** The latest verified sign-in; null when none was captured (e.g. a one-time local link). */
  source: z.object({ provider: z.string(), issuer: z.string(), capturedAt: z.string() }).nullable(),
  /** Captured claim values (only the claims a mapping names). */
  captured: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  /** Claims the IdP didn't include (Entra groups overage, distributed claims) or that were invalid or too long. */
  unresolved: z.array(z.string()),
  groups: z.array(z.string()),
  /** The group set is unknown (an unresolved groups claim, too many or invalid values): policies must not read it as empty. */
  groupsUnknown: z.boolean(),
  /** Why the groups are unknown (e.g. "groups unknown: sign in again; last sign-in 31 days ago"); null when known. */
  unknownReason: z.string().nullable(),
  claims: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
});
export type MeIdentity = z.infer<typeof MeIdentity>;

export const meEndpoints = {
  get: endpoint({
    method: 'GET', path: '/api/me', kind: 'json', access: ['user'], tenant: false,
    summary: 'Current user, capabilities, CSRF token, features and badges (demo mode: anonymous viewer)', response: Me,
  }),
  badges: endpoint({
    method: 'GET', path: '/api/me/badges', kind: 'json', access: ['user'], tenant: false,
    summary: 'Sidebar badge counts', response: Badges,
  }),
  identity: endpoint({
    method: 'GET', path: '/api/me/identity', kind: 'json', access: ['user'],
    summary: 'My IdP groups and claims in the active organization (latest sign-in, after the mapping)', response: MeIdentity,
  }),
  entitlements: endpoint({
    method: 'GET', path: '/api/me/entitlements', kind: 'json', access: ['user'],
    summary: "What the active organization's plan includes: code mode, resource limits with current counts, upgrade link", response: PlanEntitlements,
  }),
} as const;
