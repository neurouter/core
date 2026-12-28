import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { Kysely } from 'kysely';
import { LineCounter, parseDocument, isMap, isSeq, type Node } from 'yaml';
import { clampCodeLimits, effectiveConfirm, NeurouterYaml, parseSecretRef, type CedarSource, type Diagnostic, type YamlEnvironment, type YamlServer, type YamlUpstreamAuth } from '@neurouter/shared';
import { isAppError } from '../../kernel/lib/errors.js';
import type { PoliciesService } from '../policies/policies.service.js';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { MainDB } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { sha256Hex } from '../../kernel/lib/crypto.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import { CONFIG_CHANGED, parseExposure, type UpstreamAuthDescriptor } from '../../kernel/runtime-config.js';
import type { SettingsService } from '../../kernel/settings/settings.service.js';
import { emitOverlayEvent, rebaseDraft } from '../servers/overlay-drafts.js';
import type { ServersService } from '../servers/servers.service.js';
import type { SpecFetcher } from '../servers/fetch-spec.js';
import { configWarnings } from './file-env.js';

export interface ParsedConfig {
  ok: boolean;
  config: NeurouterYaml | null;
  diagnostics: Diagnostic[];
  /** dotted path (`servers.0.environments.1`) → 1-based line */
  lines: Map<string, number>;
  hash: string;
}

/** Parse + validate (zod) with `file:line:col` diagnostics (§6.2). */
export function parseConfigYaml(text: string, file = 'neurouter.yaml'): ParsedConfig {
  const lc = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lc, keepSourceTokens: false });
  const diagnostics: Diagnostic[] = [];
  const lines = new Map<string, number>();
  for (const e of doc.errors) diagnostics.push({ severity: 'error', code: 'yaml_syntax', message: e.message, line: e.linePos?.[0]?.line ?? 1, col: e.linePos?.[0]?.col ?? 1, pointer: file });
  const walk = (node: Node | null | undefined, path: string) => {
    if (!node) return;
    if (node.range) lines.set(path, lc.linePos(node.range[0]).line);
    if (isMap(node)) for (const p of node.items) walk(p.value as Node, path ? `${path}.${String((p.key as { value?: unknown })?.value)}` : String((p.key as { value?: unknown })?.value));
    else if (isSeq(node)) node.items.forEach((it, i) => walk(it as Node, `${path}.${i}`));
  };
  walk(doc.contents as Node, '');
  const hash = sha256Hex(text);
  if (diagnostics.length) return { ok: false, config: null, diagnostics, lines, hash };
  const parsed = NeurouterYaml.safeParse(doc.toJS());
  if (!parsed.success) {
    for (const i of parsed.error.issues) {
      const p = i.path.join('.');
      let line = lines.get(p);
      for (let k = i.path.length; line === undefined && k > 0; k--) line = lines.get(i.path.slice(0, k).join('.'));
      diagnostics.push({ severity: 'error', code: 'config_invalid', message: `${p || '(root)'}: ${i.message}`, line: line ?? 1, col: 1, pointer: file });
    }
    return { ok: false, config: null, diagnostics, lines, hash };
  }
  diagnostics.push(...configWarnings(parsed.data, (p) => lines.get(p) ?? 1, file));
  return { ok: true, config: parsed.data, diagnostics, lines, hash };
}

/** YAML auth → runtime descriptor (secret REFERENCES only). */
export function authDescriptor(a: YamlUpstreamAuth): UpstreamAuthDescriptor {
  switch (a.type) {
    case 'none':
      return { type: 'none' };
    case 'bearer':
      return { type: 'bearer', secret: a.secret };
    case 'header':
      return { type: 'header', header: { name: a.header.name, secret: a.header.secret } };
    case 'query':
      return { type: 'query', query: { name: a.query.name, secret: a.query.secret } };
    case 'basic':
      return { type: 'basic', username: a.username, secret: a.secret };
    case 'oauth_client_credentials':
      return { type: 'oauth_client_credentials', ...(a.oauth_client_credentials.tokenUrl ? { tokenUrl: a.oauth_client_credentials.tokenUrl } : {}), clientId: a.oauth_client_credentials.clientId, clientSecret: a.oauth_client_credentials.clientSecret, scopes: a.oauth_client_credentials.scopes };
    case 'oauth_passthrough':
      return {
        type: 'oauth_passthrough',
        ...(a.oauth_passthrough ? { authorizationUrl: a.oauth_passthrough.authorizationUrl, tokenUrl: a.oauth_passthrough.tokenUrl, clientId: a.oauth_passthrough.clientId, ...(a.oauth_passthrough.clientSecret ? { clientSecret: a.oauth_passthrough.clientSecret } : {}), scopes: a.oauth_passthrough.scopes } : {}),
        ...(a.forwardInboundToken ? { forwardInboundToken: true } : {}),
        ...(a.upstreamAudience ? { upstreamAudience: a.upstreamAudience } : {}),
      };
    case 'login_exchange':
      return { type: 'login_exchange', login: a.login_exchange, ...(a.access ? { access: a.access } : {}) };
    case 'mcp_oauth': {
      const m = a.mcp_oauth;
      return {
        type: 'mcp_oauth',
        mode: m.mode,
        registration: m.registration,
        ...(m.clientId ? { clientId: m.clientId } : {}),
        ...(m.clientSecret ? { clientSecret: m.clientSecret } : {}),
        scopes: m.scopes,
        ...(m.issuer ? { issuer: m.issuer } : {}),
        ...(a.forwardInboundToken ? { forwardInboundToken: true } : {}),
        ...(a.upstreamAudience ? { upstreamAudience: a.upstreamAudience } : {}),
      };
    }
  }
}

export interface ReconcileResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  servers: { created: string[]; updated: string[]; removed: string[] };
  environments: { created: number; updated: number; removed: number };
  dryRun: boolean;
}

export interface ConfigSyncDeps {
  db: Kysely<MainDB>;
  clock: Clock;
  coord: CoordinationStore;
  servers: ServersService;
  settings: SettingsService;
  audit: AuditRecorder;
  fetchSpec: SpecFetcher;
  /** Policy sets: environment `policies`/`cedar`/`defaultEffect` and `org.policies` are published as file revisions. */
  policies: PoliciesService;
  /** The tenant neurouter.yaml applies to (instance configuration: the deployment's default tenant). */
  tenant: () => Promise<string | null>;
  /** MCP upstreams (NEUROUTER_MCP_UPSTREAMS=on): a tool snapshot of an MCP server, taken without a credential. */
  /** an MCP server's tool snapshot; `record` stores it as the server's first sync (probe, sync time) */
  mcpSnapshot?: (url: string, transport: 'auto' | 'streamable_http' | 'sse', allowHttp: boolean) => Promise<{ bytes: Uint8Array; record?: (tenantId: string, serverId: string) => Promise<void> }>;
}

/**
 * GitOps reconcile (§6.2): parse → validate → resolve `path:` relative to the file → upsert servers
 * and environments as `managed_by = 'file'` (+ config path/line). File-managed rows that disappear
 * from the file become `removed_from_config` (never deleted, A26). Spec changes create a new revision
 * and build; overlay files are published as `source: file` revisions.
 */
export class ConfigSync {
  constructor(private readonly d: ConfigSyncDeps) {}

  private async tid(): Promise<string> {
    const t = await this.d.tenant();
    if (!t) throw new Error('neurouter.yaml needs a default tenant on this deployment');
    return t;
  }

  /**
   * A file-managed overlay: published only when the file changed since the last sync (`servers.overlay_file_hash`),
   * never because the published revision differs. A revision published by another path in between (before the
   * console refused it) is reported as drift and stays until the file changes. The first sync of a server whose
   * published overlay is not the file's takes it over (audited). Returns whether a revision was published.
   */
  private async syncOverlay(tenantId: string, server: { id: string; tenant_id: string; published_overlay_revision_id: string | null; overlay_file_hash: string | null }, yaml: string, file: string, out: ReconcileResult): Promise<boolean> {
    const fileHash = sha256Hex(yaml);
    const cur = server.published_overlay_revision_id ? await this.d.db.selectFrom('overlay_revisions').select(['hash', 'rev', 'source']).where('id', '=', server.published_overlay_revision_id).where('tenant_id', '=', tenantId).executeTakeFirst() : undefined;
    if (server.overlay_file_hash === fileHash) {
      if (cur && cur.hash !== fileHash) out.diagnostics.push({ severity: 'warning', code: 'overlay_drift', message: `${file}: the published overlay (v${cur.rev}) differs from the file; it is replaced the next time the file changes` });
      return false;
    }
    const remember = () => this.d.db.updateTable('servers').set({ overlay_file_hash: fileHash }).where('tenant_id', '=', tenantId).where('id', '=', server.id).execute();
    if (cur?.hash === fileHash) {
      await remember();
      return false;
    }
    const takeover = server.overlay_file_hash === null && cur !== undefined && cur.source !== 'file';
    const res = await this.d.servers.publishOverlay(tenantId, server.id, yaml, { message: `from ${file}`, source: 'file', createdBy: null, basedOnRev: cur?.rev ?? null });
    await remember();
    const rev = await this.d.db.selectFrom('overlay_revisions').select(['rev']).where('id', '=', res.revisionId).where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
    await rebaseDraft(this.d.db, this.d.coord, server, rev.rev, yaml);
    await emitOverlayEvent(this.d.coord, tenantId, { event: 'overlay.published', serverId: server.id, rev: rev.rev });
    this.d.audit.system(tenantId, takeover ? 'overlay.file_takeover' : 'overlay.file_sync', { targetType: 'server', targetId: server.id, changes: { file, rev: rev.rev, previousRev: cur?.rev ?? null, ...(takeover ? { previousSource: cur?.source } : {}), build: res.build.build.id } });
    return true;
  }

  async loadFile(path: string, opts: { dryRun?: boolean } = {}): Promise<ReconcileResult> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (err) {
      const diagnostics: Diagnostic[] = [{ severity: 'error', code: 'config_unreadable', message: `${path}: ${(err as Error).message}`, line: 1, col: 1 }];
      await this.saveState(path, null, 'error', diagnostics);
      return { ok: false, diagnostics, servers: { created: [], updated: [], removed: [] }, environments: { created: 0, updated: 0, removed: 0 }, dryRun: Boolean(opts.dryRun) };
    }
    return this.apply(text, path, opts);
  }

  async apply(text: string, path: string, opts: { dryRun?: boolean } = {}): Promise<ReconcileResult> {
    const parsed = parseConfigYaml(text, path);
    const out: ReconcileResult = { ok: parsed.ok, diagnostics: [...parsed.diagnostics], servers: { created: [], updated: [], removed: [] }, environments: { created: 0, updated: 0, removed: 0 }, dryRun: Boolean(opts.dryRun) };
    if (!parsed.ok || !parsed.config) {
      if (!opts.dryRun) await this.saveState(path, parsed.hash, 'error', out.diagnostics);
      return out;
    }
    const cfg = parsed.config;
    const base = dirname(path);
    // resolve specs and overlays first (I/O), so a failure changes nothing
    const resolved: Array<{ s: YamlServer; index: number; bytes: Uint8Array | null; sourceUrl: string | null; overlay: string | null; record?: (tenantId: string, serverId: string) => Promise<void> }> = [];
    const tenantForMcp = cfg.servers.some((s) => s.mcp) && !opts.dryRun ? await this.d.tenant() : null;
    for (const [index, s] of cfg.servers.entries()) {
      const line = parsed.lines.get(`servers.${index}`) ?? 1;
      if (s.mcp) {
        // an MCP server: a new one needs its first tool snapshot now; an existing one keeps its revision (the sync job
        // takes new snapshots, with the source environment's credential)
        if (!this.d.mcpSnapshot) {
          out.diagnostics.push({ severity: 'error', code: 'feature_disabled', message: `servers.${index} (${s.slug}): MCP upstreams are turned off on this deployment (set NEUROUTER_MCP_UPSTREAMS=on)`, line, col: 1, pointer: path });
          continue;
        }
        try {
          const overlay = s.overlay ? await readFile(isAbsolute(s.overlay) ? s.overlay : resolve(base, s.overlay), 'utf8') : null;
          const exists = tenantForMcp ? await this.d.servers.bySlug(tenantForMcp, s.slug) : null;
          const allowHttp = s.environments.some((e) => e.baseUrl === s.mcp!.url && e.allowHttp === true);
          const snap = exists && exists.kind === 'mcp' ? null : await this.d.mcpSnapshot(s.mcp.url, s.mcp.transport, allowHttp);
          resolved.push({ s, index, bytes: snap?.bytes ?? null, sourceUrl: s.mcp.url, overlay, ...(snap?.record ? { record: snap.record } : {}) });
        } catch (err) {
          out.diagnostics.push({ severity: 'error', code: 'spec_fetch_failed', message: `servers.${index} (${s.slug}): listing the MCP server's tools failed: ${(err as Error).message}`, line, col: 1, pointer: path });
        }
        continue;
      }
      try {
        const src = s.spec as { url?: string; path?: string };
        const bytes = src.url ? (await this.d.fetchSpec(src.url)).bytes : await readFile(isAbsolute(src.path!) ? src.path! : resolve(base, src.path!));
        const overlay = s.overlay ? await readFile(isAbsolute(s.overlay) ? s.overlay : resolve(base, s.overlay), 'utf8') : null;
        resolved.push({ s, index, bytes, sourceUrl: src.url ?? null, overlay });
      } catch (err) {
        out.diagnostics.push({ severity: 'error', code: 'spec_fetch_failed', message: `servers.${index} (${s.slug}): ${(err as Error).message}`, line, col: 1, pointer: path });
      }
    }
    // native Cedar files (`cedar: { path }`), read before anything changes; and the Cedar authoring gate
    const cedarTexts = new Map<string, string>();
    const readCedar = async (key: string, src: CedarSource | undefined) => {
      if (!src) return;
      if ('inline' in src) {
        cedarTexts.set(key, src.inline);
        return;
      }
      try {
        cedarTexts.set(key, await readFile(isAbsolute(src.path) ? src.path : resolve(base, src.path), 'utf8'));
      } catch (err) {
        out.diagnostics.push({ severity: 'error', code: 'config_unreadable', message: `${key}.cedar: ${(err as Error).message}`, line: parsed.lines.get(`${key}.cedar`) ?? parsed.lines.get(key) ?? 1, col: 1, pointer: path });
      }
    };
    await readCedar('org.policies', cfg.org?.policies?.cedar);
    for (const [si, s] of cfg.servers.entries()) for (const [ei, e] of (s.environments ?? []).entries()) await readCedar(`servers.${si}.environments.${ei}`, e.cedar);
    if (out.diagnostics.some((d) => d.severity === 'error')) {
      out.ok = false;
      if (!opts.dryRun) await this.saveState(path, parsed.hash, 'error', out.diagnostics);
      return out;
    }
    // per-environment code limits above the instance cap are clamped at runtime: say so
    const cap = await this.d.settings.get('codeLimitsCap');
    for (const [si, s] of cfg.servers.entries()) {
      for (const [ei, e] of (s.environments ?? []).entries()) {
        if (!e.limits?.code) continue;
        const { over } = clampCodeLimits({ ...cap, ...e.limits.code }, cap);
        for (const o of over) out.diagnostics.push({ severity: 'warning', code: 'limits_capped', message: `servers.${si}.environments.${ei}.limits.code.${o.field}: ${o.value} is above the instance cap ${o.cap}; ${o.cap} applies`, line: parsed.lines.get(`servers.${si}.environments.${ei}.limits.code.${o.field}`) ?? parsed.lines.get(`servers.${si}.environments.${ei}`) ?? 1, col: 1, pointer: path });
      }
    }
    if (opts.dryRun) return out;

    const tenantId = await this.tid();
    // the org layer first: environments are validated on their own, and the bundle reads both
    if (cfg.org?.policies) await this.publishLayer(tenantId, { scope: 'org' }, { shorthand: cfg.org.policies.rules ?? [], cedar: cedarTexts.get('org.policies') ?? null }, path, parsed.lines.get('org.policies') ?? null, 'org.policies', out);
    const seenServers = new Set<string>();
    for (const r of resolved) {
      const { s, index } = r;
      const line = parsed.lines.get(`servers.${index}`) ?? 1;
      const mcpCfg = s.mcp ? { url: s.mcp.url, transport: s.mcp.transport, sync: s.mcp.sync, annotationTrust: s.mcp.annotationTrust, sourceEnvironmentId: null as string | null } : null;
      const specSource = mcpCfg ? { mcp: mcpCfg } : { ...(r.sourceUrl ? { url: r.sourceUrl } : { path: (s.spec as { path?: string }).path }), ...((s.spec as { format?: string }).format ? { format: (s.spec as { format?: string }).format } : {}), ...((s.spec as { graphql?: unknown }).graphql ? { graphql: (s.spec as { graphql?: unknown }).graphql } : {}), ...((s.spec as { refresh?: string }).refresh ? { refresh: (s.spec as { refresh?: string }).refresh } : {}) };
      let server = await this.d.servers.bySlug(tenantId, s.slug);
      // contract / outputSchema: the file's value when set; otherwise the stored one (existing servers keep v1), new servers get the default
      const stored = server ? parseExposure(server.exposure) : null;
      const contract = s.exposure?.contract ?? stored?.contract;
      const outputSchema = s.exposure?.outputSchema ?? stored?.outputSchema;
      const exposure = { mode: s.exposure?.mode ?? 'auto', discovery: s.exposure?.discovery ?? 'auto', pinned: s.exposure?.pinned ?? [], ...(contract ? { contract } : {}), ...(outputSchema ? { outputSchema } : {}), ...(s.exposure?.listFilters ? { listFilters: true } : {}) };
      try {
        if (!server) {
          const created = await this.d.servers.create({
            tenantId,
            slug: s.slug,
            name: s.name ?? s.slug,
            description: s.description ?? '',
            spec: { bytes: r.bytes!, sourceUrl: r.sourceUrl, ...(s.mcp ? { contentType: 'application/json', formatHint: 'mcp-tools' as never } : (s.spec as { format?: string }).format ? { formatHint: (s.spec as { format?: string }).format as never } : {}) },
            specSource,
            exposure,
            opsTools: s.opsTools ?? {},
            publicReport: s.publicReport ?? false,
            managedBy: 'file',
            config: { path, line },
            overlay: r.overlay ? { yaml: r.overlay, source: 'file', message: `from ${s.overlay}` } : null,
            overlayPath: s.overlay ?? null,
            createdBy: null,
          });
          server = created.server;
          if (r.overlay !== null) await this.d.db.updateTable('servers').set({ overlay_file_hash: sha256Hex(r.overlay) }).where('tenant_id', '=', tenantId).where('id', '=', server.id).execute();
          out.servers.created.push(s.slug);
          for (const d of created.build.info.diagnostics.filter((x) => x.severity === 'error')) out.diagnostics.push({ ...d, message: `${s.slug}: ${d.message}` });
        } else {
          await this.d.db
            .updateTable('servers').where('tenant_id', '=', tenantId)
            .set({ name: s.name ?? s.slug, description: s.description ?? '', spec_source: toJsonColumn(specSource), exposure: toJsonColumn(exposure), ops_tools: toJsonColumn({ ...this.d.servers.opsTools(server), ...(s.opsTools ?? {}) }), public_report: s.publicReport ? 1 : 0, overlay_path: s.overlay ?? null, status: 'active', managed_by: 'file', config_path: path, config_line: line, updated_at: this.d.clock.now() })
            .where('id', '=', server.id)
            .execute();
          // an MCP server's snapshot can be missing (the server was unreachable): the stored spec stays
          const re = r.bytes ? await this.d.servers.reimport(tenantId, server.id, { bytes: r.bytes, sourceUrl: r.sourceUrl, ...(s.mcp ? { contentType: 'application/json', formatHint: 'mcp-tools' as never } : {}) }, null) : { unchanged: true };
          // an entry that no longer names an overlay file hands the overlay to the console: forget the file's hash, so
          // naming the file again later takes the overlay over (rule 4) instead of reporting drift
          if (r.overlay === null && server.overlay_file_hash !== null) await this.d.db.updateTable('servers').set({ overlay_file_hash: null }).where('tenant_id', '=', tenantId).where('id', '=', server.id).execute();
          const overlayPublished = r.overlay !== null ? await this.syncOverlay(tenantId, server, r.overlay, s.overlay ?? 'overlay', out) : false;
          if (!re.unchanged || overlayPublished) out.servers.updated.push(s.slug);
          server = await this.d.servers.get(tenantId, server.id);
        }
      } catch (err) {
        out.diagnostics.push({ severity: 'error', code: 'config_apply_failed', message: `${s.slug}: ${(err as Error).message}`, line, col: 1, pointer: path });
        continue;
      }
      seenServers.add(server.id);
      const env = await this.reconcileEnvironments(tenantId, server.id, s, index, parsed, path, cedarTexts, out);
      out.environments.created += env.created;
      out.environments.updated += env.updated;
      out.environments.removed += env.removed;
      await r.record?.(tenantId, server.id).catch(() => undefined);
    }
    // file-managed servers missing from the file → removed_from_config
    const managed = await this.d.db.selectFrom('servers').select(['id', 'slug']).where('tenant_id', '=', tenantId).where('managed_by', '=', 'file').where('status', '!=', 'removed_from_config').execute();
    for (const m of managed) {
      if (seenServers.has(m.id)) continue;
      await this.d.db.updateTable('servers').set({ status: 'removed_from_config', updated_at: this.d.clock.now() }).where('id', '=', m.id).where('tenant_id', '=', tenantId).execute();
      await this.d.db.updateTable('environments').set({ status: 'removed_from_config' }).where('server_id', '=', m.id).where('tenant_id', '=', tenantId).where('managed_by', '=', 'file').execute();
      out.servers.removed.push(m.slug);
    }
    await this.applySettings(tenantId, cfg);
    out.ok = !out.diagnostics.some((d) => d.severity === 'error');
    await this.saveState(path, parsed.hash, out.ok ? 'ok' : 'error', out.diagnostics);
    this.d.audit.system(tenantId, 'config.apply', { kind: 'config_apply', targetType: 'config', targetId: path, changes: { servers: out.servers, environments: out.environments } });
    await this.d.coord.publish(CONFIG_CHANGED, { tenantId });
    return out;
  }

  /** Publishes one layer from the file (a no-op when unchanged); a layer that does not validate keeps its last revision. */
  private async publishLayer(tenantId: string, l: { scope: 'org' } | { scope: 'environment'; environmentId: string }, c: { shorthand: YamlEnvironment['policies']; cedar: string | null; defaultEffect?: 'allow' | 'deny' }, path: string, line: number | null, key: string, out: ReconcileResult): Promise<void> {
    try {
      await this.d.policies.publish(tenantId, l, { shorthand: c.shorthand, cedar: c.cedar, defaultEffect: c.defaultEffect ?? 'allow', message: `from ${path}` }, { source: 'file', actorUserId: null, file: { path, line } });
    } catch (err) {
      const detail = isAppError(err) && err.code === 'policy_invalid' ? (err.fieldErrors ?? []).map((f) => f.message).slice(0, 10).join('; ') || err.message : (err as Error).message;
      out.diagnostics.push({ severity: 'error', code: 'policy_invalid', message: `${key}: the policies were not applied (the last published revision stays): ${detail}`, line: line ?? 1, col: 1, pointer: path });
    }
  }

  private async reconcileEnvironments(tenantId: string, serverId: string, s: YamlServer, index: number, parsed: ParsedConfig, path: string, cedarTexts: Map<string, string>, out: ReconcileResult): Promise<{ created: number; updated: number; removed: number }> {
    const res = { created: 0, updated: 0, removed: 0 };
    const now = this.d.clock.now();
    const existing = await this.d.servers.environments(serverId);
    const seen = new Set<string>();
    const latest = (await this.d.db.selectFrom('servers').select('latest_build_id').where('id', '=', serverId).where('tenant_id', '=', tenantId).executeTakeFirst())?.latest_build_id ?? null;
    for (const [ei, e] of (s.environments ?? []).entries()) {
      const line = parsed.lines.get(`servers.${index}.environments.${ei}`) ?? 1;
      const row = this.envColumns(e);
      let buildId: string | null | undefined;
      if (e.build) {
        const b = await this.d.db.selectFrom('builds').select('id').where('tenant_id', '=', tenantId).where('server_id', '=', serverId).where('hash', 'like', `${e.build}%`).where('status', '=', 'ok').executeTakeFirst();
        buildId = b?.id ?? null;
      }
      const cur = existing.find((x) => x.slug === e.slug);
      seen.add(e.slug);
      let envId: string;
      if (cur) {
        envId = cur.id;
        await this.d.db
          .updateTable('environments')
          .set({ ...row, status: 'active', managed_by: 'file', config_path: path, config_line: line, builtin: 0, updated_at: now, ...(buildId ? { build_id: buildId } : {}) })
          .where('id', '=', cur.id)
          .where('tenant_id', '=', tenantId)
          .execute();
        res.updated++;
      } else {
        envId = newId();
        await this.d.db
          .insertInto('environments')
          .values({ id: envId, tenant_id: tenantId, server_id: serverId, slug: e.slug, ...row, build_id: buildId ?? latest, status: 'active', managed_by: 'file', config_path: path, config_line: line, created_at: now, updated_at: now })
          .execute();
        res.created++;
      }
      const key = `servers.${index}.environments.${ei}`;
      await this.publishLayer(tenantId, { scope: 'environment', environmentId: envId }, { shorthand: e.policies, cedar: cedarTexts.get(key) ?? null, defaultEffect: e.defaultEffect ?? 'allow' }, path, line, key, out);
    }
    for (const x of existing) {
      if (seen.has(x.slug) || x.managed_by !== 'file' || x.builtin === 1) continue;
      await this.d.db.updateTable('environments').set({ status: 'removed_from_config', updated_at: now }).where('id', '=', x.id).where('tenant_id', '=', tenantId).execute();
      res.removed++;
    }
    return res;
  }

  envColumns(e: YamlEnvironment) {
    const confirm = effectiveConfirm(e.kind, e.writes.confirm);
    return {
      name: e.name ?? e.slug,
      kind: e.kind,
      base_url: e.baseUrl,
      auth: toJsonColumn(authDescriptor(e.auth)),
      headers: toJsonColumn(e.headers),
      writes: toJsonColumn({ enabled: e.writes.enabled, tools: e.writes.tools ?? null, confirm }),
      code_mode: e.codeMode ? (1 as const) : (0 as const),
      limits: toJsonColumn(e.limits ?? {}),
      allowed_hosts: toJsonColumn(e.allowedHosts ?? []),
      allow_http: e.allowHttp ? (1 as const) : (0 as const),
      // per-environment contract / outputSchema live in discovery_override (`discovery` there is console-managed)
      ...(e.contract || e.outputSchema ? { discovery_override: toJsonColumn({ ...(e.contract ? { contract: e.contract } : {}), ...(e.outputSchema ? { outputSchema: e.outputSchema } : {}) }) } : {}),
      auto_promote: (e.autoPromote ?? e.kind !== 'prod') ? (1 as const) : (0 as const),
    };
  }

  private async applySettings(tenantId: string, cfg: NeurouterYaml): Promise<void> {
    const st = cfg.settings;
    const t = tenantId;
    if (cfg.instance?.name) await this.d.settings.set('orgName', cfg.instance.name, null, t);
    if (cfg.identity !== undefined) await this.d.settings.set('identityMapping', cfg.identity, null, t);
    if (!st) return;
    if (st.codeMode?.enabled !== undefined) await this.d.settings.set('codeModeEnabled', st.codeMode.enabled, null, t);
    if (st.evals?.model) await this.d.settings.set('evalModel', st.evals.model, null, t);
    if (st.evals?.judgeModel) await this.d.settings.set('judgeModel', st.evals.judgeModel, null, t);
    if (st.evals?.generatorModel) await this.d.settings.set('generatorModel', st.evals.generatorModel, null, t);
    if (st.evals?.fallbacks) await this.d.settings.set('evalFallbacks', st.evals.fallbacks, null, t);
    if (st.discovery) await this.d.settings.set('nativeSearchClients', st.discovery.nativeSearchClients);
    if (st.audit?.storeOutputs !== undefined) await this.d.settings.set('auditStoreFullOutput', st.audit.storeOutputs, null, t);
    if (st.audit?.webhook !== undefined || st.audit?.otelLogs !== undefined) {
      const cur = await this.d.settings.get('auditSinks', t);
      const w = st.audit.webhook;
      const secretRef = w?.secret && parseSecretRef(w.secret)?.kind === 'env' ? w.secret : null;
      await this.d.settings.set('auditSinks', {
        webhook: w ? { url: w.url, secretRef, enabled: w.enabled } : cur.webhook,
        otelLogs: { enabled: st.audit.otelLogs ?? cur.otelLogs.enabled },
      }, null, t);
    }
    // settings.tasks: deprecated, ignored (warned by parseConfigYaml); evals.apiKey is read at boot (file-env.ts)
    if (st.evals?.effort) await this.d.settings.set('evalEffort', st.evals.effort, null, t);
    if (st.evals?.repeats) await this.d.settings.set('evalRepeats', st.evals.repeats, null, t);
    if (st.retentionDays) await this.d.settings.set('retentionDays', st.retentionDays, null, t);
  }

  private async saveState(path: string, hash: string | null, status: 'ok' | 'error', diagnostics: Diagnostic[]): Promise<void> {
    const row = { path, hash, applied_at: this.d.clock.now(), status, diagnostics: toJsonColumn(diagnostics) };
    await this.d.db
      .insertInto('config_state')
      .values({ tenant_id: await this.tid(), ...row })
      .onConflict((oc) => oc.column('tenant_id').doUpdateSet(row))
      .execute();
  }

  async state(): Promise<{ path: string | null; hash: string | null; appliedAt: number | null; status: 'ok' | 'error' | null; diagnostics: Diagnostic[] }> {
    const t = await this.d.tenant();
    if (!t) return { path: null, hash: null, appliedAt: null, status: null, diagnostics: [] };
    const r = await this.d.db.selectFrom('config_state').selectAll().where('tenant_id', '=', t).executeTakeFirst();
    if (!r) return { path: null, hash: null, appliedAt: null, status: null, diagnostics: [] };
    return { path: r.path, hash: r.hash, appliedAt: r.applied_at, status: r.status, diagnostics: parseJsonColumn<Diagnostic[]>(r.diagnostics) ?? [] };
  }
}
