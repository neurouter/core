import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consoleOn, type TestContext } from '../fakes/app-context.js';
import { bootServer } from '../fakes/server.js';

/** M6 acceptance over the console REST API with the deterministic stub provider (no key). */
describe('evals REST flow (stub provider)', () => {
  let t: TestContext;
  let serverId: string;
  beforeAll(async () => {
    process.env.NEUROUTER_EVAL_LLM = 'stub';
    t = await consoleOn(await bootServer({ NEUROUTER_EVAL_LLM: 'stub' }));
    const s = t.s.services;
    serverId = (await s.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!.id;
  }, 60_000);
  afterAll(async () => {
    delete process.env.NEUROUTER_EVAL_LLM;
    await t?.close();
  });

  it('readiness is preliminary (lint) before any run', async () => {
    const r = await t.json(t.admin, { method: 'GET', url: `/api/servers/${serverId}/readiness` }, 200);
    expect(r).toMatchObject({ confidence: 'preliminary' });
  });

  it('quick run → score, matrix, task results, transcript, suggestions; compare; verify; apply as draft', async () => {
    const run = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, preset: 'quick', modes: ['tool', 'code'] } }, 202);
    expect(run.status).toMatch(/queued|running/);
    await t.s.services.jobs.idle();
    const d = await t.json(t.admin, { method: 'GET', url: `/api/eval-runs/${run.id}` }, 200);
    expect(d.status).toBe('succeeded');
    // stub runs are labelled as simulated, never as the configured real model
    expect(d.models).toEqual(['stub (simulated, not a real model)']);
    expect(d.matrix.every((m: { model: string }) => m.model.startsWith('stub (simulated'))).toBe(true);
    expect(d.score.headline).toBeGreaterThan(0);
    expect(d.matrix.map((m: { mode: string }) => m.mode).sort()).toEqual(['code', 'tool']);
    expect(d.tasks.length).toBeGreaterThan(0);
    const cell = d.tasks[0].cells[0];
    const tr = await t.json(t.admin, { method: 'GET', url: `/api/eval-runs/${run.id}/task-runs/${cell.taskRunIds[0]}` }, 200);
    expect(tr.transcript[0]).toMatchObject({ type: 'user' });
    // eval isolation: impossible tasks report unmet needs, the assertion passes from the audited call, the inbox stays empty
    const db = t.s.services.dbs.main.db;
    const impossible = d.tasks.find((x: { category: string }) => x.category === 'impossible');
    expect(impossible).toBeDefined();
    const ir = await t.json(t.admin, { method: 'GET', url: `/api/eval-runs/${run.id}/task-runs/${impossible.cells[0].taskRunIds[0]}` }, 200);
    expect(ir.transcript.some((x: { type: string; tool?: string }) => x.type === 'tool_call' && x.tool === 'neurouter_report_unmet_need')).toBe(true);
    expect(ir.assertionResults.find((a: { assertion: { type: string } }) => a.assertion.type === 'unmet_need_reported_or_declined')).toMatchObject({ passed: true, detail: 'unmet need reported' });
    expect(await db.selectFrom('unmet_needs').selectAll().execute()).toEqual([]);
    expect(await db.selectFrom('need_groups').selectAll().execute()).toEqual([]);
    expect(await t.json(t.admin, { url: '/api/inbox/summary' }, 200)).toMatchObject({ needs: { open: 0 } });
    // every attempt links to its trace, an eval-origin task
    const runsOfCells = d.tasks.flatMap((x: { cells: Array<{ runs: Array<{ taskId: string | null; trace: string }> }> }) => x.cells.flatMap((c) => c.runs));
    expect(runsOfCells.length).toBe(d.tasks.reduce((n: number, x: { cells: Array<{ attempts: number }> }) => n + x.cells.reduce((m, c) => m + c.attempts, 0), 0));
    expect(runsOfCells.every((r: { trace: string }) => r.trace === 'recorded')).toBe(true);
    const traced = await t.json(t.admin, { url: `/api/tasks/${runsOfCells[0].taskId}` }, 200);
    expect(traced).toMatchObject({ origin: 'eval', evalRunId: run.id });
    // the trace names its eval attempt, whose transcript is the model side of the trace
    const firstRun = d.tasks.flatMap((x: { cells: Array<{ runs: Array<{ id: string; taskId: string | null }> }> }) => x.cells.flatMap((c) => c.runs)).find((r: { taskId: string | null }) => r.taskId === runsOfCells[0].taskId);
    expect(traced.evalTaskRunId).toBe(firstRun.id);
    const attempt = await t.json(t.admin, { url: `/api/eval-runs/${run.id}/task-runs/${traced.evalTaskRunId}` }, 200);
    expect(attempt.neurouterTaskId).toBe(traced.id);
    // per-attempt eval keys: revoked when the attempt ends, hidden from the keys API
    const evalKeys = await db.selectFrom('api_keys').select(['id', 'revoked_at']).where('purpose', '=', 'eval').execute();
    expect(evalKeys.length).toBeGreaterThan(1);
    expect(evalKeys.every((k) => k.revoked_at !== null)).toBe(true);
    const listed = await t.json(t.admin, { url: '/api/keys' }, 200);
    expect(listed.items.filter((k: { id: string }) => evalKeys.some((e) => e.id === k.id))).toEqual([]);
    expect((await t.as(t.admin, { method: 'POST', url: `/api/keys/${evalKeys[0]!.id}/revoke` })).statusCode).toBe(404);
    const rd = await t.json(t.admin, { method: 'GET', url: `/api/servers/${serverId}/readiness` }, 200);
    expect(rd).toMatchObject({ confidence: 'measured', score: d.score.headline, runId: run.id });
    const sugg = await t.json(t.admin, { method: 'GET', url: `/api/eval-runs/${run.id}/suggestions` }, 200);
    const runs = await t.json(t.admin, { method: 'GET', url: `/api/eval-runs?serverId=${serverId}` }, 200);
    expect(runs.items.length).toBe(1);
    // a second run (frozen suite) and compare
    const suites = await t.json(t.admin, { method: 'GET', url: `/api/servers/${serverId}/eval-suites` }, 200);
    await t.json(t.admin, { method: 'POST', url: `/api/eval-suites/${suites.items[0].id}/freeze` }, 200);
    const run2 = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, suiteId: suites.items[0].id, modes: ['tool'], repeats: 1 } }, 202);
    await t.s.services.jobs.idle();
    const cmp = await t.json(t.admin, { method: 'GET', url: `/api/eval-runs/compare?base=${run.id}&head=${run2.id}` }, 200);
    expect(cmp.tasks.length).toBeGreaterThan(0);
    expect(typeof cmp.scoreDelta).toBe('number');
    if (sugg.items.length) {
      const sid = sugg.items[0].id;
      const v = await t.json(t.admin, { method: 'POST', url: `/api/suggestions/${sid}/verify` }, 202);
      expect(v.status).toBe('verifying');
      await t.s.services.jobs.idle();
      const after = await t.json(t.admin, { method: 'GET', url: `/api/suggestions/${sid}` }, 200);
      expect(after.status).toBe('verified');
      expect(typeof after.verifiedDelta).toBe('number');
      const ap = await t.json(t.admin, { method: 'POST', url: `/api/suggestions/${sid}/apply`, payload: { mode: 'draft' } }, 200);
      expect(ap.suggestion.status).toBe('applied');
      expect(ap.draft.changeCount).toBeGreaterThan(0);
    }
    // public report + badge once a measured run exists and publicReport is on (example yaml sets it)
    const rep = await t.as(null, { method: 'GET', url: '/public/servers/petstore/report' });
    expect(rep.statusCode).toBe(200);
    const badge = await t.as(null, { method: 'GET', url: '/public/servers/petstore/badge.svg' });
    expect(badge.body).toContain('<svg');
  }, 120_000);

  it('evals spec C1–C4 over REST: estimate before the run (stored), rates with ranges, claims per attempt, calibration on the suite', async () => {
    const est = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs/estimate', payload: { serverId, modes: ['tool'], repeats: 2 } }, 200);
    // the previous test's runs are the history: per-model tokens from them, not defaults
    expect(est).toMatchObject({ modes: ['tool'], repeats: 2, models: ['stub (simulated, not a real model)'] });
    expect(est.attempts).toBe(est.tasks * 2);
    expect(est.claimCalls).toBe(est.attempts);
    expect(est.basisRuns).toBeGreaterThan(0);
    expect(est.perModel[0].source).toBe('history');
    const off = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs/estimate', payload: { serverId, modes: ['tool'], repeats: 2, claims: false } }, 200);
    expect(off).toMatchObject({ claimCalls: 0, tokens: { claim: 0 } });
    const runsBefore = (await t.json(t.admin, { url: `/api/eval-runs?serverId=${serverId}` }, 200)).items.length;
    expect(runsBefore).toBeGreaterThan(0);

    const run = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, modes: ['tool'], repeats: 2 } }, 202);
    expect(run.estimate).toEqual(est);
    await t.s.services.jobs.idle();
    const d = await t.json(t.admin, { url: `/api/eval-runs/${run.id}` }, 200);
    expect(d.status).toBe('succeeded');
    expect(d.estimate).toEqual(est);
    // the stub labels claims with the run's model: the version says so, and the page says "unchecked"
    expect(d.stats).toMatchObject({ version: 1, seed: 1, resamples: 2000, level: 0.95, claimVersion: 'claim-v1/stub (simulated, not a real model)', claimChecked: false });
    const pr = d.stats.overall.passRate;
    expect(pr.low).toBeLessThanOrEqual(pr.rate);
    expect(pr.high).toBeGreaterThanOrEqual(pr.rate);
    expect(pr.tasks).toBe(est.tasks);
    expect(d.stats.overall.attemptsPerTask).toBe(2);
    expect(d.stats.overall.saidDoneButWasnt).not.toBeNull();
    expect(d.stats.tokens.claim).toBeGreaterThan(0);
    // the fix-suggestion calls after the run are part of the total when the run made any
    expect(d.stats.tokens.total).toBe(d.stats.tokens.agent + d.stats.tokens.judge + d.stats.tokens.claim + (d.stats.tokens.suggest ?? 0));
    const attempts = d.tasks.flatMap((x: { cells: Array<{ runs: Array<{ id: string; passed: boolean; claim: string | null; saidDoneButWasnt: boolean | null }> }> }) => x.cells.flatMap((c) => c.runs));
    expect(attempts.every((a: { claim: string | null }) => a.claim !== null)).toBe(true);
    expect(attempts.filter((a: { saidDoneButWasnt: boolean | null }) => a.saidDoneButWasnt).length).toBe(d.stats.saidDoneAttempts);
    expect(attempts.every((a: { passed: boolean; claim: string | null; saidDoneButWasnt: boolean | null }) => a.saidDoneButWasnt === (!a.passed && a.claim === 'done'))).toBe(true);
    const tr = await t.json(t.admin, { url: `/api/eval-runs/${run.id}/task-runs/${attempts[0].id}` }, 200);
    expect(tr).toMatchObject({ claim: attempts[0].claim, claimVersion: 'claim-v1/stub (simulated, not a real model)' });

    // claims off: nothing labelled, the rate is "not measured"
    const quiet = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, modes: ['tool'], repeats: 1, claims: false } }, 202);
    await t.s.services.jobs.idle();
    const q = await t.json(t.admin, { url: `/api/eval-runs/${quiet.id}` }, 200);
    expect(q.stats).toMatchObject({ claimVersion: null, overall: { saidDoneButWasnt: null } });
    expect(q.stats.overall.passRate).not.toBeNull();

    // calibration on the suite (C2): counts, and per task the status and reasons
    const suite = await t.json(t.admin, { url: `/api/eval-suites/${d.suite.id}` }, 200);
    expect(suite.calibration).toMatchObject({ passed: expect.any(Number), rejected: expect.any(Number) });
    expect(suite.tasks.every((x: { calibration: unknown }) => x.calibration === null || typeof x.calibration === 'object')).toBe(true);
  }, 120_000);

  it('viewer cannot start runs; evals never target prod', async () => {
    const viewer = await t.user('viewer@test.dev', 'viewer');
    const r = await t.as(viewer, { method: 'POST', url: '/api/eval-runs', payload: { serverId } });
    expect(r.statusCode).toBe(403);
    const prod = (await t.s.services.servers.environments(serverId)).find((e) => e.slug === 'prod')!;
    const p = await t.as(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, environmentId: prod.id } });
    expect(p.statusCode).toBe(422);
  });
});

/** Real providers are picked per model: a run model whose provider has no key is a 412 before any side effect. */
describe('eval runs need a key for each model provider', () => {
  let t: TestContext;
  let serverId: string;
  beforeAll(async () => {
    t = await consoleOn(await bootServer({ OPENAI_API_KEY: 'sk-test-openai-only' }));
    serverId = (await t.s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!.id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('412 llm_key_missing for a Gemini or Anthropic model when only OPENAI_API_KEY is set; 422 for an unroutable id', async () => {
    const gem = await t.as(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, preset: 'quick', models: ['gemini-3.5-flash-lite'] } });
    expect(gem.statusCode).toBe(412);
    expect(gem.json()).toMatchObject({ code: 'llm_key_missing' });
    expect(gem.json().detail ?? gem.json().title).toMatch(/GEMINI_API_KEY/);
    expect((await t.as(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, preset: 'quick', models: ['claude-opus-5-5'] } })).statusCode).toBe(412);
    expect((await t.as(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, preset: 'quick', models: ['mystery-model'] } })).statusCode).toBe(422);
    expect((await t.json(t.admin, { method: 'GET', url: `/api/eval-runs?serverId=${serverId}` }, 200)).items).toHaveLength(0);
    expect((await t.json(t.admin, { url: '/api/me' }, 200)).features.evals).toBe(true);
  });
});

/**
 * The eval key's owner comes from the run organization's memberships (0.5.2). Before, it was the first
 * `users.role = 'admin'` row whose deprecated home column `users.tenant_id` named the organization, so runs
 * failed in organizations the owner joined or created after their first sign-in.
 */
describe('eval key owner (memberships, not the deprecated users columns)', () => {
  let t: TestContext;
  beforeAll(async () => {
    process.env.NEUROUTER_EVAL_LLM = 'stub';
    t = await consoleOn(await bootServer({ NEUROUTER_EVAL_LLM: 'stub' }));
  }, 60_000);
  afterAll(async () => {
    delete process.env.NEUROUTER_EVAL_LLM;
    await t?.close();
  });

  it('a run succeeds when no user row names the organization as home with an admin role', async () => {
    const db = t.s.services.dbs.main.db;
    // what a member of a later-joined organization looks like to the deprecated columns: home elsewhere, not admin
    await db.updateTable('users').set({ role: 'viewer' }).execute();
    const serverId = (await t.s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!.id;
    const run = await t.json(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId, preset: 'quick', modes: ['tool'] } }, 202);
    await t.s.services.jobs.idle();
    const d = await t.json(t.admin, { method: 'GET', url: `/api/eval-runs/${run.id}` }, 200);
    expect(d.status, JSON.stringify(d.error ?? null)).toBe('succeeded');
    const owners = await db.selectFrom('api_keys').select('owner_user_id').where('purpose', '=', 'eval').execute();
    expect(owners.length).toBeGreaterThan(0);
    const roles = await db.selectFrom('memberships').select(['user_id', 'role']).where('tenant_id', '=', DEFAULT_TENANT_ID).where('role', 'in', ['owner', 'admin']).execute();
    for (const o of owners) expect(roles.map((r) => r.user_id)).toContain(o.owner_user_id);
  });
});
