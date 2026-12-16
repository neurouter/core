import { createRequire } from 'node:module';
import type * as CedarWasm from '@cedar-policy/cedar-wasm/nodejs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cedarString, likeExpression, literalBranches } from '@neurouter/shared/policy';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import { compare, input, tool } from '../../test/fakes/policy.js';
import { CedarEngine, compiledFor, sameAnswer, withHash } from './cedar.js';
import { cedarMark, shorthandMark } from './policy-marks.js';
import { callCtx } from '../../test/fakes/policy.js';
import type { PriorCall } from './legacy-policy.js';

/**
 * T2: random policy lists, tools, args, histories and times; the legacy evaluator is the oracle. A failing seed is
 * printed by fast-check: add it to the T1 fixtures. `NEUROUTER_POLICY_DIFF_RUNS` raises the count (nightly: 1e6).
 */
const RUNS = Number(process.env.NEUROUTER_POLICY_DIFF_RUNS ?? 5000);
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

const value: fc.Arbitrary<unknown> = fc.oneof(fc.constantFrom(...STRINGS), fc.integer(), fc.double({ noNaN: true }), fc.boolean(), fc.constant(null), fc.array(fc.constantFrom(...STRINGS), { maxLength: 3 }), fc.dictionary(fc.constantFrom('k', 'a'), fc.oneof(fc.integer(), fc.constantFrom(...STRINGS)), { maxKeys: 2 }));
const theTool = fc.record({ name: fc.constantFrom(...TOOLS), tags: fc.subarray(TAGS), path: fc.subarray(['x', 'repo', 'item_id']), renamed: fc.boolean(), kind: fc.constantFrom('http', 'graphql') as fc.Arbitrary<'http' | 'graphql'> }).map((t) => tool(t.name, { tags: t.tags, path: t.path, kind: t.kind, ...(t.renamed && t.path.includes('item_id') ? { renamed: { item: 'item_id' } } : {}) }));
const args = fc.dictionary(fc.constantFrom(...ARGS, 'item', 'item_id'), value, { maxKeys: 4 });
const history: fc.Arbitrary<PriorCall[]> = fc.array(fc.record({ tool: fc.constantFrom(...TOOLS), tags: fc.subarray(TAGS), ok: fc.boolean() }), { maxLength: 4 });
const time = fc.integer({ min: Date.parse('2026-01-01T00:00:00Z'), max: Date.parse('2027-01-01T00:00:00Z') }).map((n) => new Date(n));

describe('T2: randomized differential (legacy oracle vs Cedar)', () => {
  it(`agrees on ${RUNS} random cases, with the pruned and the full request`, () => {
    let denies = 0;
    fc.assert(
      fc.property(fc.array(rule, { maxLength: 5 }), fc.array(fc.tuple(theTool, args, history, time), { minLength: 1, maxLength: 4 }), (rules, calls) => {
        const set = compiledFor(rules);
        const full = withHash({ ...set, needs: { ...set.needs, full: true } });
        for (const [t, a, h, now] of calls) {
          const i = input(t, a, h, now);
          const r = compare(engine, rules, i, set);
          if (!r.same) throw new Error(`mismatch: ${JSON.stringify({ rules, tool: t.name, tags: t.tags, args: a, history: h, now, legacy: r.legacy, cedar: r.cedar })}`);
          if (r.legacy.kind !== 'allow') denies++;
          const f = engine.decide('diff-full', full, i);
          if (!sameAnswer(r.legacy, f)) throw new Error(`full request differs: ${JSON.stringify({ rules, args: a, legacy: r.legacy, cedar: f })}`);
        }
      }),
      { numRuns: RUNS },
    );
    // the generators must exercise both answers
    expect(denies).toBeGreaterThan(RUNS / 10);
  }, 600_000);
});

describe('T2 with the Q1 fix (NEUROUTER_POLICY_EMPTY_LISTS): both evaluators still agree', () => {
  const runs = Math.max(200, Math.floor(RUNS / 5));
  it(`agrees on ${runs} random cases`, () => {
    let emptyOnly = 0;
    fc.assert(
      fc.property(fc.array(rule, { maxLength: 5 }), fc.array(fc.tuple(theTool, args, history, time), { minLength: 1, maxLength: 3 }), (rules, calls) => {
        const set = compiledFor(rules, { emptyLists: true });
        if (rules.some((r) => !r.deny.sequence && (r.deny.tools ?? r.deny.tags) && !r.deny.tools?.length && !r.deny.tags?.length)) emptyOnly++;
        for (const [t, a, h, now] of calls) {
          const r = compare(engine, rules, input(t, a, h, now), set, { emptyListsNameNothing: true });
          if (!r.same) throw new Error(`mismatch: ${JSON.stringify({ rules, tool: t.name, tags: t.tags, args: a, history: h, now, legacy: r.legacy, cedar: r.cedar })}`);
        }
      }),
      { numRuns: runs },
    );
    // the generators must produce rules whose lists are all empty
    expect(emptyOnly).toBeGreaterThan(runs / 20);
  }, 600_000);

  it('the YAML classifier equals partial evaluation with the fix too', () => {
    fc.assert(
      fc.property(fc.array(rule, { maxLength: 5 }), theTool, (rules, t) => {
        expect(cedarMark(engine.host.cedar, compiledFor(rules, { emptyLists: true }), callCtx(), t), JSON.stringify({ rules, tool: t.name })).toEqual(shorthandMark(rules, t, { emptyListsNameNothing: true }));
      }),
      { numRuns: Math.min(RUNS, 500) },
    );
  }, 300_000);
});

describe('discovery marks: the YAML classifier equals partial evaluation of the compiled set', () => {
  it('random policy lists and tools', () => {
    fc.assert(
      fc.property(fc.array(rule, { maxLength: 5 }), theTool, (rules, t) => {
        const set = compiledFor(rules);
        expect(cedarMark(engine.host.cedar, set, callCtx(), t), JSON.stringify({ rules, tool: t.name, tags: t.tags })).toEqual(shorthandMark(rules, t));
      }),
      { numRuns: Math.min(RUNS, 1000) },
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
      { numRuns: Math.min(RUNS, 2000) },
    );
  }, 300_000);
});
