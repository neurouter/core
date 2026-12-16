import { describe, expect, it } from 'vitest';
import { compileShorthand, NR_DEFAULT_ALLOW, NR_NO_RAW_URLS, type ShorthandPolicy } from './compile.js';
import { compileLayeredShorthand, layerOf, layerText, namedSelectors, shorthandTargets } from './layers.js';

const env: ShorthandPolicy[] = [
  { name: 'no-deletes', deny: { tools: ['delete_pet'] } },
  { name: 'no-urls', deny: { tools: ['get_pet'], when: { argMatches: { name: '^(http|ftp)s?:' } } } },
];
const org: ShorthandPolicy[] = [{ name: 'org-codes', deny: { tags: ['pets'], when: { argMatches: { code: '^[0-9]+$' } } } }];

describe('compileLayeredShorthand', () => {
  it('without org rules and with the default allow equals compileShorthand(env)', () => {
    expect(compileLayeredShorthand({ env })).toEqual(compileShorthand(env));
    expect(compileLayeredShorthand({ env, org: [], defaultEffect: 'allow' })).toEqual(compileShorthand(env));
  });

  it('orders built-ins, org, env, default; org rules come first in precedence', () => {
    const s = compileLayeredShorthand({ org, env });
    expect(Object.keys(s.policies)).toEqual([NR_NO_RAW_URLS, 'org:org-codes', 'env:no-deletes', 'env:no-urls', NR_DEFAULT_ALLOW]);
    expect(s.meta['org:org-codes']!.order).toBeLessThan(s.meta['env:no-deletes']!.order);
    expect(s.meta['env:no-deletes']!.order).toBeLessThan(s.meta['env:no-urls']!.order);
    expect(s.meta[NR_NO_RAW_URLS]!.order).toBe(0);
  });

  it('derived regex keys of the two layers never collide', () => {
    const s = compileLayeredShorthand({ org, env });
    const keys = s.derived.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(['re_0', 're_1']);
    expect(s.policies['org:org-codes']).toContain('re_0');
    expect(s.policies['env:no-urls']).toContain('re_1');
  });

  it('defaultEffect deny drops the default allow', () => {
    const s = compileLayeredShorthand({ env, defaultEffect: 'deny' });
    expect(s.policies[NR_DEFAULT_ALLOW]).toBeUndefined();
    expect(s.meta[NR_DEFAULT_ALLOW]).toBeUndefined();
    expect(Object.keys(s.policies)).toContain('env:no-deletes');
  });

  it('layerText returns one layer in precedence order', () => {
    const s = compileLayeredShorthand({ org, env });
    expect(layerText(s, 'org')).toBe(s.policies['org:org-codes']);
    expect(layerText(s, 'env').indexOf('env:no-deletes')).toBeLessThan(layerText(s, 'env').indexOf('env:no-urls'));
  });
});

describe('helpers', () => {
  it('layerOf', () => {
    expect([layerOf('nr:x'), layerOf('org:x'), layerOf('env:x'), layerOf('x')]).toEqual(['nr', 'org', 'env', null]);
  });

  it('namedSelectors covers sequences', () => {
    expect(namedSelectors({ name: 's', deny: { sequence: { first: { tags: ['pii'] }, then: { tools: ['send_mail'] } } } })).toEqual({ tools: ['send_mail'], tags: ['pii'] });
  });

  it('shorthandTargets: names and tags, hidden tools excluded, null = every tool', () => {
    const tools = [
      { name: 'a', tags: ['pets'] },
      { name: 'b', tags: [] },
      { name: 'c', tags: ['pets'], hidden: true },
    ];
    expect(shorthandTargets({ name: 'x', deny: { tools: ['b'], tags: ['pets'] } }, tools)).toEqual(['a', 'b']);
    expect(shorthandTargets({ name: 'x', deny: { sequence: { first: { tools: ['a'] }, then: { tools: ['b'] } } } }, tools)).toEqual(['b']);
    expect(shorthandTargets({ name: 'x', deny: { when: { argMatches: { q: 'x+' } } } }, tools)).toBeNull();
  });
});
