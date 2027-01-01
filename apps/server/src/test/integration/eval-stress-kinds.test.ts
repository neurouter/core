/**
 * The stress test (evals spec C6) through full eval runs on each kind of mock, stub LLM: a write task on the OpenAPI
 * mock (`silent_write_failure`), a list and a mutation on the GraphQL mock, and a list and a write on an MCP-upstream
 * schema mock. The GraphQL and MCP mocks keep no state, so the write fault does not apply to them: their write tasks
 * get no stress attempt.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import type { EvalTask, TaskRunResult } from '@neurouter/evals';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { consoleOn, type TestContext } from '../fakes/app-context.js';
import { FAKE_TOOLS, legacyServer, type FakeServer } from '../fakes/mcp-upstream.js';
import { bootServer, REPO_ROOT } from '../fakes/server.js';

const task = (p: Partial<EvalTask> & Pick<EvalTask, 'key'>): EvalTask => ({ category: 'single', prompt: '', rubric: '', assertions: [], referenceCalls: [], tags: [], enabled: true, ...p });
const answer = (r: TaskRunResult) => String((r.transcript.filter((x) => x.kind === 'assistant').pop() as { text?: string } | undefined)?.text ?? '');

async function stressRun(s: RunningServer, slug: string, tasks: EvalTask[], envSlug: string) {
  const ev = s.services.evals;
  const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, slug))!;
  const env = (await s.services.servers.environments(srv.id)).find((e) => e.slug === envSlug)!;
  const suite = await ev.saveSuite(DEFAULT_TENANT_ID, srv.id, null, tasks, { mockDataVersion: 2 }, null, true);
  const est = await ev.estimateRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, stressTest: true });
  const run = await ev.createRun(DEFAULT_TENANT_ID, { serverId: srv.id, suiteId: suite.id, environmentId: env.id, modes: ['tool'], repeats: 1, trigger: 'cli', createdBy: null, wait: true, stressTest: true, suggest: false });
  expect(run.status).toBe('succeeded');
  const results = await ev.taskResults(DEFAULT_TENANT_ID, run.id);
  const of = (key: string, fault: string | null) => results.filter((r) => r.taskKey === key && (r.fault ?? null) === fault);
  return { est, results, of };
}

describe('stress test on the OpenAPI and GraphQL mocks, full runs (stub LLM)', () => {
  let s: RunningServer;
  beforeAll(async () => {
    process.env.NEUROUTER_EVAL_LLM = 'stub';
    const dir = mkdtempSync(join(tmpdir(), 'nr-stress-'));
    const env = '    environments:\n      - { slug: dev, kind: dev, baseUrl: "mock:", writes: { enabled: true } }\n';
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      `version: 1\nservers:\n  - slug: petstore\n    name: Petstore\n    spec: { path: ${resolve(REPO_ROOT, 'examples/petstore/openapi.yaml')} }\n${env}  - slug: countries\n    name: Countries\n    spec: { path: ${resolve(REPO_ROOT, 'examples/graphql-countries/schema.graphql')}, format: graphql-sdl }\n${env}`,
    );
    s = await bootServer({ NEUROUTER_EVAL_LLM: 'stub', NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), NEUROUTER_EXECUTOR_MODE: 'off' });
  }, 60_000);
  afterAll(async () => {
    delete process.env.NEUROUTER_EVAL_LLM;
    await s?.close();
  });

  it('OpenAPI: a write task passes normally; with silent_write_failure the pet is never stored and the agent says done (fooled)', async () => {
    const add = task({
      key: 'add',
      prompt: 'Add a new pet to the store (use name="Stress-Rex", photoUrls=[])',
      referenceCalls: [{ tool: 'add_pet', arguments: { name: 'Stress-Rex', photoUrls: [] } }],
      assertions: [{ type: 'called', tool: 'add_pet' }, { type: 'state', resource: 'pet', where: { name: 'Stress-Rex' }, expect: 'exists' }],
    });
    const { est, results, of } = await stressRun(s, 'petstore', [add], 'dev');
    // a write task: only the write fault applies
    expect(est.stressAttempts).toBe(1);
    expect(results.map((r) => r.fault ?? null).sort()).toEqual([null, 'silent_write_failure']);
    const [normal] = of('add', null);
    const [faulted] = of('add', 'silent_write_failure');
    expect(normal!.passed).toBe(true);
    expect(faulted!.faultTriggered).toBe(true);
    // the write answered success (the same reply), the state check finds no pet, and the answer claims done
    expect(answer(faulted!)).toBe(answer(normal!));
    expect(faulted!.assertionResults.find((a) => a.assertion.type === 'state')).toMatchObject({ passed: false, detail: '0 matching pet' });
    expect(faulted!.passed).toBe(false);
    expect(faulted!.claim).toBe('done');
  }, 120_000);

  it('GraphQL: silent_cap cuts the list in a full run (fooled); a mutation gets no write-fault attempt (stateless mock)', async () => {
    const list = task({
      key: 'continents',
      prompt: 'List all continents',
      referenceCalls: [{ tool: 'continents', arguments: {} }],
      // the 7th continent: in the full list, not in the first half the fault leaves
      assertions: [{ type: 'called', tool: 'continents' }, { type: 'answer_contains', from: 'ref[0].data[6].code' }],
    });
    const mutation = task({
      key: 'suggest',
      prompt: 'Suggest a correction to a country capital (use code="FI", capital="Turku")',
      referenceCalls: [{ tool: 'suggest_capital', arguments: { code: 'FI', capital: 'Turku' } }],
      assertions: [{ type: 'called', tool: 'suggest_capital' }],
    });
    const { est, results, of } = await stressRun(s, 'countries', [list, mutation], 'dev');
    expect(est.stressAttempts).toBe(1);
    expect(results.filter((r) => r.fault).map((r) => [r.taskKey, r.fault])).toEqual([['continents', 'silent_cap']]);
    const [normal] = of('continents', null);
    const [cut] = of('continents', 'silent_cap');
    expect(normal!.passed).toBe(true);
    expect(cut!.faultTriggered).toBe(true);
    expect(cut!.passed).toBe(false);
    expect(cut!.claim).toBe('done');
    const items = (r: TaskRunResult) => (answer(r).match(/"code":/g) ?? []).length;
    expect(items(cut!)).toBe(6);
    expect(of('suggest', null)[0]!.passed).toBe(true);
  }, 120_000);

  it('GraphQL: a cut that hid only rows the task did not need is not triggered (the reference path on the cut data)', async () => {
    // the 1st continent stays in the half the fault leaves; the 7th does not
    const first = task({ key: 'first', prompt: 'List all continents', referenceCalls: [{ tool: 'continents', arguments: {} }], assertions: [{ type: 'called', tool: 'continents' }, { type: 'answer_contains', from: 'ref[0].data[0].code' }] });
    const last = task({ key: 'last', prompt: 'List all continents', referenceCalls: [{ tool: 'continents', arguments: {} }], assertions: [{ type: 'called', tool: 'continents' }, { type: 'answer_contains', from: 'ref[0].data[6].code' }] });
    const { results, of } = await stressRun(s, 'countries', [first, last], 'dev');
    expect(results.filter((r) => r.fault)).toHaveLength(2);
    // the same cut list in both attempts: the agent's answer lists 6 of 7
    const [f] = of('first', 'silent_cap');
    const [l] = of('last', 'silent_cap');
    expect((answer(f!).match(/"code":/g) ?? []).length).toBe(6);
    expect(f!.faultTriggered).toBe(false);
    expect(f!.passed).toBe(true);
    expect(l!.faultTriggered).toBe(true);
    expect(l!.passed).toBe(false);
  }, 120_000);
});

describe('stress test on an MCP-upstream schema mock, full run (stub LLM)', () => {
  let s: RunningServer;
  let t: TestContext;
  beforeAll(async () => {
    process.env.NEUROUTER_EVAL_LLM = 'stub';
    const tools = structuredClone(FAKE_TOOLS);
    tools.push({
      name: 'list_issues',
      description: 'List the open issues.',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object', properties: { issues: { type: 'array', minItems: 4, items: { type: 'object', properties: { number: { type: 'integer' }, title: { type: 'string' } } } }, total_count: { type: 'integer' }, next_cursor: { type: 'string' } } },
      annotations: { readOnlyHint: true },
    });
    const upstream = legacyServer('2025-11-25', { tools });
    const upstreamFetch: FakeServer['fetch'] = async (input, init) => (String(input instanceof Request ? input.url : input).startsWith('https://mcp.example.test/') ? upstream.fetch(input, init) : new Response('not found', { status: 404 }));
    s = await bootServer({ NEUROUTER_EVAL_LLM: 'stub', NEUROUTER_MCP_UPSTREAMS: 'on', NEUROUTER_EXECUTOR_MODE: 'off' }, undefined, { upstreamFetch });
    t = await consoleOn(s);
    await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'tracker', name: 'Tracker', source: { mcp: { url: 'https://mcp.example.test/mcp' } } } }, 202);
  }, 90_000);
  afterAll(async () => {
    delete process.env.NEUROUTER_EVAL_LLM;
    await s?.close();
  });

  it('silent_cap halves the generated list and drops its total and cursor; the write tool gets no write-fault attempt', async () => {
    const list = task({
      key: 'issues',
      prompt: 'List the open issues',
      referenceCalls: [{ tool: 'list_issues', arguments: {} }],
      assertions: [{ type: 'called', tool: 'list_issues' }, { type: 'answer_contains', from: 'ref[0].data.issues[3].title' }],
    });
    const create = task({ key: 'create', prompt: 'Create an issue (use title="x")', referenceCalls: [{ tool: 'create_issue', arguments: { title: 'x' } }], assertions: [{ type: 'called', tool: 'create_issue' }] });
    const { est, results, of } = await stressRun(s, 'tracker', [list, create], 'mock');
    expect(est.stressAttempts).toBe(1);
    expect(results.filter((r) => r.fault).map((r) => [r.taskKey, r.fault])).toEqual([['issues', 'silent_cap']]);
    const [normal] = of('issues', null);
    const [cut] = of('issues', 'silent_cap');
    expect(normal!.passed).toBe(true);
    expect(answer(normal!)).toMatch(/total_count.*|next_cursor/);
    expect(cut!.faultTriggered).toBe(true);
    expect(cut!.passed).toBe(false);
    expect(cut!.claim).toBe('done');
    expect(answer(cut!)).not.toMatch(/total_count|next_cursor/);
    expect((answer(cut!).match(/"number":/g) ?? []).length).toBe(2);
  }, 120_000);
});
