import type { FastifyInstance, FastifyRequest } from 'fastify';
import { applyOverlayPatch, COMPILER_VERSION, diffOverlays, overlaySelectors, parseOverlay, shapeResponse } from '@neurouter/compiler';
import { api, type Diagnostic, type OverlayDraft, type OverlayDraftEntry, type ToolDef } from '@neurouter/shared';
import { toIso } from '../../../kernel/lib/clock.js';
import { sha256Hex } from '../../../kernel/lib/crypto.js';
import { AppError } from '../../../kernel/lib/errors.js';
import { parseJsonColumn, toJsonColumn } from '../../../kernel/lib/json.js';
import { clampLimit, decodeCursor, toPage } from '../../../kernel/lib/pagination.js';
import { canDo, requireUser, tenantOf } from '../../auth/guards.js';
import { withoutPolicyNames } from '../../servers/overlay-impact.js';
import type { ServerRowDb } from '../../servers/servers.service.js';
import type { ApiContext } from '../context.js';
import { OVERLAY_EVENTS, OverlayPublisher } from '../overlay-publisher.js';
import { route } from '../routes.js';
import { serverOr404 } from './servers.js';
import { agentView, viewEnvironment } from './tools.js';

const EMPTY = 'overlay: 1\n';
/** Search previews per tenant and minute (each may write a temporary build). */
export const SEARCH_PREVIEW_PER_MINUTE = 30;
const tokens = (v: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(v ?? null) ?? '', 'utf8') / 4);

/** Overlay drafts → publish (§14.6): YAML on the server, structured patch ops (comment-preserving), ETag/If-Match. */
export class OverlayDrafts {
  constructor(private readonly c: ApiContext) {}

  async published(s: ServerRowDb): Promise<{ yaml: string; rev: number | null }> {
    if (!s.published_overlay_revision_id) return { yaml: EMPTY, rev: null };
    const r = await this.c.dbs.main.db.selectFrom('overlay_revisions').where('tenant_id', '=', s.tenant_id).select(['yaml', 'rev']).where('id', '=', s.published_overlay_revision_id).executeTakeFirst();
    return r ? { yaml: r.yaml || EMPTY, rev: r.rev } : { yaml: EMPTY, rev: null };
  }

  async current(s: ServerRowDb) {
    const d = await this.c.dbs.main.db.selectFrom('overlay_drafts').where('tenant_id', '=', s.tenant_id).selectAll().where('server_id', '=', s.id).executeTakeFirst();
    const pub = await this.published(s);
    if (d) return { yaml: d.yaml, basedOnRev: d.based_on_rev, updatedAt: d.updated_at, updatedBy: d.updated_by, pub };
    return { yaml: pub.yaml, basedOnRev: pub.rev, updatedAt: null as number | null, updatedBy: null as string | null, pub };
  }

  etag(yaml: string, basedOnRev: number | null): string {
    return `"${sha256Hex(`${basedOnRev ?? 0}\n${yaml}`).slice(0, 32)}"`;
  }

  async validate(serverId: string, yaml: string): Promise<{ ok: boolean; diagnostics: Diagnostic[]; preview: { toolCount: number; visibleCount: number; lintScore: number } | null }> {
    const p = parseOverlay(yaml);
    if (p.diagnostics.some((d) => d.severity === 'error')) return { ok: false, diagnostics: p.diagnostics, preview: null };
    const r = await this.c.builds.validateOverlay(serverId, yaml);
    const diags = [...p.diagnostics, ...r.diagnostics.filter((d) => d.overlayPath || d.code.startsWith('overlay'))];
    return { ok: r.ok, diagnostics: r.ok ? diags : [...diags, ...r.diagnostics.filter((d) => d.severity === 'error' && !diags.includes(d))], preview: { toolCount: r.toolCount, visibleCount: r.visibleCount, lintScore: r.lintScore } };
  }

  /**
   * The validation of the published overlay, read from the server's latest build when that build compiled exactly
   * it (current spec, published overlay, this compiler): opening the Overlay page of a large server compiled the
   * whole spec on every load (R-04). Matched on what the build compiled (its hash: spec bytes, overlay YAML,
   * compiler version), not on revision ids: a publish that compiles to an existing hash reuses that build, which
   * keeps the overlay revision it was made for.
   */
  async fromLatestBuild(s: ServerRowDb, yaml: string, pubYaml: string): Promise<{ ok: boolean; diagnostics: Diagnostic[]; preview: { toolCount: number; visibleCount: number; lintScore: number } } | null> {
    if (yaml !== pubYaml || !s.latest_build_id) return null;
    const b = await this.c.dbs.main.db.selectFrom('builds').where('tenant_id', '=', s.tenant_id).selectAll().where('id', '=', s.latest_build_id).executeTakeFirst();
    if (!b || b.compiler_version !== COMPILER_VERSION || b.hash !== (await this.c.builds.currentHash(s))) return null;
    const p = parseOverlay(yaml);
    const all = this.c.builds.diagnostics(b);
    const diags = [...p.diagnostics, ...all.filter((d) => d.overlayPath || d.code.startsWith('overlay'))];
    const ok = b.status === 'ok';
    return { ok, diagnostics: ok ? diags : [...diags, ...all.filter((d) => d.severity === 'error' && !diags.includes(d))], preview: { toolCount: b.tool_count, visibleCount: b.visible_count, lintScore: b.lint_score } };
  }

  async view(s: ServerRowDb): Promise<OverlayDraft> {
    const cur = await this.current(s);
    const changes = diffOverlays(cur.pub.yaml, cur.yaml);
    const stored = await this.fromLatestBuild(s, cur.yaml, cur.pub.yaml);
    const val = stored ?? (await this.validate(s.id, cur.yaml));
    return {
      yaml: cur.yaml,
      basedOnRev: cur.basedOnRev,
      changeCount: changes.length,
      changes,
      etag: this.etag(cur.yaml, cur.basedOnRev),
      validation: { ok: val.ok, diagnostics: val.diagnostics },
      preview: val.preview ?? { toolCount: 0, visibleCount: 0, lintScore: 0 },
      fileManaged: this.fileManaged(s),
      managedBy: this.fileManaged(s) ? { kind: 'file', path: s.config_path ?? 'neurouter.yaml', line: s.config_line ?? null, overlayPath: s.overlay_path } : null,
      fileDrift: this.fileManaged(s) && s.overlay_file_hash && sha256Hex(cur.pub.yaml) !== s.overlay_file_hash ? { publishedRev: cur.pub.rev } : null,
      updatedAt: cur.updatedAt ? toIso(cur.updatedAt) : null,
      updatedBy: await this.c.views.userRef(cur.updatedBy),
    };
  }

  /**
   * One entry of the draft (`?selector=`): a `tools:` key, else a composite name, else the `tools:` entry that names
   * its tool so; `kind: null` when the draft has none (or doesn't parse).
   */
  entryOf(yaml: string, selector: string): OverlayDraftEntry {
    const o = parseOverlay(yaml).overlay;
    const tools = o?.tools ?? {};
    const composites = o?.composites ?? {};
    if (Object.hasOwn(tools, selector)) return { selector, kind: 'tool', value: tools[selector] };
    if (Object.hasOwn(composites, selector)) return { selector, kind: 'composite', value: composites[selector] };
    const named = Object.entries(tools).find(([, e]) => e?.name === selector);
    return named ? { selector: named[0], kind: 'tool', value: named[1] } : { selector, kind: null, value: null };
  }

  fileManaged(s: ServerRowDb): boolean {
    return Boolean(s.overlay_path) && s.managed_by === 'file' && this.c.config.configMode !== 'console';
  }

  checkIfMatch(req: FastifyRequest, expected: string): void {
    const h = req.headers['if-match'];
    if (typeof h !== 'string' || !h) throw new AppError('precondition_failed', 'If-Match with the draft ETag is required');
    if (h !== expected && h.replace(/^W\//, '') !== expected) throw new AppError('draft_conflict', 'The draft changed since you loaded it; reload and reapply your edits');
  }

  async save(s: ServerRowDb, yaml: string, basedOnRev: number | null, userId: string): Promise<void> {
    const pub = await this.published(s);
    const changes = diffOverlays(pub.yaml, yaml);
    const row = { yaml, based_on_rev: basedOnRev, change_count: changes.length, changes: toJsonColumn(changes), updated_by: userId, updated_at: this.c.clock.now() };
    await this.c.dbs.main.db.insertInto('overlay_drafts').values({ server_id: s.id, tenant_id: s.tenant_id, ...row }).onConflict((oc) => oc.column('server_id').doUpdateSet(row)).execute();
    // open editors of the same server reload the shared draft
    await this.c.coord.publish(OVERLAY_EVENTS, { tenantId: s.tenant_id, event: 'overlay.draft_changed', serverId: s.id }).catch(() => undefined);
  }
}

/** `overlays.*` (§14.6, §14.15). */
export async function overlayRoutes(app: FastifyInstance, c: ApiContext): Promise<void> {
  const db = c.dbs.main.db;
  const drafts = new OverlayDrafts(c);
  const publisher = new OverlayPublisher(c);
  const withEtag = async (reply: { header: (k: string, v: string) => unknown }, s: ServerRowDb) => {
    const out = await drafts.view(s);
    reply.header('etag', out.etag);
    return out;
  };

  route(app, 'overlays.getDraft', api.overlays.getDraft, async (req, reply) => {
    const out = await withEtag(reply, await serverOr404(c, req, req.params.id));
    return req.query.selector ? { ...out, entry: drafts.entryOf(out.yaml, req.query.selector) } : out;
  });

  route(app, 'overlays.updateDraft', api.overlays.updateDraft, async (req, reply) => {
    const u = requireUser(req);
    const s = await serverOr404(c, req, req.params.id);
    const cur = await drafts.current(s);
    drafts.checkIfMatch(req, drafts.etag(cur.yaml, cur.basedOnRev));
    let yaml: string;
    if ('ops' in req.body) {
      try {
        yaml = applyOverlayPatch(cur.yaml, req.body.ops).yaml;
      } catch (err) {
        throw new AppError('overlay_invalid', (err as Error).message, { extensions: { diagnostics: [] } });
      }
    } else yaml = req.body.yaml || EMPTY;
    const p = parseOverlay(yaml);
    const errs = p.diagnostics.filter((d) => d.severity === 'error');
    if (errs.length) throw new AppError('overlay_invalid', `The overlay has ${errs.length} error(s)`, { extensions: { diagnostics: errs } });
    await drafts.save(s, yaml, cur.basedOnRev, u.id);
    return withEtag(reply, s);
  });

  route(app, 'overlays.discardDraft', api.overlays.discardDraft, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const d = await db.selectFrom('overlay_drafts').select(['change_count', 'based_on_rev']).where('tenant_id', '=', tenantOf(req)).where('server_id', '=', s.id).executeTakeFirst();
    await db.deleteFrom('overlay_drafts').where('tenant_id', '=', tenantOf(req)).where('server_id', '=', s.id).execute();
    if (d) {
      c.audit.admin({ tenantId: tenantOf(req), actorUserId: requireUser(req).id, action: 'overlay.draft_discard', targetType: 'server', targetId: s.id, serverId: s.id, before: { basedOnRev: d.based_on_rev, changeCount: d.change_count } });
      await publisher.emit(tenantOf(req), { event: 'overlay.draft_changed', serverId: s.id });
    }
  });

  route(app, 'overlays.publish', api.overlays.publish, async (req) => {
    const u = requireUser(req);
    const s = await serverOr404(c, req, req.params.id);
    publisher.assertConsoleManaged(s);
    const cur = await drafts.current(s);
    drafts.checkIfMatch(req, drafts.etag(cur.yaml, cur.basedOnRev));
    // the draft was based on a revision: another publish since then (revert, suggestion, config sync) is not overwritten
    const expectedRev = req.body.expectedRev !== undefined ? req.body.expectedRev : cur.updatedAt !== null ? (cur.basedOnRev ?? 0) : undefined;
    return publisher.publish(s, {
      yaml: cur.yaml,
      message: req.body.message,
      source: 'console',
      actorUserId: u.id,
      ...(expectedRev !== undefined ? { expectedRev } : {}),
      ...(req.body.acknowledge ? { acknowledge: req.body.acknowledge } : {}),
      ...(req.body.fixReferences ? { fixReferences: true } : {}),
      ...(req.body.pinTo ? { pinTo: req.body.pinTo } : {}),
      draft: 'delete',
      audit: 'overlay.publish',
    });
  });

  /** The draft with the request's unsaved ops applied (a 422 for ops that do not apply). */
  const draftWith = async (s: ServerRowDb, ops: readonly unknown[] | undefined): Promise<string> => {
    const cur = await drafts.current(s);
    if (!ops?.length) return cur.yaml;
    try {
      return applyOverlayPatch(cur.yaml, ops as never).yaml;
    } catch (err) {
      throw new AppError('overlay_invalid', (err as Error).message, { extensions: { diagnostics: [] } });
    }
  };

  route(app, 'overlays.impact', api.overlays.impact, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const { input: _input, ...impact } = await publisher.impact(s, await draftWith(s, req.body.ops), req.body.pinTo ? { pinTo: req.body.pinTo } : {});
    // the endpoint needs tools:read; which policy rules name a tool is for those who can read policies
    return canDo(req, 'policies:read') ? impact : withoutPolicyNames(impact);
  });

  route(app, 'overlays.searchPreview', api.overlays.searchPreview, async (req) => {
    const u = requireUser(req);
    const s = await serverOr404(c, req, req.params.id);
    if (!s.current_spec_revision_id || !s.latest_build_id) throw AppError.conflict('The server has no build yet');
    // each preview may compile the whole spec into a temporary build (and embed its changed tools): bounded per tenant
    if (c.rateLimit) {
      const r = await c.rateLimit.take(`overlay-search-preview:${tenantOf(req)}`, { capacity: SEARCH_PREVIEW_PER_MINUTE, refillPerMs: SEARCH_PREVIEW_PER_MINUTE / 60_000 });
      if (!r.allowed) throw AppError.rateLimited(Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
    }
    const yaml = await draftWith(s, req.body.ops);
    const diagnostics: Diagnostic[] = parseOverlay(yaml).diagnostics.filter((d) => d.severity === 'error');
    // the environment whose build is "before" (default: the console's view environment of the latest build)
    let envId = req.body.environmentId ?? null;
    if (envId) {
      const own = await db.selectFrom('environments').select('id').where('tenant_id', '=', tenantOf(req)).where('server_id', '=', s.id).where('id', '=', envId).executeTakeFirst();
      if (!own) throw AppError.notFound('Environment');
    } else envId = await viewEnvironment(c, tenantOf(req), s.id, s.latest_build_id);
    if (!envId) throw AppError.conflict('No active environment runs the latest build');
    const env = await db.selectFrom('environments').select(['build_id']).where('tenant_id', '=', tenantOf(req)).where('id', '=', envId).executeTakeFirstOrThrow();
    const beforeId = env.build_id ?? s.latest_build_id;
    // the draft as a temporary build (reused when it compiles to an existing one); its vectors are copied or embedded
    // before the build returns, so the preview ranks with embeddings when the model is ready
    let afterId: string | null = null;
    if (!diagnostics.length) {
      const b = await c.builds.build(s.id, s.current_spec_revision_id, null, { temporary: true, overlayYaml: yaml });
      if (b.build.status === 'ok') afterId = b.build.id;
      else diagnostics.push(...b.info.diagnostics.filter((d) => d.severity === 'error'));
    }
    const keysOf = async (buildId: string) => new Map((await db.selectFrom('tools').select(['name', 'key']).where('tenant_id', '=', tenantOf(req)).where('build_id', '=', buildId).execute()).map((t) => [t.name, t.key]));
    const beforeKeys = await keysOf(beforeId);
    const afterKeys = afterId ? await keysOf(afterId) : beforeKeys;
    const rank = (hits: Array<{ name: string }> | undefined, keys: Map<string, string>) => {
      if (!req.body.toolKey || !hits) return null;
      const i = hits.findIndex((h) => keys.get(h.name) === req.body.toolKey);
      return i >= 0 ? i + 1 : null;
    };
    let mode: 'hybrid' | 'keyword' = 'keyword';
    const results = [];
    for (const q of req.body.queries) {
      const before = await c.ports.searchBuild(tenantOf(req), envId, beforeId, q, 25, u.id);
      const after = afterId ? await c.ports.searchBuild(tenantOf(req), envId, afterId, q, 25, u.id) : before;
      if ((after ?? before)?.mode === 'hybrid') mode = 'hybrid';
      const top = (after?.tools ?? []).slice(0, 5).map((t) => ({ key: afterKeys.get(t.name) ?? t.name, name: t.name, title: t.title, score: t.score }));
      results.push({ query: q, before: rank(before?.tools, beforeKeys), after: rank(after?.tools, afterKeys), top });
    }
    return { mode, results, diagnostics };
  });

  route(app, 'overlays.selectors', api.overlays.selectors, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const tools = s.latest_build_id ? await c.builds.tools(s.latest_build_id) : (await c.builds.compileWith(s.id, (await drafts.published(s)).yaml)).tools;
    return { items: overlaySelectors(tools) };
  });

  route(app, 'overlays.versions', api.overlays.versions, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const limit = clampLimit(req.query.limit);
    const key = decodeCursor(req.query.cursor);
    let qb = db.selectFrom('overlay_revisions').where('tenant_id', '=', tenantOf(req)).selectAll().where('server_id', '=', s.id);
    if (key) qb = qb.where('rev', '<', Number(key[0]));
    const rows = await qb.orderBy('rev', 'desc').limit(limit + 1).execute();
    const page = toPage(rows, limit, (r) => r, (r) => [r.rev]);
    return { items: await Promise.all(page.items.map((r) => c.views.overlayRow(r))), nextCursor: page.nextCursor };
  });

  route(app, 'overlays.getVersion', api.overlays.getVersion, async (req) => {
    const r = await db.selectFrom('overlay_revisions').selectAll().where('id', '=', req.params.id).where('tenant_id', '=', tenantOf(req)).executeTakeFirst();
    if (!r) throw AppError.notFound('Overlay revision');
    return { ...(await c.views.overlayRow(r)), yaml: r.yaml };
  });

  const yamlAt = async (s: ServerRowDb, ref: 'draft' | number): Promise<string> => {
    if (ref === 'draft') return (await drafts.current(s)).yaml;
    if (ref === 0) return EMPTY;
    const r = await db.selectFrom('overlay_revisions').where('tenant_id', '=', s.tenant_id).select('yaml').where('server_id', '=', s.id).where('rev', '=', ref).executeTakeFirst();
    if (!r) throw AppError.notFound(`Overlay revision ${ref}`);
    return r.yaml;
  };

  route(app, 'overlays.diff', api.overlays.diff, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const [fromYaml, toYaml] = await Promise.all([yamlAt(s, req.query.from), yamlAt(s, req.query.to)]);
    const [a, b] = await Promise.all([c.builds.compileWith(s.id, fromYaml), c.builds.compileWith(s.id, toYaml)]);
    const before = new Map(a.tools.map((t) => [t.key, t]));
    const toolChanges: Array<{ toolName: string; fields: string[] }> = [];
    for (const t of b.tools) {
      const p = before.get(t.key);
      if (!p) {
        toolChanges.push({ toolName: t.name, fields: ['added'] });
        continue;
      }
      if (p.defHash === t.defHash && p.hidden === t.hidden) continue;
      const fields = (['name', 'title', 'description', 'hidden', 'pinned', 'inputSchema', 'tags', 'risk', 'shaping', 'examples'] as const).filter((f) => JSON.stringify(p[f]) !== JSON.stringify(t[f]));
      toolChanges.push({ toolName: t.name, fields });
    }
    return { fromYaml, toYaml, toolChanges };
  });

  route(app, 'overlays.revert', api.overlays.revert, async (req) => {
    const u = requireUser(req);
    const s = await serverOr404(c, req, req.params.id);
    publisher.assertConsoleManaged(s);
    const yaml = await yamlAt(s, req.body.toRev);
    return publisher.publish(s, {
      yaml,
      message: req.body.message ?? (req.body.toRev === 0 ? 'Remove the overlay' : `Revert to v${req.body.toRev}`),
      source: 'revert',
      actorUserId: u.id,
      ...(req.body.expectedRev !== undefined ? { expectedRev: req.body.expectedRev } : {}),
      // a revert restores names the policies may have followed since: they keep both names, nothing to block
      fixReferences: true,
      acknowledge: (await publisher.impact(s, yaml)).acknowledgements,
      draft: req.body.keepDraft === false ? 'delete' : 'rebase',
      audit: 'overlay.revert',
      auditExtra: { toRev: req.body.toRev },
    });
  });

  route(app, 'overlays.download', api.overlays.download, async (req, reply) => {
    const s = await serverOr404(c, req, req.params.id);
    const yaml = req.query.rev ? await yamlAt(s, req.query.rev) : (await drafts.published(s)).yaml;
    return reply.header('content-type', 'text/yaml; charset=utf-8').header('content-disposition', `attachment; filename="${s.slug}.overlay.yaml"`).send(yaml);
  });

  route(app, 'overlays.validate', api.overlays.validate, async (req) => {
    await serverOr404(c, req, req.body.serverId);
    const v = await drafts.validate(req.body.serverId, req.body.yaml || EMPTY);
    return { ok: v.ok, diagnostics: v.diagnostics, preview: v.preview };
  });

  route(app, 'overlays.preview', api.overlays.preview, async (req) => {
    const s = await serverOr404(c, req, req.params.id);
    const cur = await drafts.current(s);
    let yaml = cur.yaml;
    const diagnostics: Diagnostic[] = [];
    if (req.body.ops?.length) {
      try {
        yaml = applyOverlayPatch(yaml, req.body.ops).yaml;
      } catch (err) {
        diagnostics.push({ severity: 'error', code: 'overlay_invalid', message: (err as Error).message });
      }
    }
    const r = await c.builds.compileWith(s.id, yaml);
    diagnostics.push(...r.diagnostics.filter((d) => d.severity === 'error'));
    const baseTools = s.latest_build_id ? (await c.views.buildTools(s.latest_build_id)).map((x) => x.def) : [];
    const after: ToolDef | undefined = r.tools.find((t) => t.name === req.body.toolName) ?? r.tools.find((t) => baseTools.find((b) => b.name === req.body.toolName)?.key === t.key);
    if (!after) throw AppError.notFound(`Tool ${req.body.toolName}`);
    const before = baseTools.find((t) => t.key === after.key) ?? after;
    const envId = s.latest_build_id ? await viewEnvironment(c, tenantOf(req), s.id, s.latest_build_id) : null;
    let sample: unknown = null;
    let source: 'mock' | 'example' = 'example';
    if (envId) {
      sample = await c.ports.mockSample(tenantOf(req), envId, { ...before, shaping: {} } as ToolDef, requireUser(req).id).catch(() => null);
      if (sample !== null) source = 'mock';
    }
    if (sample === null) sample = before.examples[0]?.arguments ?? null;
    const shapedBefore = source === 'mock' ? shapeResponse(sample, before.shaping).value : sample;
    const shapedAfter = source === 'mock' ? shapeResponse(sample, after.shaping).value : sample;
    const view = await agentView(c, tenantOf(req), s.slug, s.id, s.latest_build_id ?? '', after, requireUser(req).id);
    return { agentView: view, sample: { before: shapedBefore, after: shapedAfter, source }, tokens: { definition: tokens(view.mcp), sampleBefore: tokens(shapedBefore), sampleAfter: tokens(shapedAfter), estimated: true as const }, diagnostics };
  });
  void parseJsonColumn;
}
