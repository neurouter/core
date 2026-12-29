import { describe, expect, it } from 'vitest';
import { classOfToolKey } from '../../kernel/admin-mcp/hooks.js';
import { ADMIN_BUILTIN_CEDAR } from '../../kernel/admin-mcp/policies.js';
import { discoveryTarget } from '../../kernel/admin-mcp/target.js';
import { callCtx, tool } from '../../test/fakes/policy.js';
import { policyNote } from '../mcp/dispatch.js';
import { CedarEngine, compiledFor, policyMarks, PolicyEvaluator, withNativeCedar } from './cedar.js';
import { APPROVAL_WHEN_DEFAULT, cedarMark, PolicyMarksCache } from './policy-marks.js';

const engine = new CedarEngine();

describe('approval marks: every call, or only some', () => {
  const set = withNativeCedar(
    compiledFor([]),
    [
      '@id("refunds") @approval("role:admin") @message("Refunds need a finance approval.") forbid (principal, action, resource) when { resource.tags.contains("refund") };',
      '@id("big") @approval("role:admin") @message("Large orders need an approval.") forbid (principal, action, resource) when { resource.tags.contains("order") && context.args.amount > 100 };',
      '@id("big-said") @approval("role:admin") @approval_when("only for amounts over 100") @message("Large payouts need an approval.") forbid (principal, action, resource) when { resource.tags.contains("payout") && context.args.amount > 100 };',
    ].join('\n'),
    engine.host.cedar,
  );
  const mark = (tags: string[]) => cedarMark(engine.host.cedar, set, callCtx(), tool('t', { tags, write: true }));

  it('a condition the tool alone decides: every call needs it (not conditional)', () => {
    expect(mark(['refund'])).toEqual({ status: 'approval', reason: 'Refunds need a finance approval.' });
  });
  it('a condition on the arguments: conditional, with the default when', () => {
    expect(mark(['order'])).toEqual({ status: 'approval', reason: 'Large orders need an approval.', conditional: true, when: APPROVAL_WHEN_DEFAULT });
  });
  it('@approval_when says when', () => {
    expect(mark(['payout'])).toEqual({ status: 'approval', reason: 'Large payouts need an approval.', conditional: true, when: 'only for amounts over 100' });
  });
  it('an approval every call needs wins over one that may apply', () => {
    expect(mark(['order', 'refund'])).toEqual({ status: 'approval', reason: 'Refunds need a finance approval.' });
  });
  it('no approval policy applies: no mark', () => {
    expect(mark(['other'])).toBeNull();
  });
  it('the agent-facing note says which', () => {
    expect(policyNote({ status: 'approval', reason: 'R.' })).toBe('Needs approval (the call returns an approval link): R.');
    expect(policyNote({ status: 'approval', reason: 'R.', conditional: true, when: 'only for amounts over 100' })).toBe('May need approval only for amounts over 100 (the call then returns an approval link): R.');
  });
});

describe('approval marks on the Admin MCP (built-in rules, target known before the call)', () => {
  const set = withNativeCedar(compiledFor([]), ADMIN_BUILTIN_CEDAR, engine.host.cedar, 'org');
  const ctx = callCtx({ admin: { scopes: ['admin:read', 'admin:write', 'admin:keys', 'admin:secrets'] } });
  const publish = { ...tool('publish_overlay', { tags: ['risk:prod-capable'], write: true }), key: 'operationId:overlays.publish' };
  const del = { ...tool('delete_server', { tags: ['risk:destructive', 'risk:owner-if-prod'], write: true }), key: 'operationId:servers.delete' };
  del.risk = { ...del.risk, destructive: true };
  const target = (t: typeof publish, hasProd: boolean) => discoveryTarget(classOfToolKey(t.key), hasProd);
  const PROD = { status: 'approval', reason: 'This change affects production. Confirm it in Neurouter.', conditional: true, when: 'only when it changes production (a prod environment, or a server a prod environment follows)' };

  it('no prod environment in the organization: publishing is not marked', () => {
    expect(cedarMark(engine.host.cedar, set, ctx, publish, target(publish, false))).toBeNull();
  });
  it('with one: may need an approval, and says when', () => {
    expect(cedarMark(engine.host.cedar, set, ctx, publish, target(publish, true))).toEqual(PROD);
  });
  it('nothing known of the target: conditional (the first rule that may apply), never the call-time fallback (unknown counts as prod)', () => {
    expect(cedarMark(engine.host.cedar, set, ctx, publish)).toEqual({ status: 'approval', reason: 'This change affects who can do what. Confirm it in Neurouter.', conditional: true, when: 'only with arguments that change who can do what' });
  });
  it('a destructive tool always needs one', () => {
    expect(cedarMark(engine.host.cedar, set, ctx, del, target(del, false))).toEqual({ status: 'approval', reason: "This change can't be undone. Confirm it in Neurouter." });
    expect(cedarMark(engine.host.cedar, set, ctx, del, target(del, true))).toEqual({ status: 'approval', reason: "This change can't be undone. Confirm it in Neurouter." });
  });
  it('a resolved target (during a call) decides as before: prod is an approval for every such call', () => {
    const during = callCtx({ admin: { scopes: ['admin:read', 'admin:write'], target: { scope: 'server', prod: true, gated: true, security: false } } });
    expect(cedarMark(engine.host.cedar, set, during, publish)).toEqual({ status: 'approval', reason: 'This change affects production. Confirm it in Neurouter.' });
    const dev = callCtx({ admin: { scopes: ['admin:read', 'admin:write'], target: { scope: 'server', prod: false, gated: true, security: false } } });
    expect(cedarMark(engine.host.cedar, set, dev, publish)).toBeNull();
  });
  it('API key tools keep the prod mark without a prod environment: the key may be an Admin MCP key (system environment, prod)', () => {
    const rotate = { ...tool('rotate_api_key', { tags: ['area:keys', 'risk:prod-capable'], write: true }), key: 'operationId:admin.rotate_api_key' };
    expect(cedarMark(engine.host.cedar, set, ctx, rotate, target(rotate, false))).toEqual(PROD);
  });
  it('marks are cached per admin scopes in effect', () => {
    const ev = new PolicyEvaluator({ engine });
    const cache = new PolicyMarksCache();
    const of = { of: (t: typeof publish) => target(t, false), key: 'no-prod' };
    expect(policyMarks(ev, cache, { ctx, rules: [], tools: [publish], buildHash: 'b', native: set, target: of }).get('publish_overlay')).toBeUndefined();
    const readOnly = callCtx({ admin: { scopes: ['admin:read'] } });
    expect(policyMarks(ev, cache, { ctx: readOnly, rules: [], tools: [publish], buildHash: 'b', native: set, target: of }).get('publish_overlay')?.reason).toContain('admin:write');
  });
  it('marks are cached per what the target knows', () => {
    const ev = new PolicyEvaluator({ engine });
    const cache = new PolicyMarksCache();
    const of = (hasProd: boolean) => ({ of: (t: typeof publish) => target(t, hasProd), key: hasProd ? 'prod' : 'no-prod' });
    expect(policyMarks(ev, cache, { ctx, rules: [], tools: [publish], buildHash: 'b', native: set, target: of(false) }).get('publish_overlay')).toBeUndefined();
    expect(policyMarks(ev, cache, { ctx, rules: [], tools: [publish], buildHash: 'b', native: set, target: of(true) }).get('publish_overlay')).toEqual(PROD);
  });
});

describe('discoveryTarget', () => {
  const c = (key: string) => classOfToolKey(`operationId:${key}`);
  it('existing servers and environments: not prod when the organization has none, else unknown', () => {
    expect(discoveryTarget(c('overlays.publish'), false)).toMatchObject({ prod: false, gated: true, security: false });
    expect(discoveryTarget(c('overlays.publish'), true)).toMatchObject({ prod: null });
    expect(discoveryTarget(c('environments.delete'), false)).toMatchObject({ prod: false, envKind: null });
  });
  it('API keys stay unknown (an Admin MCP key is on the system environment, kind prod)', () => {
    expect(discoveryTarget(c('keys.revoke'), false)).toMatchObject({ prod: null });
    expect(discoveryTarget(classOfToolKey('operationId:admin.rotate_api_key'), false)).toMatchObject({ prod: null });
  });
  it('new servers and environments stay unknown; org-wide is prod; no target is none', () => {
    expect(discoveryTarget(c('environments.create'), false)).toMatchObject({ prod: null });
    expect(discoveryTarget(c('servers.create'), false)).toMatchObject({ prod: null });
    expect(discoveryTarget(c('overlays.getDraft'), false)).toEqual({ scope: 'none', prod: false, gated: true, security: false });
    expect(discoveryTarget(undefined, false)).toEqual({ scope: 'none', prod: true, gated: true, security: false });
  });
  it('a gated or security rule leaves those unknown', () => {
    expect(discoveryTarget(c('mcpUpstreams.update'), false)).toMatchObject({ security: null });
  });
});
