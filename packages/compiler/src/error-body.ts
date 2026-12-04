/**
 * Errors carried by 2xx responses (`HttpBinding.errorBody`). Some APIs answer HTTP 200 for failures and say so in the
 * body: Slack's `{"ok": false, "error": "missing_scope", "needed": "channels:read"}`. A rule names the predicate
 * (`when`) and where the API's code and message are; the data plane turns a match into an error envelope (code,
 * message, retry) and audits the call as failed.
 *
 * `when`: `<path> == <literal>`, `<path> != <literal>`, or `<path>` alone (present and not null, false, 0 or "").
 * Paths are dot paths (`ok`, `$.error`, `meta.status`, `errors.0.code`). Literals are JSON scalars (`false`, `null`,
 * `0`, `"failed"`, `'failed'`) or a bare word, read as a string (`status == error`).
 */
import type { ErrorBodyRule, JsonSchema } from '@neurouter/shared';
import { isObj, type Obj } from './util.js';

export interface ErrorWhen {
  path: string[];
  op: '==' | '!=' | 'truthy';
  value?: unknown;
}

const PATH = String.raw`(?:\$\.)?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*`;
const WHEN_RE = new RegExp(String.raw`^\s*(${PATH})\s*(?:(==|!=)\s*(.+?))?\s*$`);

/** The dot path segments of `a.b`, `$.a.b`; null when it is not a path. */
export function parseBodyPath(path: string): string[] | null {
  const m = new RegExp(`^\\s*(${PATH})\\s*$`).exec(path);
  return m ? m[1]!.replace(/^\$\./, '').split('.') : null;
}

/** Parses `when`; null when it is not one of the three forms. */
export function parseErrorWhen(when: string): ErrorWhen | null {
  const m = WHEN_RE.exec(when);
  if (!m) return null;
  const path = m[1]!.replace(/^\$\./, '').split('.');
  if (!m[2]) return { path, op: 'truthy' };
  const raw = m[3]!.trim();
  let value: unknown;
  if (/^'.*'$/.test(raw)) value = raw.slice(1, -1);
  else {
    try {
      value = JSON.parse(raw);
    } catch {
      if (!/^[A-Za-z0-9_.:-]+$/.test(raw)) return null;
      value = raw;
    }
    if (value !== null && typeof value === 'object') return null;
  }
  return { path, op: m[2] as '==' | '!=', value };
}

function at(body: unknown, path: string[]): unknown {
  let cur: unknown = body;
  for (const seg of path) {
    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)];
    else if (isObj(cur)) cur = cur[seg];
    else return undefined;
  }
  return cur;
}

function scalarText(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

export interface BodyError {
  /** the API's error code (from `code`), or null */
  code: string | null;
  /** the API's message (from `message`), else the code */
  message: string | null;
  /** short `key: value` details from the body's other top-level scalars (`needed: channels:read`) */
  details: string[];
  /** the HTTP status the error is treated as */
  status: number;
}

/**
 * The HTTP status an API error code means, from its wording (when the rule's `status` map does not name it):
 * rate limits 429, sign-in problems 401, scopes and permissions 403, missing things 404, conflicts 409, server-side
 * failures 500/503, everything else 400 (the request was rejected).
 */
export function statusOfErrorCode(code: string | null): number {
  const c = (code ?? '').toLowerCase();
  if (/rate.?limit|too.?many|throttl|quota/.test(c)) return 429;
  if (/scope|permission|forbidden|access.?denied|not.?allowed|not.?permitted|restricted|insufficient/.test(c)) return 403;
  if (/not.?authed|not.?authenticated|invalid.?auth|unauthori[sz]ed|(invalid|expired|revoked).?token|token.?(invalid|expired|revoked)|account.?inactive|invalid.?api.?key/.test(c)) return 401;
  if (/not.?found|no.?such|does.?not.?exist|^unknown_|_missing$|deleted/.test(c)) return 404;
  if (/conflict|already|duplicate|exists|taken/.test(c)) return 409;
  if (/unavailable|maintenance|timeout|timed.?out/.test(c)) return 503;
  if (/internal|fatal|server.?error/.test(c)) return 500;
  return 400;
}

const MAX_DETAILS = 3;
const MAX_DETAIL = 120;

/** The error a 2xx body carries under `rule`, or null when the predicate does not match (or the rule is invalid). */
export function matchErrorBody(rule: ErrorBodyRule, body: unknown): BodyError | null {
  if (!isObj(body)) return null;
  const when = parseErrorWhen(rule.when);
  if (!when) return null;
  const v = at(body, when.path);
  const hit = when.op === 'truthy' ? v !== undefined && v !== null && v !== false && v !== 0 && v !== '' : when.op === '==' ? v === when.value : v !== undefined && v !== when.value;
  if (!hit) return null;
  const codePath = rule.code ? parseBodyPath(rule.code) : null;
  const msgPath = rule.message ? parseBodyPath(rule.message) : null;
  const code = codePath ? scalarText(at(body, codePath)) : null;
  const message = (msgPath ? scalarText(at(body, msgPath)) : null) ?? code;
  const used = new Set([when.path[0], codePath?.[0], msgPath?.[0], 'ok'].filter((x): x is string => typeof x === 'string'));
  const details: string[] = [];
  for (const [k, x] of Object.entries(body as Obj)) {
    if (details.length >= MAX_DETAILS) break;
    if (used.has(k)) continue;
    const t = typeof x === 'string' || typeof x === 'number' ? scalarText(x) : null;
    if (t === null) continue;
    details.push(`${k}: ${t.length > MAX_DETAIL ? `${t.slice(0, MAX_DETAIL - 1)}…` : t}`);
  }
  const mapped = code !== null ? rule.status?.[code] : undefined;
  return { code, message, details, status: mapped ?? statusOfErrorCode(code) };
}

/** A problem with an overlay `response.error` rule, or null when it is usable. */
export function errorRuleProblem(rule: { when: string; code?: string; message?: string }): string | null {
  if (!parseErrorWhen(rule.when)) return `when "${rule.when}" is not "<path> == <value>", "<path> != <value>" or "<path>"`;
  if (rule.code !== undefined && !parseBodyPath(rule.code)) return `code "${rule.code}" is not a dot path`;
  if (rule.message !== undefined && !parseBodyPath(rule.message)) return `message "${rule.message}" is not a dot path`;
  return null;
}

/* ------------------------------------------------------------------ compile-time detection */

function isBooleanSchema(s: unknown): boolean {
  if (!isObj(s)) return false;
  if (s.type === 'boolean') return true;
  return Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every((x) => typeof x === 'boolean');
}

function isStringSchema(s: unknown): boolean {
  if (!isObj(s)) return false;
  if (s.type === 'string') return true;
  return Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every((x) => typeof x === 'string');
}

function topProps(s: unknown): Obj {
  return isObj(s) && isObj(s.properties) ? s.properties : {};
}

/**
 * The top-level properties of each shape a success schema allows: the schema's own, or, for a schema that is a
 * choice of shapes (a draft-4 tuple converted to `anyOf`: Slack's `pins.list`, `reactions.get`, `users.identity`),
 * each branch's. A schema wrapped for MCP (`x-neurouter-wrapped`) is read through the wrapper. Empty when a branch
 * is not an object with properties.
 */
function successShapes(success: unknown): Obj[] {
  if (!isObj(success)) return [];
  const defs = isObj(success.$defs) ? success.$defs : {};
  const deref = (s: unknown): unknown => {
    for (let i = 0; i < 8 && isObj(s) && typeof s.$ref === 'string' && s.$ref.startsWith('#/$defs/'); i++) s = defs[s.$ref.slice('#/$defs/'.length)];
    return s;
  };
  let s = deref(success);
  const wrapped = isObj(s) ? s['x-neurouter-wrapped'] : undefined;
  if (isObj(s) && typeof wrapped === 'string' && isObj(topProps(s)[wrapped])) s = deref(topProps(s)[wrapped]);
  if (!isObj(s)) return [];
  if (isObj(s.properties) && Object.keys(s.properties).length) return [s.properties];
  const branches = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : null;
  if (!branches?.length) return [];
  const shapes = branches.map((b) => topProps(deref(b)));
  return shapes.every((p) => Object.keys(p).length) ? shapes : [];
}

/** Whether a success schema declares a top-level `ok` (in any shape it allows): worth reading its error schemas. */
export function declaresOk(success: JsonSchema | undefined): boolean {
  return successShapes(success).some((p) => 'ok' in p);
}

/**
 * Slack's pattern, conservatively: the success schema has a top-level boolean `ok` (in every shape it allows, when
 * it is a choice of shapes), and a string `error` sits next to it, in the success schema or in an error response's
 * schema that has the boolean `ok` too (Slack declares `{ok: false, error}` under `default`), or an error response's
 * `ok` can only be `false`. Anything else is left to an overlay rule.
 */
export function detectErrorBody(success: JsonSchema | undefined, errorSchemas: JsonSchema[]): ErrorBodyRule | null {
  const shapes = successShapes(success);
  if (!shapes.length) return null;
  for (const props of shapes) {
    const ok = props.ok;
    if (!isBooleanSchema(ok)) return null;
    // `ok` that can only be false is not a success flag
    if (isObj(ok) && Array.isArray(ok.enum) && !ok.enum.includes(true)) return null;
  }
  // an error schema whose `ok` can only be false says the same without declaring `error` (73 of Slack's 174 methods)
  const onlyFalse = (s: unknown) => isObj(s) && Array.isArray(s.enum) && s.enum.length > 0 && s.enum.every((x) => x === false);
  const hasError = shapes.some((p) => isStringSchema(p.error)) || errorSchemas.some((s) => isBooleanSchema(topProps(s).ok) && (isStringSchema(topProps(s).error) || onlyFalse(topProps(s).ok)));
  if (!hasError) return null;
  return { when: 'ok == false', code: 'error', source: 'detected' };
}
