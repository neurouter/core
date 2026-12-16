import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PolicyAnalyzeRequest, PolicyChange, PolicySimulateRequest, PublishGateDecision, TenantEntitlements } from '../../../extensions.js';
import { createTestContext, importPetstore, type TestContext, type TestUser } from '../../../test/fakes/app-context.js';

/** Editor drafts in the API, and the host policy tools (features `policies.*`): publish gate, simulation, analysis. */

const env = async (t: TestContext, serverId: string, slug = 'mock') => (await t.json(t.admin, { url: `/api/servers/${serverId}/environments` }, 200)).items.find((e: any) => e.slug === slug);
const rule = (name: string, tools = ['get_pet_by_id']) => ({ name, deny: { tools } });

describe('policy drafts API (no host tools)', () => {
  let t: TestContext;
  let viewer: TestUser;
  let envId: string;
  beforeAll(async () => {
    t = await createTestContext({});
    envId = (await env(t, (await importPetstore(t)).id)).id;
    viewer = await t.user('viewer@test.dev', 'viewer');
  }, 60_000);
  afterAll(async () => t?.close());

  it('save, read back, discard; partial saves keep the rest; viewers read but never write', async () => {
    expect(await t.json(t.admin, { url: `/api/environments/${envId}/policies/draft` }, 200)).toEqual({ draft: null });
    const saved = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies/draft`, payload: { shorthand: [rule('d1')], basedOnRev: 0 } }, 200);
    expect(saved.draft).toMatchObject({ scope: 'environment', environmentId: envId, shorthand: [rule('d1')], cedar: null, basedOnRev: 0, stale: false, updatedBy: { id: t.admin.id } });
    const more = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies/draft`, payload: { cedar: '@id("c")\nforbid (principal, action, resource) when { context.dry_run };' } }, 200);
    expect(more.draft.shorthand).toEqual([rule('d1')]);
    expect(more.draft.cedar).toContain('context.dry_run');
    expect((await t.json(viewer, { url: `/api/environments/${envId}/policies/draft` }, 200)).draft.shorthand).toEqual([rule('d1')]);
    expect((await t.as(viewer, { method: 'PUT', url: `/api/environments/${envId}/policies/draft`, payload: { shorthand: [] } })).statusCode).toBe(403);
    // a draft is not published: the set has no revision
    expect((await t.json(t.admin, { url: `/api/environments/${envId}/policies` }, 200)).published).toBeNull();
    expect((await t.as(t.admin, { method: 'DELETE', url: `/api/environments/${envId}/policies/draft` })).statusCode).toBe(204);
    expect(await t.json(t.admin, { url: `/api/environments/${envId}/policies/draft` }, 200)).toEqual({ draft: null });
  });

  it('publishing the draft content removes the draft; a draft older than the published revision is stale', async () => {
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies/draft`, payload: { shorthand: [rule('d2')] } }, 200);
    const pub = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies`, payload: { shorthand: [rule('d2')] } }, 200);
    expect(pub).toMatchObject({ status: 'published', revision: { rev: 1 } });
    expect((await t.json(t.admin, { url: `/api/environments/${envId}/policies/draft` }, 200)).draft).toBeNull();
    // a different draft survives a publish, and is stale
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies/draft`, payload: { shorthand: [rule('d3')], basedOnRev: 1 } }, 200);
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies`, payload: { shorthand: [rule('d4')] } }, 200);
    expect((await t.json(t.admin, { url: `/api/environments/${envId}/policies/draft` }, 200)).draft).toMatchObject({ shorthand: [rule('d3')], basedOnRev: 1, stale: true });
  });

  it('org drafts; the host tools answer 404 feature_unavailable without a host; me.features shows none', async () => {
    const d = await t.json(t.admin, { method: 'PUT', url: '/api/policies/org/draft', payload: { shorthand: [{ name: 'o', deny: { tags: ['danger'] } }] } }, 200);
    expect(d.draft).toMatchObject({ scope: 'org', environmentId: null, defaultEffect: 'allow' });
    expect((await t.as(t.admin, { method: 'DELETE', url: '/api/policies/org/draft' })).statusCode).toBe(204);
    const sim = await t.as(t.admin, { method: 'POST', url: '/api/policies/simulations', payload: { scope: 'environment', environmentId: envId, candidate: { kind: 'draft' } } });
    expect(sim.statusCode).toBe(404);
    expect(JSON.parse(sim.body)).toMatchObject({ code: 'not_found', reason: 'feature_unavailable' });
    expect((await t.as(t.admin, { url: '/api/policies/simulations/sim_x' })).statusCode).toBe(404);
    expect((await t.as(t.admin, { method: 'POST', url: '/api/policies/analyze', payload: { scope: 'org', candidate: { kind: 'draft' } } })).statusCode).toBe(404);
    const me = await t.json(t.admin, { url: '/api/me' }, 200);
    expect(me.features.policyTools).toEqual({ editorUrl: null, simulate: false, analyze: false, publishGate: false });
  });
});

describe('host policy tools (extensions.policies)', () => {
  let t: TestContext;
  let other: TestUser;
  let envId: string;
  let tenantId: string;
  let gate: (c: PolicyChange) => Promise<PublishGateDecision> = async () => 'publish';
  const changes: PolicyChange[] = [];
  const sims: PolicySimulateRequest[] = [];
  const analyses: PolicyAnalyzeRequest[] = [];
  let plan: TenantEntitlements = {};
  beforeAll(async () => {
    t = await createTestContext({}, {}, {
      entitlements: async () => plan,
      policies: {
        editorUrl: '/host/policy-editor',
        publishGate: async (c) => {
          changes.push(c);
          return gate(c);
        },
        simulate: async (req) => {
          sims.push(req);
          return { id: 'sim_1', status: 'queued', scope: req.layer.scope, environmentId: req.layer.scope === 'environment' ? req.layer.environmentId : null, createdBy: null, createdAt: new Date(0).toISOString(), finishedAt: null, progress: null, result: null, error: null };
        },
        simulation: async ({ id }) => (id === 'sim_1' ? { id, status: 'running', scope: 'environment', environmentId: envId, createdBy: null, createdAt: new Date(0).toISOString(), finishedAt: null, progress: { done: 1, total: 2 }, result: null, error: null } : null),
        analyze: async (req) => {
          analyses.push(req);
          return { status: 'done', message: null, engine: 'fake', environments: req.targets.map((x) => ({ environmentId: x.environmentId, slug: x.slug, serverSlug: x.serverSlug, buildHash: x.buildHash, checks: req.checks.map((check) => ({ check, holds: true, detail: null, counterexamples: [] })) })) };
        },
      },
    });
    envId = (await env(t, (await importPetstore(t)).id)).id;
    other = await t.user('second-admin@test.dev', 'admin');
    tenantId = (await t.s.services.tenancy.defaultTenant())!.id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('me.features.policyTools lists what the host has, minus what the plan excludes', async () => {
    expect((await t.json(t.admin, { url: '/api/me' }, 200)).features.policyTools).toEqual({ editorUrl: '/host/policy-editor', simulate: true, analyze: true, publishGate: true });
    plan = { policies: { editor: false, analyze: false } };
    expect((await t.json(t.admin, { url: '/api/me' }, 200)).features.policyTools).toEqual({ editorUrl: null, simulate: true, analyze: false, publishGate: true });
    const r = await t.as(t.admin, { method: 'POST', url: '/api/policies/analyze', payload: { scope: 'environment', environmentId: envId, candidate: { kind: 'content', content: { shorthand: [] } } } });
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.body)).toMatchObject({ code: 'forbidden', reason: 'plan_required' });
    plan = {};
  });

  it('a pending gate decision publishes nothing, answers status pending and audits the request', async () => {
    gate = async () => ({ pending: 'apr_1', message: 'Waits for a second admin.', url: '/host/approvals/apr_1' });
    const out = await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies`, payload: { shorthand: [rule('gated')], message: 'please' } }, 200);
    expect(out).toMatchObject({ status: 'pending', pending: { id: 'apr_1', message: 'Waits for a second admin.', url: '/host/approvals/apr_1' } });
    const c = changes.at(-1)!;
    expect(c).toMatchObject({ tenantId, layer: { scope: 'environment', environmentId: envId }, environment: { slug: 'mock' }, source: 'api', authorUserId: t.admin.id, baseRev: null, message: 'please', after: { shorthand: [rule('gated')] } });
    expect(c.hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await t.json(t.admin, { url: `/api/environments/${envId}/policies` }, 200)).published).toBeNull();
    // the compat PATCH can't express pending: 409 publish_pending
    const patch = await t.as(t.admin, { method: 'PATCH', url: `/api/environments/${envId}`, payload: { policies: [rule('gated')] } });
    expect(patch.statusCode).toBe(409);
    expect(JSON.parse(patch.body)).toMatchObject({ reason: 'publish_pending', pendingId: 'apr_1' });
    await t.s.services.auditStore.flush();
    const rows = await t.s.services.dbs.audit.db.selectFrom('audit_log').select(['action']).where('action', '=', 'policy.publish_requested').execute();
    expect(rows.length).toBe(2);
  });

  it('the host publishes an approved change; the approver must not be the author; the gate is not asked again', async () => {
    const asked = changes.length;
    const input = { shorthand: [rule('gated')], message: 'please', basedOnRev: 0 };
    const l = { scope: 'environment' as const, environmentId: envId };
    await expect(t.s.services.policySets.publish(tenantId, l, input, { source: 'api', actorUserId: t.admin.id, approval: { id: 'apr_1', approvedBy: t.admin.id } })).rejects.toMatchObject({ code: 'forbidden' });
    const out = await t.s.services.policySets.publish(tenantId, l, input, { source: 'api', actorUserId: t.admin.id, approval: { id: 'apr_1', approvedBy: other.id } });
    expect('revision' in out && out.revision.rev).toBe(1);
    expect(changes.length).toBe(asked);
    await t.s.services.auditStore.flush();
    const row = await t.s.services.dbs.audit.db.selectFrom('audit_log').select(['changes']).where('action', '=', 'policy.publish').executeTakeFirstOrThrow();
    const changesJson = typeof row.changes === 'string' ? JSON.parse(row.changes) : row.changes;
    expect(changesJson.after).toMatchObject({ approvedBy: other.id, approvalId: 'apr_1' });
    // an approval of a stale base fails (the host passes the base it was asked about)
    await expect(t.s.services.policySets.publish(tenantId, l, { ...input, shorthand: [], basedOnRev: 0 }, { source: 'api', actorUserId: t.admin.id, approval: { id: 'apr_2', approvedBy: other.id } })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('a gate that fails publishes nothing (503 publish_gate_unavailable); "publish" goes on', async () => {
    gate = async () => {
      throw new Error('gate down');
    };
    const r = await t.as(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies`, payload: { shorthand: [] } });
    expect(r.statusCode).toBe(503);
    expect(JSON.parse(r.body)).toMatchObject({ reason: 'publish_gate_unavailable' });
    gate = async () => 'publish';
    expect(await t.json(t.admin, { method: 'POST', url: `/api/environments/${envId}/policies/revert`, payload: { rev: 1 } }, 200)).toMatchObject({ status: 'published', revision: { rev: 2, source: 'revert' } });
    expect(await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies`, payload: { shorthand: [] } }, 200)).toMatchObject({ status: 'published', revision: { rev: 3 } });
  });

  it('simulate resolves the candidate (draft) and the environments; 202, then the host answers the status', async () => {
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies/draft`, payload: { shorthand: [rule('sim')] } }, 200);
    const r = await t.as(t.admin, { method: 'POST', url: '/api/policies/simulations', payload: { scope: 'environment', environmentId: envId, candidate: { kind: 'draft' }, days: 3, rowCap: 1000 } });
    expect(r.statusCode).toBe(202);
    expect(JSON.parse(r.body)).toMatchObject({ id: 'sim_1', status: 'queued' });
    const req = sims.at(-1)!;
    expect(req).toMatchObject({ tenantId, layer: { scope: 'environment', environmentId: envId }, candidate: { shorthand: [rule('sim')] }, environmentIds: [envId], days: 3, rowCap: 1000, requestedBy: t.admin.id });
    expect(req.targets).toEqual([expect.objectContaining({ environmentId: envId, slug: 'mock', serverSlug: 'petstore', before: expect.objectContaining({ env: { shorthand: [], cedar: null } }), after: expect.objectContaining({ env: { shorthand: [rule('sim')], cedar: null } }) })]);
    expect((await req.tools(req.targets[0]!.buildId!)).map((x) => x.name)).toContain('get_pet_by_id');
    expect(await req.tools('bld_of_someone_else')).toEqual([]);
    // org layer: every environment of the organization
    await t.as(t.admin, { method: 'POST', url: '/api/policies/simulations', payload: { scope: 'org', candidate: { kind: 'revision', rev: 0 } } });
    expect(sims.at(-1)!.environmentIds).toContain(envId);
    expect(await t.json(t.admin, { url: '/api/policies/simulations/sim_1' }, 200)).toMatchObject({ status: 'running', progress: { done: 1, total: 2 } });
    expect((await t.as(t.admin, { url: '/api/policies/simulations/nope' })).statusCode).toBe(404);
  });

  it('analyze hands the host the evaluated sets before and after, with the build schema', async () => {
    const out = await t.json(t.admin, { method: 'POST', url: '/api/policies/analyze', payload: { scope: 'environment', environmentId: envId, candidate: { kind: 'draft' }, checks: ['equivalent', 'allows_less'] } }, 200);
    expect(out).toMatchObject({ status: 'done', engine: 'fake' });
    const req = analyses.at(-1)!;
    expect(req.checks).toEqual(['equivalent', 'allows_less']);
    expect(req.targets.length).toBe(1);
    const x = req.targets[0]!;
    expect(x).toMatchObject({ environmentId: envId, slug: 'mock', serverSlug: 'petstore' });
    expect(Object.keys(x.after)).toContain('env:sim');
    expect(Object.keys(x.before)).not.toContain('env:sim');
    expect(x.schema).toContain('get_pet_by_id');
  });
});
