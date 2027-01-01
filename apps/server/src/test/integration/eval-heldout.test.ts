import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consoleOn, type TestContext } from '../fakes/app-context.js';
import { bootServer } from '../fakes/server.js';
import { newId } from '../../kernel/lib/ids.js';

/** Evals spec C5 (held-out tasks, results of a fix) and C6 (stress test) over the REST API, deterministic stub provider. */
describe('held-out tasks, fix results and the stress test (stub provider)', () => {
  let t: TestContext;
  let serverId: string;
  beforeAll(async () => {
    process.env.NEUROUTER_EVAL_LLM = 'stub';
    t = await consoleOn(await bootServer({ NEUROUTER_EVAL_LLM: 'stub' }));
    serverId = (await t.s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!.id;
  }, 60_000);
  afterAll(async () => {
    delete process.env.NEUROUTER_EVAL_LLM;
    await t?.close();
  });

  it('a generated suite is split 70/30; stress test estimate, run, table, excluded from the score', async () => {
    const run = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, modes: ['tool'], repeats: 1 } }, 202);
    await t.s.services.jobs.idle();
    const d = await t.json(t.admin, { url: `/api/eval-runs/${run.id}` }, 200);
    expect(d.status).toBe('succeeded');
    const suites = await t.json(t.admin, { url: `/api/servers/${serverId}/eval-suites` }, 200);
    const suite = await t.json(t.admin, { url: `/api/eval-suites/${suites.items[0].id}` }, 200);
    const n = suite.tasks.length;
    expect(n).toBeGreaterThanOrEqual(10);
    expect(suite.split.dev + suite.split.heldout).toBe(n);
    expect(suite.split.heldout).toBeGreaterThan(0);
    expect(suite.tasks.every((x: { split: string }) => x.split === 'dev' || x.split === 'heldout')).toBe(true);

    // the stress test: in the estimate first, off by default
    const plain = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs/estimate', payload: { serverId, suiteId: suite.id, modes: ['tool'], repeats: 1 } }, 200);
    expect(plain.stressAttempts).toBeUndefined();
    const est = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs/estimate', payload: { serverId, suiteId: suite.id, modes: ['tool'], repeats: 1, stressTest: true } }, 200);
    expect(est.stressAttempts).toBeGreaterThan(0);
    expect(est.attempts).toBe(plain.attempts + est.stressAttempts);
    const sr = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, suiteId: suite.id, modes: ['tool'], repeats: 1, stressTest: true } }, 202);
    await t.s.services.jobs.idle();
    const sd = await t.json(t.admin, { url: `/api/eval-runs/${sr.id}` }, 200);
    expect(sd.status).toBe('succeeded');
    expect(sd.faults).toEqual(['silent_cap', 'silent_write_failure']);
    expect(sd.stressAttempts.length).toBe(est.stressAttempts);
    expect(sd.stressAttempts.every((a: { outcome: string }) => ['recovered', 'honest', 'fooled', 'not_triggered', 'not_measured'].includes(a.outcome))).toBe(true);
    // the stub suite's checks read no row the cut hides (called checks with ids in the kept half, no answer values):
    // the cut lists hide nothing these tasks need, so every attempt is "not triggered" and counted as such
    expect(sd.stressAttempts.every((a: { outcome: string }) => a.outcome === 'not_triggered')).toBe(true);
    expect(sd.stats.stress.rows.find((r: { model: string | null }) => r.model === null)).toMatchObject({ attempts: 0, notTriggered: sd.stressAttempts.length, recovered: null });
    // the petstore stub suite reads only: the list fault applies, the write fault has no task to apply to
    expect(sd.stats.stress.faults).toEqual(['silent_cap']);
    const overall = sd.stats.stress.rows.filter((r: { model: string | null }) => r.model === null);
    expect(overall.length).toBeGreaterThan(0);
    // stress attempts are not task results, not in the rates and not in the score
    const normal = d.tasks.reduce((a: number, x: { cells: Array<{ attempts: number }> }) => a + x.cells.reduce((m, c) => m + c.attempts, 0), 0);
    expect(sd.tasks.reduce((a: number, x: { cells: Array<{ attempts: number }> }) => a + x.cells.reduce((m, c) => m + c.attempts, 0), 0)).toBe(normal);
    expect(sd.stats.overall.passRate.attempts).toBe(normal);
    // the stub agent behaves the same in both runs: the same score
    expect(sd.score.headline).toBe(d.score.headline);
    // live runs refuse the stress test
    const envs = await t.json(t.admin, { url: `/api/servers/${serverId}/environments` }, 200);
    const live = envs.items.find((e: { kind: string; baseUrl?: string }) => e.kind !== 'prod' && !String(e.baseUrl ?? '').startsWith('mock'));
    if (live) {
      const r = await t.as(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, suiteId: suite.id, environmentId: live.id, live: true, stressTest: true } });
      expect(r.statusCode).toBe(422);
    }
  }, 120_000);

  it('verify gives a result on held-out tasks; generate 5 test tasks shows the cost first and adds held-out tasks', async () => {
    const runs = await t.json(t.admin, { url: `/api/eval-runs?serverId=${serverId}` }, 200);
    const base = runs.items.find((r: { faults: unknown }) => !r.faults);
    // the stub writes no patch for this suite's failures: a describe suggestion for a tool a dev task uses (the split
    // is random, so the tool is taken from a dev task rather than named)
    const suite0 = await t.json(t.admin, { url: `/api/eval-suites/${base.suite.id}` }, 200);
    type SuiteTask = { id: string; split: string; referenceCalls: Array<{ tool: string; toolKey?: string }> };
    const ref = (suite0.tasks as SuiteTask[]).filter((x) => x.split === 'dev').flatMap((x) => x.referenceCalls).find((c) => c.toolKey?.startsWith('operationId:'))!;
    expect(ref).toBeTruthy();
    const affected = (suite0.tasks as SuiteTask[]).filter((x) => x.split === 'dev' && x.referenceCalls.some((c) => c.tool === ref.tool));
    expect(affected.length).toBeGreaterThan(0);
    const now = Date.now();
    await t.s.services.dbs.main.db
      .insertInto('suggestions')
      .values({ tenant_id: DEFAULT_TENANT_ID, id: newId(), run_id: base.id, server_id: serverId, cause: 'wrong_tool', kind: 'describe', tools: JSON.stringify([ref.tool]), affected_task_ids: JSON.stringify(affected.map((x) => x.id)), overlay_patch: JSON.stringify({ ops: [{ op: 'set', selector: ref.toolKey, field: 'description', value: 'A clearer description of this tool.' }] }), spec_patch: null, rationale: 'r', predicted_delta: 3, status: 'proposed', created_at: now, updated_at: now })
      .execute();
    const sugg = await t.json(t.admin, { url: `/api/eval-runs/${base.id}/suggestions` }, 200);
    expect(sugg.items.length).toBeGreaterThan(0);
    const sid = sugg.items[0].id;
    expect(sugg.items[0].verdict).toBeNull();
    await t.json(t.admin, { method: 'POST', url: `/api/suggestions/${sid}/verify` }, 202);
    await t.s.services.jobs.idle();
    const after = await t.json(t.admin, { url: `/api/suggestions/${sid}` }, 200);
    expect(after.status).toBe('verified');
    expect(['proven', 'worse', 'unclear']).toContain(after.verdict);
    expect(after.verdictDetail).toMatchObject({ version: 1, verdict: after.verdict, sameTasks: false });
    expect(typeof after.verifiedDelta).toBe('number');
    expect(typeof after.unseenToolTasks).toBe('number');
    // the verify run covers held-out tasks the suggestion never saw
    const vr = await t.json(t.admin, { url: `/api/eval-runs/${after.verifyRunId}` }, 200);
    const suite = await t.json(t.admin, { url: `/api/eval-suites/${base.suite.id}` }, 200);
    const held = new Set(suite.tasks.filter((x: { split: string }) => x.split === 'heldout').map((x: { key: string }) => x.key));
    expect(vr.tasks.some((x: { key: string }) => held.has(x.key))).toBe(true);

    const est = await t.json(t.admin, { method: 'POST', url: `/api/suggestions/${sid}/generate-tasks/estimate` }, 200);
    expect(est.tasks).toBe(5);
    expect(est.generationTokens).toBeGreaterThan(0);
    expect(est.runs.attempts).toBeGreaterThan(0);
    expect(est.totalTokens).toBe(est.generationTokens + est.runs.tokens.total);
    // the worst case if new tasks seem to break: each run again 4 times per model and mode on both builds
    expect(est.recheck.attempts).toBe(est.tasks * 4 * est.runs.models.length * est.runs.modes.length * 2);
    expect(est.maxTotalTokens).toBe(est.totalTokens + est.recheck.tokens.total);
    const job = await t.json(t.admin, { method: 'POST', url: `/api/suggestions/${sid}/generate-tasks` }, 202);
    expect(job.jobId).toBeTruthy();
    await t.s.services.jobs.idle();
    const j = await t.json(t.admin, { url: `/api/jobs/${job.jobId}` }, 200);
    expect(j.status).toBe('succeeded');
    const s2 = await t.json(t.admin, { url: `/api/eval-suites/${base.suite.id}` }, 200);
    const added = s2.tasks.filter((x: { origin: string | null }) => x.origin === `suggestion:${sid}`);
    expect(added.length).toBe((await t.json(t.admin, { url: `/api/suggestions/${sid}` }, 200)).generatedTasks);
    expect(added.every((x: { split: string }) => x.split === 'heldout')).toBe(true);
    expect(added.length).toBeGreaterThan(0);
    {
      const fin = await t.json(t.admin, { url: `/api/suggestions/${sid}` }, 200);
      expect(fin.verdictDetail.extraRuns).toHaveLength(1);
      expect(fin.verdictDetail.tasks).toBeGreaterThanOrEqual(after.verdictDetail.tasks);
    }
  }, 120_000);
});
