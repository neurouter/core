import { staticHeaderProblem } from './static-headers.js';
import * as z from 'zod';
import { ContractVersion, DiscoveryMode, EnvironmentKind, ExposureMode, ConfirmMode, EnvAccess, OutputSchemaMode, Role, SpecFormatHint } from '../domain/index.js';
import { OPS_TOOLS } from '../mcp/tool-names.js';
import { LimitsInput } from './limits.js';
import { LoginExchangeConfig } from './login-exchange.js';
import { CedarSource, DefaultEffect, Policy, YamlOrgPolicies } from './policy.js';
import { SecretRefString } from './secret-ref.js';
import { IdentityMapping } from './identity.js';

/**
 * `neurouter.yaml` (backend §6.2): the GitOps source for servers, environments and instance
 * settings. It never contains secret values, only references (`env:NAME`, `secret:NAME`).
 * Objects are strict so typos are reported with their path.
 */

export const SERVER_SLUG_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
export const ENV_SLUG_RE = /^[a-z][a-z0-9-]{0,30}$/;
/** The built-in environment every server gets unless the file declares one with this slug (A42). */
export const BUILTIN_MOCK_ENV = 'mock';
/** `baseUrl: mock:` routes to the in-process mock generated from the spec (§16). */
export const MOCK_BASE_URL = 'mock:';

const HttpUrl = z.url({ protocol: /^https?$/ });
const ServerSlug = z.string().regex(SERVER_SLUG_RE, 'server slug: lowercase letters, digits and dashes, 3–40 chars, starting with a letter');
const EnvSlugYaml = z.string().regex(ENV_SLUG_RE, 'environment slug: lowercase letters, digits and dashes, 1–31 chars, starting with a letter');
const HeaderName = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/, 'invalid header name');

export const BaseUrl = z.union([z.literal(MOCK_BASE_URL), HttpUrl], { error: 'baseUrl must be "mock:" or an http(s) URL' });

/* ------------------------------------------------------------------ upstream auth (§13.5) */

const NamedSecret = z.strictObject({ name: z.string().min(1).max(128), secret: SecretRefString });

export const YamlUpstreamAuth = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('none') }),
  z.strictObject({ type: z.literal('bearer'), secret: SecretRefString }),
  z.strictObject({ type: z.literal('header'), header: NamedSecret.extend({ name: HeaderName }) }),
  /** Discouraged (the secret ends up in URLs); lint warns. */
  z.strictObject({ type: z.literal('query'), query: NamedSecret }),
  z.strictObject({ type: z.literal('basic'), username: z.string().min(1).max(256), secret: SecretRefString }),
  z.strictObject({
    type: z.literal('oauth_client_credentials'),
    /** `tokenUrl` may be left out for an MCP-upstream server: it is discovered from the server's metadata. */
    oauth_client_credentials: z.strictObject({ tokenUrl: HttpUrl.optional(), clientId: z.string().min(1), clientSecret: SecretRefString, scopes: z.array(z.string()).default([]), audience: z.string().optional() }),
  }),
  z
    .strictObject({
      type: z.literal('oauth_passthrough'),
      /** Broker mode (default): the user connects once via the API's own authorization server. */
      oauth_passthrough: z
        .strictObject({ authorizationUrl: HttpUrl, tokenUrl: HttpUrl, clientId: z.string().min(1), clientSecret: SecretRefString.optional(), scopes: z.array(z.string()).default([]) })
        .optional(),
      /** External-AS mode (§13.4): forward the inbound JWT, only when its `aud` contains `upstreamAudience`. */
      forwardInboundToken: z.boolean().optional(),
      upstreamAudience: z.string().min(1).optional(),
    })
    .superRefine((a, ctx) => {
      if (a.forwardInboundToken && !a.upstreamAudience) ctx.addIssue({ code: 'custom', path: ['upstreamAudience'], message: 'forwardInboundToken requires upstreamAudience' });
      if (!a.forwardInboundToken && !a.oauth_passthrough) ctx.addIssue({ code: 'custom', path: ['oauth_passthrough'], message: 'broker mode needs oauth_passthrough { authorizationUrl, tokenUrl, clientId, scopes }' });
    }),
  /**
   * Per-user sign-in through the API's own login call. `access: customers` lets anyone who can sign in to the
   * API connect (no Neurouter account); absent or `members`: organization members only.
   */
  z.strictObject({ type: z.literal('login_exchange'), login_exchange: LoginExchangeConfig, access: EnvAccess.optional() }),
  /**
   * MCP-upstream servers (docs/mcp-upstreams.md): Neurouter signs in at the MCP server's own authorization server.
   * `per_user` (default): each member signs in once; `shared`: an admin connects one account everybody uses.
   */
  z.strictObject({
    type: z.literal('mcp_oauth'),
    mcp_oauth: z
      .strictObject({
        mode: z.enum(['per_user', 'shared']).default('per_user'),
        registration: z.enum(['auto', 'preregistered', 'cimd', 'dcr']).default('auto'),
        clientId: z.string().min(1).max(512).optional(),
        clientSecret: SecretRefString.optional(),
        scopes: z.array(z.string().min(1)).default([]),
        issuer: HttpUrl.optional(),
      })
      .default({ mode: 'per_user', registration: 'auto', scopes: [] }),
    /** Forward an inbound external-issuer token whose audience names the upstream (off by default). */
    forwardInboundToken: z.boolean().optional(),
    upstreamAudience: z.string().min(1).optional(),
  }),
]);
export type YamlUpstreamAuth = z.infer<typeof YamlUpstreamAuth>;

/* ------------------------------------------------------------------ environments */

export const YamlWrites = z.strictObject({
  enabled: z.boolean().default(false),
  /** Allow-list of write tools; omitted = all write tools. */
  tools: z.array(z.string().min(1)).optional(),
  /** Prod default: `elicit`; never `none` on prod. Non-prod default: `none`. */
  confirm: ConfirmMode.optional(),
});
export type YamlWrites = z.infer<typeof YamlWrites>;

export const YamlEnvironment = z
  .strictObject({
    slug: EnvSlugYaml,
    name: z.string().min(1).max(100).optional(),
    kind: EnvironmentKind,
    baseUrl: BaseUrl,
    auth: YamlUpstreamAuth.default({ type: 'none' }),
    headers: z.record(HeaderName, z.string().max(4096)).default({}),
    writes: YamlWrites.default({ enabled: false }),
    codeMode: z.boolean().default(true),
    limits: LimitsInput.optional(),
    policies: z.array(Policy).default([]),
    /** What the environment answers when no policy decides (`allow` by default). */
    defaultEffect: DefaultEffect.optional(),
    /** Native Cedar policies of the environment, evaluated after `policies`. */
    cedar: CedarSource.optional(),
    /** Outbound host allow-list (default: the baseUrl host only). */
    allowedHosts: z.array(z.string().min(1).max(253)).optional(),
    /** Allow plain http for prod when the host is in a private network (§9.9). */
    allowHttp: z.boolean().optional(),
    /** Pin new builds automatically (dev/qa default true; prod default false, A3). */
    autoPromote: z.boolean().optional(),
    /** Pin a build by hash prefix (prod promotion from the file). */
    build: z.string().regex(/^[0-9a-f]{6,64}$/, 'build: a build hash prefix (hex)').optional(),
    /** Per-environment discovery override. */
    discovery: DiscoveryMode.optional(),
    /** Per-environment agent contract (overrides the server's exposure.contract). */
    contract: ContractVersion.optional(),
    /** Per-environment outputSchema mode (overrides the server's exposure.outputSchema). */
    outputSchema: OutputSchemaMode.optional(),
  })
  .superRefine((e, ctx) => {
    if (e.kind === 'prod' && e.writes.confirm === 'none') ctx.addIssue({ code: 'custom', path: ['writes', 'confirm'], message: 'prod environments cannot use confirm: none (use elicit or deny_without_elicitation)' });
    for (const name of Object.keys(e.headers)) {
      // static headers must not carry literal credentials: those belong in `auth`, or in a secret: reference (P1-16)
      const problem = staticHeaderProblem(name, e.headers[name]!);
      if (problem) ctx.addIssue({ code: 'custom', path: ['headers', name], message: problem });
    }
    if (e.baseUrl === MOCK_BASE_URL && e.auth.type !== 'none') ctx.addIssue({ code: 'custom', path: ['auth'], message: 'mock environments take no credentials (auth: { type: none })' });
  });
export type YamlEnvironment = z.infer<typeof YamlEnvironment>;

/* ------------------------------------------------------------------ servers */

export const YamlSpecSource = z
  .strictObject({
    url: HttpUrl.optional(),
    /** Relative to the yaml file. */
    path: z.string().min(1).optional(),
    format: SpecFormatHint.optional(),
    graphql: z.strictObject({ endpointPath: z.string().startsWith('/').default('/graphql'), selectionDepth: z.number().int().min(1).max(5).default(2) }).optional(),
    /** Re-fetch a `url` spec daily (job `spec.refresh`). */
    refresh: z.enum(['never', 'daily']).default('never'),
  })
  .refine((s) => (s.url === undefined) !== (s.path === undefined), 'spec needs exactly one of url or path');
export type YamlSpecSource = z.infer<typeof YamlSpecSource>;

/** An existing MCP server as the source (docs/mcp-upstreams.md; needs NEUROUTER_MCP_UPSTREAMS=on). */
export const YamlMcpSource = z.strictObject({
  url: HttpUrl,
  /** `sse` is the deprecated HTTP+SSE transport (protocol 2024-11-05); stdio servers are not supported. */
  transport: z.enum(['auto', 'streamable_http', 'sse']).default('auto'),
  sync: z
    .strictObject({ interval: z.enum(['15m', '30m', '1h', '6h', '12h', 'daily', 'never']).default('6h'), accept: z.enum(['none', 'additive', 'all']).default('additive') })
    .default({ interval: '6h', accept: 'additive' }),
  annotationTrust: z.enum(['verify', 'trust', 'ignore']).default('verify'),
  /** The environment whose credential lists the tools (default: the first non-mock one). */
  sourceEnvironment: EnvSlugYaml.optional(),
});
export type YamlMcpSource = z.infer<typeof YamlMcpSource>;

export const YamlExposure = z.strictObject({
  mode: ExposureMode.default('auto'),
  discovery: DiscoveryMode.default('auto'),
  pinned: z.array(z.string().min(1)).default([]),
  /** Agent contract when the client does not negotiate one; omitted = the server keeps its stored value (new servers: the deployment default). */
  contract: ContractVersion.optional(),
  /** `outputSchema` in tools/list: envelope (default) | none | typed. */
  outputSchema: OutputSchemaMode.optional(),
  /** Contract 2: list tools take `where` (Neurouter filters the items after the call, with counts). Default off. */
  listFilters: z.boolean().optional(),
});

export const YamlOpsTools = z.strictObject(Object.fromEntries(OPS_TOOLS.map((t) => [t, z.boolean().optional()])) as Record<(typeof OPS_TOOLS)[number], z.ZodOptional<z.ZodBoolean>>);

export const YamlServer = z
  .strictObject({
    slug: ServerSlug,
    name: z.string().min(1).max(100),
    description: z.string().max(2000).optional(),
    /** Exactly one of `spec` (an OpenAPI or GraphQL document) and `mcp` (an existing MCP server). */
    spec: YamlSpecSource.optional(),
    mcp: YamlMcpSource.optional(),
    /** Overlay file path (relative to the yaml file); when set, the overlay is file-managed. */
    overlay: z.string().min(1).optional(),
    exposure: YamlExposure.default({ mode: 'auto', discovery: 'auto', pinned: [] }),
    opsTools: YamlOpsTools.default({}),
    publicReport: z.boolean().default(false),
    environments: z.array(YamlEnvironment).default([]),
  })
  .superRefine((s, ctx) => {
    if ((s.spec === undefined) === (s.mcp === undefined)) ctx.addIssue({ code: 'custom', path: ['spec'], message: 'a server needs exactly one of spec or mcp' });
    s.environments.forEach((e, i) => {
      if (e.auth.type === 'mcp_oauth' && !s.mcp) ctx.addIssue({ code: 'custom', path: ['environments', i, 'auth'], message: 'auth type mcp_oauth is for MCP-upstream servers (mcp: { url })' });
      if (e.auth.type === 'oauth_client_credentials' && !e.auth.oauth_client_credentials.tokenUrl && !s.mcp) ctx.addIssue({ code: 'custom', path: ['environments', i, 'auth', 'oauth_client_credentials', 'tokenUrl'], message: 'tokenUrl is required (it is discovered only for MCP-upstream servers)' });
    });
    if (s.mcp?.sourceEnvironment && !s.environments.some((e) => e.slug === s.mcp!.sourceEnvironment)) ctx.addIssue({ code: 'custom', path: ['mcp', 'sourceEnvironment'], message: `no environment "${s.mcp.sourceEnvironment}" in this server` });
    const seen = new Set<string>();
    s.environments.forEach((e, i) => {
      if (seen.has(e.slug)) ctx.addIssue({ code: 'custom', path: ['environments', i, 'slug'], message: `duplicate environment slug "${e.slug}"` });
      seen.add(e.slug);
    });
  });
export type YamlServer = z.infer<typeof YamlServer>;

/* ------------------------------------------------------------------ instance, auth, settings */

export const YamlOidc = z.strictObject({
  issuer: HttpUrl,
  clientId: z.string().min(1),
  clientSecret: SecretRefString,
  displayName: z.string().max(100).optional(),
  scopes: z.array(z.string()).optional(),
  adminGroups: z.array(z.string()).default([]),
  groupsClaim: z.string().optional(),
  allowedEmailDomains: z.array(z.string()).default([]),
  defaultRole: Role.optional(),
});

export const YamlExternalAs = z.strictObject({
  issuer: HttpUrl,
  jwksUri: HttpUrl.optional(),
  /** `auto` = the MCP resource URI of each endpoint. */
  audience: z.string().min(1).default('auto'),
  requiredScopes: z.array(z.string()).default([]),
  /** External scope → Neurouter OAuth scope (default identity for mcp:tools/mcp:write/mcp:code). */
  scopeMap: z.record(z.string(), z.enum(['mcp:tools', 'mcp:write', 'mcp:code'])).optional(),
});

export const EvalEffort = z.enum(['low', 'medium', 'high']);
export type EvalEffort = z.infer<typeof EvalEffort>;

export const YamlSettings = z.strictObject({
  codeMode: z.strictObject({ enabled: z.boolean().default(true) }).optional(),
  evals: z
    .strictObject({
      model: z.string().min(1).optional(),
      judgeModel: z.string().min(1).optional(),
      generatorModel: z.string().min(1).optional(),
      apiKey: SecretRefString.optional(),
      effort: EvalEffort.optional(),
      repeats: z.number().int().min(1).max(5).optional(),
      fallbacks: z.enum(['default', 'off']).optional(),
    })
    .optional(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
  discovery: z.strictObject({ nativeSearchClients: z.array(z.string()).default([]) }).optional(),
  tasks: z.strictObject({ labelInferred: z.boolean().default(false) }).optional(),
  audit: z
    .strictObject({
      storeOutputs: z.boolean().optional(),
      /** SIEM export: signed NDJSON POSTs of every audit row (at-least-once; receivers dedupe on id). */
      webhook: z.strictObject({ url: HttpUrl, secret: SecretRefString.optional(), enabled: z.boolean().default(true) }).optional(),
      /** SIEM export: one OTel log record per audit row over OTLP (standard OTEL_EXPORTER_OTLP_* variables). */
      otelLogs: z.boolean().optional(),
    })
    .optional(),
});
export type YamlSettings = z.infer<typeof YamlSettings>;

export const NeurouterYaml = z
  .strictObject({
    version: z.literal(1),
    instance: z.strictObject({ name: z.string().min(1).max(100).optional(), publicUrl: HttpUrl.optional() }).optional(),
    auth: z.strictObject({ oidc: YamlOidc.optional(), externalAs: YamlExternalAs.optional() }).optional(),
    settings: YamlSettings.optional(),
    /** IdP claims and groups mapping of the organization (Cedar design §5.5); see docs/sign-in.md. */
    identity: IdentityMapping.optional(),
    /** Organization-wide settings: the org policy layer (applies to every environment). */
    org: z.strictObject({ policies: YamlOrgPolicies.optional() }).optional(),
    servers: z.array(YamlServer).default([]),
  })
  .superRefine((f, ctx) => {
    const seen = new Set<string>();
    f.servers.forEach((s, i) => {
      if (seen.has(s.slug)) ctx.addIssue({ code: 'custom', path: ['servers', i, 'slug'], message: `duplicate server slug "${s.slug}"` });
      seen.add(s.slug);
    });
  });
export type NeurouterYaml = z.infer<typeof NeurouterYaml>;
export type NeurouterYamlInput = z.input<typeof NeurouterYaml>;

/** JSON Schema for editor completion (`npx neurouter validate --print-schema`). */
export function neurouterYamlJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(NeurouterYaml, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  return { ...schema, $id: 'https://neurouter.dev/schemas/neurouter.yaml.json', title: 'neurouter.yaml' };
}

/** The effective confirm mode for an environment (prod default `elicit`, else `none`). */
export function effectiveConfirm(kind: EnvironmentKind, confirm: ConfirmMode | undefined): ConfirmMode {
  if (confirm) return confirm;
  return kind === 'prod' ? 'elicit' : 'none';
}
