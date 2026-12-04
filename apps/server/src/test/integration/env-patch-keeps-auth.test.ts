import { EnvironmentPatch } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../fakes/app-context.js';

const SPEC = JSON.stringify({
  openapi: '3.0.3',
  info: { title: 'Patch keeps auth', version: '1' },
  paths: { '/things': { get: { operationId: 'listThings', responses: { 200: { description: 'ok', content: { 'application/json': { schema: { type: 'object' } } } } } } } },
});

/**
 * A PATCH changes only the fields it names. zod 4 applies a `.default()` even inside `.partial()`, so the create
 * schema's `auth: {type: 'none'}` used to reach every environment patch that left `auth` out (a rate-limit change, a
 * code-mode toggle, the console's Save) and wiped the environment's credential.
 */
describe('environment PATCH keeps auth it does not name', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
  }, 60_000);
  afterAll(async () => {
    await t?.close();
  });

  it('the patch schema injects no auth default', () => {
    expect(EnvironmentPatch.parse({ limits: {} }).auth).toBeUndefined();
    expect(EnvironmentPatch.parse({}).auth).toBeUndefined();
    expect(EnvironmentPatch.parse({ auth: { type: 'none' } }).auth).toEqual({ type: 'none' });
  });

  it.each([
    ['basic', { type: 'basic', username: 'AC123', secretRef: 'env:PATCH_KEEPS_AUTH_SECRET' }],
    ['bearer', { type: 'bearer', secretRef: 'env:PATCH_KEEPS_AUTH_SECRET' }],
    ['header', { type: 'header', headerName: 'X-Api-Key', secretRef: 'env:PATCH_KEEPS_AUTH_SECRET' }],
  ])('%s auth survives patches that leave auth out', async (slug, auth) => {
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: `pka-${slug}`, name: slug, source: { content: SPEC } } }, 202);
    await t.s.services.jobs.idle();
    const serverId = created.server.id as string;
    const env = await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/environments`, payload: { slug: 'dev', kind: 'dev', baseUrl: 'http://127.0.0.1:9/v1', auth, allowHttp: true } }, 201);
    const before = (await t.json(t.admin, { url: `/api/environments/${env.id}` }, 200)).auth;
    expect(before.type).toBe(slug);

    for (const payload of [{ limits: { rpm: 30 } }, { codeMode: false }, { name: 'Renamed' }, { headers: { 'X-Trace': 'yes' } }]) {
      await t.json(t.admin, { method: 'PATCH', url: `/api/environments/${env.id}`, payload }, 200);
      const after = (await t.json(t.admin, { url: `/api/environments/${env.id}` }, 200)).auth;
      expect(after, `after PATCH ${JSON.stringify(payload)}`).toEqual(before);
    }

    // naming auth still changes it
    await t.json(t.admin, { method: 'PATCH', url: `/api/environments/${env.id}`, payload: { auth: { type: 'none' } } }, 200);
    expect((await t.json(t.admin, { url: `/api/environments/${env.id}` }, 200)).auth.type).toBe('none');
  });
});
