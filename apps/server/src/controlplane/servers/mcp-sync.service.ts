/**
 * MCP upstream sync (docs/mcp-upstreams.md, "Changes"): take a snapshot of the server's tools, store it as a new
 * spec revision when it changed, and decide per environment whether the new build is taken now or held for
 * review. Prod never takes a change without a person. A risk the server raised blocks that tool on every
 * environment still on the older build, until the change is accepted.
 */
import type { Kysely } from 'kysely';
import { autoAcceptable, classifyMcpChanges, mcpDrift, type McpToolChange } from '@neurouter/compiler';
import { MCP_SYNC_INTERVAL_MS, McpSourceConfig, type McpSyncResult, type McpUpstreamPatch, type McpUpstreamView, type ToolDef } from '@neurouter/shared';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { EnvironmentsTable, MainDB } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { toIso } from '../../kernel/lib/clock.js';
import { AppError } from '../../kernel/lib/errors.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import type { FetchLike } from '../../kernel/lib/net/safe-fetch.js';
import { McpWireError } from '../../kernel/mcp-upstream/client.js';
import { parseUpstreamState, type UpstreamStateStore } from '../../kernel/mcp-upstream/state.js';
import { takeSnapshot, type TakenSnapshot } from '../../kernel/mcp-upstream/take-snapshot.js';
import { CONFIG_CHANGED } from '../../kernel/runtime-config.js';
import type { Selectable } from 'kysely';
import type { BuildsService } from './builds.service.js';
import type { ServersService } from './servers.service.js';

type EnvRow = Selectable<EnvironmentsTable>;

/** A sync started by a call (unknown tool, header mismatch) waits at least this long after the last one. */
export const TRIGGERED_SYNC_DEBOUNCE_MS = 5 * 60_000;
/** Manual syncs of one server: one per minute. */
export const MANUAL_SYNC_INTERVAL_MS = 60_000;

/** Headers for listing an environment's upstream (its credential as the acting user, or the shared one). */
export type McpListHeaders = (tenantId: string, environmentId: string, userId: string | null) => Promise<{ ok: true; headers: Record<string, string>; query?: Record<string, string>; credential: 'shared' | 'operator' | 'none' } | { ok: false; reason: string }>;

export function mcpConfigOf(specSource: unknown): McpSourceConfig | null {
  const src = parseJsonColumn<{ mcp?: unknown }>(specSource) ?? {};
  if (!src.mcp) return null;
  const r = McpSourceConfig.safeParse(src.mcp);
  return r.success ? r.data : null;
}

export class McpSyncService {
  private readonly manual = new Map<string, number>();
  private readonly running = new Map<string, Promise<McpSyncResult>>();

  constructor(
    private readonly d: {
      db: Kysely<MainDB>;
      clock: Clock;
      coord: CoordinationStore;
      audit: AuditRecorder;
      servers: ServersService;
      builds: BuildsService;
      state: UpstreamStateStore;
      fetchFor: (allowHttp: boolean) => FetchLike;
      listHeaders: McpListHeaders;
      isMember: (tenantId: string, userId: string) => Promise<boolean>;
      version: string;
      log: { warn: (o: object, m: string) => void; info: (o: object, m: string) => void };
    },
  ) {}

  /**
   * Records a snapshot taken outside a sync (console import, neurouter.yaml) as the server's first sync: the probe
   * on the source environment, the sync time and the tool hash on every environment.
   */
  async recordSnapshot(tenantId: string, serverId: string, snap: TakenSnapshot, url: string): Promise<void> {
    const { cfg } = await this.server(tenantId, serverId);
    const envs = await this.envs(tenantId, serverId);
    const src = this.sourceEnv(envs, cfg);
    const now = this.d.clock.now();
    for (const e of envs) {
      const patch: Record<string, unknown> = { lastSyncAt: now, lastSyncError: null, toolsHash: snap.hash };
      if (e.id === src?.id) patch.probe = { ...snap.info, probedAt: now, url };
      await this.d.state.patch(tenantId, e.id, patch);
    }
  }

  /** The stored sync identity of an environment, while that user is still a member of the tenant. */
  private async syncIdentity(tenantId: string, environmentId: string): Promise<string | null> {
    const id = (await this.d.state.get(tenantId, environmentId)).syncUserId ?? null;
    if (!id) return null;
    if (await this.d.isMember(tenantId, id)) return id;
    await this.d.state.patch(tenantId, environmentId, { syncUserId: null });
    return null;
  }

  private async server(tenantId: string, serverId: string) {
    const s = await this.d.servers.get(tenantId, serverId);
    const cfg = mcpConfigOf(s.spec_source);
    if (s.kind !== 'mcp' || !cfg) throw AppError.conflict('This server is not an MCP upstream');
    return { s, cfg };
  }

  private async envs(tenantId: string, serverId: string): Promise<EnvRow[]> {
    return this.d.db.selectFrom('environments').selectAll().where('tenant_id', '=', tenantId).where('server_id', '=', serverId).orderBy('created_at').execute();
  }

  /** The environment snapshots are taken from: the configured one, else the first non-mock (dev, then qa, then prod). */
  private sourceEnv(envs: EnvRow[], cfg: McpSourceConfig): EnvRow | null {
    if (cfg.sourceEnvironmentId) {
      const e = envs.find((x) => x.id === cfg.sourceEnvironmentId);
      if (e) return e;
    }
    const real = envs.filter((e) => e.builtin !== 1 && e.base_url !== 'mock:');
    const order = { dev: 0, qa: 1, prod: 2 } as const;
    return real.sort((a, b) => order[a.kind] - order[b.kind])[0] ?? null;
  }

  /** A snapshot of a URL with headers (the import wizard; nothing stored). */
  async snapshotUrl(url: string, headers: Record<string, string>, transport: McpSourceConfig['transport'], allowHttp: boolean, credential: 'shared' | 'operator' | 'none' = 'none', query: Record<string, string> = {}): Promise<TakenSnapshot> {
    // a query credential goes on the request URL only; the snapshot records the bare URL
    let target = url;
    if (Object.keys(query).length) {
      const u = new URL(url);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      target = u.toString();
    }
    return takeSnapshot({ url: target, fetch: this.d.fetchFor(allowHttp), headers: { 'user-agent': `neurouter/${this.d.version}`, ...headers }, clientInfo: { name: 'neurouter', version: this.d.version }, timeoutMs: 30_000, maxBytes: 16 * 1024 * 1024 }, { transport, credential, sourceUrl: url });
  }

  /** Syncs one server (a manual sync is limited to one per minute; concurrent calls share one run). */
  /** A manual sync of a server: one per minute (429 with the wait otherwise). */
  takeManualSlot(serverId: string): void {
    const last = this.manual.get(serverId) ?? 0;
    const now = this.d.clock.now();
    if (now - last < MANUAL_SYNC_INTERVAL_MS) throw AppError.rateLimited(Math.ceil((MANUAL_SYNC_INTERVAL_MS - (now - last)) / 1000));
    this.manual.set(serverId, now);
    if (this.manual.size > 10_000) this.manual.delete(this.manual.keys().next().value!);
  }

  async sync(tenantId: string, serverId: string, actorUserId: string | null, opts: { manual?: boolean; reason?: string } = {}): Promise<McpSyncResult> {
    if (opts.manual) this.takeManualSlot(serverId);
    const running = this.running.get(serverId);
    if (running) return running;
    const p = this.run(tenantId, serverId, actorUserId, opts.reason ?? (opts.manual ? 'manual' : 'scheduled')).finally(() => this.running.delete(serverId));
    this.running.set(serverId, p);
    return p;
  }

  private async run(tenantId: string, serverId: string, actorUserId: string | null, reason: string): Promise<McpSyncResult> {
    const { s, cfg } = await this.server(tenantId, serverId);
    const envs = await this.envs(tenantId, serverId);
    const src = this.sourceEnv(envs, cfg);
    const url = src?.base_url && src.base_url !== 'mock:' ? src.base_url : cfg.url;
    const now = this.d.clock.now();
    let snap: TakenSnapshot;
    try {
      // a sync without an actor lists as the member who last synced by hand (a per-user credential needs a user)
      const identity = actorUserId ?? (src ? await this.syncIdentity(tenantId, src.id) : null);
      const h = src ? await this.d.listHeaders(tenantId, src.id, identity) : ({ ok: true, headers: {}, credential: 'none' } as const);
      if (src && actorUserId && h.ok && h.credential === 'operator') await this.d.state.patch(tenantId, src.id, { syncUserId: actorUserId });
      const headers = h.ok ? h.headers : {};
      snap = await this.snapshotUrl(url, headers, cfg.transport, src?.allow_http === 1, h.ok ? h.credential : 'none', h.ok && 'query' in h ? (h.query ?? {}) : {});
    } catch (err) {
      const msg = err instanceof McpWireError && err.kind === 'http' && (err.detail.status === 401 || err.detail.status === 403) ? `The MCP server refused to list its tools (${err.detail.status}); connect the environment's credential (or the shared account) and sync again.` : `Sync failed: ${(err as Error).message.slice(0, 300)}`;
      if (src) await this.d.state.patch(tenantId, src.id, { lastSyncAt: now, lastSyncError: msg });
      this.d.audit.admin({ tenantId, actorUserId, action: 'server.upstream_sync', targetType: 'server', targetId: serverId, serverId, after: { ok: false, reason, error: msg } });
      throw AppError.conflict(msg);
    }
    const prevLatest = s.latest_build_id;
    const r = await this.d.servers.reimport(tenantId, serverId, { bytes: snap.bytes, sourceUrl: url, contentType: 'application/json', formatHint: 'mcp-tools' }, actorUserId);
    const fresh = await this.d.servers.get(tenantId, serverId);
    const latest = fresh.latest_build_id;
    const changes = prevLatest && latest && latest !== prevLatest ? classifyMcpChanges(await this.d.builds.tools(prevLatest), await this.d.builds.tools(latest)) : [];
    for (const e of envs) {
      const patch: Record<string, unknown> = { lastSyncAt: now, lastSyncError: null, toolsHash: snap.hash };
      if (e.id === src?.id) patch.probe = { ...snap.info, probedAt: now, url };
      await this.d.state.patch(tenantId, e.id, patch);
    }
    const heldFor = await this.refreshDrift(tenantId, serverId);
    type Ref = string | { key?: string; toolName?: string };
    const sum = (r.summary ?? {}) as { added?: Ref[]; removed?: Ref[]; changed?: Array<Ref | { op?: Ref }> };
    const nameOf = (x: Ref | undefined): string => (typeof x === 'string' ? x : (x?.toolName ?? x?.key ?? ''));
    const result: McpSyncResult = {
      unchanged: r.unchanged,
      revisionId: r.revisionId ?? null,
      buildId: r.build?.build.id ?? null,
      summary: { added: (sum.added ?? []).map(nameOf), removed: (sum.removed ?? []).map(nameOf), changed: (sum.changed ?? []).map((c) => (typeof c === 'object' && c && 'op' in c ? nameOf(c.op) : nameOf(c as Ref))) },
      changes,
      heldFor,
    };
    this.d.audit.admin({ tenantId, actorUserId, action: 'server.upstream_sync', targetType: 'server', targetId: serverId, serverId, after: { ok: true, reason, unchanged: r.unchanged, build: result.buildId, changes: changes.length, heldFor } });
    return result;
  }

  /**
   * `BuildsService.upstreamGate`: of the environments about to follow a new build, the ones that hold it for review.
   * Dev, qa and mock take changes `accept` allows; prod (with auto-promote) takes none without a person.
   */
  gate = async (serverId: string, buildId: string, environmentIds: string[]): Promise<Set<string>> => {
    // tenant-scope: child-of-scoped (the server of a build just written for a tenant)
    const s = await this.d.db.selectFrom('servers').select(['tenant_id', 'kind', 'spec_source']).where('id', '=', serverId).executeTakeFirst();
    if (!s || s.kind !== 'mcp') return new Set();
    const cfg = mcpConfigOf(s.spec_source);
    const accept = cfg?.sync.accept ?? 'additive';
    const held = new Set<string>();
    const next = await this.d.builds.tools(buildId);
    const envs = await this.d.db.selectFrom('environments').select(['id', 'kind', 'build_id']).where('tenant_id', '=', s.tenant_id).where('server_id', '=', serverId).where('id', 'in', environmentIds.length ? environmentIds : ['']).execute();
    const cache = new Map<string, McpToolChange[]>();
    for (const e of envs) {
      if (!e.build_id) continue;
      let changes = cache.get(e.build_id);
      if (!changes) cache.set(e.build_id, (changes = classifyMcpChanges(await this.d.builds.tools(e.build_id), next)));
      if (!changes.length) continue;
      const hold = e.kind === 'prod' || !autoAcceptable(changes, accept);
      if (!hold) continue;
      held.add(e.id);
      await this.d.state.patch(s.tenant_id, e.id, { pendingBuildId: buildId, pendingChanges: changes });
    }
    return held;
  };

  /** Drift and blocked tools of every environment against the latest build; returns the slugs holding a newer build. */
  async refreshDrift(tenantId: string, serverId: string): Promise<string[]> {
    const fresh = await this.d.servers.get(tenantId, serverId);
    const latestId = fresh.latest_build_id;
    if (!latestId) return [];
    const latest = await this.d.builds.tools(latestId);
    const envs = await this.envs(tenantId, serverId);
    const heldFor: string[] = [];
    let changed = false;
    for (const e of envs) {
      const st = parseUpstreamState(e.upstream_state);
      const pinned: ToolDef[] = e.build_id && e.build_id !== latestId ? await this.d.builds.tools(e.build_id) : latest;
      const drift = e.build_id === latestId ? [] : mcpDrift(pinned, latest);
      const blocked = drift.filter((x) => x.kind === 'risk_raised').map((x) => x.tool).sort();
      // an environment behind the latest build with upstream changes holds it for review (prod always does)
      const pending = e.build_id && e.build_id !== latestId && drift.length ? latestId : null;
      if (pending) heldFor.push(e.slug);
      const pendingChanges = pending ? (st.pendingBuildId === pending && st.pendingChanges?.length ? st.pendingChanges : classifyMcpChanges(pinned, latest)) : [];
      const before = JSON.stringify(st.blockedTools ?? []);
      await this.d.state.patch(tenantId, e.id, { drift, blockedTools: blocked, pendingBuildId: pending, pendingChanges });
      if (before !== JSON.stringify(blocked)) changed = true;
    }
    if (changed) await this.d.coord.publish(CONFIG_CHANGED, { tenantId, serverId });
    return heldFor;
  }

  /** Accepts a reviewed build on some environments (audited): they move to it and their drift is cleared. */
  async accept(tenantId: string, serverId: string, buildId: string, environmentIds: string[], actorUserId: string): Promise<void> {
    await this.server(tenantId, serverId);
    const b = await this.d.db.selectFrom('builds').select(['id', 'status']).where('tenant_id', '=', tenantId).where('server_id', '=', serverId).where('id', '=', buildId).executeTakeFirst();
    if (!b || b.status !== 'ok') throw AppError.notFound('Build');
    const envs = await this.envs(tenantId, serverId);
    for (const id of environmentIds) {
      const e = envs.find((x) => x.id === id);
      if (!e) throw AppError.notFound('Environment');
      const before = e.build_id;
      await this.d.builds.pin(e.id, buildId);
      await this.d.state.patch(tenantId, e.id, { pendingBuildId: null, pendingChanges: [] });
      this.d.audit.admin({ tenantId, actorUserId, action: 'server.upstream_accept', targetType: 'environment', targetId: e.id, serverId, before: { build: before }, after: { build: buildId } });
    }
    await this.refreshDrift(tenantId, serverId);
  }

  async view(tenantId: string, serverId: string): Promise<McpUpstreamView> {
    const { cfg } = await this.server(tenantId, serverId);
    const envs = await this.envs(tenantId, serverId);
    const src = this.sourceEnv(envs, cfg);
    const sst = src ? parseUpstreamState(src.upstream_state) : {};
    const interval = MCP_SYNC_INTERVAL_MS[cfg.sync.interval];
    return {
      serverId,
      config: cfg,
      probe: sst.probe ? { era: sst.probe.era, protocolVersion: sst.probe.protocolVersion, transport: sst.probe.transport, serverInfo: sst.probe.serverInfo ? { name: sst.probe.serverInfo.name, ...(sst.probe.serverInfo.title ? { title: sst.probe.serverInfo.title } : {}), ...(sst.probe.serverInfo.version ? { version: sst.probe.serverInfo.version } : {}) } : null, capabilities: sst.probe.capabilities ?? {}, probedAt: toIso(sst.probe.probedAt) } : null,
      instructions: sst.probe?.instructions ?? null,
      lastSyncAt: sst.lastSyncAt ? toIso(sst.lastSyncAt) : null,
      lastSyncError: sst.lastSyncError ?? null,
      nextSyncAt: interval && sst.lastSyncAt ? toIso(sst.lastSyncAt + interval) : null,
      environments: envs.map((e) => {
        const st = parseUpstreamState(e.upstream_state);
        return { id: e.id, slug: e.slug, kind: e.kind, buildId: e.build_id, pendingBuildId: st.pendingBuildId ?? null, pendingChanges: st.pendingChanges ?? [], drift: st.drift ?? [], blockedTools: st.blockedTools ?? [] };
      }),
    };
  }

  async update(tenantId: string, serverId: string, patch: McpUpstreamPatch, actor: { id: string; admin: boolean }): Promise<McpUpstreamView> {
    const { s, cfg } = await this.server(tenantId, serverId);
    if (patch.annotationTrust === 'trust' && cfg.annotationTrust !== 'trust' && !actor.admin) throw AppError.forbidden('Only an administrator can make Neurouter trust the server’s own tool annotations');
    const next: McpSourceConfig = {
      ...cfg,
      ...(patch.transport ? { transport: patch.transport } : {}),
      sync: { ...cfg.sync, ...(patch.sync ?? {}) },
      ...(patch.annotationTrust ? { annotationTrust: patch.annotationTrust } : {}),
      ...(patch.sourceEnvironmentId !== undefined ? { sourceEnvironmentId: patch.sourceEnvironmentId } : {}),
    };
    if (next.sourceEnvironmentId) {
      const e = await this.d.db.selectFrom('environments').select('id').where('tenant_id', '=', tenantId).where('server_id', '=', serverId).where('id', '=', next.sourceEnvironmentId).executeTakeFirst();
      if (!e) throw AppError.validation('Unknown environment', [{ path: ['sourceEnvironmentId'], message: 'Not an environment of this server', code: 'unknown_environment' }]);
    }
    const src = parseJsonColumn<Record<string, unknown>>(s.spec_source) ?? {};
    await this.d.db.updateTable('servers').set({ spec_source: toJsonColumn({ ...src, mcp: next }), updated_at: this.d.clock.now() }).where('tenant_id', '=', tenantId).where('id', '=', serverId).execute();
    if (patch.annotationTrust && patch.annotationTrust !== cfg.annotationTrust) {
      this.d.audit.admin({ tenantId, actorUserId: actor.id, action: 'server.annotation_trust', targetType: 'server', targetId: serverId, serverId, before: { annotationTrust: cfg.annotationTrust }, after: { annotationTrust: next.annotationTrust } });
      // the trust setting changes how tools are compiled: rebuild (environments that hold for review keep their build)
      await this.d.builds.rebuild(serverId).catch((err: unknown) => this.d.log.warn({ err, serverId }, 'rebuild after an annotation trust change failed'));
      await this.refreshDrift(tenantId, serverId);
    } else this.d.audit.admin({ tenantId, actorUserId: actor.id, action: 'server.upstream_update', targetType: 'server', targetId: serverId, serverId, before: cfg, after: next });
    return this.view(tenantId, serverId);
  }

  /** A call found the server's tools changed (unknown tool, header mismatch): sync soon, at most every 5 minutes. */
  syncSoon = (tenantId: string, environmentId: string, reason: string): void => {
    void (async () => {
      const e = await this.d.db.selectFrom('environments').select(['server_id', 'upstream_state']).where('tenant_id', '=', tenantId).where('id', '=', environmentId).executeTakeFirst();
      if (!e) return;
      const st = parseUpstreamState(e.upstream_state);
      const now = this.d.clock.now();
      if (st.lastTriggeredSyncAt && now - st.lastTriggeredSyncAt < TRIGGERED_SYNC_DEBOUNCE_MS) return;
      await this.d.state.patch(tenantId, environmentId, { lastTriggeredSyncAt: now });
      await this.sync(tenantId, e.server_id, null, { reason });
    })().catch((err: unknown) => this.d.log.warn({ err, environmentId }, 'triggered MCP sync failed'));
  };

  /** Servers whose interval has passed (system job; every tenant). */
  async due(now = this.d.clock.now()): Promise<Array<{ tenantId: string; serverId: string }>> {
    // tenant-scope: system-job (scheduled syncs of every tenant's MCP servers)
    const servers = await this.d.db.selectFrom('servers').select(['id', 'tenant_id', 'spec_source']).where('kind', '=', 'mcp').where('status', '=', 'active').execute();
    const out: Array<{ tenantId: string; serverId: string }> = [];
    for (const s of servers) {
      const cfg = mcpConfigOf(s.spec_source);
      const interval = cfg ? MCP_SYNC_INTERVAL_MS[cfg.sync.interval] : null;
      if (!cfg || !interval) continue;
      const envs = await this.envs(s.tenant_id, s.id);
      const src = this.sourceEnv(envs, cfg);
      const last = src ? (parseUpstreamState(src.upstream_state).lastSyncAt ?? 0) : 0;
      if (now - last >= interval) out.push({ tenantId: s.tenant_id, serverId: s.id });
    }
    return out;
  }

  /** The periodic job: syncs every due server, one at a time. */
  async syncDue(): Promise<number> {
    let n = 0;
    for (const d of await this.due()) {
      await this.sync(d.tenantId, d.serverId, null, { reason: 'scheduled' }).then(
        () => n++,
        (err: unknown) => this.d.log.warn({ err, serverId: d.serverId }, 'scheduled MCP sync failed'),
      );
    }
    return n;
  }
}
