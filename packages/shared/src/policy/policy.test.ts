import { describe, expect, it } from 'vitest';
import { argsTypeOf, cedarSchema, typeText } from './schema.js';
import { cedarString, likePattern, wellFormed } from './cedar-text.js';
import { likeExpression, literalBranches } from './like.js';
import { compileShorthand, NR_DEFAULT_ALLOW, NR_NO_RAW_URLS, parseOutsideHours } from './compile.js';
import type { ToolDef } from '../domain/tool-model.js';

describe('Cedar text', () => {
  it('escapes quotes, backslashes and control characters; lone surrogates become U+FFFD', () => {
    expect(cedarString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(cedarString('x\ny\u0000')).toBe('"x\\u{a}y\\u{0}"');
    expect(cedarString('\ud800')).toBe('"�"');
    expect(wellFormed('ok')).toBe('ok');
    expect(likePattern('a*b', { anyBefore: true, anyAfter: false })).toBe('"*a\\*b"');
  });
});

describe('regex → like', () => {
  it.each([
    ['^main$', ['"main"']],
    ['prod-', ['"*prod-*"']],
    ['^release/', ['"release/*"']],
    ['\\.env$', ['"*.env"']],
    ['a*', null],
    ['^a|b$', ['"a*"', '"*b"']],
    ['a.b', null],
    ['\\d+', null],
    ['(?=x)', null],
    ['[ab]', null],
    ['', ['"**"']],
    ['a^b', null],
    ['a$b', null],
    ['x�', null],
  ])('%s', (re, likes) => {
    const e = likeExpression('v', re);
    if (likes === null) expect(e).toBeNull();
    else for (const l of likes) expect(e).toContain(`v like ${l}`);
  });

  it('keeps escaped syntax characters as literals', () => {
    expect(literalBranches('\\*\\.\\$')).toEqual([{ text: '*.$', start: false, end: false }]);
    expect(likeExpression('v', '\\*')).toBe('v like "*\\**"');
  });
});

describe('schema generation', () => {
  it('maps JSON Schema types to Cedar types', () => {
    const t = argsTypeOf({
      type: 'object',
      required: ['id', 'n', 'withDefault'],
      properties: {
        id: { type: 'string' },
        n: { type: 'integer' },
        amount: { type: 'number' },
        flag: { type: 'boolean' },
        labels: { type: 'array', items: { type: 'string' } },
        nested: { type: 'object', properties: { a: { type: 'string' } } },
        open: { type: 'object', additionalProperties: true },
        mixed: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        nullable: { type: ['string', 'null'] },
        withDefault: { type: 'string', default: 'x' },
        'x-api-version': { type: 'string' },
        ref: { $ref: '#/$defs/R' },
        objs: { oneOf: [{ type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer' } } }, { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } }] },
      },
      $defs: { R: { type: 'object', properties: { r: { type: 'integer' } } } },
    });
    expect(typeText(t)).toBe(
      '{ "amount"?: decimal, "flag"?: Bool, "id": String, "labels"?: Set<String>, "n": Long, "nested"?: { "a"?: String }, "nullable"?: String, "objs"?: { "a"?: String }, "ref"?: { "r"?: Long }, "withDefault"?: String, "x-api-version"?: String }',
    );
  });

  it('caps nesting and survives recursive refs', () => {
    const t = argsTypeOf({ type: 'object', properties: { tree: { $ref: '#/$defs/N' } }, $defs: { N: { type: 'object', properties: { child: { $ref: '#/$defs/N' }, v: { type: 'string' } } } } });
    expect(typeText(t).length).toBeLessThan(400);
  });

  it('emits one action per visible tool in the tools/call group, deterministically', () => {
    const tool = (name: string, hidden = false) => ({ name, hidden, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }) as unknown as ToolDef;
    const s = cedarSchema([tool('b_tool'), tool('a_tool'), tool('gone', true)], { zones: ['Europe/Helsinki'], derived: ['re_0'] });
    expect(s).toBe(cedarSchema([tool('a_tool'), tool('b_tool'), tool('gone', true)], { zones: ['Europe/Helsinki'], derived: ['re_0'] }));
    expect(s.indexOf('action "a_tool"')).toBeLessThan(s.indexOf('action "b_tool"'));
    expect(s).not.toContain('gone');
    expect(s).toContain('type a_tool_Args = { "q"?: String };');
    expect(s).toContain('local: { "Europe/Helsinki": Long }');
    expect(s).toContain('derived: { "nr_raw_url": Bool, "re_0": Bool }');
  });
});

describe('YAML → Cedar compiler', () => {
  it('compiles the documented example', () => {
    const c = compileShorthand([{ name: 'no-main-pushes', deny: { tools: ['push_commit'], when: { argMatches: { branch: '^main$' } } }, message: 'Never push to main.' }]);
    expect(Object.keys(c.policies)).toEqual([NR_NO_RAW_URLS, 'env:no-main-pushes', NR_DEFAULT_ALLOW]);
    expect(c.policies['env:no-main-pushes']).toBe(
      '@id("env:no-main-pushes") @order("1") @message("Never push to main.")\nforbid (principal, action in Action::"tools/call", resource)\nwhen { ["push_commit"].contains(resource.name) }\nwhen { context.call.hasTag("branch") && context.call.getTag("branch") like "main" };',
    );
    expect(c.needs).toEqual({ full: false, callTags: ['branch'], task: false, zones: [], resource: ['name'] });
    expect(c.meta['env:no-main-pushes']).toMatchObject({ name: 'no-main-pushes', message: 'Never push to main.', order: 1 });
  });

  it('compiles the shorthand semantics', () => {
    // an empty tools list names no tool: the rule never fires, and the compiler says so
    const empty = compileShorthand([{ name: 'all', deny: { tools: [] } }]);
    expect(empty.policies['env:all']).toContain('when { false }');
    expect(empty.warnings).toEqual(['all: an empty tools/tags list names no tool; the rule never fires']);
    // ...and a sequence whose `first` is only empty lists names no earlier call
    expect(compileShorthand([{ name: 'f', deny: { sequence: { first: { tags: [] }, then: { tools: ['x'] } } } }]).policies['env:f']).toContain('when { false }');
    // Q2: sequence ignores tools/tags
    const seq = compileShorthand([{ name: 's', deny: { tools: ['x'], sequence: { first: { tags: ['read-sensitive'] }, then: { tags: ['external-write'] } } } }]);
    expect(seq.policies['env:s']).toContain('resource.tags.containsAny(["external-write"])');
    expect(seq.policies['env:s']).toContain('context.task.ok_tags.containsAny(["read-sensitive"])');
    expect(seq.policies['env:s']).not.toContain('"x"');
    // Q3: non-literal regexes run in JS
    const re = compileShorthand([{ name: 'r', deny: { when: { argMatches: { repo: '^prod-\\d+' } } } }]);
    expect(re.derived).toEqual([{ key: 're_0', arg: 'repo', re: '^prod-\\d+' }]);
    // invalid regex / unparseable hours: kept, never fire
    const never = compileShorthand([{ name: 'n', deny: { when: { argMatches: { a: '(' }, outsideHours: 'whenever' } } }]);
    expect(never.policies['env:n']).toContain('when { false }');
    expect(never.warnings).toHaveLength(2);
    // Q4: wrap-around and the looser runtime parser
    expect(parseOutsideHours('22:00-6:00 Europe/Helsinki')).toEqual({ start: 1320, end: 360, zone: 'Europe/Helsinki' });
    expect(compileShorthand([{ name: 'h', deny: { when: { outsideHours: '22:00-06:00' } } }]).policies['env:h']).toContain('!(context.time.local["UTC"] >= 1320 || context.time.local["UTC"] < 360)');
  });

  it('gives duplicate names distinct ids and keeps the reported name', () => {
    const c = compileShorthand([{ name: 'x', deny: { tools: ['a'] } }, { name: 'x', deny: { tools: ['b'] } }]);
    expect(Object.keys(c.meta)).toContain('env:x#2');
    expect(c.meta['env:x#2']!.name).toBe('x');
  });

  it('never puts request data in policy text and escapes admin text', () => {
    const c = compileShorthand([{ name: 'q"uote', deny: { tags: ['t"ag'] }, message: 'a "b"\n' }]);
    expect(c.policies['env:q"uote']).toContain('@id("env:q\\"uote")');
    expect(c.policies['env:q"uote']).toContain('@message("a \\"b\\"\\u{a}")');
  });
});
