import { clientMetadataDocument } from './controlplane/upstream-oauth/mcp-oauth.service.js';
import { SETTINGS_CHANNEL } from './kernel/settings/settings.service.js';
import { ALL_ENDPOINTS, adminScopesForRole, effectiveAdminScopes, hasCapability, type Capability } from '@neurouter/shared';
import { exposedTools, toolTags } from './kernel/admin-mcp/classification.js';
import { requiredAdminScope, roleAllows } from './kernel/admin-mcp/policies.js';
import type { AdminRouteHooks } from './dataplane/mcp/route.js';
import type { FastifyInstance } from 'fastify';
import type { Services } from './deps.js';
import { mcpRoutes } from './dataplane/mcp/route.js';
import { topToolsByUsage } from './dataplane/tasks/usage.js';
import { oauthRoutes } from './controlplane/oauth/routes.js';
import { consolePlugin } from './console.js';

/** Route plugins in registration order: data plane (`/mcp`, PRM), then control plane (`/api`, OAuth, public). */
export function routePlugins(s: Services, extra: Array<(app: FastifyInstance) => Promise<void> | void> = []): Array<(app: FastifyInstance) => Promise<void> | void> {
  const usageCache = new Map<string, { at: number; tools: string[] }>();
  const usagePinned = (environmentId: string): string[] => {
    const hit = usageCache.get(environmentId);
    if (!hit || s.clock.now() - hit.at > 3_600_000) {
      const since = new Date(s.clock.now() - 7 * 86_400_000).toISOString().slice(0, 10);
      usageCache.set(environmentId, { at: s.clock.now(), tools: hit?.tools ?? [] });
      void topToolsByUsage(s.dbs.main.db, environmentId, since).then((tools) => usageCache.set(environmentId, { at: s.clock.now(), tools })).catch(() => {});
    }
    return usageCache.get(environmentId)?.tools ?? [];
  };
  let nativeClients: string[] = [];
  const loadNativeClients = () => void s.settings.get('nativeSearchClients').then((v) => (nativeClients = v)).catch(() => {});
  loadNativeClients();
  // console edits and neurouter.yaml reloads change it at runtime
  s.coord.subscribe(SETTINGS_CHANNEL, () => loadNativeClients());
  return [
    async (app) => {
      await mcpRoutes(app, {
        publicUrl: s.config.publicUrl,
        allowedOrigins: s.config.env.MCP_ALLOWED_ORIGINS,
        version: s.version,
        runtime: s.runtime,
        authenticator: s.authenticator,
        pipeline: s.pipeline,
        dispatcher: s.dispatcher,
        tracker: s.tracker,
        audit: s.audit,
        keyring: s.keyring,
        bus: s.bus,
        executorHealthy: () => s.executorHealth.healthy,
        usagePinned,
        nativeSearchClients: () => nativeClients,
        externalIssuer: s.config.externalAs?.issuer ?? null,
        now: () => s.clock.now(),
        onAuthFailure: (reason, method) => s.metrics.authFailure(method, reason),
        tenancy: s.tenancy,
        maintenance: () => s.config.env.NEUROUTER_MAINTENANCE,
        mockNamespaces: s.mockNamespaces,
        ...(s.adminMcp.mode !== 'off' ? { admin: adminRouteHooks(s) } : {}),
      });
    },
    async (app) => {
      await oauthRoutes(app, {
        publicUrl: s.config.publicUrl,
        consentCookie: s.config.cookieNames.consent,
        dcrEnabled: () => s.settings.get('dcrEnabled'),
        clients: s.oauthClients,
        tokens: s.oauthTokens,
        authorization: s.authorization,
        sessions: s.consoleSessions,
        rateLimit: s.coord.rateLimit,
        upstream: s.upstreamOAuth,
        ...(s.mcpOAuth ? { mcpClientMetadata: () => clientMetadataDocument(s.config.publicUrl, s.version) } : {}),
      });
    },
    consolePlugin(s),
    // extension routes (spec §1.4) get the core services
    ...(s.extensions.routes ?? []).map((r) => (app: FastifyInstance) => r(app, s)),
    ...extra,
  ];
}

/** The MCP route's view of the Admin MCP (docs/admin-mcp.md). */
function adminRouteHooks(s: Services): AdminRouteHooks {
  const tools = exposedTools(s.adminHost);
  const accessOf = new Map<string, readonly string[]>();
  for (const { key, def } of ALL_ENDPOINTS) accessOf.set(key, def.access as readonly string[]);
  for (const h of s.extensions.adminApi?.endpoints ?? []) accessOf.set(h.key, h.def.access as readonly string[]);
  return {
    available: async (tenantId) => (await s.adminMcp.enabled(tenantId)) && (await s.adminMcp.systemOf(tenantId)) !== null,
    scopes: async (tenantId, role, granted) => {
      const ceiling = (await s.adminMcp.settingsOf(tenantId)).maxScopes;
      const byRole = adminScopesForRole(role ?? 'viewer');
      const mode = s.adminMcp.mode;
      const grantable = effectiveAdminScopes(byRole, ceiling, mode);
      return { effective: effectiveAdminScopes(granted.filter((g) => byRole.includes(g)), ceiling, mode), grantable };
    },
    requiredScope: (name) => {
      const t = tools.get(name);
      return t ? requiredAdminScope({ tags: toolTags(t.c), risk: { write: t.c.class !== 'R' } }) : undefined;
    },
    roleAllows: (name, role) => {
      const t = tools.get(name);
      if (!t) return true;
      if (t.key.startsWith('admin.')) return t.c.class === 'R' || role !== 'viewer';
      return roleAllows(role ?? null, accessOf.get(t.key) ?? [], (r, cap) => hasCapability(r, cap as Capability));
    },
  };
}
