import { describe, expect, it } from 'vitest';
import { canonicalJson, CanonicalJsonError, hashCanonical } from './jcs.js';
import { cutWellFormed, findIllFormed, pointerOf, printable, toWellFormedJson } from './well-formed.js';

const LONE = 'cus_\ud800';

describe('well-formed Unicode in JSON values', () => {
  it('findIllFormed names the first lone surrogate (value or key), and refuses values past the limits', () => {
    expect(findIllFormed({ a: [1, 'ok', { b: 'fine 😀' }] })).toBeNull();
    expect(findIllFormed({ customer: LONE })).toEqual({ path: ['customer'], problem: 'lone_surrogate' });
    expect(findIllFormed({ a: [0, { b: 'x\udc00' }] })).toEqual({ path: ['a', 1, 'b'], problem: 'lone_surrogate' });
    expect(findIllFormed({ ['k\ud83d']: 1 })).toEqual({ path: ['k\ud83d'], problem: 'lone_surrogate' });
    expect(findIllFormed(LONE)).toEqual({ path: [], problem: 'lone_surrogate' });
    let deep: unknown = 'x';
    for (let i = 0; i < 10_000; i++) deep = [deep];
    expect(findIllFormed(deep, { maxDepth: 128, maxNodes: 1e6 })?.problem).toBe('too_deep');
    expect(findIllFormed(new Array(50).fill('x'), { maxDepth: 8, maxNodes: 10 })?.problem).toBe('too_large');
  });

  it('printable and pointerOf spell lone surrogates as \\uXXXX and keep pairs', () => {
    expect(printable(LONE)).toBe('cus_\\ud800');
    expect(printable('a😀b\udc01')).toBe('a😀b\\udc01');
    expect(pointerOf(['a/b', 0, 'k\ud800'])).toBe('/a~1b/0/k\\ud800');
    expect(pointerOf(['a/b', 0, 'k\ud800']).isWellFormed()).toBe(true);
  });

  it('toWellFormedJson replaces lone surrogates in values and keys, and returns the value itself when nothing changes', () => {
    const fine = { a: [1, 'x', { b: null }], d: new Date(0) };
    expect(toWellFormedJson(fine)).toBe(fine);
    const out = toWellFormedJson({ a: [1, LONE], ['k\udc00']: { ['__proto__']: 'p\ud800' } as unknown, keep: 'ok' }) as Record<string, unknown>;
    expect(out).toEqual({ a: [1, 'cus_\ufffd'], ['k\ufffd']: { ['__proto__']: 'p\ufffd' }, keep: 'ok' });
    expect(Object.keys(out['k\ufffd'] as object)).toEqual(['__proto__']);
  });

  it('cutWellFormed never splits a surrogate pair', () => {
    expect(cutWellFormed('ab😀', 3)).toBe('ab');
    expect(cutWellFormed('ab😀', 4)).toBe('ab😀');
    expect(cutWellFormed('a\ud800b', 10)).toBe('a\ufffdb');
  });

  it('canonicalJson stays strict (a typed error); hashCanonical hashes a lone surrogate as U+FFFD, well-formed values as before', () => {
    expect(() => canonicalJson({ customer: LONE })).toThrow(CanonicalJsonError);
    expect(hashCanonical({ customer: LONE })).toBe(hashCanonical({ customer: 'cus_\ufffd' }));
    expect(hashCanonical({ b: 1, a: 'x' })).toBe(hashCanonical({ a: 'x', b: 1 }));
  });
});
