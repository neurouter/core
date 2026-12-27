import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { Kysely, Selectable } from 'kysely';
import { COMPILER_VERSION, detectSpec, specFormatOf, type CompileResult } from '@neurouter/compiler';
import { DEFAULT_OPS_TOGGLES, type OpsToolToggles, type OverlaySource, type SpecFormat } from '@neurouter/shared';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { EnvironmentsTable, MainDB, ServersTable } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { sha256Hex } from '../../kernel/lib/crypto.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import { CONFIG_CHANGED, type ExposureConfig } from '../../kernel/runtime-config.js';
import { compileJobOf, contentHash, type BuildOutcome, type BuildsService, type PackedCompile } from './builds.service.js';
import { compileRunner, unpackBuild, type BuildInfo } from './compile-runner.js';

export type ServerRowDb = Selectable<ServersTable>;
export type EnvironmentRowDb = Selectable<EnvironmentsTable>;

export interface SpecInput {
  bytes: Uint8Array;
  sourceUrl: string | null;
  contentType?: string | null;
  formatHint?: 'openapi' | 'graphql-sdl' | 'graphql-introspection' | SpecFormat;
}

export interface ServerCreateInput {
  tenantId: string;
  slug: string;
  name: string;
  description?: string;
  spec: SpecInput;
  specSource: Record<string, unknown>;
  exposure?: Partial<ExposureConfig>;
  opsTools?: Partial<OpsToolToggles>;
  publicReport?: boolean;
  managedBy?: 'file' | 'console';
  config?: { path: string; line: number } | null;
  overlay?: { yaml: string; source: OverlaySource; message: string } | null;
  overlayPath?: string | null;
  createdBy: string | null;
  /** The compile of exactly this server's first build, so the spec is not compiled again. */
  compiled?: CompileResult;
  /** The same as a build pack, renamed for the server's namespace as it is stored (Finish from the wizard's preview, N-8). */
  packed?: PackedCompile;
  /** Called with the compile before anything is stored (the API's 422 on spec errors). */
  check?: (r: Pick<CompileResult, 'diagnostics'>) => void;
}

export const SLUG_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

/** Format detection (§8.2 step 1); Swagger 2.0 is stored as `openapi-3.0` and converted by every compile. */
export function detectFormat(bytes: Uint8Array, hint?: SpecInput['formatHint']): SpecFormat {
  return specFormatOf(detectSpec(bytes, hint === 'openapi' ? undefined : (hint as never))) ?? 'openapi-3.1';
}

/**
 * Servers, spec revisions and overlay revisions (§7.2 `0002_servers`, §14.4–14.6). Every server
 * gets the built-in `mock` environment (A42) unless one named `mock` is declared.
 */
export class ServersService {
  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly clock: Clock,
    private readonly coord: CoordinationStore,
    private readonly builds: BuildsService,
    private readonly audit: AuditRecorder,
    /** Agent contract written to servers created without one (contract-v2 D4: new servers get v2; existing rows keep v1). */
    private readonly newServerContract: 1 | 2 = 2,
  ) {}

  async bySlug(tenantId: string, slug: string): Promise<ServerRowDb | undefined> {
    return this.db.selectFrom('servers').selectAll().where('tenant_id', '=', tenantId).where('slug', '=', slug).executeTakeFirst();
  }

  async get(tenantId: string, id: string): Promise<ServerRowDb> {
    const s = await this.db.selectFrom('servers').selectAll().where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
    if (!s) throw AppError.notFound('Server');
    return s;
  }

  async create(input: ServerCreateInput): Promise<{ server: ServerRowDb; build: BuildOutcome }> {
    if (!SLUG_RE.test(input.slug)) throw AppError.validation('Invalid slug', [{ path: ['slug'], message: 'Use 3–40 lower-case letters, digits and dashes, starting with a letter', code: 'invalid_slug' }]);
    if (await this.bySlug(input.tenantId, input.slug)) throw AppError.conflict(`A server named "${input.slug}" already exists`);
    const format = detectFormat(input.spec.bytes, input.spec.formatHint);
    const exposure = { mode: 'auto', discovery: 'auto', pinned: [], contract: this.newServerContract, ...(input.exposure ?? {}) };
    // compile once, before anything is stored (off the main thread for a large spec; R-04)
    // N-9: a compile process's result stays packed; the build is made from its build pack
    let compiled: CompileResult | null = input.compiled ?? null;
    let packed: PackedCompile | null = input.packed ?? null;
    if (!compiled && !packed) {
      const job = compileJobOf({ slug: input.slug, spec_source: toJsonColumn(input.specSource), exposure: toJsonColumn(exposure) }, { bytes: input.spec.bytes, format }, input.overlay?.yaml ?? null);
      const c = await compileRunner.compilePacked(job);
      if (c.result) compiled = c.result;
      else packed = { pack: await unpackBuild(c.build), namespace: job.input.namespace };
    }
    input.check?.(compiled ?? packed!.pack);
    const now = this.clock.now();
    const id = newId();
    await this.db
      .insertInto('servers')
      .values({
        id,
        tenant_id: input.tenantId,
        slug: input.slug,
        name: input.name,
        description: input.description ?? '',
        kind: format === 'mcp-tools' ? 'mcp' : format.startsWith('graphql') ? 'graphql' : 'openapi',
        spec_source: toJsonColumn(input.specSource),
        exposure: toJsonColumn(exposure),
        ops_tools: toJsonColumn({ ...DEFAULT_OPS_TOGGLES, ...(input.opsTools ?? {}) }),
        public_report: input.publicReport ? 1 : 0,
        overlay_path: input.overlayPath ?? null,
        status: 'active',
        managed_by: input.managedBy ?? 'console',
        config_path: input.config?.path ?? null,
        config_line: input.config?.line ?? null,
        created_by: input.createdBy,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await this.ensureMockEnv(input.tenantId, id);
    const rev = await this.insertSpecRevision(input.tenantId, id, input.spec, format, input.createdBy, null);
    let overlayRevId: string | null = null;
    if (input.overlay) overlayRevId = await this.insertOverlayRevision(input.tenantId, id, input.overlay.yaml, input.overlay.source, input.overlay.message, input.createdBy, null);
    const build = await this.builds.build(id, rev.id, overlayRevId, { overlayYaml: input.overlay?.yaml ?? null, ...(compiled ? { result: compiled } : { packed: packed! }) });
    await this.db.updateTable('servers').where('tenant_id', '=', input.tenantId).set({ current_spec_revision_id: rev.id, published_overlay_revision_id: overlayRevId }).where('id', '=', id).execute();
    await this.db.updateTable('spec_revisions').where('tenant_id', '=', input.tenantId).set({ title: build.info.title, api_version: build.info.apiVersion, operation_count: build.info.operationCount }).where('id', '=', rev.id).execute();
    this.audit.admin({ tenantId: input.tenantId, actorUserId: input.createdBy, action: 'server.create', targetType: 'server', targetId: id, serverId: id, after: { slug: input.slug, name: input.name, managedBy: input.managedBy ?? 'console' } });
    return { server: await this.get(input.tenantId, id), build };
  }

  async ensureMockEnv(tenantId: string, serverId: string): Promise<void> {
    const has = await this.db.selectFrom('environments').where('tenant_id', '=', tenantId).select('id').where('server_id', '=', serverId).where('slug', '=', 'mock').executeTakeFirst();
    if (has) return;
    const now = this.clock.now();
    await this.db
      .insertInto('environments')
      .values({ id: newId(), tenant_id: tenantId, server_id: serverId, slug: 'mock', name: 'Mock', kind: 'dev', base_url: 'mock:', writes: toJsonColumn({ enabled: true, tools: null, confirm: 'none' }), code_mode: 1, builtin: 1, status: 'active', managed_by: 'console', created_at: now, updated_at: now })
      .execute();
  }

  private async insertSpecRevision(tenantId: string, serverId: string, spec: SpecInput, format: SpecFormat, createdBy: string | null, summary: unknown): Promise<{ id: string; rev: number }> {
    const last = await this.db.selectFrom('spec_revisions').where('tenant_id', '=', tenantId).select((eb) => eb.fn.max('rev').as('m')).where('server_id', '=', serverId).executeTakeFirst();
    const rev = Number(last?.m ?? 0) + 1;
    const id = newId();
    await this.db
      .insertInto('spec_revisions')
      .values({ id, tenant_id: tenantId, server_id: serverId, rev, format, source_url: spec.sourceUrl, content_type: spec.contentType ?? null, content_hash: contentHash(spec.bytes), content: await gzipBytes(spec.bytes), content_bytes: spec.bytes.byteLength, summary: toJsonColumn(summary ?? {}), created_by: createdBy, created_at: this.clock.now() })
      .execute();
    return { id, rev };
  }

  /**
   * A new revision that is the published one at once, if the published revision is still `expected`: the server row is
   * updated first (Postgres holds its row lock until commit, so a concurrent claim waits and then finds it changed),
   * then the revision is numbered and inserted in the same transaction.
   */
  private async claimOverlayRevision(tenantId: string, serverId: string, yaml: string, source: OverlaySource, message: string, createdBy: string | null, basedOnRev: number | null, expected: string | null): Promise<string> {
    const id = newId();
    const now = this.clock.now();
    return this.db.transaction().execute(async (trx) => {
      const claim = await trx
        .updateTable('servers')
        .set({ published_overlay_revision_id: id, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', serverId)
        .where((eb) => (expected === null ? eb('published_overlay_revision_id', 'is', null) : eb('published_overlay_revision_id', '=', expected)))
        .executeTakeFirst();
      if (Number(claim.numUpdatedRows) !== 1) throw new AppError('overlay_conflict', 'The overlay was published by someone else while this publish ran; review the published change and publish again');
      const last = await trx.selectFrom('overlay_revisions').where('tenant_id', '=', tenantId).select((eb) => eb.fn.max('rev').as('m')).where('server_id', '=', serverId).executeTakeFirst();
      const rev = Number(last?.m ?? 0) + 1;
      await trx.insertInto('overlay_revisions').values({ id, tenant_id: tenantId, server_id: serverId, rev, yaml, hash: sha256Hex(yaml), message: message.slice(0, 500), source, based_on_rev: basedOnRev, created_by: createdBy, created_at: now }).execute();
      return id;
    });
  }

  async insertOverlayRevision(tenantId: string, serverId: string, yaml: string, source: OverlaySource, message: string, createdBy: string | null, basedOnRev: number | null): Promise<string> {
    const last = await this.db.selectFrom('overlay_revisions').where('tenant_id', '=', tenantId).select((eb) => eb.fn.max('rev').as('m')).where('server_id', '=', serverId).executeTakeFirst();
    const rev = Number(last?.m ?? 0) + 1;
    const id = newId();
    await this.db.insertInto('overlay_revisions').values({ id, tenant_id: tenantId, server_id: serverId, rev, yaml, hash: sha256Hex(yaml), message: message.slice(0, 500), source, based_on_rev: basedOnRev, created_by: createdBy, created_at: this.clock.now() }).execute();
    return id;
  }

  /**
   * New spec bytes (re-import / refresh): same hash → unchanged (rebuilt when its build is from another compiler
   * version, R-05); else new revision + build + summary. The new spec is compiled once, with the published
   * overlay, before anything is stored; `check` sees that compile first (the API's 422 on spec errors).
   */
  async reimport(tenantId: string, serverId: string, spec: SpecInput, createdBy: string | null, opts: { check?: (r: Pick<CompileResult, 'diagnostics'>) => void } = {}): Promise<{ revisionId: string; build: BuildOutcome | null; unchanged: boolean; summary: unknown }> {
    const s = await this.get(tenantId, serverId);
    const hash = contentHash(spec.bytes);
    if (s.current_spec_revision_id) {
      const cur = await this.db.selectFrom('spec_revisions').where('tenant_id', '=', tenantId).select(['content_hash']).where('id', '=', s.current_spec_revision_id).executeTakeFirst();
      if (cur?.content_hash === hash) {
        const latest = s.latest_build_id ? await this.db.selectFrom('builds').where('tenant_id', '=', tenantId).select('compiler_version').where('id', '=', s.latest_build_id).executeTakeFirst() : null;
        const build = !latest || latest.compiler_version !== COMPILER_VERSION ? await this.builds.rebuild(serverId) : null;
        if (build) this.audit.admin({ tenantId, actorUserId: createdBy, action: 'server.rebuild', targetType: 'server', targetId: serverId, serverId, after: { build: build.build.id, compilerVersion: COMPILER_VERSION, reason: 'reimport_unchanged' } });
        return { revisionId: s.current_spec_revision_id, build, unchanged: true, summary: { added: [], removed: [], changed: [], orphanedOverlayKeys: [] } };
      }
    }
    const format = detectFormat(spec.bytes, spec.formatHint);
    const yaml = await this.builds.overlayYaml(s.published_overlay_revision_id);
    // N-9: the new spec compiles to a build pack, never a whole result on this thread
    const packed = await this.builds.compilePack(serverId, yaml, undefined, { bytes: spec.bytes, format });
    opts.check?.(packed.pack);
    const rev = await this.insertSpecRevision(tenantId, serverId, spec, format, createdBy, null);
    const prevBuild = s.latest_build_id;
    const build = await this.builds.build(serverId, rev.id, s.published_overlay_revision_id, { overlayYaml: yaml, packed });
    const overlayKeys = await this.overlayKeys(s.published_overlay_revision_id);
    const summary = await this.builds.summaryVs(prevBuild, packed, overlayKeys);
    await this.db.updateTable('spec_revisions').where('tenant_id', '=', tenantId).set({ summary: toJsonColumn(summary), title: build.info.title, api_version: build.info.apiVersion, operation_count: build.info.operationCount }).where('id', '=', rev.id).execute();
    if (build.build.status === 'ok') await this.db.updateTable('servers').where('tenant_id', '=', tenantId).set({ current_spec_revision_id: rev.id, updated_at: this.clock.now() }).where('id', '=', serverId).execute();
    this.audit.admin({ tenantId, actorUserId: createdBy, action: 'spec.reimport', targetType: 'server', targetId: serverId, serverId, after: { rev: rev.rev, build: build.build.id } });
    return { revisionId: rev.id, build, unchanged: false, summary };
  }

  async overlayKeys(overlayRevisionId: string | null): Promise<string[]> {
    const yaml = await this.builds.overlayYaml(overlayRevisionId);
    if (!yaml) return [];
    const { parseOverlay } = await import('@neurouter/compiler');
    const p = parseOverlay(yaml);
    return Object.keys((p.overlay as { tools?: Record<string, unknown> } | null)?.tools ?? {});
  }

  /** Publishes overlay YAML as a new revision and builds it (§14.6 publish / revert / file). */
  /**
   * `expectedPublished`: the published revision id the change is based on (null: none yet). When given, the revision is
   * claimed atomically: it becomes the published one only if that is still `expectedPublished` (409 `overlay_conflict`
   * otherwise), so two publishes based on the same revision, on any replicas, never both go live.
   */
  async publishOverlay(tenantId: string, serverId: string, yaml: string, opts: { message: string; source: OverlaySource; createdBy: string | null; basedOnRev: number | null; pinTo?: string[]; expectedPublished?: string | null }): Promise<{ revisionId: string; build: BuildOutcome; result: BuildInfo }> {
    const s = await this.get(tenantId, serverId);
    if (!s.current_spec_revision_id) throw AppError.conflict('Server has no spec');
    // compile first: a failing overlay never becomes a revision
    // N-9: the build pack of the compile (the one that validated the draft when it is kept), never a whole result
    const packed = await this.builds.compilePack(serverId, yaml);
    const result = packed.pack;
    if (!result.ok) throw new AppError('build_failed', 'The overlay does not compile', { extensions: { diagnostics: result.diagnostics.filter((d) => d.severity === 'error') } });
    const claimed = opts.expectedPublished !== undefined;
    const revisionId = claimed ? await this.claimOverlayRevision(tenantId, serverId, yaml, opts.source, opts.message, opts.createdBy, opts.basedOnRev, opts.expectedPublished ?? null) : await this.insertOverlayRevision(tenantId, serverId, yaml, opts.source, opts.message, opts.createdBy, opts.basedOnRev);
    let build: BuildOutcome;
    try {
      build = await this.builds.build(serverId, s.current_spec_revision_id, revisionId, { overlayYaml: yaml, packed });
    } catch (err) {
      // the claimed revision never got a build: the previous one is the published one again
      if (claimed) await this.db.updateTable('servers').where('tenant_id', '=', tenantId).set({ published_overlay_revision_id: opts.expectedPublished ?? null }).where('id', '=', serverId).where('published_overlay_revision_id', '=', revisionId).execute();
      throw err;
    }
    await this.db.updateTable('servers').where('tenant_id', '=', tenantId).set({ published_overlay_revision_id: revisionId, updated_at: this.clock.now() }).where('id', '=', serverId).execute();
    if (opts.pinTo?.length) for (const envId of opts.pinTo) await this.builds.pin(envId, build.build.id);
    // the build's promotion (and each pin) signalled config.changed already: replicas reload once, clients hear once
    if (!build.promoted) await this.coord.publish(CONFIG_CHANGED, { serverId });
    return { revisionId, build, result };
  }

  async environments(serverId: string): Promise<EnvironmentRowDb[]> {
    // tenant-scope: child-of-scoped (server id from a tenant-scoped guard)
    return this.db.selectFrom('environments').selectAll().where('server_id', '=', serverId).orderBy('created_at').execute();
  }

  opsTools(s: ServerRowDb): OpsToolToggles {
    return { ...DEFAULT_OPS_TOGGLES, ...(parseJsonColumn<Partial<OpsToolToggles>>(s.ops_tools) ?? {}) };
  }
}

const gzipAsync = promisify(gzip);

/** A spec revision's stored bytes, gzipped on the libuv pool (Stripe's 8 MB spec: ~80 ms of request thread before; N-8). */
function gzipBytes(b: Uint8Array): Promise<Buffer> {
  return gzipAsync(Buffer.from(b));
}
