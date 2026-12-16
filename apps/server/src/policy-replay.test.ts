import { describe, expect, it } from 'vitest';
import { callCtx, tool } from './test/fakes/policy.js';
import { CedarEngine } from './dataplane/pipeline/cedar.js';
import { PolicyReplayer } from './policy-replay.js';

/** Replay of recorded calls (feature `policies.replay`): exact answers, and partial evaluation for unknowns. */

const NOW = new Date('2026-12-16T10:00:00Z');
const refund = tool('create_refund', { tags: ['payments'], write: true, inputSchema: { type: 'object', properties: { amount: { type: 'number' }, note: { type: 'string' } } } });
const getFile = tool('get_file', { tags: ['read-sensitive'], path: ['owner', 'repo', 'path'] });
const replayer = new PolicyReplayer();

const set = (cedar: string, shorthand: Parameters<PolicyReplayer['layeredSet']>[0]['env']['shorthand'] = []) => replayer.layeredSet({ org: null, env: { shorthand, cedar }, defaultEffect: 'allow' });
const user = (groups: string[], claims: Record<string, string> = {}) => callCtx({ principal: { type: 'user', userId: 'u1', oauthTokenId: 't', oauthClientId: 'c', scopes: ['tools:read', 'tools:write'], familyId: 'f', name: 'Ann', groups, claims } });

describe('PolicyReplayer', () => {
  const bigRefunds = set('@id("big-refunds")\nforbid (principal, action == Action::"create_refund", resource) when { context.args has amount && context.args.amount.greaterThan(decimal("500.0")) };');

  it('decides a fully recorded call exactly as the engine does', () => {
    const engine = new CedarEngine();
    for (const amount of [10, 900]) {
      const call = { ctx: callCtx(), tool: refund, args: { amount }, history: [], now: NOW };
      const r = replayer.decide(bigRefunds, call);
      const e = engine.decide('t', bigRefunds, call);
      expect(r.answer).toBe(e.kind);
      if (e.kind === 'deny') expect(r.policies[0]).toBe(e.policy);
    }
  });

  it('an argument the record does not hold exactly is unknown: uncertain, never guessed', () => {
    const r = replayer.decide(bigRefunds, { ctx: callCtx(), tool: refund, args: { amount: 0 }, history: [], now: NOW, unknownArgs: ['amount'] });
    expect(r).toMatchObject({ answer: 'uncertain', policies: ['env:big-refunds'], reasons: ['args'] });
  });

  it('an unknown argument no policy reads changes nothing', () => {
    const r = replayer.decide(bigRefunds, { ctx: callCtx(), tool: refund, args: { amount: 10, note: { $redacted: 'sensitive-key' } }, history: [], now: NOW, unknownArgs: ['note'] });
    expect(r.errors).toEqual([]);
    expect(r.answer).toBe('allow');
  });

  it('a forbid that holds whatever the unknowns are still denies', () => {
    const s = set('@id("no-refunds")\nforbid (principal, action == Action::"create_refund", resource);');
    expect(replayer.decide(s, { ctx: callCtx(), tool: refund, args: { amount: 1 }, history: [], now: NOW, unknownArgs: ['amount'], unknownPrincipal: true })).toMatchObject({ answer: 'deny', policies: ['env:no-refunds'] });
  });

  it('identity not recorded: a policy over groups or claims is uncertain; with the snapshot it is exact', () => {
    const s = set('@id("finance-only")\nforbid (principal, action == Action::"create_refund", resource) unless { principal in Group::"finance" };');
    expect(replayer.decide(s, { ctx: user([]), tool: refund, args: {}, history: [], now: NOW, unknownPrincipal: true })).toMatchObject({ answer: 'uncertain', reasons: ['principal'], policies: ['env:finance-only'] });
    expect(replayer.decide(s, { ctx: user(['finance']), tool: refund, args: {}, history: [], now: NOW }).answer).toBe('allow');
    expect(replayer.decide(s, { ctx: user(['sales']), tool: refund, args: {}, history: [], now: NOW })).toMatchObject({ answer: 'deny', policies: ['env:finance-only'] });
  });

  it('reports only the unknowns the undecided policies read', () => {
    const r = replayer.decide(bigRefunds, { ctx: callCtx(), tool: refund, args: { amount: 0 }, history: [], now: NOW, unknownArgs: ['amount'], unknownPrincipal: true });
    expect(r).toMatchObject({ answer: 'uncertain', reasons: ['args'] });
    const s = set('@id("finance-only")\nforbid (principal, action == Action::"create_refund", resource) unless { principal in Group::"finance" };');
    expect(replayer.decide(s, { ctx: user([]), tool: refund, args: { amount: 0 }, history: [], now: NOW, unknownArgs: ['amount'], unknownPrincipal: true })).toMatchObject({ answer: 'uncertain', reasons: ['principal'] });
  });

  it('groups recorded as unknown: decided as the engine did (denied when the answer depends on them)', () => {
    const s = set('@id("finance-only")\nforbid (principal, action == Action::"create_refund", resource) unless { principal in Group::"finance" };');
    const unknownGroups = callCtx({ principal: { type: 'user', userId: 'u1', oauthTokenId: 't', oauthClientId: 'c', scopes: [], familyId: 'f', name: 'Ann', groups: [], claims: {}, groupsUnknown: true } });
    const call = { ctx: unknownGroups, tool: refund, args: {}, history: [], now: NOW };
    const r = replayer.decide(s, call);
    expect(r).toMatchObject({ answer: 'deny', policies: ['env:finance-only'] });
    expect(new CedarEngine().decide('t', s, call).kind).toBe('deny');
    // a call the group policy doesn't touch is allowed as before
    expect(replayer.decide(s, { ...call, tool: getFile, args: { owner: 'a', repo: 'b', path: 'x' } }).answer).toBe('allow');
  });

  it('a redacted path argument makes the raw-URL check and shorthand regexes unknown', () => {
    const s = set('', [{ name: 'no-secrets', deny: { tools: ['get_file'], when: { argMatches: { path: '^secrets/' } } } }]);
    const known = replayer.decide(s, { ctx: callCtx(), tool: getFile, args: { owner: 'a', repo: 'b', path: 'secrets/x' }, history: [], now: NOW });
    expect(known).toMatchObject({ answer: 'deny', policies: ['env:no-secrets'] });
    const unknown = replayer.decide(s, { ctx: callCtx(), tool: getFile, args: { owner: 'a', repo: 'b', path: '[REDACTED:jwt]' }, history: [], now: NOW, unknownArgs: ['path'] });
    expect(unknown.answer).toBe('uncertain');
    expect(unknown.policies).toEqual(expect.arrayContaining(['env:no-secrets']));
  });

  it('the data-flow history is part of the request', () => {
    const s = set('', [{ name: 'no-exfil', deny: { sequence: { first: { tags: ['read-sensitive'] }, then: { tags: ['payments'] }, within: 'task' } } }]);
    expect(replayer.decide(s, { ctx: callCtx(), tool: refund, args: {}, history: [], now: NOW }).answer).toBe('allow');
    expect(replayer.decide(s, { ctx: callCtx(), tool: refund, args: {}, history: [{ tool: 'get_file', tags: ['read-sensitive'], ok: true }], now: NOW })).toMatchObject({ answer: 'deny', policies: ['env:no-exfil'] });
  });

  it('a policy that errors is an error answer (the engine denies it, fail closed)', () => {
    const s = set('@id("bad")\nforbid (principal, action, resource) when { context.args.amount > decimal("1.0") };');
    const r = replayer.decide(s, { ctx: callCtx(), tool: getFile, args: {}, history: [], now: NOW });
    expect(r.answer).toBe('error');
    expect(r.errors.join(' ')).toContain('env:bad');
  });
});
