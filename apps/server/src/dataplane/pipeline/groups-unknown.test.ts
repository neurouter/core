import { describe, expect, it } from 'vitest';
import { NR_GROUPS_UNKNOWN } from '@neurouter/shared/policy';
import { callCtx, input, tool } from '../../test/fakes/policy.js';
import { PolicyReplayer } from '../../policy-replay.js';
import { CedarEngine, policyMarks, PolicyEvaluator, type EngineSet, type PolicyOutcome } from './cedar.js';
import type { PolicyCallContext } from './cedar-request.js';
import { assignments, groupIndexOf, MAX_ENUMERATED_GROUPS } from './groups-unknown.js';
import { approvalPrecheck, PolicyMarksCache } from './policy-marks.js';

/**
 * A principal whose IdP groups are unknown (docs/groups-and-claims.md): unknown groups change only the decisions of
 * policies that name a group. The oracle knows the groups: it decides the call once per assignment of the named groups;
 * the same decision everywhere is the answer, otherwise the call is denied citing a group policy.
 */

const NOW = new Date('2026-12-16T10:00:00Z');
const engine = new CedarEngine();
const replayer = new PolicyReplayer(engine.host);
const layered = (cedar: string, defaultEffect: 'allow' | 'deny' = 'allow'): EngineSet => replayer.layeredSet({ org: null, env: { shorthand: [], cedar }, defaultEffect });

const schema = { type: 'object', properties: { amount: { type: 'number' } } };
const listProducts = tool('list_products', {});
const createRefund = tool('create_refund', { write: true, inputSchema: schema });
const createCustomer = tool('create_customer', { write: true });

type Account = { role?: 'owner' | 'admin' | 'viewer'; emailDomain?: string };
const owner = (groups: string[], unknown: boolean) => ({ groups, claims: {}, ...(unknown ? { groupsUnknown: true as const, unknownReason: 'groups unknown: no IdP sign-in recorded' } : {}) });
const apiKey = (groups: string[], unknown: boolean, account: Account = { role: 'admin', emailDomain: 'example.test' }): PolicyCallContext =>
  callCtx({ principal: { type: 'api_key', userId: 'u1', apiKeyId: 'k1', scopes: ['tools:read', 'tools:write'], profile: null, purpose: 'user', name: 'key', rateLimit: null, owner: owner(groups, unknown), account } });
const user = (groups: string[], unknown: boolean, account: Account = { role: 'admin' }, claims: Record<string, string> = {}): PolicyCallContext =>
  callCtx({ principal: { type: 'user', userId: 'u1', oauthTokenId: 't', oauthClientId: 'c', scopes: ['tools:read', 'tools:write'], familyId: 'f', name: 'U', account, ...owner(groups, unknown), claims } });

/* ------------------------------------------------------------------ the live combination (B1) */

const GROUP_POLICY =
  '@id("big-refunds-finance") forbid (principal, action == Action::"create_refund", resource)\n' +
  '  when { context.args has amount && context.args.amount.greaterThan(decimal("200.0")) }\n' +
  '  unless { principal is ApiKey && principal.owner in Group::"microsoft:finance" };';
const TYPE_SCOPED = '@id("is-apikey-scope") forbid (principal is ApiKey, action == Action::"create_customer", resource);';

describe('B1: unknown groups deny only what depends on them', () => {
  const set = layered(`${GROUP_POLICY}\n${TYPE_SCOPED}`);
  const unknown = apiKey([], true);

  it('allows calls no group policy governs (list_products, a small refund)', () => {
    expect(engine.decide('b1', set, input(listProducts, {}, [], NOW, unknown))).toMatchObject({ kind: 'allow' });
    expect(engine.decide('b1', set, input(createRefund, { amount: 50 }, [], NOW, unknown))).toMatchObject({ kind: 'allow' });
  });

  it('still denies, with the reason and the group policy, a call whose answer depends on the groups', () => {
    const out = engine.decide('b1', set, input(createRefund, { amount: 300 }, [], NOW, unknown));
    expect(out).toMatchObject({ kind: 'deny', policy: 'env:big-refunds-finance', groupsUnknown: expect.stringMatching(/no IdP sign-in/) });
    // known groups decide it
    expect(engine.decide('b1', set, input(createRefund, { amount: 300 }, [], NOW, apiKey(['microsoft:finance'], false)))).toMatchObject({ kind: 'allow' });
    expect(engine.decide('b1', set, input(createRefund, { amount: 300 }, [], NOW, apiKey([], false)))).toMatchObject({ kind: 'deny', policy: 'env:big-refunds-finance' });
  });

  it('a type-scoped policy decides as if the groups were known: its own message, no groups-unknown reason', () => {
    const out = engine.decide('b1', set, input(createCustomer, {}, [], NOW, unknown));
    expect(out).toMatchObject({ kind: 'deny', policy: 'env:is-apikey-scope' });
    expect((out as { groupsUnknown?: string }).groupsUnknown).toBeUndefined();
  });

  it('the bisect variants: the principal test in `when`, or no group policy, behave the same', () => {
    const inWhen = layered(`${GROUP_POLICY}\n@id("is-apikey-when") forbid (principal, action == Action::"create_customer", resource) when { principal is ApiKey };`);
    const noGroup = layered(TYPE_SCOPED);
    for (const s of [inWhen, noGroup]) {
      expect(engine.decide('b1v', s, input(listProducts, {}, [], NOW, unknown))).toMatchObject({ kind: 'allow' });
      expect(engine.decide('b1v', s, input(createRefund, { amount: 50 }, [], NOW, unknown))).toMatchObject({ kind: 'allow' });
    }
  });

  it('known account attributes still count (role, email domain) when the groups are unknown', () => {
    const s = layered(`${GROUP_POLICY}\n@id("viewers-read-only") forbid (principal, action == Action::"create_refund", resource) when { principal is ApiKey && principal.owner has role && principal.owner.role == "viewer" };`);
    expect(engine.decide('b1r', s, input(createRefund, { amount: 50 }, [], NOW, apiKey([], true, { role: 'admin' })))).toMatchObject({ kind: 'allow' });
    expect(engine.decide('b1r', s, input(createRefund, { amount: 50 }, [], NOW, apiKey([], true, { role: 'viewer' })))).toMatchObject({ kind: 'deny', policy: 'env:viewers-read-only' });
    // a non-group forbid that holds under every assignment is cited, not the groups
    const out = engine.decide('b1r', s, input(createRefund, { amount: 300 }, [], NOW, apiKey([], true, { role: 'viewer' })));
    expect(out).toMatchObject({ kind: 'deny', policy: 'env:viewers-read-only' });
    expect((out as { groupsUnknown?: string }).groupsUnknown).toBeUndefined();
  });

  it('discovery marks: only the group-governed tool is marked as depending on the call', () => {
    const marks = policyMarks(new PolicyEvaluator({ engine }), new PolicyMarksCache(), { ctx: unknown, rules: [], tools: [listProducts, createRefund, createCustomer], buildHash: 'b', native: set });
    expect(Object.fromEntries(marks)).toEqual({ create_refund: { status: 'restricted', reason: 'May be blocked by policy: env:big-refunds-finance' }, create_customer: { status: 'forbidden', reason: 'env:is-apikey-scope' } });
  });

  it('the approval pre-check of a script write is not forbidden by an unrelated policy', () => {
    const s = layered(`${GROUP_POLICY}\n${TYPE_SCOPED}\n@id("refund-approval") @approval("role:admin") forbid (principal, action == Action::"create_refund", resource);`);
    const hard = layered(`${GROUP_POLICY}\n${TYPE_SCOPED}`);
    expect(approvalPrecheck(engine.host.cedar, s, hard, unknown, createRefund)).toEqual({ outcome: 'approval', policies: ['env:refund-approval'] });
    expect(approvalPrecheck(engine.host.cedar, s, hard, unknown, createCustomer)).toMatchObject({ outcome: 'forbid', policy: 'env:is-apikey-scope' });
  });

  it('the simulator replays such calls as the engine decided them', () => {
    expect(replayer.decide(set, { ctx: unknown, tool: listProducts, args: {}, history: [], now: NOW })).toMatchObject({ answer: 'allow' });
    expect(replayer.decide(set, { ctx: unknown, tool: createRefund, args: { amount: 50 }, history: [], now: NOW })).toMatchObject({ answer: 'allow' });
    expect(replayer.decide(set, { ctx: unknown, tool: createRefund, args: { amount: 300 }, history: [], now: NOW })).toMatchObject({ answer: 'deny', policies: ['env:big-refunds-finance'] });
    expect(replayer.decide(set, { ctx: unknown, tool: createCustomer, args: {}, history: [], now: NOW })).toMatchObject({ answer: 'deny', policies: ['env:is-apikey-scope'] });
    // the amount was not recorded exactly: depends on it, so uncertain (never a guess)
    expect(replayer.decide(set, { ctx: unknown, tool: createRefund, args: { amount: 0 }, history: [], now: NOW, unknownArgs: ['amount'] })).toMatchObject({ answer: 'uncertain' });
  });
});

/* ------------------------------------------------------------------ property test against the oracle */

/** A small deterministic PRNG (mulberry32), so a failing case reproduces from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOOLS = [listProducts, createRefund, createCustomer];

function randomSet(r: () => number, groupPool: readonly string[]): { text: string; defaultEffect: 'allow' | 'deny' } {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const g = () => `Group::"${pick(groupPool)}"`;
  const member = () => pick([`principal in ${g()}`, `(principal has owner && principal.owner in ${g()})`, `(principal is ApiKey && principal.owner in ${g()})`]);
  const conds = [
    () => '',
    () => `when { ${member()} }`,
    () => `unless { ${member()} }`,
    () => `when { ${member()} && !(${member()}) }`,
    () => `when { ${member()} || ${member()} }`,
    () => 'when { context.args has amount && context.args.amount.greaterThan(decimal("200.0")) }',
    () => `when { context.args has amount && context.args.amount.greaterThan(decimal("200.0")) } unless { ${member()} }`,
    () => 'when { principal has role && principal.role == "viewer" }',
    () => 'when { principal has owner && principal.owner has role && principal.owner.role == "viewer" }',
    () => 'when { principal has claims && principal.claims has region && principal.claims.region == "emea" }',
  ];
  const principals = ['principal', 'principal', 'principal is ApiKey', 'principal is User', () => `principal in ${g()}`, () => `principal is User in ${g()}`];
  const actions = ['action', 'action == Action::"list_products"', 'action == Action::"create_refund"', 'action == Action::"create_customer"', 'action in Action::"tools/call"', 'action in [Action::"create_refund", Action::"create_customer"]'];
  const n = 1 + Math.floor(r() * 4);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const effect = r() < 0.7 ? 'forbid' : 'permit';
    const approval = effect === 'forbid' && r() < 0.2 ? '@approval("role:admin") ' : '';
    const p = pick(principals);
    out.push(`@id("p${i}") ${approval}${effect} (${typeof p === 'function' ? p() : p}, ${pick(actions)}, resource) ${pick(conds)()};`);
  }
  return { text: out.join('\n'), defaultEffect: r() < 0.3 ? 'deny' : 'allow' };
}

function randomPrincipal(r: () => number, groupsUnknown: boolean, groups: string[]): PolicyCallContext {
  const role = (['owner', 'admin', 'viewer'] as const)[Math.floor(r() * 3)]!;
  return r() < 0.5 ? apiKey(groups, groupsUnknown, { role }) : user(groups, groupsUnknown, { role }, r() < 0.5 ? { region: 'emea' } : {});
}

/** The oracle: the call decided with known groups, once per assignment of the groups the set names. */
function oracle(set: EngineSet, ctxOf: (groups: string[]) => PolicyCallContext, t: ReturnType<typeof tool>, args: Record<string, unknown>): { decision: PolicyOutcome['kind'] | 'depends'; outcomes: PolicyOutcome[] } {
  const named = [...new Set([...groupIndexOf(engine.host.cedar, set).byPolicy.values()].flat())].sort();
  const outcomes = assignments(named).map((g) => engine.decide('oracle', set, input(t, args, [], NOW, ctxOf(g))));
  const kinds = new Set(outcomes.map((o) => o.kind));
  return { decision: kinds.size === 1 ? outcomes[0]!.kind : 'depends', outcomes };
}

describe('groups unknown matches the oracle that knows the groups (property)', () => {
  it('on random sets naming up to 3 groups: same decision; a group-dependent answer is denied citing a group policy', () => {
    let checked = 0;
    let depends = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed);
      const { text, defaultEffect } = randomSet(r, ['a', 'b', 'c']);
      const set = layered(text, defaultEffect);
      if (!set.needs.groups) continue;
      const ix = groupIndexOf(engine.host.cedar, set);
      const pr = r();
      const ctxOf = (groups: string[]) => randomPrincipal(rng(Math.floor(pr * 1e9)), false, groups);
      const unknownCtx = randomPrincipal(rng(Math.floor(pr * 1e9)), true, []);
      for (const t of TOOLS) {
        const args = t === createRefund ? { amount: r() < 0.5 ? 50 : 300 } : {};
        const got = engine.decide(`p${seed}`, set, input(t, args, [], NOW, unknownCtx));
        const want = oracle(set, ctxOf, t, args);
        const label = `seed ${seed} ${t.name}\n${text}\n(default ${defaultEffect})`;
        if (want.outcomes.some((o) => o.kind === 'error')) {
          expect(got.kind, label).toBe('error');
          continue;
        }
        expect(got.kind, label).not.toBe('error');
        if (want.decision === 'depends') {
          depends++;
          expect(got.kind, label).toBe('deny');
          const g = got as Extract<PolicyOutcome, { kind: 'deny' }>;
          expect(g.groupsUnknown, label).toBeDefined();
          expect(g.policy === NR_GROUPS_UNKNOWN || ix.byPolicy.has(g.policy), label).toBe(true);
        } else {
          expect(got.kind, label).toBe(want.decision);
          // a decision every assignment shares: the replay agrees (approvals replay as denies)
          const rep = replayer.decide(set, { ctx: unknownCtx, tool: t, args, history: [], now: NOW });
          expect(rep.answer, label).toBe(want.decision === 'allow' ? 'allow' : 'deny');
        }
        if (want.decision === 'depends') expect(replayer.decide(set, { ctx: unknownCtx, tool: t, args, history: [], now: NOW }).answer, label).toBe('deny');
        checked++;
      }
    }
    // the generator exercises both kinds of case
    expect(checked).toBeGreaterThan(300);
    expect(depends).toBeGreaterThan(20);
  }, 60_000);

  it(`above ${MAX_ENUMERATED_GROUPS} named groups the conservative split never allows what the oracle denies`, () => {
    const pool = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    // permits naming every group on every action, so the enumeration is skipped (and they change no decision: the
    // random policies' permits, or the default, decide whether anything is permitted)
    const padding = pool.map((g, i) => `@id("pad${i}") permit (principal, action, resource) when { principal in Group::"${g}" && principal in Group::"never-${g}" };`).join('\n');
    let allowed = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 7919);
      const { text, defaultEffect } = randomSet(r, ['a', 'b']);
      const set = layered(`${padding}\n${text}`, defaultEffect);
      const pr = r();
      const unknownCtx = randomPrincipal(rng(Math.floor(pr * 1e9)), true, []);
      // the oracle over the two groups the random policies use (the padding never applies)
      const small = layered(text, defaultEffect);
      for (const t of TOOLS) {
        const args = t === createRefund ? { amount: r() < 0.5 ? 50 : 300 } : {};
        const got = engine.decide(`s${seed}`, set, input(t, args, [], NOW, unknownCtx));
        const want = small.needs.groups ? oracle(small, (g) => randomPrincipal(rng(Math.floor(pr * 1e9)), false, g), t, args).decision : engine.decide('s-known', small, input(t, args, [], NOW, randomPrincipal(rng(Math.floor(pr * 1e9)), false, []))).kind;
        const label = `seed ${seed} ${t.name}\n${text}`;
        expect(got.kind, label).not.toBe('error');
        if (got.kind === 'allow') {
          allowed++;
          expect(want, label).toBe('allow');
        }
        if (want !== 'allow' && want !== 'depends') expect(['deny', 'approval'], label).toContain(got.kind);
      }
    }
    expect(allowed).toBeGreaterThan(50);
  }, 60_000);
});
