import { promisify } from 'node:util';
import { gunzipSync, gzip, gzipSync } from 'node:zlib';
import type { Kysely, Selectable } from 'kysely';
import { buildHash, COMPILER_VERSION, diffSpecs, stubsInNamespace, toolInNamespace, withoutSuspicious, type CompileResult } from '@neurouter/compiler';
import type { Diagnostic, SpecFormat, ToolDef } from '@neurouter/shared';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { BuildsTable, MainDB } from '../../kernel/db/schema.js';
import { indexBuildTools, unindexBuildTools } from '../../kernel/db/tools-fts.js';
import type { Dialect } from '../../kernel/db/url.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { sha256Hex } from '../../kernel/lib/crypto.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import { CONFIG_CHANGED } from '../../kernel/runtime-config.js';
import { AppError } from '../../kernel/lib/errors.js';
import { serverCompiles, summarize, type CompileKeyInput, type CompileSummary } from './compile-cache.js';
import { buildInfo, compileRunner, unpackBuild, type BuildInfo, type BuildPack, type CompileJob } from './compile-runner.js';

export type BuildRow = Selectable<BuildsTable>;

export interface BuildOutcome {
  build: BuildRow;
  /** the compile, when the build was made from one (not from a `BuildPack`) */
  result?: CompileResult;
  /** what the build records of its compile (title, counts, diagnostics, …) */
  info: BuildInfo;
  created: boolean;
  /** The build was promoted (latest build, environments moved; `config.changed` sent). */
  promoted?: boolean;
}

/** A compile kept as a `BuildPack` (N-8), and the namespace its build is for (the server's slug). */
export interface PackedCompile {
  pack: BuildPack;
  namespace: string;
}

/** Tools inserted per statement; the request thread yields between statements. */
const TOOL_ROWS_PER_INSERT = 25;

/** Text indexed for search beyond name/title/description: Python signature, params, example titles (§9.4). */
/**
 * Whether the tool's upstream text was flagged as instructions to the model (an MCP tool with lint
 * `description_suspicious`): its flagged sentences stay out of the search index (docs/mcp-upstreams.md, "Security").
 */
function flagged(t: ToolDef): boolean {
  return t.binding.type === 'mcp' && !!t.binding.upstream?.suspicious?.length;
}

/** The description the search index gets (the `tools.description` column feeds only search; agents read `def`). */
export function searchDescription(t: ToolDef): string {
  return flagged(t) ? withoutSuspicious(t.description) : t.description;
}

export function searchText(t: ToolDef): string {
  const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
  const clean = flagged(t) ? withoutSuspicious : (x: string) => x;
  const params = Object.entries(props)
    .map(([k, v]) => `${k} ${typeof v?.description === 'string' ? clean(v.description).slice(0, 120) : ''}`)
    .join(' ');
  const ex = t.examples.map((e) => e.title ?? '').join(' ');
  return `${t.pySignature} ${params} ${ex} ${t.tags.join(' ')}`.slice(0, 4000);
}

export function gz(v: unknown): Buffer {
  return gzipSync(Buffer.from(JSON.stringify(v), 'utf8'));
}

const gzipAsync = promisify(gzip);

/** `gz` compressed on the libuv pool: a large spec's mock model takes ~0.5 s to compress (R-04: not on the request thread). */
export async function gzOff(v: unknown): Promise<Buffer> {
  return gzipAsync(Buffer.from(JSON.stringify(v), 'utf8'));
}

export function gunz<T>(b: Buffer | null | undefined): T | null {
  return b ? (JSON.parse(gunzipSync(b).toString('utf8')) as T) : null;
}

/** The compile of a server row's spec + overlay: what every build of it compiles (namespace from the slug). */
export function compileJobOf(s: { slug: string; spec_source: unknown; exposure: unknown }, spec: { bytes: Uint8Array; format: SpecFormat }, overlayYaml: string | null): CompileJob {
  const src = parseJsonColumn<{ graphql?: { selectionDepth?: number; endpointPath?: string }; mcp?: { annotationTrust?: 'verify' | 'trust' | 'ignore' } }>(s.spec_source) ?? {};
  const exposure = parseJsonColumn<{ discovery?: 'auto' | 'full' | 'search'; pinned?: string[] }>(s.exposure) ?? {};
  return {
    input: {
      spec: { bytes: spec.bytes, format: spec.format, ...(src.graphql ? { graphql: src.graphql } : {}), ...(src.mcp?.annotationTrust ? { mcp: { annotationTrust: src.mcp.annotationTrust } } : {}) },
      ...(overlayYaml ? { overlay: overlayYaml } : {}),
      namespace: s.slug.replace(/-/g, '_'),
      options: { ...(exposure.discovery ? { discovery: exposure.discovery } : {}), ...(exposure.pinned ? { pinned: exposure.pinned } : {}) },
    },
  };
}

/** The cache key of a compile job (`CompileCache`). */
export function compileKeyOf(job: CompileJob): CompileKeyInput {
  const i = job.input;
  return { bytes: i.spec.bytes, format: i.spec.format, graphql: i.spec.graphql, overlay: i.overlay, namespace: i.namespace, discovery: i.options?.discovery, pinned: i.options?.pinned, annotationTrust: i.spec.mcp?.annotationTrust };
}

/**
 * 422 spec_invalid / spec_unsupported when the compile has errors (before anything is stored). `specOnly`: ignore
 * errors the overlay causes (a re-import keeps the published overlay; its problems show on the build).
 */
export function assertCompiles(r: Pick<CompileResult, 'diagnostics'>, opts: { specOnly?: boolean } = {}): void {
  const errors = r.diagnostics.filter((d) => d.severity === 'error' && !(opts.specOnly && (d.overlayPath || d.code.startsWith('overlay'))));
  if (!errors.length) return;
  const unsupported = errors.find((d) => d.code === 'spec_unsupported');
  throw new AppError(unsupported ? 'spec_unsupported' : 'spec_invalid', unsupported?.message ?? `The spec has ${errors.length} error(s)`, { extensions: { diagnostics: errors.slice(0, 50) } });
}

/**
 * Builds (§7.2, §8): compile(spec revision + overlay revision) once per hash, store tools (+ FTS),
 * stubs and the mock model; pin to dev/qa (and mock) environments, prod only with autoPromote (A3).
 */
export class BuildsService {
  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly dialect: Dialect,
    private readonly clock: Clock,
    private readonly coord: CoordinationStore,
    private readonly opts: {
      onBuild?: (buildId: string) => void;
      /**
       * Search vectors for a new build's tools (L5), awaited before environments move to it: unchanged tools take
       * their previous vector, the few changed ones are embedded. Never fails the build.
       */
      indexBuild?: (buildId: string) => Promise<unknown>;
      /**
       * Promotion gate (Cedar design §6): the environments (of those about to follow the new build) whose published
       * policies fail validation against it. They keep their current build; the check is recorded on the build.
       */
      policyGate?: (serverId: string, buildId: string, environmentIds: string[]) => Promise<Set<string>>;
      /**
       * MCP upstreams (docs/mcp-upstreams.md, "Changes"): the environments that hold a new build for review (a tool
       * added on prod, a raised risk, a changed schema). They keep their build until an administrator accepts it.
       */
      upstreamGate?: (serverId: string, buildId: string, environmentIds: string[]) => Promise<Set<string>>;
    } = {},
  ) {}

  async specBytes(specRevisionId: string): Promise<{ bytes: Buffer; format: SpecFormat; hash: string }> {
    // tenant-scope: child-of-scoped (ids from a tenant-scoped server and its revisions)
    const r = await this.db.selectFrom('spec_revisions').select(['content', 'format', 'content_hash']).where('id', '=', specRevisionId).executeTakeFirstOrThrow();
    return { bytes: gunzipSync(r.content), format: r.format, hash: r.content_hash };
  }

  /**
   * Pure compile (no writes): overlay validation and publish, suggestion validation, rebuilds. Runs through the
   * process's compile runner (R-04): a large spec compiles off the main thread, one at a time, with a capped heap.
   * `spec`: other bytes than the revision's (a re-import checks the new spec with the server's overlay).
   */
  async compileWith(serverId: string, overlayYaml: string | null, specRevisionId?: string, spec?: { bytes: Uint8Array; format: SpecFormat }): Promise<CompileResult> {
    const job = await this.compileJob(serverId, overlayYaml, specRevisionId, spec);
    // new spec bytes (a re-import): its caller compiles them once and builds from that result
    if (spec) return (await compileRunner.compile(job)).result;
    // N-2: the compile that validated an overlay draft is the one its publish builds from
    return serverCompiles.getOrCompile(compileKeyOf(job), () => compileRunner.compile(job));
  }

  /**
   * The compile a build stores, as its `BuildPack` (N-9): rebuilds (the compiler-upgrade sweep, a requested rebuild),
   * publish and re-import build from it, so the request thread never rebuilds the whole result (a large spec's
   * deserialize stalled the event loop for over a second). The kept compile of the same input when there is one.
   * `spec`: other bytes than the revision's (a re-import), compiled once and not kept.
   */
  async compilePack(serverId: string, overlayYaml: string | null, specRevisionId?: string, spec?: { bytes: Uint8Array; format: SpecFormat }): Promise<PackedCompile> {
    const job = await this.compileJob(serverId, overlayYaml, specRevisionId, spec);
    const buf = spec ? (await compileRunner.compilePacked(job)).build : await serverCompiles.getOrCompileBuild(compileKeyOf(job), () => compileRunner.compilePacked(job));
    return { pack: await unpackBuild(buf), namespace: job.input.namespace };
  }

  /**
   * The validation of an overlay on the server's current spec (the Overlay page): from the compile of the same
   * input when one is kept (no result is unpacked), else one compile, kept for the publish that follows (N-2).
   */
  async validateOverlay(serverId: string, overlayYaml: string): Promise<CompileSummary> {
    const job = await this.compileJob(serverId, overlayYaml);
    const key = compileKeyOf(job);
    return serverCompiles.summary(key) ?? summarize(await serverCompiles.getOrCompile(key, () => compileRunner.compile(job)));
  }

  /** The compile a build of the server runs: its spec, the overlay, its namespace and exposure options. */
  async compileJob(serverId: string, overlayYaml: string | null, specRevisionId?: string, spec?: { bytes: Uint8Array; format: SpecFormat }): Promise<CompileJob> {
    // tenant-scope: child-of-scoped (ids from a tenant-scoped server and its revisions)
    const s = await this.db.selectFrom('servers').select(['slug', 'spec_source', 'current_spec_revision_id', 'exposure']).where('id', '=', serverId).executeTakeFirstOrThrow();
    if (spec) return compileJobOf(s, spec, overlayYaml);
    const revId = specRevisionId ?? s.current_spec_revision_id;
    if (!revId) throw new Error('server has no spec');
    return compileJobOf(s, await this.specBytes(revId), overlayYaml);
  }

  /**
   * The hash a build of the server's current spec and published overlay has with this compiler (`buildHash`): what
   * that build compiled, by content. A publish that compiles to an existing hash reuses that build, which keeps
   * the overlay revision it was first made for, so a build is matched on this, never on its revision ids.
   */
  async currentHash(s: { current_spec_revision_id: string | null; published_overlay_revision_id: string | null }): Promise<string | null> {
    if (!s.current_spec_revision_id) return null;
    // tenant-scope: child-of-scoped (ids from a tenant-scoped server and its revisions)
    const spec = await this.db.selectFrom('spec_revisions').select('content_hash').where('id', '=', s.current_spec_revision_id).executeTakeFirst();
    if (!spec) return null;
    const yaml = await this.overlayYaml(s.published_overlay_revision_id);
    return buildHash(spec.content_hash, yaml ? sha256Hex(yaml) : '');
  }

  async overlayYaml(overlayRevisionId: string | null): Promise<string | null> {
    if (!overlayRevisionId) return null;
    // tenant-scope: child-of-scoped (ids from a tenant-scoped server and its revisions)
    const r = await this.db.selectFrom('overlay_revisions').select('yaml').where('id', '=', overlayRevisionId).executeTakeFirst();
    return r?.yaml ?? null;
  }

  /**
   * Creates (or reuses by hash) the build for spec rev × overlay rev. Temporary builds are never pinned.
   * `result`: the compile of exactly this input when the caller already has it (the wizard's preview, the check
   * before a publish or re-import), so the spec is compiled once. `packed`: the same as a `BuildPack` (Finish from
   * the wizard's preview, N-8): its tools are parsed and renamed for `packed.namespace` one insert at a time, so no
   * whole result is ever rebuilt on the request thread.
   */
  async build(serverId: string, specRevisionId: string, overlayRevisionId: string | null, opts: { temporary?: boolean; overlayYaml?: string | null; pin?: boolean; result?: CompileResult; packed?: PackedCompile } = {}): Promise<BuildOutcome> {
    const yaml = opts.overlayYaml !== undefined ? opts.overlayYaml : await this.overlayYaml(overlayRevisionId);
    // N-9: without a result of exactly this input, the build compiles to a build pack (never a whole result here)
    const result = opts.packed ? undefined : opts.result;
    const src = result ? fromResult(result) : fromPack(opts.packed ?? (await this.compilePack(serverId, yaml, specRevisionId)));
    const info = src.info;
    // tenant-scope: tenant-from-row (the server id comes from a tenant-scoped caller; its tenant scopes the build rows)
    const s = await this.db.selectFrom('servers').select(['tenant_id']).where('id', '=', serverId).executeTakeFirstOrThrow();
    let fromTemporary = false;
    let existing = await this.db.selectFrom('builds').selectAll().where('tenant_id', '=', s.tenant_id).where('server_id', '=', serverId).where('hash', '=', info.hash).executeTakeFirst();
    if (existing && !opts.temporary && existing.temporary === 1) {
      // a temporary build (preview, or a publish's pre-check) kept now: claimed before anything points at it, so the
      // temporary-build sweep cannot delete it under this build (a build the sweep deleted first is made again below).
      // It belongs to the revision it publishes.
      const ownRev = overlayRevisionId && !existing.overlay_revision_id ? overlayRevisionId : existing.overlay_revision_id;
      // tenant-scope: child-of-scoped (build of a tenant-scoped server)
      const claim = await this.db.updateTable('builds').set({ temporary: 0, overlay_revision_id: ownRev }).where('id', '=', existing.id).where('temporary', '=', 1).executeTakeFirst();
      if (Number(claim.numUpdatedRows) === 1) {
        existing = { ...existing, temporary: 0, overlay_revision_id: ownRev };
        fromTemporary = true;
      } else existing = await this.db.selectFrom('builds').selectAll().where('tenant_id', '=', s.tenant_id).where('id', '=', existing.id).executeTakeFirst();
    }
    if (existing) {
      const promoted = !opts.temporary && existing.status === 'ok' && opts.pin !== false;
      if (promoted) await this.afterBuild(serverId, existing.id, fromTemporary ? 'promote' : 'pin');
      return { build: existing, ...(result ? { result } : {}), info, created: false, promoted };
    }
    const id = newId();
    const status = info.ok ? 'ok' : 'error';
    const row = {
      id,
      tenant_id: s.tenant_id,
      server_id: serverId,
      spec_revision_id: specRevisionId,
      overlay_revision_id: overlayRevisionId,
      temporary: opts.temporary ? (1 as const) : (0 as const),
      compiler_version: COMPILER_VERSION,
      hash: info.hash,
      status: status as 'ok' | 'error',
      diagnostics: toJsonColumn(info.diagnostics),
      tool_count: info.toolCount,
      visible_count: info.visibleCount,
      write_tool_count: info.writeToolCount,
      hidden_count: info.toolCount - info.visibleCount,
      lint: toJsonColumn(info.lint),
      lint_score: info.lint.score,
      orphaned_overlay_keys: toJsonColumn(info.orphanedOverlayKeys),
      profiles: toJsonColumn(info.profiles),
      python_stubs: await gzOff(info.pythonStubs),
      mock_model: await src.mockModelGz(),
      created_at: this.clock.now(),
    };
    await this.db.transaction().execute(async (trx) => {
      await trx.insertInto('builds').values(row).execute();
      if (status === 'ok') {
        // a statement at a time: a large spec's tools (Stripe: 27 MB of JSON) are never all built at once (N-8)
        for (let i = 0; i < info.toolCount; i += TOOL_ROWS_PER_INSERT) {
          const rows = [];
          for (let j = i; j < Math.min(info.toolCount, i + TOOL_ROWS_PER_INSERT); j++) {
            const { t, def } = src.tool(j);
            rows.push({
              id: newId(),
              tenant_id: s.tenant_id,
              build_id: id,
              server_id: serverId,
              key: t.key,
              name: t.name,
              py_name: t.pyName,
              title: t.title,
              description: searchDescription(t),
              kind: t.kind,
              write: t.risk.write ? (1 as const) : (0 as const),
              hidden: t.hidden ? (1 as const) : (0 as const),
              pinned: t.pinned ? (1 as const) : (0 as const),
              deprecated: t.deprecated ? (1 as const) : (0 as const),
              tags: toJsonColumn(t.tags),
              def,
              def_hash: t.defHash,
              search_text: searchText(t),
            });
          }
          await trx.insertInto('tools').values(rows).execute();
        }
        await indexBuildTools(trx, this.dialect, id);
      }
    });
    // tenant-scope: child-of-scoped (build just written for a tenant-scoped server); its large columns are the ones just written
    const stored = await this.db.selectFrom('builds').select(BUILD_COLUMNS_WITHOUT_BLOBS).where('id', '=', id).executeTakeFirstOrThrow();
    const build: BuildRow = { ...stored, python_stubs: row.python_stubs, mock_model: row.mock_model };
    if (status === 'ok' && this.opts.indexBuild) await this.opts.indexBuild(id).catch(() => undefined);
    const promoted = status === 'ok' && !opts.temporary && opts.pin !== false;
    if (promoted) await this.afterBuild(serverId, id, 'pin');
    if (status === 'ok') this.opts.onBuild?.(id);
    return { build, ...(result ? { result } : {}), info, created: true, promoted };
  }

  /**
   * Compiles the server's current spec and published overlay again (R-05: after a compiler upgrade, or on
   * request). A new compiler version gives a new build hash, so this makes a new build and pins it like any build.
   */
  async rebuild(serverId: string): Promise<BuildOutcome> {
    // tenant-scope: child-of-scoped (server id from a tenant-scoped caller or the system sweep)
    const s = await this.db.selectFrom('servers').select(['current_spec_revision_id', 'published_overlay_revision_id']).where('id', '=', serverId).executeTakeFirstOrThrow();
    if (!s.current_spec_revision_id) throw AppError.conflict('The server has no spec to build');
    return this.build(serverId, s.current_spec_revision_id, s.published_overlay_revision_id);
  }

  /** latest_build_id + pins: dev/qa/mock environments follow the latest build; prod only with autoPromote. */
  private async afterBuild(serverId: string, buildId: string, _why: 'pin' | 'promote'): Promise<void> {
    // tenant-scope: child-of-scoped (build just written for a tenant-scoped server)
    await this.db.updateTable('builds').set({ temporary: 0 }).where('id', '=', buildId).execute();
    // tenant-scope: child-of-scoped (build just written for a tenant-scoped server)
    await this.db.updateTable('servers').set({ latest_build_id: buildId, updated_at: this.clock.now() }).where('id', '=', serverId).execute();
    // tenant-scope: child-of-scoped (build just written for a tenant-scoped server)
    const envs = await this.db.selectFrom('environments').select(['id', 'kind', 'auto_promote', 'build_id']).where('server_id', '=', serverId).execute();
    const follows = (e: (typeof envs)[number]) => !(e.kind === 'prod' && !(e.auto_promote === 1));
    // environments already on a build keep it when their policies fail on the new one (an unpinned one gets it anyway)
    const moving = envs.filter((e) => follows(e) && e.build_id && e.build_id !== buildId).map((e) => e.id);
    const blocked = moving.length && this.opts.policyGate ? await this.opts.policyGate(serverId, buildId, moving) : new Set<string>();
    if (moving.length && this.opts.upstreamGate) for (const id of await this.opts.upstreamGate(serverId, buildId, moving)) blocked.add(id);
    for (const e of envs) {
      if (!follows(e)) {
        // tenant-scope: child-of-scoped (environments of a tenant-scoped server)
        if (!e.build_id) await this.db.updateTable('environments').set({ build_id: buildId }).where('id', '=', e.id).execute();
        continue;
      }
      if (blocked.has(e.id)) continue;
      // tenant-scope: child-of-scoped (environments of a tenant-scoped server)
      await this.db.updateTable('environments').set({ build_id: buildId, updated_at: this.clock.now() }).where('id', '=', e.id).execute();
    }
    await this.coord.publish(CONFIG_CHANGED, { serverId });
  }

  /**
   * Deletes temporary builds (search previews, publish pre-checks, suggestion verifies) older than `olderThanMs` that
   * nothing uses: no environment, server or eval run points at them. Their tools go with them (cascade), their
   * vectors and keyword-index rows explicitly. Returns how many were deleted.
   */
  async sweepTemporary(olderThanMs: number): Promise<number> {
    const cutoff = this.clock.now() - olderThanMs;
    // tenant-scope: system-job (every tenant's unused temporary builds)
    const rows = await this.db
      .selectFrom('builds as b')
      .select('b.id')
      .where('b.temporary', '=', 1)
      .where('b.created_at', '<', cutoff)
      .where((eb) => eb.not(eb.exists(eb.selectFrom('environments as e').select('e.id').whereRef('e.build_id', '=', 'b.id')))) // tenant-scope: system-job
      .where((eb) => eb.not(eb.exists(eb.selectFrom('servers as s').select('s.id').whereRef('s.latest_build_id', '=', 'b.id')))) // tenant-scope: system-job
      .where((eb) => eb.not(eb.exists(eb.selectFrom('eval_runs as r').select('r.id').whereRef('r.build_id', '=', 'b.id')))) // tenant-scope: system-job
      .limit(500)
      .execute();
    let deleted = 0;
    const kept = new Error('kept');
    for (const r of rows) {
      try {
        await this.db.transaction().execute(async (trx) => {
          // tenant-scope: system-job (rows of one unused temporary build)
          await trx.deleteFrom('tool_embeddings').where('tool_id', 'in', (eb) => eb.selectFrom('tools').select('id').where('build_id', '=', r.id)).execute();
          await unindexBuildTools(trx, this.dialect, r.id);
          // still temporary and unused now (a publish may have claimed it since the list was read): else all of it stays
          // tenant-scope: system-job (one unused temporary build)
          const del = await trx
            .deleteFrom('builds')
            .where('id', '=', r.id)
            .where('temporary', '=', 1)
            .where((eb) => eb.not(eb.exists(eb.selectFrom('environments as e').select('e.id').where('e.build_id', '=', r.id)))) // tenant-scope: system-job
            .where((eb) => eb.not(eb.exists(eb.selectFrom('servers as s').select('s.id').where('s.latest_build_id', '=', r.id)))) // tenant-scope: system-job
            .where((eb) => eb.not(eb.exists(eb.selectFrom('eval_runs as er').select('er.id').where('er.build_id', '=', r.id)))) // tenant-scope: system-job
            .executeTakeFirst();
          if (Number(del.numDeletedRows) !== 1) throw kept;
        });
        deleted++;
      } catch (err) {
        if (err !== kept) throw err;
      }
    }
    return deleted;
  }

  async pin(environmentId: string, buildId: string): Promise<void> {
    // tenant-scope: child-of-scoped (environment id checked by the caller)
    await this.db.updateTable('environments').set({ build_id: buildId, updated_at: this.clock.now() }).where('id', '=', environmentId).execute();
    await this.coord.publish(CONFIG_CHANGED, { environmentId });
  }

  async tools(buildId: string): Promise<ToolDef[]> {
    // tenant-scope: child-of-scoped (build ids of tenant-scoped servers)
    const rows = await this.db.selectFrom('tools').select('def').where('build_id', '=', buildId).orderBy('seq').execute();
    return rows.map((r) => parseJsonColumn<ToolDef>(r.def)!);
  }

  diagnostics(b: BuildRow): Diagnostic[] {
    return parseJsonColumn<Diagnostic[]>(b.diagnostics) ?? [];
  }

  /** Spec change summary vs the previous revision's latest build (§14.5 SpecChangeSummary). */
  async summaryVs(prevBuildId: string | null, next: Pick<CompileResult, 'tools'> | PackedCompile, overlayKeys: string[]) {
    const prev = prevBuildId ? await this.tools(prevBuildId) : [];
    return diffSpecs(prev, 'pack' in next ? await packTools(next) : next.tools, overlayKeys);
  }
}

/** `builds` columns but the stored blobs (stubs, mock model: megabytes for a large spec). */
export const BUILD_COLUMNS_WITHOUT_BLOBS = ['id', 'tenant_id', 'server_id', 'spec_revision_id', 'overlay_revision_id', 'temporary', 'compiler_version', 'hash', 'status', 'diagnostics', 'tool_count', 'visible_count', 'write_tool_count', 'hidden_count', 'lint', 'lint_score', 'orphaned_overlay_keys', 'profiles', 'created_at', 'policy_check'] as const satisfies ReadonlyArray<Exclude<keyof BuildRow, 'python_stubs' | 'mock_model'>>;

/** What `build` stores, from a compile result or from a `BuildPack`. */
interface BuildSource {
  info: BuildInfo;
  /** tool `i` and its `tools.def` JSON */
  tool(i: number): { t: ToolDef; def: string };
  mockModelGz(): Promise<Buffer | null>;
}

function fromResult(r: CompileResult): BuildSource {
  return { info: buildInfo(r), tool: (i) => ({ t: r.tools[i]!, def: toJsonColumn(r.tools[i]) }), mockModelGz: async () => (r.mockModel ? gzOff(r.mockModel) : null) };
}

/** A pack's tools renamed for `namespace` when it was compiled under another one (as `withNamespace` would). */
function fromPack({ pack, namespace }: PackedCompile): BuildSource {
  const from = Object.keys(pack.pythonStubs);
  const rename = !(from.length === 1 && from[0] === namespace);
  const { tools, mockModelGz, ...info } = pack;
  return {
    info: rename ? { ...info, pythonStubs: stubsInNamespace(info.pythonStubs, namespace) } : info,
    tool: (i) => {
      const t = JSON.parse(tools[i]!) as ToolDef;
      if (!rename) return { t, def: tools[i]! };
      const renamed = toolInNamespace(t, namespace);
      return { t: renamed, def: toJsonColumn(renamed) };
    },
    mockModelGz: async () => (mockModelGz ? Buffer.from(mockModelGz.buffer, mockModelGz.byteOffset, mockModelGz.byteLength) : null),
  };
}

/** A pack's tools (under its build's namespace), parsed a few at a time so the thread keeps answering in between. */
export async function packTools(p: PackedCompile): Promise<ToolDef[]> {
  const src = fromPack(p);
  const out: ToolDef[] = [];
  for (let i = 0; i < p.pack.toolCount; i++) {
    if (i && i % TOOL_ROWS_PER_INSERT === 0) await new Promise<void>((r) => setImmediate(r));
    out.push(src.tool(i).t);
  }
  return out;
}

export function contentHash(bytes: Uint8Array): string {
  return sha256Hex(Buffer.from(bytes));
}
