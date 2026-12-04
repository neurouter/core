import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';

const addFormats = addFormatsImport as unknown as (ajv: Ajv2020) => Ajv2020;

const MAX_DEPTH = 32;
const MAX_SUBSCHEMAS = 2000;

function measure(schema: unknown, depth = 0, acc = { count: 0, maxDepth: 0 }): { count: number; maxDepth: number } {
  if (!schema || typeof schema !== 'object') return acc;
  acc.count++;
  acc.maxDepth = Math.max(acc.maxDepth, depth);
  if (acc.count > MAX_SUBSCHEMAS || depth > MAX_DEPTH) return acc;
  for (const v of Array.isArray(schema) ? schema : Object.values(schema)) measure(v, depth + 1, acc);
  return acc;
}

/**
 * A failed check: v1 message lines, plus the structured failures the contract-2 error builder uses. A passing check
 * after coercion carries the coerced arguments (`value`) and the JSON pointers it changed (`coerced`).
 */
export type ArgCheck = { ok: true; value?: Record<string, unknown>; coerced?: string[] } | { ok: false; errors: string[]; issues: Array<{ path: string; keyword: string; params: Record<string, unknown>; message: string }> };

const NO = Symbol('no coercion');
const INTEGER = /^-?\d+$/;
const NUMBER = /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

/** A scalar that reads the same joined into a comma list: a finite number, a boolean, a string without a comma. */
const listable = (x: unknown): boolean => (typeof x === 'number' && Number.isFinite(x)) || typeof x === 'boolean' || (typeof x === 'string' && !x.includes(','));

/**
 * A scalar the agent sent in the other natural spelling, read as the type the schema wants: a number or boolean
 * where a string is wanted (`latitude: 60.17` for Open-Meteo's string `latitude`), a numeric string where a number
 * or integer is wanted, `"true"`/`"false"` for a boolean, and one scalar where an array is wanted (`[value]`).
 * An argument (`topLevel`) that is a list of scalars where a string is wanted is the comma list such a string holds
 * (`latitude: [60.17, 61.5]` → `"60.17,61.5"`, Open-Meteo's "multiple coordinates can be comma separated"): the
 * spelling OpenAPI gives a list in a query (`style: form`, `explode: false`). Objects, nested lists and null are
 * never coerced.
 */
function coerceScalar(v: unknown, want: string[], topLevel = false): unknown {
  if (topLevel && Array.isArray(v) && want.includes('string') && v.length > 0 && v.every(listable)) return v.map(String).join(',');
  if (v === null || v === undefined || typeof v === 'object') return NO;
  for (const t of want) {
    if (t === 'string' && ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean')) return String(v);
    if (t === 'integer' && typeof v === 'string' && INTEGER.test(v.trim()) && Number.isSafeInteger(Number(v))) return Number(v);
    if (t === 'number' && typeof v === 'string' && NUMBER.test(v.trim())) return Number(v);
    if (t === 'boolean' && typeof v === 'string' && /^(true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === 'true';
  }
  if (want.includes('array')) return [v];
  return NO;
}

function pointerPath(p: string): string[] {
  return p
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function getAt(root: unknown, path: string[]): unknown {
  let cur = root;
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

function setAt(root: unknown, path: string[], value: unknown): void {
  let cur = root as Record<string, unknown>;
  for (const k of path.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
  cur[path.at(-1)!] = value;
}

/**
 * Valid, or invalid only on `format` (P1b-08): a format is an annotation (JSON Schema 2020-12's default), not a
 * gate. Specs declare `date-time` where the API takes `YYYY-MM-DD` (Twilio `DateSent`) or `now` (Asana
 * `completed_since`); the API is the judge of its own values, and its error comes back as `upstream_rejected`.
 */
function passes(v: ValidateFunction, args: unknown): boolean {
  return v(args) || (v.errors ?? []).every((e) => e.keyword === 'format');
}

/**
 * Validates `call_tool` arguments against the PINNED input schema (backend §5.6 step 3):
 * JSON Schema 2020-12 via Ajv, compiled once per pinned hash, with depth/size limits and no
 * remote `$ref` resolution (an unresolvable schema fails closed).
 */
export class ArgValidator {
  private readonly ajv: Ajv2020;
  private readonly cache = new Map<string, ValidateFunction | Error>();

  constructor() {
    this.ajv = new Ajv2020({ strict: false, allErrors: true, validateSchema: false, allowUnionTypes: true, loopRequired: 200, loopEnum: 200 });
    addFormats(this.ajv);
  }

  private compile(hash: string, schema: Record<string, unknown>): ValidateFunction | Error {
    const hit = this.cache.get(hash);
    if (hit) return hit;
    let out: ValidateFunction | Error;
    const m = measure(schema);
    if (m.count > MAX_SUBSCHEMAS || m.maxDepth > MAX_DEPTH) {
      out = new Error('Tool input schema exceeds the gateway limits');
    } else {
      try {
        const { $schema: _ignored, $id: _id, ...rest } = schema;
        out = this.ajv.compile(rest);
      } catch (err) {
        out = new Error(`Tool input schema cannot be compiled: ${(err as Error).message.slice(0, 200)}`);
      }
    }
    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(hash, out);
    return out;
  }

  check(hash: string, schema: Record<string, unknown>, args: unknown): ArgCheck {
    const v = this.compile(hash, schema);
    if (v instanceof Error) return { ok: false, errors: [v.message], issues: [] };
    if (passes(v, args)) return { ok: true };
    const errs = (v.errors ?? []).filter((e) => e.keyword !== 'format').slice(0, 20);
    const coerced = this.coerce(v, args);
    if (coerced) return { ok: true, ...coerced };
    return {
      ok: false,
      errors: errs.map((e) => `${e.instancePath || '(root)'} ${e.message ?? 'is invalid'}`.trim()),
      issues: errs.map((e) => ({ path: e.instancePath, keyword: e.keyword, params: (e.params ?? {}) as Record<string, unknown>, message: e.message ?? 'is invalid' })),
    };
  }

  /**
   * Arguments that fail only on scalar types the agent spelled the other natural way (see `coerceScalar`), coerced
   * until they pass (a scalar wrapped in an array may need its items coerced next: up to 3 rounds). Null when
   * coercion does not make them valid; the caller then reports the original errors.
   */
  private coerce(v: ValidateFunction, args: unknown): { value: Record<string, unknown>; coerced: string[] } | null {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
    let cur = args as Record<string, unknown>;
    const changed = new Set<string>();
    for (let round = 0; round < 3; round++) {
      const typeErrors = (v.errors ?? []).filter((e) => e.keyword === 'type' && e.instancePath !== '');
      if (!typeErrors.length) return null;
      const next = structuredClone(cur);
      const done = new Set<string>();
      for (const e of typeErrors) {
        if (done.has(e.instancePath)) continue;
        const path = pointerPath(e.instancePath);
        const want = String((e.params as { type?: unknown }).type ?? '').split(',');
        const value = coerceScalar(getAt(cur, path), want, path.length === 1);
        if (value === NO) continue;
        setAt(next, path, value);
        done.add(e.instancePath);
        changed.add(e.instancePath);
      }
      if (!done.size) return null;
      cur = next;
      if (passes(v, cur)) return { value: cur, coerced: [...changed] };
    }
    return null;
  }
}
