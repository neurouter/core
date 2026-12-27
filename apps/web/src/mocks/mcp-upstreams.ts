/**
 * Mock MCP-upstream endpoints (docs/mcp-upstreams.md). The demo data has no MCP-upstream servers, so these answer
 * like a deployment where none exists: quiet views for the reads, 409 for changes to a server or environment that is
 * not an MCP upstream.
 */
import type { MockDb } from './db';
import { problem } from './fixtures';

type Ctx = { request: Request; params: Record<string, string | readonly string[] | undefined> };

export function mcpUpstreamFixtures(db: MockDb) {
  const p = (ctx: Ctx, k: string) => String(ctx.params[k] ?? '');
  const notFound = (what: string) => problem(404, 'not_found', 'Not found', `${what} not found`);
  const server = (ctx: Ctx) => {
    const s = db.servers.find((x) => x.seed.id === p(ctx, 'id'));
    return s ? problem(409, 'conflict', 'Conflict', 'This server is not an MCP upstream') : notFound('Server');
  };
  const env = (ctx: Ctx) => {
    const e = db.servers.flatMap((s) => s.envs).find((x) => x.id === p(ctx, 'id'));
    return e ? problem(409, 'conflict', 'Conflict', 'This environment does not use MCP OAuth (mcp_oauth)') : notFound('Environment');
  };
  return {
    'mcpUpstreams.sync': server,
    // GETs answer a quiet view (the console only asks for MCP-upstream servers)
    'mcpUpstreams.get': (ctx: Ctx) => {
      const s = db.servers.find((x) => x.seed.id === p(ctx, 'id'));
      return {
        serverId: p(ctx, 'id'),
        config: { url: 'https://mcp.example.com/mcp', transport: 'auto', sync: { interval: '6h', accept: 'additive' }, annotationTrust: 'verify', sourceEnvironmentId: null },
        probe: null,
        instructions: null,
        lastSyncAt: null,
        lastSyncError: null,
        nextSyncAt: null,
        environments: (s?.envs ?? []).map((e) => ({ id: e.id, slug: e.slug, kind: e.kind, buildId: e.build?.id ?? null, pendingBuildId: null, pendingChanges: [], drift: [], blockedTools: [] })),
      };
    },
    'mcpUpstreams.update': server,
    'mcpUpstreams.accept': server,
    'mcpUpstreams.authDiscovery': () => ({ status: 'unknown', error: null, resource: null, issuer: null, proposedIssuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationMethods: [], registered: null, scopesSupported: [], pkceS256: false, issParameterSupported: false, redirectUri: `${location.origin}/oauth/upstream/callback`, clientMetadataUrl: `${location.origin}/oauth/client-metadata.json`, fetchedAt: null }),
    'mcpUpstreams.authRefresh': env,
    'mcpUpstreams.acceptIssuer': env,
    'mcpUpstreams.sharedConnect': env,
    'mcpUpstreams.sharedDisconnect': env,
    'mcpUpstreams.connections': () => ({ items: [] }),
    'mcpUpstreams.revokeConnection': env,
  };
}
