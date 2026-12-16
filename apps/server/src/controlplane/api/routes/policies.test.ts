import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, importPetstore, type TestContext, type TestUser } from '../../../test/fakes/app-context.js';

/** Policy sets API (Cedar design §12, §14): revisions, revert, validation, org layer, access, runtime effect. */

const env = async (t: TestContext, serverId: string, slug = 'mock') => (await t.json(t.admin, { url: `/api/servers/${serverId}/environments` }, 200)).items.find((e: any) => e.slug === slug);
const call = async (t: TestContext, envId: string, args: Record<string, unknown> = { pet_id: 1 }, toolName = 'get_pet_by_id') => t.json(t.admin, { method: 'POST', url: `/api/environments/${envId}/test`, payload: { toolName, arguments: args } }, 200);

describe('policy sets API (shorthand; Cedar authoring off; legacy engine)', () => {
  let t: TestContext;
  let viewer: TestUser;
  let serverId: string;
  let mockId: string;
  beforeAll(async () => {
    t = await createTestContext({ NEUROUTER_POLICY_ENGINE: 'legacy', NEUROUTER_CEDAR_AUTHORING: 'false' });
    serverId = (await importPetstore(t)).id;
    mockId = (await env(t, serverId)).id;
    viewer = await t.user('viewer@test.dev', 'viewer');
  }, 60_000);
  afterAll(async () => t?.close());

  it('an environment without a set has no published revision', async () => {
    const v = await t.json(t.admin, { url: `/api/environments/${mockId}/policies` }, 200);
    expect(v).toMatchObject({ scope: 'environment', environmentId: mockId, defaultEffect: 'allow', published: null, cedarAuthoring: false, engine: { mode: 'legacy', notEnforced: [] } });
  });

  it('PUT publishes rev 1: mirror column, runtime, audit with a diff', async () => {
    const rule = { name: 'no-pet-reads', deny: { tools: ['get_pet_by_id'] }, message: 'No pet reads.' };
    const out = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { shorthand: [rule], message: 'first' } }, 200);
    expect(out.revision).toMatchObject({ rev: 1, source: 'api', message: 'first', ruleCount: 1, hasCedar: false, errorCount: 0, defaultEffect: 'allow' });
    expect(out.set.published.shorthand).toEqual([rule]);
    expect(out.set.current.compiled).toContain('@id("env:no-pet-reads")');
    expect(out.set.current.policies).toEqual([{ id: 'env:no-pet-reads', name: 'no-pet-reads', effect: 'forbid', source: 'shorthand', appliesTo: 1 }]);
    // mirror
    const e = await t.json(t.admin, { url: `/api/environments/${mockId}` }, 200);
    expect(e.policies).toEqual([rule]);
    // runtime: the published revision decides
    const r = await call(t, mockId);
    expect(r.ok).toBe(false);
    expect(r.detail).toBe('No pet reads. (policy no-pet-reads)');
    // chained admin audit event with the diff
    await t.s.services.auditStore.flush();
    const rows = await t.s.services.dbs.audit.db.selectFrom('audit_log').select(['action', 'changes', 'target_type']).where('action', '=', 'policy.publish').execute();
    expect(rows.length).toBe(1);
    const changes = typeof rows[0]!.changes === 'string' ? JSON.parse(rows[0]!.changes) : rows[0]!.changes;
    expect(changes.after).toMatchObject({ rev: 1, scope: 'environment', source: 'api', diff: { rules: { added: ['no-pet-reads'], removed: [], changed: [] } } });
  });

  it('same content is a no-op; basedOnRev conflict is 409; PATCH {policies} maps to a revision', async () => {
    const same = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: {} }, 200);
    expect(same.revision.rev).toBe(1);
    expect((await t.as(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { shorthand: [], basedOnRev: 0 } })).statusCode).toBe(409);
    await t.json(t.admin, { method: 'PATCH', url: `/api/environments/${mockId}`, payload: { policies: [] } }, 200);
    const revs = await t.json(t.admin, { url: `/api/environments/${mockId}/policies/revisions` }, 200);
    expect(revs.items.map((r: any) => [r.rev, r.source, r.ruleCount])).toEqual([[2, 'api', 0], [1, 'api', 1]]);
    expect((await call(t, mockId)).ok).toBe(true);
  });

  it('revert publishes a copy of an older revision', async () => {
    const out = await t.json(t.admin, { method: 'POST', url: `/api/environments/${mockId}/policies/revert`, payload: { rev: 1 } }, 200);
    expect(out.revision).toMatchObject({ rev: 3, source: 'revert', basedOnRev: 2, ruleCount: 1 });
    expect((await call(t, mockId)).ok).toBe(false);
    const one = await t.json(t.admin, { url: `/api/environments/${mockId}/policies/revisions/1` }, 200);
    expect(one.shorthand[0].name).toBe('no-pet-reads');
    expect((await t.as(t.admin, { url: `/api/environments/${mockId}/policies/revisions/99` })).statusCode).toBe(404);
  });

  it('Cedar authoring off: native Cedar, defaultEffect deny and the org layer are refused (422)', async () => {
    const cedar = await t.as(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { cedar: 'forbid (principal, action, resource);' } });
    expect(cedar.statusCode).toBe(422);
    expect(JSON.parse(cedar.body)).toMatchObject({ code: 'policy_invalid' });
    expect(cedar.body).toContain('cedar_authoring_disabled');
    expect((await t.as(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { defaultEffect: 'deny' } })).statusCode).toBe(422);
    expect((await t.as(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { shorthand: [{ name: 'x', deny: { tags: ['danger'] } }] } })).statusCode).toBe(422);
  });

  it('validate: dry run with the compiled Cedar and "applies to"; nothing stored', async () => {
    const v = await t.json(viewer, { method: 'POST', url: '/api/policies/validate', payload: { scope: 'environment', environmentId: mockId, shorthand: [{ name: 'writes', deny: { tools: ['add_pet', 'update_pet', 'nope_tool'] } }] } }, 200);
    expect(v.ok).toBe(true);
    expect(v.policies[0]).toMatchObject({ id: 'env:writes', appliesTo: 2 });
    expect(v.issues.some((i: any) => i.code === 'unknown_tool' && i.message.includes('nope_tool'))).toBe(true);
    expect(v.builds).toHaveLength(1);
    expect(v.builds[0]).toMatchObject({ serverId, environments: ['mock'], errors: [] });
    const revs = await t.json(t.admin, { url: `/api/environments/${mockId}/policies/revisions` }, 200);
    expect(revs.items[0].rev).toBe(3);
    expect((await t.as(t.admin, { method: 'POST', url: '/api/policies/validate', payload: { scope: 'environment' } })).statusCode).toBe(422);
  });

  it('cedar-schema exports the generated schema of a build', async () => {
    const e = await env(t, serverId);
    const s = await t.json(viewer, { url: `/api/servers/${serverId}/builds/${e.buildId}/cedar-schema` }, 200);
    expect(s.buildId).toBe(e.buildId);
    expect(s.schema).toContain('action "get_pet_by_id" in [Action::"tools/call"]');
    expect((await t.as(viewer, { url: `/api/servers/${serverId}/builds/not-a-uuid/cedar-schema` })).statusCode).toBe(404);
  });

  it('access: viewers read and validate but never write; API keys reach none of it', async () => {
    const writes = [
      { method: 'PUT' as const, url: `/api/environments/${mockId}/policies`, payload: { shorthand: [] } },
      { method: 'POST' as const, url: `/api/environments/${mockId}/policies/revert`, payload: { rev: 1 } },
      { method: 'PUT' as const, url: '/api/policies/org', payload: { shorthand: [] } },
      { method: 'POST' as const, url: '/api/policies/org/revert', payload: { rev: 1 } },
      { method: 'PATCH' as const, url: `/api/environments/${mockId}`, payload: { policies: [] } },
    ];
    for (const w of writes) {
      const r = await t.as(viewer, w);
      expect(r.statusCode, `${w.method} ${w.url}`).toBe(403);
    }
    const e = await env(t, serverId);
    const reads = [`/api/environments/${mockId}/policies`, `/api/environments/${mockId}/policies/revisions`, `/api/environments/${mockId}/policies/revisions/1`, '/api/policies/org', '/api/policies/org/revisions', `/api/servers/${serverId}/builds/${e.buildId}/cedar-schema`];
    for (const url of reads) expect((await t.as(viewer, { url })).statusCode, url).toBe(200);
    expect((await t.as(viewer, { url: '/api/policies/org/revisions/1' })).statusCode).toBe(404);

    // an API key (MCP credential) is not a console credential: every policy endpoint answers 401
    const key = await t.json(t.admin, { method: 'POST', url: '/api/keys', payload: { name: 'policy-probe', serverId, environmentId: mockId, scopes: ['tools:read', 'tools:write'] } }, 201);
    expect(key.token).toMatch(/^nrk_/);
    const bearer = { authorization: `Bearer ${key.token}` };
    for (const w of [...writes, ...reads.map((url) => ({ method: 'GET' as const, url })), { method: 'POST' as const, url: '/api/policies/validate', payload: { scope: 'org' } }]) {
      const r = await t.s.app.inject({ ...w, headers: bearer });
      expect(r.statusCode, `${w.method} ${w.url}`).toBe(401);
    }
  });
});

describe('policy sets API (Cedar authoring on; cedar engine)', () => {
  let t: TestContext;
  let serverId: string;
  let mockId: string;
  beforeAll(async () => {
    t = await createTestContext({ NEUROUTER_POLICY_ENGINE: 'cedar', NEUROUTER_CEDAR_AUTHORING: 'true' });
    serverId = (await importPetstore(t)).id;
    mockId = (await env(t, serverId)).id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('native Cedar: validated per build (422 with the build and policy id), then enforced', async () => {
    const bad = await t.as(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { cedar: '@id("typo")\nforbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_idd == 1 };' } });
    expect(bad.statusCode).toBe(422);
    const p = JSON.parse(bad.body);
    expect(p.code).toBe('policy_invalid');
    expect(p.validation.builds[0].errors[0]).toMatchObject({ policyId: 'env:typo', code: 'cedar_validation' });
    expect(p.validation.builds[0].serverSlug).toBe('petstore');

    const ok = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { cedar: '@id("pet-one") @message("Pet 1 is private.")\nforbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_id == 1 };' } }, 200);
    expect(ok.revision).toMatchObject({ rev: 1, hasCedar: true });
    expect(ok.set.current.policies).toEqual([{ id: 'env:pet-one', name: 'env:pet-one', effect: 'forbid', source: 'cedar', appliesTo: 1 }]);
    expect(ok.set.engine.notEnforced).toEqual([]);
    const denied = await call(t, mockId, { pet_id: 1 });
    expect(denied.detail).toBe('Pet 1 is private. (policy env:pet-one)');
    expect((await call(t, mockId, { pet_id: 2 })).ok).toBe(true);
  });

  it('lint: a permit in a default-allow environment is a warning; defaultEffect deny needs a permit', async () => {
    const out = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { cedar: '@id("reads")\npermit (principal, action in Action::"tools/call", resource) when { resource.read_only };' } }, 200);
    expect(out.warnings.map((w: any) => w.code)).toContain('permit_no_effect');
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { defaultEffect: 'deny', cedar: '@id("pets-by-id")\npermit (principal, action == Action::"get_pet_by_id", resource);' } }, 200);
    expect((await call(t, mockId)).ok).toBe(true);
    const other = await call(t, mockId, { status: 'available' }, 'find_pets_by_status');
    expect(other.ok).toBe(false);
    expect(other.detail).toContain('(policy nr:default-deny)');
  });

  it('org layer: per-tool actions are rejected; an org forbid beats an environment permit and is reported first', async () => {
    const perTool = await t.as(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { cedar: 'forbid (principal, action == Action::"get_pet_by_id", resource);' } });
    expect(perTool.statusCode).toBe(422);
    expect(perTool.body).toContain('org_per_tool_action');
    expect((await t.as(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { defaultEffect: 'deny' } })).statusCode).toBe(422);
    const org = await t.json(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { shorthand: [{ name: 'no-id-reads', deny: { tools: ['get_pet_by_id'] }, message: 'Org: no reads by id.' }] } }, 200);
    expect(org.set).toMatchObject({ scope: 'org', environmentId: null });
    expect(org.set.current.builds.map((b: any) => b.serverSlug)).toEqual(['petstore']);
    const r = await call(t, mockId);
    expect(r.detail).toBe('Org: no reads by id. (policy no-id-reads)');
    const revs = await t.json(t.admin, { url: '/api/policies/org/revisions' }, 200);
    expect(revs.items).toHaveLength(1);
    await t.json(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { shorthand: [] } }, 200);
    expect((await call(t, mockId)).ok).toBe(true);
  });
});

describe('policy sets API (Cedar authoring on; legacy engine)', () => {
  let t: TestContext;
  let mockId: string;
  beforeAll(async () => {
    t = await createTestContext({ NEUROUTER_POLICY_ENGINE: 'legacy', NEUROUTER_CEDAR_AUTHORING: 'true' });
    mockId = (await env(t, (await importPetstore(t)).id)).id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('native Cedar is stored but not enforced, and the API says so; org shorthand is enforced', async () => {
    const out = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { cedar: 'forbid (principal, action == Action::"get_pet_by_id", resource);', defaultEffect: 'deny' } }, 200);
    expect(out.set.engine.mode).toBe('legacy');
    expect(out.set.engine.notEnforced).toHaveLength(2);
    expect(out.warnings.filter((w: any) => w.code === 'not_enforced')).toHaveLength(2);
    expect((await call(t, mockId)).ok).toBe(true);
    await t.json(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { shorthand: [{ name: 'org-no-reads', deny: { tools: ['get_pet_by_id'] } }] } }, 200);
    expect((await call(t, mockId)).detail).toBe('Blocked by the "org-no-reads" policy. (policy org-no-reads)');
  });
});
