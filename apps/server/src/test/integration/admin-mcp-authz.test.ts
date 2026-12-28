/**
 * Admin MCP authorization (docs/admin-mcp.md, "Safety model"): the user's role and the organization's ceiling bound
 * what an agent can do, scopes gate each area, nothing escalates, organizations stay apart, internal dispatch can't be
 * forged from the network, limits and the deployment switch hold.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { newId } from '../../kernel/lib/ids.js';
import { consoleOn, PETSTORE, type TestContext, type TestUser } from '../fakes/app-context.js';
import { bootServer } from '../fakes/server.js';
import { adminClient, call } from '../fakes/admin-mcp.js';
import { FakeMultiTenantResolver, FakeQuotaEnforcer, RecordingUsageSink, seedMember, seedTenant } from '../fakes/extensions.js';

const B = '00000000-0000-7000-8000-0000000000b7';

async function mcpPost(s: RunningServer, path: string, token: string | null, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${s.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } };

describe('Admin MCP authorization (single organization)', () => {
  let s: RunningServer;
  let t: TestContext;
  let viewer: TestUser;
  let admin2: TestUser;
  let serverId: string;
  let mockEnvId: string;

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_CONFIG: '', ADMIN_MCP_WRITES_PER_MINUTE: '5' });
    t = await consoleOn(s);
    viewer = await t.user('viewer@test.dev', 'viewer');
    admin2 = await t.user('admin2@test.dev', 'admin');
    const out = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'petstore', name: 'Petstore', source: { content: await readFile(PETSTORE, 'utf8') } } }, 202);
    await s.services.jobs.idle();
    serverId = out.server.id;
    mockEnvId = (await s.services.servers.environments(serverId)).find((e) => e.slug === 'mock')!.id;
  }, 180_000);
  afterAll(async () => s?.close());

  it('is off by default and read-only when first enabled', async () => {
    const v = await t.json(t.admin, { url: '/api/admin-mcp' }, 200);
    expect(v).toMatchObject({ mode: 'on', enabled: false, maxScopes: ['read'], url: null });
    // the endpoint does not exist while off
    expect((await mcpPost(s, '/mcp/_admin', 'nrk_live_x', initialize)).status).toBe(404);
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true } }, 200);
    const on = await t.json(t.admin, { url: '/api/admin-mcp' }, 200);
    expect(on).toMatchObject({ enabled: true, maxScopes: ['read'], url: `${s.url}/mcp/_admin` });
    // a key beyond the ceiling is refused
    const r = await t.as(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'too wide', scopes: ['admin:write'] } });
    expect(r.statusCode).toBe(422);
    // enabling compiles the admin build (seconds on a loaded machine)
  }, 60_000);

  it('viewers configure nothing: no settings access, and admin keys never exceed their role', async () => {
    expect((await t.as(viewer, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: false } })).statusCode).toBe(403);
    expect((await t.as(viewer, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'v', scopes: ['admin:read'] } })).statusCode).toBe(403);
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { maxScopes: ['read', 'write', 'keys', 'secrets'] } }, 200);
    // an admin key owned by a viewer (created directly) still acts with the viewer's role: reads only
    const sys = (await s.services.adminMcp.systemOf(DEFAULT_TENANT_ID))!;
    const { token } = await s.services.apiKeys.create({ tenantId: DEFAULT_TENANT_ID, name: 'viewer agent', serverId: sys.serverId, environmentId: sys.environmentId, scopes: ['admin:read', 'admin:write'] as never, ownerUserId: viewer.id });
    const agent = await adminClient(s, token);
    try {
      const who = await call(agent, 'whoami');
      expect(who.b).toMatchObject({ role: 'viewer', scopes: ['admin:read'] });
      const names = (await agent.listTools()).tools.map((x) => x.name);
      expect(names).not.toContain('create_server');
      const w = await call(agent, 'create_environment', { id: serverId, slug: 'nope', kind: 'dev', baseUrl: 'mock:' });
      expect(w.r.isError).toBe(true);
      expect((await s.services.servers.environments(serverId)).map((e) => e.slug)).not.toContain('nope');
    } finally {
      await agent.close();
    }
  });

  it('scopes gate each area: read-only keys read, write keys write but manage no keys or secrets', async () => {
    const read = (await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'reader', scopes: ['admin:read'] } }, 200)).token;
    const write = (await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'writer', scopes: ['admin:read', 'admin:write'] } }, 200)).token;
    const r = await adminClient(s, read);
    const w = await adminClient(s, write);
    try {
      expect((await call(r, 'list_servers')).r.isError).toBeFalsy();
      const denied = await call(r, 'update_server', { id: serverId, description: 'x' });
      expect(denied.r.isError).toBe(true);
      const ok = await call(w, 'update_server', { id: serverId, description: 'by the writer' });
      expect(ok.r.isError, ok.text).toBeFalsy();
      const key = await call(w, 'create_api_key', { name: 'k', serverId, environmentId: mockEnvId, scopes: ['tools:read'] });
      expect(key.r.isError).toBe(true);
      expect(key.text).toMatch(/admin:keys/);
      const secret = await call(w, 'request_secret', { environmentId: mockEnvId, name: 'X_TOKEN' });
      expect(secret.r.isError).toBe(true);
      expect(secret.text).toMatch(/admin:secrets/);
    } finally {
      await r.close();
      await w.close();
    }
  });

  it('no escalation: keys the agent creates stay within the console rules, and it cannot approve its own request', async () => {
    const all = (await t.json(admin2, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'admin2 agent', scopes: ['admin:read', 'admin:write', 'admin:keys'] } }, 200)).token;
    const agent = await adminClient(s, all);
    try {
      // the approval the agent triggers can't be decided with its token: no tool, and the internal call refuses the endpoint
      const names = (await agent.listTools()).tools.map((x) => x.name);
      for (const forbidden of ['decide_approval', 'update_member', 'remove_member', 'invite_member', 'update_identity_settings', 'update_admin_mcp']) expect(names).not.toContain(forbidden);
      const del = await call(agent, 'delete_environment', { id: mockEnvId, confirm: 'mock' });
      expect(del.e.error?.code, del.text).toBe('approval_pending');
      // a person other than the requester may approve; the agent's own credential has no path to it
      const id = del.b.approval.approval_id as string;
      const a = await t.json(t.admin, { url: `/api/approvals/${id}` }, 200);
      expect(a.status).toBe('pending');
    } finally {
      await agent.close();
    }
  });

  it('deleting a server with a prod environment needs an owner: an admin can\'t approve it, the owner can', async () => {
    const out = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'doomed', name: 'Doomed', source: { content: await readFile(PETSTORE, 'utf8') } } }, 202);
    await s.services.jobs.idle();
    const doomed = out.server.id as string;
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${doomed}/environments`, payload: { slug: 'prod', name: 'Prod', kind: 'prod', baseUrl: 'https://api.example.test' } }, 201);
    const token = (await t.json(admin2, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'deleter', scopes: ['admin:read', 'admin:write'] } }, 200)).token;
    const agent = await adminClient(s, token);
    try {
      const args = { id: doomed, confirm: 'doomed' };
      const pending = await call(agent, 'delete_server', args);
      expect(pending.e.error?.code, pending.text).toBe('approval_pending');
      expect(pending.b.approval.policies.map((p: { policy: string }) => p.policy)).toEqual(expect.arrayContaining(['org:admin-owner', 'org:admin-destructive']));
      const id = pending.b.approval.approval_id as string;
      const view = await t.json(admin2, { url: `/api/approvals/${id}` }, 200);
      const byAdmin = await t.as(admin2, { method: 'POST', url: `/api/approvals/${id}/decision`, payload: { decision: 'approve', planHash: view.planHash } });
      // the admin's decision counts for the destructive rule only; the owner rule stays open
      if (byAdmin.statusCode === 200) expect(JSON.parse(byAdmin.body).status).toBe('pending');
      else expect(byAdmin.statusCode).toBeGreaterThanOrEqual(400);
      const after = await t.json(t.admin, { url: `/api/approvals/${id}` }, 200);
      expect(after.status).toBe('pending');
      expect(after.requirements.find((r: { policy: string }) => r.policy === 'org:admin-owner')).toMatchObject({ approvals: 0 });
      expect((await call(agent, 'delete_server', args)).e.error?.code).toBe('approval_pending');
      expect(await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'doomed')).toBeTruthy();
      const ownerView = await t.json(t.admin, { url: `/api/approvals/${id}` }, 200);
      await t.json(t.admin, { method: 'POST', url: `/api/approvals/${id}/decision`, payload: { decision: 'approve', planHash: ownerView.planHash } }, 200);
      const done = await call(agent, 'delete_server', args);
      expect(done.r.isError, done.text).toBeFalsy();
    } finally {
      await agent.close();
    }
  });

  it('internal dispatch headers from the network are refused', async () => {
    for (const h of [{ 'x-neurouter-internal': 'guess' }, { 'x-neurouter-admin-call': 'guess' }, { 'x-neurouter-internal': 'a', 'x-neurouter-admin-call': 'b' }]) {
      const r = await s.app.inject({ method: 'GET', url: '/api/servers', headers: h });
      expect(r.statusCode).toBe(400);
    }
    expect(s.services.adminCalls.size).toBe(0);
  });

  it('admin credentials work only on the Admin MCP, gateway credentials never there', async () => {
    const adminKey = (await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'scoped', scopes: ['admin:read'] } }, 200)).token;
    expect((await mcpPost(s, '/mcp/petstore/mock', adminKey, initialize)).status).toBe(401);
    const gateway = await s.services.apiKeys.create({ tenantId: DEFAULT_TENANT_ID, name: 'gw', serverId, environmentId: mockEnvId, scopes: ['tools:read'], ownerUserId: t.admin.id });
    expect((await mcpPost(s, '/mcp/_admin', gateway.token, initialize)).status).toBe(401);
    // the system server is not reachable through the generic route
    expect((await mcpPost(s, '/mcp/_admin/admin', adminKey, initialize)).status).toBe(404);
    // and is not listed with the organization's servers
    const list = await t.json(t.admin, { url: '/api/servers' }, 200);
    expect(JSON.stringify(list)).not.toContain('_admin');
    // its keys are listed on Settings → Agents only
    expect(JSON.stringify(await t.json(t.admin, { url: '/api/keys' }, 200))).not.toContain('scoped');
  });

  it('the console cannot change the system server through generic endpoints either', async () => {
    const sys = (await s.services.adminMcp.systemOf(DEFAULT_TENANT_ID))!;
    const r = await t.as(t.admin, { method: 'PATCH', url: `/api/environments/${sys.environmentId}`, payload: { limits: { rateLimit: { perMinute: 99999, burst: 99999 } } } });
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.body)).toMatchObject({ reason: 'admin_mcp_self' });
    const d = await t.as(t.admin, { method: 'DELETE', url: `/api/servers/${sys.serverId}?confirm=_admin` });
    expect(d.statusCode).toBe(403);
  });

  it('writes are rate limited per credential', async () => {
    const k = (await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'busy', scopes: ['admin:read', 'admin:write'] } }, 200)).token;
    const agent = await adminClient(s, k);
    try {
      const codes: string[] = [];
      for (let i = 0; i < 7; i++) codes.push((await call(agent, 'update_server', { id: serverId, description: `n${i}` })).e.error?.code ?? 'ok');
      expect(codes.slice(0, 5)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
      expect(codes.slice(5)).toEqual(['rate_limited', 'rate_limited']);
      // reads have their own budget
      expect((await call(agent, 'list_servers')).r.isError).toBeFalsy();
    } finally {
      await agent.close();
    }
  });

  it('turning it off revokes access; admin keys stop working until it is on again', async () => {
    const k = (await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'off-test', scopes: ['admin:read'] } }, 200)).token;
    expect((await mcpPost(s, '/mcp/_admin', k, initialize)).status).toBe(200);
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: false } }, 200);
    expect((await mcpPost(s, '/mcp/_admin', k, initialize)).status).toBe(404);
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true } }, 200);
    expect((await mcpPost(s, '/mcp/_admin', k, initialize)).status).toBe(200);
  });
});

describe('Admin MCP deployment switches', () => {
  it('NEUROUTER_ADMIN_MCP=read: write scopes are ignored', async () => {
    const s = await bootServer({ NEUROUTER_ADMIN_MCP: 'read', NEUROUTER_CONFIG: '' });
    try {
      const t = await consoleOn(s);
      await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true, maxScopes: ['read', 'write'] } }, 200);
      const sys = (await s.services.adminMcp.systemOf(DEFAULT_TENANT_ID))!;
      const { token } = await s.services.apiKeys.create({ tenantId: DEFAULT_TENANT_ID, name: 'w', serverId: sys.serverId, environmentId: sys.environmentId, scopes: ['admin:read', 'admin:write'] as never, ownerUserId: t.admin.id });
      const agent = await adminClient(s, token);
      const who = await call(agent, 'whoami');
      expect(who.b.scopes).toEqual(['admin:read']);
      const w = await call(agent, 'create_server', { body: { slug: 'xyz-server', name: 'x', source: { content: await readFile(PETSTORE, 'utf8') } } });
      expect(w.r.isError).toBe(true);
      await agent.close();
    } finally {
      await s.close();
    }
  }, 120_000);

  it('NEUROUTER_ADMIN_MCP=off (default): no endpoint and the settings API answers 404', async () => {
    const s = await bootServer({ NEUROUTER_CONFIG: '' });
    try {
      const t = await consoleOn(s);
      expect((await t.as(t.admin, { url: '/api/admin-mcp' })).statusCode).toBe(404);
      expect((await mcpPost(s, '/mcp/_admin', 'nrk_live_x', initialize)).status).toBe(404);
      expect((await t.json(t.admin, { url: '/api/me' }, 200)).features.adminMcp).toEqual({ mode: 'off', enabled: false });
    } finally {
      await s.close();
    }
  }, 120_000);

  it('NEUROUTER_POLICIES=off: admin writes are refused, reads work', async () => {
    const s = await bootServer({ NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_POLICIES: 'off', NEUROUTER_CONFIG: '' });
    try {
      const t = await consoleOn(s);
      await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true, maxScopes: ['read', 'write'] } }, 200);
      const { token } = await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'p', scopes: ['admin:read', 'admin:write'] } }, 200);
      const agent = await adminClient(s, token);
      expect((await call(agent, 'list_servers')).r.isError).toBeFalsy();
      const w = await call(agent, 'create_server', { body: { slug: 'xyz-server', name: 'x', source: { content: await readFile(PETSTORE, 'utf8') } } });
      expect(w.r.isError).toBe(true);
      expect(w.text).toMatch(/policies are off/);
      await agent.close();
    } finally {
      await s.close();
    }
  }, 120_000);
});

describe('Admin MCP and plan quotas', () => {
  it('admin calls are neither checked against tool-call quotas nor metered as tool calls, and the host sets the limits', async () => {
    const quotas = new FakeQuotaEnforcer().deny('tool_call');
    const usage = new RecordingUsageSink();
    const s = await bootServer({ NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_CONFIG: '' }, { quotas, usage, adminApi: { limits: async () => ({ readsPerMinute: 2, writesPerMinute: 1, orgPerMinute: 100 }) } });
    try {
      const t = await consoleOn(s);
      await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true } }, 200);
      const { token } = await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'q', scopes: ['admin:read'] } }, 200);
      const agent = await adminClient(s, token);
      const first = await call(agent, 'list_servers');
      expect(first.r.isError, first.text).toBeFalsy();
      expect((await call(agent, 'list_servers')).r.isError).toBeFalsy();
      // the host's limit (2 reads per minute), not the default 120
      expect((await call(agent, 'list_servers')).e.error?.code).toBe('rate_limited');
      await agent.close();
      await s.services.auditStore.flush();
      expect(quotas.calls.filter((c) => c.op.kind === 'tool_call')).toEqual([]);
      expect(usage.events.filter((e) => e.meter === 'tool_calls')).toEqual([]);
    } finally {
      await s.close();
    }
  }, 120_000);
});

describe('Admin MCP tenant isolation', () => {
  let dir: string;
  let s: RunningServer;
  let t: TestContext;
  let bob: TestUser;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nr-admin-xt-'));
    const url = `sqlite:${join(dir, 'db.sqlite')}`;
    const tenancy = new FakeMultiTenantResolver(url);
    s = await bootServer({ NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_CONFIG: '', DATABASE_URL: url }, { tenancy });
    t = await consoleOn(s);
    const db = s.services.dbs.main.db;
    await seedTenant(db, B, 'beta', 'Beta');
    await seedMember(db, { tenantId: B, email: 'bob@beta.test', role: 'owner', userId: newId(), name: 'bob' });
    bob = await t.user('bob@beta.test', 'admin');
  }, 180_000);
  afterAll(async () => {
    await s?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const as = (u: TestUser, tenant: 'default' | 'beta', opts: Parameters<TestContext['as']>[1]) => t.as(u, { ...opts, headers: { ...(opts.headers ?? {}), 'x-neurouter-tenant': tenant } });

  it('each organization has its own Admin MCP; a key of one is refused by the other', async () => {
    await as(t.admin, 'default', { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true } });
    await as(bob, 'beta', { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true } });
    const a = JSON.parse((await as(t.admin, 'default', { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'a', scopes: ['admin:read'] } })).body);
    const b = JSON.parse((await as(bob, 'beta', { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'b', scopes: ['admin:read'] } })).body);
    expect((await mcpPost(s, '/mcp/default/_admin', a.token, initialize)).status).toBe(200);
    expect((await mcpPost(s, '/mcp/beta/_admin', b.token, initialize)).status).toBe(200);
    expect((await mcpPost(s, '/mcp/beta/_admin', a.token, initialize)).status).toBe(401);
    expect((await mcpPost(s, '/mcp/default/_admin', b.token, initialize)).status).toBe(401);
    // the PRM of each names its own resource
    const prm = await (await fetch(`${s.url}/.well-known/oauth-protected-resource/mcp/beta/_admin`)).json();
    expect(prm).toMatchObject({ resource: `${s.url}/mcp/beta/_admin`, scopes_supported: ['admin:read', 'admin:write', 'admin:keys', 'admin:secrets'] });
    // an agent of beta sees only beta
    const agent = await adminClient(s, b.token, { path: '/mcp/beta/_admin' });
    const who = await call(agent, 'whoami');
    expect(who.b.organization.slug).toBe('beta');
    await agent.close();
  });

  it('admin keys, grants, secret requests and key reveals of one organization answer 404 in another', async () => {
    const bKeys = JSON.parse((await as(bob, 'beta', { url: '/api/admin-mcp' })).body).keys as Array<{ id: string }>;
    const r = await as(t.admin, 'default', { method: 'POST', url: `/api/admin-mcp/keys/${bKeys[0]!.id}/revoke` });
    expect(r.statusCode).toBe(404);
    const reqId = newId();
    const db = s.services.dbs.main.db;
    const sysB = (await s.services.adminMcp.systemOf(B))!;
    await db.insertInto('secret_requests').values({ id: reqId, tenant_id: B, user_id: bob.id, server_id: sysB.serverId, environment_id: sysB.environmentId, name: 'X', credential_key: null, client_name: null, status: 'pending', created_at: Date.now(), expires_at: Date.now() + 60_000 }).execute();
    expect((await as(t.admin, 'default', { url: `/api/secret-requests/${reqId}` })).statusCode).toBe(404);
    expect((await as(bob, 'beta', { url: `/api/secret-requests/${reqId}` })).statusCode).toBe(200);
    expect((await as(t.admin, 'default', { url: `/api/key-reveals/${newId()}` })).statusCode).toBe(404);
    expect((await as(t.admin, 'default', { method: 'DELETE', url: `/api/admin-mcp/grants/${newId()}` })).statusCode).toBe(404);
  });

  it('hand-off links name their organization (?org=), so a tab on another organization opens them in the right one', async () => {
    await as(bob, 'beta', { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true, maxScopes: ['read', 'write', 'keys', 'secrets'] } });
    const b = JSON.parse((await as(bob, 'beta', { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'links', scopes: ['admin:read', 'admin:write', 'admin:keys', 'admin:secrets'] } })).body);
    const out = JSON.parse((await as(bob, 'beta', { method: 'POST', url: '/api/servers', payload: { slug: 'petstore', name: 'Petstore', source: { content: await readFile(PETSTORE, 'utf8') } } })).body);
    await s.services.jobs.idle();
    const mock = (await s.services.servers.environments(out.server.id)).find((e) => e.slug === 'mock')!;
    const agent = await adminClient(s, b.token, { path: '/mcp/beta/_admin' });
    try {
      const secret = await call(agent, 'request_secret', { environmentId: mock.id, name: 'LINK_TOKEN' });
      expect(String(secret.b.url)).toMatch(/\/agent\/secret\/[^/?]+\?org=beta$/);
      const key = await call(agent, 'create_api_key', { name: 'linked', serverId: out.server.id, environmentId: mock.id, scopes: ['tools:read'] });
      expect(String(key.b.reveal.url)).toMatch(/\/agent\/reveal\/[^/?]+\?org=beta$/);
      // the link's organization is the one its page resolves (the console stores ?org= for the tab and sends it as the tenant)
      const id = String(secret.b.url).split('/').at(-1)!.split('?')[0]!;
      const page = JSON.parse((await as(bob, 'beta', { url: `/api/secret-requests/${id}` })).body);
      expect(page).toMatchObject({ organization: { id: B }, environment: { id: mock.id, baseUrl: 'mock:' } });
    } finally {
      await agent.close();
    }
  });
});
