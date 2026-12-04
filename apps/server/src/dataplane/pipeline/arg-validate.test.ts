import { describe, expect, it } from 'vitest';
import { ArgValidator } from './arg-validate.js';

const SCHEMA = {
  type: 'object',
  properties: {
    latitude: { type: 'string' },
    flag: { type: ['string', 'null'] },
    days: { type: 'integer' },
    ratio: { type: 'number' },
    past: { type: 'boolean' },
    hourly: { type: 'array', items: { type: 'string' } },
    ids: { type: 'array', items: { type: 'integer' } },
    kind: { type: 'string', enum: ['a', 'b'] },
    nested: { type: 'object', properties: { code: { type: 'string' } } },
  },
  required: ['latitude'],
  additionalProperties: false,
};

describe('ArgValidator coercion (P1-14)', () => {
  const v = new ArgValidator();
  const check = (args: Record<string, unknown>) => v.check('h1', SCHEMA, args);

  it('valid arguments pass untouched (no value, no coerced paths)', () => {
    expect(check({ latitude: '60.17', days: 2 })).toEqual({ ok: true });
  });

  it('numbers and booleans for strings become text; numeric strings and "true"/"false" become numbers and booleans', () => {
    expect(check({ latitude: 60.17, flag: true, days: '2', ratio: '0.5', past: 'false' })).toEqual({ ok: true, value: { latitude: '60.17', flag: 'true', days: 2, ratio: 0.5, past: false }, coerced: expect.arrayContaining(['/latitude', '/flag', '/days', '/ratio', '/past']) });
  });

  it('a scalar for an array is wrapped, then its items coerced; nested fields are coerced too', () => {
    expect(check({ latitude: '1', hourly: 'temperature_2m', ids: '7', nested: { code: 42 } })).toMatchObject({ ok: true, value: { latitude: '1', hourly: ['temperature_2m'], ids: [7], nested: { code: '42' } } });
  });

  it('a list of scalars for a string argument is its comma list (multiple Open-Meteo coordinates)', () => {
    expect(check({ latitude: [60.17, 61.5] })).toEqual({ ok: true, value: { latitude: '60.17,61.5' }, coerced: ['/latitude'] });
    expect(check({ latitude: ['60.17', 61.5], flag: [true] })).toMatchObject({ ok: true, value: { latitude: '60.17,61.5', flag: 'true' } });
    // not: a nested field, an empty list, a list of objects or lists, a string that holds a comma
    for (const args of [{ latitude: '1', nested: { code: [1, 2] } }, { latitude: [] }, { latitude: [{ a: 1 }] }, { latitude: [[1]] }, { latitude: ['a,b', 'c'] }]) expect(check(args).ok, JSON.stringify(args)).toBe(false);
  });

  it('the caller\'s object is not changed', () => {
    const args = { latitude: 60.17 };
    check(args);
    expect(args).toEqual({ latitude: 60.17 });
  });

  it('what coercion cannot fix is reported as before: objects, non-numeric strings, enum misses, integers from decimals', () => {
    for (const args of [{ latitude: { a: 1 } }, { latitude: '1', days: 'two' }, { latitude: '1', kind: 3 }, { latitude: '1', days: '2.5' }, { latitude: '1', extra: 1 }]) {
      const r = check(args);
      expect(r.ok, JSON.stringify(args)).toBe(false);
    }
    const r = check({ latitude: { a: 1 } });
    expect(r.ok === false && r.errors).toEqual(['/latitude must be string']);
  });
});
