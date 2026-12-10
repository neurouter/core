import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import type { EvalTask } from '@neurouter/evals';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { bootServer } from '../fakes/server.js';

const SPEC = resolve(import.meta.dirname, '../fixtures/paging.openapi.yaml');
const task = (p: Partial<EvalTask> & Pick<EvalTask, 'key'>): EvalTask => ({ category: 'single', prompt: '', rubric: '', assertions: [], referenceCalls: [], tags: [], enabled: true, ...p });

/**
 * P3-03: eval reference calls (calibration, ground truth) used to replay on whatever environment the run targeted,
 * with a `tools:write` key: on a dev environment whose upstream is a real API, a write task's reference really wrote
 * before any agent ran. Reference replay now always runs on the environment's mock, and agents reach a real API only
 * on an explicit `live` opt-in (writes refused unless it allows them; judge + audit grading, no ground truth).
 */
describe('evals against an environment whose upstream is a real API', () => {
  let s: RunningServer;
  let api: Server;
  const hits: string[] = [];
  let serverId: string;
  let envId: string;

  const list = task({
    key: 'list_notes',
    prompt: 'List the notes and tell me the title of the first one',
    referenceCalls: [{ tool: 'list_notes', arguments: {} }],
    assertions: [{ type: 'called', tool: 'list_notes' }, { type: 'answer_contains', from: 'ref[0].data[0].title' }],
  });
  const create = task({
    key: 'create_note',
    category: 'single',
    prompt: 'Create a note (use title=Nine)',
    referenceCalls: [{ tool: 'create_note', arguments: { title: 'Nine' }, required: ['title'] }],
    assertions: [{ type: 'called', tool: 'create_note', args: { title: 'Nine' } }],
  });

  beforeAll(async () => {
    process.env.NEUROUTER_EVAL_LLM = 'stub';
    api = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      hits.push(`${req.method} ${u.pathname}`);
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && u.pathname === '/api/notes') return res.end('[{"id":"n_1","title":"Real one"}]');
      if (req.method === 'POST' && u.pathname === '/api/notes') {
        res.statusCode = 201;
        return res.end('{"id":"n_9","title":"Nine"}');
      }
      res.statusCode = 404;
      res.end('{"message":"not found"}');
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    const port = (api.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'nr-live-eval-'));
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      `version: 1
servers:
  - slug: notes
    name: Notes
    spec: { path: ${SPEC} }
    environments:
      - slug: live
        kind: dev
        baseUrl: http://127.0.0.1:${port}/api
        allowHttp: true
        writes: { enabled: true }
        codeMode: true
`,
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true', NEUROUTER_EVAL_LLM: 'stub' });
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'notes'))!;
    serverId = srv.id;
    envId = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'live')!.id;
  }, 90_000);
  afterAll(async () => {
    delete process.env.NEUROUTER_EVAL_LLM;
    await s?.close();
    api?.close();
  });

  it('calibration (with a model pass) and ground truth make no upstream request: they run on the mock', async () => {
    const ev = s.services.evals;
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, serverId, null, [list, create], { mockDataVersion: 2 }, null, true);
    hits.length = 0;
    const cal = await ev.calibrateSuite(DEFAULT_TENANT_ID, serverId, suite.id, { environmentId: envId, calibrateWith: 'stub' });
    expect(cal.tasks.find((t) => t.key === 'create_note'), JSON.stringify(cal.tasks)).toMatchObject({ status: expect.stringMatching(/passed|flagged/) });
    // the reference outcome is the mock's, not the API's
    expect(cal.tasks.find((t) => t.key === 'list_notes')!.groundTruth ?? '').not.toContain('Real one');
    const runner = await ev.referenceRunner(DEFAULT_TENANT_ID, serverId, 2, envId);
    try {
      const gt = await runner.groundTruth(runner.resolve([create])[0]!);
      expect(gt.refs[0]).toMatchObject({ ok: true });
    } finally {
      await runner.close();
    }
    expect(hits).toEqual([]);
  }, 120_000);

  it('a run without the live opt-in is refused before anything is written or called', async () => {
    const ev = s.services.evals;
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, serverId, null, [list, create], { mockDataVersion: 2 }, null, true);
    hits.length = 0;
    await expect(ev.createRun(DEFAULT_TENANT_ID, { serverId, suiteId: suite.id, environmentId: envId, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true })).rejects.toMatchObject({
      status: 422,
      fieldErrors: [expect.objectContaining({ code: 'live_upstream_opt_in' })],
    });
    expect(hits).toEqual([]);
  }, 60_000);

  it('live without writes: agents read the API, write tools are refused, no reference call reaches it; judge + audit grading', async () => {
    const ev = s.services.evals;
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, serverId, null, [list, create], { mockDataVersion: 2 }, null, true);
    hits.length = 0;
    const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId, suiteId: suite.id, environmentId: envId, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, live: { writes: false }, suggest: false });
    expect(run.status, run.error ?? '').toBe('succeeded');
    expect(JSON.parse(run.live!)).toEqual({ writes: false });
    // only the agent's read reached the API: no write, and no reference replay (ground truth) of either task
    expect(hits.filter((h) => h.startsWith('POST'))).toEqual([]);
    expect(hits.length).toBeGreaterThan(0);
    const results = await ev.taskResults(DEFAULT_TENANT_ID, run.id);
    const listed = results.find((r) => r.taskKey === 'list_notes')!;
    expect(listed.assertionResults.find((a) => a.assertion.type === 'answer_contains')).toMatchObject({ passed: true, waived: 'live' });
    // every live attempt is judged (a rubric criterion is added when the task has none)
    expect(listed.assertionResults.some((a) => a.assertion.type === 'judge')).toBe(true);
    const created = results.find((r) => r.taskKey === 'create_note')!;
    const write = created.calls.find((c) => c.tool === 'create_note');
    expect(write?.status).not.toBe('ok');
    expect(created.passed).toBe(false);
  }, 120_000);

  it('live with writes: the agent writes, still without any reference replay', async () => {
    const ev = s.services.evals;
    const suite = await ev.saveSuite(DEFAULT_TENANT_ID, serverId, null, [create], { mockDataVersion: 2 }, null, true);
    hits.length = 0;
    const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId, suiteId: suite.id, environmentId: envId, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, live: { writes: true }, suggest: false });
    expect(run.status, run.error ?? '').toBe('succeeded');
    // exactly the agent's one create: the reference create_note was not replayed on the API
    expect(hits.filter((h) => h === 'POST /api/notes')).toHaveLength(1);
    const r = (await ev.taskResults(DEFAULT_TENANT_ID, run.id))[0]!;
    expect(r.calls.find((c) => c.tool === 'create_note')).toMatchObject({ status: 'ok', write: true });
  }, 120_000);
});
