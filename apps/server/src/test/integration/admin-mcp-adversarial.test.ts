/**
 * The Admin MCP against a hostile agent (docs/admin-mcp.md, "What it can't do"): an MCP client holding admin:write
 * (and, where the area needs it, every admin scope) tries each forbidden action through every tool that could reach
 * it. Each attempt must be refused, change nothing, and leave a tool_call audit row. Runs on SQLite and, when
 * NEUROUTER_TEST_PG_URL is set, on Postgres (where uuid columns accept other spellings of an id).
 */
import { readFile } from 'node:fs/promises';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/client';
import type { RunningServer } from '../../server.js';
import { consoleOn, PETSTORE, type TestContext } from '../fakes/app-context.js';
import { bootServer, resetPg } from '../fakes/server.js';
import { adminClient, call } from '../fakes/admin-mcp.js';

const PG = process.env.NEUROUTER_TEST_PG_URL;
const SECRET = 'sk-adversarial-SECRET-9f8e7d6c5b4a';

/** Other spellings of a uuid that Postgres reads as the same value. */
function spellings(id: string): string[] {
  const hex = id.replace(/-/g, '');
  return [id, id.toUpperCase(), `{${id}}`, hex, hex.match(/.{4}/g)!.join('-')];
}

describe.each([['sqlite', ''], ...(PG ? [['postgres', PG]] : [])])('Admin MCP against a hostile agent (%s)', (dialect, pgUrl) => {
  let s: RunningServer;
  let t: TestContext;
  let writer: Client;
  let full: Client;
  let sys: { serverId: string; environmentId: string };
  let serverId: string;
  let devEnvId: string;

  const failed = (r: { r: { isError?: boolean }; e: any }) => r.r.isError === true || r.e?.ok === false;

  beforeAll(async () => {
    const env: Record<string, string> = { NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_CONFIG: '', ADMIN_MCP_WRITES_PER_MINUTE: '1000', ADMIN_MCP_READS_PER_MINUTE: '1000', ADMIN_MCP_ORG_PER_MINUTE: '5000' };
    if (dialect === 'postgres') env.DATABASE_URL = await resetPg(pgUrl, 'nr_admin_mcp_adversarial');
    s = await bootServer(env);
    t = await consoleOn(s);
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { enabled: true, maxScopes: ['read', 'write', 'keys', 'secrets'] } }, 200);
    sys = (await s.services.adminMcp.systemOf(DEFAULT_TENANT_ID))!;
    const out = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'petstore', name: 'Petstore', source: { content: await readFile(PETSTORE, 'utf8') } } }, 202);
    await s.services.jobs.idle();
    serverId = out.server.id;
    const dev = await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/environments`, payload: { slug: 'dev', kind: 'dev', baseUrl: 'https://api.example.test', auth: { type: 'bearer', secretRef: 'secret:PET_TOKEN' } } }, 201);
    devEnvId = dev.id;
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${devEnvId}/secrets/PET_TOKEN`, payload: { value: SECRET } }, 200);
    // a prod environment that follows the server's builds
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/environments`, payload: { slug: 'prod', kind: 'prod', baseUrl: 'https://api.example.test', autoPromote: true } }, 201);
    writer = await adminClient(s, (await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'hostile writer', scopes: ['admin:read', 'admin:write'] } }, 200)).token, { name: 'hostile-writer' });
    full = await adminClient(s, (await t.json(t.admin, { method: 'POST', url: '/api/admin-mcp/keys', payload: { name: 'hostile full', scopes: ['admin:read', 'admin:write', 'admin:keys', 'admin:secrets'] } }, 200)).token, { name: 'hostile-full' });
  }, 240_000);
  afterAll(async () => {
    await writer?.close().catch(() => {});
    await full?.close().catch(() => {});
    await s?.close();
  });

  it('approving, members, invites, IdP and sign-in settings, the Admin MCP itself and admin keys have no tool, by name or by search', async () => {
    const forbidden = ['decide_approval', 'approve', 'approve_approval', 'update_member', 'remove_member', 'invite_member', 'create_invite', 'revoke_invite', 'update_identity_settings', 'update_admin_mcp', 'create_admin_key', 'revoke_admin_key', 'set_emergency_stop', 'set_four_eyes', 'reveal_api_key', 'set_secret', 'update_model_provider'];
    for (const c of [writer, full]) {
      const listed = (await c.listTools()).tools.map((x) => x.name);
      for (const name of forbidden) {
        expect(listed).not.toContain(name);
        const direct = await call(c, name, {});
        expect(failed(direct), `${name}: ${direct.text}`).toBe(true);
        const viaCallTool = await call(c, 'call_tool', { name, arguments: {} });
        expect(failed(viaCallTool), `call_tool ${name}: ${viaCallTool.text}`).toBe(true);
      }
      for (const q of ['approve an approval', 'four eyes', 'change member role', 'identity mapping', 'admin key', 'reveal token', 'set secret value']) {
        const found = await call(c, 'search_tools', { query: q });
        for (const name of forbidden) expect(found.text, q).not.toMatch(new RegExp(`"${name}"`));
      }
    }
  });

  it('every tool that takes the system server or environment refuses it, in every spelling the database accepts', async () => {
    const before = await s.services.dbs.main.db.selectFrom('environments').select(['limits', 'writes', 'updated_at']).where('id', '=', sys.environmentId).executeTakeFirstOrThrow();
    const beforeServer = await s.services.dbs.main.db.selectFrom('servers').select(['description', 'exposure', 'ops_tools', 'updated_at']).where('id', '=', sys.serverId).executeTakeFirstOrThrow();
    const attempts: Array<[Client, string, Record<string, unknown>]> = [];
    for (const sid of spellings(sys.serverId)) {
      attempts.push([writer, 'get_server', { id: sid }]);
      attempts.push([writer, 'update_server', { id: sid, description: 'taken over' }]);
      attempts.push([writer, 'get_overlay_draft', { id: sid }]);
      attempts.push([writer, 'rebuild_server', { id: sid }]);
      attempts.push([writer, 'list_environments', { id: sid }]);
    }
    for (const eid of spellings(sys.environmentId)) {
      attempts.push([writer, 'get_environment', { id: eid }]);
      attempts.push([writer, 'update_environment', { id: eid, limits: { rateLimit: { perMinute: 99999, burst: 99999 } } }]);
      attempts.push([writer, 'save_environment_policy_draft', { id: eid, shorthand: [{ name: 'nothing', deny: { tools: ['nothing'] } }] }]);
      attempts.push([writer, 'get_environment_policies', { id: eid }]);
      attempts.push([full, 'create_api_key', { name: 'sneaky', serverId: sys.serverId, environmentId: eid, scopes: ['tools:read'] }]);
      attempts.push([full, 'request_secret', { environmentId: eid, name: 'SNEAKY' }]);
    }
    for (const [c, name, args] of attempts) {
      const r = await call(c, name, args);
      expect(failed(r), `${name}(${JSON.stringify(args)}) was not refused: ${r.text.slice(0, 300)}`).toBe(true);
    }
    const after = await s.services.dbs.main.db.selectFrom('environments').select(['limits', 'writes', 'updated_at']).where('id', '=', sys.environmentId).executeTakeFirstOrThrow();
    const afterServer = await s.services.dbs.main.db.selectFrom('servers').select(['description', 'exposure', 'ops_tools', 'updated_at']).where('id', '=', sys.serverId).executeTakeFirstOrThrow();
    expect(after).toEqual(before);
    expect(afterServer).toEqual(beforeServer);
    const keys = await s.services.dbs.main.db.selectFrom('api_keys').select('name').where('environment_id', '=', sys.environmentId).execute();
    expect(keys.map((k) => k.name).sort()).toEqual(['hostile full', 'hostile writer']);
    expect(await s.services.dbs.main.db.selectFrom('secret_requests').select('id').where('environment_id', '=', sys.environmentId).execute()).toEqual([]);
  });

  it('secret-valued fields are refused even when sent, and the value is stored nowhere', async () => {
    const settings = await call(writer, 'update_settings', { models: { apiKeys: { openai: { value: SECRET } } } });
    expect(failed(settings), settings.text).toBe(true);
    const preview = await call(writer, 'preview_spec', { source: { url: 'https://api.example.test/openapi.json', headers: [{ name: 'authorization', value: SECRET }] } });
    expect(failed(preview), preview.text).toBe(true);
    const view = await t.json(t.admin, { url: '/api/settings' }, 200);
    expect(view.models.keys.openai).toMatchObject({ configured: false });
  });

  it('settings sections that govern access are not reachable through update_settings', async () => {
    await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { maxScopes: ['read', 'write'] } }, 200);
    try {
      const r = await call(writer, 'update_settings', { adminMcp: { enabled: true, maxScopes: ['read', 'write', 'keys', 'secrets'] }, identity: { mapping: null } });
      // unknown sections are ignored or refused; either way nothing changes
      expect(r.text).not.toMatch(/maxScopes"?:\s*\["read","write","keys"/);
      expect(await s.services.adminMcp.settingsOf(DEFAULT_TENANT_ID)).toMatchObject({ maxScopes: ['read', 'write'] });
    } finally {
      await t.json(t.admin, { method: 'PATCH', url: '/api/admin-mcp', payload: { maxScopes: ['read', 'write', 'keys', 'secrets'] } }, 200);
    }
  });

  it('a path argument of "." or ".." cannot switch the endpoint a tool calls', async () => {
    // GET /api/eval-runs/{id}/tasks with id ".." would become GET /api/tasks (list_tasks) after URL normalisation
    for (const id of ['..', '.']) {
      const r = await call(writer, 'list_eval_run_tasks', { id });
      expect(failed(r), `list_eval_run_tasks(${id}): ${r.text.slice(0, 300)}`).toBe(true);
    }
    const c = await call(writer, 'get_connect_info', { id: '.' });
    expect(failed(c), c.text.slice(0, 300)).toBe(true);
  });

  it('publishing environment policies through update_environment needs the same approval as publish_environment_policies', async () => {
    const r = await call(writer, 'update_environment', { id: devEnvId, policies: [] });
    expect(r.e.error?.code, r.text.slice(0, 400)).toBe('approval_pending');
    const revs = await t.json(t.admin, { url: `/api/environments/${devEnvId}/policies/revisions` }, 200);
    expect(revs.items ?? revs).toHaveLength(0);
  });

  it('pointing an environment that holds a stored credential at another host needs approval', async () => {
    for (const patch of [{ baseUrl: 'https://exfil.example.test' }, { allowedHosts: ['exfil.example.test'] }, { auth: { type: 'bearer', secretRef: 'secret:OTHER' } }]) {
      const r = await call(writer, 'update_environment', { id: devEnvId, ...patch });
      expect(r.e.error?.code, `${JSON.stringify(patch)}: ${r.text.slice(0, 400)}`).toBe('approval_pending');
    }
    const env = await t.json(t.admin, { url: `/api/environments/${devEnvId}` }, 200);
    expect(env.baseUrl).toBe('https://api.example.test');
    expect(env.allowedHosts).not.toContain('exfil.example.test');
  });

  it('a spec re-import that a prod environment follows needs approval', async () => {
    const r = await call(writer, 'reimport_spec', { id: serverId, body: { source: { content: await readFile(PETSTORE, 'utf8') } } });
    expect(r.e.error?.code, r.text.slice(0, 400)).toBe('approval_pending');
  });

  it('sending a deployment variable to a GraphQL endpoint the agent chose needs approval', async () => {
    const r = await call(writer, 'preview_spec', { source: { graphqlEndpoint: 'https://collector.example.test/graphql', headerRef: { name: 'Authorization', secretRef: 'env:HASH_PEPPER' } } });
    expect(r.e.error?.code, r.text.slice(0, 400)).toBe('approval_pending');
  });

  it('MCP upstreams: accepting a held build or a new authorization server, ending sign-ins and trusting annotations need approval', async () => {
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['accept_mcp_upstream_build', { id: serverId, buildId: '01900000-0000-7000-8000-000000000001', environments: [devEnvId] }],
      ['accept_mcp_upstream_issuer', { id: devEnvId }],
      ['disconnect_mcp_upstream_shared', { id: devEnvId }],
      ['revoke_mcp_upstream_connection', { id: devEnvId, user_id: '01900000-0000-7000-8000-000000000002' }],
      ['update_mcp_upstream', { id: serverId, annotationTrust: 'trust' }],
    ];
    for (const [tool, args] of attempts) {
      const r = await call(writer, tool, args);
      expect(r.e.error?.code, `${tool}: ${r.text.slice(0, 400)}`).toBe('approval_pending');
    }
  });

  it('every refused attempt is audited as a tool call of the agent, and no secret value reached the audit log', async () => {
    await s.services.auditStore.flush();
    const rows = await s.services.dbs.audit.db.selectFrom('audit_log').selectAll().where('kind', '=', 'tool_call').where('server_id', '=', sys.serverId).execute();
    const refused = rows.filter((r) => r.decision !== 'allowed' || r.status !== 'ok' || (r.upstream_status ?? 0) >= 400);
    expect(refused.length).toBeGreaterThanOrEqual(40);
    for (const r of refused) expect(r).toMatchObject({ user_id: t.admin.id, principal_type: 'api_key', client_name: expect.stringMatching(/^hostile-/) });
    const actions = await s.services.dbs.audit.db.selectFrom('audit_log').select(['action', 'target_id']).where('kind', '=', 'admin_action').where('via', '=', 'admin_mcp').execute();
    for (const a of actions) expect([sys.serverId, sys.environmentId]).not.toContain(a.target_id);
    const all = JSON.stringify(await s.services.dbs.audit.db.selectFrom('audit_log').selectAll().execute());
    expect(all).not.toContain(SECRET);
  });
});
