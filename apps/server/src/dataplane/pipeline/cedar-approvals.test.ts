import { describe, expect, it } from 'vitest';
import { callCtx, input, tool } from '../../test/fakes/policy.js';
import { buildLayeredSet, parseNative } from '../../kernel/policy/native.js';
import { CedarEngine, compiledFor, hardSetOf, hasApprovals, PolicyEvaluator, withNativeCedar, type EngineSet } from './cedar.js';
import { approvalPrecheck, cedarMark } from './policy-marks.js';

/** Approval policies (`@approval` forbids): outcome order forbid > approval > permit, the hard set, the pre-check. */
const engine = new CedarEngine();
const cedar = engine.host.cedar;
const refund = tool('create_refund', { write: true, path: ['order_id'], inputSchema: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'integer' } } } });
const cancel = tool('cancel_order', { write: true, path: ['order_id'] });
const read = tool('get_order', { path: ['order_id'] });
const TEXT = [
  '@id("big-refunds") @approval("group:finance") @ttl("PT1H") @message("Refunds over 100 need finance.") forbid (principal, action == Action::"create_refund", resource) when { context.args has amount && context.args.amount > 100 };',
  '@id("ops-cancels") @approval("role:admin") forbid (principal, action == Action::"cancel_order", resource);',
  '@id("no-huge") forbid (principal, action == Action::"create_refund", resource) when { context.args has amount && context.args.amount > 10000 };',
].join('\n');
const set = (): EngineSet => withNativeCedar(compiledFor([]), TEXT, cedar);

describe('approval outcomes', () => {
  it('forbid > approval > permit', () => {
    const s = set();
    expect(engine.decide('t1', s, input(refund, { order_id: 'o', amount: 5 })).kind).toBe('allow');
    const a = engine.decide('t1', s, input(refund, { order_id: 'o', amount: 500 }));
    expect(a).toMatchObject({ kind: 'approval', policy: 'env:big-refunds', message: 'Refunds over 100 need finance.', requirements: [{ policy: 'env:big-refunds', approver: 'group:finance', ttlMs: 3600_000, assurance: 'human' }] });
    // a plain forbid and an approval policy both match: the forbid decides
    expect(engine.decide('t1', s, input(refund, { order_id: 'o', amount: 50_000 }))).toMatchObject({ kind: 'deny', policy: 'env:no-huge' });
  });
  it('the hard set has no approval policies (cached per set)', () => {
    const s = set();
    expect(hasApprovals(s)).toBe(true);
    const h = hardSetOf(s);
    expect(Object.keys(h.policies).filter((id) => id.startsWith('env:'))).toEqual(['env:no-huge']);
    expect(hardSetOf(s)).toBe(h);
    expect(engine.decide('h', h, input(refund, { order_id: 'o', amount: 500 })).kind).toBe('allow');
  });
  it('a held approval satisfies only its own policies; the hard set still decides', () => {
    const ev = new PolicyEvaluator({ engine, native: () => set() });
    const i = input(refund, { order_id: 'o', amount: 500 });
    expect(ev.evaluate('e', [], i).outcome.kind).toBe('approval');
    expect(ev.evaluate('e', [], i, undefined, { approved: new Set(['env:big-refunds']) })).toMatchObject({ outcome: { kind: 'allow' }, trail: { approval: ['env:big-refunds'] } });
    expect(ev.evaluate('e', [], input(cancel, { order_id: 'o' }), undefined, { approved: new Set(['env:big-refunds']) }).outcome.kind).toBe('approval');
    expect(ev.evaluate('e', [], input(refund, { order_id: 'o', amount: 50_000 }), undefined, { approved: new Set(['env:big-refunds']) }).outcome).toMatchObject({ kind: 'deny', policy: 'env:no-huge' });
  });
  it('policies off: no approval outcome and no approval sets (the step is skipped)', () => {
    const off = new PolicyEvaluator({ enabled: false, native: () => set() });
    expect(off.evaluate('e', [], input(cancel, { order_id: 'o' })).outcome).toEqual({ kind: 'allow', policies: [] });
    expect(off.approvalSets('e', [])).toBeNull();
    expect(new PolicyEvaluator({ engine, native: () => set() }).approvalSets('e', [])).not.toBeNull();
  });
  it('scripts/run is never an approval outcome', () => {
    const s = withNativeCedar(compiledFor([]), '@id("x") @approval("role:admin") forbid (principal, action == Action::"scripts/run", resource);', cedar);
    expect(engine.decideScript('s', s, { ctx: callCtx(), code: { hash: 'h', bytes: 1 }, namedTools: [], history: [], now: new Date() })).toMatchObject({ kind: 'deny' });
  });
});

describe('marks and the static pre-check', () => {
  it('marks: approval after plain forbids', () => {
    const s = set();
    expect(cedarMark(cedar, s, callCtx(), cancel)).toMatchObject({ status: 'approval' });
    expect(cedarMark(cedar, s, callCtx(), refund)).toMatchObject({ status: 'restricted' });
    expect(cedarMark(cedar, s, callCtx(), read)).toBeNull();
  });
  it('pre-check: forbid whatever the arguments, approval possible, permit', () => {
    const s = withNativeCedar(compiledFor([]), `${TEXT}\n@id("no-cancels-here") forbid (principal, action == Action::"get_order", resource);`, cedar);
    expect(approvalPrecheck(cedar, s, hardSetOf(s), callCtx(), read)).toMatchObject({ outcome: 'forbid', policy: 'env:no-cancels-here' });
    expect(approvalPrecheck(cedar, s, hardSetOf(s), callCtx(), refund)).toEqual({ outcome: 'approval', policies: ['env:big-refunds'] });
    expect(approvalPrecheck(cedar, s, hardSetOf(s), callCtx(), cancel)).toEqual({ outcome: 'approval', policies: ['env:ops-cancels'] });
    expect(approvalPrecheck(cedar, set(), hardSetOf(set()), callCtx(), tool('update_order', { write: true }))).toEqual({ outcome: 'permit' });
  });
});

describe('stored (layered) policy sets', () => {
  it('carry the approval annotations; invalid ones are parse issues', () => {
    const l = { org: null, env: { shorthand: [], cedar: TEXT }, defaultEffect: 'allow' as const };
    const s = buildLayeredSet(cedar, l);
    expect(hasApprovals(s)).toBe(true);
    expect(s.meta['env:ops-cancels']!.approval).toMatchObject({ approver: 'role:admin' });
    expect(parseNative(cedar, '@id("a") @approval("role:viewer") forbid (principal, action, resource);', 'env').issues).toMatchObject([{ code: 'approval_annotation' }]);
    expect(hasApprovals(buildLayeredSet(cedar, { org: null, env: { shorthand: [], cedar: '@id("a") forbid (principal, action, resource);' }, defaultEffect: 'allow' }))).toBe(false);
  });
});
