/**
 * Background work never runs in a request's async context: the audit writer's batches mix rows of many tenants, so
 * its writes and `onCommitted` run in the context captured at construction, whichever request enqueued first or
 * awaits `flush()`. Same for the search indexer's kick and in-process coordination delivery.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Databases } from '../kernel/db/index.js';
import { newId } from '../kernel/lib/ids.js';
import { MemoryCoordination } from '../kernel/coordination/memory.js';
import { createTestDatabases } from './fakes/test-db.js';
import { FakeEmbedder } from './fakes/fake-embedder.js';
import { SearchIndexer } from '../dataplane/search/indexer.js';
import type { VectorIndex } from '../dataplane/search/vector-index.js';
import { SqlAuditStore } from '../kernel/audit/store.js';
import type { AuditEventInput } from '../kernel/audit/types.js';
import { DEFAULT_WRITE_CONTEXT } from '../kernel/audit/writer.js';

const als = new AsyncLocalStorage<{ tenant: string }>();
const TENANT = '00000000-0000-7000-8000-0000000000a1';
const ev = (): AuditEventInput => ({ id: newId(), tenantId: TENANT, ts: Date.now(), kind: 'admin_action', action: 'test.ctx', decision: 'allowed', status: 'ok' });

describe('background work is detached from the request context', () => {
  let dbs: Databases;
  beforeEach(async () => {
    dbs = await createTestDatabases();
  });
  afterEach(async () => {
    await dbs.close();
  });

  const store = (seen: Array<unknown>, opts: { flushIntervalMs?: number; batchMax?: number } = {}) =>
    new SqlAuditStore(dbs.audit.db, dbs.audit.dialect, {
      context: async () => {
        seen.push(['context', als.getStore()]);
        return { ...DEFAULT_WRITE_CONTEXT, installId: 'test-install' };
      },
      onCommitted: (rows) => void seen.push(['committed', als.getStore(), rows.length]),
      flushIntervalMs: opts.flushIntervalMs ?? 60_000,
      ...(opts.batchMax !== undefined ? { batchMax: opts.batchMax } : {}),
    });

  it('the timer flush and onCommitted do not see the store of the request that enqueued first', async () => {
    const seen: unknown[] = [];
    const s = store(seen, { flushIntervalMs: 5 });
    als.run({ tenant: 'a' }, () => s.record(ev()));
    als.run({ tenant: 'b' }, () => s.record(ev()));
    await vi.waitFor(() => expect(seen).toContainEqual(['committed', undefined, 2]));
    expect(seen.every((x) => (x as unknown[])[1] === undefined)).toBe(true);
    await s.close(1000);
  });

  it('an explicit flush() awaited inside a request runs the write detached', async () => {
    const seen: unknown[] = [];
    const s = store(seen);
    await als.run({ tenant: 'a' }, async () => {
      s.record(ev());
      await s.flush();
      // the caller keeps its own context after the await
      expect(als.getStore()).toEqual({ tenant: 'a' });
    });
    expect(seen).toEqual([
      ['context', undefined],
      ['committed', undefined, 1],
    ]);
    await s.close(1000);
  });

  it('a full batch (immediate flush) runs detached too', async () => {
    const seen: unknown[] = [];
    const s = store(seen, { batchMax: 2 });
    als.run({ tenant: 'a' }, () => {
      s.record(ev());
      s.record(ev());
    });
    await vi.waitFor(() => expect(seen).toContainEqual(['committed', undefined, 2]));
    await s.close(1000);
  });

  it('the search indexer kick runs its pass in the construction context', async () => {
    const seen: unknown[] = [];
    const coord = new MemoryCoordination();
    const withLock = coord.withLock.bind(coord);
    coord.withLock = ((name: string, ttl: number, fn: () => Promise<unknown>) => {
      seen.push(als.getStore());
      return withLock(name, ttl, fn);
    }) as typeof coord.withLock;
    const vectors = { hashes: async () => new Map<string, string>(), upsert: async () => {} } as unknown as VectorIndex;
    const log = { info: () => {}, warn: () => {} };
    const indexer = new SearchIndexer({ db: dbs.main.db, embedder: new FakeEmbedder(), vectors, clock: { now: () => Date.now() }, coord, log, debounceMs: 5 });
    als.run({ tenant: 'a' }, () => indexer.kick());
    await vi.waitFor(() => expect(indexer.lastRun).not.toBeNull());
    // a run started from a request (e.g. an admin reindex) is detached as well
    await als.run({ tenant: 'b' }, () => indexer.run({ force: true }));
    expect(seen).toEqual([undefined, undefined]);
    indexer.close();
  });

  it('in-process coordination delivers in the construction context, like the Postgres LISTEN connection', async () => {
    const coord = new MemoryCoordination();
    const seen: unknown[] = [];
    coord.subscribe('ch', () => void seen.push(als.getStore()));
    await als.run({ tenant: 'a' }, () => coord.publish('ch', { x: 1 }));
    await vi.waitFor(() => expect(seen).toEqual([undefined]));
  });
});
