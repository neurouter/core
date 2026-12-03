import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, importPetstore, type TestContext } from '../../../test/fakes/app-context.js';

describe('servers / specs / builds API', () => {
  let t: TestContext;
  let server: any;
  beforeAll(async () => {
    t = await createTestContext();
    server = await importPetstore(t);
  }, 60_000);
  afterAll(async () => t?.close());

  it('creates from pasted content (202 + job) with a mock environment and a lint-only readiness', async () => {
    expect(server).toMatchObject({ slug: 'petstore', kind: 'openapi', specFormat: 'openapi-3.0', visibleToolCount: 19, managedBy: 'console' });
    expect(server.environments.map((e: any) => e.slug)).toEqual(['mock']);
    expect(server.readiness).toMatchObject({ confidence: 'preliminary', runId: null });
    const list = await t.json(t.admin, { url: '/api/servers' }, 200);
    expect(list.items).toHaveLength(1);
  });

  it('409 on a taken slug, 422 spec_unsupported for Swagger 1.x', async () => {
    const dup = await t.as(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'petstore', name: 'x', source: { content: 'openapi: 3.0.0\ninfo: {title: x, version: "1"}\npaths: {}' } } });
    expect(dup.statusCode).toBe(409);
    const sw = await t.as(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'swag', name: 'x', source: { content: 'swagger: "1.2"\ninfo: {title: x, version: "1"}\npaths: {}' } } });
    expect(sw.statusCode).toBe(422);
    expect(JSON.parse(sw.body).code).toBe('spec_unsupported');
  });

  it('takes pasted specs up to 16 MiB, as a URL import (above the global 12 MiB body limit)', async () => {
    const spec = (chars: number) => {
      const head = 'openapi: 3.1.0\ninfo: {title: Big, version: "1"}\npaths:\n  /a:\n    get:\n      operationId: a\n      description: "';
      return `${head}${'x'.repeat(chars - head.length - 2)}"\n`;
    };
    const big = await t.as(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content: spec(15 * 1024 * 1024) } } });
    expect(big.statusCode).toBe(202);
    await t.s.services.jobs.idle();
    const over = await t.as(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content: spec(16 * 1024 * 1024 + 1) } } });
    expect(over.statusCode).toBe(422);
    expect(JSON.parse(over.body)).toMatchObject({ code: 'validation_failed', errors: [{ path: ['source', 'content'] }] });
  }, 60_000);

  it('imports Swagger 2.0 (converted; stored as openapi-3.0) through the preview and the direct create', async () => {
    const content = 'swagger: "2.0"\ninfo: {title: Old, version: "1"}\nhost: api.old.test\npaths:\n  /items:\n    get:\n      operationId: listItems\n      summary: List items\n      responses:\n        "200": {description: ok, schema: {type: array, items: {type: object, properties: {id: {type: string}}}}}\n';
    const acc = await t.json(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content } } }, 202);
    const p = await t.json(t.admin, { url: `/api/spec-previews/${acc.previewId}` }, 200);
    expect(p).toMatchObject({ status: 'ready', kind: 'openapi', format: 'openapi-3.0', counts: { tools: 1 } });
    expect(p.diagnostics).toContainEqual(expect.objectContaining({ severity: 'info', code: 'spec_converted' }));
    const out = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'old-api', name: 'Old', source: { content } } }, 202);
    await t.s.services.jobs.idle();
    expect(out.server).toMatchObject({ slug: 'old-api', kind: 'openapi', specFormat: 'openapi-3.0' });
    const d = await t.json(t.admin, { url: `/api/servers/${out.server.id}` }, 200);
    expect(d.latestBuild.visibleCount).toBe(1);
  });

  it('server detail, update, builds, stubs, specs, connect, ops tools, readiness', async () => {
    const d = await t.json(t.admin, { url: `/api/servers/${server.id}` }, 200);
    expect(d.latestBuild.visibleCount).toBe(19);
    const upd = await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${server.id}`, payload: { description: 'Pets', exposure: { discovery: 'search' } } }, 200);
    expect(upd.exposure.discovery).toBe('search');
    const builds = await t.json(t.admin, { url: `/api/servers/${server.id}/builds` }, 200);
    expect(builds.items[0].environments).toContain('mock');
    const bd = await t.json(t.admin, { url: `/api/builds/${builds.items[0].id}` }, 200);
    expect(bd.lint.score).toBeGreaterThan(0);
    const stubs = await t.json(t.admin, { url: `/api/builds/${builds.items[0].id}/stubs` }, 200);
    expect(stubs.namespaces[0].pyi).toContain('def get_pet_by_id');
    const specs = await t.json(t.admin, { url: `/api/servers/${server.id}/specs` }, 200);
    expect(specs.items[0].rev).toBe(1);
    const dl = await t.as(t.admin, { url: `/api/specs/${specs.items[0].id}/content` });
    expect(dl.body).toContain('openapi');
    const conn = await t.json(t.admin, { url: `/api/servers/${server.id}/connect` }, 200);
    expect(conn.mcpUrl).toBe('http://console.test/mcp/petstore/mock');
    expect(conn.clients.map((x: any) => x.id)).toEqual(['claude-code', 'claude', 'chatgpt', 'cursor', 'vscode', 'http']);
    // sign-in snippets carry no key (the client signs in in a browser); the key snippets keep the placeholder
    expect(conn.setupPageUrl).toBe(conn.mcpUrl);
    expect(conn.access).toBe('members');
    const byId = Object.fromEntries(conn.clients.map((x: any) => [x.id, x]));
    expect(byId['claude-code'].signInSnippet).toBe('claude mcp add --transport http petstore-mock http://console.test/mcp/petstore/mock');
    expect(byId['claude-code'].signInCodeModeOnlySnippet).toContain('--header "X-Neurouter-Exposure: code"');
    expect(JSON.parse(byId.cursor.signInSnippet)).toEqual({ mcpServers: { 'petstore-mock': { url: 'http://console.test/mcp/petstore/mock' } } });
    expect(JSON.parse(byId.vscode.signInSnippet)).toEqual({ servers: { 'petstore-mock': { type: 'http', url: 'http://console.test/mcp/petstore/mock' } } });
    for (const c of conn.clients) {
      for (const sn of [c.signInSnippet, c.signInCodeModeOnlySnippet]) if (sn !== null) expect(sn).not.toMatch(/NEUROUTER_API_KEY|neurouter-key|Authorization/);
      if (c.apiKey) expect(c.snippet).toMatch(/NEUROUTER_API_KEY|neurouter-key/);
    }
    // custom connectors in Claude and ChatGPT: paste the URL, sign in; never an API key
    for (const id of ['claude', 'chatgpt']) {
      expect(byId[id]).toMatchObject({ apiKey: false, signInSnippet: 'http://console.test/mcp/petstore/mock' });
      expect(byId[id].steps.length).toBeGreaterThan(1);
    }
    expect(byId.http.signInSnippet).toBeNull();
    const ops = await t.json(t.admin, { method: 'PUT', url: `/api/servers/${server.id}/ops-tools`, payload: { whoami: false } }, 200);
    expect(ops.items.find((o: any) => o.name === 'neurouter_whoami').enabled).toBe(false);
    const r = await t.json(t.admin, { url: `/api/servers/${server.id}/readiness` }, 200);
    expect(r.confidence).toBe('preliminary');
  });

  it('spec preview → create from preview (201)', async () => {
    const { readFile } = await import('node:fs/promises');
    const content = await readFile((await import('../../../test/fakes/app-context.js')).PETSTORE, 'utf8');
    const acc = await t.json(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content } } }, 202);
    const p = await t.json(t.admin, { url: `/api/spec-previews/${acc.previewId}` }, 200);
    expect(p).toMatchObject({ status: 'ready', counts: { tools: 19 } });
    const upd = await t.json(t.admin, { method: 'PATCH', url: `/api/spec-previews/${acc.previewId}`, payload: { slug: 'pets2', overlayOps: [{ op: 'set', selector: 'operationId:deletePet', field: 'hidden', value: true }] } }, 200);
    expect(upd.counts.hiddenByDefault).toBe(1);
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId: acc.previewId, slug: 'pets2', name: 'Pets 2' } }, 201);
    expect(created.visibleToolCount).toBe(18);
    expect(created.publishedOverlay.rev).toBe(1);
  });

  it('viewer can read but not write; anonymous is 401', async () => {
    const v = await t.user('viewer@test.dev', 'viewer');
    expect((await t.as(v, { url: '/api/servers' })).statusCode).toBe(200);
    const w = await t.as(v, { method: 'PATCH', url: `/api/servers/${server.id}`, payload: { description: 'x' } });
    expect(w.statusCode).toBe(403);
    expect(JSON.parse(w.body).reason).toBe('capability');
    expect((await t.as(null, { url: '/api/servers' })).statusCode).toBe(401);
    const csrf = await t.s.app.inject({ method: 'PATCH', url: `/api/servers/${server.id}`, payload: { description: 'x' }, headers: { cookie: t.admin.cookie } });
    expect(JSON.parse(csrf.body).reason).toBe('csrf');
  });

  it('delete needs the slug', async () => {
    const list = await t.json(t.admin, { url: '/api/servers' }, 200);
    const p2 = list.items.find((x: any) => x.slug === 'pets2');
    expect((await t.as(t.admin, { method: 'DELETE', url: `/api/servers/${p2.id}?confirm=nope` })).statusCode).toBe(422);
    expect((await t.as(t.admin, { method: 'DELETE', url: `/api/servers/${p2.id}?confirm=pets2` })).statusCode).toBe(204);
  });
});
