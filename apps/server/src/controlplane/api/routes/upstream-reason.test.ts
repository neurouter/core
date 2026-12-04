import { createServer, type Server } from 'node:http';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Client } from '@modelcontextprotocol/client';
import { bootServer, keyFor, mcpClient } from '../../../test/fakes/server.js';
import { consoleOn, type TestContext } from '../../../test/fakes/app-context.js';

const REASON = 'Resource not accessible with Test Account Credentials';

/** A 403 whose body says why: the agent, the audit row, the trace timeline and the call drawer all keep the reason. */
describe('upstream 403 reason', () => {
  let t: TestContext;
  let c: Client;
  let api: Server;
  beforeAll(async () => {
    api = createServer((_req, res) => {
      res.statusCode = 403;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 20008, message: REASON, more_info: 'https://api.example.test/errors/20008', status: 403 }));
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    t = await consoleOn(await bootServer({ UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' }));
    const serverId = (await t.s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!.id;
    const port = (api.address() as { port: number }).port;
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/environments`, payload: { slug: 'live', kind: 'dev', baseUrl: `http://127.0.0.1:${port}/api/v3`, allowHttp: true } }, 201);
    c = await mcpClient(t.s, 'petstore', 'live', await keyFor(t.s, 'petstore', 'live', ['tools:read']));
  }, 90_000);
  afterAll(async () => {
    await c?.close().catch(() => {});
    await t?.close();
    api?.close();
  });

  it('is in the audit row, the timeline and the call detail', async () => {
    const begin = await c.callTool({ name: 'neurouter_begin_task', arguments: { goal: 'Fetch a pet with test credentials' } });
    const taskId = (begin.structuredContent as { task_id: string }).task_id;
    const r = await c.callTool({ name: 'get_pet_by_id', arguments: { pet_id: 1 } });
    expect(r.isError).toBe(true);
    await t.s.services.auditStore.flush();
    const audit = await t.json(t.admin, { url: '/api/audit?tool=get_pet_by_id' }, 200);
    const row = audit.items.find((x: any) => x.tool === 'get_pet_by_id' && x.status !== 'ok');
    expect(row.errorMessage).toBe(`The API answered 403 for get_pet_by_id: ${REASON}`);
    const d = await t.json(t.admin, { url: `/api/tasks/${taskId}` }, 200);
    const call = d.timeline.find((x: any) => x.kind === 'call' && x.tool === 'get_pet_by_id');
    expect(call.error).toMatchObject({ code: 'upstream_auth', message: expect.stringContaining(REASON) });
    const cd = await t.json(t.admin, { url: `/api/calls/${call.auditId}` }, 200);
    expect(cd.error.message).toContain(REASON);
    // P1b-12: a 403 is no verdict on the credential (it was accepted; this request is not allowed)
    expect(cd.error.title).toBe('Upstream denied access');
  });
});
