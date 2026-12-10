import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

type Env = Record<string, any>;
const V2_CODE = { 'x-neurouter-contract': '2', 'x-neurouter-exposure': 'code' };

/**
 * P7: a description that opens with reference markup (an HTML table of per-field scopes, a Markdown table) gave
 * search hits the purpose "Field Required Scope". The table is dropped at compile time, and a purpose that is no
 * sentence gives way to the operation summary.
 */
describe('contract 2: search_tools purposes are sentences or the summary (P7)', () => {
  let s: RunningServer;
  let key: string;
  const ok = { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { gid: { type: 'string' }, name: { type: 'string' } } } } } } };
  const spec = {
    openapi: '3.0.0',
    info: { title: 'Tasks', version: '1' },
    paths: {
      '/tasks/{task_gid}': {
        get: {
          operationId: 'get_task',
          summary: 'Get a task',
          description: '<b>Required scope: </b><code>tasks:read</code>\n\n<table><tr><th>Field</th><th>Required Scope</th></tr><tr><td><code>memberships</code></td><td><code>projects:read</code></td></tr></table>\n\nReturns the complete task record for a single task.',
          parameters: [{ name: 'task_gid', in: 'path', required: true, schema: { type: 'string' } }],
          responses: ok,
        },
      },
      '/projects/{project_gid}': {
        get: {
          operationId: 'get_project',
          summary: 'Get a project',
          description: '| Field | Required Scope |\n|---|---|\n| members | users:read |',
          parameters: [{ name: 'project_gid', in: 'path', required: true, schema: { type: 'string' } }],
          responses: ok,
        },
      },
    },
  };

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nr-p7-'));
    writeFileSync(join(dir, 'tasks.json'), JSON.stringify(spec));
    const file = join(dir, 'neurouter.yaml');
    writeFileSync(
      file,
      [
        'version: 1',
        'settings:',
        '  codeMode: { enabled: true }',
        'servers:',
        `  - { slug: tasks, name: Tasks, spec: { path: ${JSON.stringify(join(dir, 'tasks.json'))} }, exposure: { contract: 2 }, environments: [{ slug: mock, kind: dev, baseUrl: "mock:", codeMode: true }] }`,
      ].join('\n'),
    );
    s = await bootServer({ NEUROUTER_CONFIG: file });
    key = await keyFor(s, 'tasks', 'mock', ['tools:read', 'code:run']);
  }, 120_000);
  afterAll(async () => {
    await s?.close();
  });

  it('the effect sentence after an HTML table; the summary instead of a Markdown table', async () => {
    const c = rawMcp(`${s.url}/mcp/tasks/mock`, key, { headers: V2_CODE });
    await c.initialize();
    const r = assertEnvelope((await c.call('search_tools', { query: 'get task project' })).result as Env, 'search_tools');
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    const purposes = Object.fromEntries((r.data.tools as Env[]).map((t) => [String(t.name).replace(/^.*\./, ''), t.purpose]));
    expect(purposes.get_task).toBe('Returns the complete task record for a single task.');
    expect(purposes.get_project).toBe('Get a project');
  });
});
