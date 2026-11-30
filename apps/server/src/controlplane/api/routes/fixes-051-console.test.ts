import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { createTestContext, importPetstore, type TestContext } from '../../../test/fakes/app-context.js';
import { pgliteKysely } from '../../../test/fakes/pglite.js';
import { probeVerdict } from '../../environments/probe.js';
import { toProblem } from '../problem.js';

const req = { id: 'r1', raw: { url: '/api/servers/x' }, url: '/api/servers/x' } as unknown as FastifyRequest;

/** 0.5.1: console API fixes (malformed ids, Test connection, revoke audit). */
describe('0.5.1 console API fixes', () => {
  let t: TestContext;
  let serverId: string;
  const probes: string[] = [];
  let status = 200;
  beforeAll(async () => {
    const up = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      probes.push(`${init.method ?? 'GET'} ${String(input)}`);
      return new Response(null, { status: String(input).includes('wrong-path') ? 404 : status });
    };
    t = await createTestContext({}, { upstreamFetch: up as never });
    serverId = (await importPetstore(t)).id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('a malformed id (or a slug) is a 404 on every id route, after the permission check', async () => {
    const urls = ['/api/servers/not-a-real-id', '/api/servers/petstore', '/api/servers/not-a-real-id/tools', '/api/servers/not-a-real-id/environments', '/api/tasks/not-a-real-id', '/api/inbox/issues/not-a-real-id', '/api/inbox/needs/not-a-real-id', '/api/tools/not-a-real-id', '/api/environments/not-a-real-id', '/api/eval-runs/x', '/api/eval-suites/x', '/api/audit/x', '/api/calls/x', '/api/specs/x', '/api/builds/x', '/api/jobs/x', '/api/scripts/x', '/api/suggestions/x'];
    for (const url of urls) {
      const r = await t.as(t.admin, { url });
      expect(r.statusCode, url).toBe(404);
      expect(JSON.parse(r.body).code, url).toBe('not_found');
    }
    // a viewer is still refused a write before the id is looked at
    const viewer = await t.user('viewer-051@example.test', 'viewer');
    expect((await t.as(viewer, { method: 'DELETE', url: '/api/servers/not-a-real-id?confirm=x' })).statusCode).toBe(403);
    // a well-formed id is still found
    expect((await t.as(t.admin, { url: `/api/servers/${serverId}` })).statusCode).toBe(200);
  });

  it('Postgres refusing a malformed uuid is a 404 problem, not a 500 (the root cause of the 500s)', async () => {
    const pg = await pgliteKysely<Record<string, never>>();
    try {
      let err: unknown;
      try {
        await (pg.db as unknown as { executeQuery: (q: unknown) => Promise<unknown> }).executeQuery({ sql: "select 'not-a-real-id'::uuid", parameters: [], query: { kind: 'RawNode' } });
      } catch (e) {
        err = e;
      }
      expect((err as { code?: string }).code).toBe('22P02');
      expect(toProblem(err, req).problem).toMatchObject({ status: 404, code: 'not_found' });
    } finally {
      await pg.close();
    }
  });

  it('Test connection: OK only for 2xx/3xx/401/403/405, says what was probed, and can test the unsaved base URL', () => {
    for (const s of [200, 204, 301, 401, 403, 405]) expect(probeVerdict('https://x.test/api', s).ok, String(s)).toBe(true);
    for (const s of [400, 404, 410, 500, 502]) expect(probeVerdict('https://x.test/api', s).ok, String(s)).toBe(false);
    expect(probeVerdict('https://x.test/api', 404).detail).toMatch(/^HEAD https:\/\/x\.test\/api answered 404/);
  });

  it('Test connection on an environment: honest status, and baseUrl in the body tests the form value', async () => {
    const env = await t.json(t.admin, { method: 'POST', url: `/api/servers/${serverId}/environments`, payload: { slug: 'dev', kind: 'dev', baseUrl: 'https://petstore3.swagger.io/api/v3', auth: { type: 'none' } } }, 201);
    status = 404;
    const saved = await t.json(t.admin, { method: 'POST', url: `/api/environments/${env.id}/test`, payload: {} }, 200);
    expect(saved).toMatchObject({ ok: false, status: 404 });
    expect(saved.detail).toContain('HEAD https://petstore3.swagger.io/api/v3 answered 404');
    status = 200;
    probes.length = 0;
    const draft = await t.json(t.admin, { method: 'POST', url: `/api/environments/${env.id}/test`, payload: { baseUrl: 'https://petstore3.swagger.io/wrong-path' } }, 200);
    expect(probes).toEqual(['HEAD https://petstore3.swagger.io/wrong-path']);
    expect(draft).toMatchObject({ ok: false, status: 404 });
    const good = await t.json(t.admin, { method: 'POST', url: `/api/environments/${env.id}/test`, payload: { baseUrl: 'https://petstore3.swagger.io/api/v3' } }, 200);
    expect(good).toMatchObject({ ok: true, status: 200 });
    // a test of an unsaved URL is not the environment's health
    const after = await t.json(t.admin, { url: `/api/environments/${env.id}` }, 200);
    expect(JSON.stringify(after.health ?? {})).not.toContain('wrong-path');
  });

  it('revoking a key writes one audit row', async () => {
    const list = await t.json(t.admin, { url: `/api/servers/${serverId}/environments` }, 200);
    const mock = list.items.find((e: { slug: string }) => e.slug === 'mock');
    const k = await t.json(t.admin, { method: 'POST', url: '/api/keys', payload: { name: 'revoke-051', serverId, environmentId: mock.id, scopes: ['tools:read'] } }, 201);
    await t.s.services.auditStore.flush();
    const before = (await t.s.services.dbs.audit.db.selectFrom('audit_log').select('seq').orderBy('seq', 'desc').limit(1).executeTakeFirst())?.seq ?? 0;
    await t.json(t.admin, { method: 'POST', url: `/api/keys/${k.key.id}/revoke`, payload: {} }, 200);
    await t.s.services.auditStore.flush();
    const rows = await t.s.services.dbs.audit.db.selectFrom('audit_log').select(['action', 'kind']).where('seq', '>', before).execute();
    expect(rows.filter((r) => /revoke/.test(String(r.action)))).toHaveLength(1);
  });
});
