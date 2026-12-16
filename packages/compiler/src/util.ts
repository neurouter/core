import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * sha256 over the RFC 8785 canonical JSON of a value. A spec or overlay string that is not well-formed Unicode (a
 * lone UTF-16 surrogate, from a `\uD800` escape in JSON or YAML) is hashed as its `toWellFormed()` form (U+FFFD)
 * instead of failing the compile; well-formed values hash exactly as before.
 */
export function jcsHash(value: unknown): string {
  let s: string | undefined;
  try {
    s = canonicalize(value);
  } catch {
    s = canonicalize(wellFormed(value));
  }
  return sha256Hex(s ?? 'null');
}

/** A copy of a JSON-like value with every string (values and object keys) well-formed (lone surrogates → U+FFFD). */
export function wellFormed(v: unknown): unknown {
  if (typeof v === 'string') return v.isWellFormed() ? v : v.toWellFormed();
  if (Array.isArray(v)) return v.map(wellFormed);
  if (!isObj(v) || (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)) return v;
  const out: Obj = {};
  for (const [k, x] of Object.entries(v)) Object.defineProperty(out, k.isWellFormed() ? k : k.toWellFormed(), { value: wellFormed(x), enumerable: true, writable: true, configurable: true });
  return out;
}

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

export function jsonBytes(v: unknown): number {
  return utf8Bytes(JSON.stringify(v) ?? 'null');
}

/** RFC 6901 pointer segment escaping. */
export function escapePointer(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}
