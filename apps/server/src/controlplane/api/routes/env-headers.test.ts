import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, importPetstore, type TestContext } from '../../../test/fakes/app-context.js';

/** P1-16: static environment headers: name rules, stored-secret values resolved per call, never returned. */
describe('static environment headers', () => {
  let t: TestContext;
  let api: Server;
  let envId: string;
  const seen: IncomingHttpHeaders[] = [];
  beforeAll(async () => {
    api = createServer((req, res) => {
      seen.push(req.headers);
      res.setHeader('content-type', 'application/json');
      res.end('{"id":1,"name":"Rex","photoUrls":[]}');
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    t = await createTestContext({ UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    const serverId = (await importPetstore(t)).id;
    const port = (api.address() as { port: number }).port;
    const e = await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/environments`, payload: { slug: 'live', kind: 'dev', baseUrl: `http://127.0.0.1:${port}/api/v3`, allowHttp: true, headers: { 'X-Client-Name': 'neurouter-tests' } } }, 201);
    envId = e.id;
  }, 60_000);
  afterAll(async () => {
    await t?.close();
    api?.close();
  });

  it('refuses Authorization, Cookie and literal credentials, pointing to the auth settings', async () => {
    for (const headers of [{ Authorization: 'Bearer abc' }, { Cookie: 'sid=1' }, { 'X-Api-Key': 'abc123' }]) {
      const r = await t.as(t.admin, { method: 'PATCH', url: `/api/environments/${envId}`, payload: { headers } });
      expect(r.statusCode).toBe(422);
      expect(r.body).toMatch(/Authentication/);
    }
  });

  it('sends readable values as they are and secret: values resolved, without ever returning the secret', async () => {
    const e = await t.json(t.admin, { method: 'PATCH', url: `/api/environments/${envId}`, payload: { headers: { 'X-Client-Name': 'neurouter-tests', 'X-Api-Key': 'secret:live_api_key' } } }, 200);
    expect(e.headers).toEqual({ 'X-Client-Name': 'neurouter-tests', 'X-Api-Key': 'secret:live_api_key' });
    // the secret is not stored yet: the call fails like a missing credential, without calling the API
    const missing = await t.json(t.admin, { method: 'POST', url: `/api/environments/${envId}/test`, payload: { toolName: 'get_pet_by_id', arguments: { pet_id: 1 } } }, 200);
    expect(missing.ok).toBe(false);
    expect(JSON.stringify(missing)).toMatch(/secret:live_api_key/);
    expect(seen).toHaveLength(0);
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/secrets/live_api_key`, payload: { value: 'k_live_8c1f0e2a9b' } }, 200);
    const ok = await t.json(t.admin, { method: 'POST', url: `/api/environments/${envId}/test`, payload: { toolName: 'get_pet_by_id', arguments: { pet_id: 1 } } }, 200);
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    expect(seen.at(-1)).toMatchObject({ 'x-client-name': 'neurouter-tests', 'x-api-key': 'k_live_8c1f0e2a9b' });
    const got = await t.json(t.admin, { url: `/api/environments/${envId}` }, 200);
    expect(JSON.stringify(got)).not.toContain('k_live_8c1f0e2a9b');
  });
});
