/**
 * 0.4.0 staging F1: the console's data-plane calls (tool page agent view, Try search_tools, overlay preview sample,
 * environment test call) ran as `userId: 'console'` with `oauthClientId: ''`. Postgres rejects both in the audit uuid
 * columns (22P02), the writer re-queued the batch at the head forever, and every later audit event (key create …)
 * was lost. SQLite accepts any text, so this suite runs on Postgres when NEUROUTER_TEST_PG_URL is set (CI).
 */
import { readFile } from 'node:fs/promises';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, PETSTORE, type TestContext } from '../fakes/app-context.js';
import { resetPg } from '../fakes/server.js';

const PG = process.env.NEUROUTER_TEST_PG_URL;

describe.each([['sqlite', ''], ...(PG ? [['postgres', PG]] : [])])('console actions are audited with the signed-in user (%s)', (dialect, pgUrl) => {
  let t: TestContext;
  beforeAll(async () => {
    const url = dialect === 'postgres' ? await resetPg(pgUrl, 'nr_it_audit_console_actor') : 'sqlite::memory:';
    t = await createTestContext({ DATABASE_URL: url, NEUROUTER_EXECUTOR_MODE: 'off' });
  }, 120_000);
  afterAll(async () => {
    await t?.close();
  });

  it('a tool page, Try search_tools, a preview sample and a test call do not stop later audit events', async () => {
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'petstore', name: 'Petstore', source: { content: await readFile(PETSTORE, 'utf8') } } }, 202);
    await t.s.services.jobs.idle();
    const serverId = created.server.id as string;
    const db = t.s.services.dbs.main.db;
    const mock = await db.selectFrom('environments').select('id').where('server_id', '=', serverId).where('slug', '=', 'mock').executeTakeFirstOrThrow();
    const tool = await db.selectFrom('tools').select(['id', 'name']).where('tenant_id', '=', DEFAULT_TENANT_ID).where('name', '=', 'get_pet_by_id').executeTakeFirstOrThrow();

    // the staging sequence: open the server's tools and a tool page, try search_tools, preview the tool, test-call it
    await t.json(t.admin, { method: 'GET', url: `/api/tools/${tool.id}` }, 200);
    await t.json(t.admin, { method: 'GET', url: `/api/servers/${serverId}/tools/search?q=find%20a%20pet` }, 200);
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/overlay/preview`, payload: { toolName: tool.name } }, 200);
    await t.json(t.admin, { method: 'POST', url: `/api/environments/${mock.id}/test`, payload: { toolName: tool.name, arguments: { pet_id: 1 } } }, 200);
    await t.s.services.auditStore.flush();
    // a later audited action
    const key = await t.json(t.admin, { method: 'POST', url: '/api/keys', payload: { name: 'after-console', serverId, environmentId: mock.id, scopes: ['tools:read'] } }, 201);
    await t.s.services.auditStore.flush();

    const audit = t.s.services.dbs.audit.db;
    const rows = await audit.selectFrom('audit_log').select(['seq', 'kind', 'action', 'tool_name', 'user_id', 'oauth_client_id', 'via', 'principal_type']).orderBy('seq').execute();
    expect(rows.find((r) => r.action === 'api_key.create'), 'the key create after the console calls is audited').toBeTruthy();
    const consoleRows = rows.filter((r) => r.via === 'console');
    // the preview sample and the test call run the tool through the pipeline (search and the agent view are not audited)
    expect(consoleRows.map((r) => r.kind)).toEqual(['tool_call', 'tool_call']);
    // the actor is the signed-in user; a console session has no OAuth client
    for (const r of consoleRows) expect(r).toMatchObject({ user_id: t.admin.id, oauth_client_id: null, principal_type: 'user' });
    expect(rows.filter((r) => r.action === 'audit.write_failed')).toEqual([]);
    expect(t.s.services.auditStore.stats()).toMatchObject({ state: 'ok', queueDepth: 0, quarantined: 0, lastError: null });
    expect(key.key?.id ?? key.id).toBeTruthy();
    const ready = await t.s.app.inject({ method: 'GET', url: '/readyz' });
    expect(JSON.parse(ready.body)).toMatchObject({ audit: 'ok', checks: { auditStore: { ok: true } } });
  }, 120_000);

  it('a rejected event shows up in the audit log and the writer status, and later events keep flowing', async () => {
    const s = t.s.services;
    // a row both dialects reject (CHECK on kind); on Postgres a non-uuid user id is rejected the same way
    s.auditStore.record({ id: crypto.randomUUID(), ts: Date.now(), tenantId: DEFAULT_TENANT_ID, kind: 'not_a_kind' as never, action: 'poison', decision: 'allowed', status: 'ok', ...(dialect === 'postgres' ? { userId: 'console' } : {}) });
    s.audit.admin({ tenantId: DEFAULT_TENANT_ID, actorUserId: t.admin.id, action: 'after.poison', targetType: 'server', targetId: null });
    await s.auditStore.flush();
    const actions = (await s.dbs.audit.db.selectFrom('audit_log').select('action').orderBy('seq', 'desc').limit(2).execute()).map((r) => r.action);
    expect(actions).toEqual(['after.poison', 'audit.write_failed']);
    expect(await t.json(t.admin, { method: 'GET', url: '/api/audit/status' }, 200)).toEqual({ state: 'ok', reason: null, queueDepth: 0, queueMax: 10_000, dropped: 0, quarantined: 1, failingSince: null });
    const verify = await s.auditStore.verify(DEFAULT_TENANT_ID, {});
    expect(verify.ok).toBe(true);
  });
});
