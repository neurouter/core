/**
 * `application/x-www-form-urlencoded` request bodies for the mock: bracket notation (`a[b]=1`, `a[0][c]=2`,
 * `a[]=x`) back into objects and arrays, then string leaves coerced to the request schema's scalar types, the
 * way a form API (Stripe, Rails, PHP) reads them. The data plane sends form bodies in this notation.
 */
import type { JsonSchema } from '@neurouter/shared';
import { defsOf, derefSchema } from '../openapi/schema.js';
import { isObj, type Obj } from '../util.js';

/** Highest array index kept as an index; a larger one becomes an object key (no huge sparse arrays). */
const MAX_INDEX = 1000;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isFormContentType(headers: Record<string, string> | undefined): boolean {
  return Object.entries(headers ?? {}).some(([k, v]) => k.toLowerCase() === 'content-type' && /^application\/x-www-form-urlencoded\b/i.test(v));
}

/** `a[b][0][c]` → `['a', 'b', '0', 'c']`; `a[]` → `['a', '']`. A key with no well-formed brackets is one segment. */
function keySegments(key: string): string[] {
  const open = key.indexOf('[');
  if (open <= 0) return [key];
  const rest = key.slice(open);
  if (!/^(\[[^[\]]*\])+$/.test(rest)) return [key];
  return [key.slice(0, open), ...Array.from(rest.matchAll(/\[([^[\]]*)\]/g), (m) => m[1]!)];
}

const isIndex = (s: string) => /^\d+$/.test(s) && Number(s) <= MAX_INDEX;

/** Parses a form body into nested objects and arrays; leaves stay strings. A repeated plain key becomes an array. */
export function parseFormBody(text: string): Obj {
  const root: Obj = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const segs = keySegments(key);
    if (segs.some((s) => UNSAFE_KEYS.has(s))) continue;
    let cur: Obj | unknown[] = root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const last = i === segs.length - 1;
      const next = segs[i + 1];
      if (Array.isArray(cur)) {
        const idx = seg === '' ? cur.length : isIndex(seg) ? Number(seg) : null;
        if (idx === null) break; // `a[0]=x&a[k]=y`: a named key on an array is dropped
        if (last) {
          cur[idx] = value;
          continue;
        }
        const child: unknown = (cur[idx] ??= next === '' || (next !== undefined && isIndex(next)) ? [] : {});
        if (!isObj(child) && !Array.isArray(child)) break; // `a[0]=x&a[0][b]=y`: the scalar wins
        cur = child;
        continue;
      }
      if (last) {
        const prev = cur[seg];
        cur[seg] = prev === undefined ? value : Array.isArray(prev) ? [...prev, value] : typeof prev === 'string' ? [prev, value] : prev;
      } else {
        const existing: unknown = cur[seg];
        if (isObj(existing) || Array.isArray(existing)) cur = existing;
        else cur = cur[seg] = next === '' || (next !== undefined && isIndex(next)) ? [] : {};
      }
    }
  }
  return compact(root) as Obj;
}

/** Drops holes left by sparse indices (`a[0]`, `a[2]`). */
function compact(v: unknown): unknown {
  if (Array.isArray(v)) return v.filter((x) => x !== undefined).map(compact);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, compact(x)]));
  return v;
}

/** The schema plus its `anyOf`/`oneOf`/`allOf` branches, references followed. */
function branches(schema: unknown, defs: Obj, depth = 0): Obj[] {
  const s = derefSchema(schema, defs);
  if (depth > 8) return [s];
  const out: Obj[] = [s];
  for (const k of ['anyOf', 'oneOf', 'allOf'] as const) if (Array.isArray(s[k])) for (const b of s[k] as unknown[]) out.push(...branches(b, defs, depth + 1));
  return out;
}

function typesOf(bs: Obj[]): Set<string> {
  const t = new Set<string>();
  for (const b of bs) {
    if (typeof b.type === 'string') t.add(b.type);
    else if (Array.isArray(b.type)) for (const x of b.type) if (typeof x === 'string') t.add(x);
    if (isObj(b.properties) && b.type === undefined) t.add('object');
  }
  return t;
}

function coerce(value: unknown, schema: unknown, defs: Obj, depth: number): unknown {
  if (depth > 32 || schema === undefined) return value;
  const bs = branches(schema, defs);
  if (Array.isArray(value)) {
    const items = bs.find((b) => b.items !== undefined)?.items;
    return items === undefined ? value : value.map((x) => coerce(x, items, defs, depth + 1));
  }
  if (isObj(value)) {
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      const prop = bs.map((b) => (isObj(b.properties) ? (b.properties as Obj)[k] : undefined)).find((p) => p !== undefined) ?? bs.map((b) => (isObj(b.additionalProperties) ? b.additionalProperties : undefined)).find((p) => p !== undefined);
      out[k] = coerce(v, prop, defs, depth + 1);
    }
    return out;
  }
  if (typeof value !== 'string') return value;
  const types = typesOf(bs);
  if (types.has('string') && !types.has('integer') && !types.has('number') && !types.has('boolean')) return value;
  if (types.has('integer') && /^-?\d+$/.test(value)) return Number(value);
  if (types.has('number') && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  if (types.has('boolean') && (value === 'true' || value === 'false')) return value === 'true';
  return value;
}

/** A form body as the operation's request schema reads it: nested values parsed, scalars typed. */
export function formBodyToObject(text: string, schema: JsonSchema | null): Obj {
  const parsed = parseFormBody(text);
  return schema ? (coerce(parsed, schema, defsOf(schema), 0) as Obj) : parsed;
}
