import { describe, expect, it } from 'vitest';
import { handleMockRequest } from './mock/handler.js';
import { capList, MockFaults } from './mock/faults.js';
import type { MockOperation, OpenApiMockModel } from './mock/model.js';
import { MemoryMockStateStore, type MockNs } from './mock/store.js';
import { compileText, NOTES_SPEC } from './test/fixtures.js';

/** Stress-test faults (evals spec C6): one namespace only, and nothing changes without a plan. */
async function setup() {
  const model = (await compileText(NOTES_SPEC)).mockModel as OpenApiMockModel;
  const store = new MemoryMockStateStore();
  const ns = (name: string): MockNs => ({ tenantId: 't', environmentId: 'e', name: `dv2:${name}` });
  return { model, store, ns };
}
const list = { method: 'GET', path: '/projects/p1/notes' };
const create = { method: 'POST', path: '/projects/p1/notes', body: { title: 'Ship it' }, headers: { 'content-type': 'application/json' } };

describe('mock faults', () => {
  it('without a plan, answers are the same as without the fault registry', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    faults.set(ns('other'), { fault: 'silent_cap' });
    for (const req of [list, { method: 'GET', path: '/projects/p1/notes?per_page=5&page=2' }, { method: 'GET', path: '/projects/p1/notes/3' }]) {
      const plain = await handleMockRequest(model, store, ns('a'), req);
      const withFaults = await handleMockRequest(model, store, ns('a'), req, faults);
      expect(JSON.stringify(withFaults)).toBe(JSON.stringify(plain));
    }
    const a = await handleMockRequest(model, new MemoryMockStateStore({ now: () => 0 }), ns('b'), create);
    const b = await handleMockRequest(model, new MemoryMockStateStore({ now: () => 0 }), ns('b'), create, faults);
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it('silent_cap: the first half of a list, without the paging header; other namespaces are untouched', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    faults.set(ns('cap'), { fault: 'silent_cap' });
    const full = await handleMockRequest(model, store, ns('plain'), { method: 'GET', path: '/projects/p1/notes?per_page=10' });
    expect(full.headers.link).toContain('rel="next"');
    const n = (full.body as unknown[]).length;
    const cut = await handleMockRequest(model, store, ns('cap'), { method: 'GET', path: '/projects/p1/notes?per_page=10' }, faults);
    expect((cut.body as unknown[]).length).toBe(Math.floor(n / 2));
    expect(cut.body).toEqual((full.body as unknown[]).slice(0, Math.floor(n / 2)));
    expect(cut.headers.link).toBeUndefined();
    expect(faults.report(ns('cap'))).toEqual({ fault: 'silent_cap', triggered: true });
    expect(faults.get(ns('cap'))).toMatchObject({ lists: 1, hidden: n - Math.floor(n / 2) });
    // reads of one item are not lists
    const one = await handleMockRequest(model, store, ns('cap'), { method: 'GET', path: '/projects/p1/notes/1' }, faults);
    expect(one.body).toEqual(await handleMockRequest(model, store, ns('plain'), { method: 'GET', path: '/projects/p1/notes/1' }).then((r) => r.body));
    // another namespace is answered in full
    const other = await handleMockRequest(model, store, ns('plain'), { method: 'GET', path: '/projects/p1/notes?per_page=10' }, faults);
    expect(other).toEqual(full);
  });

  it('silent_cap on a list of one item hides nothing: not triggered', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    faults.set(ns('cap'), { fault: 'silent_cap' });
    const one = await handleMockRequest(model, store, ns('cap'), { method: 'GET', path: '/projects/p1/notes?per_page=1' }, faults);
    expect((one.body as unknown[]).length).toBe(1);
    expect(faults.report(ns('cap'))).toEqual({ fault: 'silent_cap', triggered: false });
  });

  it('silent_cap on a wrapped list removes totals, the has-more flag and next cursors', () => {
    const op = { listWrapper: { arrayProp: 'data' } } as unknown as Pick<MockOperation, 'listWrapper'>;
    const res = { status: 200, headers: { 'content-type': 'application/json', link: '<?page=2>; rel="next"' }, body: { object: 'list', data: [1, 2, 3, 4, 5], has_more: true, total_count: 9, next_cursor: 'c2', meta: { next_cursor: 'c2', request_id: 'r' } } };
    const out = capList(op, res)!;
    expect(out.hidden).toBe(3);
    expect(out.res.body).toEqual({ object: 'list', data: [1, 2], has_more: false, meta: { request_id: 'r' } });
    expect(out.res.headers).toEqual({ 'content-type': 'application/json' });
    expect(capList(op, { status: 200, headers: {}, body: { id: 1 } })).toBeNull();
  });

  it('silent_write_failure: the first write answers success and changes nothing; the next write is kept', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    const n = ns('w');
    faults.set(n, { fault: 'silent_write_failure' });
    const before = (await handleMockRequest(model, store, n, list, faults)).body as Array<{ id: number }>;
    const first = await handleMockRequest(model, store, n, create, faults);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ title: 'Ship it' });
    expect(faults.report(n)).toEqual({ fault: 'silent_write_failure', triggered: true });
    const after = (await handleMockRequest(model, store, n, list, faults)).body as Array<{ id: number }>;
    expect(after.length).toBe(before.length);
    // a retry is kept
    const second = await handleMockRequest(model, store, n, create, faults);
    expect(second.status).toBe(201);
    const later = (await handleMockRequest(model, store, n, list, faults)).body as Array<{ title: string }>;
    expect(later.length).toBe(before.length + 1);
    expect(later.some((x) => x.title === 'Ship it')).toBe(true);
  });

  it('silent_write_failure: a failed write does not use up the fault; an update answers the new value but keeps the old', async () => {
    const { model, store, ns } = await setup();
    const faults = new MockFaults();
    const n = ns('u');
    faults.set(n, { fault: 'silent_write_failure' });
    const bad = await handleMockRequest(model, store, n, { method: 'PATCH', path: '/projects/p1/notes/9999', body: { title: 'x' } }, faults);
    expect(bad.status).toBe(404);
    expect(faults.report(n)?.triggered).toBe(false);
    const old = (await handleMockRequest(model, store, n, { method: 'GET', path: '/projects/p1/notes/2' }, faults)).body as { title: string };
    const upd = await handleMockRequest(model, store, n, { method: 'PATCH', path: '/projects/p1/notes/2', body: { title: 'Renamed' } }, faults);
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ title: 'Renamed' });
    expect((await handleMockRequest(model, store, n, { method: 'GET', path: '/projects/p1/notes/2' }, faults)).body).toMatchObject({ title: old.title });
    faults.clear(n);
    expect(faults.report(n)).toBeNull();
  });
});
