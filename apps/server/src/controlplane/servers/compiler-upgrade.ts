import type { Kysely } from 'kysely';
import { COMPILER_VERSION } from '@neurouter/compiler';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { MainDB } from '../../kernel/db/schema.js';
import type { BuildsService } from './builds.service.js';

export interface StaleServer {
  id: string;
  tenantId: string;
  slug: string;
  specRevisionId: string;
  overlayRevisionId: string | null;
  compilerVersion: string;
}

export interface UpgradeRunResult {
  rebuilt: number;
  failed: number;
  skipped: number;
}

const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve();
    const t = setTimeout(done, ms);
    t.unref?.();
    function done() {
      signal?.removeEventListener('abort', done);
      clearTimeout(t);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/**
 * Recompiles servers after a compiler upgrade (R-05). A server whose latest build was made by another compiler
 * version is rebuilt from its current spec and published overlay, one server at a time (each compile goes through
 * the process's compile runner, so it is off the main thread and queued behind imports), with a pause between
 * servers. The `builds.compiler-upgrade` job runs it every few minutes under a cluster lease, so the first pass
 * starts shortly after boot.
 *
 * Once: a rebuilt server's latest build carries this compiler version, so it is not stale any more. A rebuild that
 * produced an error build is not retried (that build is this version's answer for the input); one that failed
 * without a build (the spec is too large for this deployment's memory) is retried after a restart only.
 */
export class CompilerUpgrade {
  private readonly failed = new Set<string>();

  constructor(
    private readonly d: {
      db: Kysely<MainDB>;
      builds: BuildsService;
      audit: AuditRecorder;
      log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
      /** Pause between two rebuilds (ms). */
      staggerMs?: number;
    },
  ) {}

  /** Active servers whose latest build is from another compiler version. */
  async stale(): Promise<StaleServer[]> {
    // tenant-scope: system-job (every tenant's servers; each rebuild stays within its server's tenant)
    const rows = await this.d.db
      .selectFrom('servers as s')
      .innerJoin('builds as b', 'b.id', 's.latest_build_id')
      .select(['s.id as id', 's.tenant_id as tenantId', 's.slug as slug', 's.current_spec_revision_id as specRevisionId', 's.published_overlay_revision_id as overlayRevisionId', 'b.compiler_version as compilerVersion'])
      .where('s.status', '=', 'active')
      .where('s.current_spec_revision_id', 'is not', null)
      .where('b.compiler_version', '!=', COMPILER_VERSION)
      .orderBy('s.created_at')
      .execute();
    return rows.map((r) => ({ ...r, specRevisionId: r.specRevisionId! }));
  }

  /** One pass: rebuilds every stale server in turn. Stops between servers when `signal` aborts. */
  async run(opts: { signal?: AbortSignal } = {}): Promise<UpgradeRunResult> {
    const out: UpgradeRunResult = { rebuilt: 0, failed: 0, skipped: 0 };
    const stale = await this.stale();
    let first = true;
    for (const s of stale) {
      if (opts.signal?.aborted) break;
      const key = `${s.id}:${s.specRevisionId}:${s.overlayRevisionId ?? ''}`;
      if (this.failed.has(key) || (await this.triedAlready(s))) {
        out.skipped++;
        continue;
      }
      if (!first) await abortableSleep(this.d.staggerMs ?? 10_000, opts.signal);
      first = false;
      if (opts.signal?.aborted) break;
      try {
        const b = await this.d.builds.rebuild(s.id);
        out.rebuilt++;
        this.d.log.info({ serverId: s.id, slug: s.slug, from: s.compilerVersion, to: COMPILER_VERSION, buildId: b.build.id, status: b.build.status }, 'rebuilt after a compiler upgrade');
        this.d.audit.admin({ tenantId: s.tenantId, actorUserId: null, action: 'server.rebuild', targetType: 'server', targetId: s.id, serverId: s.id, after: { build: b.build.id, compilerVersion: COMPILER_VERSION, from: s.compilerVersion, reason: 'compiler_upgrade' } });
      } catch (err) {
        out.failed++;
        this.failed.add(key);
        this.d.log.warn({ err, serverId: s.id, slug: s.slug }, 'rebuild after a compiler upgrade failed');
      }
    }
    if (out.rebuilt || out.failed) this.d.log.info({ ...out, compilerVersion: COMPILER_VERSION }, 'compiler upgrade pass done');
    return out;
  }

  /** An error build of this compiler version for the server's current input: this version was tried. */
  private async triedAlready(s: StaleServer): Promise<boolean> {
    // tenant-scope: child-of-scoped (the server row read above)
    let q = this.d.db.selectFrom('builds').select('id').where('server_id', '=', s.id).where('spec_revision_id', '=', s.specRevisionId).where('compiler_version', '=', COMPILER_VERSION).where('status', '=', 'error');
    q = s.overlayRevisionId ? q.where('overlay_revision_id', '=', s.overlayRevisionId) : q.where('overlay_revision_id', 'is', null);
    return !!(await q.executeTakeFirst());
  }
}
