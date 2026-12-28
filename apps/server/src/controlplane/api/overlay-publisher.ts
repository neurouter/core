import { applyOverlayPatch, diffOverlays, parseOverlay } from '@neurouter/compiler';
import type { Diagnostic, OverlayImpact, OverlayPatchOp, OverlayPublishResult, OverlaySource, ToolDef } from '@neurouter/shared';
import { AppError } from '../../kernel/lib/errors.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import { CONFIG_CHANGED, KILL_CHANGED } from '../../kernel/runtime-config.js';
import type { LayerRef } from '../policies/policies.service.js';
import { computeImpact, environmentOutcome, fixCedarActions, fixShorthand, type ImpactEnvironment, type ImpactInput } from '../servers/overlay-impact.js';
import { emitOverlayEvent, rebaseDraft, type OverlayEvent } from '../servers/overlay-drafts.js';
import type { ServerRowDb, ServersService } from '../servers/servers.service.js';
import type { PolicyLayerContent } from '../../kernel/policy/content.js';
import type { ApiContext } from './context.js';

const EMPTY = 'overlay: 1\n';
export { OVERLAY_EVENTS } from '../servers/overlay-drafts.js';
/** Overlay changes recorded per audit event (the rest is counted). */
const AUDIT_CHANGES_MAX = 200;

export type OverlayAuditAction = 'overlay.publish' | 'overlay.revert' | 'overlay.suggestion_apply' | 'overlay.file_sync' | 'overlay.file_takeover';

export interface OverlayPublishInput {
  yaml: string;
  message: string;
  source: OverlaySource;
  actorUserId: string | null;
  /** The published revision the change is based on (409 `overlay_conflict` when it is not the published one). */
  expectedRev?: number | null;
  acknowledge?: readonly string[];
  fixReferences?: boolean;
  pinTo?: string[];
  /** What happens to the draft: `delete` (it is what was published), `rebase` (kept, based on the new revision). */
  draft: 'delete' | 'rebase';
  audit: OverlayAuditAction;
  /** config sync and suggestions from a file-managed server's own path skip the file guard. */
  bypassFileGuard?: boolean;
  /** Extra fields of the audit event (`suggestionId`, `toRev`, …). */
  auditExtra?: Record<string, unknown>;
}

/**
 * Every overlay publish (console draft, revert, eval suggestion, config sync) goes through here: the file guard, the
 * concurrent-publish check, the impact gate (renames still referenced, risk changes needing consent), the optional
 * reference fix-up, the build and its promotion, the audit event and the live update to open consoles.
 */
export class OverlayPublisher {
  constructor(private readonly c: ApiContext) {}

  fileManaged(s: ServerRowDb): boolean {
    return Boolean(s.overlay_path) && s.managed_by === 'file' && this.c.config.configMode !== 'console';
  }

  assertConsoleManaged(s: ServerRowDb): void {
    if (this.fileManaged(s)) throw new AppError('config_managed', 'The overlay is file-managed: download overlay.yaml and commit it', { extensions: { configPath: s.config_path ?? s.overlay_path, configLine: s.config_line ?? null, overlayPath: s.overlay_path } });
  }

  async published(s: ServerRowDb): Promise<{ yaml: string; rev: number | null }> {
    if (!s.published_overlay_revision_id) return { yaml: EMPTY, rev: null };
    const r = await this.c.dbs.main.db.selectFrom('overlay_revisions').where('tenant_id', '=', s.tenant_id).select(['yaml', 'rev']).where('id', '=', s.published_overlay_revision_id).executeTakeFirst();
    return r ? { yaml: r.yaml || EMPTY, rev: r.rev } : { yaml: EMPTY, rev: null };
  }

  /** The tools the published overlay compiles to (the server's latest build when it is that compile). */
  private async beforeTools(s: ServerRowDb, pubYaml: string): Promise<{ tools: ToolDef[]; lint: number }> {
    if (s.latest_build_id) {
      const b = await this.c.dbs.main.db.selectFrom('builds').where('tenant_id', '=', s.tenant_id).select(['id', 'hash', 'status', 'lint_score']).where('id', '=', s.latest_build_id).executeTakeFirst();
      if (b && b.status === 'ok' && b.hash === (await this.c.builds.currentHash(s))) return { tools: await this.c.builds.tools(b.id), lint: b.lint_score };
    }
    const r = await this.c.builds.compileWith(s.id, pubYaml);
    return { tools: r.tools, lint: r.lint.score };
  }

  private async impactInput(s: ServerRowDb, after: { tools: readonly ToolDef[]; profiles: Record<string, string[]>; diagnostics: Diagnostic[] }, before: readonly ToolDef[], pinTo: readonly string[] | undefined): Promise<ImpactInput> {
    const tenantId = s.tenant_id;
    const editable = (row: { managed_by: string } | null | undefined) => !row || row.managed_by !== 'file' || this.c.config.configMode === 'console';
    const envRows = await this.c.servers.environments(s.id);
    const environments: ImpactEnvironment[] = [];
    for (const e of envRows) {
      const l: LayerRef = { scope: 'environment', environmentId: e.id };
      const p = await this.c.policies.published(tenantId, l);
      environments.push({ row: e, policies: p.content, policiesEditable: editable(p.set) && editable(e), writesEditable: editable(e) });
    }
    const org = await this.c.policies.published(tenantId, { scope: 'org' });
    const killSwitches = await this.c.dbs.main.db.selectFrom('kill_switches').select(['scope', 'target', 'kind']).where('tenant_id', '=', tenantId).where('scope', '=', 'tool').execute();
    // org-wide shorthand rules match tool names on every server: names a rename gives that another server already uses
    const prior = new Map(before.map((t) => [t.key, t.name]));
    const targets = [...new Set(after.tools.filter((t) => prior.has(t.key) && prior.get(t.key) !== t.name).map((t) => t.name))];
    const otherServerTools: Record<string, string[]> = {};
    if (targets.length) {
      const others = await this.c.dbs.main.db.selectFrom('servers').select(['id', 'slug', 'latest_build_id']).where('tenant_id', '=', tenantId).where('id', '!=', s.id).execute();
      const envBuilds = others.length ? await this.c.dbs.main.db.selectFrom('environments').select(['server_id', 'build_id']).where('tenant_id', '=', tenantId).where('server_id', 'in', others.map((o) => o.id)).execute() : [];
      const buildServer = new Map<string, string>();
      for (const o of others) if (o.latest_build_id) buildServer.set(o.latest_build_id, o.slug);
      for (const e of envBuilds) if (e.build_id) buildServer.set(e.build_id, others.find((o) => o.id === e.server_id)!.slug);
      if (buildServer.size) {
        const rows = await this.c.dbs.main.db.selectFrom('tools').select(['name', 'build_id']).where('tenant_id', '=', tenantId).where('build_id', 'in', [...buildServer.keys()]).where('name', 'in', targets).execute();
        for (const r of rows) {
          const slug = buildServer.get(r.build_id)!;
          const list = (otherServerTools[r.name] ??= []);
          if (!list.includes(slug)) list.push(slug);
        }
      }
    }
    return {
      server: s,
      serverEditable: editable(s),
      otherServerTools,
      before,
      after: after.tools,
      environments,
      org: { policies: org.content, editable: editable(org.set) },
      killSwitches,
      profiles: after.profiles,
      ...(pinTo ? { pinTo } : {}),
      diagnostics: after.diagnostics,
    };
  }

  /** The impact of publishing `yaml` (the draft, plus unsaved ops) instead of the published overlay. */
  async impact(s: ServerRowDb, yaml: string, opts: { pinTo?: string[] } = {}): Promise<OverlayImpact & { input: ImpactInput }> {
    const pub = await this.published(s);
    const p = parseOverlay(yaml);
    const parseErrors = p.diagnostics.filter((d) => d.severity === 'error');
    const before = await this.beforeTools(s, pub.yaml);
    if (parseErrors.length) {
      const input = await this.impactInput(s, { tools: before.tools, profiles: {}, diagnostics: p.diagnostics }, before.tools, opts.pinTo);
      return { ...computeImpact(input, { before: before.lint, after: before.lint }), input };
    }
    const r = await this.c.builds.compileWith(s.id, yaml);
    const diagnostics = [...p.diagnostics, ...r.diagnostics.filter((d) => d.overlayPath || d.code.startsWith('overlay') || d.severity === 'error')];
    const input = await this.impactInput(s, { tools: r.tools, profiles: r.profiles, diagnostics }, before.tools, opts.pinTo);
    return { ...computeImpact(input, { before: before.lint, after: r.lint.score }), input };
  }

  async publish(s: ServerRowDb, i: OverlayPublishInput): Promise<OverlayPublishResult> {
    const tenantId = s.tenant_id;
    const db = this.c.dbs.main.db;
    if (!i.bypassFileGuard) this.assertConsoleManaged(s);
    const pub = await this.published(s);
    if (i.expectedRev !== undefined && i.expectedRev !== null && i.expectedRev !== (pub.rev ?? 0)) {
      throw new AppError('overlay_conflict', `The overlay was published since revision ${i.expectedRev} (now ${pub.rev ?? 0}); review the published change and publish again`, { extensions: { expectedRev: i.expectedRev, publishedRev: pub.rev ?? 0 } });
    }
    if (i.pinTo?.length) {
      const own = await db.selectFrom('environments').where('tenant_id', '=', tenantId).select('id').where('server_id', '=', s.id).where('id', 'in', i.pinTo).execute();
      if (own.length !== new Set(i.pinTo).size) throw AppError.validation('pinTo contains environments of another server', [{ path: ['pinTo'], message: 'unknown environment', code: 'environment_mismatch' }]);
    }
    let yaml = i.yaml || EMPTY;
    const impact = await this.impact(s, yaml, i.pinTo ? { pinTo: i.pinTo } : {});
    const compileErrors = impact.diagnostics.filter((d) => d.severity === 'error');
    if (compileErrors.length) throw new AppError('build_failed', 'The overlay does not compile', { extensions: { diagnostics: compileErrors } });

    // renames that something still names: refused, or fixed together with the publish
    const blocking = impact.renames.filter((r) => r.references.some((x) => x.blocking));
    if (blocking.length && (!i.fixReferences || blocking.some((r) => r.references.some((x) => x.blocking && !x.fixable)))) {
      const unfixable = blocking.some((r) => r.references.some((x) => x.blocking && !x.fixable));
      throw new AppError('overlay_rename_referenced', unfixable ? 'A renamed tool is still named by something the console cannot change (a file-managed policy or environment); change it there first' : `${blocking.length} renamed tool(s) are still named by policies, write allow-lists or kill switches; publish with "fix references" or update them first`, { extensions: { renames: blocking, fixable: !unfixable } });
    }
    const missing = impact.acknowledgements.filter((a) => !(i.acknowledge ?? []).includes(a));
    if (missing.length) {
      throw new AppError('overlay_ack_required', 'This publish turns write tools into read tools on a production environment; acknowledge it to continue', { extensions: { acknowledgements: missing, riskChanges: impact.riskChanges.filter((r) => r.acknowledgement && missing.includes(r.acknowledgement)) } });
    }

    const fixed: string[] = [];
    const renames = impact.renames.map((r) => ({ from: r.from, to: r.to }));
    const s0 = await this.c.servers.get(tenantId, s.id);
    if (!s0.current_spec_revision_id) throw AppError.conflict('Server has no spec');
    // the reference fix-up and the publish go live together or not at all: what the fix-up changed is undone when a
    // later step fails (a policy layer that does not validate, a gate that holds it, a publish that came first)
    const undo: Array<{ label: string; run: () => Promise<void> }> = [];
    let out: Awaited<ReturnType<ServersService['publishOverlay']>>;
    try {
      if (i.fixReferences && impact.renames.length) {
        // overlay profiles that still list the old name (in the overlay itself)
        const profileOps: OverlayPatchOp[] = [];
        for (const [name, tools] of Object.entries(impact.input.profiles)) {
          if (!tools.some((t) => renames.some((r) => r.from === t))) continue;
          profileOps.push({ op: 'set_profile', name, tools: tools.map((t) => renames.find((r) => r.from === t)?.to ?? t) });
          fixed.push(`overlay profile ${name}`);
        }
        if (profileOps.length) yaml = applyOverlayPatch(yaml, profileOps).yaml;
        // the build first, unpinned: the policy fixes are validated against it before anything is published
        const temp = await this.c.builds.build(s.id, s0.current_spec_revision_id, null, { temporary: true, overlayYaml: yaml });
        if (temp.build.status !== 'ok') throw new AppError('build_failed', 'The overlay does not compile', { extensions: { diagnostics: temp.info.diagnostics.filter((d) => d.severity === 'error') } });
        fixed.push(...(await this.fixReferences(s, impact.input, renames, temp.build.id, i.actorUserId, undo)));
      }
      // claimed against the revision everything above was checked on: a publish that came first in between is a 409
      out = await this.c.servers.publishOverlay(tenantId, s.id, yaml, { message: i.message, source: i.source, createdBy: i.actorUserId, basedOnRev: pub.rev, expectedPublished: s.published_overlay_revision_id, ...(i.pinTo?.length ? { pinTo: i.pinTo } : {}) });
    } catch (err) {
      const notUndone: string[] = [];
      for (const u of undo.reverse()) {
        try {
          await u.run();
        } catch (e) {
          notUndone.push(u.label);
          this.c.logger.error({ err: e, server: s.id, step: u.label }, 'overlay publish failed and a reference fix could not be undone');
        }
      }
      if (!notUndone.length) throw err;
      const detail = `${err instanceof Error ? err.message : 'The publish failed'}; these reference fixes could not be undone, check them by hand: ${notUndone.join(', ')}`;
      if (err instanceof AppError) throw new AppError(err.code, detail, { ...(err.fieldErrors ? { fieldErrors: err.fieldErrors } : {}), extensions: { ...(err.extensions ?? {}), referencesNotRestored: notUndone }, cause: err });
      throw new AppError('internal', detail, { extensions: { referencesNotRestored: notUndone }, cause: err });
    }
    const rev = await db.selectFrom('overlay_revisions').selectAll().where('tenant_id', '=', tenantId).where('id', '=', out.revisionId).executeTakeFirstOrThrow();

    // the draft: gone when it is what was published; kept and rebased otherwise (revert, suggestion, config sync)
    let draft: OverlayPublishResult['draft'] = null;
    if (i.draft === 'delete') await db.deleteFrom('overlay_drafts').where('tenant_id', '=', tenantId).where('server_id', '=', s.id).execute();
    else draft = await rebaseDraft(db, this.c.coord, s, rev.rev, yaml);

    const b = await db.selectFrom('builds').selectAll().where('tenant_id', '=', tenantId).where('id', '=', out.build.build.id).executeTakeFirstOrThrow();
    const envs = await db.selectFrom('environments').select(['id', 'slug', 'kind', 'auto_promote', 'build_id']).where('tenant_id', '=', tenantId).where('server_id', '=', s.id).orderBy('created_at').execute();
    const environments = envs.map((e) => {
      if (e.build_id === b.id) return { id: e.id, slug: e.slug, kind: e.kind, moved: true };
      const o = environmentOutcome(e, i.pinTo);
      return o.moved ? { ...o, moved: false, reason: 'policy_blocked' as const } : o;
    });
    const warnings = [
      ...impact.diagnostics.filter((d) => d.severity === 'warning'),
      ...impact.renames.flatMap((r) => r.references.filter((x) => !x.blocking).map((x): Diagnostic => ({ severity: 'warning', code: 'overlay_rename_reference', message: `${r.from} → ${r.to}: ${x.detail}` }))),
    ];
    const changes = diffOverlays(pub.yaml, yaml);
    this.c.audit.admin({
      tenantId,
      actorUserId: i.actorUserId,
      action: i.audit,
      targetType: 'server',
      targetId: s.id,
      serverId: s.id,
      before: { rev: pub.rev },
      after: {
        rev: rev.rev,
        source: i.source,
        message: rev.message,
        build: b.id,
        changes: changes.slice(0, AUDIT_CHANGES_MAX),
        ...(changes.length > AUDIT_CHANGES_MAX ? { changesTruncated: changes.length - AUDIT_CHANGES_MAX } : {}),
        renames: impact.renames.map((r) => ({ key: r.key, from: r.from, to: r.to })),
        riskChanges: impact.riskChanges.map((r) => ({ key: r.key, field: r.field, from: r.from, to: r.to })),
        acknowledged: i.acknowledge?.length ? [...i.acknowledge] : [],
        fixed,
        environments: environments.map((e) => ({ slug: e.slug, moved: e.moved, ...('reason' in e && e.reason ? { reason: e.reason } : {}) })),
        ...(i.auditExtra ?? {}),
      },
    });
    await this.emit(tenantId, { event: 'overlay.published', serverId: s.id, rev: rev.rev });
    return {
      revision: await this.c.views.overlayRow(rev),
      build: await this.c.views.buildRow(b),
      pinnedEnvironments: envs.filter((e) => e.build_id === b.id).map((e) => ({ id: e.id, slug: e.slug })),
      environments,
      warnings,
      fixed,
      draft,
    };
  }

  async emit(tenantId: string, e: OverlayEvent): Promise<void> {
    await emitOverlayEvent(this.c.coord, tenantId, e);
  }

  /**
   * Updates what still names a renamed tool. Shorthand rules, write allow-lists and kill switches get the new name next
   * to the old one (no moment where neither matches; the old name is flagged later as unknown); native Cedar gets
   * `Action::"new"` next to `Action::"old"` (`widenCedarAction`), validated against the build about to be published,
   * so a forbid holds whichever build an environment runs. The old name can be removed once nothing runs it.
   */
  private async fixReferences(s: ServerRowDb, input: ImpactInput, renames: Array<{ from: string; to: string }>, buildId: string, actor: string | null, undo: Array<{ label: string; run: () => Promise<void> }>): Promise<string[]> {
    const tenantId = s.tenant_id;
    const db = this.c.dbs.main.db;
    const fixed: string[] = [];
    const moving = new Set(input.environments.filter((e) => environmentOutcome(e.row, input.pinTo).moved).map((e) => e.row.id));
    const publishLayer = async (l: LayerRef, label: string, prev: PolicyLayerContent, next: { shorthand?: ReturnType<typeof fixShorthand>['rules']; cedar?: string }, buildFor: boolean) => {
      const res = await this.c.policies.publish(tenantId, l, { ...next, message: 'Follow tool renames of an overlay publish' }, { source: 'console', actorUserId: actor, ...(buildFor ? { buildFor: { serverId: s.id, buildId } } : {}) });
      if ('pending' in res) throw new AppError('overlay_rename_referenced', `The policy change for ${label} needs approval first (${res.pending.message}); update the policies, then publish the overlay`, { extensions: { pending: res.pending } });
      // undone with the layer's previous content, which validates against the builds the environments still run
      undo.push({
        label: `${label} policies`,
        run: async () => {
          const back = await this.c.policies.publish(tenantId, l, { shorthand: prev.shorthand, cedar: prev.cedar, message: 'Undo: the overlay publish that renamed tools failed' }, { source: 'console', actorUserId: actor });
          if ('pending' in back) throw new Error(`restoring ${label} needs approval (${back.pending.message})`);
        },
      });
    };
    // org layer: shorthand only (per-tool Cedar actions are not allowed there)
    const org = fixShorthand(input.org.policies.shorthand, renames);
    if (org.changed.length) {
      await publishLayer({ scope: 'org' }, 'org', input.org.policies, { shorthand: org.rules }, true);
      fixed.push(...org.changed.map((x) => `org policies · ${x}`));
    }
    for (const e of input.environments) {
      const sh = fixShorthand(e.policies.shorthand, renames);
      const moves = moving.has(e.row.id);
      const ce = moves && e.policies.cedar ? fixCedarActions(e.policies.cedar, renames) : { text: e.policies.cedar ?? '', changed: [] };
      if (sh.changed.length || ce.changed.length) {
        await publishLayer({ scope: 'environment', environmentId: e.row.id }, `env ${e.row.slug}`, e.policies, { ...(sh.changed.length ? { shorthand: sh.rules } : {}), ...(ce.changed.length ? { cedar: ce.text } : {}) }, moves);
        fixed.push(...[...sh.changed, ...ce.changed].map((x) => `env ${e.row.slug} · ${x}`));
      }
      const w = parseJsonColumn<{ enabled?: boolean; tools?: string[] | null; confirm?: string }>(e.row.writes) ?? {};
      if (w.tools?.length) {
        const tools = [...w.tools];
        for (const r of renames) if (tools.includes(r.from) && !tools.includes(r.to)) tools.push(r.to);
        if (tools.length !== w.tools.length) {
          await db.updateTable('environments').set({ writes: toJsonColumn({ ...w, tools }), updated_at: this.c.clock.now() }).where('tenant_id', '=', tenantId).where('id', '=', e.row.id).execute();
          await this.c.coord.publish(CONFIG_CHANGED, { environmentId: e.row.id });
          const previous = e.row.writes;
          undo.push({
            label: `env ${e.row.slug} write allow-list`,
            run: async () => {
              await db.updateTable('environments').set({ writes: previous, updated_at: this.c.clock.now() }).where('tenant_id', '=', tenantId).where('id', '=', e.row.id).execute();
              await this.c.coord.publish(CONFIG_CHANGED, { environmentId: e.row.id });
            },
          });
          fixed.push(`env ${e.row.slug} · write allow-list: added ${tools.slice(w.tools.length).join(', ')}`);
        }
      }
    }
    let killed = false;
    for (const k of input.killSwitches) {
      const parts = k.target.split('/');
      if (parts.length !== 3 || parts[0] !== s.slug) continue;
      const r = renames.find((x) => x.from === parts[2]);
      if (!r) continue;
      const target = `${parts[0]}/${parts[1]}/${r.to}`;
      const row = await db.selectFrom('kill_switches').selectAll().where('tenant_id', '=', tenantId).where('scope', '=', 'tool').where('target', '=', k.target).where('kind', '=', k.kind as 'all').executeTakeFirst();
      if (!row) continue;
      const exists = await db.selectFrom('kill_switches').select('target').where('tenant_id', '=', tenantId).where('scope', '=', 'tool').where('target', '=', target).where('kind', '=', k.kind as 'all').executeTakeFirst();
      if (exists) continue;
      await db.insertInto('kill_switches').values({ ...row, target, created_at: this.c.clock.now() }).onConflict((oc) => oc.columns(['tenant_id', 'scope', 'target', 'kind']).doNothing()).execute();
      fixed.push(`kill switch ${k.target} → also ${target}`);
      killed = true;
      undo.push({
        label: `kill switch ${target}`,
        run: async () => {
          await db.deleteFrom('kill_switches').where('tenant_id', '=', tenantId).where('scope', '=', 'tool').where('target', '=', target).where('kind', '=', k.kind as 'all').execute();
          this.c.runtime.invalidate();
          await this.c.coord.publish(KILL_CHANGED, { tenantId });
        },
      });
    }
    if (killed) {
      this.c.runtime.invalidate();
      await this.c.coord.publish(KILL_CHANGED, { tenantId });
    }
    return fixed;
  }
}
