import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabases, type Databases } from '../db/index.js';
import { newId } from '../lib/ids.js';
import { createTestDatabases } from '../../test/fakes/test-db.js';
import { LocalFsArchive } from './archive/local-fs.js';
import type { ArchiveStore } from './archive/store.js';
import { auditMacKey, genesisPrev, hashRow, LEGACY_CHAIN_ID } from './chain.js';
import { m0006_audit } from '../db/migrations/audit/0006_audit.js';
import { m0007_metrics } from '../db/migrations/audit/0007_metrics.js';
import { m0015_audit_tenant_chains } from '../db/migrations/audit/0015_audit_tenant_chains.js';
import { csvCell, csvHeader, csvLine, exportRecord } from './export.js';
import { SqlAuditStore, type SqlAuditStoreOptions } from './store.js';
import type { AuditEventInput } from './types.js';
import { DEFAULT_WRITE_CONTEXT } from './writer.js';

const T0 = Date.UTC(2026, 10, 24, 10, 0, 0);
const DAY = 86_400_000;

let dbs: Databases;
let now = T0;
const clock = { now: () => now };
const mac = { signer: () => ({ keyId: 'k1', key: auditMacKey(Buffer.alloc(32, 1)) }), keyFor: (k: string) => (k === 'k1' ? auditMacKey(Buffer.alloc(32, 1)) : null) };

function store(opts: Partial<SqlAuditStoreOptions> = {}) {
  return new SqlAuditStore(dbs.audit.db, dbs.audit.dialect, {
    clock,
    mac,
    context: async () => ({ ...DEFAULT_WRITE_CONTEXT, installId: 'test-install', searchParamKeys: ['query', 'path'] }),
    flushIntervalMs: 5,
    ...opts,
  });
}

let seq = 0;
function ev(over: Partial<AuditEventInput> = {}): AuditEventInput {
  seq++;
  return { id: newId(), tenantId: 't1', ts: now + seq, kind: 'tool_call', decision: 'allowed', status: 'ok', userId: 'u1', apiKeyId: 'a1', serverId: 's1', toolId: 't1', toolName: 'gh__list', latencyMs: 12, ...over };
}

beforeEach(async () => {
  now = T0;
  seq = 0;
  dbs = await createTestDatabases();
});
afterEach(async () => {
  await dbs.close();
});

describe('SqlAuditStore writer + chain', () => {
  it('batches, chains contiguously from genesis and verifies ok', async () => {
    const s = store();
    for (let i = 0; i < 450; i++) expect(s.record(ev())).toBe(true);
    await s.flush();
    expect(await s.headSeq()).toBe(450);
    const v = await s.verify('t1', {});
    expect(v).toMatchObject({ ok: true, checked: 450, firstSeq: 1, lastSeq: 450, brokenAt: null });
    expect(s.stats()).toEqual({ state: 'ok', reason: null, queueDepth: 0, queueMax: 10_000, dropped: 0, quarantined: 0, lastError: null, failingSince: null });
    expect(await s.health()).toEqual({ ok: true, detail: 'queue 0/10000' });
    await s.close();
  });

  it('flushes on its own timer (200 ms default; 5 ms here)', async () => {
    const s = store();
    s.record(ev());
    await new Promise((r) => setTimeout(r, 50));
    expect(await s.headSeq()).toBe(1);
    await s.close();
  });

  it('redacts params before hashing; output stored as size + hash only by default', async () => {
    const s = store();
    s.record(ev({ params: { query: 'find report', password: 'hunter2' }, output: { content: [{ type: 'text', text: 'x' }] } }));
    await s.flush();
    const [row] = (await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 10 })).rows;
    expect(JSON.parse(row!.params_redacted!)).toEqual({ query: 'find report', password: { $redacted: 'sensitive-key' } });
    expect(row!.params_text).toBe('find report');
    expect(row!.output_size).toBe(JSON.stringify({ content: [{ type: 'text', text: 'x' }] }).length);
    expect(row!.output_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.output_full).toBeNull();
    expect(JSON.stringify(row)).not.toContain('hunter2');
  });

  it('verify points at an edited row (hash_mismatch) and a deleted middle row (the next row no longer links)', async () => {
    const s = store();
    for (let i = 0; i < 10; i++) s.record(ev());
    await s.flush();
    await dbs.audit.db.updateTable('audit_log').set({ status: 'tool_error' }).where('seq', '=', 4).execute();
    expect((await s.verify('t1', {})).brokenAt).toMatchObject({ seq: 4, reason: 'hash_mismatch' });
    await dbs.audit.db.updateTable('audit_log').set({ status: 'ok' }).where('seq', '=', 4).execute();
    expect((await s.verify('t1', {})).ok).toBe(true);
    await dbs.audit.db.deleteFrom('audit_log').where('seq', '=', 6).execute();
    expect((await s.verify('t1', {})).brokenAt).toMatchObject({ seq: 7, reason: 'broken_link' });
  });

  it('detects a recomputed chain via checkpoint MACs, and tail deletion past a checkpoint', async () => {
    const s = store();
    for (let i = 0; i < 5; i++) s.record(ev());
    await s.flush();
    const [cp] = await s.checkpoint('periodic');
    expect(cp).toMatchObject({ seq: 5, kind: 'periodic', keyId: 'k1', tenantId: 't1' });
    expect(await s.verify('t1', {})).toMatchObject({ ok: true, checkpointsVerified: 1 });
    await dbs.audit.db.updateTable('audit_checkpoints').set({ mac: 'f'.repeat(64) }).execute();
    expect((await s.verify('t1', {})).brokenAt).toMatchObject({ seq: 5, reason: 'bad_checkpoint_mac' });
    await dbs.audit.db.updateTable('audit_checkpoints').set({ mac: cp!.mac }).execute();
    await dbs.audit.db.deleteFrom('audit_log').where('seq', '>=', 4).execute();
    expect((await s.verify('t1', {})).brokenAt).toMatchObject({ reason: 'gap' });
  });

  it('periodic checkpoints every 10k rows or 5 minutes, only when the head moved', async () => {
    const s = store();
    expect(await s.periodicCheckpoint()).toEqual([]);
    s.record(ev());
    await s.flush();
    expect(await s.periodicCheckpoint()).toMatchObject([{ seq: 1, tenantId: 't1' }]);
    expect(await s.periodicCheckpoint()).toEqual([]);
    s.record(ev());
    await s.flush();
    expect(await s.periodicCheckpoint()).toEqual([]);
    now += 5 * 60_000;
    expect(await s.periodicCheckpoint()).toMatchObject([{ seq: 2 }]);
  });

  it('fails closed when the queue is full (and drops/counts when fail-open)', async () => {
    const closed = store({ queueMax: 3, flushIntervalMs: 60_000, batchMax: 100 });
    for (let i = 0; i < 3; i++) expect(closed.record(ev())).toBe(true);
    expect(closed.canAccept()).toBe(false);
    expect(closed.record(ev())).toBe(false);
    expect(closed.stats().dropped).toBe(1);
    await closed.flush();
    expect(closed.canAccept()).toBe(true);
    let fc = false;
    const open = store({ queueMax: 1, flushIntervalMs: 60_000, failClosed: () => fc });
    open.record(ev());
    expect(open.canAccept()).toBe(true);
    expect(open.record(ev())).toBe(true);
    expect(open.stats().dropped).toBe(1);
    fc = true;
    expect(open.canAccept()).toBe(false);
    await closed.close();
    await open.close();
  });

  it('re-queues a failed batch and reports unhealthy until it succeeds', async () => {
    let broken = true;
    const s = store({
      flushIntervalMs: 60_000,
      context: async () => {
        if (broken) throw new Error('settings unavailable');
        return { ...DEFAULT_WRITE_CONTEXT, installId: 'test-install' };
      },
    });
    s.record(ev());
    await s.flush();
    expect(s.stats()).toMatchObject({ queueDepth: 1, lastError: 'settings unavailable' });
    expect((await s.health()).ok).toBe(false);
    broken = false;
    await s.flush();
    expect(await s.headSeq()).toBe(1);
    expect(await s.health()).toEqual({ ok: true, detail: 'queue 0/10000' });
    await s.close();
  });

  it('calls onCommitted with the chained rows', async () => {
    const got: number[] = [];
    const s = store({ onCommitted: (rows) => got.push(...rows.map((r) => r.seq)) });
    s.record(ev());
    s.record(ev());
    await s.flush();
    expect(got).toEqual([1, 2]);
  });
});

describe('SqlAuditStore query', () => {
  it('requires to > from, filters, pages by seq desc, and searches bounded FTS', async () => {
    const s = store();
    s.record(ev({ params: { query: 'quarterly revenue', secret: 'revenue-secret' }, userId: 'u2' }));
    s.record(ev({ kind: 'admin_action', action: 'grant.create', decision: 'allowed', toolName: null, serverId: 's2', apiKeyId: null }));
    s.record(ev({ decision: 'denied_acl', status: 'blocked', decisionReason: 'not_permitted_or_blocked', errorMessage: 'kaboom upstream' }));
    for (let i = 0; i < 5; i++) s.record(ev());
    await s.flush();
    await expect(s.query({ tenantId: 't1', from: T0, to: T0, limit: 5 })).rejects.toMatchObject({ code: 'validation_failed' });
    const page1 = await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 3 });
    expect(page1.rows.map((r) => r.seq)).toEqual([8, 7, 6]);
    const page2 = await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 3, cursorSeq: page1.nextSeq });
    expect(page2.rows.map((r) => r.seq)).toEqual([5, 4, 3]);
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, serverIds: ['s2'] })).rows.map((r) => r.seq)).toEqual([2]);
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, serverIds: [] })).rows).toEqual([]);
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, decisions: ['denied_acl'] })).rows.map((r) => r.seq)).toEqual([3]);
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, userId: 'u2' })).rows.map((r) => r.seq)).toEqual([1]);
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, q: 'quarterly' })).rows.map((r) => r.seq)).toEqual([1]);
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, q: 'quart' })).rows.map((r) => r.seq)).toEqual([1]); // prefix
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, q: 'revenue-secret' })).rows).toEqual([]); // redacted → not findable
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, q: 'kaboom' })).rows.map((r) => r.seq)).toEqual([3]);
    expect((await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 50, q: '"); drop table audit_log; --' })).rows).toEqual([]);
    expect((await s.query({ tenantId: 't1', from: T0 + DAY, to: T0 + 2 * DAY, limit: 50 })).rows).toEqual([]);
    expect(await s.count({ tenantId: 't1', from: T0, to: T0 + DAY }, 5)).toBe(6);
    const all: number[] = [];
    for await (const r of s.export({ tenantId: 't1', from: T0, to: T0 + DAY, order: 'asc' }, 4)) all.push(r.seq);
    expect(all).toEqual([1, 2, 3, 4]);
    expect(await s.decisionCounts({ tenantId: 't1', from: T0, to: T0 + DAY, kinds: ['tool_call'] })).toEqual(expect.arrayContaining([{ decision: 'denied_acl', reason: 'not_permitted_or_blocked', count: 1 }]));
  });

  it('rejects q with 422 when FTS is disabled', async () => {
    const s = store({ ftsEnabled: () => false });
    await expect(s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 5, q: 'x' })).rejects.toMatchObject({ code: 'validation_failed' });
  });
});

describe('per-tenant hash chains (multi-tenancy spec §4.5)', () => {
  it('links each row to the previous row of its own tenant; tenants verify independently', async () => {
    const s = store();
    for (let i = 0; i < 6; i++) s.record(ev({ tenantId: i % 2 ? 'tb' : 'ta' }));
    await s.flush();
    const rows = await dbs.audit.db.selectFrom('audit_log').select(['seq', 'tenant_id', 'prev_hash', 'hash']).orderBy('seq').execute();
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    // the first row of each tenant links to that tenant's genesis, later rows to the tenant's previous row
    expect(rows[0]!.prev_hash).toBe(genesisPrev('test-install', 'ta'));
    expect(rows[1]!.prev_hash).toBe(genesisPrev('test-install', 'tb'));
    expect(rows[2]!.prev_hash).toBe(rows[0]!.hash);
    expect(rows[3]!.prev_hash).toBe(rows[1]!.hash);
    const heads = await dbs.audit.db.selectFrom('audit_chain_heads').selectAll().where('tenant_id', 'in', ['ta', 'tb']).orderBy('tenant_id').execute();
    expect(heads.map((h) => [h.tenant_id, Number(h.seq), h.hash])).toEqual([['ta', 5, rows[4]!.hash], ['tb', 6, rows[5]!.hash]]);
    expect(await s.verify('ta', {})).toMatchObject({ ok: true, checked: 3, firstSeq: 1, lastSeq: 5 });
    expect(await s.verify('tb', {})).toMatchObject({ ok: true, checked: 3, firstSeq: 2, lastSeq: 6 });
    // deleting a row of B breaks B's chain only
    await dbs.audit.db.deleteFrom('audit_log').where('seq', '=', 4).execute();
    expect(await s.verify('ta', {})).toMatchObject({ ok: true, checked: 3 });
    expect((await s.verify('tb', {})).brokenAt).toMatchObject({ seq: 6, reason: 'broken_link' });
  });

  it('binds checkpoints to their tenant and detects tail deletion through the chain head', async () => {
    const s = store();
    for (let i = 0; i < 4; i++) s.record(ev({ tenantId: i % 2 ? 'tb' : 'ta' }));
    await s.flush();
    const cps = await s.checkpoint('periodic');
    expect(cps.map((c) => [c.tenantId, c.seq])).toEqual([['ta', 3], ['tb', 4]]);
    expect(await s.verify('ta', {})).toMatchObject({ ok: true, checkpointsVerified: 1 });
    // a checkpoint moved to another tenant's chain fails its MAC
    await dbs.audit.db.updateTable('audit_checkpoints').set({ tenant_id: 'tb' }).where('tenant_id', '=', 'ta').execute();
    expect((await s.verify('tb', {})).ok).toBe(false);
    await dbs.audit.db.updateTable('audit_checkpoints').set({ tenant_id: 'ta' }).where('seq', '=', 3).execute();
    expect((await s.verify('tb', {})).ok).toBe(true);
    // the last row of A removed (no checkpoint after it): the chain head still names it
    s.record(ev({ tenantId: 'ta' }));
    await s.flush();
    await dbs.audit.db.deleteFrom('audit_log').where('seq', '=', 5).execute();
    expect((await s.verify('ta', {})).brokenAt).toMatchObject({ reason: 'gap' });
    expect((await s.verify('tb', {})).ok).toBe(true);
  });

  it('retention cuts every chain and each tenant keeps verifying from its cut', async () => {
    const s = store();
    for (const [d, t] of [[-10, 'ta'], [-10, 'tb'], [-10, 'ta'], [0, 'tb'], [0, 'ta']] as const) s.record(ev({ tenantId: t, ts: T0 + d * DAY }));
    await s.flush();
    expect(await s.applyRetention(T0 - 5 * DAY)).toMatchObject({ cutSeq: 3, deleted: 3 });
    const cuts = await dbs.audit.db.selectFrom('audit_checkpoints').select(['tenant_id', 'seq']).where('kind', '=', 'retention_cut').orderBy('tenant_id').execute();
    expect(cuts.map((c) => [c.tenant_id, Number(c.seq)])).toEqual([['ta', 3], ['tb', 2]]);
    expect(await s.verify('ta', {})).toMatchObject({ ok: true, checked: 1, firstSeq: 5 });
    expect(await s.verify('tb', {})).toMatchObject({ ok: true, checked: 1, firstSeq: 4 });
  });
});

describe('legacy instance-wide chain (rows written before 0015)', () => {
  it('stays verifiable next to the per-tenant chains, and the default tenant verifies both', async () => {
    const raw = createDatabases({ databaseUrl: 'sqlite::memory:' });
    try {
      const db = raw.audit.db;
      const ctx = { dialect: 'sqlite' as const, embeddingDims: 384 };
      await m0006_audit.up(db, ctx);
      await m0007_metrics.up(db, ctx);
      // three rows chained the 0.3.x way: one instance-wide chain from the install genesis
      let prev = genesisPrev('test-install');
      for (let i = 1; i <= 3; i++) {
        const row = { seq: i, id: newId(), ts: T0 + i, kind: 'tool_call', tenant_id: 'ta', decision: 'allowed', status: 'ok', write: 0, dry_run: 0, prev_hash: prev, hash: '' } as Record<string, unknown>;
        row.hash = hashRow(prev, row);
        prev = row.hash as string;
        await db.insertInto('audit_log').values(row as never).execute();
      }
      await m0015_audit_tenant_chains.up(db, ctx);
      expect(await db.selectFrom('audit_chain_heads').select(['tenant_id', 'seq', 'hash']).execute()).toEqual([{ tenant_id: LEGACY_CHAIN_ID, seq: 3, hash: prev }]);
      const s = new SqlAuditStore(db, 'sqlite', { clock, mac, context: async () => ({ ...DEFAULT_WRITE_CONTEXT, installId: 'test-install' }), flushIntervalMs: 5 });
      s.record(ev({ tenantId: 'ta' }));
      s.record(ev({ tenantId: 'tb' }));
      await s.flush();
      const next = await db.selectFrom('audit_log').select(['seq', 'prev_hash']).where('seq', '=', 4).executeTakeFirstOrThrow();
      expect(next.prev_hash).toBe(genesisPrev('test-install', 'ta'));
      expect(await s.verify('ta', {}, { includeLegacy: true })).toMatchObject({ ok: true, checked: 4, firstSeq: 1, lastSeq: 4 });
      expect(await s.verify('tb', {})).toMatchObject({ ok: true, checked: 1 });
      await db.updateTable('audit_log').set({ status: 'tool_error' }).where('seq', '=', 2).execute();
      expect((await s.verify('ta', {}, { includeLegacy: true })).brokenAt).toMatchObject({ seq: 2, reason: 'hash_mismatch' });
      // the tenant's own chain doesn't depend on the legacy rows
      expect((await s.verify('ta', {})).ok).toBe(true);
      await s.close();
    } finally {
      await raw.close();
    }
  });
});

describe('Neurouter chain fields', () => {
  it('chains task/environment/policy fields and keeps the output preview outside the chain', async () => {
    const s = store();
    s.record(ev({ environmentId: 'e1', taskId: 'task1', via: 'script', mode: 'code', write: true, dryRun: true, policyTrail: [{ step: 'resolve', result: 'pass' }], errorId: 'err_x', output: { a: 1 } }));
    await s.flush();
    const rows = await dbs.audit.db.selectFrom('audit_log').selectAll().execute();
    expect(rows[0]).toMatchObject({ environment_id: 'e1', task_id: 'task1', via: 'script', mode: 'code', write: 1, dry_run: 1, error_id: 'err_x' });
    expect(JSON.parse(rows[0]!.output_preview!)).toEqual({ a: 1 });
    expect((await s.verify('t1', {})).ok).toBe(true);
    // the preview is not chained: editing it keeps the chain valid; editing a chained field breaks it
    await dbs.audit.db.updateTable('audit_log').set({ output_preview: '{"a":2}' }).execute();
    expect((await s.verify('t1', {})).ok).toBe(true);
    await dbs.audit.db.updateTable('audit_log').set({ task_id: 'other' }).execute();
    expect((await s.verify('t1', {})).brokenAt?.reason).toBe('hash_mismatch');
  });
});

describe('retention + archive', () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  async function seed(s: SqlAuditStore) {
    // 3 rows on day 1, 2 rows on day 2, 2 rows today
    for (const [d, n] of [[-10, 3], [-9, 2], [0, 2]] as const) for (let i = 0; i < n; i++) s.record(ev({ ts: T0 + d * DAY + i, params: { query: `d${d}` } }));
    await s.flush();
  }

  it('cuts with a checkpoint, archives each day as gzip NDJSON + manifest, deletes, and verify stays ok', async () => {
    dir = await mkdtemp(join(tmpdir(), 'nr-audit-'));
    const s = store({ archive: new LocalFsArchive(dir) });
    await seed(s);
    const out = await s.applyRetention(T0 - 5 * DAY);
    expect(out).toMatchObject({ cutSeq: 5, deleted: 5, archived: true, skipped: false });
    expect((await s.query({ tenantId: 't1', from: T0 - 30 * DAY, to: T0 + DAY, limit: 50 })).rows.map((r) => r.seq)).toEqual([7, 6]);
    expect(await s.verify('t1', {})).toMatchObject({ ok: true, firstSeq: 6, lastSeq: 7 });
    // FTS rows were deleted with the data
    expect((await s.query({ tenantId: 't1', from: T0 - 30 * DAY, to: T0 + DAY, limit: 50, q: 'd-10' })).rows).toEqual([]);
    const days = await readdir(join(dir, 'audit/2026/11'));
    expect(days.sort()).toEqual(['14', '15']);
    const files = (await readdir(join(dir, 'audit/2026/11/14'))).sort();
    expect(files).toEqual(['audit-2026-11-14-1-3.manifest.json', 'audit-2026-11-14-1-3.ndjson.gz']);
    const lines = gunzipSync(await readFile(join(dir, 'audit/2026/11/14', files[1]!))).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.seq)).toEqual([1, 2, 3]);
    const manifest = JSON.parse(await readFile(join(dir, 'audit/2026/11/14', files[0]!), 'utf8'));
    expect(manifest).toMatchObject({ format: 'ndjson+gzip', rows: 3, firstSeq: 1, lastSeq: 3, checkpoint: { seq: 5, kind: 'retention_cut', keyId: 'k1' } });
    // new rows keep chaining after the cut
    s.record(ev());
    await s.flush();
    expect(await s.verify('t1', {})).toMatchObject({ ok: true, checked: 3 });
  });

  it('skips the delete (and alerts) when archiving fails', async () => {
    const errors: string[] = [];
    const failing: ArchiveStore = { kind: 's3', location: 's3://x', put: async () => Promise.reject(new Error('denied')) };
    const s = store({ archive: failing, log: { info: () => {}, warn: () => {}, error: (_o, m) => errors.push(m) } });
    await seed(s);
    const out = await s.applyRetention(T0 - 5 * DAY);
    expect(out).toMatchObject({ skipped: true, deleted: 0, archived: false });
    expect(await s.headSeq()).toBe(7);
    expect(errors[0]).toMatch(/ALERT/);
    expect(await s.verify('t1', {})).toMatchObject({ ok: true, checked: 7, checkpointsVerified: 1 });
  });

  it('without archive: deletes old rows, no-op when nothing is due', async () => {
    const s = store();
    await seed(s);
    expect(await s.applyRetention(T0 - 30 * DAY)).toMatchObject({ cutSeq: null, deleted: 0 });
    const out = await s.applyRetention(T0 - 5 * DAY);
    expect(out).toMatchObject({ deleted: 5, archived: false });
    expect((await s.verify('t1', {})).ok).toBe(true);
    // deleting the earliest retained row without a cut is detected
    await dbs.audit.db.deleteFrom('audit_log').where('seq', '=', 6).execute();
    expect((await s.verify('t1', {})).brokenAt).toMatchObject({ seq: 7, reason: 'broken_link' });
  });

  it('maps a time range to a seq range and reads rows after a cursor with checkpoints', async () => {
    const s = store();
    await seed(s);
    await s.checkpoint('periodic');
    expect(await s.seqRange(T0 - 9 * DAY, T0)).toEqual({ fromSeq: 4, toSeq: 5 });
    expect(await s.seqRange(T0 + DAY)).toBeNull();
    const r = await s.readAfter(4, 10);
    expect(r.rows.map((x) => x.seq)).toEqual([5, 6, 7]);
    expect(r.checkpoints.map((c) => c.seq)).toEqual([7]);
    expect(await s.maintainPartitions()).toEqual({ created: [], failed: [] });
  });
});

describe('principal_attrs (opt-in IdP snapshot)', () => {
  const idp = { groups: ['finance', 'eng'], claims: { dept: 'payments', region: ['eu', 'us'], email: 'a@b.test', api_token: 'sk-live-0123456789abcdefghijklmnop' } };

  it('nothing chosen: no column value, the row hashes as before', async () => {
    const s = store();
    s.record(ev({ principalAttrs: idp }));
    await s.flush();
    const [row] = await dbs.audit.db.selectFrom('audit_log').selectAll().execute();
    expect(row!.principal_attrs).toBeNull();
    expect(row!.hash).toBe(hashRow(row!.prev_hash, { ...row!, principal_attrs: undefined } as never));
    expect((await s.verify('t1', {})).ok).toBe(true);
  });

  it('chosen claims and groups are kept (what was captured too), redacted, chained and exported', async () => {
    const s = store({ context: async () => ({ ...DEFAULT_WRITE_CONTEXT, installId: 'test-install', principalAttrs: { groups: true, claims: ['dept', 'region', 'api_token', 'missing'] } }) });
    s.record(ev({ principalAttrs: idp }));
    s.record(ev({ principalAttrs: { groups: [], claims: {}, groupsUnknown: true } }));
    s.record(ev());
    await s.flush();
    const rows = await dbs.audit.db.selectFrom('audit_log').selectAll().orderBy('seq').execute();
    const a = JSON.parse(rows[0]!.principal_attrs!);
    expect(a).toMatchObject({ v: 1, captured: { groups: true, claims: ['dept', 'region', 'api_token', 'missing'] }, groups: ['finance', 'eng'], claims: { dept: 'payments', region: ['eu', 'us'] } });
    expect(a.claims).not.toHaveProperty('email');
    expect(a.claims).not.toHaveProperty('missing');
    expect(JSON.stringify(a.claims.api_token)).not.toContain('sk-live');
    expect(JSON.parse(rows[1]!.principal_attrs!)).toMatchObject({ groups: [], groupsUnknown: true, claims: {} });
    // an event without attributes (e.g. an admin action) has none
    expect(rows[2]!.principal_attrs).toBeNull();
    expect((await s.verify('t1', {})).ok).toBe(true);
    const exported = (await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 10 })).rows.find((r) => Number(r.seq) === Number(rows[0]!.seq));
    expect(exportRecord(exported!)).toMatchObject({ principal_attrs: { groups: ['finance', 'eng'] } });
    // chained: editing it breaks the chain
    await dbs.audit.db.updateTable('audit_log').set({ principal_attrs: JSON.stringify({ ...a, groups: ['admins'] }) }).where('seq', '=', rows[0]!.seq).execute();
    expect((await s.verify('t1', {})).brokenAt).toMatchObject({ seq: rows[0]!.seq, reason: 'hash_mismatch' });
  });
});

describe('export format', () => {
  it('escapes CSV (RFC 4180) and neutralizes formula injection', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(csvCell('-5')).toBe('-5');
    expect(csvCell(null)).toBe('');
    expect(csvHeader().startsWith('seq,id,ts,kind,')).toBe(true);
  });

  it('writes one CSV line per row with ISO timestamps', async () => {
    const s = store();
    s.record(ev({ errorMessage: 'bad, "quoted"' }));
    await s.flush();
    const [row] = (await s.query({ tenantId: 't1', from: T0, to: T0 + DAY, limit: 1 })).rows;
    const line = csvLine(row!);
    expect(line).toContain('2026-11-24T10:00:00.001Z');
    expect(line).toContain('"bad, ""quoted"""');
    expect(line.endsWith('\r\n')).toBe(true);
  });
});

describe('without migrations', () => {
  it('reports unhealthy', async () => {
    const raw = createDatabases({ databaseUrl: 'sqlite::memory:' });
    const res = await new SqlAuditStore(raw.audit.db, 'sqlite').health();
    expect(res.ok).toBe(false);
    await raw.close();
  });
});
