import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Compiler from '@neurouter/compiler';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const failing = vi.hoisted(() => ({ on: false }));
vi.mock('@neurouter/compiler', async (importOriginal) => {
  const orig = await importOriginal<typeof Compiler>();
  return {
    ...orig,
    shapeResponse: (...a: Parameters<typeof orig.shapeResponse>) => {
      if (failing.on) throw new Error('shaping broke');
      return orig.shapeResponse(...a);
    },
  };
});

const SPEC = {
  openapi: '3.1.0',
  info: { title: 'People', version: '1.0.0' },
  paths: { '/people/{id}': { get: { operationId: 'getPerson', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }], responses: { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'integer' }, personalId: { type: 'string' } } } } } } } } } },
};

/** A response that cannot be shaped is withheld (an internal error), never returned raw past the overlay. */
describe('response shaping fails closed', () => {
  let s: RunningServer;
  let api: Server;
  let dir: string;
  let mcp: ReturnType<typeof rawMcp>;

  beforeAll(async () => {
    api = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 1, personalId: 'P-SECRET' }));
    });
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
    dir = mkdtempSync(join(tmpdir(), 'nr-shape-fail-'));
    writeFileSync(join(dir, 'spec.json'), JSON.stringify(SPEC));
    writeFileSync(join(dir, 'o.yaml'), 'overlay: 1\ntools:\n  operationId:getPerson:\n    response: { exclude: [personalId] }\n');
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      ['version: 1', 'servers:', '  - slug: people', '    name: People', `    spec: { path: ${JSON.stringify(join(dir, 'spec.json'))} }`, `    overlay: ${JSON.stringify(join(dir, 'o.yaml'))}`, '    exposure: { contract: 2 }', '    environments:', `      - { slug: live, kind: dev, baseUrl: "http://127.0.0.1:${(api.address() as { port: number }).port}", allowHttp: true }`].join('\n'),
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml'), NEUROUTER_EXECUTOR_MODE: 'off', UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' });
    mcp = rawMcp(`${s.url}/mcp/people/live`, await keyFor(s, 'people', 'live', ['tools:read']), { headers: { 'x-neurouter-contract': '2' } });
    await mcp.initialize();
  }, 90_000);
  afterAll(async () => {
    failing.on = false;
    await s?.close();
    api?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers an internal error without the upstream data', async () => {
    const okEnv = assertEnvelope((await mcp.call('get_person', { id: 1 })).result, 'get_person');
    expect(okEnv.data).toEqual({ id: 1 });
    failing.on = true;
    try {
      const r = (await mcp.call('get_person', { id: 1 })).result;
      expect(JSON.stringify(r)).not.toContain('P-SECRET');
      const env = assertEnvelope(r, 'get_person');
      expect(env.ok).toBe(false);
      expect(env.error.message).toContain('could not shape the result of get_person');
    } finally {
      failing.on = false;
    }
  });
});
