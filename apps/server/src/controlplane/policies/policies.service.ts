import type { Kysely, Selectable } from 'kysely';
import type { ToolDef } from '@neurouter/shared';
import type { ShorthandPolicy } from '@neurouter/shared/policy';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { Config } from '../../kernel/config/load.js';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { MainDB, PolicyDraftsTable, PolicyRevisionsTable, PolicySetsTable } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import { layerArtifact, policyContentHash, type PolicyLayerContent } from '../../kernel/policy/content.js';
import type { PolicyIssue, PolicyLayers } from '../../kernel/policy/native.js';
import { errorCount, schemaFor, validateLayer, type BuildTarget, type LayerValidation } from '../../kernel/policy/validate.js';
import { buildLayeredSet } from '../../kernel/policy/native.js';
import { withPolicyWasm } from '../../kernel/policy/wasm.js';
import type { PolicyAnalysisTarget, PolicyChange, PolicyExtensions, PolicyReplayTarget, PublishGateDecision } from '../../extensions.js';
import { CONFIG_CHANGED } from '../../kernel/runtime-config.js';

export type PolicySetRow = Selectable<PolicySetsTable>;
export type PolicyRevisionRow = Selectable<PolicyRevisionsTable>;
export type PolicyDraftRow = Selectable<PolicyDraftsTable>;
export type PolicySource = PolicyRevisionRow['source'];

/** A layer as the API addresses it: the org layer, or one environment's. */
export type LayerRef = { scope: 'org' } | { scope: 'environment'; environmentId: string };

export interface PublishInput {
  defaultEffect?: 'allow' | 'deny';
  shorthand?: ShorthandPolicy[];
  cedar?: string | null;
  message?: string;
  basedOnRev?: number | null;
}

export interface PublishOptions {
  source: PolicySource;
  actorUserId: string | null;
  /** Set by config-sync: the set becomes file-managed (read-only in the console). */
  file?: { path: string; line: number | null };
  /** Called by config-sync and revert: skip the file-managed guard. */
  bypassFileGuard?: boolean;
  /**
   * The host publishes a change its publish gate held, once approved (`PolicyExtensions.publishGate`): the gate is not
   * asked again. `approvedBy` must differ from the author (`actorUserId`); both are recorded in the admin audit event.
   */
  approval?: { id: string; approvedBy: string };
  /**
   * Validate against this build for the server's environments instead of the build each runs now: an overlay publish
   * that renames a tool updates the policies that name it, validated against the build it is about to publish.
   */
  buildFor?: { serverId: string; buildId: string };
}

export interface PublishOutcome {
  set: PolicySetRow;
  revision: PolicyRevisionRow;
  validation: LayerValidation & { checkedAt: number };
  /** False when the content equals the published revision (nothing was written). */
  changed: boolean;
}

/** The host's publish gate held the change (nothing was written). */
export interface PendingPublish {
  pending: { id: string; message: string; url: string | null };
  set: PolicySetRow | null;
  validation: LayerValidation & { checkedAt: number };
}

export interface PoliciesDeps {
  db: Kysely<MainDB>;
  clock: Clock;
  coord: CoordinationStore;
  audit: AuditRecorder;
  config: Config;
  /** The host's publish gate (`extensions.policies.publishGate`); absent: publishes happen at once. */
  publishGate?: PolicyExtensions['publishGate'];
}

/** What a simulation or an analysis compares against the published layers (API `PolicyCandidate`). */
export type CandidateRef = { kind: 'draft' } | { kind: 'revision'; rev: number } | { kind: 'content'; content: Partial<PolicyLayerContent> };

/** At most this many environments are analyzed for an org-layer change (the first, by server and slug). */
export const MAX_ANALYSIS_TARGETS = 25;

const EMPTY: PolicyLayerContent = { defaultEffect: 'allow', shorthand: [], cedar: null };

const scopeOf = (l: LayerRef): 'org' | 'env' => (l.scope === 'org' ? 'org' : 'env');

/**
 * Policy sets (Cedar design §12): the org set and one set per environment, each a chain of immutable revisions.
 * Publishing validates the layer (lint, strict Cedar validation per build), writes a revision, moves the set's
 * pointer, mirrors environment shorthand into `environments.policies` (read-only mirror, one release), audits the change
 * with a diff and signals `config.changed` so bundles reload.
 */
export class PoliciesService {
  private readonly validations = new Map<string, LayerValidation & { checkedAt: number }>();

  constructor(private readonly d: PoliciesDeps) {}

  /** `NEUROUTER_POLICIES`: whether the data plane evaluates policies at all. */
  get policiesOn(): boolean {
    return this.d.config.env.NEUROUTER_POLICIES === 'on';
  }

  /* ---------------------------------------------------------------- reads */

  async setOf(tenantId: string, l: LayerRef): Promise<PolicySetRow | undefined> {
    let q = this.d.db.selectFrom('policy_sets').selectAll().where('tenant_id', '=', tenantId);
    q = l.scope === 'org' ? q.where('scope', '=', 'org') : q.where('environment_id', '=', l.environmentId);
    return q.executeTakeFirst();
  }

  async revision(tenantId: string, setId: string, rev: number): Promise<PolicyRevisionRow | undefined> {
    return this.d.db.selectFrom('policy_revisions').selectAll().where('tenant_id', '=', tenantId).where('set_id', '=', setId).where('rev', '=', rev).executeTakeFirst();
  }

  async published(tenantId: string, l: LayerRef): Promise<{ set: PolicySetRow | null; revision: PolicyRevisionRow | null; content: PolicyLayerContent }> {
    const set = (await this.setOf(tenantId, l)) ?? null;
    const revision = set?.published_rev ? ((await this.revision(tenantId, set.id, set.published_rev)) ?? null) : null;
    if (revision) return { set, revision, content: contentOf(revision) };
    // an environment without a set yet: its shorthand is `environments.policies`
    if (l.scope === 'environment') {
      const e = await this.d.db.selectFrom('environments').select('policies').where('tenant_id', '=', tenantId).where('id', '=', l.environmentId).executeTakeFirst();
      return { set, revision: null, content: { ...EMPTY, shorthand: parseJsonColumn<ShorthandPolicy[]>(e?.policies) ?? [] } };
    }
    return { set, revision: null, content: EMPTY };
  }

  async revisions(tenantId: string, setId: string, opts: { beforeRev?: number; limit: number }): Promise<PolicyRevisionRow[]> {
    let q = this.d.db.selectFrom('policy_revisions').selectAll().where('tenant_id', '=', tenantId).where('set_id', '=', setId);
    if (opts.beforeRev !== undefined) q = q.where('rev', '<', opts.beforeRev);
    return q.orderBy('rev', 'desc').limit(opts.limit).execute();
  }

  /* ---------------------------------------------------------------- build targets */

  private async toolsOf(tenantId: string, buildId: string): Promise<ToolDef[]> {
    const rows = await this.d.db.selectFrom('tools').select('def').where('tenant_id', '=', tenantId).where('build_id', '=', buildId).orderBy('seq').execute();
    return rows.map((r) => parseJsonColumn<ToolDef>(r.def)!);
  }

  /** Other names the build's tools had in the server's (non-temporary) builds: `name → current name`, by stable key. */
  private async aliasesOf(tenantId: string, serverId: string, tools: readonly ToolDef[]): Promise<Record<string, string>> {
    const current = new Map(tools.filter((t) => t.key).map((t) => [t.key, t.name] as const));
    if (!current.size) return {};
    const rows = await this.d.db
      .selectFrom('tools as t')
      .innerJoin('builds as b', 'b.id', 't.build_id')
      .select(['t.name', 't.key'])
      .distinct()
      .where('t.tenant_id', '=', tenantId)
      .where('t.server_id', '=', serverId)
      .where('b.temporary', '=', 0)
      .where('t.key', 'in', [...current.keys()])
      .execute();
    const out: Record<string, string> = {};
    for (const r of rows) {
      const now = r.key ? current.get(r.key) : undefined;
      if (now && r.name !== now) out[r.name] = now;
    }
    return out;
  }

  /**
   * The builds a layer applies to: an environment's pinned build (else its server's latest); for the org layer every
   * build pinned by an active environment of an active server (§12.2).
   */
  async targets(tenantId: string, l: LayerRef, override?: { environmentId: string; buildId: string }, buildFor?: { serverId: string; buildId: string }): Promise<BuildTarget[]> {
    let q = this.d.db
      .selectFrom('environments as e')
      .innerJoin('servers as s', 's.id', 'e.server_id')
      .select(['e.id', 'e.slug', 'e.build_id', 's.id as server_id', 's.slug as server_slug', 's.latest_build_id'])
      .where('e.tenant_id', '=', tenantId)
      .where('s.tenant_id', '=', tenantId);
    q = l.scope === 'org' ? q.where('e.status', '=', 'active').where('s.status', '=', 'active') : q.where('e.id', '=', l.environmentId);
    const envs = await q.execute();
    const byBuild = new Map<string, { serverId: string; serverSlug: string; envs: string[] }>();
    for (const e of envs) {
      const buildId = override && override.environmentId === e.id ? override.buildId : buildFor && buildFor.serverId === e.server_id ? buildFor.buildId : (e.build_id ?? e.latest_build_id);
      if (!buildId) continue;
      const cur = byBuild.get(buildId) ?? { serverId: e.server_id, serverSlug: e.server_slug, envs: [] };
      cur.envs.push(e.slug);
      byBuild.set(buildId, cur);
    }
    if (!byBuild.size) return [];
    const builds = await this.d.db.selectFrom('builds').select(['id', 'hash', 'status']).where('tenant_id', '=', tenantId).where('id', 'in', [...byBuild.keys()]).execute();
    const out: BuildTarget[] = [];
    for (const b of builds) {
      if (b.status !== 'ok') continue;
      const m = byBuild.get(b.id)!;
      const tools = await this.toolsOf(tenantId, b.id);
      out.push({ serverId: m.serverId, serverSlug: m.serverSlug, buildId: b.id, buildHash: b.hash, environments: m.envs.sort(), tools, aliases: await this.aliasesOf(tenantId, m.serverId, tools) });
    }
    return out.sort((a, b) => (a.serverSlug < b.serverSlug ? -1 : a.serverSlug > b.serverSlug ? 1 : 0));
  }

  /* ---------------------------------------------------------------- validation */

  /** Validates a layer's content against the builds it applies to (cached per content and build set). */
  async validate(tenantId: string, l: LayerRef, c: PolicyLayerContent, opts: { targets?: BuildTarget[] } = {}): Promise<LayerValidation & { checkedAt: number }> {
    const targets = opts.targets ?? (await this.targets(tenantId, l));
    const key = `${tenantId}|${l.scope}|${policyContentHash(c)}|${targets.map((t) => t.buildId).join(',')}`;
    const hit = this.validations.get(key);
    if (hit) return hit;
    const v = validateLayer({ scope: scopeOf(l), defaultEffect: c.defaultEffect, shorthand: c.shorthand, cedar: c.cedar }, targets);
    const out = { ...v, checkedAt: this.d.clock.now() };
    if (this.validations.size >= 64) this.validations.delete(this.validations.keys().next().value!);
    this.validations.set(key, out);
    return out;
  }

  /** Why the content is not enforced (shown in the console and returned on publish): policies are off on this server. */
  notEnforced(c: PolicyLayerContent): string[] {
    if (this.policiesOn) return [];
    const has = c.shorthand.length > 0 || Boolean(c.cedar?.trim()) || c.defaultEffect === 'deny';
    return has ? ['Policies are off on this server (NEUROUTER_POLICIES=off): these policies are saved and validated but not enforced.'] : [];
  }

  /* ---------------------------------------------------------------- writes */

  /** 409 config_managed when the set is file-managed (neurouter.yaml) and the console may not change it. */
  assertConsoleManaged(set: Pick<PolicySetRow, 'managed_by' | 'config_path' | 'config_line'> | null, envRow?: { managed_by: string; config_path: string | null; config_line: number | null }): void {
    if (this.d.config.configMode === 'console') return;
    const row = set?.managed_by === 'file' ? set : envRow?.managed_by === 'file' ? envRow : null;
    if (!row) return;
    throw new AppError('config_managed', 'These policies are defined in neurouter.yaml; change them there', { extensions: { configPath: row.config_path ?? 'neurouter.yaml', configLine: row.config_line ?? null } });
  }

  private async environmentOf(tenantId: string, environmentId: string) {
    const e = await this.d.db.selectFrom('environments').select(['id', 'server_id', 'slug', 'managed_by', 'config_path', 'config_line']).where('tenant_id', '=', tenantId).where('id', '=', environmentId).executeTakeFirst();
    if (!e) throw AppError.notFound('Environment');
    return e;
  }

  /**
   * Publishes a new revision of a layer. Omitted fields keep the published value. 422 `policy_invalid` (with the
   * validation) when it does not validate; 409 when `basedOnRev` is stale or the set is file-managed.
   */
  async publish(tenantId: string, l: LayerRef, input: PublishInput, o: PublishOptions): Promise<PublishOutcome | PendingPublish> {
    if (o.approval && (!o.approval.approvedBy || o.approval.approvedBy === o.actorUserId)) throw AppError.forbidden('A policy change must be approved by someone other than its author');
    const env = l.scope === 'environment' ? await this.environmentOf(tenantId, l.environmentId) : null;
    const cur = await this.published(tenantId, l);
    if (!o.bypassFileGuard && !o.file) this.assertConsoleManaged(cur.set, env ?? undefined);
    const curRev = cur.set?.published_rev ?? 0;
    if (input.basedOnRev !== undefined && input.basedOnRev !== null && input.basedOnRev !== curRev) throw AppError.conflict(`The policies changed since revision ${input.basedOnRev} (now ${curRev}); reload and reapply your edits`);
    const next: PolicyLayerContent = {
      defaultEffect: l.scope === 'org' ? (input.defaultEffect ?? 'allow') : (input.defaultEffect ?? cur.content.defaultEffect),
      shorthand: input.shorthand ?? cur.content.shorthand,
      cedar: input.cedar === undefined ? cur.content.cedar : input.cedar?.trim() ? input.cedar : null,
    };
    const validation = await this.validate(tenantId, l, next, o.buildFor ? { targets: await this.targets(tenantId, l, undefined, o.buildFor) } : {});
    if (!validation.ok) {
      throw new AppError('policy_invalid', `The policies have ${errorCount(validation)} error(s)`, {
        extensions: { validation: { ...validation, checkedAt: new Date(validation.checkedAt).toISOString() } },
        fieldErrors: [
          ...validation.issues.filter((i) => i.severity === 'error').map((i) => ({ path: [i.policyId ?? 'policies'], message: i.message, code: i.code })),
          ...validation.builds.flatMap((b) => b.errors.map((i) => ({ path: [i.policyId ?? 'policies'], message: `${b.serverSlug} build ${b.buildHash.slice(0, 8)}: ${i.message}`, code: i.code }))),
        ].slice(0, 50),
      });
    }
    const hash = policyContentHash(next);
    if (cur.revision && cur.revision.hash === hash && !o.file && o.source !== 'revert') {
      return { set: cur.set!, revision: cur.revision, validation, changed: false };
    }
    if (cur.revision && cur.revision.hash === hash && o.file) {
      // config-sync with unchanged content: keep the revision, (re)mark the set as file-managed
      await this.d.db.updateTable('policy_sets').set({ managed_by: 'file', config_path: o.file.path, config_line: o.file.line }).where('tenant_id', '=', tenantId).where('id', '=', cur.set!.id).execute();
      return { set: (await this.setOf(tenantId, l))!, revision: cur.revision, validation, changed: false };
    }

    // the host's publish gate (four-eyes): config-sync and migrations are not gated; an approved change is not asked again
    const gated = this.d.publishGate && !o.file && !o.approval && (o.source === 'console' || o.source === 'api' || o.source === 'revert');
    if (gated) {
      const change: PolicyChange = {
        tenantId,
        layer: l,
        environment: env ? { slug: env.slug, serverId: env.server_id } : null,
        source: o.source as PolicyChange['source'],
        authorUserId: o.actorUserId,
        baseRev: curRev || null,
        before: cur.content,
        after: next,
        hash,
        message: input.message ?? '',
        diff: diffOf(cur.content, next),
      };
      let decision: PublishGateDecision;
      try {
        decision = await this.d.publishGate!(change);
      } catch (err) {
        throw new AppError('service_unavailable', 'The policy change could not be checked for approval; nothing was published. Try again shortly.', { cause: err, extensions: { reason: 'publish_gate_unavailable' } });
      }
      if (decision !== 'publish') {
        const pending = { id: String(decision.pending), message: decision.message ?? 'The change waits for approval; it is published once approved.', url: decision.url ?? null };
        this.d.audit.admin({
          tenantId,
          actorUserId: o.actorUserId,
          action: 'policy.publish_requested',
          targetType: 'policy_set',
          targetId: cur.set?.id ?? null,
          serverId: env?.server_id ?? null,
          before: cur.revision ? { rev: cur.revision.rev, ...summaryOf(cur.content) } : null,
          after: { pendingId: pending.id, scope: l.scope, ...(env ? { environment: env.slug } : {}), source: o.source, hash, ...summaryOf(next), diff: change.diff },
        });
        return { pending, set: cur.set, validation };
      }
    }

    const now = this.d.clock.now();
    const revisionId = newId();
    await this.d.db.transaction().execute(async (trx) => {
      let setId = cur.set?.id;
      if (!setId) {
        setId = newId();
        await trx
          .insertInto('policy_sets')
          .values({ id: setId, tenant_id: tenantId, scope: l.scope, environment_id: l.scope === 'environment' ? l.environmentId : null, published_rev: null, default_effect: 'allow', managed_by: o.file ? 'file' : 'console', config_path: o.file?.path ?? null, config_line: o.file?.line ?? null, created_at: now, updated_at: now })
          .execute();
      }
      const last = await trx.selectFrom('policy_revisions').select((eb) => eb.fn.max('rev').as('rev')).where('tenant_id', '=', tenantId).where('set_id', '=', setId).executeTakeFirst();
      const rev = Number(last?.rev ?? 0) + 1;
      await trx
        .insertInto('policy_revisions')
        .values({
          id: revisionId,
          tenant_id: tenantId,
          set_id: setId,
          rev,
          source: o.source,
          default_effect: next.defaultEffect,
          shorthand: toJsonColumn(next.shorthand),
          cedar_text: next.cedar,
          compiled: toJsonColumn(layerArtifact(scopeOf(l), next)),
          hash,
          validation: toJsonColumn({ ...validation, checkedAt: new Date(validation.checkedAt).toISOString() }),
          message: input.message ?? '',
          based_on_rev: curRev || null,
          created_by: o.actorUserId,
          created_at: now,
        })
        .execute();
      await trx
        .updateTable('policy_sets')
        .set({ published_rev: rev, default_effect: next.defaultEffect, updated_at: now, ...(o.file ? { managed_by: 'file' as const, config_path: o.file.path, config_line: o.file.line } : {}) })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', setId)
        .execute();
      // read-only mirror of the published shorthand (one release), for older binaries and readers of the column
      if (l.scope === 'environment') await trx.updateTable('environments').set({ policies: toJsonColumn(next.shorthand), updated_at: now }).where('tenant_id', '=', tenantId).where('id', '=', l.environmentId).execute();
      // the editor's draft is done once its content is published (an approved four-eyes change included)
      const draft = await trx.selectFrom('policy_drafts').selectAll().where('tenant_id', '=', tenantId).where('set_id', '=', setId).executeTakeFirst();
      if (draft && policyContentHash(draftContent(draft)) === hash) await trx.deleteFrom('policy_drafts').where('tenant_id', '=', tenantId).where('set_id', '=', setId).execute();
    });
    const set = (await this.setOf(tenantId, l))!;
    const revision = (await this.d.db.selectFrom('policy_revisions').selectAll().where('tenant_id', '=', tenantId).where('id', '=', revisionId).executeTakeFirstOrThrow());
    this.d.audit.admin({
      tenantId,
      actorUserId: o.actorUserId,
      action: o.source === 'revert' ? 'policy.revert' : 'policy.publish',
      targetType: 'policy_set',
      targetId: set.id,
      serverId: env?.server_id ?? null,
      before: cur.revision ? { rev: cur.revision.rev, ...summaryOf(cur.content) } : null,
      after: { rev: revision.rev, scope: l.scope, ...(env ? { environment: env.slug } : {}), source: o.source, ...(o.approval ? { approvedBy: o.approval.approvedBy, approvalId: o.approval.id } : {}), ...summaryOf(next), diff: diffOf(cur.content, next) },
    });
    await this.d.coord.publish(CONFIG_CHANGED, { tenantId, ...(env ? { serverId: env.server_id, environmentId: env.id } : {}) });
    return { set, revision, validation, changed: true };
  }

  /** Publishes a copy of revision `rev` (`source: revert`); it is validated again against today's builds. */
  async revert(tenantId: string, l: LayerRef, rev: number, o: { actorUserId: string | null; message?: string }): Promise<PublishOutcome | PendingPublish> {
    const set = await this.setOf(tenantId, l);
    if (!set) throw AppError.notFound('Policy set');
    const env = l.scope === 'environment' ? await this.environmentOf(tenantId, l.environmentId) : null;
    this.assertConsoleManaged(set, env ?? undefined);
    const r = await this.revision(tenantId, set.id, rev);
    if (!r) throw AppError.notFound(`Policy revision ${rev}`);
    const c = contentOf(r);
    return this.publish(tenantId, l, { ...c, message: o.message ?? `revert to v${rev}`, basedOnRev: set.published_rev }, { source: 'revert', actorUserId: o.actorUserId, bypassFileGuard: true });
  }

  /* ---------------------------------------------------------------- drafts (editor) */

  async draft(tenantId: string, l: LayerRef): Promise<{ set: PolicySetRow; draft: PolicyDraftRow } | null> {
    const set = await this.setOf(tenantId, l);
    if (!set) return null;
    const draft = await this.d.db.selectFrom('policy_drafts').selectAll().where('tenant_id', '=', tenantId).where('set_id', '=', set.id).executeTakeFirst();
    return draft ? { set, draft } : null;
  }

  /**
   * Saves the editor's draft of a layer (one per set; the set is created when the layer has none yet). Fields left out
   * keep the draft's value, else the published one. Not validated (a draft may be half-written) and never enforced.
   */
  async saveDraft(tenantId: string, l: LayerRef, input: PublishInput, o: { actorUserId: string | null }): Promise<{ set: PolicySetRow; draft: PolicyDraftRow }> {
    const env = l.scope === 'environment' ? await this.environmentOf(tenantId, l.environmentId) : null;
    const cur = await this.published(tenantId, l);
    this.assertConsoleManaged(cur.set, env ?? undefined);
    const existing = cur.set ? await this.d.db.selectFrom('policy_drafts').selectAll().where('tenant_id', '=', tenantId).where('set_id', '=', cur.set.id).executeTakeFirst() : undefined;
    const base = existing ? draftContent(existing) : cur.content;
    const content: PolicyLayerContent = {
      defaultEffect: l.scope === 'org' ? 'allow' : (input.defaultEffect ?? base.defaultEffect),
      shorthand: input.shorthand ?? base.shorthand,
      cedar: input.cedar === undefined ? base.cedar : input.cedar?.trim() ? input.cedar : null,
    };
    const basedOnRev = input.basedOnRev !== undefined && input.basedOnRev !== null ? input.basedOnRev : (existing?.based_on_rev ?? cur.set?.published_rev ?? 0);
    const now = this.d.clock.now();
    await this.d.db.transaction().execute(async (trx) => {
      let setId = cur.set?.id;
      if (!setId) {
        setId = newId();
        await trx
          .insertInto('policy_sets')
          .values({ id: setId, tenant_id: tenantId, scope: l.scope, environment_id: l.scope === 'environment' ? l.environmentId : null, published_rev: null, default_effect: 'allow', managed_by: 'console', config_path: null, config_line: null, created_at: now, updated_at: now })
          .execute();
      }
      const row = { default_effect: content.defaultEffect, shorthand: toJsonColumn(content.shorthand), cedar_text: content.cedar, based_on_rev: basedOnRev, updated_by: o.actorUserId, updated_at: now };
      await trx
        .insertInto('policy_drafts')
        .values({ set_id: setId, tenant_id: tenantId, ...row })
        .onConflict((oc) => oc.column('set_id').doUpdateSet(row))
        .execute();
    });
    return (await this.draft(tenantId, l))!;
  }

  async discardDraft(tenantId: string, l: LayerRef): Promise<void> {
    const set = await this.setOf(tenantId, l);
    if (!set) return;
    await this.d.db.deleteFrom('policy_drafts').where('tenant_id', '=', tenantId).where('set_id', '=', set.id).execute();
  }

  /* ---------------------------------------------------------------- host tools: candidates, analysis targets */

  /**
   * The content a simulation or an analysis compares with the published layer: the stored draft, an older revision, or
   * given content (fields left out: the published value). 404 when the draft or revision does not exist.
   */
  async candidate(tenantId: string, l: LayerRef, ref: CandidateRef): Promise<PolicyLayerContent> {
    const cur = await this.published(tenantId, l);
    if (ref.kind === 'draft') {
      const d = await this.draft(tenantId, l);
      if (!d) throw AppError.notFound('Policy draft');
      return draftContent(d.draft);
    }
    if (ref.kind === 'revision') {
      const r = cur.set ? await this.revision(tenantId, cur.set.id, ref.rev) : undefined;
      if (!r) throw AppError.notFound(`Policy revision ${ref.rev}`);
      return contentOf(r);
    }
    const c = ref.content;
    return {
      defaultEffect: l.scope === 'org' ? 'allow' : (c.defaultEffect ?? cur.content.defaultEffect),
      shorthand: c.shorthand ?? cur.content.shorthand,
      cedar: c.cedar === undefined ? cur.content.cedar : c.cedar?.trim() ? c.cedar : null,
    };
  }

  /** Active environments a layer applies to (an environment: itself; the org layer: every active one), by server and slug. */
  async environmentsOf(tenantId: string, l: LayerRef): Promise<Array<{ id: string; slug: string; serverId: string; serverSlug: string; buildId: string | null }>> {
    let q = this.d.db
      .selectFrom('environments as e')
      .innerJoin('servers as s', 's.id', 'e.server_id')
      .select(['e.id', 'e.slug', 'e.build_id', 's.id as server_id', 's.slug as server_slug', 's.latest_build_id'])
      .where('e.tenant_id', '=', tenantId)
      .where('s.tenant_id', '=', tenantId);
    q = l.scope === 'org' ? q.where('e.status', '=', 'active').where('s.status', '=', 'active') : q.where('e.id', '=', l.environmentId);
    const rows = await q.orderBy('s.slug').orderBy('e.slug').execute();
    return rows.map((r) => ({ id: r.id, slug: r.slug, serverId: r.server_id, serverSlug: r.server_slug, buildId: r.build_id ?? r.latest_build_id }));
  }

  /**
   * What a replay of a change needs per environment (feature `policies.simulate`): the layers in force (published org
   * and environment layers) and the layers with the candidate, as the engine combines them (`PolicyReplayer.layeredSet`),
   * plus the environment's kind and build.
   */
  async replayTargets(tenantId: string, l: LayerRef, candidate: PolicyLayerContent): Promise<PolicyReplayTarget[]> {
    const envs = await this.environmentsOf(tenantId, l);
    if (!envs.length) return [];
    const kinds = new Map((await this.d.db.selectFrom('environments').select(['id', 'kind']).where('tenant_id', '=', tenantId).where('id', 'in', envs.map((e) => e.id)).execute()).map((r) => [r.id, r.kind]));
    const org = await this.published(tenantId, { scope: 'org' });
    const out: PolicyReplayTarget[] = [];
    for (const e of envs) {
      const envPub = await this.published(tenantId, { scope: 'environment', environmentId: e.id });
      const layersOf = (orgC: PolicyLayerContent, envC: PolicyLayerContent): PolicyLayers => ({ org: { shorthand: orgC.shorthand, cedar: orgC.cedar }, env: { shorthand: envC.shorthand, cedar: envC.cedar }, defaultEffect: envC.defaultEffect });
      out.push({
        environmentId: e.id,
        slug: e.slug,
        kind: (kinds.get(e.id) ?? 'dev') as PolicyReplayTarget['kind'],
        serverId: e.serverId,
        serverSlug: e.serverSlug,
        buildId: e.buildId,
        before: layersOf(org.content, envPub.content),
        after: l.scope === 'org' ? layersOf(candidate, envPub.content) : layersOf(org.content, candidate),
      });
    }
    return out;
  }

  /** The tool definitions of a build of the organization (empty when it has none). */
  async buildTools(tenantId: string, buildId: string): Promise<ToolDef[]> {
    return this.toolsOf(tenantId, buildId);
  }

  /**
   * What a formal analysis of a change needs per environment: the whole evaluated set before and after (built-ins,
   * org layer, environment layer, default; as the engine builds it) and the Cedar schema of the environment's build.
   * Environments without a successful build are left out; an org-layer change analyzes at most `MAX_ANALYSIS_TARGETS`.
   */
  async analysisTargets(tenantId: string, l: LayerRef, candidate: PolicyLayerContent): Promise<PolicyAnalysisTarget[]> {
    const envs = (await this.environmentsOf(tenantId, l)).slice(0, MAX_ANALYSIS_TARGETS);
    const org = await this.published(tenantId, { scope: 'org' });
    const out: PolicyAnalysisTarget[] = [];
    for (const e of envs) {
      if (!e.buildId) continue;
      const b = await this.d.db.selectFrom('builds').select(['id', 'hash', 'status']).where('tenant_id', '=', tenantId).where('id', '=', e.buildId).executeTakeFirst();
      if (!b || b.status !== 'ok') continue;
      const envPub = await this.published(tenantId, { scope: 'environment', environmentId: e.id });
      const layersOf = (orgC: PolicyLayerContent, envC: PolicyLayerContent) => ({ org: { shorthand: orgC.shorthand, cedar: orgC.cedar }, env: { shorthand: envC.shorthand, cedar: envC.cedar }, defaultEffect: envC.defaultEffect });
      const beforeLayers = layersOf(org.content, envPub.content);
      const afterLayers = l.scope === 'org' ? layersOf(candidate, envPub.content) : layersOf(org.content, candidate);
      const [before, after] = withPolicyWasm((cedar) => [buildLayeredSet(cedar, beforeLayers), buildLayeredSet(cedar, afterLayers)] as const);
      const zones = [...new Set([...before.needs.zones, ...after.needs.zones])].sort();
      const derived = [...new Set([...before.derived, ...after.derived].map((d) => d.key))].sort();
      const tools = await this.toolsOf(tenantId, b.id);
      out.push({ environmentId: e.id, slug: e.slug, serverSlug: e.serverSlug, buildId: b.id, buildHash: b.hash, schema: schemaFor({ buildId: b.id, tools }, zones, derived), before: { ...before.policies }, after: { ...after.policies } });
    }
    return out;
  }

  /* ---------------------------------------------------------------- promotion gate (§6) */

  /**
   * Re-validates the published org layer and each environment's layer against a new build. Returns the errors per
   * environment id (environments without errors are left out) and records the check on the build.
   */
  async checkBuild(tenantId: string, serverId: string, buildId: string, environmentIds: readonly string[], opts: { record?: boolean } = {}): Promise<Map<string, PolicyIssue[]>> {
    const out = new Map<string, PolicyIssue[]>();
    if (!environmentIds.length) return out;
    const b = await this.d.db.selectFrom('builds').select(['id', 'hash', 'status']).where('tenant_id', '=', tenantId).where('id', '=', buildId).executeTakeFirst();
    const s = await this.d.db.selectFrom('servers').select(['slug']).where('tenant_id', '=', tenantId).where('id', '=', serverId).executeTakeFirst();
    if (!b || b.status !== 'ok' || !s) return out;
    const envs = await this.d.db.selectFrom('environments').select(['id', 'slug']).where('tenant_id', '=', tenantId).where('id', 'in', [...environmentIds]).execute();
    let tools: ToolDef[] | null = null;
    let aliases: Record<string, string> | null = null;
    const target = async (slugs: string[]): Promise<BuildTarget[]> => {
      tools ??= await this.toolsOf(tenantId, buildId);
      aliases ??= await this.aliasesOf(tenantId, serverId, tools);
      return [{ serverId, serverSlug: s.slug, buildId, buildHash: b.hash, environments: slugs, tools, aliases }];
    };
    const org = await this.published(tenantId, { scope: 'org' });
    const orgHas = org.content.shorthand.length > 0 || Boolean(org.content.cedar);
    const orgErrors = orgHas ? flatErrors(validateLayer({ scope: 'org', defaultEffect: 'allow', shorthand: org.content.shorthand, cedar: org.content.cedar }, await target(envs.map((e) => e.slug)))) : [];
    const report: Array<{ environmentId: string; slug: string; errors: PolicyIssue[] }> = [];
    for (const e of envs) {
      const p = await this.published(tenantId, { scope: 'environment', environmentId: e.id });
      const has = p.content.shorthand.length > 0 || Boolean(p.content.cedar);
      const errs = [...orgErrors, ...(has ? flatErrors(validateLayer({ scope: 'env', defaultEffect: p.content.defaultEffect, shorthand: p.content.shorthand, cedar: p.content.cedar }, await target([e.slug]))) : [])];
      if (errs.length) {
        out.set(e.id, errs);
        report.push({ environmentId: e.id, slug: e.slug, errors: errs.slice(0, 20) });
      }
    }
    if (opts.record !== false) await this.d.db.updateTable('builds').set({ policy_check: toJsonColumn({ checkedAt: new Date(this.d.clock.now()).toISOString(), environments: report }) }).where('tenant_id', '=', tenantId).where('id', '=', buildId).execute();
    return out;
  }
}

function flatErrors(v: LayerValidation): PolicyIssue[] {
  return [...v.issues.filter((i) => i.severity === 'error'), ...v.builds.flatMap((b) => b.errors)];
}

/** The content of a draft row. */
export function draftContent(r: Pick<PolicyDraftRow, 'default_effect' | 'shorthand' | 'cedar_text'>): PolicyLayerContent {
  return contentOf(r);
}

export function contentOf(r: Pick<PolicyRevisionRow, 'default_effect' | 'shorthand' | 'cedar_text'>): PolicyLayerContent {
  return { defaultEffect: r.default_effect, shorthand: parseJsonColumn<ShorthandPolicy[]>(r.shorthand) ?? [], cedar: r.cedar_text?.trim() ? r.cedar_text : null };
}

function summaryOf(c: PolicyLayerContent) {
  return { defaultEffect: c.defaultEffect, rules: c.shorthand.map((p) => p.name), cedarBytes: c.cedar ? Buffer.byteLength(c.cedar, 'utf8') : 0 };
}

/** The audit diff of a publish: shorthand rules added, removed and changed (by name), default and Cedar text changes. */
export function diffOf(a: PolicyLayerContent, b: PolicyLayerContent) {
  const before = new Map(a.shorthand.map((p) => [p.name, JSON.stringify(p)]));
  const after = new Map(b.shorthand.map((p) => [p.name, JSON.stringify(p)]));
  const added = [...after.keys()].filter((k) => !before.has(k));
  const removed = [...before.keys()].filter((k) => !after.has(k));
  const changed = [...after.keys()].filter((k) => before.has(k) && before.get(k) !== after.get(k));
  const reordered = !added.length && !removed.length && [...before.keys()].join('\n') !== [...after.keys()].join('\n');
  return {
    rules: { added, removed, changed, ...(reordered ? { reordered: true } : {}) },
    ...(a.defaultEffect !== b.defaultEffect ? { defaultEffect: { from: a.defaultEffect, to: b.defaultEffect } } : {}),
    ...((a.cedar ?? '') !== (b.cedar ?? '') ? { cedar: { from: clip(a.cedar ?? ''), to: clip(b.cedar ?? '') } } : {}),
  };
}

/** Cedar text in the audit diff, capped (the revision keeps the whole text). */
function clip(t: string): string {
  return t.length > AUDIT_CEDAR_CHARS ? `${t.slice(0, AUDIT_CEDAR_CHARS)}\n… (${t.length - AUDIT_CEDAR_CHARS} more characters in the revision)` : t;
}
const AUDIT_CEDAR_CHARS = 16_384;
