import type { FastifyInstance, FastifyRequest } from 'fastify';
import { api, hasCapability } from '@neurouter/shared';
import { AppError } from '../../../kernel/lib/errors.js';
import { requireTenant, requireUser, tenantOf } from '../../auth/guards.js';
import { EnvironmentsService } from '../../environments/environments.service.js';
import type { ApiContext, McpUpstreams } from '../context.js';
import { route } from '../routes.js';
import { serverOr404 } from './servers.js';

/** 422 `feature_disabled` unless `NEUROUTER_MCP_UPSTREAMS=on` (docs/mcp-upstreams.md). */
export function mcpOr422(c: ApiContext): McpUpstreams {
  if (!c.mcpUpstreams) throw new AppError('feature_disabled', 'MCP upstreams are turned off on this deployment. Set NEUROUTER_MCP_UPSTREAMS=on to import MCP servers.', { extensions: { feature: 'mcp_upstreams', env: 'NEUROUTER_MCP_UPSTREAMS' } });
  return c.mcpUpstreams;
}

/** MCP upstreams: sync, drift and review, OAuth discovery, the shared connection and who is connected. */
export async function mcpUpstreamRoutes(app: FastifyInstance, c: ApiContext): Promise<void> {
  const db = c.dbs.main.db;
  const envOf = async (req: FastifyRequest, id: string) => new EnvironmentsService(db, c.clock, c.coord, c.config, tenantOf(req)).get(id);
  const isAdmin = (req: FastifyRequest) => hasCapability(requireTenant(req).role ?? 'viewer', 'settings:write');

  route(app, 'mcpUpstreams.sync', api.mcpUpstreams.sync, async (req, reply) => {
    const u = requireUser(req);
    const tenantId = tenantOf(req);
    // another tenant's server reads as an unknown one, whatever the feature switch says
    await serverOr404(c, req, req.params.id);
    const m = mcpOr422(c);
    // the server must be an MCP upstream before a job starts (409 otherwise)
    await m.sync.view(tenantId, req.params.id);
    const serverId = req.params.id;
    // one manual sync per server per minute: a 429 here, not a failed job
    m.sync.takeManualSlot(serverId);
    const jobId = await c.jobs.start(tenantId, 'spec_reimport', { serverId, mcp: true }, u.id, () => m.sync.sync(tenantId, serverId, u.id, { reason: 'manual' }));
    reply.status(202);
    return { jobId, status: 'running' as const };
  });

  route(app, 'mcpUpstreams.get', api.mcpUpstreams.get, async (req) => {
    await serverOr404(c, req, req.params.id);
    return mcpOr422(c).sync.view(tenantOf(req), req.params.id);
  });

  route(app, 'mcpUpstreams.update', api.mcpUpstreams.update, async (req) => {
    const u = requireUser(req);
    await serverOr404(c, req, req.params.id);
    return mcpOr422(c).sync.update(tenantOf(req), req.params.id, req.body, { id: u.id, admin: isAdmin(req) });
  });

  route(app, 'mcpUpstreams.accept', api.mcpUpstreams.accept, async (req) => {
    const u = requireUser(req);
    await serverOr404(c, req, req.params.id);
    const m = mcpOr422(c);
    await m.sync.accept(tenantOf(req), req.params.id, req.body.buildId, req.body.environments, u.id);
    return m.sync.view(tenantOf(req), req.params.id);
  });

  route(app, 'mcpUpstreams.authDiscovery', api.mcpUpstreams.authDiscovery, async (req) => {
    const e = await envOf(req, req.params.id);
    return mcpOr422(c).oauth.discoveryView(e.tenant_id, e.id);
  });

  route(app, 'mcpUpstreams.authRefresh', api.mcpUpstreams.authRefresh, async (req) => {
    const e = await envOf(req, req.params.id);
    return mcpOr422(c).oauth.discoveryView(e.tenant_id, e.id, { force: true });
  });

  route(app, 'mcpUpstreams.acceptIssuer', api.mcpUpstreams.acceptIssuer, async (req) => {
    const u = requireUser(req);
    const e = await envOf(req, req.params.id);
    return mcpOr422(c).oauth.acceptIssuer(e.tenant_id, e.id, u.id);
  });

  route(app, 'mcpUpstreams.sharedConnect', api.mcpUpstreams.sharedConnect, async (req) => {
    const u = requireUser(req);
    if (!isAdmin(req)) throw AppError.forbidden('Only an administrator connects the shared upstream account');
    const e = await envOf(req, req.params.id);
    return { authorizeUrl: await mcpOr422(c).oauth.sharedConnect(e.tenant_id, e.id, u) };
  });

  route(app, 'mcpUpstreams.sharedDisconnect', api.mcpUpstreams.sharedDisconnect, async (req) => {
    const u = requireUser(req);
    if (!isAdmin(req)) throw AppError.forbidden('Only an administrator disconnects the shared upstream account');
    const e = await envOf(req, req.params.id);
    await mcpOr422(c).oauth.sharedDisconnect(e.tenant_id, e.id, u.id);
  });

  route(app, 'mcpUpstreams.connections', api.mcpUpstreams.connections, async (req) => {
    const e = await envOf(req, req.params.id);
    return { items: await mcpOr422(c).oauth.connections(e.tenant_id, e.id) };
  });

  route(app, 'mcpUpstreams.revokeConnection', api.mcpUpstreams.revokeConnection, async (req) => {
    const u = requireUser(req);
    const e = await envOf(req, req.params.id);
    await mcpOr422(c).oauth.revoke(e.tenant_id, e.id, req.params.userId, u.id);
  });
}
