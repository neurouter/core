import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newId } from '../../../kernel/lib/ids.js';
import { createTestContext, importPetstore, type TestContext } from '../../../test/fakes/app-context.js';

/**
 * Overlay editor backend: concurrent-publish refusal, renames that policies, allow-lists and kill switches still name
 * (refused, or fixed together with the publish), consent for risk changes on prod, revert keeping the draft, tools by
 * stable key, selectors, search preview, audit events and live updates.
 */
describe('overlay editor API', () => {
  let t: TestContext;
  let id: string;
  let mockId: string;
  const events: Array<Record<string, unknown>> = [];

  const draft = () => t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
  const setDraft = async (yaml: string) => {
    const d = await draft();
    return t.json(t.admin, { method: 'PATCH', url: `/api/servers/${id}/overlay/draft`, payload: { yaml }, headers: { 'if-match': d.etag } }, 200);
  };
  const publish = async (body: Record<string, unknown>) => {
    const d = await draft();
    return t.as(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/publish`, payload: { message: 'test', ...body }, headers: { 'if-match': d.etag } });
  };
  const auditRows = async (action: string) => {
    await t.s.services.auditStore.flush();
    const rows = await t.s.services.dbs.audit.db.selectFrom('audit_log').select(['action', 'changes', 'target_id', 'user_id']).where('action', '=', action).orderBy('seq').execute();
    return rows.map((r) => ({ ...r, changes: typeof r.changes === 'string' ? JSON.parse(r.changes) : r.changes }));
  };

  beforeAll(async () => {
    t = await createTestContext();
    id = (await importPetstore(t)).id;
    mockId = (await t.json(t.admin, { url: `/api/servers/${id}/environments` }, 200)).items.find((e: { slug: string }) => e.slug === 'mock').id;
    t.s.services.coord.subscribe('events.overlay', (p) => void events.push(p as Record<string, unknown>));
  }, 60_000);
  afterAll(async () => t?.close());

  it('publish answers which environments moved; revert keeps and rebases the draft; a stale expectedRev is 409 overlay_conflict', async () => {
    await setDraft('overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Get a pet\n');
    const r1 = await publish({ expectedRev: 0 });
    expect(r1.statusCode, r1.body).toBe(200);
    const p1 = JSON.parse(r1.body);
    expect(p1.revision.rev).toBe(1);
    expect(p1.environments).toEqual([expect.objectContaining({ slug: 'mock', moved: true })]);
    expect(p1.revision.environments).toEqual(['mock']);
    expect(events.at(-1)).toMatchObject({ event: 'overlay.published', serverId: id, rev: 1 });

    // someone keeps working on the draft (based on v1) while another person reverts
    const d = await setDraft('overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Get a pet\n    description: One pet by id.\n');
    expect(d.basedOnRev).toBe(1);
    expect(events.at(-1)).toMatchObject({ event: 'overlay.draft_changed', serverId: id });
    const rv = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/revert`, payload: { toRev: 1, expectedRev: 1 } }, 200);
    expect(rv.revision).toMatchObject({ rev: 2, source: 'revert' });
    expect(rv.draft).toEqual({ kept: true, basedOnRev: 2 });
    const kept = await draft();
    expect(kept.yaml).toContain('One pet by id.');
    expect(kept.basedOnRev).toBe(2);
    // the version list shows where each revision runs: v2 (same content as v1) holds the environment now
    const versions = await t.json(t.admin, { url: `/api/servers/${id}/overlay/versions` }, 200);
    expect(versions.items.map((v: { rev: number; environments: string[] }) => [v.rev, v.environments])).toEqual([[2, ['mock']], [1, []]]);

    // a publish based on v1 does not overwrite v2
    const stale = await publish({ expectedRev: 1 });
    expect(stale.statusCode).toBe(409);
    expect(JSON.parse(stale.body)).toMatchObject({ code: 'overlay_conflict', publishedRev: 2, expectedRev: 1 });
    const ok = await publish({ expectedRev: 2 });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(JSON.parse(ok.body).revision.rev).toBe(3);

    const audits = await auditRows('overlay.revert');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.changes.after).toMatchObject({ rev: 2, source: 'revert', toRev: 1, environments: [{ slug: 'mock', moved: true }] });
    const pubs = await auditRows('overlay.publish');
    expect(pubs.at(-1)!.changes).toMatchObject({ before: { rev: 2 }, after: { rev: 3, source: 'console', renames: [], riskChanges: [] } });
    expect(pubs.at(-1)!.changes.after.changes).toEqual([expect.objectContaining({ target: 'operationId:getPetById', field: 'description', change: 'added' })]);
  });

  it('discarding the draft is audited', async () => {
    await setDraft('overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Something else\n');
    await t.as(t.admin, { method: 'DELETE', url: `/api/servers/${id}/overlay/draft` });
    const rows = await auditRows('overlay.draft_discard');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.changes.before).toMatchObject({ basedOnRev: 3, changeCount: 2 });
  });

  it('a rename still named by policies, a write allow-list and a kill switch is refused, then fixed with the publish', async () => {
    // what names delete_pet today: a shorthand deny, a native Cedar action, the write allow-list, a tool kill switch
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/policies`, payload: { shorthand: [{ name: 'no-deletes', deny: { tools: ['delete_pet'] } }], cedar: '@id("no-pet-1") forbid (principal, action == Action::"delete_pet", resource) when { context.args has pet_id && context.args.pet_id == 1 };' } }, 200);
    await t.json(t.admin, { method: 'PUT', url: `/api/environments/${mockId}/writes`, payload: { enabled: true, tools: ['delete_pet', 'add_pet'], confirm: 'none' } }, 200);
    await t.json(t.admin, { method: 'PUT', url: '/api/kill-switches', payload: { scope: 'tool', target: 'petstore/mock/delete_pet', kind: 'all', reason: 'incident' } }, 200);

    const base = (await draft()).yaml;
    await setDraft(`${base.trimEnd()}\n  "operationId:deletePet":\n    name: remove_pet\n`);
    const impact = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/impact`, payload: {} }, 200);
    expect(impact.blocking).toBe(true);
    expect(impact.renames).toHaveLength(1);
    expect(impact.renames[0]).toMatchObject({ from: 'delete_pet', to: 'remove_pet' });
    expect(impact.renames[0].references.map((r: { kind: string }) => r.kind).sort()).toEqual(['kill_switch', 'policy_cedar_action', 'policy_shorthand', 'write_allowlist']);
    expect(impact.renames[0].references.every((r: { blocking: boolean; fixable: boolean }) => r.blocking && r.fixable)).toBe(true);

    const refused = await publish({});
    expect(refused.statusCode).toBe(422);
    const problem = JSON.parse(refused.body);
    expect(problem.code).toBe('overlay_rename_referenced');
    expect(problem.renames[0].from).toBe('delete_pet');
    expect((await t.json(t.admin, { url: `/api/servers/${id}/overlay/versions` }, 200)).items[0].rev).toBe(3);

    const fixedRes = await publish({ fixReferences: true });
    expect(fixedRes.statusCode, fixedRes.body).toBe(200);
    const out = JSON.parse(fixedRes.body);
    expect(out.revision.rev).toBe(4);
    expect(out.fixed.length).toBeGreaterThanOrEqual(4);
    expect(out.environments).toEqual([expect.objectContaining({ slug: 'mock', moved: true })]);
    // shorthand and allow-list keep the old name next to the new one; the Cedar action follows the rename
    const pol = await t.json(t.admin, { url: `/api/environments/${mockId}/policies` }, 200);
    expect(pol.published.shorthand[0].deny.tools).toEqual(['delete_pet', 'remove_pet']);
    expect(pol.published.cedar).toContain('Action::"remove_pet"');
    expect(pol.published.cedar).not.toContain('Action::"delete_pet"');
    const env = await t.json(t.admin, { url: `/api/environments/${mockId}` }, 200);
    expect(env.writes.tools).toEqual(['delete_pet', 'add_pet', 'remove_pet']);
    const ks = await t.json(t.admin, { url: '/api/kill-switches' }, 200);
    expect(ks.items.map((k: { target: string }) => k.target).sort()).toEqual(['petstore/mock/delete_pet', 'petstore/mock/remove_pet']);
    // the build the environment runs is the published revision's (the pre-check build was promoted, not duplicated)
    const b = await t.s.services.dbs.main.db.selectFrom('environments as e').innerJoin('builds as b', 'b.id', 'e.build_id').select(['b.overlay_revision_id', 'b.temporary']).where('e.id', '=', mockId).executeTakeFirstOrThrow();
    expect(b.temporary).toBe(0);
    expect(b.overlay_revision_id).toBe(out.revision.id);
    const audit = (await auditRows('overlay.publish')).at(-1)!;
    expect(audit.changes.after.renames).toEqual([{ key: expect.any(String), from: 'delete_pet', to: 'remove_pet' }]);
    expect(audit.changes.after.fixed).toEqual(out.fixed);
  });

  it('tools by stable key outlive the rename and list former names', async () => {
    const list = await t.json(t.admin, { url: `/api/servers/${id}/tools?q=remove_pet` }, 200);
    const key = list.items[0].key;
    const byKey = await t.json(t.admin, { url: `/api/servers/${id}/tools/by-key?key=${encodeURIComponent(key)}` }, 200);
    expect(byKey).toMatchObject({ name: 'remove_pet', key, formerNames: ['delete_pet'] });
    const missing = await t.as(t.admin, { url: `/api/servers/${id}/tools/by-key?key=nope` });
    expect(missing.statusCode).toBe(404);
  });

  it('turning a write tool read-only on an auto-promoting prod environment needs an acknowledgement', async () => {
    const prod = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/environments`, payload: { slug: 'prod', name: 'Prod', kind: 'prod', baseUrl: 'https://api.example.test', autoPromote: true } }, 201);
    const base = (await draft()).yaml;
    await setDraft(`${base.trimEnd()}\n  "operationId:placeOrder":\n    risk: { write: false }\n`);
    const impact = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/impact`, payload: {} }, 200);
    const key = impact.riskChanges.find((r: { field: string }) => r.field === 'write').key;
    expect(impact.acknowledgements).toEqual([`risk_write_off:${key}`]);
    expect(impact.environments.find((e: { slug: string }) => e.slug === 'prod')).toMatchObject({ moved: true });
    const refused = await publish({});
    expect(refused.statusCode).toBe(422);
    expect(JSON.parse(refused.body)).toMatchObject({ code: 'overlay_ack_required', acknowledgements: [`risk_write_off:${key}`] });
    const ok = await publish({ acknowledge: [`risk_write_off:${key}`] });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(JSON.parse(ok.body).environments.find((e: { slug: string }) => e.slug === 'prod')).toMatchObject({ moved: true });
    expect((await auditRows('overlay.publish')).at(-1)!.changes.after.acknowledged).toEqual([`risk_write_off:${key}`]);
    // without auto-promote, prod stays on its build: no consent needed, and the result says why it did not move
    await t.json(t.admin, { method: 'PATCH', url: `/api/environments/${prod.id}`, payload: { autoPromote: false } }, 200);
    const base2 = (await draft()).yaml;
    await setDraft(`${base2.trimEnd()}\n  "operationId:getInventory":\n    risk: { write: false }\n`);
    const quiet = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/impact`, payload: {} }, 200);
    expect(quiet.acknowledgements).toEqual([]);
    const r = await publish({});
    expect(r.statusCode, r.body).toBe(200);
    expect(JSON.parse(r.body).environments.find((e: { slug: string }) => e.slug === 'prod')).toEqual(expect.objectContaining({ moved: false, reason: 'prod_manual' }));
  });

  it('selectors for completion and a keyword search preview with ranks before and after', async () => {
    const sel = await t.json(t.admin, { url: `/api/servers/${id}/overlay/selectors` }, 200);
    expect(sel.items[0]).toMatchObject({ selector: '*', kind: 'all' });
    expect(sel.items).toContainEqual(expect.objectContaining({ selector: 'operationId:getPetById', kind: 'operationId' }));
    expect(sel.items).toContainEqual(expect.objectContaining({ selector: 'tag:pet', kind: 'tag' }));

    const list = await t.json(t.admin, { url: `/api/servers/${id}/tools?q=get_pet_by_id` }, 200);
    const key = list.items[0].key;
    const prev = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/search-preview`, payload: { queries: ['look up an animal'], toolKey: key, ops: [{ op: 'set', selector: 'operationId:getPetById', field: 'description', value: 'Look up an animal in the shop by its id.' }] } }, 200);
    expect(prev.mode).toBe('keyword');
    expect(prev.diagnostics).toEqual([]);
    expect(prev.results[0].after).toBe(1);
    expect(prev.results[0].before === null || prev.results[0].before > 1).toBe(true);
    expect(prev.results[0].top[0]).toMatchObject({ key, name: 'get_pet_by_id' });
    // the preview's build is temporary: nothing runs it and the version list is unchanged
    const temps = await t.s.services.dbs.main.db.selectFrom('builds').select('id').where('temporary', '=', 1).execute();
    expect(temps.length).toBeGreaterThan(0);
  });

  it('the temporary-build sweep deletes unused temporary builds (tools and all)', async () => {
    const db = t.s.services.dbs.main.db;
    const before = await db.selectFrom('builds').select('id').where('temporary', '=', 1).execute();
    expect(before.length).toBeGreaterThan(0);
    expect(await t.s.services.builds.sweepTemporary(60 * 60_000)).toBe(0);
    expect(await t.s.services.builds.sweepTemporary(-1)).toBe(before.length);
    expect(await db.selectFrom('builds').select('id').where('temporary', '=', 1).execute()).toEqual([]);
    expect(await db.selectFrom('tools').select('id').where('build_id', 'in', before.map((b) => b.id)).execute()).toEqual([]);
  });

  it('a file-managed overlay refuses publish and revert (config_managed) and says where it is defined', async () => {
    const db = t.s.services.dbs.main.db;
    await db.updateTable('servers').set({ managed_by: 'file', overlay_path: 'overlays/petstore.yaml', config_path: 'neurouter.yaml', config_line: 4 }).where('id', '=', id).execute();
    try {
      const d = await draft();
      expect(d.managedBy).toEqual({ kind: 'file', path: 'neurouter.yaml', line: 4, overlayPath: 'overlays/petstore.yaml' });
      const p = await publish({});
      expect(p.statusCode).toBe(409);
      expect(JSON.parse(p.body)).toMatchObject({ code: 'config_managed', overlayPath: 'overlays/petstore.yaml' });
      const r = await t.as(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/revert`, payload: { toRev: 1 } });
      expect(r.statusCode).toBe(409);
      expect(JSON.parse(r.body).code).toBe('config_managed');
    } finally {
      await db.updateTable('servers').set({ managed_by: 'console', overlay_path: null, config_path: null, config_line: null }).where('id', '=', id).execute();
    }
  });

  it('publishing a suggestion applies only its ops onto the published overlay and keeps the draft; refused when file-managed', async () => {
    const db = t.s.services.dbs.main.db;
    const tenantId = (await db.selectFrom('servers').select('tenant_id').where('id', '=', id).executeTakeFirstOrThrow()).tenant_id;
    const suggestion = async (sid: string, description: string) => {
      const now = Date.now();
      await db.insertInto('suggestions').values({ tenant_id: tenantId, id: sid, run_id: newId(), server_id: id, cause: 'wrong_tool', kind: 'describe', tools: JSON.stringify(['get_pet_by_id']), overlay_patch: JSON.stringify({ ops: [{ op: 'set', selector: 'operationId:getPetById', field: 'description', value: description }] }), spec_patch: null, created_at: now, updated_at: now }).execute();
    };
    const pubBefore = (await t.json(t.admin, { url: `/api/servers/${id}/overlay/versions` }, 200)).items[0];
    // someone's unfinished draft work, which the suggestion must neither publish nor discard
    const base = (await draft()).yaml;
    await setDraft(`${base.trimEnd()}\n  "operationId:findPetsByStatus":\n    title: Unfinished title\n`);
    const s1 = newId();
    await suggestion(s1, 'Returns one pet by its numeric id.');
    const r = await t.json(t.admin, { method: 'POST', url: `/api/suggestions/${s1}/apply`, payload: { mode: 'publish' } }, 200);
    expect(r.suggestion.status).toBe('applied');
    expect(r.publish.revision).toMatchObject({ rev: pubBefore.rev + 1, source: 'suggestion' });
    expect(r.publish.draft).toEqual({ kept: true, basedOnRev: pubBefore.rev + 1 });
    const published = await t.json(t.admin, { url: `/api/overlays/${r.publish.revision.id}` }, 200);
    expect(published.yaml).toContain('Returns one pet by its numeric id.');
    expect(published.yaml).not.toContain('Unfinished title');
    const kept = await draft();
    expect(kept.yaml).toContain('Unfinished title');
    expect(kept.basedOnRev).toBe(pubBefore.rev + 1);
    const audit = (await auditRows('overlay.suggestion_apply')).at(-1)!;
    expect(audit.changes.after).toMatchObject({ source: 'suggestion', suggestionId: s1 });

    const s2 = newId();
    await suggestion(s2, 'Another wording.');
    await db.updateTable('servers').set({ managed_by: 'file', overlay_path: 'overlays/petstore.yaml' }).where('id', '=', id).execute();
    try {
      const refused = await t.as(t.admin, { method: 'POST', url: `/api/suggestions/${s2}/apply`, payload: { mode: 'publish' } });
      expect(refused.statusCode).toBe(409);
      expect(JSON.parse(refused.body).code).toBe('config_managed');
    } finally {
      await db.updateTable('servers').set({ managed_by: 'console', overlay_path: null }).where('id', '=', id).execute();
    }
    // draft mode records what changed against the published overlay (not the number of ops)
    const d = await t.json(t.admin, { method: 'POST', url: `/api/suggestions/${s2}/apply`, payload: { mode: 'draft' } }, 200);
    expect(d.draft.changes.map((c: { target: string; field: string }) => `${c.target}.${c.field}`).sort()).toEqual(['operationId:findPetsByStatus.title', 'operationId:getPetById.description']);
    expect(d.draft.changeCount).toBe(2);
  });
});
