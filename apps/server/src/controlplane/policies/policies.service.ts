import type { Kysely, Selectable } from 'kysely';
import type { ToolDef } from '@neurouter/shared';
import type { ShorthandPolicy } from '@neurouter/shared/policy';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { Config } from '../../kernel/config/load.js';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { MainDB, PolicyRevisionsTable, PolicySetsTable } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import { layerArtifact, policyContentHash, type PolicyLayerContent } from '../../kernel/policy/content.js';
import { legacyCanEnforce, type PolicyIssue } from '../../kernel/policy/native.js';
import { errorCount, validateLayer, type BuildTarget, type LayerValidation } from '../../kernel/policy/validate.js';
import { CONFIG_CHANGED } from '../../kernel/runtime-config.js';

export type PolicySetRow = Selectable<PolicySetsTable>;
export type PolicyRevisionRow = Selectable<PolicyRevisionsTable>;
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
}

export interface PublishOutcome {
  set: PolicySetRow;
  revision: PolicyRevisionRow;
  validation: LayerValidation & { checkedAt: number };
  /** False when the content equals the published revision (nothing was written). */
  changed: boolean;
}

export interface PoliciesDeps {
  db: Kysely<MainDB>;
  clock: Clock;
  coord: CoordinationStore;
  audit: AuditRecorder;
  config: Config;
}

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

  get cedarAuthoring(): boolean {
    return this.d.config.env.NEUROUTER_CEDAR_AUTHORING;
  }

  get engineMode(): 'legacy' | 'shadow' | 'cedar' {
    return this.d.config.env.NEUROUTER_POLICY_ENGINE;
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

  /**
   * The builds a layer applies to: an environment's pinned build (else its server's latest); for the org layer every
   * build pinned by an active environment of an active server (§12.2).
   */
  async targets(tenantId: string, l: LayerRef, override?: { environmentId: string; buildId: string }): Promise<BuildTarget[]> {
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
      const buildId = override && override.environmentId === e.id ? override.buildId : (e.build_id ?? e.latest_build_id);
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
      out.push({ serverId: m.serverId, serverSlug: m.serverSlug, buildId: b.id, buildHash: b.hash, environments: m.envs.sort(), tools: await this.toolsOf(tenantId, b.id) });
    }
    return out.sort((a, b) => (a.serverSlug < b.serverSlug ? -1 : a.serverSlug > b.serverSlug ? 1 : 0));
  }

  /* ---------------------------------------------------------------- validation */

  /** Feature gate (`features.cedarAuthoring`): what this layer may hold when Cedar authoring is off. */
  authoringIssues(l: LayerRef, c: PolicyLayerContent): PolicyIssue[] {
    if (this.cedarAuthoring) return [];
    const out: PolicyIssue[] = [];
    const off = (what: string): PolicyIssue => ({ severity: 'error', code: 'cedar_authoring_disabled', message: `${what} needs Cedar authoring, which is off on this server (NEUROUTER_CEDAR_AUTHORING)`, policyId: null });
    if (l.scope === 'org' && (c.shorthand.length || c.cedar?.trim())) out.push(off('The organization policy layer'));
    if (c.cedar?.trim()) out.push(off('Native Cedar policies'));
    if (c.defaultEffect === 'deny') out.push(off('defaultEffect: deny'));
    return out;
  }

  /** Validates a layer's content against the builds it applies to (cached per content and build set). */
  async validate(tenantId: string, l: LayerRef, c: PolicyLayerContent, opts: { targets?: BuildTarget[] } = {}): Promise<LayerValidation & { checkedAt: number }> {
    const targets = opts.targets ?? (await this.targets(tenantId, l));
    const key = `${tenantId}|${l.scope}|${policyContentHash(c)}|${targets.map((t) => t.buildId).join(',')}|${this.cedarAuthoring}`;
    const hit = this.validations.get(key);
    if (hit) return hit;
    const v = validateLayer({ scope: scopeOf(l), defaultEffect: c.defaultEffect, shorthand: c.shorthand, cedar: c.cedar }, targets);
    v.issues.unshift(...this.authoringIssues(l, c));
    if (v.issues.some((i) => i.severity === 'error')) v.ok = false;
    const out = { ...v, checkedAt: this.d.clock.now() };
    if (this.validations.size >= 64) this.validations.delete(this.validations.keys().next().value!);
    this.validations.set(key, out);
    return out;
  }

  /** Parts of the content the server's engine does not enforce (shown in the console and returned on publish). */
  notEnforced(c: PolicyLayerContent): string[] {
    if (this.engineMode === 'cedar') return [];
    const out: string[] = [];
    if (c.cedar?.trim()) out.push(`Native Cedar policies are not enforced with NEUROUTER_POLICY_ENGINE=${this.engineMode} (only cedar enforces them); shorthand rules are.`);
    if (c.defaultEffect === 'deny') out.push(`defaultEffect: deny is not enforced with NEUROUTER_POLICY_ENGINE=${this.engineMode}: calls no policy decides are allowed.`);
    return out;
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
  async publish(tenantId: string, l: LayerRef, input: PublishInput, o: PublishOptions): Promise<PublishOutcome> {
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
    const validation = await this.validate(tenantId, l, next);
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
      after: { rev: revision.rev, scope: l.scope, ...(env ? { environment: env.slug } : {}), source: o.source, ...summaryOf(next), diff: diffOf(cur.content, next) },
    });
    await this.d.coord.publish(CONFIG_CHANGED, { tenantId, ...(env ? { serverId: env.server_id, environmentId: env.id } : {}) });
    return { set, revision, validation, changed: true };
  }

  /** Publishes a copy of revision `rev` (`source: revert`); it is validated again against today's builds. */
  async revert(tenantId: string, l: LayerRef, rev: number, o: { actorUserId: string | null; message?: string }): Promise<PublishOutcome> {
    const set = await this.setOf(tenantId, l);
    if (!set) throw AppError.notFound('Policy set');
    const env = l.scope === 'environment' ? await this.environmentOf(tenantId, l.environmentId) : null;
    this.assertConsoleManaged(set, env ?? undefined);
    const r = await this.revision(tenantId, set.id, rev);
    if (!r) throw AppError.notFound(`Policy revision ${rev}`);
    const c = contentOf(r);
    return this.publish(tenantId, l, { ...c, message: o.message ?? `revert to v${rev}`, basedOnRev: set.published_rev }, { source: 'revert', actorUserId: o.actorUserId, bypassFileGuard: true });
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
    const target = async (slugs: string[]): Promise<BuildTarget[]> => [{ serverId, serverSlug: s.slug, buildId, buildHash: b.hash, environments: slugs, tools: (tools ??= await this.toolsOf(tenantId, buildId)) }];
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

  /** Whether the layers of an environment are fully enforced by the current engine. */
  enforcedByEngine(org: PolicyLayerContent, env: PolicyLayerContent): boolean {
    if (this.engineMode === 'cedar') return true;
    return legacyCanEnforce({ org: { shorthand: org.shorthand, cedar: org.cedar }, env: { shorthand: env.shorthand, cedar: env.cedar }, defaultEffect: env.defaultEffect });
  }
}

function flatErrors(v: LayerValidation): PolicyIssue[] {
  return [...v.issues.filter((i) => i.severity === 'error'), ...v.builds.flatMap((b) => b.errors)];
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
