import type { FastifyInstance } from 'fastify';
import { installWebAuth } from '../auth/guards.js';
import { adminMcpRoutes } from './routes/admin-mcp.js';
import type { ApiContext } from './context.js';
import { authRoutes } from './routes/auth.js';
import { serverRoutes } from './routes/servers.js';
import { toolRoutes } from './routes/tools.js';
import { overlayRoutes } from './routes/overlays.js';
import { environmentRoutes } from './routes/environments.js';
import { policyRoutes } from './routes/policies.js';
import { keyRoutes } from './routes/keys.js';
import { taskRoutes } from './routes/tasks.js';
import { inboxRoutes } from './routes/inbox.js';
import { approvalRoutes } from './routes/approvals.js';
import { metricsRoutes } from './routes/metrics.js';
import { auditRoutes } from './routes/audit.js';
import { settingsRoutes } from './routes/settings.js';
import { memberRoutes } from './routes/members.js';
import { publicRoutes } from './routes/public.js';
import { evalsRoutes } from './routes/evals.js';
import { mcpUpstreamRoutes } from './routes/mcp-upstreams.js';

/** Signature of every console route module. */
export type ApiRouteModule = (app: FastifyInstance, c: ApiContext) => Promise<void>;

/**
 * Every console route module, statically imported: the production bundle (dist-bundle/) does not
 * follow a dynamic `import()` of a computed relative path, so a module loaded that way silently
 * vanished from the image (the evals routes, 0.2.0–0.3.5).
 */
export const ROUTE_MODULES: ApiRouteModule[] = [authRoutes, serverRoutes, toolRoutes, overlayRoutes, environmentRoutes, policyRoutes, keyRoutes, taskRoutes, inboxRoutes, approvalRoutes, metricsRoutes, auditRoutes, settingsRoutes, memberRoutes, publicRoutes, evalsRoutes, mcpUpstreamRoutes, adminMcpRoutes];

/** Console REST API (§14): session/CSRF/access gate, then every route module. */
export async function apiPlugin(app: FastifyInstance, c: ApiContext): Promise<void> {
  // R-08: `content-type: application/json` with an empty body (a DELETE, a POST whose body is all optional) is no
  // body, not a 400; any other text is parsed as Fastify's default JSON parser does (this scope only)
  const json = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => (typeof body === 'string' && body.trim() === '' ? done(null, undefined) : json(req, body as string, done)));
  installWebAuth(app, { db: c.dbs.main.db, sessions: c.sessions, audit: c.audit, demoReadOnly: c.config.env.NEUROUTER_DEMO_READ_ONLY, tenancy: c.tenancy, maintenance: c.config.env.NEUROUTER_MAINTENANCE, ...(c.adminMcp && c.adminCalls ? { admin: { calls: c.adminCalls, systemOf: (t: string) => c.adminMcp!.systemOf(t), ...(c.adminHost ? { host: c.adminHost } : {}) } } : {}) });
  for (const m of ROUTE_MODULES) await m(app, c);
}
