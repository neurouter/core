import { createRequire } from 'node:module';
import type * as CedarWasm from '@cedar-policy/cedar-wasm/nodejs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cedarString, likeExpression, literalBranches } from '@neurouter/shared/policy';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import { callCtx, compare, input, sameAnswer, tool } from '../../test/fakes/policy.js';
import { CedarEngine, compiledFor, withHash } from './cedar.js';
import type { PriorCall } from './cedar-request.js';
import { cedarMark, shorthandMark } from './policy-marks.js';

/**
 * T2: random policy lists, tools, args, histories and times; the test-only reference evaluator
 * (test/oracle/yaml-reference.ts) is the oracle. A failure prints its counterexample: add it to the T1 fixtures.
 *
 * Deterministic: every property runs from a fixed seed, so CI checks the same cases on every run (and a coverage
 * threshold can't fail by chance). `NEUROUTER_POLICY_DIFF_SEED` explores other seeds and `NEUROUTER_POLICY_DIFF_RUNS`
 * raises the count (nightly: 1e6); the coverage thresholds hold for any seed with a wide margin (see `T2`).
 */
const RUNS = Number(process.env.NEUROUTER_POLICY_DIFF_RUNS ?? 5000);
const SEED = Number(process.env.NEUROUTER_POLICY_DIFF_SEED ?? 20261217);
const engine = new CedarEngine();

const TOOLS = ['push', 'send', 'get', 'list_items', 'delete_all'];
const TAGS = ['t1', 't2', 'read-sensitive', 'external-write', 'git'];
const ARGS = ['x', 'y', 'branch', 'repo', 'constructor', 'toString'];
const ZONES = ['UTC', 'Europe/Helsinki', 'America/New_York', 'Asia/Kolkata', 'Australia/Sydney', 'Pacific/Chatham', 'Mars/Base', 'Etc/GMT+5'];
const REGEXES = ['^main$', 'main', 'prod-', '^release/', '\\.env$', '^a|b$', '', 'a.b', '^\\d+$', '(?!x)', '[ab]c', 'a*', '\\*', '"k":1', '^null$', '^true$', '(', 'ä', '\\$', '^$', '^x$|^y$', '.*', 'a\\nb', '^\\[', 'café|tea'];
const STRINGS = ['main', 'main2', 'release/1', 'prod-db', 'a.env', 'ab', 'a\nb', 'axb', 'a*b', '*', '', '..', '../x', 'http://x', 'HTTPS://y', 'ftp:/z', 'café', 'x', 'y', 'null', '[1]', '$', 'tea time', 'a\ud800'];

const strList = (pool: string[]) => fc.option(fc.subarray(pool, { minLength: 0 }), { nil: undefined });
const matcher = fc.record({ tools: strList(TOOLS), tags: strList(TAGS) }, { requiredKeys: [] });
const regex = fc.oneof(fc.constantFrom(...REGEXES), fc.string({ unit: fc.constantFrom('a', 'b', '.', '*', '^', '$', '|', '\\', '-', '/', '(', ')', 'é'), maxLength: 6 }));
const hours = fc.oneof(
  fc.tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }), fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }), fc.option(fc.constantFrom(...ZONES), { nil: undefined })).map(([a, b, c, d, z]) => `${String(a).padStart(2, '0')}:${String(b).padStart(2, '0')}-${String(c).padStart(2, '0')}:${String(d).padStart(2, '0')}${z ? ` ${z}` : ''}`),
  fc.constantFrom('8:00-18:00 UTC', '09:00-09:00', 'always', '99:00-1:00 UTC', '', ' 08:00-18:00   Europe/Helsinki '),
);
const rule: fc.Arbitrary<PolicySpec> = fc.record(
  {
    name: fc.constantFrom('r1', 'r2', 'r3', 'r"4'),
    deny: fc.record(
      {
        tools: strList(TOOLS),
        tags: strList(TAGS),
        when: fc.option(fc.record({ argMatches: fc.option(fc.dictionary(fc.constantFrom(...ARGS), regex, { maxKeys: 2 }), { nil: undefined }), outsideHours: fc.option(hours, { nil: undefined }) }, { requiredKeys: [] }), { nil: undefined }),
        sequence: fc.option(fc.record({ first: matcher, then: matcher }), { nil: undefined }),
      },
      { requiredKeys: [] },
    ),
    message: fc.option(fc.constantFrom('m1', '', 'Nope "quoted"\n'), { nil: undefined }),
  },
  { requiredKeys: ['name', 'deny'] },
) as fc.Arbitrary<PolicySpec>;

/** A selector of empty lists only (`tools: []`, `tags: []`): names no tool. */
const emptySel = fc.constantFrom<{ tools?: string[]; tags?: string[] }>({ tools: [] }, { tags: [] }, { tools: [], tags: [] });
/** A rule whose selector (or whose `sequence.first`) is only empty lists: it never fires. */
const emptyRule: fc.Arbitrary<PolicySpec> = fc.tuple(rule, emptySel, fc.boolean()).map(([r, sel, inSequence]) => {
  const { tools: _t, tags: _g, sequence, ...rest } = r.deny;
  return inSequence ? { ...r, deny: { ...rest, sequence: { first: sel, then: sequence?.then ?? {} } } } : { ...r, deny: { ...rest, ...sel } };
});
/** Rule lists: about a quarter of the rules are drawn from `emptyRule`, so empty lists are exercised in most runs. */
const rules = fc.array(fc.oneof({ weight: 3, arbitrary: rule }, { weight: 1, arbitrary: emptyRule }), { maxLength: 5 });
const onlyEmpty = (sel: { tools?: string[]; tags?: string[] } | undefined) => Boolean(sel && (sel.tools !== undefined || sel.tags !== undefined) && !sel.tools?.length && !sel.tags?.length);
const hasEmptyRule = (rs: readonly PolicySpec[]) => rs.some((r) => (r.deny.sequence ? onlyEmpty(r.deny.sequence.first) : onlyEmpty(r.deny)));

const value: fc.Arbitrary<unknown> = fc.oneof(fc.constantFrom(...STRINGS), fc.integer(), fc.double({ noNaN: true }), fc.boolean(), fc.constant(null), fc.array(fc.constantFrom(...STRINGS), { maxLength: 3 }), fc.dictionary(fc.constantFrom('k', 'a'), fc.oneof(fc.integer(), fc.constantFrom(...STRINGS)), { maxKeys: 2 }));
const theTool = fc.record({ name: fc.constantFrom(...TOOLS), tags: fc.subarray(TAGS), path: fc.subarray(['x', 'repo', 'item_id']), renamed: fc.boolean(), kind: fc.constantFrom('http', 'graphql') as fc.Arbitrary<'http' | 'graphql'> }).map((t) => tool(t.name, { tags: t.tags, path: t.path, kind: t.kind, ...(t.renamed && t.path.includes('item_id') ? { renamed: { item: 'item_id' } } : {}) }));
const args = fc.dictionary(fc.constantFrom(...ARGS, 'item', 'item_id'), value, { maxKeys: 4 });
const history: fc.Arbitrary<PriorCall[]> = fc.array(fc.record({ tool: fc.constantFrom(...TOOLS), tags: fc.subarray(TAGS), ok: fc.boolean() }), { maxLength: 4 });
const time = fc.integer({ min: Date.parse('2026-01-01T00:00:00Z'), max: Date.parse('2027-01-01T00:00:00Z') }).map((n) => new Date(n));

describe('T2: randomized differential (reference evaluator vs Cedar)', () => {
  it(`agrees on ${RUNS} random cases, with the pruned and the full request`, () => {
    let runs = 0;
    let denies = 0;
    let calls = 0;
    let withEmpty = 0;
    fc.assert(
      fc.property(rules, fc.array(fc.tuple(theTool, args, history, time), { minLength: 1, maxLength: 4 }), (rs, cs) => {
        runs++;
        if (hasEmptyRule(rs)) withEmpty++;
        const set = compiledFor(rs);
        const full = withHash({ ...set, needs: { ...set.needs, full: true } });
        for (const [t, a, h, now] of cs) {
          const i = input(t, a, h, now);
          const r = compare(engine, rs, i, set);
          if (!r.same) throw new Error(`mismatch: ${JSON.stringify({ rules: rs, tool: t.name, tags: t.tags, args: a, history: h, now, reference: r.reference, cedar: r.cedar })}`);
          calls++;
          if (r.reference.kind !== 'allow') denies++;
          const f = engine.decide('diff-full', full, i);
          if (!sameAnswer(r.reference, f)) throw new Error(`full request differs: ${JSON.stringify({ rules: rs, args: a, reference: r.reference, cedar: f })}`);
        }
      }),
      { numRuns: RUNS, seed: SEED },
    );
    // the generators must exercise both answers and empty lists. Fractions of the cases, not counts: with the fixed
    // seed they are the same on every run, and for any seed they sit far above the floors (denies ~32% of calls, rule
    // lists with an empty-list rule ~50%; the floors are 10%), so a new seed or run count can't fail them by chance.
    expect(runs).toBe(RUNS);
    expect(denies / calls).toBeGreaterThan(0.1);
    expect(withEmpty / runs).toBeGreaterThan(0.1);
  }, 600_000);
});

describe('discovery marks: the YAML classifier equals partial evaluation of the compiled set', () => {
  it('random policy lists and tools', () => {
    fc.assert(
      fc.property(rules, theTool, (rs, t) => {
        expect(cedarMark(engine.host.cedar, compiledFor(rs), callCtx(), t), JSON.stringify({ rules: rs, tool: t.name, tags: t.tags })).toEqual(shorthandMark(rs, t));
      }),
      { numRuns: Math.min(RUNS, 1500), seed: SEED },
    );
  }, 300_000);
});

/* ------------------------------------------------------------------ T3: regex → like */

const cedar = createRequire(import.meta.url)('@cedar-policy/cedar-wasm/nodejs') as typeof CedarWasm;

function likeHits(re: string, values: string[]): boolean[] {
  const expr = likeExpression('context.s', re)!;
  return values.map((s) => {
    const r = cedar.isAuthorized({ principal: { type: 'U', id: 'u' }, action: { type: 'Action', id: 'a' }, resource: { type: 'R', id: 'r' }, context: { s }, entities: [], policies: { staticPolicies: `permit (principal, action, resource) when { ${expr} };` } });
    if (r.type !== 'success') throw new Error(JSON.stringify(r.errors));
    return r.response.decision === 'allow';
  });
}

describe('T3: literal regexes compile to like with the same answers', () => {
  const ALPHA = ['a', 'b', '*', '.', '-', '/', 'é', '😀', '"', '\\', '\n'];
  it('random literal regexes against random strings', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ start: fc.boolean(), end: fc.boolean(), text: fc.array(fc.constantFrom(...ALPHA), { maxLength: 4 }) }), { minLength: 1, maxLength: 3 }),
        fc.array(fc.array(fc.constantFrom(...ALPHA), { maxLength: 6 }).map((a) => a.join('')), { minLength: 1, maxLength: 8 }),
        (branches, values) => {
          const re = branches.map((b) => `${b.start ? '^' : ''}${b.text.map((c) => (/[.*\\^$|?+()[\]{}/-]/.test(c) ? `\\${c}` : c)).join('')}${b.end ? '$' : ''}`).join('|');
          const lit = literalBranches(re);
          if (!lit) throw new Error(`not classified literal: ${re}`);
          const js = values.map((v) => new RegExp(re).test(v));
          expect(likeHits(re, values), `${cedarString(re)} on ${JSON.stringify(values)}`).toEqual(js);
        },
      ),
      { numRuns: Math.min(RUNS, 2000), seed: SEED },
    );
  }, 300_000);
});
