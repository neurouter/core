import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, importPetstore, type TestContext } from '../../../test/fakes/app-context.js';

const SPEC = `openapi: 3.1.0
info: { title: Empty body API, version: '1' }
paths:
  /things:
    get:
      operationId: listThings
      responses: { '200': { description: ok } }
`;

/** R-08: `content-type: application/json` with no body is no body (clients send the header on every call). */
describe('console API: an empty JSON body', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  }, 60_000);
  afterAll(async () => t?.close());

  const json = { 'content-type': 'application/json' };

  it('DELETE of a spec preview with the JSON content type and no body: 204', async () => {
    const acc = await t.json(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content: SPEC } } }, 202);
    const r = await t.as(t.admin, { method: 'DELETE', url: `/api/spec-previews/${acc.previewId}`, headers: json });
    expect(r.statusCode, r.body).toBe(204);
  });

  it('POST of an all-optional body (Test connection) with no body, with or without the JSON content type: 200', async () => {
    const server = await importPetstore(t, 'petstore-empty-body');
    const envs = await t.json(t.admin, { url: `/api/servers/${server.id}/environments` }, 200);
    const mock = envs.items.find((e: { slug: string }) => e.slug === 'mock');
    for (const headers of [json, {}]) {
      const r = await t.as(t.admin, { method: 'POST', url: `/api/environments/${mock.id}/test`, headers });
      expect(r.statusCode, r.body).toBe(200);
      expect(JSON.parse(r.body)).toMatchObject({ ok: true, credential: 'not_required' });
    }
  });

  it('a body that is required is still asked for (422), and malformed JSON is still a 400', async () => {
    const missing = await t.as(t.admin, { method: 'POST', url: '/api/spec-previews', headers: json });
    expect(missing.statusCode).toBe(422);
    const bad = await t.as(t.admin, { method: 'POST', url: '/api/spec-previews', headers: json, payload: '{"source":' });
    expect(bad.statusCode).toBe(400);
    expect(JSON.parse(bad.body)).toMatchObject({ code: 'bad_request' });
  });
});
