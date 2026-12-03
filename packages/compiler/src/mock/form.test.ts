import { describe, expect, it } from 'vitest';
import { formBodyToObject, isFormContentType, parseFormBody } from './form.js';

describe('form bodies in the mock', () => {
  it('parses bracket notation into nested objects and arrays', () => {
    expect(parseFormBody('email=a%40example.com&metadata%5Border_id%5D=42&items%5B0%5D%5Bprice%5D=p1&items%5B0%5D%5Bquantity%5D=2&items%5B1%5D%5Bprice%5D=p2&expand%5B%5D=a&expand%5B%5D=b&f%5Ba%5D%5Bb%5D%5Bc%5D=1')).toEqual({
      email: 'a@example.com',
      metadata: { order_id: '42' },
      items: [{ price: 'p1', quantity: '2' }, { price: 'p2' }],
      expand: ['a', 'b'],
      f: { a: { b: { c: '1' } } },
    });
  });

  it('flat values stay flat; a repeated plain key is an array; malformed brackets are a plain key', () => {
    expect(parseFormBody('a=1&b=x&b=y&c%5Bd=2&e=')).toEqual({ a: '1', b: ['x', 'y'], 'c[d': '2', e: '' });
  });

  it('ignores prototype keys and keeps huge indices as object keys', () => {
    const out = parseFormBody('__proto__%5Bx%5D=1&a%5Bconstructor%5D%5By%5D=2&big%5B99999%5D=z');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(out).toEqual({ big: { '99999': 'z' } });
  });

  it('types scalars by the request schema (anyOf branches included)', () => {
    const schema = {
      type: 'object',
      properties: {
        n: { type: 'integer' },
        ok: { type: 'boolean' },
        s: { type: 'string' },
        fee: { anyOf: [{ type: 'number' }, { type: 'string', enum: [''] }] },
        items: { type: 'array', items: { type: 'object', properties: { quantity: { type: 'integer' }, price: { type: 'string' } } } },
        metadata: { anyOf: [{ type: 'object', additionalProperties: { type: 'string' } }, { type: 'string', enum: [''] }] },
      },
    };
    expect(formBodyToObject('n=3&ok=true&s=007&fee=1.5&items%5B0%5D%5Bquantity%5D=2&items%5B0%5D%5Bprice%5D=10&metadata%5Bk%5D=5', schema)).toEqual({ n: 3, ok: true, s: '007', fee: 1.5, items: [{ quantity: 2, price: '10' }], metadata: { k: '5' } });
    expect(formBodyToObject('fee=', schema)).toEqual({ fee: '' });
  });

  it('recognizes the form content type', () => {
    expect(isFormContentType({ 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' })).toBe(true);
    expect(isFormContentType({ 'content-type': 'application/json' })).toBe(false);
    expect(isFormContentType(undefined)).toBe(false);
  });
});
