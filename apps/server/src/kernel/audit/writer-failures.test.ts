/**
 * Audit writer failure handling (0.4.0 staging F1): a row the database rejects must not block the queue (poison
 * isolation), transient failures retry with backoff, and shutdown keeps retrying until its deadline.
 * Runs on SQLite and on Postgres (PGlite in process: the audit migrations need no pgvector), so the exact staging
 * failure (22P02 on a non-uuid `user_id`) is reproduced without a Postgres server.
 */
import type { Kysely } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuditDB } from '../db/schema.js';
import type { Dialect } from '../db/url.js';
import { migrateToLatest } from '../db/migrator.js';
import { newId } from '../lib/ids.js';
import { INSTANCE_SCOPE_ID } from '../tenancy/index.js';
import { createTestDatabases, TEST_EMBEDDING_DIMS } from '../../test/fakes/test-db.js';
import { pgliteKysely } from '../../test/fakes/pglite.js';
import { SqlAuditStore, type SqlAuditStoreOptions } from './store.js';
import type { AuditEventInput } from './types.js';
import { auditErrorKind, AuditDataError, DEFAULT_WRITE_CONTEXT } from './writer.js';

const TENANT = '00000000-0000-7000-8000-0000000000a1';
const USER = '00000000-0000-7000-8000-0000000000c1';

function logSpy() {
  const lines: Array<{ level: string; msg: string; o: Record<string, unknown> }> = [];
  const at = (level: string) => (o: object, msg: string) => void lines.push({ level, msg, o: o as Record<string, unknown> });
  return { lines, log: { info: at('info'), warn: at('warn'), error: at('error') } };
}

let n = 0;
function ev(over: Partial<AuditEventInput> = {}): AuditEventInput {
  n++;
  return { id: newId(), tenantId: TENANT, ts: Date.now() + n, kind: 'admin_action', action: `test.${n}`, decision: 'allowed', status: 'ok', userId: USER, ...over };
}

describe.each(['sqlite', 'postgres'] as const)('audit writer failures (%s)', (dialect) => {
  let db: Kysely<AuditDB>;
  let close: () => Promise<void>;
  beforeEach(async () => {
    if (dialect === 'sqlite') {
      const dbs = await createTestDatabases();
      db = dbs.audit.db;
      close = () => dbs.close();
    } else {
      const lite = await pgliteKysely<AuditDB>();
      await migrateToLatest(lite.db as Kysely<unknown>, 'audit', { dialect: 'postgres', embeddingDims: TEST_EMBEDDING_DIMS });
      db = lite.db;
      close = lite.close;
    }
  }, 60_000);
  afterEach(async () => {
    await close();
  });

  const store = (opts: Partial<SqlAuditStoreOptions> = {}) =>
    new SqlAuditStore(db, dialect as Dialect, { context: async () => ({ ...DEFAULT_WRITE_CONTEXT, installId: 'test-install' }), flushIntervalMs: 60_000, ...opts });
  const rows = () => db.selectFrom('audit_log').select(['seq', 'tenant_id', 'action', 'kind', 'user_id', 'target_id', 'error_code', 'status']).orderBy('seq').execute();

  it('a rejected row is replaced by audit.write_failed in its place; the rows around it and later batches are written', async () => {
    const spy = logSpy();
    let quarantined = 0;
    const s = store({ log: spy.log, hooks: { quarantined: () => void quarantined++ } });
    // Postgres: the staging row (`user_id = 'console'`, 22P02). SQLite stores any text there: a CHECK violation instead.
    const poison = dialect === 'postgres' ? ev({ userId: 'console', action: 'console.poison' }) : ev({ kind: 'not_a_kind' as never, action: 'console.poison' });
    const before = ev();
    const after = ev();
    for (const e of [before, poison, after]) s.record(e);
    await s.flush();
    s.record(ev({ action: 'later.key_create' }));
    await s.flush();

    const got = await rows();
    expect(got.map((r) => r.action)).toEqual([before.action, 'audit.write_failed', after.action, 'later.key_create']);
    expect(got[1]).toMatchObject({ tenant_id: TENANT, kind: 'admin_action', target_id: poison.id, user_id: null, status: 'tool_error', error_code: dialect === 'postgres' ? '22P02' : 'SQLITE_CONSTRAINT_CHECK' });
    expect(s.stats()).toMatchObject({ state: 'ok', queueDepth: 0, quarantined: 1, lastError: null });
    expect(quarantined).toBe(1);
    const logged = spy.lines.find((l) => l.level === 'error' && l.msg.includes('written as audit.write_failed'));
    expect(logged?.o).toMatchObject({ auditId: poison.id, action: 'console.poison', tenantId: TENANT });
    // the hash chain stays contiguous and verifiable over the marker
    expect(await s.verify(TENANT, {})).toMatchObject({ ok: true, checked: 4 });
    expect((await s.health()).ok).toBe(true);
    await s.close();
  });

  it('a row that cannot be serialized (BigInt params) is quarantined, not retried forever', async () => {
    const s = store();
    s.record(ev({ params: { n: 1n } as never }));
    s.record(ev({ action: 'ok.after' }));
    await s.flush();
    expect((await rows()).map((r) => r.action)).toEqual(['audit.write_failed', 'ok.after']);
    expect(s.stats().quarantined).toBe(1);
    await s.close();
  });

  it('a rejected tenant id falls back to the platform scope for the marker', async () => {
    if (dialect !== 'postgres') return; // SQLite accepts any tenant text
    const s = store();
    s.record(ev({ tenantId: 'not-a-uuid' }));
    await s.flush();
    expect(await rows()).toMatchObject([{ tenant_id: INSTANCE_SCOPE_ID, action: 'audit.write_failed' }]);
    await s.close();
  });

  it('a transient failure re-queues the batch in order, reports degraded, backs off, and recovers', async () => {
    let broken = true;
    const spy = logSpy();
    const s = store({
      log: spy.log,
      context: async () => {
        if (broken) throw Object.assign(new Error('connection terminated'), { code: 'ECONNRESET' });
        return { ...DEFAULT_WRITE_CONTEXT, installId: 'test-install' };
      },
    });
    const a = ev();
    const b = ev();
    s.record(a);
    s.record(b);
    await s.flush();
    await s.flush();
    expect(s.stats()).toMatchObject({ state: 'degraded', reason: 'write_failing', queueDepth: 2, quarantined: 0, lastError: 'connection terminated' });
    expect(await s.health()).toMatchObject({ ok: false, error: 'audit flush failing: connection terminated' });
    const fails = spy.lines.filter((l) => l.msg === 'audit flush failed; batch re-queued');
    expect(fails.map((l) => l.o.retryInMs)).toEqual([1000, 2000]);
    broken = false;
    await s.flush();
    expect((await rows()).map((r) => r.action)).toEqual([a.action, b.action]);
    expect(s.stats()).toMatchObject({ state: 'ok', reason: null, queueDepth: 0, failingSince: null });
    await s.close();
  });

  it('logs loudly and reports a backlog when the queue passes half of its bound', async () => {
    const spy = logSpy();
    const s = store({ log: spy.log, queueMax: 10 });
    for (let i = 0; i < 4; i++) s.record(ev());
    expect(s.stats().state).toBe('ok');
    s.record(ev());
    expect(s.stats()).toMatchObject({ state: 'degraded', reason: 'backlog', queueDepth: 5, queueMax: 10 });
    expect(spy.lines.filter((l) => l.msg === 'audit queue backing up')).toHaveLength(1);
    expect((await s.health()).detail).toMatch(/^degraded: backlog/);
    await s.flush();
    expect(s.stats().state).toBe('ok');
    await s.close();
  });

  it('shutdown keeps retrying a transient failure until its deadline, so queued events survive a short outage', async () => {
    let failures = 2;
    const s = store({
      context: async () => {
        if (failures-- > 0) throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
        return { ...DEFAULT_WRITE_CONTEXT, installId: 'test-install' };
      },
    });
    s.record(ev({ action: 'before.sigterm' }));
    await s.close(5_000);
    expect((await rows()).map((r) => r.action)).toEqual(['before.sigterm']);
  });

  it('shutdown gives up at its deadline and logs how many events were not written', async () => {
    const spy = logSpy();
    const s = store({
      log: spy.log,
      context: async () => {
        throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
      },
    });
    s.record(ev());
    s.record(ev());
    const t0 = Date.now();
    await s.close(600);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(spy.lines.find((l) => l.msg === 'audit events not written before shutdown')?.o).toMatchObject({ lost: 2 });
  });
});

describe('auditErrorKind', () => {
  it('data errors are the rows themselves; everything else is transient', () => {
    expect(auditErrorKind(Object.assign(new Error('x'), { code: '22P02' }))).toBe('data');
    expect(auditErrorKind(Object.assign(new Error('x'), { code: '23514' }))).toBe('data');
    expect(auditErrorKind(Object.assign(new Error('x'), { code: 'SQLITE_CONSTRAINT_CHECK' }))).toBe('data');
    expect(auditErrorKind(new AuditDataError('x'))).toBe('data');
    expect(auditErrorKind(Object.assign(new Error('x'), { code: '57P01' }))).toBe('transient');
    expect(auditErrorKind(Object.assign(new Error('x'), { code: 'ECONNRESET' }))).toBe('transient');
    expect(auditErrorKind(Object.assign(new Error('x'), { code: 'SQLITE_BUSY' }))).toBe('transient');
    expect(auditErrorKind(new Error('timeout'))).toBe('transient');
  });
});
