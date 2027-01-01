import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import type { EvalTask } from '@neurouter/evals';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootServer } from '../fakes/server.js';
import type { RunningServer } from '../../server.js';

const task = (p: Partial<EvalTask> & Pick<EvalTask, 'key'>): EvalTask => ({ category: 'single', prompt: '', rubric: '', assertions: [], referenceCalls: [], tags: [], enabled: true, ...p });

/**
 * 0.2.2 eval harness through the real server (stub LLM): the calibration gate rejects and disables a
 * task whose own reference fails; `called` checks sensitive arguments in the clear while the audit log
 * keeps them redacted; `--max-run-tokens` stops a run and marks it incomplete.
 */
describe('eval harness (calibration, redaction, run cap)', () => {
  let s: RunningServer;
  beforeAll(async () => {
    process.env.NEUROUTER_EVAL_LLM = 'stub';
    s = await bootServer({ NEUROUTER_EVAL_LLM: 'stub' });
  }, 60_000);
  afterAll(async () => {
    delete process.env.NEUROUTER_EVAL_LLM;
    await s?.close();
  });

  it('calibrates, runs only accepted tasks, and checks redacted arguments unredacted', async () => {
    const ev = s.services.evals;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const login = task({
      key: 'login',
      prompt: 'Log the user in (use username="user1", password="hunter2")',
      referenceCalls: [{ tool: 'login_user', arguments: { username: 'user1', password: 'hunter2' }, required: ['username', 'password'] }],
      assertions: [{ type: 'called', tool: 'login_user', args: { username: 'user1', password: 'hunter2' } }, { type: 'max_calls', n: 3 }],
    });
    const wrong = task({
      key: 'wrong',
      prompt: 'Find pet 1 (use pet_id=1) and tell me its name',
      referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: 1 } }],
      assertions: [{ type: 'called', tool: 'get_pet_by_id' }, { type: 'answer_contains', anyOf: ['Definitely-Not-A-Pet-Name'] }],
    });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [login, wrong], { mockDataVersion: 2 }, null, true);
    const cal = await ev.calibrateSuite(DEFAULT_TENANT_ID, srv.id, suite.id, { disableRejected: true, environmentId: env.id });
    expect(cal).toMatchObject({ passed: 1, rejected: 1, mockDataVersion: 2 });
    expect(cal.tasks.find((t) => t.key === 'wrong')!.reasons.join(' ')).toContain('not in the reference outcome');
    expect(ev.suiteMeta(await ev.suiteOf(DEFAULT_TENANT_ID, srv.id, suite.id)).calibration?.rejected).toBe(1);
    // --calibrate-with: one tool-mode model pass over the accepted tasks; disagreements are flagged, never dropped
    const withModel = await ev.calibrateSuite(DEFAULT_TENANT_ID, srv.id, suite.id, { environmentId: env.id, calibrateWith: 'stub' });
    expect(withModel).toMatchObject({ model: 'stub', rejected: 1 });
    expect(withModel.passed + withModel.flagged).toBe(1);

    const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true });
    expect(run.status).toBe('succeeded');
    const results = await ev.taskResults(DEFAULT_TENANT_ID, run.id);
    expect(results.map((r) => r.taskKey)).toEqual(['login']);
    const r = results[0]!;
    expect(r.assertionResults[0]).toMatchObject({ passed: true });
    expect(r.calls.find((c) => c.tool === 'login_user')!.arguments).toMatchObject({ password: 'hunter2' });
    expect(r).toMatchObject({ upstreamCalls: 1, callBudget: 3, overBudget: false });
    // the audit log stays redacted
    await s.services.auditStore.flush();
    const audit = await s.services.dbs.audit.db.selectFrom('audit_log').select(['params_redacted']).where('tool_name', '=', 'login_user').execute();
    expect(audit.length).toBeGreaterThan(0);
    for (const a of audit) expect(a.params_redacted).not.toContain('hunter2');
  }, 120_000);

  it('B7: ground truth uses full objects, not the overlay include; a stored $from path into a dropped field resolves', async () => {
    // P6 (GitHub, 0.3.0): repos/list-for-user's include has no `owner`; the 0.2.2 migrator bound issues_get_label.owner to
    // {"$from": "ref[0].data[0].owner.login"}, which resolved to nothing through shaping: 3 valid tasks rejected
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const spec = readFileSync(resolve(import.meta.dirname, '../../../../../examples/petstore/openapi.yaml'));
    const overlay = 'overlay: 1\ntools:\n  "operationId:findPetsByStatus":\n    response:\n      include: ["[].id", "[].name"]\n';
    const created = await s.services.servers.create({ tenantId: DEFAULT_TENANT_ID, slug: 'pets-b7', name: 'pets', spec: { bytes: spec, sourceUrl: null }, specSource: { path: 'petstore' }, createdBy: null, overlay: { yaml: overlay, source: 'file', message: 'b7' }, exposure: { contract: 2 } });
    expect(created.build.build.status).toBe('ok');
    const ev = s.services.evals;
    const srvId = created.server.id;
    const env = (await s.services.servers.environments(srvId)).find((e) => e.slug === 'mock')!;
    const byTag = task({
      key: 'tagged',
      category: 'multi',
      prompt: 'List available pets, then find pets with the first pet\'s first tag',
      referenceCalls: [
        { tool: 'find_pets_by_status', arguments: { status: 'available' }, required: ['status'] },
        { tool: 'find_pets_by_tags', arguments: { tags: [{ $from: 'ref[0].data[0].tags[0].name' }] }, required: ['tags'] },
      ],
      assertions: [{ type: 'called', tool: 'find_pets_by_status', args: { status: 'available' } }, { type: 'called', tool: 'find_pets_by_tags', args: { tags: [{ $from: 'ref[0].data[0].tags[0].name' }] } }],
    });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srvId, null, [byTag], { mockDataVersion: 2 }, null, true);
    const cal = await ev.calibrateSuite(DEFAULT_TENANT_ID, srvId, suite.id, { environmentId: env.id });
    expect(cal.tasks[0], JSON.stringify(cal.tasks[0])).toMatchObject({ status: 'passed' });
    const runner = await ev.referenceRunner(DEFAULT_TENANT_ID, srvId, 2, env.id);
    try {
      const gt = await runner.groundTruth(runner.resolve([byTag])[0]!);
      const first = (gt.refs[0]!.data as Array<Record<string, unknown>>)[0]!;
      expect(Object.keys(first)).toContain('tags');
      expect(gt.refs[1]).toMatchObject({ ok: true });
      // an unresolvable $from path is reported, not sent as a missing argument
      const broken = await runner.groundTruth({ ...byTag, referenceCalls: [byTag.referenceCalls[0]!, { tool: 'find_pets_by_tags', arguments: { tags: [{ $from: 'ref[0].data[0].nope.name' }] } }] });
      expect(broken.refs[1]).toMatchObject({ ok: false });
      expect(broken.refs[1]!.error).toMatch(/\$from ref\[0\]\.data\[0\]\.nope\.name does not resolve/);
    } finally {
      await runner.close();
    }
    // the agent still gets the overlay's default projection
    const tools = (await s.services.builds.tools(created.build.build.id)).find((t) => t.name === 'find_pets_by_status')!;
    expect(tools.shaping?.include).toEqual(['[].id', '[].name']);
  }, 120_000);

  it('a strict include (response.strict) holds for ground truth too: it is a ceiling, not the default view', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const spec = readFileSync(resolve(import.meta.dirname, '../../../../../examples/petstore/openapi.yaml'));
    const overlay = 'overlay: 1\ntools:\n  "operationId:findPetsByStatus":\n    response:\n      include: ["[].id", "[].name"]\n      strict: true\n';
    const created = await s.services.servers.create({ tenantId: DEFAULT_TENANT_ID, slug: 'pets-strict', name: 'pets', spec: { bytes: spec, sourceUrl: null }, specSource: { path: 'petstore' }, createdBy: null, overlay: { yaml: overlay, source: 'file', message: 'strict' }, exposure: { contract: 2 } });
    expect(created.build.build.status).toBe('ok');
    const srvId = created.server.id;
    const env = (await s.services.servers.environments(srvId)).find((e) => e.slug === 'mock')!;
    const listed = task({ key: 'listed', prompt: 'List available pets', referenceCalls: [{ tool: 'find_pets_by_status', arguments: { status: 'available' }, required: ['status'] }], assertions: [{ type: 'called', tool: 'find_pets_by_status' }] });
    const runner = await s.services.evals.referenceRunner(DEFAULT_TENANT_ID, srvId, 2, env.id);
    try {
      const gt = await runner.groundTruth(runner.resolve([listed])[0]!);
      const items = gt.refs[0]!.data as Array<Record<string, unknown>>;
      expect(items.length).toBeGreaterThan(0);
      for (const it of items) expect(Object.keys(it).sort()).toEqual(['id', 'name']);
    } finally {
      await runner.close();
    }
  }, 120_000);

  it('seed state: the reference and every attempt run on the data the task assumes; a seed that cannot be applied is rejected', async () => {
    const ev = s.services.evals;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const seeded = task({
      key: 'seeded',
      prompt: 'Find pet 1 (use pet_id=1) and tell me its name',
      referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: 1 }, required: ['pet_id'] }],
      assertions: [{ type: 'called', tool: 'get_pet_by_id' }, { type: 'answer_contains', from: 'ref[0].data.name', anyOf: ['Seeded-Rex'] }],
      seedState: { pet: [{ id: 1, name: 'Seeded-Rex', status: 'sold' }, { id: 2, name: 'Seeded-Tom' }] },
    });
    const unseedable = task({ key: 'unseedable', prompt: 'Find pet 1 (use pet_id=1)', referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: 1 } }], assertions: [{ type: 'called', tool: 'get_pet_by_id' }], seedState: { payouts: [{ id: 'po_1' }] } });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [seeded, unseedable], { mockDataVersion: 2 }, null, true);
    const cal = await ev.calibrateSuite(DEFAULT_TENANT_ID, srv.id, suite.id, { disableRejected: true, environmentId: env.id });
    expect(cal.tasks.find((t) => t.key === 'seeded')).toMatchObject({ status: 'passed' });
    expect(cal.tasks.find((t) => t.key === 'seeded')!.groundTruth).toContain('Seeded-Rex');
    expect(cal.tasks.find((t) => t.key === 'unseedable')).toMatchObject({ status: 'rejected', reasons: [expect.stringContaining('seed_state key "payouts" names no mock collection')] });
    // the CLI default: the budget is announced and enforced; trips are stored with the attempt
    const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, callBudget: 'announce' });
    expect(run.status).toBe('succeeded');
    const results = await ev.taskResults(DEFAULT_TENANT_ID, run.id);
    expect(results.map((r) => r.taskKey)).toEqual(['seeded']);
    const r = results[0]!;
    const seen = r.transcript.filter((t) => t.kind === 'tool_result' && t.name === 'get_pet_by_id').map((t) => (t as { text: string }).text);
    expect(seen.join('')).toContain('Seeded-Rex');
    expect(r).toMatchObject({ announcedBudget: 3, limits: { maxToolCalls: 3 }, trips: { budgetHit: false } });
    expect(r.trips!.mcpCalls).toBeGreaterThan(0);
    expect(r.trips!.llmTurns).toBeGreaterThan(0);
  }, 120_000);

  it('--max-run-tokens stops starting attempts and marks the run incomplete', async () => {
    const ev = s.services.evals;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const t = task({ key: 'pet', prompt: 'Find pet 1 (use pet_id=1)', referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: 1 } }], assertions: [{ type: 'called', tool: 'get_pet_by_id' }] });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [t], { mockDataVersion: 2 }, null, true);
    const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 5, trigger: 'cli', createdBy: null, wait: true, maxRunTokens: 1, concurrency: 4 });
    expect(run.status).toBe('succeeded');
    // 0.3.5 (B6): a real cap. Before, the 4 attempts in flight (concurrency 4) all started and ran past it; now an
    // attempt starts only while the cap covers its per-attempt token limit (200,000), so none does
    expect(ev.score(run)!.incomplete).toMatchObject({ attemptsRun: 0, attemptsPlanned: 5 });
    expect(ev.score(run)!.incomplete!.reason).toContain("per-attempt token limit 200000 does not fit the 1 left");
  }, 120_000);

  it('B3: suggestion LLM usage is recorded with the run, and --max-run-tokens covers it', async () => {
    const ev = s.services.evals;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    // a task the stub agent fails with bad arguments (it asks for pet 1): an actionable cause, so the suggester asks the LLM
    const t = task({ key: 'pet7', prompt: 'Find pet 1 (use pet_id=1)', referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: 1 } }], assertions: [{ type: 'called', tool: 'get_pet_by_id', args: { pet_id: 7 } }] });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [t], { mockDataVersion: 2 }, null, true);
    const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true });
    expect(run.status).toBe('succeeded');
    const fresh = await ev.run(DEFAULT_TENANT_ID, run.id);
    const u = ev.score(fresh)!.suggestUsage!;
    expect(u).toMatchObject({ model: await ev.model(DEFAULT_TENANT_ID), calls: 1, skipped: 0, budgetTokens: null });
    expect(u.inputTokens + u.outputTokens).toBeGreaterThan(0);
    // the suggestion calls are counted in the run's actual tokens
    const st = ev.stats(fresh)!;
    expect(st.tokens.suggest).toBe(u.inputTokens + u.cacheReadTokens + u.outputTokens);
    expect(st.tokens.total).toBe(st.tokens.agent + st.tokens.judge + st.tokens.claim + st.tokens.suggest!);
    // the run cap: it covers the attempt's (suite) token limit, and what the attempt leaves is too little for a suggestion call
    const small = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [t], { mockDataVersion: 2, limits: { maxTotalTokens: 8000 } }, null, true);
    const capped = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: small.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, maxRunTokens: 8000 });
    expect(ev.score(await ev.run(DEFAULT_TENANT_ID, capped.id))!.incomplete).toBeNull();
    const cu = ev.score(await ev.run(DEFAULT_TENANT_ID, capped.id))!.suggestUsage!;
    const [ar] = await ev.taskResults(DEFAULT_TENANT_ID, capped.id);
    expect(cu).toMatchObject({ calls: 0, skipped: 1, budgetTokens: 8000 - (ar!.inputTokens + ar!.cacheReadTokens + ar!.outputTokens) });
  }, 120_000);

  it('T1: the calibration gate checks state assertions on the mock state the reference left; an unknown resource is rejected', async () => {
    const ev = s.services.evals;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const add = { tool: 'add_pet', arguments: { name: 'State-Rex', photoUrls: [] } };
    const state = (resource: string, expect: 'exists' | { count: number } = 'exists') => ({ type: 'state' as const, resource, where: { name: 'State-Rex' }, expect });
    const ok = task({ key: 'state_ok', prompt: 'Add a pet named State-Rex', referenceCalls: [add], assertions: [{ type: 'called', tool: 'add_pet' }, state('pet')] });
    // the probe's mistake (Stripe "customers" for the mock resource "customer"): it used to match 0 items, and calibration never ran it
    const unknown = task({ key: 'state_unknown', prompt: 'Add a pet named State-Rex', referenceCalls: [add], assertions: [{ type: 'called', tool: 'add_pet' }, state('pets', { count: 0 })] });
    const wrong = task({ key: 'state_wrong', prompt: 'Add a pet named State-Rex', referenceCalls: [add], assertions: [{ type: 'called', tool: 'add_pet' }, state('pet', { count: 2 })] });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [ok, unknown, wrong], { mockDataVersion: 2 }, null, true);
    const cal = await ev.calibrateSuite(DEFAULT_TENANT_ID, srv.id, suite.id, { disableRejected: true, environmentId: env.id });
    const by = Object.fromEntries(cal.tasks.map((t) => [t.key, t]));
    expect(by.state_ok).toMatchObject({ status: 'passed', reasons: [] });
    expect(by.state_unknown).toMatchObject({ status: 'rejected' });
    expect(by.state_unknown!.reasons.join(' ')).toContain('state pets: unknown mock resource "pets" (did you mean "pet"?)');
    expect(by.state_wrong!.reasons.join(' ')).toContain('fails its own state assertion: 1 matching pet (expected 2)');
  }, 120_000);

  it('T6: fix suggestions run only when asked for (the CLI without --suggest spends no suggestion tokens)', async () => {
    const ev = s.services.evals;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    // the B3 task: the stub agent fails it with bad arguments, an actionable cause the suggester would ask the LLM about
    const t = task({ key: 'pet7', prompt: 'Find pet 1 (use pet_id=1)', referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: 1 } }], assertions: [{ type: 'called', tool: 'get_pet_by_id', args: { pet_id: 7 } }] });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [t], { mockDataVersion: 2 }, null, true);
    const off = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, suggest: false });
    expect(off.status).toBe('succeeded');
    expect((await ev.taskResults(DEFAULT_TENANT_ID, off.id))[0]!.passed).toBe(false);
    expect(ev.score(await ev.run(DEFAULT_TENANT_ID, off.id))!.suggestUsage).toBeUndefined();
    expect(ev.stats(await ev.run(DEFAULT_TENANT_ID, off.id))!.tokens.suggest).toBeUndefined();
    expect(await s.services.dbs.main.db.selectFrom('suggestions').select('id').where('run_id', '=', off.id).execute()).toEqual([]);
  }, 120_000);

  it('0.3.3: suite and task limits are stored, honored per attempt and kept with the results', async () => {
    const ev = s.services.evals;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const ref = { referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: 1 } }], assertions: [{ type: 'called' as const, tool: 'get_pet_by_id' }] };
    const plain = task({ key: 'plain', prompt: 'Find pet 1 (use pet_id=1)', ...ref });
    const big = task({ key: 'big', prompt: 'Find pet 1 (use pet_id=1)', ...ref, limits: { maxToolCalls: 150, maxTurns: 40 } });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [plain, big], { mockDataVersion: 2, limits: { wallMs: 600_000 } }, null, true);
    expect(Object.fromEntries((await ev.suiteTasks(DEFAULT_TENANT_ID, suite.id)).map((r) => [r.key, r.limits ? JSON.parse(r.limits) : null]))).toEqual({ plain: null, big: { maxToolCalls: 150, maxTurns: 40 } });
    const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true });
    const by = Object.fromEntries((await ev.taskResults(DEFAULT_TENANT_ID, run.id)).map((r) => [r.taskKey, r.limits]));
    expect(by).toEqual({ plain: { maxTurns: 25, maxToolCalls: 60, maxTotalTokens: 200_000, wallMs: 600_000 }, big: { maxTurns: 40, maxToolCalls: 150, maxTotalTokens: 200_000, wallMs: 600_000 } });
  }, 120_000);

  it('0.3.5 (B5): a transient LLM transport error is retried and the retry is stored with the attempt', async () => {
    const ev = s.services.evals;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    const t = task({ key: 'flaky', prompt: 'Find pet 1 (use pet_id=1)', referenceCalls: [{ tool: 'get_pet_by_id', arguments: { pet_id: 1 } }], assertions: [{ type: 'called', tool: 'get_pet_by_id' }] });
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, [t], { mockDataVersion: 2 }, null, true);
    // the first agent call's response body is cut off mid-read (undici), as in the 0.3.4 long-workflow run
    const real = ev.llm.bind(ev);
    let failed = false;
    const spy = vi.spyOn(ev, 'llm').mockImplementation(async (...a) => {
      const llm = await real(...a);
      return Object.assign(Object.create(Object.getPrototypeOf(llm) as object), llm, {
        create: async (...args: Parameters<typeof llm.create>) => {
          if (!failed) {
            failed = true;
            throw new TypeError('terminated');
          }
          return llm.create(...args);
        },
      });
    });
    try {
      const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true });
      expect(run.status).toBe('succeeded');
      const [r] = await ev.taskResults(DEFAULT_TENANT_ID, run.id);
      expect(r).toMatchObject({ endReason: 'end_turn', error: null, passed: true });
      expect(r!.llmRetries).toEqual([{ turn: 1, kind: 'transient', error: 'terminated', waitMs: expect.any(Number) }]);
    } finally {
      spy.mockRestore();
    }
  }, 120_000);
});
