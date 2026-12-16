import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, importPetstore, PETSTORE, type TestContext } from '../../test/fakes/app-context.js';

/**
 * Promotion gate: when a server is rebuilt, the published policies are validated against the new build. Environments
 * whose policies fail keep their build (and say so); a manual pin needs `acknowledgePolicyErrors`.
 */
describe('policy promotion gate', () => {
  let t: TestContext;
  let serverId: string;
  let mockId: string;
  let firstBuild: string;
  beforeAll(async () => {
    t = await createTestContext({ NEUROUTER_POLICY_ENGINE: 'cedar', NEUROUTER_CEDAR_AUTHORING: 'true' });
    serverId = (await importPetstore(t)).id;
    const mock = (await t.json(t.admin, { url: `/api/servers/${serverId}/environments` }, 200)).items.find((e: any) => e.slug === 'mock');
    mockId = mock.id;
    firstBuild = mock.buildId;
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { cedar: '@id("pet-one")\nforbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_id == 1 };' } }, 200);
  }, 60_000);
  afterAll(async () => t?.close());

  it('a build without the tool a policy names is not promoted; the view says why; acknowledging pins it', async () => {
    // the new spec drops GET /pet/{petId} (get_pet_by_id)
    const spec = (await readFile(PETSTORE, 'utf8')).replace(/operationId: getPetById/, 'operationId: getPetByIdV2');
    expect(spec).toContain('getPetByIdV2');
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/specs`, payload: { source: { content: spec } } }, 202);
    await t.s.services.jobs.idle();
    const server = await t.json(t.admin, { url: `/api/servers/${serverId}` }, 200);
    const latest = server.latestBuild.id;
    expect(latest).not.toBe(firstBuild);

    const mock = await t.json(t.admin, { url: `/api/environments/${mockId}` }, 200);
    expect(mock.buildId).toBe(firstBuild);
    const view = await t.json(t.admin, { url: `/api/environments/${mockId}/policies` }, 200);
    expect(view.promotionBlocked).toMatchObject({ buildId: latest });
    expect(view.promotionBlocked.errors.join('\n')).toMatch(/get_pet_by_id/);

    // audit: system event for the blocked promotion
    await t.s.services.auditStore.flush();
    const rows = await t.s.services.dbs.audit.db.selectFrom('audit_log').select(['action']).where('action', '=', 'policy.promotion_blocked').execute();
    expect(rows).toHaveLength(1);

    // a manual pin is refused (422) unless the errors are acknowledged
    const pin = await t.as(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/build`, payload: { buildId: latest } });
    expect(pin.statusCode).toBe(422);
    expect(JSON.parse(pin.body).code).toBe('policy_invalid');
    const ok = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/build`, payload: { buildId: latest, acknowledgePolicyErrors: true } }, 200);
    expect(ok.buildId).toBe(latest);
    // the published set no longer validates against the pinned build: the view shows it
    const now = await t.json(t.admin, { url: `/api/environments/${mockId}/policies` }, 200);
    expect(now.current.ok).toBe(false);
    expect(now.promotionBlocked).toBeNull();
  }, 60_000);
});
