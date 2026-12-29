/**
 * The Admin MCP end to end (docs/admin-mcp.md): an MCP client connected with an admin key sets up a server and an
 * environment, creates an API key (whose token only the reveal page shows), drafts and simulates a policy, and reads
 * traces; risky changes wait for a person's approval; secrets go through the console page; every call is audited
 * with the agent's identity; the emergency switch stops every change.
 */
import { readFile } from 'node:fs/promises';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/client';
import type { RunningServer } from '../../server.js';
import { consoleOn, PETSTORE, type TestContext, type TestUser } from '../fakes/app-context.js';
import { bootServer } from '../fakes/server.js';
import { adminClient, call } from '../fakes/admin-mcp.js';
import { rawMcp } from '../fakes/golden.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';

/** Approves a pending approval as a person in the console (the plan hash they saw). */
async function approve(t: TestContext, who: TestUser, id: string): Promise<void> {
  const a = await t.json(who, { url: `/api/approvals/${id}` }, 200);
  await t.json(who, { method: 'POST', url: `/api/approvals/${id}/decision`, payload: { decision: 'approve', planHash: a.planHash } }, 200);
}

describe('Admin MCP end to end', () => {
  let s: RunningServer;
  let t: TestContext;
  let token: string;
  let agent: Client;
  let serverId: string;
  let devEnvId: string;
  let keyId: string;
  let issuedToken: string;
  const simulations: unknown[] = [];

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_CONFIG: '' }, {
      policies: {
        simulate: async (req) => {
          simulations.push(req);
          return { id: 'sim_e2e', status: 'queued', scope: req.layer.scope, environmentId: req.layer.scope === 'environment' ? req.layer.environmentId : null, createdBy: null, createdAt: new Date(0).toISOString(), finishedAt: null, progress: null, result: null, error: null };
        },
        simulation: async ({ id }) => (id === 'sim_e2e' ? { id, status: 'done', scope: 'environment', environmentId: devEnvId, createdBy: null, createdAt: new Date(0).toISOString(), finishedAt: new Date(0).toISOString(), progress: null, result: null, error: null } : null),
      },
    });
    t = await consoleOn(s);
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true, maxScopes: ['read', 'write', 'keys', 'secrets'] } }, 200);
    const k = await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'e2e agent', scopes: ['admin:read', 'admin:write', 'admin:keys', 'admin:secrets'] } }, 200);
    token = k.token;
    agent = await adminClient(s, token);
  }, 180_000);
  /** The search hit for `name` (search_tools, JSON). */
  async function searchHit(query: string, name: string): Promise<{ name: string; policy?: { status: string; reason: string; conditional?: boolean; when?: string } }> {
    const found = await call(agent, 'search_tools', { query });
    const hit = (found.b.tools as Array<{ name: string; policy?: { status: string; reason: string; conditional?: boolean; when?: string } }>).find((x) => x.name === name);
    expect(hit, found.text).toBeTruthy();
    return hit!;
  }
  afterAll(async () => {
    await agent?.close().catch(() => {});
    await s?.close();
  });

  it('lists admin tools and answers whoami with the scopes in effect', async () => {
    const { tools } = await agent.listTools();
    const names = tools.map((x) => x.name);
    expect(names).toContain('whoami');
    expect(names).not.toContain('decide_approval');
    const who = await call(agent, 'whoami');
    expect(who.r.isError, who.text).toBeFalsy();
    expect(who.b.scopes).toEqual(expect.arrayContaining(['admin:read', 'admin:write', 'admin:keys', 'admin:secrets']));
    expect(who.b).toMatchObject({ role: 'owner', credential: { type: 'admin_key' } });
  });

  it('sets up a server with a dev environment (no approval) and a prod environment (approval)', async () => {
    const content = await readFile(PETSTORE, 'utf8');
    const created = await call(agent, 'create_server', { body: { slug: 'pets', name: 'Pets', source: { content }, environments: [{ slug: 'dev', kind: 'dev', baseUrl: 'mock:' }] } });
    expect(created.r.isError, created.text).toBeFalsy();
    await s.services.jobs.idle();
    const servers = await call(agent, 'list_servers');
    expect(servers.text).toContain('pets');
    expect(servers.text).not.toContain('_admin');
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'pets'))!;
    serverId = srv.id;
    devEnvId = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!.id;

    // no prod environment in the organization: publishing can't change production, so search doesn't ask for an
    // approval; a destructive tool always does
    const publish = await searchHit('publish overlay', 'publish_overlay');
    expect(publish.policy, JSON.stringify(publish)).toBeUndefined();
    const del = await searchHit('delete server', 'delete_server');
    expect(del.policy, JSON.stringify(del)).toEqual({ status: 'approval', reason: "This change can't be undone. Confirm it in Neurouter." });

    const args = { id: serverId, slug: 'prod', kind: 'prod', baseUrl: 'mock:' };
    const pending = await call(agent, 'create_environment', args);
    expect(pending.e.error?.code, pending.text).toBe('approval_pending');
    expect(pending.b.approval.policies.map((p: { policy: string }) => p.policy)).toContain('org:admin-prod');
    expect((await s.services.servers.environments(serverId)).map((e) => e.slug)).not.toContain('prod');
    await approve(t, t.admin, pending.b.approval.approval_id);
    const done = await call(agent, 'create_environment', args);
    expect(done.r.isError, done.text).toBeFalsy();
    expect((await s.services.servers.environments(serverId)).map((e) => e.slug)).toContain('prod');
  });

  it('with a prod environment, search says when publishing needs an approval', async () => {
    const publish = await searchHit('publish overlay', 'publish_overlay');
    expect(publish.policy, JSON.stringify(publish)).toEqual({ status: 'approval', reason: 'This change affects production. Confirm it in Neurouter.', conditional: true, when: 'only when it changes production (a prod environment, or a server a prod environment follows)' });
    // still an approval every time for a destructive tool
    const del = await searchHit('delete server', 'delete_server');
    expect(del.policy).toMatchObject({ status: 'approval', reason: "This change can't be undone. Confirm it in Neurouter." });
    expect(del.policy!.conditional).toBeUndefined();
  });

  it('creates an API key whose token reaches only the reveal page, once', async () => {
    const created = await call(agent, 'create_api_key', { name: 'ci', serverId, environmentId: devEnvId, scopes: ['tools:read'] });
    expect(created.r.isError, created.text).toBeFalsy();
    expect(created.text).not.toMatch(/nrk_live_[0-9A-Z]{10}_[0-9A-Za-z]{40}/);
    expect(created.b.token).toBeUndefined();
    const revealUrl = String(created.b.reveal.url);
    keyId = created.b.key.id;
    expect(revealUrl).toMatch(/\/agent\/reveal\//);
    const revealId = revealUrl.split('/').at(-1)!;
    const view = await t.json(t.admin, { url: `/api/key-reveals/${revealId}` }, 200);
    expect(view).toMatchObject({ status: 'available', key: { id: keyId, name: 'ci' }, client: 'admin-agent' });
    // another member can't open it
    const other = await t.user('other-admin@test.dev', 'admin');
    expect((await t.as(other, { url: `/api/key-reveals/${revealId}` })).statusCode).toBe(403);
    const shown = await t.json(t.admin, { method: 'POST', url: `/api/key-reveals/${revealId}/reveal` }, 200);
    issuedToken = shown.token;
    expect(issuedToken).toMatch(/^nrk_live_/);
    // single use
    expect((await t.as(t.admin, { method: 'POST', url: `/api/key-reveals/${revealId}/reveal` })).statusCode).toBe(409);
    // the key works on its endpoint
    const res = await fetch(`${s.url}/mcp/pets/dev`, { method: 'POST', headers: { authorization: `Bearer ${issuedToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }) });
    expect(res.status).toBe(200);
  });

  it('asks for secrets through the console page; the value never passes through the agent', async () => {
    const asked = await call(agent, 'request_secret', { environmentId: devEnvId, name: 'PETS_TOKEN' });
    expect(asked.r.isError, asked.text).toBeFalsy();
    expect(asked.b).toMatchObject({ status: 'pending', ref: 'secret:PETS_TOKEN' });
    const id = String(asked.b.url).split('/').at(-1)!;
    const page = await t.json(t.admin, { url: `/api/secret-requests/${id}` }, 200);
    expect(page).toMatchObject({ status: 'pending', name: 'PETS_TOKEN', environment: { id: devEnvId }, client: 'admin-agent' });
    // the person enters it on the page (the console's own endpoint, with their session)
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${devEnvId}/secrets/PETS_TOKEN`, payload: { value: 'super-secret-value-123' } }, 200);
    const again = await call(agent, 'request_secret', { environmentId: devEnvId, name: 'PETS_TOKEN' });
    expect(again.b).toMatchObject({ status: 'set', ref: 'secret:PETS_TOKEN', url: null });
    expect(again.text).not.toContain('super-secret-value-123');
    const names = (await agent.listTools()).tools.map((x) => x.name);
    expect(names.some((n) => /^set_.*secret/.test(n))).toBe(false);
  });

  it('a client that supports URL elicitation is sent to the secret page', async () => {
    const c = rawMcp(`${s.url}/mcp/_admin`, token, { headers: { 'mcp-session-id': 'secret-url' } });
    await c.initialize({ elicitation: { url: {} } });
    const r = (await c.call('request_secret', { environmentId: devEnvId, name: 'OTHER_TOKEN' })) as { error?: { code: number; message: string; data: { elicitations: Array<{ mode: string; url: string }> } } };
    expect(r.error?.code).toBe(-32042);
    expect(r.error?.message).toMatch(/enter a value/);
    expect(r.error?.data.elicitations[0]).toMatchObject({ mode: 'url', url: expect.stringMatching(/\/agent\/secret\//) });
  });

  it('drafts and simulates a policy, then reads traces', async () => {
    const draft = await call(agent, 'save_environment_policy_draft', { id: devEnvId, shorthand: [{ name: 'no-deletes', deny: { tools: ['delete_pet'] } }] });
    expect(draft.r.isError, draft.text).toBeFalsy();
    const sim = await call(agent, 'simulate_policy', { scope: 'environment', environmentId: devEnvId, candidate: { kind: 'draft' } });
    expect(sim.r.isError, sim.text).toBeFalsy();
    expect(sim.b).toMatchObject({ id: 'sim_e2e' });
    expect(simulations).toHaveLength(1);
    const tasks = await call(agent, 'list_tasks', {});
    expect(tasks.r.isError, tasks.text).toBeFalsy();
    const audit = await call(agent, 'list_audit', {});
    expect(audit.r.isError, audit.text).toBeFalsy();
  });

  it('edits the overlay draft (also when one exists) and publishes it, without passing an ETag', async () => {
    const op = (d: string) => ({ id: serverId, body: { ops: [{ op: 'set', selector: 'operationId:getPetById', field: 'description', value: d }] } });
    // search doesn't mark a write tool as needing admin:write for an agent that has it
    const found = await call(agent, 'search_tools', { query: 'edit overlay draft' });
    const hit = (found.b.tools as Array<{ name: string; policy?: { reason?: string } }>).find((x) => x.name === 'edit_overlay_draft');
    expect(hit, found.text).toBeTruthy();
    expect(hit!.policy?.reason ?? '', found.text).not.toContain('admin:write');
    const first = await call(agent, 'edit_overlay_draft', op('Look up one pet (first edit).'));
    expect(first.r.isError, first.text).toBeFalsy();
    // a draft exists now: the console API wants its ETag, which the agent can't send
    const second = await call(agent, 'edit_overlay_draft', op('Look up one pet by its id.'));
    expect(second.r.isError, second.text).toBeFalsy();
    // the answer is a summary: the changes and validation, not the YAML
    expect(second.b.yaml, second.text).toBeUndefined();
    expect(second.b).toMatchObject({ changeCount: 1, etag: expect.any(String), validation: { ok: true }, preview: { toolCount: expect.any(Number) } });
    expect(second.b.changes).toEqual([expect.objectContaining({ kind: 'tool', target: 'operationId:getPetById', field: 'description', change: 'added' })]);
    const draft = await t.json(t.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    expect(draft.yaml).toContain('Look up one pet by its id.');
    // fields: ["yaml"] still returns it; fields that match nothing name the fields there are, without the YAML
    const withYaml = await call(agent, 'edit_overlay_draft', { ...op('Look up one pet by its id.'), fields: ['yaml'] });
    expect(withYaml.b.yaml, withYaml.text).toContain('Look up one pet by its id.');
    const none = await call(agent, 'edit_overlay_draft', { ...op('Look up one pet by its id.'), fields: ['nope'] });
    expect(none.b.yaml, none.text).toBeUndefined();
    expect(none.e.hint, none.text).toMatch(/^fields: none of nope exists; showing the default fields. Fields: yaml, /);
    // one entry of the draft, by selector, by the tool's own name, and one the draft doesn't set
    const entry = await call(agent, 'get_overlay_draft', { id: serverId, selector: 'operationId:getPetById' });
    expect(entry.b, entry.text).toEqual({ entry: { selector: 'operationId:getPetById', kind: 'tool', value: { description: 'Look up one pet by its id.' } }, etag: expect.any(String), changeCount: 1, basedOnRev: null });
    const missing = await call(agent, 'get_overlay_draft', { id: serverId, selector: 'operationId:nope' });
    expect(missing.b.entry, missing.text).toEqual({ selector: 'operationId:nope', kind: null, value: null });
    const whole = await call(agent, 'get_overlay_draft', { id: serverId });
    expect(whole.b.yaml, whole.text).toContain('Look up one pet by its id.');
    const args = { id: serverId, message: 'describe get pet (agent)' };
    let pub = await call(agent, 'publish_overlay', args);
    if (pub.e.error?.code === 'approval_pending') {
      await approve(t, t.admin, pub.e.data.approval.approval_id);
      pub = await call(agent, 'publish_overlay', args);
    }
    expect(pub.r.isError, pub.text).toBeFalsy();
    expect(pub.text).toContain('describe get pet (agent)');
    expect(pub.b.yaml).toBeUndefined();
  });

  it('sets response limits through edit_overlay_draft (a strict include) and they hold on tool calls', async () => {
    const ops = [{ op: 'set', selector: 'operationId:findPetsByStatus', field: 'response', value: { include: ['id', 'name'], exclude: ['photoUrls'], strict: true, maxItems: 50 } }];
    const edited = await call(agent, 'edit_overlay_draft', { id: serverId, body: { ops } });
    expect(edited.r.isError, edited.text).toBeFalsy();
    const draft = await t.json(t.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    expect(draft.yaml).toContain('strict: true');
    const args = { id: serverId, message: 'limit pet fields (agent)' };
    let pub = await call(agent, 'publish_overlay', args);
    if (pub.e.error?.code === 'approval_pending') {
      await approve(t, t.admin, pub.e.data.approval.approval_id);
      pub = await call(agent, 'publish_overlay', args);
    }
    expect(pub.r.isError, pub.text).toBeFalsy();
    await s.services.jobs.idle();
    const mcp = rawMcp(`${s.url}/mcp/pets/dev`, issuedToken, { headers: { 'x-neurouter-contract': '2' } });
    await mcp.initialize();
    const env = assertEnvelope((await mcp.call('find_pets_by_status', { status: 'available', fields: ['id', 'status'] })).result, 'find_pets_by_status');
    expect(env.ok, JSON.stringify(env.error)).toBe(true);
    const items = (Array.isArray(env.data) ? env.data : (Object.values(env.data).find(Array.isArray) as Array<Record<string, unknown>>));
    expect(items.length).toBeGreaterThan(0);
    for (const it of items) expect(Object.keys(it)).toEqual(['id']);
    expect(env.hint).toContain("fields: status not available: the overlay limits this tool's items to id, name.");
  });

  it('records every change with the agent identity and never a secret value', async () => {
    await s.services.auditStore.flush();
    const rows = await s.services.dbs.audit.db.selectFrom('audit_log').selectAll().where('kind', '=', 'admin_action').execute();
    const viaAgent = rows.filter((r) => r.via === 'admin_mcp');
    expect(viaAgent.map((r) => r.action)).toEqual(expect.arrayContaining(['servers.create', 'environments.create', 'keys.create', 'secretRequests.create']));
    for (const r of viaAgent) expect(r).toMatchObject({ user_id: t.admin.id, client_name: expect.stringMatching(/-agent$/), principal_type: 'api_key', api_key_id: expect.any(String), request_id: expect.any(String) });
    const all = JSON.stringify(await s.services.dbs.audit.db.selectFrom('audit_log').selectAll().execute());
    expect(all).not.toContain('super-secret-value-123');
    expect(all).not.toContain(issuedToken);
    expect(all).not.toContain(token);
  });

  it('cannot change its own configuration', async () => {
    const sys = (await s.services.adminMcp.systemOf(DEFAULT_TENANT_ID))!;
    const self = await call(agent, 'update_environment', { id: sys.environmentId, limits: { rateLimit: { perMinute: 100000, burst: 100000 } } });
    expect(self.r.isError).toBe(true);
    expect(self.text).toMatch(/own configuration/i);
    const keys = await call(agent, 'list_api_keys', {});
    expect(keys.text).not.toContain(sys.environmentId);
  });

  it('the emergency switch stops every change; reads still work', async () => {
    await t.json(t.admin, { method: 'PUT', url: '/api/admin-mcp/emergency-stop', payload: { enabled: true, reason: 'drill' } }, 200);
    const w = await call(agent, 'update_server', { id: serverId, description: 'changed' });
    expect(w.r.isError).toBe(true);
    const r = await call(agent, 'list_servers');
    expect(r.r.isError, r.text).toBeFalsy();
    await t.json(t.admin, { method: 'PUT', url: '/api/admin-mcp/emergency-stop', payload: { enabled: false } }, 200);
    const w2 = await call(agent, 'update_server', { id: serverId, description: 'changed' });
    expect(w2.r.isError, w2.text).toBeFalsy();
  });

  it('turning the Admin MCP off closes the endpoint', async () => {
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: false } }, 200);
    const res = await fetch(`${s.url}/mcp/_admin`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(res.status).toBe(404);
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true } }, 200);
  });
});
