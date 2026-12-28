import { gzipSync } from 'node:zlib';
import type { Kysely } from 'kysely';
import { ADMIN_BASE_URL, ADMIN_ENV_SLUG, ADMIN_SERVER_SLUG, type AdminOAuthScope, adminScopesForRole, DEFAULT_ADMIN_MCP_SETTINGS, DEFAULT_OPS_TOGGLES, type AdminMcpMode, type AdminMcpSettings, type AdminScopeName } from '@neurouter/shared';
import type { Logger } from 'pino';
import { ADMIN_BUILTIN_CEDAR } from '../../kernel/admin-mcp/policies.js';
import { adminBuildInput, type HostAdminEndpoint } from '../../kernel/admin-mcp/spec.js';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { CoordinationStore } from '../../kernel/coordination/types.js';
import type { MainDB } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../../kernel/lib/json.js';
import { adminMcpUrl } from '../../kernel/lib/mcp-url.js';
import { CONFIG_CHANGED, KILL_CHANGED } from '../../kernel/runtime-config.js';
import type { SettingsService } from '../../kernel/settings/settings.service.js';
import type { TenantRef, TenantResolver, TenantRole } from '../../kernel/tenancy/types.js';
import type { ApiKeysService } from '../keys/api-keys.service.js';
import type { BuildsService } from '../servers/builds.service.js';
import { contentHash } from '../servers/builds.service.js';

/** The system server and environment of an organization. */
export interface AdminSystem {
  serverId: string;
  environmentId: string;
}

const AUTH_REVOKED = 'auth.revoked';
/** The emergency switch: a `writes` kill switch on the system server (the pipeline's kill-switch step stops every admin write). */
export const EMERGENCY_REASON_PREFIX = 'Admin MCP emergency stop';

/** Ops tools of the system server: tasks (Traces) and error help; no inbox reports (admin-agent feedback stays out of the org inbox). */
const ADMIN_OPS = { ...Object.fromEntries(Object.keys(DEFAULT_OPS_TOGGLES).map((k) => [k, false])), begin_task: true, end_task: true, explain_error: true };

/**
 * The Admin MCP of each organization (docs/admin-mcp.md): the organization switch and scope ceiling, the system
 * server (an ordinary server row with slug `_admin` whose one environment calls the console API in-process), its
 * build from the generated document, admin keys, and turning it off (which revokes admin tokens).
 */
export class AdminMcpService {
  private readonly systems = new Map<string, AdminSystem | null>();
  private input: ReturnType<typeof adminBuildInput> | null = null;
  private readonly building = new Map<string, Promise<void>>();

  constructor(
    private readonly d: {
      db: Kysely<MainDB>;
      clock: Clock;
      coord: CoordinationStore;
      settings: SettingsService;
      builds: BuildsService;
      audit: AuditRecorder;
      apiKeys: ApiKeysService;
      tenancy: TenantResolver;
      publicUrl: string;
      mode: AdminMcpMode;
      version: string;
      host?: readonly HostAdminEndpoint[];
      logger: Logger;
    },
  ) {
    d.coord.subscribe(CONFIG_CHANGED, () => this.systems.clear());
  }

  get mode(): AdminMcpMode {
    return this.d.mode;
  }

  /** The generated document + overlay (computed once per process; the registry is fixed at boot). */
  buildInput(): ReturnType<typeof adminBuildInput> {
    this.input ??= adminBuildInput({ ...(this.d.host ? { host: this.d.host } : {}), version: this.d.version });
    return this.input;
  }

  async settingsOf(tenantId: string): Promise<AdminMcpSettings> {
    const v = (await this.d.settings.get('adminMcp', tenantId)) as AdminMcpSettings | null | undefined;
    return { ...DEFAULT_ADMIN_MCP_SETTINGS, ...(v ?? {}) };
  }

  /** The Admin MCP is usable in this organization: the deployment allows it and the organization turned it on. */
  async enabled(tenantId: string): Promise<boolean> {
    if (this.d.mode === 'off') return false;
    return (await this.settingsOf(tenantId)).enabled;
  }

  /** The organization's system server and environment (cached; null when never enabled). */
  async systemOf(tenantId: string): Promise<AdminSystem | null> {
    if (this.systems.has(tenantId)) return this.systems.get(tenantId)!;
    const row = await this.d.db
      .selectFrom('environments as e')
      .innerJoin('servers as s', 's.id', 'e.server_id')
      .select(['s.id as serverId', 'e.id as environmentId'])
      .where('s.tenant_id', '=', tenantId)
      .where('s.slug', '=', ADMIN_SERVER_SLUG)
      .where('e.slug', '=', ADMIN_ENV_SLUG)
      .executeTakeFirst();
    const sys = row ? { serverId: row.serverId, environmentId: row.environmentId } : null;
    this.systems.set(tenantId, sys);
    return sys;
  }

  /** Whether an id names the organization's system server or environment. */
  async isSystemId(tenantId: string, id: string): Promise<boolean> {
    const s = await this.systemOf(tenantId);
    return !!s && (s.serverId === id || s.environmentId === id);
  }

  url(tenant: Pick<TenantRef, 'slug'>): string {
    return adminMcpUrl(this.d.publicUrl, this.d.tenancy.multi ? tenant.slug : null);
  }

  /** Creates the system server, environment and build if missing; rebuilds when the generated input changed. */
  async ensure(tenantId: string, actorUserId: string | null = null): Promise<AdminSystem> {
    const pending = this.building.get(tenantId);
    if (pending) await pending.catch(() => {});
    const run = this.ensureNow(tenantId, actorUserId);
    const done = run.then(() => undefined);
    this.building.set(tenantId, done);
    try {
      return await run;
    } finally {
      if (this.building.get(tenantId) === done) this.building.delete(tenantId);
    }
  }

  private async ensureNow(tenantId: string, actorUserId: string | null): Promise<AdminSystem> {
    const db = this.d.db;
    const now = this.d.clock.now();
    const input = this.buildInput();
    let sys = await this.systemOf(tenantId);
    if (!sys) {
      const serverId = newId();
      const environmentId = newId();
      await db.transaction().execute(async (trx) => {
        await trx
          .insertInto('servers')
          .values({
            id: serverId,
            tenant_id: tenantId,
            slug: ADMIN_SERVER_SLUG,
            name: 'Neurouter Admin',
            description: 'Configure and use Neurouter through MCP, as the person who connected the agent.',
            kind: 'openapi',
            spec_source: toJsonColumn({ type: 'system', hash: null }),
            exposure: toJsonColumn({ mode: 'tools', discovery: 'auto', pinned: [], contract: 2 }),
            ops_tools: toJsonColumn(ADMIN_OPS),
            created_by: actorUserId,
            created_at: now,
            updated_at: now,
          })
          .execute();
        await trx
          .insertInto('environments')
          .values({
            id: environmentId,
            tenant_id: tenantId,
            server_id: serverId,
            slug: ADMIN_ENV_SLUG,
            name: 'Admin',
            kind: 'prod',
            base_url: ADMIN_BASE_URL,
            auto_promote: 1,
            // the system sets these: writes are gated by scopes and the built-in admin policies; no MCP form confirmation
            writes: toJsonColumn({ enabled: true, tools: null, confirm: 'none' }),
            code_mode: 0,
            limits: toJsonColumn({ rateLimit: { perMinute: 120, burst: 120 }, toolRateLimit: { perMinute: 120, burst: 120 } }),
            allowed_hosts: toJsonColumn([]),
            created_at: now,
            updated_at: now,
          })
          .execute();
      });
      sys = { serverId, environmentId };
      this.systems.set(tenantId, sys);
      this.d.audit.admin({ tenantId, actorUserId, action: 'admin_mcp.provision', targetType: 'server', targetId: serverId, after: { slug: ADMIN_SERVER_SLUG } });
    }
    await this.rebuildIfChanged(tenantId, sys, input);
    return sys;
  }

  /** A new spec revision and build when the generated document or overlay changed (a Neurouter upgrade). */
  private async rebuildIfChanged(tenantId: string, sys: AdminSystem, input = this.buildInput()): Promise<void> {
    const db = this.d.db;
    const s = await db.selectFrom('servers').select(['spec_source', 'latest_build_id']).where('tenant_id', '=', tenantId).where('id', '=', sys.serverId).executeTakeFirstOrThrow();
    const src = parseJsonColumn<{ hash?: string | null }>(s.spec_source) ?? {};
    if (src.hash === input.hash && s.latest_build_id) return;
    const bytes = Buffer.from(input.spec, 'utf8');
    const last = await db.selectFrom('spec_revisions').select(db.fn.max('rev').as('rev')).where('tenant_id', '=', tenantId).where('server_id', '=', sys.serverId).executeTakeFirst();
    const revId = newId();
    await db
      .insertInto('spec_revisions')
      .values({
        id: revId,
        tenant_id: tenantId,
        server_id: sys.serverId,
        rev: Number(last?.rev ?? 0) + 1,
        format: 'openapi-3.1',
        source_url: null,
        content_type: 'application/json',
        content_hash: contentHash(bytes),
        content: gzipSync(bytes),
        content_bytes: bytes.length,
        title: 'Neurouter Admin',
        api_version: this.d.version,
        operation_count: input.keys.length,
        // a change summary (JSON), like every other revision; the system spec has no previous revision to compare with
        summary: toJsonColumn({}),
        created_by: null,
        created_at: this.d.clock.now(),
      })
      .execute();
    await db.updateTable('servers').set({ current_spec_revision_id: revId, updated_at: this.d.clock.now() }).where('tenant_id', '=', tenantId).where('id', '=', sys.serverId).execute();
    const out = await this.d.builds.build(sys.serverId, revId, null, { overlayYaml: input.overlay });
    if (out.build.status !== 'ok') {
      this.d.logger.error({ tenant: tenantId, diagnostics: (parseJsonColumn<unknown[]>(out.build.diagnostics) ?? []).slice(0, 5) }, 'the Admin MCP build failed');
      throw new AppError('internal', 'The Admin MCP could not be built');
    }
    await db.updateTable('servers').set({ spec_source: toJsonColumn({ type: 'system', hash: input.hash }) }).where('tenant_id', '=', tenantId).where('id', '=', sys.serverId).execute();
    await this.d.coord.publish(CONFIG_CHANGED, { tenantId, serverId: sys.serverId });
  }

  /** Boot: rebuild the system server of every organization that has one, when the generated input changed. */
  async rebuildAll(): Promise<void> {
    if (this.d.mode === 'off') return;
    // tenant-scope: system-job (one system server per organization, rebuilt after an upgrade)
    const rows = await this.d.db.selectFrom('servers').select(['tenant_id', 'id']).where('slug', '=', ADMIN_SERVER_SLUG).execute();
    for (const r of rows) {
      try {
        const sys = await this.systemOf(r.tenant_id);
        if (sys) await this.rebuildIfChanged(r.tenant_id, sys);
      } catch (err) {
        this.d.logger.warn({ err, tenant: r.tenant_id }, 'Admin MCP rebuild failed');
      }
    }
  }

  /** Console: turn on or off, set the ceiling. Off revokes every admin token of the organization (admin keys stop working while off). */
  async update(tenantId: string, patch: { enabled?: boolean; maxScopes?: AdminScopeName[] }, actorUserId: string): Promise<AdminMcpSettings> {
    if (this.d.mode === 'off') throw new AppError('not_found', 'The Admin MCP is off on this deployment', { extensions: { reason: 'feature_unavailable' } });
    const cur = await this.settingsOf(tenantId);
    const maxScopes = patch.maxScopes ? ([...new Set(['read', ...patch.maxScopes])] as AdminScopeName[]) : cur.maxScopes;
    const next: AdminMcpSettings = { enabled: patch.enabled ?? cur.enabled, maxScopes };
    if (next.enabled) await this.ensure(tenantId, actorUserId);
    await this.d.settings.set('adminMcp', next as never, actorUserId, tenantId);
    if (cur.enabled && !next.enabled) await this.revokeTokens(tenantId, 'admin_mcp_off');
    // a narrower ceiling applies on the next call (scopes are intersected per call); refresh cached authentication anyway
    await this.d.coord.publish(AUTH_REVOKED, { tenantId });
    return next;
  }

  /** Revokes every OAuth token of the organization's admin resource. */
  async revokeTokens(tenantId: string, reason: string): Promise<number> {
    const sys = await this.systemOf(tenantId);
    if (!sys) return 0;
    const now = this.d.clock.now();
    const r = await this.d.db.updateTable('oauth_tokens').set({ revoked_at: now }).where('tenant_id', '=', tenantId).where('environment_id', '=', sys.environmentId).where('revoked_at', 'is', null).executeTakeFirst();
    await this.d.coord.publish(AUTH_REVOKED, { tenantId });
    const n = Number(r.numUpdatedRows ?? 0);
    this.d.audit.auth({ tenantId, userId: null, action: 'admin_mcp.tokens_revoked', reason: `${reason}: ${n}` });
    return n;
  }

  /** The emergency switch: stop (or allow again) every admin write of the organization. */
  async setEmergencyStop(tenantId: string, enabled: boolean, actorUserId: string, reason?: string): Promise<void> {
    const sys = await this.ensure(tenantId, actorUserId);
    const db = this.d.db;
    if (enabled) {
      await db
        .insertInto('kill_switches')
        .values({ tenant_id: tenantId, scope: 'server', target: sys.serverId, kind: 'writes', reason: `${EMERGENCY_REASON_PREFIX}${reason ? `: ${reason}` : ''}`.slice(0, 500), created_by: actorUserId, created_at: this.d.clock.now() })
        .onConflict((oc) => oc.doNothing())
        .execute();
    } else {
      await db.deleteFrom('kill_switches').where('tenant_id', '=', tenantId).where('scope', '=', 'server').where('target', '=', sys.serverId).where('kind', '=', 'writes').execute();
    }
    await this.d.coord.publish(KILL_CHANGED, { tenantId });
    this.d.audit.admin({ tenantId, actorUserId, action: enabled ? 'admin_mcp.emergency_stop' : 'admin_mcp.emergency_clear', targetType: 'server', targetId: sys.serverId, after: { enabled, reason: reason ?? null } });
  }

  async emergencyStopped(tenantId: string): Promise<boolean> {
    const sys = await this.systemOf(tenantId);
    if (!sys) return false;
    const r = await this.d.db.selectFrom('kill_switches').select('kind').where('tenant_id', '=', tenantId).where('scope', '=', 'server').where('target', '=', sys.serverId).where('kind', 'in', ['writes', 'all']).executeTakeFirst();
    return !!r;
  }

  /** Console: an admin key (scopes within the creator's role and the ceiling). */
  async createKey(tenantId: string, role: TenantRole, userId: string, input: { name: string; scopes: AdminOAuthScope[]; profile?: string; expiresInDays?: number }) {
    if (!(await this.enabled(tenantId))) throw AppError.conflict('Turn the Admin MCP on first');
    const allowed = adminScopesForRole(role);
    const ceiling = (await this.settingsOf(tenantId)).maxScopes;
    const scopes = [...new Set<AdminOAuthScope>(['admin:read', ...input.scopes])];
    const beyond = scopes.filter((s) => !allowed.includes(s) || !ceiling.includes(s.slice('admin:'.length) as AdminScopeName));
    if (beyond.length) throw AppError.validation(`These scopes are beyond your role or the organization's ceiling: ${beyond.join(', ')}`, [{ path: ['scopes'], message: 'Scope not allowed', code: 'scope_not_allowed' }]);
    const sys = await this.ensure(tenantId, userId);
    const days = Math.min(90, input.expiresInDays ?? 30);
    // the binding (system server + environment) keeps an admin key out of every other endpoint; its scopes are admin scopes
    return this.d.apiKeys.create({ tenantId, name: input.name, serverId: sys.serverId, environmentId: sys.environmentId, scopes: scopes as never, ownerUserId: userId, expiresInDays: days, ...(input.profile ? { profile: input.profile } : {}) });
  }

  builtinPolicies(): string {
    return ADMIN_BUILTIN_CEDAR;
  }
}
