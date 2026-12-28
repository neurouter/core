import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ROLE_CAPABILITIES, type Capability } from '@neurouter/shared';
import { createTestContext, importPetstore, type TestContext } from '../../../test/fakes/app-context.js';

/**
 * Overlay publishes under pressure: two publishes based on the same revision (one wins, the other is told), a
 * reference fix-up that fails half-way (nothing it changed stays), org-wide shorthand rules that would start naming
 * another server's tool, and the search preview's temporary builds (rate-limited per tenant).
 */
describe('overlay publish safety', () => {
  let t: TestContext;
  let id: string;
  let mockId: string;

  const draft = (sid = id) => t.json(t.admin, { url: `/api/servers/${sid}/overlay/draft` }, 200);
  const setDraft = async (yaml: string, sid = id) => {
    const d = await draft(sid);
    return t.json(t.admin, { method: 'PATCH', url: `/api/servers/${sid}/overlay/draft`, payload: { yaml }, headers: { 'if-match': d.etag } }, 200);
  };
  const publishWith = (etag: string, body: Record<string, unknown>, sid = id) => t.as(t.admin, { method: 'POST', url: `/api/servers/${sid}/overlay/publish`, payload: { message: 'test', ...body }, headers: { 'if-match': etag } });
  const revs = async (sid = id) => (await t.json(t.admin, { url: `/api/servers/${sid}/overlay/versions` }, 200)).items.map((v: { rev: number }) => v.rev);

  beforeAll(async () => {
    t = await createTestContext();
    id = (await importPetstore(t)).id;
    mockId = (await t.json(t.admin, { url: `/api/servers/${id}/environments` }, 200)).items.find((e: { slug: string }) => e.slug === 'mock').id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('two publishes based on the same revision: one is published, the other gets 409 overlay_conflict', async () => {
    await setDraft('overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Get a pet\n');
    const { etag } = await draft();
    const [a, b] = await Promise.all([publishWith(etag, { expectedRev: 0 }), publishWith(etag, { expectedRev: 0 })]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes, `${a.body}\n${b.body}`).toEqual([200, 409]);
    const loser = a.statusCode === 409 ? a : b;
    expect(JSON.parse(loser.body).code).toBe('overlay_conflict');
    expect(await revs()).toEqual([1]);
  });

  it('a reference fix-up that fails after some changes leaves policies, allow-lists and kill switches as they were', async () => {
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { shorthand: [{ name: 'no-deletes', deny: { tools: ['delete_pet'] } }], cedar: '@id("no-pet-1") forbid (principal, action == Action::"delete_pet", resource) when { context.args has pet_id && context.args.pet_id == 1 };' } }, 200);
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/writes`, payload: { enabled: true, tools: ['delete_pet', 'add_pet'], confirm: 'none' } }, 200);
    await t.json(t.admin, { method: 'PUT', url: '/api/kill-switches', payload: { scope: 'tool', target: 'petstore/mock/delete_pet', kind: 'all', reason: 'incident' } }, 200);
    const before = await revs();
    await setDraft('overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Get a pet\n  "operationId:deletePet":\n    name: remove_pet\n');

    const spy = vi.spyOn(t.s.services.servers, 'publishOverlay').mockRejectedValueOnce(new Error('database went away'));
    try {
      const res = await publishWith((await draft()).etag, { fixReferences: true });
      expect(res.statusCode, res.body).toBe(500);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await revs()).toEqual(before);
    const pol = await t.json(t.admin, { url: `/api/environments/${mockId}/policies` }, 200);
    expect(pol.published.shorthand[0].deny.tools).toEqual(['delete_pet']);
    // the forbid still names the tool agents call today: a half-done fix-up must not open it
    expect(pol.published.cedar).toContain('Action::"delete_pet"');
    expect(pol.published.cedar).not.toContain('Action::"remove_pet"');
    const env = await t.json(t.admin, { url: `/api/environments/${mockId}` }, 200);
    expect(env.writes.tools).toEqual(['delete_pet', 'add_pet']);
    const kills = await t.s.services.dbs.main.db.selectFrom('kill_switches').select('target').where('scope', '=', 'tool').execute();
    expect(kills.map((k) => k.target).sort()).toEqual(['petstore/mock/delete_pet']);

    // the same publish without the failure goes through
    const ok = await publishWith((await draft()).etag, { fixReferences: true });
    expect(ok.statusCode, ok.body).toBe(200);
    // clean up for the next test: back to the published names, no references
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { shorthand: [], cedar: null } }, 200);
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/writes`, payload: { enabled: true, tools: null, confirm: 'none' } }, 200);
    await t.s.services.dbs.main.db.deleteFrom('kill_switches').execute();
    t.s.services.runtime.invalidate();
  });

  it('an org-wide shorthand rule is not extended to a name another server already uses', async () => {
    // a second API whose overlay already calls one of its tools "drop_pet"
    const other = (await importPetstore(t, 'petstore-b')).id;
    await setDraft('overlay: 1\ntools:\n  "operationId:addPet":\n    name: drop_pet\n', other);
    expect((await publishWith((await draft(other)).etag, {}, other)).statusCode).toBe(200);

    // an org rule for this server's tool; renaming it to "drop_pet" and following the rename would deny the other
    // server's (unrelated) drop_pet too
    await t.json(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { shorthand: [{ name: 'org-no-delete', deny: { tools: ['remove_pet'] } }] } }, 200);
    const base = (await draft()).yaml;
    await setDraft(base.replace('name: remove_pet', 'name: drop_pet'));
    const impact = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/impact`, payload: {} }, 200);
    const org = impact.renames[0].references.find((r: { kind: string; environment: unknown }) => r.kind === 'policy_shorthand' && r.environment === null);
    expect(org).toMatchObject({ blocking: true, fixable: false });
    expect(org.detail).toContain('petstore-b');

    const res = await publishWith((await draft()).etag, { fixReferences: true });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'overlay_rename_referenced', fixable: false });
    const orgPol = await t.json(t.admin, { url: '/api/policies/org' }, 200);
    expect(orgPol.published.shorthand[0].deny.tools).toEqual(['remove_pet']);
    await t.json(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { shorthand: [] } }, 200);
  });

  it('a previewed draft published later keeps its build: no longer temporary, never swept, still searchable', async () => {
    const yaml = 'overlay: 1\ntools:\n  "operationId:getPetById":\n    name: fetch_one_animal\n    description: Fetch one animal of the shop by its id.\n';
    await setDraft(yaml);
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/search-preview`, payload: { queries: ['fetch one animal'] } }, 200);
    const db = t.s.services.dbs.main.db;
    const temps = await db.selectFrom('builds').select(['id']).where('server_id', '=', id).where('temporary', '=', 1).execute();
    const res = await publishWith((await draft()).etag, {});
    expect(res.statusCode, res.body).toBe(200);
    const buildId = JSON.parse(res.body).build.id;
    expect(temps.map((b) => b.id)).toContain(buildId);
    expect((await db.selectFrom('builds').select('temporary').where('id', '=', buildId).executeTakeFirstOrThrow()).temporary).toBe(0);
    await t.s.services.builds.sweepTemporary(-1);
    expect(await db.selectFrom('builds').select('id').where('id', '=', buildId).executeTakeFirst()).toBeDefined();
    const found = await t.json(t.admin, { url: `/api/servers/${id}/tools?q=fetch_one_animal` }, 200);
    expect(found.items.map((x: { name: string }) => x.name)).toContain('fetch_one_animal');
  });

  it('the search preview (a temporary build each) is rate-limited per tenant', async () => {
    // the previous test used one preview of the 30 a minute
    const res = [];
    for (let i = 0; i < 31; i++) res.push(await t.as(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/search-preview`, payload: { queries: [`pet ${i}`] } }));
    const codes = res.map((r) => r.statusCode);
    // 29 left in the bucket (a slow run may refill one more: 30 a minute)
    expect(codes.slice(0, 29).every((c) => c === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
    expect(JSON.parse(res.at(-1)!.body).code).toBe('rate_limited');
    expect(Number(res.at(-1)!.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('undoing the first overlay publish', () => {
  let t: TestContext;
  afterAll(async () => t?.close());

  it('reverts to "no overlay" (toRev 0): the spec names are back', async () => {
    t = await createTestContext();
    const id = (await importPetstore(t)).id;
    const d0 = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    const d = await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${id}/overlay/draft`, payload: { yaml: 'overlay: 1\ntools:\n  "operationId:getPetById":\n    name: fetch_pet\n' }, headers: { 'if-match': d0.etag } }, 200);
    const pub = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/publish`, payload: { message: 'first', expectedRev: 0 }, headers: { 'if-match': d.etag } }, 200);
    expect(pub.revision).toMatchObject({ rev: 1, basedOnRev: null });
    const undo = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/revert`, payload: { toRev: 0, expectedRev: 1 } }, 200);
    expect(undo.revision).toMatchObject({ rev: 2, source: 'revert' });
    const names = (await t.json(t.admin, { url: `/api/servers/${id}/tools?limit=100` }, 200)).items.map((x: { name: string }) => x.name);
    expect(names).toContain('get_pet_by_id');
    expect(names).not.toContain('fetch_pet');
  });
});

describe('the audit log records changes, not the editor checking a draft', () => {
  let t: TestContext;
  afterAll(async () => t?.close());

  it('validate, preview, impact, search preview and draft saves add no audit rows; the publish does', async () => {
    t = await createTestContext();
    const id = (await importPetstore(t)).id;
    const yaml = 'overlay: 1\ntools:\n  "operationId:getPetById":\n    name: fetch_pet\n';
    await t.json(t.admin, { method: 'POST', url: '/api/overlays/validate', payload: { serverId: id, yaml } }, 200);
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/preview`, payload: { toolName: 'get_pet_by_id' } }, 200);
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/impact`, payload: {} }, 200);
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/search-preview`, payload: { queries: ['find a pet'] } }, 200);
    const d0 = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    const d = await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${id}/overlay/draft`, payload: { yaml }, headers: { 'if-match': d0.etag } }, 200);
    await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/publish`, payload: { message: 'm', expectedRev: 0 }, headers: { 'if-match': d.etag } }, 200);
    await t.s.services.auditStore.flush();
    const actions = (await t.s.services.dbs.audit.db.selectFrom('audit_log').select('action').where('action', 'like', 'overlay%').execute()).map((r) => r.action ?? '');
    expect(actions.filter((a) => ['overlays.validate', 'overlays.preview', 'overlays.impact', 'overlays.searchPreview', 'overlays.updateDraft'].includes(a))).toEqual([]);
    expect(actions).toEqual(expect.arrayContaining(['overlays.publish', 'overlay.publish']));
  });
});

describe('a native Cedar forbid keeps the old tool name until no environment runs it', () => {
  let t: TestContext;
  afterAll(async () => t?.close());
  const call = (envId: string, toolName: string) => t.json(t.admin, { method: 'POST', url: `/api/environments/${envId}/test`, payload: { toolName, arguments: { pet_id: 1 } } }, 200);

  it('an environment still on the old build keeps the forbid after a rename with fixReferences, and the revert keeps both', async () => {
    t = await createTestContext();
    const id = (await importPetstore(t)).id;
    const mock = (await t.json(t.admin, { url: `/api/servers/${id}/environments` }, 200)).items.find((e: { slug: string }) => e.slug === 'mock');
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mock.id}/policies`, payload: { cedar: '@id("pet-one") @message("Pet 1 is private.")\nforbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_id == 1 };' } }, 200);
    expect((await call(mock.id, 'get_pet_by_id')).ok).toBe(false);
    const oldBuild = (await t.json(t.admin, { url: `/api/environments/${mock.id}` }, 200)).buildId as string;

    const d0 = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    const d = await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${id}/overlay/draft`, payload: { yaml: 'overlay: 1\ntools:\n  "operationId:getPetById":\n    name: fetch_pet\n' }, headers: { 'if-match': d0.etag } }, 200);
    const pub = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/publish`, payload: { message: 'rename', expectedRev: 0, fixReferences: true }, headers: { 'if-match': d.etag } }, 200);
    expect(pub.environments.find((e: { slug: string }) => e.slug === 'mock').moved).toBe(true);
    const cedar = (await t.json(t.admin, { url: `/api/environments/${mock.id}/policies` }, 200)).published.cedar as string;
    expect(cedar).toContain('Action::"get_pet_by_id"');
    expect(cedar).toContain('Action::"fetch_pet"');
    expect((await call(mock.id, 'fetch_pet')).detail).toBe('Pet 1 is private. (policy env:pet-one)');

    // the moment before the environment moves, or a rollback: the old build with the published policies
    const back = await t.as(t.admin, { method: 'PUT', url: `/api/environments/${mock.id}/build`, payload: { buildId: oldBuild } });
    expect(back.statusCode, back.body).toBe(200);
    expect((await call(mock.id, 'get_pet_by_id')).detail).toBe('Pet 1 is private. (policy env:pet-one)');
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mock.id}/build`, payload: { buildId: pub.build.id } }, 200);

    // the revert renames back: both names are already there, nothing blocks and the forbid holds on either build
    const rev = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/revert`, payload: { toRev: 0, expectedRev: 1 } }, 200);
    expect(rev.revision.rev).toBe(2);
    const after = (await t.json(t.admin, { url: `/api/environments/${mock.id}/policies` }, 200)).published.cedar as string;
    expect(after).toContain('Action::"get_pet_by_id"');
    expect(after).toContain('Action::"fetch_pet"');
    expect((await call(mock.id, 'get_pet_by_id')).detail).toBe('Pet 1 is private. (policy env:pet-one)');
  });

  it('a Cedar policy that names only a former tool name still fails on the new build (the promotion gate holds)', async () => {
    const id = (await t.json(t.admin, { url: '/api/servers' }, 200)).items[0].id;
    const mock = (await t.json(t.admin, { url: `/api/servers/${id}/environments` }, 200)).items.find((e: { slug: string }) => e.slug === 'mock');
    const r = await t.as(t.admin, { method: 'PUT', url: `/api/environments/${mock.id}/policies`, payload: { cedar: '@id("only-old")\nforbid (principal, action == Action::"fetch_pet", resource);' } });
    expect(r.statusCode, r.body).toBe(422);
    expect(JSON.parse(r.body).code).toBe('policy_invalid');
  });
});

describe('impact: policy rule names only for those who can read policies', () => {
  let t: TestContext;
  afterAll(async () => t?.close());

  it('a role with tools:read but not policies:read sees that a policy names the tool, not which rule', async () => {
    t = await createTestContext();
    const id = (await importPetstore(t)).id;
    const mock = (await t.json(t.admin, { url: `/api/servers/${id}/environments` }, 200)).items.find((e: { slug: string }) => e.slug === 'mock');
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mock.id}/policies`, payload: { shorthand: [{ name: 'secret-rule-name', deny: { tools: ['delete_pet'] } }], cedar: '@id("hidden-cedar") forbid (principal, action == Action::"delete_pet", resource);' } }, 200);
    await t.json(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { shorthand: [{ name: 'org-secret', deny: { tools: ['delete_pet'] } }] } }, 200);
    const d0 = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${id}/overlay/draft`, payload: { yaml: 'overlay: 1\ntools:\n  "operationId:deletePet":\n    name: remove_pet\n' }, headers: { 'if-match': d0.etag } }, 200);
    const viewer = await t.user('viewer@test.dev', 'viewer');
    const details = async () => (await t.json(viewer, { method: 'POST', url: `/api/servers/${id}/overlay/impact`, payload: {} }, 200)).renames[0].references.map((r: { kind: string; detail: string }) => `${r.kind}: ${r.detail}`).join('\n');

    expect(await details()).toContain('secret-rule-name');
    // a tools-only role (no such built-in role today; API scopes may add one): strip policies:read from the viewer set
    const caps = ROLE_CAPABILITIES.viewer as Capability[];
    const at = caps.indexOf('policies:read');
    caps.splice(at, 1);
    try {
      const out = await details();
      expect(out).not.toMatch(/secret-rule-name|org-secret|hidden-cedar|Action::/);
      expect(out).toContain('policy_shorthand: env mock · a policy names this tool');
      expect(out).toContain('policy_shorthand: org policies · a policy names this tool');
    } finally {
      caps.splice(at, 0, 'policies:read');
    }
  });
});
