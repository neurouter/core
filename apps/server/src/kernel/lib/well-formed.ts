/**
 * Well-formed Unicode in JSON-like values. A JS string can hold a lone UTF-16 surrogate (JSON text can spell one as
 * `"\ud800"`), but such a string has no UTF-8 encoding and RFC 8785 canonical JSON refuses it. Request inputs are
 * checked with `findIllFormed` (and refused); data that must be stored and hashed anyway (audit rows, upstream
 * responses) is made well-formed with `toWellFormedJson` (each lone surrogate becomes U+FFFD, as
 * `String.prototype.toWellFormed` does).
 */

/** Limits of a request-value walk: deeper or larger values are refused, so the walk itself stays cheap. */
export interface WalkLimits {
  maxDepth: number;
  maxNodes: number;
}

/** MCP tool arguments: deeper than any real API argument, and far more values than a 4 MiB body can usefully carry. */
export const ARG_LIMITS: WalkLimits = { maxDepth: 128, maxNodes: 1_000_000 };

export type IllFormedProblem = 'lone_surrogate' | 'too_deep' | 'too_large';

export interface IllFormed {
  /** where: object keys and array indexes from the root (a key that is itself ill-formed is the last segment) */
  path: Array<string | number>;
  problem: IllFormedProblem;
}

const isPlainObject = (v: object): boolean => {
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
};

/**
 * The first string (value or object key) that is not well-formed UTF-16, or the first place the value is deeper or
 * larger than `limits`; null when the value is fine. Iterative (no recursion limit), plain objects and arrays only.
 */
export function findIllFormed(value: unknown, limits: WalkLimits = ARG_LIMITS): IllFormed | null {
  const stack: Array<{ v: unknown; path: Array<string | number> }> = [{ v: value, path: [] }];
  let nodes = 0;
  while (stack.length) {
    const { v, path } = stack.pop()!;
    if (++nodes > limits.maxNodes) return { path, problem: 'too_large' };
    if (typeof v === 'string') {
      if (!v.isWellFormed()) return { path, problem: 'lone_surrogate' };
      continue;
    }
    if (v === null || typeof v !== 'object') continue;
    if (path.length >= limits.maxDepth) return { path, problem: 'too_deep' };
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], path: [...path, i] });
      continue;
    }
    if (!isPlainObject(v)) continue;
    const keys = Object.keys(v);
    for (const k of keys) if (!k.isWellFormed()) return { path: [...path, k], problem: 'lone_surrogate' };
    for (let i = keys.length - 1; i >= 0; i--) stack.push({ v: (v as Record<string, unknown>)[keys[i]!], path: [...path, keys[i]!] });
  }
  return null;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** The string with each lone surrogate spelled `\uXXXX` (safe to show, log and hash; tells the caller what was sent). */
export function printable(s: string): string {
  return s.isWellFormed() ? s : s.replace(LONE_SURROGATE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** RFC 6901 JSON pointer of a path, each segment `printable`. */
export function pointerOf(path: ReadonlyArray<string | number>): string {
  return path.map((p) => `/${printable(String(p)).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');
}

/** "is not valid Unicode text …" for a finding: what the caller sees after the path. */
export function illFormedText(f: IllFormed, limits: WalkLimits = ARG_LIMITS): string {
  if (f.problem === 'too_deep') return `is nested more than ${limits.maxDepth} levels deep`;
  if (f.problem === 'too_large') return `holds more than ${limits.maxNodes} values`;
  return 'is not valid Unicode text (it contains a lone UTF-16 surrogate)';
}

/**
 * The value with every string (values and object keys) well-formed: each lone surrogate replaced by U+FFFD. Returns
 * the value itself when nothing changes (no copy on the common path). Only plain objects and arrays are walked;
 * other objects (Date, Buffer) are kept as they are. Two keys that differ only in their lone surrogates collapse
 * into one (the later wins).
 */
export function toWellFormedJson<T>(value: T): T {
  return wf(value) as T;
}

function wf(v: unknown): unknown {
  if (typeof v === 'string') return v.isWellFormed() ? v : v.toWellFormed();
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const x: unknown = v[i];
      const y = wf(x);
      if (out === null && y !== x) out = v.slice(0, i);
      if (out !== null) out.push(y);
    }
    return out ?? v;
  }
  if (!isPlainObject(v)) return v;
  const src = v as Record<string, unknown>;
  const keys = Object.keys(src);
  let out: Record<string, unknown> | null = null;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const k2 = k.isWellFormed() ? k : k.toWellFormed();
    const x = src[k];
    const y = wf(x);
    if (out === null && (y !== x || k2 !== k)) {
      out = {};
      for (let j = 0; j < i; j++) define(out, keys[j]!, src[keys[j]!]);
    }
    if (out !== null) define(out, k2, y);
  }
  return out ?? v;
}

/** Own data property (a `__proto__` key stays a key). */
function define(o: Record<string, unknown>, k: string, v: unknown): void {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}

/** `s` cut to at most `max` UTF-16 units without splitting a surrogate pair, and well-formed. */
export function cutWellFormed(s: string, max: number): string {
  let out = s.length > max ? s.slice(0, max) : s;
  if (out.length < s.length) {
    const last = out.charCodeAt(out.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  }
  return out.isWellFormed() ? out : out.toWellFormed();
}
