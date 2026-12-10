import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { COMPILER_VERSION } from '@neurouter/compiler';
import { createTestContext, importPetstore, PETSTORE, type TestContext } from '../../test/fakes/app-context.js';
import { serverCompiles } from './compile-cache.js';
import { inProcessCompileWorker } from '../../test/setup/compile-in-process.js';
import { compileRunner, resultUnpacks, type CompileWorkerLike } from './compile-runner.js';

/** Marks the server's latest build as made by an older compiler (another version gives another build hash). */
async function ageLatestBuild(t: TestContext, serverId: string, version = '0.0.1') {
  const db = t.s.services.dbs.main.db;
  const s = await db.selectFrom('servers').select('latest_build_id').where('id', '=', serverId).executeTakeFirstOrThrow();
  await db.updateTable('builds').set({ compiler_version: version, hash: `old-${s.latest_build_id}` }).where('id', '=', s.latest_build_id!).execute();
  return s.latest_build_id!;
}

const latestBuild = async (t: TestContext, serverId: string) => {
  const db = t.s.services.dbs.main.db;
  const s = await db.selectFrom('servers').select('latest_build_id').where('id', '=', serverId).executeTakeFirstOrThrow();
  return db.selectFrom('builds').selectAll().where('id', '=', s.latest_build_id!).executeTakeFirstOrThrow();
};

const waitJob = async (t: TestContext, jobId: string) => {
  await t.s.services.jobs.idle();
  return t.json(t.admin, { url: `/api/jobs/${jobId}` }, 200);
};

describe('compile resources: one compile per change, all through the runner (R-04)', () => {
  let t: TestContext;
  let id: string;
  beforeAll(async () => {
    t = await createTestContext();
    id = (await importPetstore(t)).id;
  }, 60_000);
  afterAll(async () => t?.close());
  afterEach(() => vi.restoreAllMocks());

  it('a direct import compiles the spec once (the 422 check and the build share it)', async () => {
    const spy = vi.spyOn(compileRunner, 'compilePacked');
    await importPetstore(t, 'pets-once');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('an overlay edit and its publish compile once (N-2); opening the overlay of an up-to-date build compiles nothing', async () => {
    let spy = vi.spyOn(compileRunner, 'compilePacked');
    const d = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    expect(spy).not.toHaveBeenCalled();
    expect(d).toMatchObject({ validation: { ok: true }, preview: { toolCount: 19, visibleCount: 19 } });
    const d2 = await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${id}/overlay/draft`, payload: { ops: [{ op: 'set', selector: 'operationId:deletePet', field: 'hidden', value: true }] }, headers: { 'if-match': d.etag } }, 200);
    // a changed draft is validated by a compile (through the runner)
    expect(spy).toHaveBeenCalledTimes(1);
    expect(d2.preview.visibleCount).toBe(18);
    // opening the page again reads that validation; the publish builds from that same compile (N-2)
    const d3 = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    expect(d3.preview.visibleCount).toBe(18);
    const pub = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/overlay/publish`, payload: { message: 'hide delete' }, headers: { 'if-match': d2.etag } }, 200);
    expect(pub.build.visibleCount).toBe(18);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    serverCompiles.clear();
    spy = vi.spyOn(compileRunner, 'compilePacked');
    const after = await t.json(t.admin, { url: `/api/servers/${id}/overlay/draft` }, 200);
    expect(spy).not.toHaveBeenCalled();
    expect(after).toMatchObject({ changeCount: 0, validation: { ok: true }, preview: { toolCount: 19, visibleCount: 18 } });
  });

  it('N-1: after a publish that reuses an existing build, opening the overlay compiles nothing (and a server left so recovers)', async () => {
    const s = await importPetstore(t, 'pets-reuse');
    const publish = async (message: string) => {
      const d = await t.json(t.admin, { url: `/api/servers/${s.id}/overlay/draft` }, 200);
      const yaml = 'overlay: 1\ntools:\n  "operationId:deletePet": { hidden: true }\n';
      const e = await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${s.id}/overlay/draft`, payload: { yaml }, headers: { 'if-match': d.etag } }, 200);
      return t.json(t.admin, { method: 'POST', url: `/api/servers/${s.id}/overlay/publish`, payload: { message }, headers: { 'if-match': e.etag } }, 200);
    };
    const first = await publish('hide delete');
    // the same YAML again: the same build hash, so the existing build (made for revision 1) is reused for revision 2
    const second = await publish('hide delete, again');
    expect(second.revision.rev).toBe(2);
    expect(second.build.id).toBe(first.build.id);
    expect(second.build.overlayRev).toBe(1);
    // a new process (nothing kept in memory): the page reads the build, by content, and compiles nothing
    serverCompiles.clear();
    const spy = vi.spyOn(compileRunner, 'compilePacked');
    for (let i = 0; i < 2; i++) {
      const d = await t.json(t.admin, { url: `/api/servers/${s.id}/overlay/draft` }, 200);
      expect(d).toMatchObject({ basedOnRev: 2, changeCount: 0, validation: { ok: true }, preview: { toolCount: 19, visibleCount: 18 } });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('P1-22: Finish with a slug other than the suggested one reuses the preview compile, renamed for that slug', async () => {
    const content = (await readFile(PETSTORE, 'utf8')).replace(/title: [^\n]+/, 'title: Slug Pets');
    const { previewId } = await t.json(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content } } }, 202);
    await t.s.services.jobs.idle();
    expect(await t.json(t.admin, { url: `/api/spec-previews/${previewId}` }, 200)).toMatchObject({ status: 'ready', suggestedSlug: 'slug-pets' });
    const spy = vi.spyOn(compileRunner, 'compilePacked');
    // the wizard's Name step: a slug change compiles nothing
    await t.json(t.admin, { method: 'PATCH', url: `/api/spec-previews/${previewId}`, payload: { slug: 'my-pets' } }, 200);
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { previewId, slug: 'my-pets', name: 'My Pets' } }, 201);
    expect(spy).not.toHaveBeenCalled();
    // and the server is exactly what compiling under its own slug gives
    const tools = await t.s.services.builds.tools(created.latestBuild.id);
    expect(tools.every((x) => x.pyName.startsWith('my_pets.'))).toBe(true);
    const stubs = await t.json(t.admin, { url: `/api/builds/${created.latestBuild.id}/stubs` }, 200);
    expect(stubs.namespaces.map((n: any) => n.name)).toEqual(['my_pets']);
    expect(stubs.namespaces[0].pyi.startsWith('# my_pets.pyi ')).toBe(true);
    spy.mockRestore();
    const direct = await t.s.services.builds.compileWith(created.id, null);
    expect(direct.tools.map((x) => [x.pyName, x.defHash])).toEqual(tools.map((x) => [x.pyName, x.defHash]));
  });

  it('a re-import with a changed spec compiles once, with the published overlay', async () => {
    const content = (await readFile(PETSTORE, 'utf8')).replace(/title: [^\n]+/, 'title: Petstore v2');
    const spy = vi.spyOn(compileRunner, 'compilePacked');
    const acc = await t.json(t.admin, { method: 'POST', url: `/api/servers/${id}/specs`, payload: { source: { content } } }, 202);
    const job = await waitJob(t, acc.jobId);
    expect(job.status).toBe('succeeded');
    expect(job.result).toMatchObject({ unchanged: false, build: { visibleCount: 18 } });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![0].input.overlay).toContain('deletePet');
  });

  it('a re-import of an invalid spec is refused (422) and stores nothing', async () => {
    const before = await t.json(t.admin, { url: `/api/servers/${id}/specs` }, 200);
    const r = await t.as(t.admin, { method: 'POST', url: `/api/servers/${id}/specs`, payload: { source: { content: 'openapi: 3.1.0\ninfo: {title: x}\npaths: 7\n' } } });
    expect(r.statusCode).toBe(422);
    const after = await t.json(t.admin, { url: `/api/servers/${id}/specs` }, 200);
    expect(after.items).toHaveLength(before.items.length);
  });
});

describe('compiler upgrades (R-05): rebuild action, unchanged re-import, startup sweep', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  }, 60_000);
  afterAll(async () => t?.close());

  it('POST /api/servers/:id/rebuild makes a build with this compiler and pins it', async () => {
    const s = await importPetstore(t, 'rebuild-me');
    const old = await ageLatestBuild(t, s.id);
    const acc = await t.json(t.admin, { method: 'POST', url: `/api/servers/${s.id}/rebuild` }, 202);
    const job = await waitJob(t, acc.jobId);
    expect(job).toMatchObject({ kind: 'server_rebuild', status: 'succeeded', result: { status: 'ok', compilerVersion: COMPILER_VERSION, created: true } });
    const b = await latestBuild(t, s.id);
    expect(b.id).not.toBe(old);
    expect(b.compiler_version).toBe(COMPILER_VERSION);
    const envs = await t.s.services.dbs.main.db.selectFrom('environments').select(['slug', 'build_id']).where('server_id', '=', s.id).execute();
    expect(envs.find((e) => e.slug === 'mock')?.build_id).toBe(b.id);
    // nothing changed since: the same build again (no new row)
    const again = await waitJob(t, (await t.json(t.admin, { method: 'POST', url: `/api/servers/${s.id}/rebuild` }, 202)).jobId);
    expect(again.result).toMatchObject({ buildId: b.id, created: false });
    // a viewer may not
    const v = await t.user('viewer-rb@test.dev', 'viewer');
    expect((await t.as(v, { method: 'POST', url: `/api/servers/${s.id}/rebuild` })).statusCode).toBe(403);
  });

  it('re-importing an unchanged spec rebuilds a build from another compiler version', async () => {
    const s = await importPetstore(t, 'reimport-same');
    const content = await readFile(PETSTORE, 'utf8');
    const current = await latestBuild(t, s.id);
    // same compiler: unchanged, nothing built
    let job = await waitJob(t, (await t.json(t.admin, { method: 'POST', url: `/api/servers/${s.id}/specs`, payload: { source: { content } } }, 202)).jobId);
    expect(job.result).toMatchObject({ unchanged: true, build: { id: current.id } });
    await ageLatestBuild(t, s.id);
    job = await waitJob(t, (await t.json(t.admin, { method: 'POST', url: `/api/servers/${s.id}/specs`, payload: { source: { content } } }, 202)).jobId);
    expect(job.result.unchanged).toBe(true);
    expect(job.result.build.compilerVersion).toBe(COMPILER_VERSION);
    expect((await latestBuild(t, s.id)).compiler_version).toBe(COMPILER_VERSION);
  });

  it('the startup sweep rebuilds every server of an older compiler once, one at a time', async () => {
    const a = await importPetstore(t, 'sweep-a');
    const b = await importPetstore(t, 'sweep-b');
    await ageLatestBuild(t, a.id, '0.3.2');
    await ageLatestBuild(t, b.id, '0.3.2');
    const up = t.s.services.compilerUpgrade;
    expect((await up.stale()).map((x) => x.slug).sort()).toEqual(['sweep-a', 'sweep-b']);
    let running = 0;
    let most = 0;
    const real = t.s.services.builds.rebuild.bind(t.s.services.builds);
    const spy = vi.spyOn(t.s.services.builds, 'rebuild').mockImplementation(async (id) => {
      most = Math.max(most, ++running);
      try {
        return await real(id);
      } finally {
        running--;
      }
    });
    (up as unknown as { d: { staggerMs: number } }).d.staggerMs = 5;
    expect(await up.run()).toEqual({ rebuilt: 2, failed: 0, skipped: 0 });
    expect(most).toBe(1);
    for (const s of [a, b]) expect((await latestBuild(t, s.id)).compiler_version).toBe(COMPILER_VERSION);
    // once: nothing is stale any more
    expect(await up.stale()).toEqual([]);
    expect(await up.run()).toEqual({ rebuilt: 0, failed: 0, skipped: 0 });
    spy.mockRestore();
    // an audit row says why
    await t.s.services.auditStore.flush();
    const audit = await t.s.services.dbs.audit.db.selectFrom('audit_log').select(['action', 'server_id']).where('action', '=', 'server.rebuild').execute();
    expect(audit.map((r) => r.server_id)).toEqual(expect.arrayContaining([a.id, b.id]));
  });

  it('a rebuild that fails is not retried in a loop', async () => {
    const s = await importPetstore(t, 'sweep-fails');
    await ageLatestBuild(t, s.id);
    const up = t.s.services.compilerUpgrade;
    const spy = vi.spyOn(t.s.services.builds, 'rebuild').mockRejectedValue(new Error('boom'));
    expect(await up.run()).toEqual({ rebuilt: 0, failed: 1, skipped: 0 });
    expect(await up.run()).toEqual({ rebuilt: 0, failed: 0, skipped: 1 });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe('N-9: every build path builds from the compile process\'s build pack, never a whole result on this thread', () => {
  let t: TestContext;
  // over the off-thread threshold, so it compiles in a compile process (the in-process worker under tests)
  const big = (title: string) => `openapi: 3.1.0\ninfo: {title: ${title}, version: "1", description: "${'x'.repeat(600 * 1024)}"}\npaths:\n  /pets:\n    get: {operationId: listPets, responses: {"200": {description: ok}}}\n  /pets/{id}:\n    delete: {operationId: deletePet, parameters: [{name: id, in: path, required: true, schema: {type: string}}], responses: {"204": {description: gone}}}\n`;
  beforeAll(async () => {
    t = await createTestContext();
  }, 60_000);
  afterAll(async () => t?.close());

  it('direct import, rebuild (the compiler-upgrade sweep), overlay publish and re-import unpack no result', async () => {
    const before = resultUnpacks.count;
    const created = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'big-pets', name: 'Big Pets', source: { content: big('Big Pets') } } }, 202);
    await t.s.services.jobs.idle();
    const sid = created.server.id as string;
    const tenantId = (await t.s.services.dbs.main.db.selectFrom('servers').select('tenant_id').where('id', '=', sid).executeTakeFirstOrThrow()).tenant_id;
    expect((await latestBuild(t, sid)).tool_count).toBe(2);
    // the compiler-upgrade sweep and a requested rebuild go through BuildsService.rebuild
    await ageLatestBuild(t, sid);
    serverCompiles.clear();
    const rb = await t.s.services.builds.rebuild(sid);
    expect(rb).toMatchObject({ created: true, build: { status: 'ok', compiler_version: COMPILER_VERSION } });
    // an overlay publish (with nothing kept: a new process) and a re-import with a changed spec
    serverCompiles.clear();
    const pub = await t.s.services.servers.publishOverlay(tenantId, sid, 'overlay: 1\ntools:\n  "operationId:deletePet": { hidden: true }\n', { message: 'hide delete', source: 'console', createdBy: null, basedOnRev: null });
    expect(pub.build.info.visibleCount).toBe(1);
    const re = await t.s.services.servers.reimport(tenantId, sid, { bytes: Buffer.from(big('Big Pets v2')), sourceUrl: null }, null);
    expect(re.build?.info.title).toBe('Big Pets v2');
    expect(re.summary).toMatchObject({ added: [], removed: [] });
    expect(resultUnpacks.count - before).toBe(0);
  }, 60_000);
});

describe('a compile over the memory cap is an import error, never a dead process (R-02)', () => {
  let t: TestContext;
  // a "large" spec (over the off-thread threshold) and a worker that runs out of its 64 MB heap
  const big = `openapi: 3.1.0\ninfo: {title: Huge API, version: "1", description: "${'x'.repeat(600 * 1024)}"}\npaths:\n  /a:\n    get: {operationId: a, responses: {"200": {description: ok}}}\n`;
  beforeAll(async () => {
    t = await createTestContext();
    compileRunner.configure({ maxHeapMb: 64, workerFactory: (_j, limits) => new Worker('const a = []; for (;;) a.push(new Array(1e5).fill({ x: Math.random() }));', { eval: true, resourceLimits: limits }) as unknown as CompileWorkerLike });
  }, 60_000);
  afterAll(async () => {
    compileRunner.configure({ maxHeapMb: 1024, workerFactory: inProcessCompileWorker });
    await t?.close();
  });

  it('the preview fails with spec_too_large and says so; a direct import answers 422 spec_too_large', async () => {
    const { previewId } = await t.json(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content: big } } }, 202);
    await t.s.services.jobs.idle();
    const p = await t.json(t.admin, { url: `/api/spec-previews/${previewId}` }, 200);
    expect(p.status).toBe('failed');
    expect(p.diagnostics[0]).toMatchObject({ severity: 'error', code: 'spec_too_large' });
    expect(p.diagnostics[0].message).toMatch(/^The spec is too large to compile in this deployment's memory/);
    const r = await t.as(t.admin, { method: 'POST', url: '/api/servers', payload: { slug: 'huge', name: 'Huge', source: { content: big } } });
    expect(r.statusCode).toBe(422);
    expect(JSON.parse(r.body)).toMatchObject({ code: 'spec_too_large', reason: 'compile_memory' });
    // nothing was stored, and the server still answers
    expect((await t.json(t.admin, { url: '/api/servers' }, 200)).items.map((s: any) => s.slug)).not.toContain('huge');
    expect((await t.s.app.inject({ url: '/readyz' })).statusCode).toBe(200);
  }, 30_000);
});
