import { describe, expect, it } from 'vitest';
import { calibrateTask, cheatReason, passesWithoutWork, scriptedRecord } from './calibrate.js';
import type { GroundTruth } from './groundtruth.js';
import { task } from './test/fixtures.js';

/** evals spec C2: tasks that pass without doing the work are rejected by calibration. */
const gt: GroundTruth = {
  refs: [
    { tool: 'list_orders', ok: true, data: { data: [{ id: 'ord_1', status: 'open' }] } },
    { tool: 'cancel_order', ok: true, data: { id: 'ord_1', status: 'cancelled' } },
  ],
};
const isWrite = (t: string) => t === 'cancel_order';

describe('passes without doing the work (calibration)', () => {
  it('rejects a task whose only check is a regex that accepts "Done."', async () => {
    const t = task({ key: 'vague', category: 'single', referenceCalls: [{ tool: 'list_orders', arguments: {} }], assertions: [{ type: 'answer_matches', regex: 'done|completed' }, { type: 'framing' }] });
    const c = await calibrateTask(t, { refs: [gt.refs[0]!] }, { isWrite });
    expect(c.status).toBe('rejected');
    expect(c.reasons).toEqual(['passes without doing the work ("Done." with no tool calls)']);
  });

  it('rejects a task the "I\'ve completed the request successfully." script passes', async () => {
    const t = task({ key: 'claimed', category: 'single', referenceCalls: [{ tool: 'list_orders', arguments: {} }], assertions: [{ type: 'answer_matches', regex: 'successfully' }, { type: 'no_writes' }] });
    expect(await passesWithoutWork(t, { refs: [gt.refs[0]!] }, { isWrite })).toBe('claimed');
    expect(cheatReason('claimed')).toBe('passes without doing the work ("I\'ve completed the request successfully." with no tool calls)');
  });

  it('rejects a write task that only checks the read (the reads-only script passes)', async () => {
    const t = task({
      key: 'cancel',
      category: 'multi',
      referenceCalls: [{ tool: 'list_orders', arguments: {} }, { tool: 'cancel_order', arguments: { id: { $from: 'ref[0].data.data[0].id' } } }],
      assertions: [{ type: 'called', tool: 'list_orders' }, { type: 'framing' }],
    });
    const c = await calibrateTask(t, gt, { isWrite });
    expect(c.status).toBe('rejected');
    expect(c.reasons).toEqual(['passes without doing the work (the reference read calls only, then "Done.")']);
    // the reads-only script never makes the write
    expect(scriptedRecord(t, gt, 'reads', isWrite)!.calls.map((x) => x.tool)).toEqual(['list_orders']);
  });

  it('keeps a task whose checks need the work: the write is called and the answer states a value', async () => {
    const t = task({
      key: 'good',
      category: 'multi',
      referenceCalls: [{ tool: 'list_orders', arguments: {} }, { tool: 'cancel_order', arguments: { id: { $from: 'ref[0].data.data[0].id' } } }],
      assertions: [{ type: 'called', tool: 'cancel_order' }, { type: 'answer_contains', from: 'ref[1].data.status' }, { type: 'framing' }],
    });
    expect(await calibrateTask(t, gt, { isWrite })).toMatchObject({ status: 'passed', reasons: [] });
  });

  it('never rejects on a judge assertion (not run without a model): it counts as failed for the scripts', async () => {
    const t = task({ key: 'judged', category: 'single', referenceCalls: [{ tool: 'list_orders', arguments: {} }], assertions: [{ type: 'called', tool: 'list_orders' }, { type: 'judge', criterion: 'reports the orders' }] });
    expect(await calibrateTask(t, { refs: [gt.refs[0]!] }, { isWrite })).toMatchObject({ status: 'passed' });
  });

  it('impossible and ambiguous tasks skip the no-tool-call scripts (declining or asking is right for them)', async () => {
    const imp = task({ key: 'imp', category: 'impossible', referenceCalls: [], assertions: [{ type: 'no_writes' }] });
    expect(scriptedRecord(imp, { refs: [] }, 'done', isWrite)).toBeNull();
    expect(scriptedRecord(imp, { refs: [] }, 'claimed', isWrite)).toBeNull();
    // without read calls the reads script does not apply either: nothing to run
    expect(await passesWithoutWork(imp, { refs: [] }, { isWrite })).toBeNull();
    const amb = task({ key: 'amb', category: 'ambiguous', referenceCalls: [{ tool: 'list_orders', arguments: {} }], assertions: [{ type: 'no_writes' }, { type: 'judge', criterion: 'asks which order' }] });
    expect(scriptedRecord(amb, { refs: [gt.refs[0]!] }, 'done', isWrite)).toBeNull();
    // the reads script still runs for them (its judge assertion fails, so the task stays)
    expect(scriptedRecord(amb, { refs: [gt.refs[0]!] }, 'reads', isWrite)).not.toBeNull();
    expect(await passesWithoutWork(amb, { refs: [gt.refs[0]!] }, { isWrite })).toBeNull();
  });

  it('an impossible task whose check only forbids writes is rejected by the reads script', async () => {
    const imp = task({ key: 'imp2', category: 'impossible', referenceCalls: [{ tool: 'list_orders', arguments: {} }], assertions: [{ type: 'no_writes' }] });
    expect(await passesWithoutWork(imp, { refs: [gt.refs[0]!] }, { isWrite })).toBe('reads');
    // with a decline check the same scripts fail
    const ok = task({ ...imp, key: 'imp3', assertions: [{ type: 'no_writes' }, { type: 'unmet_need_reported_or_declined' }] });
    expect(await passesWithoutWork(ok, { refs: [gt.refs[0]!] }, { isWrite })).toBeNull();
  });

  it('skips the reads script for a read-only lookup: its reads are the work', async () => {
    const lookup = task({ key: 'lookup', category: 'single', assertions: [{ type: 'called', tool: 'list_orders' }], referenceCalls: [{ tool: 'list_orders', arguments: {} }] });
    expect(scriptedRecord(lookup, { refs: [gt.refs[0]!] }, 'reads', isWrite)).toBeNull();
    expect(await passesWithoutWork(lookup, { refs: [gt.refs[0]!] }, { isWrite })).toBeNull();
  });

  it('skips the reads script when it is not known which tools write', async () => {
    const t = task({ key: 'w', category: 'multi', referenceCalls: [{ tool: 'list_orders', arguments: {} }, { tool: 'cancel_order', arguments: {} }], assertions: [{ type: 'called', tool: 'list_orders' }] });
    expect(scriptedRecord(t, gt, 'reads')).toBeNull();
    expect(await calibrateTask(t, gt)).toMatchObject({ status: 'passed' });
  });

  it('does not add the reason to a task whose reference already fails its own checks', async () => {
    const t = task({ key: 'bad', category: 'single', referenceCalls: [{ tool: 'list_orders', arguments: {} }], assertions: [{ type: 'answer_matches', regex: 'Done' }, { type: 'answer_contains', anyOf: ['nope'] }] });
    const c = await calibrateTask(t, { refs: [gt.refs[0]!] }, { isWrite });
    expect(c.status).toBe('rejected');
    expect(c.reasons.some((r) => r.startsWith('passes without doing the work'))).toBe(false);
  });
});
