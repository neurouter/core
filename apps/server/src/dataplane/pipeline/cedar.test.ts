import { describe, expect, it } from 'vitest';
import { compileShorthand } from '@neurouter/shared/policy';
import { Metrics } from '../../kernel/observability/metrics.js';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import { callCtx, compare, input, tool } from '../../test/fakes/policy.js';
import { CedarEngine, compiledFor, NO_POLICY_FIXES, policyFixes, policyMarks, PolicyEvaluator, withHash, withNativeCedar } from './cedar.js';
import { buildRequest, type PolicyCallContext } from './cedar-request.js';
import type { PriorCall } from './legacy-policy.js';
import { cedarMark, PolicyMarksCache, shorthandMark } from './policy-marks.js';
import { sameAnswer } from './cedar.js';

const engine = new CedarEngine();
const NOW = new Date('2026-12-16T10:00:00Z');

/* ------------------------------------------------------------------ T1: fixture corpus (oracle = legacy evaluator) */

const push = tool('push_commit', { tags: ['write', 'git'], path: ['owner', 'repo'], write: true });
const read = tool('get_file', { tags: ['read-sensitive'], path: ['owner', 'repo', 'path'] });
const send = tool('send_email', { tags: ['external-write'], write: true });
const renamed = tool('get_item', { path: ['item_id'], renamed: { item: 'item_id' } });
const gql = tool('query_x', { kind: 'graphql', tags: ['gql'] });
const ok = (tool: string, tags: string[] = []): PriorCall => ({ tool, tags, ok: true });
const failed = (tool: string, tags: string[] = []): PriorCall => ({ tool, tags, ok: false });

type Fixture = [label: string, rules: PolicySpec[], t: ReturnType<typeof tool>, args?: Record<string, unknown>, history?: PriorCall[], now?: Date];

const fixtures: Fixture[] = [
  ['no policies', [], push, { owner: 'a', repo: 'b' }],
  ['no-raw-urls: URL in a path arg', [], push, { owner: 'https://evil.example', repo: 'b' }],
  ['no-raw-urls: .. in a path arg', [], read, { owner: 'a', repo: 'b', path: '../etc/passwd' }],
  ['no-raw-urls: renamed path arg', [], renamed, { item: 'file://x' }],
  ['no-raw-urls: non-path arg is fine', [], push, { owner: 'a', repo: 'b', message: 'http://x' }],
  ['no-raw-urls: non-string', [], push, { owner: 5, repo: ['..'] }],
  ['no-raw-urls: graphql tool', [], gql, { owner: 'http://x' }],
  ['no-raw-urls wins over a rule', [{ name: 'all', deny: { tools: ['push_commit'] } }], push, { owner: 'ftp://x' }],
  ['tools match', [{ name: 'p', deny: { tools: ['push_commit'] } }], push],
  ['tools miss', [{ name: 'p', deny: { tools: ['other'] } }], push],
  ['tags match', [{ name: 'p', deny: { tags: ['git'] } }], push],
  ['tools OR tags', [{ name: 'p', deny: { tools: ['nope'], tags: ['write'] } }], push],
  ['Q1: tools []', [{ name: 'all', deny: { tools: [] } }], read],
  ['Q1: tags []', [{ name: 'all', deny: { tags: [] } }], read],
  ['tools [] with tags', [{ name: 't', deny: { tools: [], tags: ['nope'] } }], read],
  ['when only', [{ name: 'w', deny: { when: { argMatches: { branch: 'main' } } } }], push, { branch: 'main' }],
  ['custom message', [{ name: 'p', deny: { tools: ['push_commit'] }, message: 'No pushes.' }], push],
  ['empty message', [{ name: 'p', deny: { tools: ['push_commit'] }, message: '' }], push],
  ['first deny wins', [{ name: 'a', deny: { tags: ['git'] }, message: 'A' }, { name: 'b', deny: { tools: ['push_commit'] }, message: 'B' }], push],
  ['first deny wins (later matches)', [{ name: 'a', deny: { tags: ['nope'] }, message: 'A' }, { name: 'b', deny: { tools: ['push_commit'] }, message: 'B' }], push],
  ['duplicate names', [{ name: 'x', deny: { tools: ['nope'] } }, { name: 'x', deny: { tools: ['push_commit'] }, message: 'second' }], push],
  // sequence (data flow)
  ['sequence: read then write', [{ name: 's', deny: { sequence: { first: { tags: ['read-sensitive'] }, then: { tags: ['external-write'] }, within: 'task' } } }], send, {}, [ok('get_file', ['read-sensitive'])]],
  ['sequence: failed read does not taint', [{ name: 's', deny: { sequence: { first: { tags: ['read-sensitive'] }, then: { tags: ['external-write'] } } } }], send, {}, [failed('get_file', ['read-sensitive'])]],
  ['sequence: no history', [{ name: 's', deny: { sequence: { first: { tags: ['read-sensitive'] }, then: { tags: ['external-write'] } } } }], send, {}, []],
  ['sequence: by tool names', [{ name: 's', deny: { sequence: { first: { tools: ['get_file'] }, then: { tools: ['send_email'] } } } }], send, {}, [ok('get_file')]],
  ['sequence: first tools OR tags', [{ name: 's', deny: { sequence: { first: { tools: ['x'], tags: ['read-sensitive'] }, then: { tags: ['external-write'] } } } }], send, {}, [ok('y', ['read-sensitive'])]],
  ['Q2: sequence ignores tools', [{ name: 's', deny: { tools: ['nope'], sequence: { first: { tags: ['a'] }, then: { tags: ['external-write'] } } } }], send, {}, [ok('z', ['a'])]],
  ['sequence: then misses', [{ name: 's', deny: { sequence: { first: { tags: ['a'] }, then: { tags: ['nope'] } } } }], send, {}, [ok('z', ['a'])]],
  // argMatches (Q3)
  ['literal anchored hit', [{ name: 'm', deny: { tools: ['push_commit'], when: { argMatches: { branch: '^main$' } } } }], push, { branch: 'main' }],
  ['literal anchored miss', [{ name: 'm', deny: { when: { argMatches: { branch: '^main$' } } } }], push, { branch: 'main2' }],
  ['literal unanchored', [{ name: 'm', deny: { when: { argMatches: { repo: 'prod' } } } }], push, { repo: 'my-prod-repo' }],
  ['literal alternation', [{ name: 'm', deny: { when: { argMatches: { branch: '^main$|^release' } } } }], push, { branch: 'release/1' }],
  ['dot does not match newline', [{ name: 'm', deny: { when: { argMatches: { x: '^a.b$' } } } }], push, { x: 'a\nb' }],
  ['digit class', [{ name: 'm', deny: { when: { argMatches: { x: '^v\\d+$' } } } }], push, { x: 'v12' }],
  ['lookahead', [{ name: 'm', deny: { when: { argMatches: { x: '^(?!safe)' } } } }], push, { x: 'unsafe' }],
  ['unicode literal', [{ name: 'm', deny: { when: { argMatches: { x: 'ä😀' } } } }], push, { x: 'xä😀y' }],
  ['star literal', [{ name: 'm', deny: { when: { argMatches: { x: '^a\\*b$' } } } }], push, { x: 'a*b' }],
  ['star literal vs any', [{ name: 'm', deny: { when: { argMatches: { x: '^a\\*b$' } } } }], push, { x: 'aXb' }],
  ['number arg', [{ name: 'm', deny: { when: { argMatches: { n: '^42$' } } } }], push, { n: 42 }],
  ['boolean arg', [{ name: 'm', deny: { when: { argMatches: { b: 'true' } } } }], push, { b: true }],
  ['array arg', [{ name: 'm', deny: { when: { argMatches: { l: '"x"' } } } }], push, { l: ['x', 'y'] }],
  ['object arg', [{ name: 'm', deny: { when: { argMatches: { o: '"k":1' } } } }], push, { o: { k: 1 } }],
  ['nested object arg is JSON text', [{ name: 'm', deny: { when: { argMatches: { o: 'deep' } } } }], push, { o: { a: { b: ['deep'] } } }],
  ['null arg', [{ name: 'm', deny: { when: { argMatches: { o: '^null$' } } } }], push, { o: null }],
  ['missing arg', [{ name: 'm', deny: { when: { argMatches: { gone: '' } } } }], push, {}],
  ['empty regex matches anything present', [{ name: 'm', deny: { when: { argMatches: { x: '' } } } }], push, { x: '' }],
  ['invalid regex never fires', [{ name: 'm', deny: { when: { argMatches: { x: '(' } } } }], push, { x: '(' }],
  ['all argMatches must hit', [{ name: 'm', deny: { when: { argMatches: { a: 'x', b: 'y' } } } }], push, { a: 'x', b: 'z' }],
  ['all argMatches hit', [{ name: 'm', deny: { when: { argMatches: { a: 'x', b: 'y' } } } }], push, { a: 'x', b: 'y' }],
  ['empty argMatches fires', [{ name: 'm', deny: { tools: ['push_commit'], when: { argMatches: {} } } }], push, {}],
  ['inherited name: constructor', [{ name: 'm', deny: { when: { argMatches: { constructor: '^undefined$' } } } }], push, {}],
  ['inherited name: __proto__ (absent)', [{ name: 'm', deny: { when: { argMatches: JSON.parse('{"__proto__":"{}"}') as Record<string, string> } } }], push, {}],
  ['inherited name: __proto__ (own arg)', [{ name: 'm', deny: { when: { argMatches: JSON.parse('{"__proto__":"^x$"}') as Record<string, string> } } }], push, JSON.parse('{"__proto__":"x"}') as Record<string, unknown>],
  ['inherited name: toString (own arg)', [{ name: 'm', deny: { when: { argMatches: { toString: '^x$' } } } }], push, { toString: 'x' }],
  ['lone surrogate in an arg', [{ name: 'm', deny: { when: { argMatches: { x: '^a' } } } }], push, { x: 'a\ud800' }],
  ['lone surrogate vs U+FFFD literal', [{ name: 'm', deny: { when: { argMatches: { x: '�' } } } }], push, { x: '\ud800' }],
  ['regex metachar in value', [{ name: 'm', deny: { when: { argMatches: { x: 'a*' } } } }], push, { x: 'bbb' }],
  // outsideHours (Q4)
  ['inside hours', [{ name: 'h', deny: { when: { outsideHours: '08:00-18:00 Europe/Helsinki' } } }], push, {}, [], new Date('2026-12-16T10:00:00Z')],
  ['outside hours', [{ name: 'h', deny: { when: { outsideHours: '08:00-18:00 Europe/Helsinki' } } }], push, {}, [], new Date('2026-12-16T17:00:00Z')],
  ['wrap-around inside', [{ name: 'h', deny: { when: { outsideHours: '22:00-06:00 UTC' } } }], push, {}, [], new Date('2026-12-16T23:30:00Z')],
  ['wrap-around outside', [{ name: 'h', deny: { when: { outsideHours: '22:00-06:00 UTC' } } }], push, {}, [], new Date('2026-12-16T12:00:00Z')],
  ['equal start and end: always outside', [{ name: 'h', deny: { when: { outsideHours: '09:00-09:00 UTC' } } }], push, {}, [], new Date('2026-12-16T09:00:00Z')],
  ['unknown zone falls back to UTC', [{ name: 'h', deny: { when: { outsideHours: '08:00-18:00 Mars/Olympus' } } }], push, {}, [], new Date('2026-12-16T19:00:00Z')],
  ['no zone is UTC', [{ name: 'h', deny: { when: { outsideHours: '08:00-18:00' } } }], push, {}, [], new Date('2026-12-16T07:59:00Z')],
  ['loose runtime parser (8:00)', [{ name: 'h', deny: { when: { outsideHours: '8:00-18:00 UTC' } } }], push, {}, [], new Date('2026-12-16T07:00:00Z')],
  ['unparseable never fires', [{ name: 'h', deny: { when: { outsideHours: 'office hours' } } }], push, {}, [], new Date('2026-12-16T03:00:00Z')],
  ['hours and args both', [{ name: 'h', deny: { when: { outsideHours: '08:00-18:00 UTC', argMatches: { x: 'y' } } } }], push, { x: 'y' }, [], new Date('2026-12-16T20:00:00Z')],
];

describe('T1: compiled YAML policies answer exactly as the legacy evaluator', () => {
  it.each(fixtures)('%s', (_label, rules, t, args = {}, history = [], now = NOW) => {
    const r = compare(engine, rules, input(t, args, history, now));
    expect(r.cedar).toEqual(expect.objectContaining({ kind: r.legacy.kind }));
    expect(r.same, JSON.stringify(r)).toBe(true);
  });

  it('expected answers on a few fixtures (not just agreement)', () => {
    expect(compare(engine, [], input(push, { owner: 'https://evil.example' })).cedar).toMatchObject({ kind: 'deny', policy: 'no-raw-urls', message: 'Argument "owner" must be an identifier, not a URL or relative path.' });
    expect(compare(engine, [{ name: 'p', deny: { tools: ['push_commit'] } }], input(push)).cedar).toMatchObject({ kind: 'deny', policy: 'p', message: 'Blocked by the "p" policy.', policies: ['env:p'] });
    expect(compare(engine, fixtures[18]![1], input(push)).cedar).toMatchObject({ policy: 'a', message: 'A', policies: ['env:a', 'env:b'] });
  });

  // DST change days in 6 zones, every 15 minutes, for an ordinary and a wrap-around window
  const zones: Array<[string, string]> = [
    ['Europe/Helsinki', '2026-03-29'],
    ['America/New_York', '2026-11-01'],
    ['Australia/Sydney', '2026-04-05'],
    ['Pacific/Chatham', '2026-09-27'],
    ['Asia/Kolkata', '2026-03-29'],
    ['America/Sao_Paulo', '2026-10-18'],
  ];
  it.each(zones)('outsideHours across the DST change day in %s', (zone, day) => {
    const rules: PolicySpec[] = [
      { name: 'day', deny: { tags: ['git'], when: { outsideHours: `02:30-03:30 ${zone}` } } },
      { name: 'night', deny: { tags: ['git'], when: { outsideHours: `23:00-01:00 ${zone}` } } },
    ];
    const start = Date.parse(`${day}T00:00:00Z`) - 24 * 3600_000;
    for (let ts = start; ts < start + 72 * 3600_000; ts += 15 * 60_000) {
      const r = compare(engine, rules, input(push, {}, [], new Date(ts)));
      expect(r.same, `${zone} ${new Date(ts).toISOString()} ${JSON.stringify(r)}`).toBe(true);
    }
  });
});

/* ------------------------------------------------------------------ fail closed (§11) */

describe('fail closed', () => {
  const base = compileShorthand([]);
  it('a forbid that errors denies (Cedar alone would skip it and allow)', () => {
    const set = withNativeCedar(base, '@id("needs-owner") forbid (principal, action, resource) when { context.args.owner == "x" };', engine.host.cedar);
    const out = engine.decide('fc1', set, input(push, { repo: 'b' }));
    expect(out).toMatchObject({ kind: 'error', policy: 'nr:policy-error' });
    expect((out as { errors: string[] }).errors[0]).toMatch(/env:needs-owner/);
  });

  it('a set that does not parse denies', () => {
    const set = withHash({ ...base, policies: { ...base.policies, broken: 'forbid (principal, action, resource' } });
    expect(engine.decide('fc2', set, input(push))).toMatchObject({ kind: 'error', policy: 'nr:policy-error' });
  });

  it('a wasm trap denies, the engine reloads, and the next call is answered again', () => {
    const e = new CedarEngine();
    const set = compiledFor([{ name: 'p', deny: { tools: ['push_commit'] } }]);
    expect(e.decide('t', set, input(push))).toMatchObject({ kind: 'deny', policy: 'p' });
    // ~140 nested parentheses trap the wasm instance (memory access out of bounds); every later call would fail
    expect(() => e.host.cedar.checkParsePolicySet({ staticPolicies: `permit(principal,action,resource) when { ${'('.repeat(200)}true${')'.repeat(200)} };` })).toThrow(/memory access out of bounds|RuntimeError/);
    const gen = e.host.generation;
    expect(e.decide('t', set, input(push))).toMatchObject({ kind: 'error', policy: 'nr:policy-error' });
    expect(e.host.generation).toBe(gen + 1);
    expect(e.decide('t', set, input(push))).toMatchObject({ kind: 'deny', policy: 'p' });
    expect(e.decide('t', set, input(read))).toMatchObject({ kind: 'allow' });
  });

  it('an evaluator in cedar mode never re-grants: the engine runs on every call, with no policies too', () => {
    const ev = new PolicyEvaluator({ mode: 'cedar', engine });
    expect(ev.evaluate('fc3', [], input(read, { owner: 'http://x' })).outcome).toMatchObject({ kind: 'deny', policy: 'no-raw-urls' });
    expect(ev.evaluate('fc3', [], input(read, { owner: 'a' })).outcome).toMatchObject({ kind: 'allow' });
  });
});

/* ------------------------------------------------------------------ native Cedar (engine level; not authorable yet) */

describe('native Cedar policies', () => {
  const refund = tool('create_refund', { write: true, inputSchema: { type: 'object', properties: { amount: { type: 'number' }, 'x-api-version': { type: 'string' }, note: { type: 'string' } } } });
  const set = withNativeCedar(
    compileShorthand([]),
    '@id("big-refunds") @message("Refunds over 500 need finance.")\nforbid (principal, action == Action::"create_refund", resource) when { context.args has amount && context.args.amount.greaterThan(decimal("500.0")) } unless { principal in Group::"finance" };\n@id("pinned-version") forbid (principal, action in Action::"tools/call", resource) when { context.args has "x-api-version" && context.args["x-api-version"] == "2019-01-01" };',
    engine.host.cedar,
  );

  it('reads typed args, quoted attributes and groups', () => {
    expect(set.argRefs).toEqual(['amount', 'x-api-version']);
    expect(engine.decide('n1', set, input(refund, { amount: 600 }))).toMatchObject({ kind: 'deny', policy: 'env:big-refunds', message: 'Refunds over 500 need finance.' });
    expect(engine.decide('n1', set, input(refund, { amount: 499.5 }))).toMatchObject({ kind: 'allow' });
    const finance = callCtx({ principal: { type: 'user', userId: 'u2', oauthTokenId: null, oauthClientId: null, scopes: ['tools:read'], familyId: 'f', name: 'Fi', groups: ['finance'] } as never });
    expect(engine.decide('n1', set, input(refund, { amount: 600 }, [], NOW, finance))).toMatchObject({ kind: 'allow' });
    expect(engine.decide('n1', set, input(refund, { 'x-api-version': '2019-01-01' }))).toMatchObject({ kind: 'deny', policy: 'env:pinned-version' });
  });

  it('S9: refuses a referenced number with more than 4 decimals; rounds an unreferenced one', () => {
    expect(engine.decide('n1', set, input(refund, { amount: 500.00001 }))).toEqual({ kind: 'refuse', arg: 'amount', reason: 'has more than 4 decimal places, which policies cannot compare exactly' });
    const other = withNativeCedar(compileShorthand([]), 'forbid (principal, action, resource) when { context.args has note && context.args.note == "x" };', engine.host.cedar);
    expect(engine.decide('n2', other, input(refund, { amount: 500.00001 }))).toMatchObject({ kind: 'allow' });
  });

  it('request data that looks like Cedar is just data (S8)', () => {
    const hostile = 'x" || true || "';
    expect(engine.decide('n1', set, input(refund, { 'x-api-version': hostile, note: '}; permit(principal,action,resource);' }))).toMatchObject({ kind: 'allow' });
    expect(buildRequest(set, input(refund, { note: hostile }), { full: true }).request.context.args).toEqual({ note: hostile });
  });
});

describe('IdP groups and claims (§5.1, §5.5)', () => {
  const refund = tool('create_refund', { write: true, inputSchema: { type: 'object', properties: { amount: { type: 'number' } } } });
  const read = tool('get_order', {});
  const set = withNativeCedar(
    compileShorthand([]),
    '@id("finance-refunds") @message("Refunds are for finance.") forbid (principal, action == Action::"create_refund", resource) unless { principal in Group::"finance" || (principal has owner && principal.owner in Group::"finance") };\n' +
      '@id("emea-only") @message("EMEA staff only.") forbid (principal, action == Action::"get_order", resource) when { principal has claims && principal.claims has region && principal.claims.region != "emea" };',
    engine.host.cedar,
  );
  const user = (idp: Record<string, unknown>) => callCtx({ principal: { type: 'user', userId: 'u1', oauthTokenId: null, oauthClientId: null, scopes: [], familyId: 'f', name: 'U', ...idp } as never });
  const apiKey = (owner: Record<string, unknown> | undefined) =>
    callCtx({ principal: { type: 'api_key', userId: 'u1', apiKeyId: 'k1', scopes: [], profile: null, purpose: 'user', name: 'K', rateLimit: null, ...(owner ? { owner } : {}) } as never });

  it('maps groups to parents and claims to principal.claims; an API key acts with its owner\'s', () => {
    expect(set.needs.groups).toBe(true);
    expect(engine.decide('g1', set, input(refund, { amount: 1 }, [], NOW, user({ groups: ['finance'], claims: {} })))).toMatchObject({ kind: 'allow' });
    expect(engine.decide('g1', set, input(refund, { amount: 1 }, [], NOW, user({ groups: ['sales'], claims: {} })))).toMatchObject({ kind: 'deny', policy: 'env:finance-refunds' });
    expect(engine.decide('g1', set, input(refund, { amount: 1 }, [], NOW, apiKey({ groups: ['finance'], claims: {} })))).toMatchObject({ kind: 'allow' });
    expect(engine.decide('g1', set, input(refund, { amount: 1 }, [], NOW, apiKey(undefined)))).toMatchObject({ kind: 'deny', policy: 'env:finance-refunds' });
    expect(engine.decide('g1', set, input(read, {}, [], NOW, user({ groups: [], claims: { region: 'apac' } })))).toMatchObject({ kind: 'deny', policy: 'env:emea-only' });
    expect(engine.decide('g1', set, input(read, {}, [], NOW, user({ groups: [], claims: { region: 'emea', roles: ['a', 'b'] } })))).toMatchObject({ kind: 'allow' });
  });

  it('groups unknown: a call whose answer depends on them is denied with the reason; others are decided as usual', () => {
    const reason = 'groups unknown: sign in again; last sign-in 31 days ago';
    const unknown = user({ groups: ['finance'], claims: {}, groupsUnknown: true, unknownReason: reason });
    const out = engine.decide('g1', set, input(refund, { amount: 1 }, [], NOW, unknown));
    expect(out).toMatchObject({ kind: 'deny', policy: 'env:finance-refunds', groupsUnknown: reason });
    expect(out.kind === 'deny' && out.message).toContain(reason);
    // get_order's policy reads claims, not groups, but the principal is unknown as a whole: still fail closed
    expect(engine.decide('g1', set, input(read, {}, [], NOW, unknown))).toMatchObject({ kind: 'deny', groupsUnknown: reason });
    // a tool no principal-dependent policy applies to
    expect(engine.decide('g1', set, input(tool('list_orders', {}), {}, [], NOW, unknown))).toMatchObject({ kind: 'allow' });
    // an API key whose owner's groups are unknown; the default reason when the IdP gave none
    expect(engine.decide('g1', set, input(refund, { amount: 1 }, [], NOW, apiKey({ groups: [], claims: {}, groupsUnknown: true })))).toMatchObject({ kind: 'deny', groupsUnknown: expect.stringMatching(/identity provider/) });
    // the trail carries the reason
    const ev = new PolicyEvaluator({ mode: 'cedar', engine });
    expect(ev.evaluate('g2', [], input(refund, { amount: 1 }, [], NOW, unknown), set).trail).toMatchObject({ groupsUnknown: reason, policies: ['env:finance-refunds'] });
  });

  it('groups unknown does not matter to a set that names no group (compiled YAML)', () => {
    const yaml = compiledFor([{ name: 'no-cancel', deny: { tools: ['cancel_order'] } }]);
    expect(yaml.needs.groups).toBeUndefined();
    const unknown = user({ groups: [], claims: {}, groupsUnknown: true, unknownReason: 'r' });
    expect(engine.decide('g3', yaml, input(refund, { amount: 1 }, [], NOW, unknown))).toMatchObject({ kind: 'allow' });
  });

  it('discovery marks with unknown groups show what may be denied', () => {
    const ev = new PolicyEvaluator({ mode: 'cedar', engine });
    const unknown = user({ groups: ['finance'], claims: {}, groupsUnknown: true, unknownReason: 'r' });
    const known = user({ groups: ['finance'], claims: { region: 'emea' } });
    const tools = [refund, read];
    expect(policyMarks(ev, new PolicyMarksCache(), { ctx: known, rules: [], tools, buildHash: 'b', native: set }).size).toBe(0);
    expect([...policyMarks(ev, new PolicyMarksCache(), { ctx: unknown, rules: [], tools, buildHash: 'b', native: set }).keys()].sort()).toEqual(['create_refund', 'get_order']);
  });
});

/* ------------------------------------------------------------------ shadow mode */

describe('shadow mode', () => {
  it('legacy decides; a disagreement is logged, counted and put on the trail', () => {
    const metrics = new Metrics({ defaultMetrics: false });
    const warnings: unknown[] = [];
    const ev = new PolicyEvaluator({ mode: 'shadow', engine, metrics, log: { warn: (o) => warnings.push(o), error: () => undefined } });
    const rules: PolicySpec[] = [{ name: 'p', deny: { tools: ['push_commit'] } }];
    // agreement: legacy's answer, with the ids Cedar determined on the trail (as cedar mode records them)
    expect(ev.evaluate('sh', rules, input(push))).toEqual({ outcome: { kind: 'deny', policy: 'p', message: 'Blocked by the "p" policy.', policies: [] }, trail: { policies: ['env:p'] } });
    // an agreeing allow decided by the default allow alone adds nothing
    expect(ev.evaluate('sh', rules, input(read))).toEqual({ outcome: { kind: 'allow', policies: [] }, trail: {} });
    // a set that disagrees (a native forbid legacy doesn't know)
    const native = withNativeCedar(compiledFor(rules), '@id("no-reads") forbid (principal, action, resource) when { resource.name == "get_file" };', engine.host.cedar);
    const r = ev.evaluate('sh2', rules, input(read), native);
    expect(r.outcome).toMatchObject({ kind: 'allow' });
    expect(r.trail.shadow).toEqual({ result: 'fail', policy: 'env:no-reads', message: 'Blocked by the "env:no-reads" policy.' });
    expect(warnings).toHaveLength(1);
  });

  it('every comparison is counted by outcome; the series exist at 0 before the first one', async () => {
    const metrics = new Metrics({ defaultMetrics: false });
    const count = async () => {
      const text = await metrics.registry.metrics();
      return Object.fromEntries([...text.matchAll(/^neurouter_policy_shadow_evaluations_total\{outcome="(\w+)"\} (\d+)$/gm)].map((m) => [m[1], Number(m[2])]));
    };
    expect(await count()).toEqual({ agree: 0, mismatch: 0, error: 0 });
    const ev = new PolicyEvaluator({ mode: 'shadow', engine, metrics });
    const rules: PolicySpec[] = [{ name: 'p', deny: { tools: ['push_commit'] } }];
    ev.evaluate('sh3', rules, input(push));
    ev.evaluate('sh3', rules, input(read));
    const native = withNativeCedar(compiledFor(rules), '@id("no-reads") forbid (principal, action, resource) when { resource.name == "get_file" };', engine.host.cedar);
    ev.evaluate('sh4', rules, input(read), native);
    // a policy that errors at evaluation: Cedar fails closed, legacy decides
    const failing = withNativeCedar(compiledFor(rules), '@id("bad") forbid (principal, action, resource) when { context.nope == 1 };', engine.host.cedar);
    ev.evaluate('sh5', rules, input(read), failing);
    expect(await count()).toEqual({ agree: 2, mismatch: 1, error: 1 });
  });
});

/* ------------------------------------------------------------------ discovery marks */

describe('policy marks', () => {
  const rules: PolicySpec[] = [
    { name: 'no-push', deny: { tools: ['push_commit'] }, message: 'Pushing is off.' },
    { name: 'main', deny: { tags: ['read-sensitive'], when: { argMatches: { repo: '^prod-' } } }, message: 'Only non-prod repos.' },
    { name: 'flow', deny: { sequence: { first: { tags: ['read-sensitive'] }, then: { tags: ['external-write'] } } } },
    { name: 'hours', deny: { tools: ['query_x'], when: { outsideHours: '08:00-18:00 UTC' } } },
    { name: 'never', deny: { tools: ['get_item'], when: { argMatches: { x: '(' } } } },
  ];
  const tools = [push, read, send, gql, renamed, tool('plain'), tool('comp', { kind: 'composite', tags: ['read-sensitive'] })];

  it('YAML marks and Cedar partial-evaluation marks agree', () => {
    const set = compiledFor(rules);
    for (const t of tools.filter((x) => x.kind !== 'composite')) expect(cedarMark(engine.host.cedar, set, callCtx(), t), t.name).toEqual(shorthandMark(rules, t));
  });

  it('marks forbidden and restricted tools; built-ins, composites and unaffected tools are unmarked', () => {
    for (const mode of ['legacy', 'cedar'] as const) {
      const marks = policyMarks(new PolicyEvaluator({ mode, engine, fixes: NO_POLICY_FIXES }), new PolicyMarksCache(), { ctx: callCtx(), rules, tools, buildHash: 'b' });
      expect(Object.fromEntries(marks)).toEqual({
        push_commit: { status: 'forbidden', reason: 'Pushing is off.' },
        get_file: { status: 'restricted', reason: 'Only non-prod repos.' },
        // no message of its own: the policy name (the renderings say "blocked by policy" around it)
        send_email: { status: 'restricted', reason: 'flow' },
        query_x: { status: 'restricted', reason: 'hours' },
      });
    }
    expect(policyMarks(new PolicyEvaluator({ mode: 'cedar', engine }), new PolicyMarksCache(), { ctx: callCtx(), rules: [], tools, buildHash: 'b' }).size).toBe(0);
  });

  it('Q1: an empty tools list forbids every tool', () => {
    expect(shorthandMark([{ name: 'all', deny: { tools: [] } }], read)).toEqual({ status: 'forbidden', reason: 'all' });
    expect(cedarMark(engine.host.cedar, compiledFor([{ name: 'all', deny: { tools: [] } }]), callCtx(), read)).toEqual({ status: 'forbidden', reason: 'all' });
  });

  it('Q1 fix: an empty tools or tags list marks nothing (and the two classifiers still agree)', () => {
    const q1 = { emptyListsNameNothing: true };
    for (const r of [{ name: 'all', deny: { tools: [] } }, { name: 'all', deny: { tags: [] } }, { name: 'all', deny: { tools: [], tags: [] } }] as PolicySpec[]) {
      expect(shorthandMark([r], read, q1)).toBeNull();
      expect(cedarMark(engine.host.cedar, compiledFor([r], { emptyLists: true }), callCtx(), read)).toBeNull();
    }
    // with a non-empty list beside it, the rule applies by that list
    const tagged: PolicySpec = { name: 't', deny: { tools: [], tags: ['read-sensitive'] } };
    expect(shorthandMark([tagged], read, q1)).toEqual({ status: 'forbidden', reason: 't' });
    expect(cedarMark(engine.host.cedar, compiledFor([tagged], { emptyLists: true }), callCtx(), read)).toEqual({ status: 'forbidden', reason: 't' });
  });

  it('S1: composites are marked once their own calls are checked', () => {
    const on = { ...NO_POLICY_FIXES, composites: true };
    for (const mode of ['legacy', 'cedar'] as const) {
      const marks = policyMarks(new PolicyEvaluator({ mode, engine, fixes: on }), new PolicyMarksCache(), { ctx: callCtx(), rules: [{ name: 'no-comp', deny: { tools: ['comp'] } }], tools, buildHash: 'b' });
      expect(Object.fromEntries(marks)).toEqual({ comp: { status: 'forbidden', reason: 'no-comp' } });
    }
  });

  it('native Cedar sets are classified by partial evaluation (principal-dependent)', () => {
    const native = withNativeCedar(compileShorthand([]), '@id("finance-only") @message("Refunds are for finance.") forbid (principal, action, resource) when { resource.name == "send_email" } unless { principal in Group::"finance" };', engine.host.cedar);
    const ev = new PolicyEvaluator({ mode: 'cedar', engine });
    const cache = new PolicyMarksCache();
    const someone = policyMarks(ev, cache, { ctx: callCtx(), rules: [], tools, buildHash: 'b', native });
    expect(Object.fromEntries(someone)).toEqual({ send_email: { status: 'forbidden', reason: 'Refunds are for finance.' } });
    const finance = callCtx({ principal: { type: 'user', userId: 'u9', oauthTokenId: null, oauthClientId: null, scopes: [], familyId: 'f', name: 'F', groups: ['finance'] } as never });
    expect(policyMarks(ev, cache, { ctx: finance, rules: [], tools, buildHash: 'b', native }).size).toBe(0);
  });

  it('is cached per key and costs little on a cold cache', () => {
    const many = Array.from({ length: 200 }, (_, i) => tool(`t${i}`, { tags: [`tag${i % 7}`] }));
    const big: PolicySpec[] = Array.from({ length: 50 }, (_, i) => ({ name: `r${i}`, deny: { tags: [`tag${i % 7}`], when: { argMatches: { x: `^v${i}$` } } } }));
    const ev = new PolicyEvaluator({ mode: 'cedar', engine });
    const cache = new PolicyMarksCache();
    const t0 = performance.now();
    const cold = policyMarks(ev, cache, { ctx: callCtx(), rules: big, tools: many, buildHash: 'b' });
    const coldMs = performance.now() - t0;
    const t1 = performance.now();
    const warm = policyMarks(ev, cache, { ctx: callCtx(), rules: big, tools: many, buildHash: 'b' });
    const warmMs = performance.now() - t1;
    expect(warm).toEqual(cold);
    expect(cold.size).toBe(200);
    expect(warmMs).toBeLessThan(coldMs);
  });
});

/* ------------------------------------------------------------------ phase 4 */

describe('Q1 fix: an empty tools/tags list names no tool (both evaluators, behind a flag)', () => {
  const cases: Array<[string, PolicySpec[], ReturnType<typeof tool>, Record<string, unknown>?, PriorCall[]?]> = [
    ['tools []', [{ name: 'all', deny: { tools: [] } }], read],
    ['tags []', [{ name: 'all', deny: { tags: [] } }], push],
    ['tools [] and tags []', [{ name: 'all', deny: { tools: [], tags: [] } }], send],
    ['tools [] with argMatches', [{ name: 'all', deny: { tools: [], when: { argMatches: { branch: 'main' } } } }], push, { branch: 'main' }],
    ['tools [] with a tag that matches', [{ name: 't', deny: { tools: [], tags: ['git'] } }], push],
    ['tools [] with a tag that misses', [{ name: 't', deny: { tools: [], tags: ['nope'] } }], push],
    ['a later rule still fires', [{ name: 'all', deny: { tools: [] } }, { name: 'p', deny: { tools: ['push_commit'] } }], push],
  ];
  it.each(cases)('%s', (_label, rules, t, args = {}, history = []) => {
    const i = input(t, args, history);
    const off = new PolicyEvaluator({ mode: 'legacy', fixes: NO_POLICY_FIXES }).evaluate('q1', rules, i).outcome;
    const on = { ...NO_POLICY_FIXES, emptyLists: true };
    const legacy = new PolicyEvaluator({ mode: 'legacy', fixes: on }).evaluate('q1', rules, i).outcome;
    const cedar = new PolicyEvaluator({ mode: 'cedar', engine, fixes: on }).evaluate('q1', rules, i).outcome;
    expect(sameAnswer(legacy, cedar), JSON.stringify({ legacy, cedar })).toBe(true);
    const onlyEmpty = rules.every((r) => (r.deny.tools?.length ?? 0) === 0 && (r.deny.tags?.length ?? 0) === 0);
    // the bug (flag off): an empty list alone denies whatever the tool; fixed: only a non-empty list can match
    if (onlyEmpty) {
      expect(off.kind).toBe('deny');
      expect(legacy.kind).toBe('allow');
    }
  });

  it('the fix is a flag: off by default in every engine; the compiler warns about the dead rule', () => {
    for (const mode of ['legacy', 'shadow', 'cedar'] as const) expect(policyFixes(mode).emptyLists).toBe(false);
    expect(policyFixes('cedar', { emptyLists: true }).emptyLists).toBe(true);
    expect(compileShorthand([{ name: 'all', deny: { tools: [] } }], { emptyListsNameNothing: true }).warnings).toEqual(['all: an empty tools/tags list names no tool; the rule never fires']);
  });
});

describe('fix defaults: only the fixes that add denies default to on, and only in cedar mode', () => {
  it('cedar: composites, replay check and persisted history on; legacy and shadow: all off; flags override', () => {
    expect(policyFixes('cedar')).toEqual({ composites: true, replayCheck: true, persistHistory: true, emptyLists: false });
    expect(policyFixes('legacy')).toEqual(NO_POLICY_FIXES);
    expect(policyFixes('shadow')).toEqual(NO_POLICY_FIXES);
    expect(policyFixes('cedar', { composites: false, persistHistory: false })).toEqual({ composites: false, replayCheck: true, persistHistory: false, emptyLists: false });
    expect(policyFixes('legacy', { replayCheck: true })).toMatchObject({ replayCheck: true, composites: false });
  });
});

describe('Action::"scripts/run" (§8.4)', () => {
  const script = (ctx = callCtx(), bytes = 120, named: string[] = ['push_commit']) => ({ ctx: { ...ctx, mode: 'code' as const }, code: { hash: 'h1', bytes }, namedTools: named, history: [] as PriorCall[], now: NOW });
  const native = (text: string) => withNativeCedar(compiledFor([{ name: 'p', deny: { tools: ['push_commit'] } }]), text, engine.host.cedar);

  it('YAML rules never apply to it (no native set: allowed without evaluating), in every engine', () => {
    for (const mode of ['legacy', 'shadow', 'cedar'] as const) expect(new PolicyEvaluator({ mode, engine }).evaluateScript([{ name: 'all', deny: { tools: [] } }], script()).outcome).toEqual({ kind: 'allow', policies: [] });
    // the compiled rules are scoped to tools/call: even a deny-everything rule does not match a script run
    expect(engine.decideScript('sr0', compiledFor([{ name: 'all', deny: { tools: [] } }]), script())).toMatchObject({ kind: 'allow' });
  });

  it('native policies decide on the principal, the environment, the code size and the named tools', () => {
    const set = native(['@id("no-big") @message("Scripts over 8 KB are not allowed.") forbid (principal, action == Action::"scripts/run", resource) when { context.code_bytes > 8192 };', '@id("no-push-scripts") forbid (principal, action == Action::"scripts/run", resource) when { context.named_tools.contains("push_commit") && context.env.kind == "dev" };', '@id("no-eval-scripts") forbid (principal is ApiKey, action == Action::"scripts/run", resource == Server::"srv") when { principal.purpose == "eval" };'].join('\n'));
    expect(engine.decideScript('sr1', set, script(callCtx(), 9000, []))).toMatchObject({ kind: 'deny', policy: 'env:no-big', message: 'Scripts over 8 KB are not allowed.' });
    expect(engine.decideScript('sr1', set, script(callCtx(), 100, ['push_commit']))).toMatchObject({ kind: 'deny', policy: 'env:no-push-scripts' });
    expect(engine.decideScript('sr1', set, script(callCtx(), 100, ['get_file']))).toMatchObject({ kind: 'allow' });
    const evalKey = callCtx({ principal: { ...(callCtx().principal as Extract<PolicyCallContext['principal'], { type: 'api_key' }>), purpose: 'eval' } });
    expect(engine.decideScript('sr1', set, script(evalKey, 100, []))).toMatchObject({ kind: 'deny', policy: 'env:no-eval-scripts' });
    // the tool policy of the same set still decides tool calls only
    expect(engine.decide('sr1', set, input(push))).toMatchObject({ kind: 'deny', policy: 'p' });
  });

  it('cedar decides; shadow keeps legacy (allow) and counts the mismatch; legacy never loads native sets', () => {
    const set = native('@id("never") forbid (principal, action == Action::"scripts/run", resource);');
    const metrics = new Metrics();
    expect(new PolicyEvaluator({ mode: 'cedar', engine, native: () => set }).evaluateScript([], script()).outcome).toMatchObject({ kind: 'deny', policy: 'env:never' });
    const shadow = new PolicyEvaluator({ mode: 'shadow', engine, metrics, native: () => set }).evaluateScript([], script());
    expect(shadow.outcome).toEqual({ kind: 'allow', policies: [] });
    expect(shadow.trail.shadow).toMatchObject({ result: 'fail', policy: 'env:never' });
    expect(new PolicyEvaluator({ mode: 'legacy', native: () => set }).evaluateScript([], script()).outcome).toEqual({ kind: 'allow', policies: [] });
  });

  it('an unscoped native policy that reads a tool attribute fails closed on a script run (the resource is the server)', () => {
    const set = native('@id("no-destructive") forbid (principal, action, resource) when { resource.destructive };');
    expect(engine.decideScript('sr2', set, script())).toMatchObject({ kind: 'error', policy: 'nr:policy-error' });
  });
});

describe('principal role and email_domain (§5.1)', () => {
  const member = callCtx({ principal: { type: 'user', userId: 'u5', oauthTokenId: 't', oauthClientId: null, scopes: ['tools:read'], familyId: 'f', name: 'M', account: { role: 'viewer', emailDomain: 'example.com' } } });
  const key = callCtx({ principal: { ...(callCtx().principal as Extract<PolicyCallContext['principal'], { type: 'api_key' }>), account: { role: 'admin', emailDomain: 'example.org' } } });
  const set = withNativeCedar(compileShorthand([]), ['@id("viewers-read") forbid (principal, action in Action::"tools/call", resource) when { resource.write } unless { (principal has role && principal.role != "viewer") || (principal is ApiKey && principal.owner has role && principal.owner.role != "viewer") };', '@id("owner-domain") forbid (principal is ApiKey, action in Action::"tools/call", resource) when { resource.name == "send_email" } unless { principal.owner has email_domain && principal.owner.email_domain == "example.com" };'].join('\n'), engine.host.cedar);

  it('a user carries its organization role and email domain; an API key its owner\'s', () => {
    const u = buildRequest(set, input(push, {}, [], NOW, member), { full: true }).request.entities.find((e) => e.uid.type === 'User')!;
    expect(u.attrs).toMatchObject({ role: 'viewer', email_domain: 'example.com' });
    const owner = buildRequest(set, input(push, {}, [], NOW, key), { full: true }).request.entities.find((e) => e.uid.type === 'User')!;
    expect(owner.attrs).toMatchObject({ role: 'admin', email_domain: 'example.org' });
  });

  it('policies decide on them; a principal without an account has neither', () => {
    expect(engine.decide('acct', set, input(push, {}, [], NOW, member))).toMatchObject({ kind: 'deny', policy: 'env:viewers-read' });
    expect(engine.decide('acct', set, input(read, {}, [], NOW, member))).toMatchObject({ kind: 'allow' });
    expect(engine.decide('acct', set, input(push, {}, [], NOW, key))).toMatchObject({ kind: 'allow' });
    expect(engine.decide('acct', set, input(send, {}, [], NOW, key))).toMatchObject({ kind: 'deny', policy: 'env:owner-domain' });
    // no account (not a member): `has` is false, so the viewers rule applies (fail closed on writes)
    const none = callCtx({ principal: { type: 'user', userId: 'u6', oauthTokenId: 't', oauthClientId: null, scopes: [], familyId: 'f', name: 'N' } });
    expect(buildRequest(set, input(push, {}, [], NOW, none), { full: true }).request.entities.find((e) => e.uid.type === 'User')!.attrs).not.toHaveProperty('role');
    expect(engine.decide('acct', set, input(push, {}, [], NOW, none))).toMatchObject({ kind: 'deny', policy: 'env:viewers-read' });
  });
});
