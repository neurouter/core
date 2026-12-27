/**
 * `x-mcp-header` (MCP 2026-07-28, transports/streamable-http, "Custom Headers from Tool Parameters"). A tool's
 * input schema may mark primitive arguments to be mirrored into `Mcp-Param-{Name}` request headers. A tool with an
 * invalid declaration MUST be dropped from the tool list (the client logs a warning).
 */

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 2^53 − 1
/** Keywords whose subschemas are not statically reachable through `properties` alone. */
const NON_STATIC = new Set(['items', 'prefixItems', 'additionalProperties', 'patternProperties', 'unevaluatedProperties', 'unevaluatedItems', 'contains', 'propertyNames', 'dependentSchemas', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', '$defs', 'definitions']);

export interface HeaderParam {
  /** the argument path (upstream names), from the input schema root through `properties` keys */
  path: string[];
  /** the `{Name}` part of `Mcp-Param-{Name}` */
  header: string;
}

export type HeaderScan = { ok: true; params: HeaderParam[] } | { ok: false; problem: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Validates every `x-mcp-header` in an input schema. Valid only when each one is a non-empty RFC 9110 token
 * without control characters, case-insensitively unique, on a property reached from the root through a chain of
 * `properties` keys only, whose type is a single `integer`, `string` or `boolean`. A declaration anywhere else
 * (inside `items`, a composition keyword, `if`/`then`/`else`, behind a `$ref`) makes the tool invalid.
 */
export function scanHeaderParams(inputSchema: unknown): HeaderScan {
  const params: HeaderParam[] = [];
  const seen = new Set<string>();
  let problem: string | null = null;
  const fail = (p: string) => {
    problem ??= p;
  };
  const visitStatic = (s: Obj, path: string[], depth: number): void => {
    if (depth > 64) return fail('the schema is nested too deeply');
    if ('x-mcp-header' in s) {
      if (!path.length) return fail('x-mcp-header on the schema root');
      const name = s['x-mcp-header'];
      if (typeof name !== 'string' || !name) return fail(`x-mcp-header at ${path.join('.')} must be a non-empty string`);
      if (!TOKEN.test(name)) return fail(`x-mcp-header "${name}" at ${path.join('.')} is not a valid header name token`);
      if (seen.has(name.toLowerCase())) return fail(`x-mcp-header "${name}" is declared more than once (case-insensitively)`);
      const type = s.type;
      if (typeof type !== 'string' || !['integer', 'string', 'boolean'].includes(type)) return fail(`x-mcp-header "${name}" at ${path.join('.')} must be on an integer, string or boolean property`);
      if ('$ref' in s) return fail(`x-mcp-header "${name}" at ${path.join('.')} is on a $ref property`);
      if (type === 'integer') {
        if (typeof s.minimum === 'number' && s.minimum < -MAX_SAFE) return fail(`x-mcp-header "${name}": integers must stay within ±(2^53−1)`);
        if (typeof s.maximum === 'number' && s.maximum > MAX_SAFE) return fail(`x-mcp-header "${name}": integers must stay within ±(2^53−1)`);
      }
      seen.add(name.toLowerCase());
      params.push({ path, header: name });
    }
    for (const [k, v] of Object.entries(s)) {
      if (k === 'properties' && isObj(v)) {
        for (const [prop, sub] of Object.entries(v)) if (isObj(sub)) visitStatic(sub, [...path, prop], depth + 1);
      } else if (NON_STATIC.has(k)) {
        if (containsDecl(v, 0)) fail(`x-mcp-header inside "${k}" (only properties reached through "properties" may carry one)`);
      }
    }
  };
  if (!isObj(inputSchema)) return { ok: true, params: [] };
  visitStatic(inputSchema, [], 0);
  if (problem) return { ok: false, problem };
  params.sort((a, b) => a.header.localeCompare(b.header));
  return { ok: true, params };
}

function containsDecl(v: unknown, depth: number): boolean {
  if (depth > 64 || !v || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some((x) => containsDecl(x, depth + 1));
  if ('x-mcp-header' in v) return true;
  return Object.values(v).some((x) => containsDecl(x, depth + 1));
}

/** A copy of the schema without any `x-mcp-header` keyword (the agent-visible schema). */
export function stripHeaderDecls<T>(schema: T): T {
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 128 || !v || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Obj = {};
    for (const [k, x] of Object.entries(v)) if (k !== 'x-mcp-header') out[k] = walk(x, depth + 1);
    return out;
  };
  return walk(schema, 0) as T;
}

const SENTINEL = /^=\?base64\?.*\?=$/i;

/**
 * The header value for a parameter value: strings as-is, integers in decimal, booleans as `true` / `false`. A value
 * that is not safe as a plain header value (non-ASCII, a control character, leading or trailing whitespace), or
 * that looks like the encoded form itself, is sent as `=?base64?{base64 of its UTF-8}?=`. Also used for `Mcp-Name`.
 */
export function encodeHeaderValue(value: string | number | boolean): string {
  const plain = typeof value === 'string' ? value : typeof value === 'boolean' ? (value ? 'true' : 'false') : Number.isInteger(value) ? String(value) : String(value);
  const safe = /^[\x20-\x7e]*$/.test(plain) && plain === plain.trim() && !SENTINEL.test(plain);
  return safe ? plain : `=?base64?${Buffer.from(plain, 'utf8').toString('base64')}?=`;
}

/**
 * `Mcp-Param-*` headers for a call: the value at each declared path, encoded; a path whose value is absent or null
 * sends no header. A value of the wrong type (the call's own validation should have caught it) sends no header.
 */
export function headerParamHeaders(params: HeaderParam[] | undefined, args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of params ?? []) {
    let v: unknown = args;
    for (const seg of p.path) v = isObj(v) ? v[seg] : undefined;
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isInteger(v) && Math.abs(v) <= MAX_SAFE)) out[`Mcp-Param-${p.header}`] = encodeHeaderValue(v);
  }
  return out;
}
