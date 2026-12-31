/**
 * Verify's follow-up re-run (evals spec C5.4), stub LLM: a held-out task that passed every attempt before and fails every
 * attempt after is run 4 more times per model and mode on both builds before it counts as broken. The suggestion stays
 * `verifying` until the re-run is done, and `verdict_detail.recheck` records it.
 */
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import type { EvalTask } from '@neurouter/evals';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RunningServer } from '../../server.js';
import { newId } from '../../kernel/lib/ids.js';
import { bootServer } from '../fakes/server.js';

const task = (p: Partial<EvalTask> & Pick<EvalTask, 'key'>): EvalTask => ({ category: 'single', prompt: '', rubric: '', assertions: [], referenceCalls: [], tags: [], enabled: true, ...p });
const byId = (key: string, split: 'dev' | 'heldout', id = 1) => task({ key, split, prompt: `Find pet ${id} (use pet_id=${id})`, referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: id } }], assertions: [{ type: 'called', tool: 'get_pet_by_id' }] });

describe('verify re-runs held-out tasks that seem to break', () => {
  let s: RunningServer;
  beforeAll(async () => {
    process.env.NEUROUTER_EVAL_LLM = 'stub';
    s = await bootServer({ NEUROUTER_EVAL_LLM: 'stub', NEUROUTER_EXECUTOR_MODE: 'off' });
  }, 60_000);
  afterAll(async () => {
    delete process.env.NEUROUTER_EVAL_LLM;
    await s?.close();
  });

  it('a task the fix truly broke is run again on both builds and still counts: Made it worse, with the re-run recorded', async () => {
    const ev = s.services.evals;
    const db = s.services.dbs.main.db;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const listing = task({ key: 'h-list', split: 'heldout', prompt: 'Finds Pets by status (use status="available")', referenceCalls: [{ tool: 'find_pets_by_status', arguments: { status: 'available' } }], assertions: [{ type: 'called', tool: 'find_pets_by_status' }] });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [byId('d1', 'dev'), byId('h1', 'heldout', 2), listing], { mockDataVersion: 2 }, null, true);
    const base = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, suggest: false });
    const baseResults = await ev.taskResults(DEFAULT_TENANT_ID, base.id);
    expect(baseResults.map((r) => [r.taskKey, r.passed]).sort()).toEqual([['d1', true], ['h-list', true], ['h1', true]]);
    // a "fix" that hides the tool the held-out task needs: it fails every attempt on the suggestion's build
    const d1 = await db.selectFrom('eval_tasks').select('id').where('suite_id', '=', suite.id).where('key', '=', 'd1').executeTakeFirstOrThrow();
    const sid = newId();
    const now = Date.now();
    await db
      .insertInto('suggestions')
      .values({ tenant_id: DEFAULT_TENANT_ID, id: sid, run_id: base.id, server_id: srv.id, cause: 'wrong_tool', kind: 'hide', tools: JSON.stringify(['get_pet_by_id']), affected_task_ids: JSON.stringify([d1.id]), overlay_patch: JSON.stringify({ ops: [{ op: 'set', selector: 'operationId:getPetById', field: 'hidden', value: true }] }), spec_patch: null, rationale: 'r', predicted_delta: 1, status: 'proposed', created_at: now, updated_at: now })
      .execute();
    const started = await ev.verify(DEFAULT_TENANT_ID, sid, null);
    expect(started.status).toBe('verifying');
    await s.services.jobs.idle();
    const sg = await ev.suggestion(DEFAULT_TENANT_ID, sid);
    expect(sg.status).toBe('verified');
    expect(sg.verdict).toBe('worse');
    const d = JSON.parse(sg.verdict_detail!);
    expect(d.recheck.attempts).toBe(4);
    expect(d.recheck.runs).toHaveLength(1);
    expect(d.recheck.runs[0].tasks).toEqual(['h1']);
    // all attempts: 1 + 4 before (all passed), 1 + 4 after (all failed)
    expect(d.recheck.tasks).toEqual([{ task: 'h1', before: { passed: 5, attempts: 5 }, after: { passed: 0, attempts: 5 }, broke: true }]);
    expect(d.flipped.find((f: { task: string }) => f.task === 'h1')).toMatchObject({ broke: true, before: 1, after: 0 });
    // the re-runs: 4 attempts of the task on the base run's build and on the verify run's temporary build
    const vr = await ev.run(DEFAULT_TENANT_ID, sg.verify_run_id!);
    const rb = await ev.run(DEFAULT_TENANT_ID, d.recheck.runs[0].before);
    const ra = await ev.run(DEFAULT_TENANT_ID, d.recheck.runs[0].after);
    expect([rb.build_id, ra.build_id]).toEqual([base.build_id, vr.build_id]);
    expect([rb.repeats, ra.repeats, rb.status, ra.status]).toEqual([4, 4, 'succeeded', 'succeeded']);
    expect(JSON.parse(rb.task_keys!)).toEqual(['h1']);
  }, 120_000);

  it('a task that failed once by chance is cleared by the re-run: it does not make the result "Made it worse"', async () => {
    const ev = s.services.evals;
    const db = s.services.dbs.main.db;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [byId('d1', 'dev'), byId('h1', 'heldout', 2), byId('h2', 'heldout', 3)], { mockDataVersion: 2 }, null, true);
    const base = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, suggest: false });
    const d1 = await db.selectFrom('eval_tasks').select('id').where('suite_id', '=', suite.id).where('key', '=', 'd1').executeTakeFirstOrThrow();
    const sid = newId();
    const now = Date.now();
    await db
      .insertInto('suggestions')
      .values({ tenant_id: DEFAULT_TENANT_ID, id: sid, run_id: base.id, server_id: srv.id, cause: 'wrong_tool', kind: 'describe', tools: JSON.stringify(['get_pet_by_id']), affected_task_ids: JSON.stringify([d1.id]), overlay_patch: JSON.stringify({ ops: [{ op: 'set', selector: 'operationId:getPetById', field: 'description', value: 'Find pet by ID. Returns a single pet.' }] }), spec_patch: null, rationale: 'r', predicted_delta: 1, status: 'proposed', created_at: now, updated_at: now })
      .execute();
    // a chance failure: h1's verify attempt is stored as failed before the result is computed
    const proto = Object.getPrototypeOf(ev) as { finishVerify: (tenantId: string, runId: string) => Promise<void> };
    const real = proto.finishVerify;
    const spy = vi.spyOn(proto, 'finishVerify').mockImplementation(async function (this: typeof ev, tenantId: string, runId: string) {
      const h1 = await db.selectFrom('eval_tasks').select('id').where('suite_id', '=', suite.id).where('key', '=', 'h1').executeTakeFirstOrThrow();
      const sg = await db.selectFrom('suggestions').select('verify_run_id').where('id', '=', sid).executeTakeFirst();
      if (sg?.verify_run_id === runId) await db.updateTable('eval_task_runs').set({ passed: 0 }).where('run_id', '=', runId).where('task_id', '=', h1.id).execute();
      return real.call(this, tenantId, runId);
    });
    try {
      await ev.verify(DEFAULT_TENANT_ID, sid, null);
      await s.services.jobs.idle();
    } finally {
      spy.mockRestore();
    }
    const sg = await ev.suggestion(DEFAULT_TENANT_ID, sid);
    expect(sg.status).toBe('verified');
    const d = JSON.parse(sg.verdict_detail!);
    expect(d.recheck.runs[0].tasks).toEqual(['h1']);
    // 5 of 5 before; 4 of 5 after (the chance failure and 4 passes): not broken
    expect(d.recheck.tasks).toEqual([{ task: 'h1', before: { passed: 5, attempts: 5 }, after: { passed: 4, attempts: 5 }, broke: false }]);
    expect(d.flipped.find((f: { task: string }) => f.task === 'h1')).toMatchObject({ broke: false, change: 'worse' });
    expect(sg.verdict).not.toBe('worse');
  }, 120_000);

  it('a verify whose result cannot be decided gives the suggestion back (not stuck verifying) and keeps its run succeeded', async () => {
    const ev = s.services.evals;
    const db = s.services.dbs.main.db;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [byId('d1', 'dev'), byId('h1', 'heldout', 2)], { mockDataVersion: 2 }, null, true);
    const base = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, suggest: false });
    const d1 = await db.selectFrom('eval_tasks').select('id').where('suite_id', '=', suite.id).where('key', '=', 'd1').executeTakeFirstOrThrow();
    const sid = newId();
    const now = Date.now();
    await db
      .insertInto('suggestions')
      .values({ tenant_id: DEFAULT_TENANT_ID, id: sid, run_id: base.id, server_id: srv.id, cause: 'wrong_tool', kind: 'describe', tools: JSON.stringify(['get_pet_by_id']), affected_task_ids: JSON.stringify([d1.id]), overlay_patch: JSON.stringify({ ops: [{ op: 'set', selector: 'operationId:getPetById', field: 'description', value: 'Find pet by ID.' }] }), spec_patch: null, rationale: 'r', predicted_delta: 1, status: 'proposed', created_at: now, updated_at: now })
      .execute();
    const proto = Object.getPrototypeOf(ev) as { settleVerdict: () => Promise<unknown> };
    const spy = vi.spyOn(proto, 'settleVerdict').mockRejectedValue(new Error('boom'));
    try {
      await ev.verify(DEFAULT_TENANT_ID, sid, null);
      await s.services.jobs.idle();
    } finally {
      spy.mockRestore();
    }
    const sg = await ev.suggestion(DEFAULT_TENANT_ID, sid);
    expect(sg.status).toBe('proposed');
    expect((await ev.run(DEFAULT_TENANT_ID, sg.verify_run_id!)).status).toBe('succeeded');
  }, 120_000);

  it('a cancelled verify run gives the suggestion back', async () => {
    const ev = s.services.evals;
    const db = s.services.dbs.main.db;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [byId('d1', 'dev')], { mockDataVersion: 2 }, null, true);
    const base = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, suggest: false });
    const sid = newId();
    const now = Date.now();
    await db
      .insertInto('suggestions')
      .values({ tenant_id: DEFAULT_TENANT_ID, id: sid, run_id: base.id, server_id: srv.id, cause: 'wrong_tool', kind: 'describe', tools: JSON.stringify(['get_pet_by_id']), affected_task_ids: JSON.stringify(['d1']), overlay_patch: JSON.stringify({ ops: [{ op: 'set', selector: 'operationId:getPetById', field: 'description', value: 'Find pet by ID.' }] }), spec_patch: null, rationale: 'r', predicted_delta: 1, status: 'proposed', created_at: now, updated_at: now })
      .execute();
    const started = await ev.verify(DEFAULT_TENANT_ID, sid, null);
    await ev.cancel(DEFAULT_TENANT_ID, started.verify_run_id!);
    await s.services.jobs.idle();
    expect((await ev.suggestion(DEFAULT_TENANT_ID, sid)).status).toBe('proposed');
  }, 120_000);
});
