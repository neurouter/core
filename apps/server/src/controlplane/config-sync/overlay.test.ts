import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, REPO_ROOT, type TestContext } from '../../test/fakes/app-context.js';

/**
 * A file-managed overlay (`overlay:` in neurouter.yaml): config sync publishes it only when the file changed since the
 * last sync, reports a revision published by another path as drift instead of reverting it, takes over a console
 * overlay on its first sync (audited), and keeps the shared draft, rebased.
 */
describe('config-sync: overlay files publish only when the file changed', () => {
  let t: TestContext;
  let dir: string;
  let file: string;
  let overlay: string;
  let serverId: string;
  const config = () => `version: 1
servers:
  - slug: petstore
    name: Petstore
    spec: { path: ${join(REPO_ROOT, 'examples/petstore/openapi.yaml')} }
    overlay: ${overlay}
    environments:
      - slug: dev
        kind: dev
        baseUrl: https://petstore.example.test
`;
  const revisions = async () => (await t.s.services.dbs.main.db.selectFrom('overlay_revisions').select(['rev', 'source']).where('server_id', '=', serverId).orderBy('rev').execute()).map((r) => `${r.rev}:${r.source}`);
  const audits = async (action: string) => {
    await t.s.services.auditStore.flush();
    return t.s.services.dbs.audit.db.selectFrom('audit_log').select(['action', 'changes']).where('action', '=', action).execute();
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nr-overlay-yaml-'));
    file = join(dir, 'neurouter.yaml');
    overlay = join(dir, 'petstore.overlay.yaml');
    writeFileSync(overlay, 'overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Get a pet\n');
    writeFileSync(file, config());
    t = await createTestContext({ NEUROUTER_CONFIG: file });
    serverId = (await t.json(t.admin, { url: '/api/servers' }, 200)).items.find((x: { slug: string }) => x.slug === 'petstore').id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('the first sync publishes the file; an unchanged file publishes nothing', async () => {
    expect(await revisions()).toEqual(['1:file']);
    const r = await t.s.services.configSync.loadFile(file);
    expect(r.ok).toBe(true);
    expect(await revisions()).toEqual(['1:file']);
    const d = await t.json(t.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    expect(d.managedBy).toMatchObject({ kind: 'file', overlayPath: overlay });
    expect(d.fileDrift).toBeNull();
  });

  it('a revision published by another path is drift: reported, not reverted, until the file changes', async () => {
    // e.g. a suggestion published before the console refused it on file-managed servers
    await t.s.services.servers.publishOverlay(await tenantOf(), serverId, 'overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Fetch a pet\n', { message: 'other path', source: 'api', createdBy: null, basedOnRev: 1 });
    expect(await revisions()).toEqual(['1:file', '2:api']);
    const r = await t.s.services.configSync.loadFile(file);
    expect(r.diagnostics).toContainEqual(expect.objectContaining({ severity: 'warning', code: 'overlay_drift' }));
    expect(await revisions()).toEqual(['1:file', '2:api']);
    const d = await t.json(t.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    expect(d.fileDrift).toEqual({ publishedRev: 2 });
  });

  it('a changed file is published (audited) and the shared draft is kept, rebased', async () => {
    const d = await t.json(t.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    await t.json(t.admin, { method: 'PATCH', url: `/api/servers/${serverId}/overlay/draft`, payload: { yaml: 'overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Fetch a pet\n    description: Someone is drafting.\n' }, headers: { 'if-match': d.etag } }, 200);
    writeFileSync(overlay, 'overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Get one pet\n');
    const r = await t.s.services.configSync.loadFile(file);
    expect(r.ok).toBe(true);
    expect(await revisions()).toEqual(['1:file', '2:api', '3:file']);
    const after = await t.json(t.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    expect(after.basedOnRev).toBe(3);
    expect(after.yaml).toContain('Someone is drafting.');
    expect(after.fileDrift).toBeNull();
    const rows = await audits('overlay.file_sync');
    expect(rows).toHaveLength(1);
    const ch = typeof rows[0]!.changes === 'string' ? JSON.parse(rows[0]!.changes) : rows[0]!.changes;
    expect(ch.after).toMatchObject({ file: overlay, rev: 3, previousRev: 2 });
  });

  it('the first sync of a server whose overlay the console published takes it over (audited)', async () => {
    // a server that was console-managed before the overlay file was added to neurouter.yaml
    await t.s.services.dbs.main.db.updateTable('servers').set({ overlay_file_hash: null }).where('id', '=', serverId).execute();
    await t.s.services.servers.publishOverlay(await tenantOf(), serverId, 'overlay: 1\n', { message: 'console', source: 'console', createdBy: null, basedOnRev: 3 });
    const r = await t.s.services.configSync.loadFile(file);
    expect(r.ok).toBe(true);
    expect(await revisions()).toEqual(['1:file', '2:api', '3:file', '4:console', '5:file']);
    const rows = await audits('overlay.file_takeover');
    expect(rows).toHaveLength(1);
    const ch = typeof rows[0]!.changes === 'string' ? JSON.parse(rows[0]!.changes) : rows[0]!.changes;
    expect(ch.after).toMatchObject({ rev: 5, previousRev: 4, previousSource: 'console' });
  });

  it('an overlay file dropped from neurouter.yaml and added back later takes the overlay over again', async () => {
    const withOverlay = config();
    // the entry stops naming the overlay: the console manages it and publishes its own revision
    writeFileSync(file, withOverlay.replace(/^ {4}overlay: .*\n/m, ''));
    expect((await t.s.services.configSync.loadFile(file)).ok).toBe(true);
    const d = await t.json(t.admin, { url: `/api/servers/${serverId}/overlay/draft` }, 200);
    expect(d.managedBy).toBeNull();
    await t.s.services.servers.publishOverlay(await tenantOf(), serverId, 'overlay: 1\ntools:\n  "operationId:getPetById":\n    title: Console title\n', { message: 'console', source: 'console', createdBy: null, basedOnRev: 5 });
    // the same overlay file is named again, unchanged since its last sync: the file wins again
    writeFileSync(file, withOverlay);
    const r = await t.s.services.configSync.loadFile(file);
    expect(r.ok).toBe(true);
    expect(r.diagnostics).not.toContainEqual(expect.objectContaining({ code: 'overlay_drift' }));
    expect(await revisions()).toEqual(['1:file', '2:api', '3:file', '4:console', '5:file', '6:console', '7:file']);
    expect(await audits('overlay.file_takeover')).toHaveLength(2);
  });

  async function tenantOf(): Promise<string> {
    return (await t.s.services.dbs.main.db.selectFrom('servers').select('tenant_id').where('id', '=', serverId).executeTakeFirstOrThrow()).tenant_id;
  }
});
