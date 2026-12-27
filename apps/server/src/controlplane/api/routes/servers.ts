import { ADMIN_SERVER_SLUG } from '@neurouter/shared';
import { mcpUrl, resourceMetadataUrl } from '../../../kernel/lib/mcp-url.js';
import { gunzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { COMPILER_VERSION, diffSpecs, parseOverlay, applyOverlayPatch, type AuthHint, type CompileResult, type CompileStage } from '@neurouter/compiler';
import { api, OPS_TOOLS, parseSecretRef, SAMPLE_SPEC_URL, OPS_VISIBILITY, readinessBand, type ConnectConfig, type EnvironmentCreate, type OpsTool, type PreviewEnvironmentHint, type SpecPreview, type SpecSourceIn, type ToolDef } from '@neurouter/shared';
import { toIso } from '../../../kernel/lib/clock.js';
import { AppError } from '../../../kernel/lib/errors.js';
import { newId } from '../../../kernel/lib/ids.js';
import { parseJsonColumn, toBool, toJsonColumn } from '../../../kernel/lib/json.js';
import { decodeCursor, clampLimit, toPage } from '../../../kernel/lib/pagination.js';
import { unindexBuildTools } from '../../../kernel/db/tools-fts.js';
import { CONFIG_CHANGED, environmentRuntime, parseExposure, parseOpsTools } from '../../../kernel/runtime-config.js';
import { requireTenant, requireUser, tenantOf } from '../../auth/guards.js';
import { assertEnvRefsAllowed } from '../env-refs.js';
import { assertCreateQuota } from '../quotas.js';
import { isCustomerAccess } from '../../../kernel/connect-url.js';
import { envRefDenialMessage } from '../../../kernel/secrets/env-refs.js';
import type { TenantRef } from '../../../kernel/tenancy/types.js';
import { assertConsoleManaged, assertWithinCodeCap, EnvironmentsService } from '../../environments/environments.service.js';
import { tenantCodeMode, type ApiContext } from '../context.js';
import { route } from '../routes.js';
import { SPEC_ROUTE_BODY_LIMIT } from '../../servers/fetch-spec.js';
import { wizardCompiles, type CompileKeyInput } from '../../servers/compile-cache.js';
import { compileRunner, OFF_THREAD_MIN_BYTES, unpackBuild } from '../../servers/compile-runner.js';
import { assertCompiles } from '../../servers/builds.service.js';
import { previewTitle, slugify } from '../../servers/preview-naming.js';
import { McpSourceConfig, type McpPreviewInfo, type McpPreviewSource } from '@neurouter/shared';
import { McpWireError } from '../../../kernel/mcp-upstream/client.js';
import { mcpOr422 } from './mcp-upstreams.js';

const PREVIEW_TTL_MS = 24 * 3_600_000;
/** A preview POST answers once the compile is done or after this long; the console polls the rest (P1-22). */
const PREVIEW_SYNC_WAIT_MS = 2_000;
/**
 * The compiles this process runs, by preview id: a call that needs the result (Finish, an overlay edit) waits for
 * it here instead of failing while the spec compiles. A preview compiling on another replica still answers 409.
 */
const previewCompiles = new Map<string, Promise<unknown>>();
/**
 * A `compiling` preview whose compile wrote nothing for this long, and that no compile in this process owns, lost
 * its compile (its replica stopped: scale to zero, a deploy, an OOM). The compile beats every
 * PREVIEW_HEARTBEAT_MS, so a live compile on another replica is never older than that.
 */
const PREVIEW_ORPHANED_MS = 3 * 60_000;
const PREVIEW_HEARTBEAT_MS = 30_000;
/** The 409 a call gets while another replica is still compiling the preview: the console waits and retries. */
const previewCompiling = () => new AppError('conflict', 'The spec is still compiling', { extensions: { reason: 'preview_compiling' } });
const STAGES = ['fetch', 'parse', 'validate', 'normalize', 'generate'] as const;

export const OPS_TITLES: Record<OpsTool | 'read_result', { title: string; description: string }> = {
  begin_task: { title: 'Begin a task', description: "Start tracking one user request as a task with the user's goal." },
  end_task: { title: 'End the task', description: 'Finish the current task with its outcome.' },
  report_unmet_need: { title: 'Report an unmet need', description: 'Tell the operators the user needs something no tool can do.' },
  log_decision: { title: 'Log a decision', description: 'Record a non-obvious choice and why.' },
  report_issue: { title: 'Report a tool issue', description: 'Report that a tool behaved wrongly or is documented misleadingly.' },
  explain_error: { title: 'Explain an error', description: 'Explain an error_id and how to fix the call.' },
  get_examples: { title: 'Get examples', description: 'Known-good example arguments or scripts for a tool.' },
  whoami: { title: 'Who am I', description: 'Environment, identity, scopes, writes, code mode and limits.' },
  read_result: { title: 'Read more of a truncated result', description: 'Page through a large result behind a handle.' },
};

/** A server of the request's tenant (another tenant's id reads as not found). */
export async function serverOr404(c: ApiContext, req: FastifyRequest, id: string) {
  return c.servers.get(tenantOf(req), id);
}

/** Bytes of a spec source; URL fetches go through safe-fetch (§6.2). */
export async function specBytes(c: ApiContext, source: SpecSourceIn): Promise<{ bytes: Uint8Array; sourceUrl: string | null; contentType: string | null }> {
  if ('url' in source) {
    const f = await c.fetchSpec(source.url);
    return { bytes: f.bytes, sourceUrl: source.url, contentType: f.contentType };
  }
  return { bytes: Buffer.from(source.content, 'utf8'), sourceUrl: null, contentType: null };
}

export interface GraphqlEndpointSource {
  url: string;
  /** `env:NAME` reference for one request header (stored with the server; never the value). */
  headerRef?: { name: string; secretRef: string };
}

/**
 * Introspects a live GraphQL endpoint (backend §8.3) through the SSRF-guarded outbound fetch.
 * `headers` are one-off request headers (never stored); `headerRef` must be an `env:NAME` reference
 * (stored `secret:` values belong to an environment, which does not exist before the import).
 */
export async function introspectEndpoint(c: Pick<ApiContext, 'introspectGraphql' | 'envRefs'>, tenant: TenantRef, src: GraphqlEndpointSource, headers: Array<{ name: string; value: string }> = []): Promise<{ bytes: Uint8Array; sourceUrl: string; contentType: string }> {
  const h: Record<string, string> = {};
  for (const x of headers) h[x.name.toLowerCase()] = x.value;
  if (src.headerRef) {
    const ref = parseSecretRef(src.headerRef.secretRef);
    if (!ref || ref.kind !== 'env') throw AppError.validation('The header reference must be env:NAME (stored secrets belong to an environment)', [{ path: ['source', 'headerRef', 'secretRef'], message: 'use env:NAME', code: 'unsupported_ref' }]);
    // G12: never a gateway-internal variable, and only when the tenant may use env references at all
    const denied = await c.envRefs.denial(tenant, ref.name);
    if (denied) throw AppError.validation(envRefDenialMessage(ref.name, denied), [{ path: ['source', 'headerRef', 'secretRef'], message: envRefDenialMessage(ref.name, denied), code: 'unsupported_ref' }]);
    const v = await c.envRefs.read(tenant, ref.name);
    if (!v) throw AppError.validation(`The server has no ${ref.name} environment variable`, [{ path: ['source', 'headerRef', 'secretRef'], message: `${ref.name} is not set`, code: 'ref_unresolved' }]);
    h[src.headerRef.name.toLowerCase()] = v;
  }
  const out = await c.introspectGraphql(src.url, h);
  return { bytes: out.bytes, sourceUrl: src.url, contentType: out.contentType };
}

/** The stored `servers.spec_source` for an introspected endpoint (re-import introspects again). */
function endpointSpecSource(src: GraphqlEndpointSource, graphql?: PreviewState['graphql']): Record<string, unknown> {
  return { graphqlEndpoint: src.url, ...(src.headerRef ? { headerRef: src.headerRef } : {}), format: 'graphql-introspection', ...(graphql ? { graphql } : {}) };
}

function compileInput(bytes: Uint8Array, slug: string, format?: string, graphql?: { selectionDepth?: number; endpointPath?: string }, overlay?: string) {
  return { spec: { bytes, ...(format ? { format: format as never } : {}), ...(graphql ? { graphql } : {}) }, ...(overlay ? { overlay } : {}), namespace: slug.replace(/-/g, '_') };
}

/** The cache key of a wizard compile (the slug gives the namespace the result is renamed for, not the key). */
function wizardKey(bytes: Uint8Array, slug: string, format: string | undefined, graphql: PreviewState['graphql'], overlay: string | undefined): CompileKeyInput {
  return { bytes, format, graphql, overlay: overlay ?? '', namespace: slug.replace(/-/g, '_') };
}

/** The tenant segment of the request's MCP URLs: the tenant slug on a multi-tenant deployment, else none (spec §3.2). */
export function mcpTenantOf(c: ApiContext, req: FastifyRequest): string | null {
  return c.tenancy.multi ? requireTenant(req).tenant.slug : null;
}

export function connectConfig(c: ApiContext, s: { slug: string; name: string; exposure: unknown }, e: Parameters<typeof environmentRuntime>[0], listedTools: number, codeMode: boolean, tenantSlug: string | null = null): ConnectConfig {
  const url = mcpUrl(c.config.publicUrl, s.slug, e.slug, tenantSlug);
  const rt = environmentRuntime(e);
  const exposure = parseExposure(s.exposure);
  const name = `${s.slug}-${e.slug}`;
  const header = 'Authorization: Bearer <NEUROUTER_API_KEY>';
  const codeHeader = `${header}" --header "X-Neurouter-Exposure: code`;
  // Cursor interpolates environment variables in url/headers as ${env:NAME} (a bare ${NAME} is sent as is)
  const jsonCfg = (extra: Record<string, string> = {}) => JSON.stringify({ mcpServers: { [name]: { url, headers: { Authorization: 'Bearer ${env:NEUROUTER_API_KEY}', ...extra } } } }, null, 2);
  const vscode = (extra: Record<string, string> = {}) => JSON.stringify({ inputs: [{ type: 'promptString', id: 'neurouter-key', description: 'Neurouter API key', password: true }], servers: { [name]: { type: 'http', url, headers: { Authorization: 'Bearer ${input:neurouter-key}', ...extra } } } }, null, 2);
  const curl = (extra = '') => `curl -s ${url} -H "${header}" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream"${extra} -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;
  // sign-in snippets: no key; the client discovers OAuth from the 401 and opens a browser
  const signInJson = (extra: Record<string, string> = {}) => JSON.stringify({ mcpServers: { [name]: { url, ...(Object.keys(extra).length ? { headers: extra } : {}) } } }, null, 2);
  const signInVscode = (extra: Record<string, string> = {}) => JSON.stringify({ servers: { [name]: { type: 'http', url, ...(Object.keys(extra).length ? { headers: extra } : {}) } } }, null, 2);
  const code = { 'X-Neurouter-Exposure': 'code' };
  return {
    setupPageUrl: url,
    access: isCustomerAccess(rt.auth) ? 'customers' : 'members',
    mcpUrl: url,
    resourceMetadataUrl: resourceMetadataUrl(c.config.publicUrl, s.slug, e.slug, tenantSlug),
    environment: { id: e.id, slug: e.slug, kind: e.kind },
    auth: { apiKey: true, oauth: true, externalAs: c.config.externalAs ? { issuer: c.config.externalAs.issuer } : null },
    summary: { exposure: exposure.mode, discovery: exposure.discovery, listedTools, codeMode, writesEnabled: rt.writes.enabled },
    clients: [
      { id: 'claude-code', name: 'Claude Code', snippet: `claude mcp add --transport http ${name} ${url} --header "${header}"`, codeModeOnlySnippet: `claude mcp add --transport http ${name} ${url} --header "${codeHeader}"`, signInSnippet: `claude mcp add --transport http ${name} ${url}`, signInCodeModeOnlySnippet: `claude mcp add --transport http ${name} ${url} --header "X-Neurouter-Exposure: code"`, apiKey: true, steps: null },
      // custom connectors: the URL only, and the app signs in (no API-key header); steps checked against the apps' docs, as on the setup page
      { id: 'claude', name: 'Claude', snippet: url, codeModeOnlySnippet: url, signInSnippet: url, signInCodeModeOnlySnippet: null, apiKey: false, steps: ['Open Customize › Connectors, choose + Add, then Add custom connector.', `Name it ${s.name}, paste the URL, and choose Continue; sign in when asked.`, 'On Team and Enterprise plans an owner adds the connector under Organization settings › Connectors first; members then choose Connect.'] },
      { id: 'chatgpt', name: 'ChatGPT', snippet: url, codeModeOnlySnippet: url, signInSnippet: url, signInCodeModeOnlySnippet: null, apiKey: false, steps: ['Open Plugins, choose +, then Add custom MCP server.', 'Paste the URL, set authentication to OAuth, and create it; sign in when asked.', 'Custom MCP servers need a ChatGPT plan that allows them (Business, Enterprise or Edu).'] },
      { id: 'cursor', name: 'Cursor', snippet: jsonCfg(), codeModeOnlySnippet: jsonCfg(code), signInSnippet: signInJson(), signInCodeModeOnlySnippet: signInJson(code), apiKey: true, steps: null },
      { id: 'vscode', name: 'VS Code', snippet: vscode(), codeModeOnlySnippet: vscode(code), signInSnippet: signInVscode(), signInCodeModeOnlySnippet: signInVscode(code), apiKey: true, steps: null },
      { id: 'http', name: 'HTTP (curl)', snippet: curl(), codeModeOnlySnippet: curl(' -H "X-Neurouter-Exposure: code"'), signInSnippet: null, signInCodeModeOnlySnippet: null, apiKey: true, steps: null },
    ],
  };
}

function descriptionQuality(t: ToolDef): 'none' | 'short' | 'ok' {
  const d = t.description.trim();
  if (!d || /^(GET|POST|PUT|PATCH|DELETE|HEAD) \//.test(d)) return 'none';
  return d.length < 40 ? 'short' : 'ok';
}

interface PreviewState {
  name: string | null;
  slug: string | null;
  format?: string;
  graphql?: { selectionDepth?: number; endpointPath?: string };
  /** Set when the spec came from introspecting a live endpoint. */
  graphqlEndpoint?: GraphqlEndpointSource;
  overlayYaml: string;
  /** When the running compile last wrote (P1-22): an older `compiling` row with no compile here was orphaned. */
  heartbeatAt?: number;
  /** Prefill for the wizard's environment step (absent on previews stored before 0.4.0). */
  environmentHint?: PreviewEnvironmentHint | null;
  /** The tools the wizard's Test connection probes (0.5.2): kept so a test does not compile the spec again. */
  probeTools?: ToolDef[];
  /** MCP upstreams: the server's source settings (stored with the server on Finish) and what the import found. */
  mcp?: { config: McpSourceConfig; info: McpPreviewInfo };
  result: Omit<SpecPreview, 'id' | 'expiresAt' | 'name' | 'slug' | 'overlayDraftYaml' | 'environmentHint'>;
}

/**
 * The real upstream as far as the import knows it (`SpecPreview.environmentHint`): the introspected
 * GraphQL endpoint (origin + endpointPath, and the header it was introspected with: a reference is
 * offered as is, a literal value only by its header name), else an absolute, untemplated OpenAPI
 * `servers[0].url` with the credential its security schemes ask for (P1b-14: the type and header name, no secret).
 */
export function environmentHintOf(endpoint: GraphqlEndpointSource | null, headers: ReadonlyArray<{ name: string; value: string }>, endpointPath: string | undefined, serverUrl: string | null, authHint: AuthHint | null = null): PreviewEnvironmentHint | null {
  if (endpoint) {
    const literal = headers[0];
    const auth: PreviewEnvironmentHint['auth'] = endpoint.headerRef
      ? { type: 'header', headerName: endpoint.headerRef.name, secretRef: endpoint.headerRef.secretRef }
      : literal
        ? { type: /^authorization$/i.test(literal.name) && /^bearer\s/i.test(literal.value) ? 'bearer' : 'header', headerName: literal.name, secretRef: null }
        : null;
    return { source: 'graphql_endpoint', baseUrl: new URL(endpoint.url).origin, endpointPath: endpointPath ?? '/graphql', auth };
  }
  if (!serverUrl || !/^https?:\/\/[^/]/i.test(serverUrl) || serverUrl.includes('{')) return null;
  try {
    const u = new URL(serverUrl);
    const auth: PreviewEnvironmentHint['auth'] = authHint ? { type: authHint.type, headerName: authHint.name ?? 'Authorization', secretRef: null } : null;
    return { source: 'openapi_servers', baseUrl: (u.origin + u.pathname).replace(/\/+$/, ''), endpointPath: null, auth };
  } catch {
    return null;
  }
}

/** The result of a preview whose compile has not finished yet (`status: compiling`). */
function compilingResult(stages: SpecPreview['stages'], slug: string | null): PreviewState['result'] {
  return { status: 'compiling', stages, kind: null, format: null, title: null, suggestedSlug: slug, operationCount: 0, counts: { tools: 0, writeTools: 0, hiddenByDefault: 0 }, diagnostics: [], tools: [], lint: null, preliminaryScore: null, diff: null };
}

/**
 * Stage rows as measured (P1-22). A failed compile: the stage that was running failed and the later ones were
 * skipped; one that ran every stage but has error diagnostics keeps the 0.5 shape (the stages after parse failed).
 */
function finishedStages(stages: SpecPreview['stages'], ok: boolean): SpecPreview['stages'] {
  if (ok) return stages;
  const at = stages.findIndex((x) => x.status === 'running' || x.status === 'pending');
  if (at < 0) return stages.map((x) => (x.name === 'fetch' || x.name === 'parse' ? x : { ...x, status: 'failed' as const }));
  return stages.map((x, i) => (i < at ? x : i === at ? { ...x, status: 'failed' as const } : { ...x, status: 'skipped' as const, durationMs: null }));
}

function previewFrom(r: CompileResult, slug: string | null, ms: number, diff: SpecPreview['diff'], stages?: SpecPreview['stages']): PreviewState['result'] {
  const visible = r.tools.filter((t) => !t.hidden);
  const ok = r.ok;
  return {
    status: ok ? 'ready' : 'failed',
    stages: stages ? finishedStages(stages, ok) : STAGES.map((name) => ({ name, status: ok || name === 'fetch' || name === 'parse' ? 'ok' : 'failed', durationMs: name === 'generate' ? ms : 0 })),
    kind: r.format ? (r.format.startsWith('graphql') ? 'graphql' : 'openapi') : null,
    format: r.format,
    title: r.title || null,
    suggestedSlug: slug,
    operationCount: r.operationCount,
    counts: { tools: r.tools.length, writeTools: visible.filter((t) => t.risk.write).length, hiddenByDefault: r.tools.length - visible.length },
    diagnostics: r.diagnostics.slice(0, 500),
    tools: r.tools.slice(0, 2000).map((t) => ({
      name: t.name,
      title: t.title,
      method: t.binding.type === 'http' ? t.binding.method : null,
      path: t.binding.type === 'http' ? t.binding.pathTemplate : null,
      field: 'rootType' in t.sourceRef ? `${t.sourceRef.rootType}.${t.sourceRef.field}` : null,
      write: t.risk.write,
      hidden: t.hidden,
      descriptionQuality: descriptionQuality(t),
      suggestedHide: [],
    })),
    lint: ok ? r.lint : null,
    preliminaryScore: ok ? r.lint.score : null,
    diff,
  };
}

/** An MCP server that could not be listed at import: what the wizard shows. */
function mcpImportError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof McpWireError) {
    if (err.kind === 'blocked') return AppError.validation('The MCP server address is not allowed by the outbound network policy', [{ path: ['source'], message: 'blocked address', code: 'blocked_address' }]);
    if (err.kind === 'http' && (err.detail.status === 401 || err.detail.status === 403)) return new AppError('validation_failed', 'The MCP server needs a credential to list its tools: import it through the wizard (spec preview) to sign in, or give a token header.', { extensions: { reason: 'mcp_auth_required' } });
    return new AppError('upstream_unavailable', `The MCP server could not be listed: ${err.message.slice(0, 300)}`);
  }
  return new AppError('upstream_unavailable', `The MCP server could not be listed: ${(err as Error).message.slice(0, 300)}`);
}

/** servers, opsTools, specs, builds, spec previews, readiness (§14.4, §14.5, §14.15). */
export async function serverRoutes(app: FastifyInstance, c: ApiContext): Promise<void> {
  const db = c.dbs.main.db;
  const envsFor = (req: FastifyRequest) => new EnvironmentsService(db, c.clock, c.coord, c.config, tenantOf(req));
  const v = c.views;

  route(app, 'servers.list', api.servers.list, async (req) => {
    const q = req.query;
    const limit = clampLimit(q.limit);
    const key = decodeCursor(q.cursor);
    // the Admin MCP's system server is configured on Settings → Agents, never listed with the organization's servers
    let qb = db.selectFrom('servers').selectAll().where('tenant_id', '=', tenantOf(req)).where('slug', '!=', ADMIN_SERVER_SLUG);
    if (q.q) qb = qb.where((eb) => eb.or([eb('slug', 'like', `%${q.q}%`), eb('name', 'like', `%${q.q}%`)]));
    if (q.status?.length) qb = qb.where('status', 'in', q.status);
    if (q.kind) qb = qb.where('kind', '=', q.kind);
    if (key) qb = qb.where('slug', '>', String(key[0]));
    const rows = await qb.orderBy('slug').limit(limit + 1).execute();
    const page = toPage(rows, limit, (r) => r, (r) => [r.slug]);
    return { items: await Promise.all(page.items.map((r) => v.serverRow(r))), nextCursor: page.nextCursor };
  });

  const createEnvironments = async (req: FastifyRequest, serverId: string, list: EnvironmentCreate[] | undefined) => {
    for (const e of list ?? []) if (e.slug !== 'mock') await envsFor(req).create(serverId, e);
  };

  route(app, 'servers.create', api.servers.create, async (req, reply) => {
    const u = requireUser(req);
    const body = req.body;
    await assertCreateQuota(c, req, 'server');
    if (body.environments?.some((e) => e.slug !== 'mock')) await assertCreateQuota(c, req, 'environment');
    const cap = await c.settings.get('codeLimitsCap');
    for (const [i, e] of (body.environments ?? []).entries()) {
      assertWithinCodeCap(e.limits, cap);
      await assertEnvRefsAllowed(c.envRefs, req, e.auth, ['environments', i, 'auth']);
    }
    if ('previewId' in body) {
      const p = await settledPreviewRow(req, body.previewId);
      if (!p.content) throw AppError.notFound('Spec preview');
      const st = parseJsonColumn<PreviewState>(p.state)!;
      if (st.result.status === 'compiling') throw previewCompiling();
      // P1-22: the preview's compile when its input is unchanged (the overlay; the slug only names the namespace,
      // and the build renames the tools for it), else compile once here. N-8: the build takes it as its build pack,
      // so the request thread never rebuilds the whole result (Stripe: a 1 s stall on a 2 vCPU instance).
      const key = wizardKey(p.content, body.slug, st.format, st.graphql, st.overlayYaml || undefined);
      const input = compileInput(p.content, body.slug, st.format, st.graphql, st.overlayYaml || undefined);
      const pack = await unpackBuild(await wizardCompiles.getOrCompileBuild(key, () => compileRunner.compilePacked({ input })));
      wizardCompiles.delete(key);
      assertCompiles(pack);
      const { server } = await c.servers.create({
        tenantId: tenantOf(req),
        slug: body.slug,
        name: body.name,
        ...(body.description !== undefined ? { description: body.description } : {}),
        spec: { bytes: p.content, sourceUrl: p.source_url, ...(st.format ? { formatHint: st.format as never } : {}) },
        specSource: st.mcp ? { mcp: st.mcp.config } : st.graphqlEndpoint ? endpointSpecSource(st.graphqlEndpoint, st.graphql) : { ...(p.source_url ? { url: p.source_url } : { upload: true }), ...(st.format ? { format: st.format } : {}), ...(st.graphql ? { graphql: st.graphql } : {}) },
        overlay: st.overlayYaml.trim() ? { yaml: st.overlayYaml, source: 'console', message: 'Initial overlay from the import wizard' } : null,
        createdBy: u.id,
        packed: { pack, namespace: input.namespace },
      });
      await createEnvironments(req, server.id, body.environments);
      await db.deleteFrom('spec_previews').where('id', '=', p.id).where('tenant_id', '=', tenantOf(req)).execute();
      reply.status(201);
      return v.serverDetail(await c.servers.get(tenantOf(req), server.id));
    }
    if (await c.servers.bySlug(tenantOf(req), body.slug)) throw AppError.conflict(`A server named "${body.slug}" already exists`);
    if ('mcp' in body.source) {
      // an MCP server by URL: a snapshot of its tools is the spec (docs/mcp-upstreams.md)
      const m = mcpOr422(c);
      const cfg = McpSourceConfig.parse({ url: body.source.mcp.url, ...(body.source.mcp.transport ? { transport: body.source.mcp.transport } : {}), ...(body.source.mcp.annotationTrust ? { annotationTrust: body.source.mcp.annotationTrust } : {}) });
      const snap = await m.sync.snapshotUrl(cfg.url, {}, cfg.transport, false).catch((err: unknown) => {
        throw mcpImportError(err);
      });
      const { server, build } = await c.servers.create({
        tenantId: tenantOf(req),
        slug: body.slug,
        name: body.name,
        ...(body.description !== undefined ? { description: body.description } : {}),
        spec: { bytes: snap.bytes, sourceUrl: cfg.url, contentType: 'application/json', formatHint: 'mcp-tools' },
        specSource: { mcp: cfg },
        createdBy: u.id,
        check: (r) => assertCompiles(r),
      });
      const envs = body.environments?.some((e) => e.slug !== 'mock') ? body.environments : [{ slug: 'dev', name: 'Dev', kind: 'dev' as const, baseUrl: cfg.url, auth: { type: 'none' as const } }];
      await createEnvironments(req, server.id, envs);
      await m.sync.recordSnapshot(tenantOf(req), server.id, snap, cfg.url);
      const jobId = await c.jobs.start(tenantOf(req), 'server_import', { serverId: server.id }, u.id, async () => ({ serverId: server.id, buildId: build.build.id, status: build.build.status }));
      return { server: await v.serverDetail(await c.servers.get(tenantOf(req), server.id)), jobId };
    }
    const src = await specBytes(c, body.source);
    const { server, build } = await c.servers.create({
      tenantId: tenantOf(req),
      slug: body.slug,
      name: body.name,
      ...(body.description !== undefined ? { description: body.description } : {}),
      spec: { bytes: src.bytes, sourceUrl: src.sourceUrl, contentType: src.contentType, ...(body.format ? { formatHint: body.format } : {}) },
      specSource: { ...(src.sourceUrl ? { url: src.sourceUrl } : { upload: true }), ...(body.format ? { format: body.format } : {}), ...(body.graphql ? { graphql: body.graphql } : {}) },
      createdBy: u.id,
      check: (r) => assertCompiles(r),
    });
    await createEnvironments(req, server.id, body.environments);
    const jobId = await c.jobs.start(tenantOf(req), 'server_import', { serverId: server.id }, u.id, async () => ({ serverId: server.id, buildId: build.build.id, status: build.build.status }));
    return { server: await v.serverDetail(await c.servers.get(tenantOf(req), server.id)), jobId };
  }, SPEC_ROUTE_BODY_LIMIT);

  route(app, 'servers.get', api.servers.get, async (req) => v.serverDetail(await serverOr404(c, req, req.params.id)));

  // R-05: compile the server again with this compiler (after an upgrade, or to retry); queued like every compile
  route(app, 'servers.rebuild', api.servers.rebuild, async (req, reply) => {
    const u = requireUser(req);
    const s = await serverOr404(c, req, req.params.id);
    if (!s.current_spec_revision_id) throw AppError.conflict('The server has no spec to build');
    const tenantId = tenantOf(req);
    const jobId = await c.jobs.start(tenantId, 'server_rebuild', { serverId: s.id }, u.id, async () => {
      const out = await c.builds.rebuild(s.id);
      c.audit.admin({ tenantId, actorUserId: u.id, action: 'server.rebuild', targetType: 'server', targetId: s.id, serverId: s.id, after: { build: out.build.id, compilerVersion: COMPILER_VERSION, reason: 'requested' } });
      return { buildId: out.build.id, status: out.build.status, compilerVersion: out.build.compiler_version, created: out.created };
    });
    reply.status(202);
    return { jobId, status: 'running' as const };
  });

  route(app, 'servers.update', api.servers.update, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const b = req.body;
    const touchesFile = b.name !== undefined || b.description !== undefined || b.exposure !== undefined || b.opsTools !== undefined || b.publicReport !== undefined;
    if (touchesFile) assertConsoleManaged(c.config, s, 'This server');
    const set: Record<string, unknown> = { updated_at: c.clock.now() };
    if (b.name !== undefined) set.name = b.name;
    if (b.description !== undefined) set.description = b.description;
    if (b.exposure) set.exposure = toJsonColumn({ ...parseExposure(s.exposure), ...b.exposure });
    if (b.opsTools) set.ops_tools = toJsonColumn({ ...parseOpsTools(s.ops_tools), ...b.opsTools });
    if (b.publicReport !== undefined) set.public_report = b.publicReport ? 1 : 0;
    if (b.status !== undefined) set.status = b.status;
    await db.updateTable('servers').where('tenant_id', '=', tenantOf(req)).set(set).where('id', '=', s.id).execute();
    await c.coord.publish(CONFIG_CHANGED, { serverId: s.id });
    return v.serverDetail(await serverOr404(c, req, s.id));
  });

  route(app, 'servers.delete', api.servers.delete, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    assertConsoleManaged(c.config, s, 'This server');
    if (req.query.confirm !== s.slug) throw AppError.validation('Type the server slug to confirm', [{ path: ['confirm'], message: `must equal ${s.slug}`, code: 'confirm_mismatch' }]);
    const builds = await db.selectFrom('builds').where('tenant_id', '=', tenantOf(req)).select('id').where('server_id', '=', s.id).execute();
    for (const b of builds) await unindexBuildTools(db, c.dbs.main.dialect, b.id);
    await db.deleteFrom('api_keys').where('tenant_id', '=', tenantOf(req)).where('server_id', '=', s.id).execute();
    await db.deleteFrom('servers').where('tenant_id', '=', tenantOf(req)).where('id', '=', s.id).execute();
    await c.coord.publish(CONFIG_CHANGED, { serverId: s.id });
  });

  route(app, 'servers.connect', api.servers.connect, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const list = await c.servers.environments(s.id);
    const e = (req.query.environmentId ? list.find((x) => x.id === req.query.environmentId) : null) ?? list.find((x) => x.slug === 'mock') ?? list[0];
    if (!e) throw AppError.notFound('Environment');
    const b = await v.buildById(e.build_id);
    const exec = c.ports.executorStatus();
    // code mode also needs the organization's switch and its plan (0.5.3: a plan without code mode was shown "Code mode on")
    return connectConfig(c, s, e, b?.visible_count ?? 0, exec.ok && environmentRuntime(e).codeMode && (await tenantCodeMode(c, tenantOf(req))), mcpTenantOf(c, req));
  });

  /* ---------------------------------------------------------------- ops tools */
  const opsRows = async (req: FastifyRequest, serverId: string) => {
    const s = await serverOr404(c, req, serverId);
    const toggles = parseOpsTools(s.ops_tools);
    const since = c.clock.now() - 7 * 86_400_000;
    const counts = await c.dbs.audit.db.selectFrom('audit_log').where('tenant_id', '=', tenantOf(req)).select(['tool_name', (eb) => eb.fn.countAll<number>().as('n')]).where('server_id', '=', s.id).where('kind', '=', 'ops_call').where('ts', '>=', since).groupBy('tool_name').execute();
    const byName = new Map(counts.map((r) => [r.tool_name, Number(r.n)]));
    const items = [...OPS_TOOLS, 'read_result' as const].map((op) => ({
      name: `neurouter_${op}`,
      pyName: op === 'read_result' ? null : `ops.${op}`,
      title: OPS_TITLES[op].title,
      description: OPS_TITLES[op].description,
      enabled: op === 'read_result' ? true : toggles[op],
      toggleable: op !== 'read_result',
      visibility: OPS_VISIBILITY[op],
      calls7d: byName.get(`neurouter_${op}`) ?? 0,
    }));
    return { items };
  };
  route(app, 'opsTools.list', api.opsTools.list, async (req) => opsRows(req, req.params.id));
  route(app, 'opsTools.set', api.opsTools.set, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    assertConsoleManaged(c.config, s, 'This server');
    await db.updateTable('servers').where('tenant_id', '=', tenantOf(req)).set({ ops_tools: toJsonColumn({ ...parseOpsTools(s.ops_tools), ...req.body }), updated_at: c.clock.now() }).where('id', '=', s.id).execute();
    await c.coord.publish(CONFIG_CHANGED, { serverId: s.id });
    return opsRows(req, s.id);
  });

  /* ---------------------------------------------------------------- specs */
  route(app, 'specs.list', api.specs.list, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const limit = clampLimit(req.query.limit);
    const key = decodeCursor(req.query.cursor);
    let qb = db.selectFrom('spec_revisions').where('tenant_id', '=', tenantOf(req)).selectAll().where('server_id', '=', s.id);
    if (key) qb = qb.where('rev', '<', Number(key[0]));
    const rows = await qb.orderBy('rev', 'desc').limit(limit + 1).execute();
    const page = toPage(rows, limit, (r) => r, (r) => [r.rev]);
    return { items: await Promise.all(page.items.map((r) => v.specRow(r))), nextCursor: page.nextCursor };
  });

  route(app, 'specs.reimport', api.specs.reimport, async (req, reply) => {
    const u = requireUser(req);
    const s = await serverOr404(c, req, req.params.id);
    const src = parseJsonColumn<{ url?: string; path?: string; graphqlEndpoint?: string; headerRef?: GraphqlEndpointSource['headerRef'] }>(s.spec_source) ?? {};
    if (s.managed_by === 'file' && c.config.configMode !== 'console') assertConsoleManaged(c.config, s, 'This server\'s spec');
    if (s.kind === 'mcp' && !('previewId' in req.body) && !req.body.source) {
      // an MCP upstream re-imports by taking a new snapshot (a sync)
      const m = mcpOr422(c);
      m.sync.takeManualSlot(s.id);
      const jobId = await c.jobs.start(tenantOf(req), 'spec_reimport', { serverId: s.id, mcp: true }, u.id, () => m.sync.sync(tenantOf(req), s.id, u.id, { reason: 'manual' }));
      reply.status(202);
      return { jobId, status: 'running' as const };
    }
    let input: { bytes: Uint8Array; sourceUrl: string | null; contentType: string | null };
    if ('previewId' in req.body) {
      const p = await db.selectFrom('spec_previews').where('tenant_id', '=', tenantOf(req)).selectAll().where('id', '=', req.body.previewId).executeTakeFirst();
      if (!p || !p.content || p.expires_at <= c.clock.now()) throw AppError.notFound('Spec preview');
      input = { bytes: p.content, sourceUrl: p.source_url, contentType: null };
    } else if (req.body.source) input = await specBytes(c, req.body.source);
    else if (src.url) input = await specBytes(c, { url: src.url });
    else if (src.graphqlEndpoint) input = await introspectEndpoint(c, requireTenant(req).tenant, { url: src.graphqlEndpoint, ...(src.headerRef ? { headerRef: src.headerRef } : {}) });
    else throw AppError.validation('No stored URL to refetch; upload the spec instead', [{ path: ['source'], message: 'required', code: 'required' }]);
    // compiled once (with the published overlay; only spec errors refuse the re-import), off the main thread
    const out = await c.servers.reimport(tenantOf(req), s.id, input, u.id, { check: (r) => assertCompiles(r, { specOnly: true }) });
    const jobId = await c.jobs.start(tenantOf(req), 'spec_reimport', { serverId: s.id }, u.id, async () => {
      const rev = await db.selectFrom('spec_revisions').where('tenant_id', '=', tenantOf(req)).selectAll().where('id', '=', out.revisionId).executeTakeFirstOrThrow();
      const fresh = await serverOr404(c, req, s.id);
      const b = await v.buildById(out.build?.build.id ?? fresh.latest_build_id);
      return { revision: await v.specRow(rev), build: b ? await v.buildRow(b) : null, summary: out.summary, unchanged: out.unchanged };
    });
    reply.status(202);
    return { jobId, status: 'running' as const };
  }, SPEC_ROUTE_BODY_LIMIT);

  route(app, 'specs.get', api.specs.get, async (req) => {
    const r = await db.selectFrom('spec_revisions').selectAll().where('id', '=', req.params.id).where('tenant_id', '=', tenantOf(req)).executeTakeFirst();
    if (!r) throw AppError.notFound('Spec revision');
    const sum = parseJsonColumn<Record<string, unknown>>(r.summary) ?? {};
    return { ...(await v.specRow(r)), summary: { added: (sum.added as never) ?? [], removed: (sum.removed as never) ?? [], changed: (sum.changed as never) ?? [], orphanedOverlayKeys: (sum.orphanedOverlayKeys as never) ?? [] } };
  });

  route(app, 'specs.download', api.specs.download, async (req, reply) => {
    const r = await db.selectFrom('spec_revisions').selectAll().where('id', '=', req.params.id).where('tenant_id', '=', tenantOf(req)).executeTakeFirst();
    if (!r) throw AppError.notFound('Spec revision');
    const ext = r.format.startsWith('graphql-sdl') ? 'graphql' : r.format === 'graphql-introspection' ? 'json' : 'yaml';
    return reply.header('content-type', r.content_type ?? (ext === 'json' ? 'application/json' : 'text/plain; charset=utf-8')).header('content-disposition', `attachment; filename="spec-rev${r.rev}.${ext}"`).send(gunzipSync(r.content));
  });

  /** Tool definitions of a spec revision's newest good build; another tenant's revision reads as not found (§4.8). */
  const toolsOfRevision = async (tenantId: string, revId: string): Promise<ToolDef[]> => {
    const rev = await db.selectFrom('spec_revisions').select('id').where('id', '=', revId).where('tenant_id', '=', tenantId).executeTakeFirst();
    if (!rev) throw AppError.notFound('Spec revision');
    const b = await db.selectFrom('builds').select('id').where('tenant_id', '=', tenantId).where('spec_revision_id', '=', rev.id).where('status', '=', 'ok').orderBy('created_at', 'desc').limit(1).executeTakeFirst();
    return b ? (await v.buildTools(b.id)).map((t) => t.def) : [];
  };
  route(app, 'specs.diff', api.specs.diff, async (req) => {
    const [a, b] = await Promise.all([toolsOfRevision(tenantOf(req), req.query.against), toolsOfRevision(tenantOf(req), req.params.id)]);
    const d = diffSpecs(a, b, []);
    return d as never;
  });

  /* ---------------------------------------------------------------- spec previews */
  const previewOut = (id: string, expiresAt: number, st: PreviewState): SpecPreview => ({ id, expiresAt: toIso(expiresAt), name: st.name, slug: st.slug, overlayDraftYaml: st.overlayYaml, environmentHint: st.environmentHint ?? null, ...st.result });
  const previewRow = async (req: FastifyRequest, id: string) => {
    const p = await db.selectFrom('spec_previews').selectAll().where('id', '=', id).where('tenant_id', '=', tenantOf(req)).executeTakeFirst();
    if (!p || p.expires_at <= c.clock.now()) throw AppError.notFound('Spec preview');
    return p;
  };

  /**
   * The preview row once no compile this process can wait for is running: this process's compile, or an orphaned
   * one compiled again here. A row still `compiling` after this belongs to a live compile on another replica.
   */
  const settledPreviewRow = async (req: FastifyRequest, id: string) => {
    const p = await previewRow(req, id);
    const running = await previewCompile(p, parseJsonColumn<PreviewState>(p.state)!);
    if (!running) return p;
    await running.done.catch(() => undefined);
    return previewRow(req, id);
  };

  /**
   * Compiles a preview off the request thread (P1-22) and keeps its row current: every stage as it runs, a
   * heartbeat while one runs long, then the result. Finish reuses the result through `wizardCompiles`.
   */
  const startPreviewCompile = (a: { id: string; tenantId: string; expires: number; bytes: Uint8Array; base: Omit<PreviewState, 'result'>; stages: SpecPreview['stages']; endpoint: GraphqlEndpointSource | null; headers: Array<{ name: string; value: string }>; prevTools: ToolDef[] | null }): Promise<SpecPreview> => {
    const { id, tenantId, expires, bytes, base, stages, endpoint, headers, prevTools } = a;
    const { format, graphql } = base;
    const endpointHost = endpoint ? new URL(endpoint.url).hostname : null;
    const save = async (st: PreviewState) => {
      await db.updateTable('spec_previews').where('tenant_id', '=', tenantId).set({ state: toJsonColumn({ ...st, heartbeatAt: c.clock.now() }), status: st.result.status }).where('id', '=', id).execute();
    };
    let writes = Promise.resolve();
    const progress = () => {
      const snapshot = structuredClone(stages);
      writes = writes.then(() => save({ ...base, result: compilingResult(snapshot, null) })).catch((err: unknown) => c.logger.warn({ err, previewId: id }, 'preview progress not saved'));
    };
    const stageStart = new Map<CompileStage, number>();
    const onStage = (name: CompileStage, status: 'running' | 'ok') => {
      const row = stages.find((x) => x.name === name)!;
      if (status === 'running') stageStart.set(name, c.clock.now());
      Object.assign(row, { status, durationMs: status === 'ok' ? c.clock.now() - (stageStart.get(name) ?? c.clock.now()) : null });
      progress();
    };
    const run = async (): Promise<SpecPreview> => {
      const t0 = c.clock.now();
      // one stage of a very large spec can run for minutes: the heartbeat tells other replicas this compile is alive
      const beat = setInterval(progress, PREVIEW_HEARTBEAT_MS);
      beat.unref();
      let st: PreviewState;
      try {
        // off the request thread (a large spec keeps a CPU busy for 20 s+), named for the slug the wizard suggests
        const compiled = await compileRunner.compile({ input: compileInput(bytes, 'preview', format, graphql), namespaceFromTitle: { graphqlEndpointHost: endpointHost } }, { onStage });
        const r = compiled.result;
        const title = previewTitle(r.title, endpointHost);
        const slug = slugify(title || '');
        const diff: SpecPreview['diff'] = prevTools ? (diffSpecs(prevTools, r.tools, []) as never) : null;
        st = { ...base, name: title || null, slug, environmentHint: base.mcp ? { source: 'mcp_server', baseUrl: base.mcp.config.url, endpointPath: null, auth: null } : environmentHintOf(endpoint, headers, graphql?.endpointPath, r.serverUrl, r.authHint ?? null), probeTools: c.ports.probeTools(r.tools), result: { ...previewFrom(r, slug, c.clock.now() - t0, diff, stages), ...(base.mcp ? { mcp: base.mcp.info } : {}) } };
        // Finish (servers.create from this preview) reuses this compile when the slug and the overlay stay the same
        await wizardCompiles.put(wizardKey(bytes, slug ?? 'preview', format, graphql, undefined), compiled);
      } catch (err) {
        c.logger.warn({ err, previewId: id }, 'spec preview failed');
        // R-02: a compile over the memory cap says so (spec_too_large), in words the wizard shows as they are
        const tooLarge = err instanceof AppError && err.code === 'spec_too_large';
        st = { ...base, result: { ...compilingResult(finishedStages(stages, false), null), status: 'failed', diagnostics: [{ severity: 'error', code: tooLarge ? 'spec_too_large' : 'compile_failed', message: tooLarge ? err.message : `The import failed: ${(err as Error).message.slice(0, 300)}` }] } };
      } finally {
        clearInterval(beat);
      }
      await writes;
      await save(st);
      return previewOut(id, expires, st);
    };
    const done = run();
    previewCompiles.set(id, done);
    void done.catch(() => undefined).finally(() => previewCompiles.delete(id));
    return done;
  };

  /**
   * A `compiling` preview whose compile is gone (its replica stopped) is compiled again here, from the stored spec.
   * Returns the running compile (this process's, resumed or not), or null when another replica plausibly still
   * compiles it (a fresh row) or the preview is not compiling.
   */
  const previewCompile = async (p: { id: string; tenant_id: string; server_id: string | null; created_at: number; expires_at: number; content: Buffer | null }, st: PreviewState): Promise<{ done: Promise<SpecPreview> } | null> => {
    if (st.result.status !== 'compiling' || !p.content) return null;
    const own = previewCompiles.get(p.id) as Promise<SpecPreview> | undefined;
    if (own) return { done: own };
    if ((st.heartbeatAt ?? p.created_at) > c.clock.now() - PREVIEW_ORPHANED_MS) return null;
    c.logger.info({ previewId: p.id }, 'spec preview compile was orphaned: compiling it again');
    const { result, heartbeatAt: _beat, ...base } = st;
    const stages: SpecPreview['stages'] = STAGES.map((name) => (name === 'fetch' ? (result.stages.find((x) => x.name === 'fetch') ?? { name, status: 'ok', durationMs: null }) : { name, status: 'pending', durationMs: null }));
    const prevTools = p.server_id ? await (async () => {
      const s = await c.servers.get(p.tenant_id, p.server_id!).catch(() => null);
      return s?.latest_build_id ? (await v.buildTools(s.latest_build_id)).map((t) => t.def) : [];
    })() : null;
    // the one-off introspection headers were never stored: the hint keeps a stored header reference only
    return { done: startPreviewCompile({ id: p.id, tenantId: p.tenant_id, expires: p.expires_at, bytes: p.content, base, stages, endpoint: st.graphqlEndpoint ?? null, headers: [], prevTools }) };
  };

  /**
   * A preview of an MCP server's tools (`source.mcpUrl`): a snapshot, compiled like a spec. A server that needs
   * OAuth answers a failed preview whose `mcp.auth.authorizeUrl` signs in; posting again with `signedInPreviewId`
   * lists with that sign-in's token (kept sealed on the preview, never stored with the server).
   */
  const mcpPreview = async (req: FastifyRequest, reply: { status: (n: number) => unknown }, source: McpPreviewSource, serverId: string | null, started: number) => {
    const m = mcpOr422(c);
    const u = requireUser(req);
    const tenantId = tenantOf(req);
    const headers: Record<string, string> = {};
    for (const x of source.headers ?? []) headers[x.name.toLowerCase()] = x.value;
    if (source.headerRef) {
      const ref = parseSecretRef(source.headerRef.secretRef);
      if (!ref || ref.kind !== 'env') throw AppError.validation('The header reference must be env:NAME', [{ path: ['source', 'headerRef', 'secretRef'], message: 'use env:NAME', code: 'unsupported_ref' }]);
      const tenant = requireTenant(req).tenant;
      const denied = await c.envRefs.denial(tenant, ref.name);
      if (denied) throw AppError.validation(envRefDenialMessage(ref.name, denied), [{ path: ['source', 'headerRef', 'secretRef'], message: envRefDenialMessage(ref.name, denied), code: 'unsupported_ref' }]);
      const val = await c.envRefs.read(tenant, ref.name);
      if (!val) throw AppError.validation(`The server has no ${ref.name} environment variable`, [{ path: ['source', 'headerRef', 'secretRef'], message: `${ref.name} is not set`, code: 'ref_unresolved' }]);
      headers[source.headerRef.name.toLowerCase()] = val;
    }
    let connected = false;
    if (source.signedInPreviewId) {
      const token = await m.oauth.previewToken(tenantId, source.signedInPreviewId, u.id);
      if (token) {
        headers.authorization = `Bearer ${token}`;
        connected = true;
      }
    }
    const cfg = McpSourceConfig.parse({ url: source.mcpUrl, ...(source.transport ? { transport: source.transport } : {}), ...(source.annotationTrust ? { annotationTrust: source.annotationTrust } : {}) });
    const id = newId();
    const expires = c.clock.now() + PREVIEW_TTL_MS;
    const auth: McpPreviewInfo['auth'] = { kind: Object.keys(headers).length ? 'token' : 'none', issuer: null, registrationMethods: [], scopes: [], authorizeUrl: null, connected };
    const stages: SpecPreview['stages'] = STAGES.map((name) => (name === 'fetch' ? { name, status: 'ok', durationMs: c.clock.now() - started } : { name, status: 'pending', durationMs: null }));
    let snap: Awaited<ReturnType<typeof m.sync.snapshotUrl>>;
    try {
      snap = await m.sync.snapshotUrl(cfg.url, headers, cfg.transport, false, connected || Object.keys(headers).length ? 'operator' : 'none');
    } catch (err) {
      const needsAuth = err instanceof McpWireError && err.kind === 'http' && (err.detail.status === 401 || err.detail.status === 403);
      if (!needsAuth) throw mcpImportError(err);
      // the server needs a credential: offer OAuth when it publishes it, else ask for a token header
      let info: McpPreviewInfo = { url: cfg.url, probe: null, auth: { ...auth, kind: 'token' }, instructions: null, error: 'The MCP server needs a credential to list its tools.' };
      await db.insertInto('spec_previews').values({ id, tenant_id: tenantId, server_id: serverId, status: 'failed', content: null, source_url: cfg.url, source_kind: 'mcp', state: toJsonColumn({}), created_by: u.id, created_at: c.clock.now(), expires_at: expires }).execute();
      try {
        const oauth = await m.oauth.importAuthorizeUrl(tenantId, id, u, cfg.url, false, `/servers/new`);
        if (oauth) info = { ...info, auth: { kind: 'oauth', issuer: oauth.issuer, registrationMethods: oauth.methods, scopes: oauth.scopes, authorizeUrl: oauth.authorizeUrl || null, connected: false }, error: oauth.authorizeUrl ? 'Sign in to the MCP server to list its tools.' : 'The authorization server allows neither a client ID metadata document nor dynamic registration: create the server with a token header, or register a client and configure it on the environment.' };
      } catch (e) {
        c.logger.info({ err: e }, 'MCP import: no OAuth discovery');
      }
      const st: PreviewState = { name: null, slug: null, format: 'mcp-tools', overlayYaml: '', environmentHint: { source: 'mcp_server', baseUrl: cfg.url, endpointPath: null, auth: null }, mcp: { config: cfg, info }, result: { ...compilingResult(finishedStages(stages, false), null), status: 'failed', diagnostics: [{ severity: 'error', code: 'mcp_auth_required', message: info.error ?? 'The MCP server needs a credential.' }], mcp: info } };
      await db.updateTable('spec_previews').set({ state: toJsonColumn(st) }).where('tenant_id', '=', tenantId).where('id', '=', id).execute();
      const jobId = await c.jobs.start(tenantId, 'spec_preview', { previewId: id }, u.id, async () => previewOut(id, expires, st));
      reply.status(202);
      return { jobId, status: 'running' as const, previewId: id };
    }
    const info: McpPreviewInfo = { url: cfg.url, probe: { era: snap.info.era, protocolVersion: snap.info.protocolVersion, transport: snap.info.transport, serverInfo: snap.info.serverInfo ? { name: snap.info.serverInfo.name, ...(snap.info.serverInfo.title ? { title: snap.info.serverInfo.title } : {}), ...(snap.info.serverInfo.version ? { version: snap.info.serverInfo.version } : {}) } : null, capabilities: snap.info.capabilities, probedAt: toIso(c.clock.now()) }, auth, instructions: snap.info.instructions, error: null };
    const base: Omit<PreviewState, 'result'> = { name: null, slug: null, format: 'mcp-tools', overlayYaml: '', environmentHint: { source: 'mcp_server', baseUrl: cfg.url, endpointPath: null, auth: null }, mcp: { config: cfg, info } };
    const prevTools = serverId ? await (async () => {
      const s = await serverOr404(c, req, serverId);
      return s.latest_build_id ? (await v.buildTools(s.latest_build_id)).map((t) => t.def) : [];
    })() : null;
    await db.insertInto('spec_previews').values({ id, tenant_id: tenantId, server_id: serverId, status: 'compiling', content: Buffer.from(snap.bytes), source_url: cfg.url, source_kind: 'mcp', state: toJsonColumn({ ...base, heartbeatAt: c.clock.now(), result: compilingResult(stages, null) }), created_by: u.id, created_at: c.clock.now(), expires_at: expires }).execute();
    const done = startPreviewCompile({ id, tenantId, expires, bytes: snap.bytes, base, stages, endpoint: null, headers: [], prevTools });
    const jobId = await c.jobs.start(tenantId, 'spec_preview', { previewId: id }, u.id, () => done);
    await Promise.race([done.catch(() => undefined), new Promise((r) => setTimeout(r, PREVIEW_SYNC_WAIT_MS).unref())]);
    reply.status(202);
    return { jobId, status: 'running' as const, previewId: id };
  };

  route(app, 'specs.preview', api.specs.preview, async (req, reply) => {
    const u = requireUser(req);
    const body = req.body;
    if (u.anonymous && (('url' in body.source && body.source.url !== SAMPLE_SPEC_URL) || 'graphqlEndpoint' in body.source)) throw new AppError('forbidden', 'The public demo only previews pasted or uploaded specs', { extensions: { reason: 'demo_read_only' } });
    const started = c.clock.now();
    const source = body.source;
    if ('mcpUrl' in source) return mcpPreview(req, reply, source, body.serverId ?? null, started);
    const endpoint: GraphqlEndpointSource | null = 'graphqlEndpoint' in source ? { url: source.graphqlEndpoint, ...(source.headerRef ? { headerRef: source.headerRef } : {}) } : null;
    const headers = 'headers' in source ? (source.headers ?? []) : [];
    // fetching stays in the request: a URL that cannot be fetched is an error of the source form
    const src = endpoint ? await introspectEndpoint(c, requireTenant(req).tenant, endpoint, headers) : await specBytes(c, source as SpecSourceIn);
    const format = endpoint ? 'graphql-introspection' : body.format;
    // tool calls go where the schema came from: the endpoint URL's path, unless graphql.endpointPath is set
    const graphql = endpoint && !body.graphql?.endpointPath ? { ...body.graphql, endpointPath: new URL(endpoint.url).pathname } : body.graphql;
    const tenantId = tenantOf(req);
    const id = newId();
    const expires = c.clock.now() + PREVIEW_TTL_MS;
    // P1-22: the compile runs after the answer, and the preview row reports each stage as it runs (the wizard polls it)
    const stages: SpecPreview['stages'] = STAGES.map((name) => (name === 'fetch' ? { name, status: 'ok', durationMs: c.clock.now() - started } : { name, status: 'pending', durationMs: null }));
    const base: Omit<PreviewState, 'result'> = { name: null, slug: null, ...(format ? { format } : {}), ...(endpoint ? { graphqlEndpoint: endpoint } : {}), ...(graphql ? { graphql } : {}), overlayYaml: '', environmentHint: null };
    const prevTools = body.serverId ? await (async () => {
      const s = await serverOr404(c, req, body.serverId!);
      return s.latest_build_id ? (await v.buildTools(s.latest_build_id)).map((t) => t.def) : [];
    })() : null;
    await db.insertInto('spec_previews').values({ id, tenant_id: tenantId, server_id: body.serverId ?? null, status: 'compiling', content: Buffer.from(src.bytes), source_url: src.sourceUrl, state: toJsonColumn({ ...base, heartbeatAt: c.clock.now(), result: compilingResult(stages, null) }), created_by: u.id, created_at: c.clock.now(), expires_at: expires }).execute();
    // an introspection result carries no API title: the draft is named after the endpoint's host
    const done = startPreviewCompile({ id, tenantId, expires, bytes: src.bytes, base, stages, endpoint, headers, prevTools });
    const jobId = await c.jobs.start(tenantId, 'spec_preview', { previewId: id }, u.id, () => done);
    // a small spec compiles in well under a second: answer with it ready, as before; a large one answers at once
    if (src.bytes.byteLength < OFF_THREAD_MIN_BYTES) await Promise.race([done.catch(() => undefined), new Promise((r) => setTimeout(r, PREVIEW_SYNC_WAIT_MS).unref())]);
    reply.status(202);
    return { jobId, status: 'running' as const, previewId: id };
  }, SPEC_ROUTE_BODY_LIMIT);

  route(app, 'specs.draft', api.specs.draft, async (req) => {
    const p = await previewRow(req, req.params.id);
    const st = parseJsonColumn<PreviewState>(p.state)!;
    // an orphaned compile starts again here; the wizard's polling then shows its stages
    if (await previewCompile(p, st)) {
      const fresh = await previewRow(req, req.params.id);
      return previewOut(fresh.id, fresh.expires_at, parseJsonColumn<PreviewState>(fresh.state)!);
    }
    return previewOut(p.id, p.expires_at, st);
  });

  route(app, 'specs.draftUpdate', api.specs.draftUpdate, async (req) => {
    const p = await settledPreviewRow(req, req.params.id);
    const st = parseJsonColumn<PreviewState>(p.state)!;
    if (st.result.status === 'compiling') throw previewCompiling();
    const b = req.body;
    if (b.slug) {
      if (await c.servers.bySlug(tenantOf(req), b.slug)) throw AppError.conflict(`A server named "${b.slug}" already exists`);
      st.slug = b.slug;
    }
    if (b.name) st.name = b.name;
    if (b.graphql) st.graphql = { ...(st.graphql ?? {}), ...b.graphql };
    if (b.overlayOps?.length) {
      try {
        st.overlayYaml = applyOverlayPatch(st.overlayYaml || 'overlay: 1\n', b.overlayOps).yaml;
      } catch (err) {
        throw new AppError('overlay_invalid', (err as Error).message, { extensions: { diagnostics: [] } });
      }
    }
    if (b.overlayOps?.length || b.graphql) {
      const t0 = c.clock.now();
      const key = wizardKey(p.content!, st.slug ?? 'preview', st.format, st.graphql, st.overlayYaml || undefined);
      const r = await wizardCompiles.getOrCompile(key, () => compileRunner.compile({ input: compileInput(p.content!, st.slug ?? 'preview', st.format, st.graphql, st.overlayYaml || undefined) }));
      st.result = previewFrom(r, st.result.suggestedSlug, c.clock.now() - t0, st.result.diff);
      st.probeTools = c.ports.probeTools(r.tools);
    }
    // a new slug compiles nothing: the slug only names the result's Python namespace, and Finish renames the
    // preview's compile for it (P1-22)
    await db.updateTable('spec_previews').where('tenant_id', '=', tenantOf(req)).set({ state: toJsonColumn(st), status: st.result.status }).where('id', '=', p.id).execute();
    return previewOut(p.id, p.expires_at, st);
  });

  route(app, 'specs.cancelPreview', api.specs.cancelPreview, async (req) => {
    await db.deleteFrom('spec_previews').where('id', '=', req.params.id).where('tenant_id', '=', tenantOf(req)).execute();
  });

  /* ---------------------------------------------------------------- builds */
  route(app, 'builds.list', api.builds.list, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const limit = clampLimit(req.query.limit);
    const key = decodeCursor(req.query.cursor);
    let qb = db.selectFrom('builds').where('tenant_id', '=', tenantOf(req)).selectAll().where('server_id', '=', s.id).where('temporary', '=', 0);
    if (key) qb = qb.where((eb) => eb.or([eb('created_at', '<', Number(key[0])), eb.and([eb('created_at', '=', Number(key[0])), eb('id', '<', String(key[1]))])]));
    const rows = await qb.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute();
    const page = toPage(rows, limit, (r) => r, (r) => [r.created_at, r.id]);
    return { items: await Promise.all(page.items.map((r) => v.buildRow(r))), nextCursor: page.nextCursor };
  });

  const buildOr404 = async (req: FastifyRequest, id: string) => {
    const b = await db.selectFrom('builds').selectAll().where('id', '=', id).where('tenant_id', '=', tenantOf(req)).executeTakeFirst();
    if (!b) throw AppError.notFound('Build');
    return b;
  };
  route(app, 'builds.get', api.builds.get, async (req) => {
    const b = await buildOr404(req, req.params.id);
    return { ...(await v.buildRow(b)), diagnostics: c.builds.diagnostics(b), lint: v.lint(b), orphanedOverlayKeys: parseJsonColumn<string[]>(b.orphaned_overlay_keys) ?? [] };
  });
  route(app, 'builds.stubs', api.builds.stubs, async (req) => {
    const b = await buildOr404(req, req.params.id);
    return { namespaces: Object.entries(v.stubs(b)).map(([name, pyi]) => ({ name, pyi })) };
  });

  /* ---------------------------------------------------------------- readiness */
  route(app, 'readiness.get', api.readiness.get, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    return (await v.readiness(s)) ?? { score: 0, band: readinessBand(0), confidence: 'preliminary' as const, runId: null, measuredAt: null, recommendedMode: null, recommendation: null, modeScores: {}, breakdown: [] };
  });

  void toBool;
  void parseOverlay;
}
