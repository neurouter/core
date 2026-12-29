/**
 * OpenAPI 3.x → tool model (backend spec §8.2). Input: an OAS 3.1 document (already upgraded).
 */
import type { Diagnostic, HttpBinding, HttpParam, JsonSchema, ToolDef, ToolExample } from '@neurouter/shared';
import { destructiveVerb, nameFromMethodPath, snakeCase, toToolName, uniquify } from '../naming.js';
import { escapePointer, isObj, type Obj } from '../util.js';
import { OUTPUT_SCHEMA_LIMITS, SchemaResolver } from './schema.js';
import { declaresOk, detectErrorBody } from '../error-body.js';

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head'] as const;
const SKIPPED = ['options', 'trace'];
const MAX_DESC = 1024;
const MAX_SPREAD = 20;

export interface OpenApiCompileOutput {
  tools: ToolDef[];
  diagnostics: Diagnostic[];
  operationCount: number;
  title: string;
  apiVersion: string | null;
  serverUrl: string | null;
  /** The credential the API's security schemes ask for (environment hint); null without a usable scheme. */
  authHint: AuthHint | null;
}

/**
 * How an environment would send the API's credential, from its security schemes: `bearer` (http bearer, OAuth 2,
 * OpenID Connect: the token goes in `Authorization: Bearer`), `basic` (http basic), `header` or `query` (an apiKey
 * scheme, with the header or parameter name).
 */
export interface AuthHint {
  type: 'bearer' | 'basic' | 'header' | 'query';
  /** the header (`header`) or query parameter (`query`) that carries the key; null for bearer and basic */
  name: string | null;
}

/** One security scheme as an `AuthHint`, or null for a scheme an environment cannot fill (cookie, mutual TLS, …). */
function schemeHint(s: unknown): AuthHint | null {
  if (!isObj(s)) return null;
  if (s.type === 'http' && typeof s.scheme === 'string') {
    const scheme = s.scheme.toLowerCase();
    return scheme === 'bearer' ? { type: 'bearer', name: null } : scheme === 'basic' ? { type: 'basic', name: null } : null;
  }
  if (s.type === 'apiKey' && typeof s.name === 'string' && s.name) {
    if (s.in === 'header') return /^authorization$/i.test(s.name) ? { type: 'bearer', name: null } : { type: 'header', name: s.name };
    if (s.in === 'query') return { type: 'query', name: s.name };
    return null;
  }
  if (s.type === 'oauth2' || s.type === 'openIdConnect') return { type: 'bearer', name: null };
  return null;
}

/**
 * The scheme an environment should use (P1b-14): of the schemes the operations require (their own `security`, else
 * the document's), the one most operations accept; a direct credential (http, apiKey) before an OAuth flow, whose
 * token the user has to obtain first. Without requirements, the only scheme the document declares.
 */
export function authHintOf(doc: Obj, requirements: Array<Array<Record<string, string[]>>>): AuthHint | null {
  const schemes = isObj(doc.components) && isObj(doc.components.securitySchemes) ? doc.components.securitySchemes : {};
  const counts = new Map<string, number>();
  for (const reqs of requirements) {
    const names = new Set(reqs.filter(isObj).flatMap((r) => Object.keys(r)));
    for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  if (!counts.size) {
    const declared = Object.keys(schemes);
    if (declared.length === 1) counts.set(declared[0]!, 1);
  }
  const direct = (n: string) => (isObj(schemes[n]) && (schemes[n].type === 'http' || schemes[n].type === 'apiKey') ? 1 : 0);
  const ranked = [...counts.entries()].sort((a, b) => direct(b[0]) - direct(a[0]) || b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [n] of ranked) {
    const h = schemeHint(schemes[n]);
    if (h) return h;
  }
  return null;
}

/** A Markdown link target: `(url)` or `(url "title")`, one level of parentheses inside the URL. */
const MD_TARGET = String.raw`\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)`;
const MD_IMAGE = new RegExp(String.raw`!\[[^\]]*\]${MD_TARGET}`, 'g');
const MD_LINK = new RegExp(String.raw`\[((?:[^[\]]|\[[^[\]]*\])*)\]${MD_TARGET}`, 'g');

export function cleanDescription(summary: unknown, description: unknown, fallback: string): { text: string; fromSpec: boolean } {
  const parts = [summary, description].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
  if (parts.length === 2 && parts[1]!.startsWith(parts[0]!)) parts.shift();
  let text = parts.join('\n\n');
  if (!text) return { text: fallback, fromSpec: false };
  text = text
    // a table (Asana's per-field "Field | Required Scope" list) and an inline icon are reference markup, not prose:
    // stripped of their tags, their cells read as the tool's purpose ("Field Required Scope", P7)
    .replace(/<table[\s>][\s\S]*?<\/table>/gi, '')
    .replace(/<svg[\s>][\s\S]*?<\/svg>/gi, '')
    .replace(/<\/?(?:p|br|hr|div|span|code|pre|b|i|em|strong|a|ul|ol|li|h\d|table|thead|tbody|tr|td|th|details|summary|img|sup|sub|blockquote)(?:\s[^>]*)?\/?>/gi, '')
    // Markdown links keep their text, images go: `[List repository issues](https://…)` read as the tool's purpose
    // with the URL in it (a large REST API's descriptions link every related operation)
    .replace(MD_IMAGE, '')
    .replace(MD_LINK, '$1')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > MAX_DESC) text = `${text.slice(0, MAX_DESC - 1)}…`;
  return { text, fromSpec: true };
}

function firstSentence(text: string): string {
  const line = text.split('\n')[0] ?? text;
  const m = /^(.{1,200}?[.!?])(\s|$)/.exec(line);
  return (m ? m[1]! : line.slice(0, 120)).trim();
}

function titleFrom(summary: unknown, name: string): string {
  if (typeof summary === 'string' && summary.trim()) return firstSentence(summary.trim()).replace(/\.$/, '');
  const words = name.split('_').join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The first media type of `content` that matches `prefer`, in that order (`+json`: any `*\/*+json`). A `?` suffix
 * (`*\/*?`) matches only when the media type carries a schema.
 */
function pickMedia(content: unknown, prefer: string[]): { type: string; media: Obj } | null {
  if (!isObj(content)) return null;
  for (const raw of prefer) {
    const needsSchema = raw.endsWith('?');
    const p = needsSchema ? raw.slice(0, -1) : raw;
    for (const [type, media] of Object.entries(content)) {
      const base = type.split(';')[0]!.trim().toLowerCase();
      if ((p === '+json' ? base.endsWith('+json') : base === p) && isObj(media) && (!needsSchema || isObj(media.schema))) return { type: base, media };
    }
  }
  return null;
}

/** A form body's OpenAPI `encoding` (per property): only `style` and `explode`; undefined when none is set. */
function formEncoding(encoding: unknown): NonNullable<HttpBinding['body']>['encoding'] {
  if (!isObj(encoding)) return undefined;
  const out: NonNullable<NonNullable<HttpBinding['body']>['encoding']> = {};
  for (const [k, e] of Object.entries(encoding)) {
    if (!isObj(e)) continue;
    const style = typeof e.style === 'string' ? e.style : undefined;
    const explode = typeof e.explode === 'boolean' ? e.explode : undefined;
    if (style !== undefined || explode !== undefined) out[k] = { ...(style !== undefined ? { style } : {}), ...(explode !== undefined ? { explode } : {}) };
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Response media types for the output schema, best first: JSON, then wildcards and JSON-ish types that declare a
 * schema (many specs put the JSON schema under `*\/*`, e.g. springdoc's default). XML, CSV and other concrete
 * non-JSON types get no output schema.
 */
const RESPONSE_MEDIA = ['application/json', '+json', 'text/json?', '*/*?', 'application/*?'];

/**
 * Credential parameters (§8.2.5). Spec authors often declare the credential as a parameter; the gateway sets it from
 * the environment's auth (bearer, header, query, basic, OAuth), so the agent must neither see nor send it. A header,
 * query or cookie parameter is a credential when:
 *
 * 1. scheme: it is the carrier of a declared security scheme: an `apiKey` scheme's `name` in its `in`; and always the
 *    `Authorization`, `Proxy-Authorization` and `Cookie` headers (http, oauth2 and openIdConnect schemes);
 * 2. name: a header or query parameter whose name is a credential by convention, whatever its description:
 *    `access_token` (RFC 6750 §2.3), `oauth_token`, `api_key`, `apikey`, `auth_token`, `api_token` (also with `-` and an
 *    `x-` prefix, so `X-API-Key`);
 * 3. name + evidence: a header or query parameter named `token` or `key` only when its description calls it a
 *    credential (authentication, authorization, credential, API key, access token, bearer, OAuth, secret) or a
 *    security scheme's description names it in quotes (`` `key` ``). Both names are ordinary data in many APIs (a
 *    cache key, a package or verification token), so the name alone never strips them.
 *
 * Path parameters are never stripped. Rules 2 and 3 also apply to the top-level fields of a form body, where Swagger
 * 2.0 `formData` credentials end up after conversion (Slack's `token`).
 */
const CREDENTIAL_NAMES = new Set(['access_token', 'oauth_token', 'api_key', 'apikey', 'auth_token', 'api_token']);
const CREDENTIAL_IF_DESCRIBED = new Set(['token', 'key']);
const CREDENTIAL_DESCRIPTION_RE = /\b(auth\w*|credentials?|api[ _-]?key|access[ _-]?token|bearer|oauth\w*|secret)\b/i;

type CredentialReason = 'scheme' | 'name' | 'description';

class CredentialParams {
  private readonly scheme = { header: new Set(['authorization', 'cookie', 'proxy-authorization']), query: new Set<string>(), cookie: new Set<string>() };
  private readonly schemeText: string;

  constructor(doc: Obj) {
    const schemes = isObj(doc.components) && isObj(doc.components.securitySchemes) ? doc.components.securitySchemes : {};
    const texts: string[] = [];
    for (const s of Object.values(schemes)) {
      if (!isObj(s)) continue;
      if (typeof s.description === 'string') texts.push(s.description);
      if (s.type === 'apiKey' && typeof s.name === 'string') {
        const where = s.in === 'query' ? this.scheme.query : s.in === 'cookie' ? this.scheme.cookie : this.scheme.header;
        where.add(s.name.toLowerCase());
      }
    }
    this.schemeText = texts.join('\n');
  }

  /** Why the parameter is a credential, or null when it is not. `where` is the parameter's `in` ('body' for a form field). */
  reason(where: string, name: string, description: unknown): CredentialReason | null {
    const lname = name.toLowerCase();
    if ((where === 'header' || where === 'query' || where === 'cookie') && this.scheme[where].has(lname)) return 'scheme';
    if (where !== 'header' && where !== 'query' && where !== 'body') return null;
    const norm = lname.replace(/-/g, '_').replace(/^x_/, '');
    if (CREDENTIAL_NAMES.has(norm)) return 'name';
    if (!CREDENTIAL_IF_DESCRIBED.has(norm)) return null;
    if (typeof description === 'string' && CREDENTIAL_DESCRIPTION_RE.test(description)) return 'description';
    if (this.schemeText && new RegExp(`[\`'"]${lname}[\`'"]`, 'i').test(this.schemeText)) return 'description';
    return null;
  }
}

const CREDENTIAL_WHY: Record<CredentialReason, string> = {
  scheme: 'a security scheme or the Authorization/Cookie header',
  name: 'a credential by its name',
  description: 'a credential by its name and description',
};

/**
 * The first absolute, untemplated `http(s)` URL of a `servers` list (OpenAPI 3: document, path item or operation
 * level), without a trailing slash. Relative and templated URLs give null (the environment's base URL decides).
 */
export function absoluteServerUrl(servers: unknown): string | null {
  if (!Array.isArray(servers)) return null;
  const first = servers[0];
  const url = isObj(first) && typeof first.url === 'string' ? first.url.trim() : '';
  if (!/^https?:\/\/[^/{}]+/i.test(url) || url.includes('{')) return null;
  return url.replace(/\/+$/, '');
}

function exampleOf(p: Obj, schema: Obj): unknown {
  if (p.example !== undefined) return p.example;
  if (isObj(p.examples)) {
    const first = Object.values(p.examples)[0];
    if (isObj(first) && first.value !== undefined) return first.value;
  }
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  return undefined;
}

/**
 * The argument name of a parameter: snake case, with a trailing comparison operator spelled out, so range filters
 * declared as separate parameters stay separate arguments (Twilio `DateSent`, `DateSent<`, `DateSent>` →
 * `date_sent`, `date_sent_before`, `date_sent_after`; on non-date parameters `_max`/`_min`). The binding keeps the
 * exact upstream name.
 */
export function paramArgName(name: string, schema: unknown): string {
  const m = /^(.*?[A-Za-z0-9\]])\s*(<=?|>=?)$/.exec(name);
  if (!m) return snakeCase(name) || 'param';
  const s = isObj(schema) ? schema : {};
  const dated = s.format === 'date' || s.format === 'date-time' || /date|time|_at$|At$/.test(m[1]!);
  const word = m[2]!.startsWith('<') ? (dated ? 'before' : 'max') : dated ? 'after' : 'min';
  return `${snakeCase(m[1]!) || 'param'}_${word}`;
}

function detectPagination(paramNames: string[], responses: Obj, resolver: SchemaResolver): HttpBinding['pagination'] | undefined {
  for (const r of Object.values(responses)) {
    const res = resolver.deref<Obj>(r);
    if (isObj(res) && isObj(res.headers) && Object.keys(res.headers).some((h) => h.toLowerCase() === 'link')) return { style: 'link' };
  }
  const lower = paramNames.map((n) => n.toLowerCase());
  const cursor = lower.find((n) => ['cursor', 'page_token', 'pagetoken', 'after', 'next_token'].includes(n));
  if (cursor) return { style: 'cursor', param: cursor };
  if (lower.includes('page') && (lower.includes('per_page') || lower.includes('page_size') || lower.includes('pagesize'))) return { style: 'page', param: 'page' };
  if (lower.includes('offset') && lower.includes('limit')) return { style: 'offset', param: 'offset' };
  return undefined;
}

export function compileOpenApi(doc: Obj, opts: { maxTools: number }): OpenApiCompileOutput {
  const resolver = new SchemaResolver(doc);
  const diagnostics: Diagnostic[] = [];
  const info = isObj(doc.info) ? doc.info : {};
  const title = typeof info.title === 'string' ? info.title : 'API';
  const apiVersion = typeof info.version === 'string' ? info.version : null;
  const servers = Array.isArray(doc.servers) ? doc.servers : [];
  let serverUrl = isObj(servers[0]) && typeof servers[0].url === 'string' ? servers[0].url : null;
  // path-level and operation-level `servers` (OpenAPI 3): draft index → that operation's server URL
  const opServers = new Map<number, string>();
  const credentials = new CredentialParams(doc);
  // stripped credentials, one diagnostic per parameter: `in:name` → reason and operations
  const stripped = new Map<string, { where: string; name: string; reason: CredentialReason; ops: string[] }>();
  const strip = (where: string, name: string, reason: CredentialReason, op: string) => {
    const k = `${where}:${name}`;
    const e = stripped.get(k) ?? { where, name, reason, ops: [] };
    e.ops.push(op);
    stripped.set(k, e);
  };
  const globalSecurity = Array.isArray(doc.security) ? (doc.security as Array<Record<string, string[]>>) : [];

  const drafts: Array<Omit<ToolDef, 'name' | 'pySignature' | 'defHash'> & { baseName: string }> = [];
  let operationCount = 0;
  // schema budgets (reported once, not per tool)
  const trimmedInputs: string[] = [];
  const trimmedOutputs: string[] = [];
  const droppedOutputs: string[] = [];
  // GET/HEAD/DELETE operations whose request body has no fields (Stripe declares an empty form body on its GETs)
  const droppedBodies: string[] = [];
  // operations whose errors come as 2xx bodies (`{"ok": false, "error": …}`)
  const errorBodies: string[] = [];
  const paths = isObj(doc.paths) ? doc.paths : {};

  for (const [path, rawItem] of Object.entries(paths)) {
    const item = resolver.deref<Obj>(rawItem);
    if (!isObj(item)) continue;
    for (const m of SKIPPED) if (isObj(item[m])) diagnostics.push({ severity: 'info', code: 'method_skipped', message: `${m.toUpperCase()} ${path} is not exposed as a tool`, pointer: `/paths/${escapePointer(path)}/${m}` });
    for (const method of METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      operationCount++;
      const pointer = `/paths/${escapePointer(path)}/${method}`;
      const METHOD = method.toUpperCase() as HttpBinding['method'];
      const operationId = typeof op.operationId === 'string' && op.operationId.trim() ? op.operationId.trim() : undefined;
      const baseName = operationId ? toToolName(operationId) : nameFromMethodPath(method, path);
      const ownServer = absoluteServerUrl(op.servers) ?? absoluteServerUrl(item.servers);
      if (ownServer) opServers.set(drafts.length, ownServer);

      // ---- parameters (path-level merged with op-level; op-level wins by name+in)
      const merged = new Map<string, Obj>();
      for (const src of [item.parameters, op.parameters]) {
        if (!Array.isArray(src)) continue;
        for (const raw of src) {
          const p = resolver.deref<Obj>(raw);
          if (!isObj(p) || typeof p.name !== 'string' || typeof p.in !== 'string') continue;
          merged.set(`${p.in}:${p.name}`, p);
        }
      }
      const params: HttpParam[] = [];
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      const exampleArgs: Record<string, unknown> = {};
      const rootDefs: Obj = {};
      let missingExample = false;
      const plist = [...merged.values()].filter((p) => {
        const where = p.in as 'path' | 'query' | 'header' | 'cookie';
        const reason = credentials.reason(where, p.name as string, p.description);
        if (reason) {
          strip(where, p.name as string, reason, `${METHOD} ${path}`);
          return false;
        }
        return ['path', 'query', 'header', 'cookie'].includes(where);
      });
      const snakeCounts = new Map<string, number>();
      const baseArg = (p: Obj) => paramArgName(p.name as string, resolver.deref(p.schema));
      for (const p of plist) snakeCounts.set(baseArg(p), (snakeCounts.get(baseArg(p)) ?? 0) + 1);
      const usedArgs = new Set<string>();
      for (const p of plist) {
        const name = p.name as string;
        const where = p.in as HttpParam['in'];
        let arg = baseArg(p);
        if ((snakeCounts.get(arg) ?? 0) > 1) arg = `${where}_${arg}`;
        // still taken (two names in one location that snake-case alike): number it, never bind two parameters to one argument
        if (usedArgs.has(arg)) {
          let i = 2;
          while (usedArgs.has(`${arg}_${i}`)) i++;
          diagnostics.push({ severity: 'warning', code: 'param_name_collision', message: `${METHOD} ${path}: parameter ${where} "${name}" is named like another parameter; its argument is "${arg}_${i}"`, pointer });
          arg = `${arg}_${i}`;
        }
        usedArgs.add(arg);
        const { schema, defs, omitted } = resolver.convert(p.schema ?? (isObj(p.content) ? (Object.values(p.content)[0] as Obj | undefined)?.schema : undefined), { drop: 'readOnly' });
        if (omitted.length) trimmedInputs.push(`${METHOD} ${path}`);
        const prop: Obj = { ...schema };
        if (typeof p.description === 'string' && p.description.trim()) prop.description = cleanDescription(undefined, p.description, '').text;
        // a range bound declared as its own parameter (`DateSent<`): say which bound, the shared description does not
        const bound = /(<|>)=?$/.exec(name.trim())?.[1];
        if (bound) prop.description = `${bound === '<' ? 'Upper' : 'Lower'} bound (sent as \`${name}=value\`).${prop.description ? ` ${String(prop.description)}` : ''}`;
        if (p.deprecated === true) prop.deprecated = true;
        const ex = exampleOf(p, schema);
        if (ex !== undefined && prop.examples === undefined) prop.examples = [ex];
        Object.assign(rootDefs, defs);
        properties[arg] = prop;
        const isRequired = where === 'path' || p.required === true;
        if (isRequired) {
          required.push(arg);
          if (ex !== undefined) exampleArgs[arg] = ex;
          else missingExample = true;
        }
        params.push({ arg, in: where, name, required: isRequired, ...(typeof p.style === 'string' ? { style: p.style } : {}), ...(typeof p.explode === 'boolean' ? { explode: p.explode } : {}) });
      }

      // ---- request body
      let body: HttpBinding['body'];
      const rb = resolver.deref<Obj>(op.requestBody);
      if (isObj(rb) && isObj(rb.content)) {
        const picked = pickMedia(rb.content, ['application/json', '+json', 'application/x-www-form-urlencoded', 'multipart/form-data']);
        if (!picked) {
          diagnostics.push({ severity: 'warning', code: 'body_unsupported', message: `${METHOD} ${path}: request body types ${Object.keys(rb.content).join(', ')} are not supported; the tool sends no body`, pointer: `${pointer}/requestBody` });
        } else {
          const contentType = (picked.type.endsWith('+json') ? 'application/json' : picked.type) as NonNullable<HttpBinding['body']>['contentType'];
          const { schema, defs, omitted } = resolver.convert(picked.media.schema, { drop: 'readOnly' });
          if (omitted.length) trimmedInputs.push(`${METHOD} ${path}`);
          const bodyRequired = rb.required === true;
          Object.assign(rootDefs, defs);
          // credentials among the fields of a form body (Swagger 2.0 formData): the gateway sets them
          let strippedFields = 0;
          if (contentType !== 'application/json' && isObj(schema.properties)) {
            const kept: Record<string, JsonSchema> = {};
            for (const [k, v] of Object.entries(schema.properties as Record<string, JsonSchema>)) {
              const reason = credentials.reason('body', k, isObj(v) ? v.description : undefined);
              if (reason) {
                strip('body', k, reason, `${METHOD} ${path}`);
                strippedFields++;
              } else kept[k] = v;
            }
            if (strippedFields) {
              schema.properties = kept;
              if (Array.isArray(schema.required)) schema.required = (schema.required as string[]).filter((r) => r in kept);
            }
          }
          const bodyProps = isObj(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : null;
          // a GET/HEAD/DELETE body with no fields (and no typed map of them) is no argument at all
          const noFields = (!bodyProps || Object.keys(bodyProps).length === 0) && !isObj(schema.additionalProperties) && !Array.isArray(schema.allOf) && !Array.isArray(schema.anyOf) && !Array.isArray(schema.oneOf);
          if (noFields && (schema.type === 'object' || schema.type === undefined) && (METHOD === 'GET' || METHOD === 'HEAD' || METHOD === 'DELETE')) {
            droppedBodies.push(`${METHOD} ${path}`);
          } else {
            const bodyExample = picked.media.example ?? (isObj(picked.media.examples) ? (Object.values(picked.media.examples)[0] as Obj | undefined)?.value : undefined) ?? (Array.isArray(schema.examples) ? schema.examples[0] : undefined);
            const clash = bodyProps ? Object.keys(bodyProps).some((k) => k in properties) : true;
            const spread = !!bodyProps && (schema.type === 'object' || schema.type === undefined) && Object.keys(bodyProps).length <= MAX_SPREAD && (Object.keys(bodyProps).length > 0 || strippedFields > 0) && !clash;
            const encoding = contentType === 'application/x-www-form-urlencoded' ? formEncoding(picked.media.encoding) : undefined;
            if (spread) {
              const req = new Set((schema.required as string[] | undefined) ?? []);
              for (const [k, v] of Object.entries(bodyProps)) {
                properties[k] = v;
                if (req.has(k) && bodyRequired) required.push(k);
                if (req.has(k)) {
                  if (isObj(bodyExample) && bodyExample[k] !== undefined) exampleArgs[k] = bodyExample[k];
                  else if (Array.isArray(v.examples) && v.examples.length) exampleArgs[k] = v.examples[0];
                  else missingExample = true;
                }
              }
              body = { arg: null, contentType, spread: true, properties: Object.keys(bodyProps), ...(encoding ? { encoding } : {}) };
            } else {
              const argName = 'body' in properties ? 'request_body' : 'body';
              const s: Obj = { ...schema };
              if (typeof rb.description === 'string' && !s.description) s.description = rb.description;
              Object.assign(rootDefs, defs);
              properties[argName] = s;
              if (bodyRequired) {
                required.push(argName);
                if (bodyExample !== undefined) exampleArgs[argName] = bodyExample;
                else missingExample = true;
              }
              body = { arg: argName, contentType, spread: false, ...(encoding ? { encoding } : {}) };
            }
          }
        }
      }

      // ---- responses
      const responses = isObj(op.responses) ? op.responses : {};
      const successStatuses: number[] = [];
      let outputSchema: JsonSchema | undefined;
      let responseContentType: string | null = null;
      for (const [code, rawRes] of Object.entries(responses)) {
        const n = /^2\d\d$/.test(code) ? Number(code) : code.toUpperCase() === '2XX' ? 200 : NaN;
        if (Number.isNaN(n)) continue;
        successStatuses.push(n);
        const res = resolver.deref<Obj>(rawRes);
        if (outputSchema || !isObj(res)) continue;
        const media = pickMedia(res.content, RESPONSE_MEDIA);
        if (media) {
          responseContentType = media.type;
          const { schema, defs, omitted, rootBytes } = resolver.convert(media.media.schema, { drop: 'writeOnly', limits: OUTPUT_SCHEMA_LIMITS });
          let out: Obj = schema;
          if (schema.type === 'array') out = { type: 'object', properties: { items: schema }, 'x-neurouter-wrapped': 'items' };
          else if (!(schema.type === 'object' || isObj(schema.properties))) out = { type: 'object', properties: { data: schema }, 'x-neurouter-wrapped': 'data' };
          // `x-neurouter-list: false` on the operation: its answer is one object, even when it is shaped like a list wrapper
          if (op['x-neurouter-list'] === false) out = { ...out, 'x-neurouter-list': false };
          if (Object.keys(defs).length) out = { ...out, $defs: defs };
          // a root that alone exceeds the budget: no output schema (clients accept any structured result)
          if (rootBytes > OUTPUT_SCHEMA_LIMITS.maxBytes) droppedOutputs.push(`${METHOD} ${path}`);
          else {
            if (omitted.length) trimmedOutputs.push(`${METHOD} ${path}`);
            outputSchema = out;
          }
        } else if (isObj(res.content)) {
          responseContentType = Object.keys(res.content)[0] ?? null;
        }
      }
      if (successStatuses.length === 0) successStatuses.push(200);
      // Slack's pattern: a boolean `ok` next to a string `error` (in the success schema or an error response's)
      let errorBody: HttpBinding['errorBody'];
      if (outputSchema && declaresOk(outputSchema)) {
        const errorSchemas: JsonSchema[] = [];
        for (const [code, rawRes] of Object.entries(responses)) {
          if (/^2/.test(code)) continue;
          const media = pickMedia(resolver.deref<Obj>(rawRes)?.content, RESPONSE_MEDIA);
          if (media) errorSchemas.push(resolver.convert(media.media.schema, { drop: 'writeOnly', limits: OUTPUT_SCHEMA_LIMITS }).schema);
        }
        errorBody = detectErrorBody(outputSchema, errorSchemas) ?? undefined;
        if (errorBody) errorBodies.push(`${METHOD} ${path}`);
      }

      // ---- risk
      const readOnly = METHOD === 'GET' || METHOD === 'HEAD';
      // destructive: DELETE, or a write whose name/summary names an irreversible effect (cancel, refund, revoke, …);
      // overlays (`risk`) and `x-neurouter-risk` override it
      const risk = { readOnly, destructive: METHOD === 'DELETE' || (!readOnly && destructiveVerb(operationId, baseName, typeof op.summary === 'string' ? op.summary : null) !== null), idempotent: ['GET', 'HEAD', 'PUT', 'DELETE'].includes(METHOD), openWorld: true, write: !readOnly };
      const xr = op['x-neurouter-risk'];
      if (isObj(xr)) for (const k of Object.keys(risk) as Array<keyof typeof risk>) if (typeof xr[k] === 'boolean') risk[k] = xr[k] as boolean;
      if (isObj(xr) && typeof xr.readOnly === 'boolean' && typeof xr.write !== 'boolean') risk.write = !risk.readOnly;

      const desc = cleanDescription(op.summary, op.description, `${METHOD} ${path}`);
      if (!desc.fromSpec) diagnostics.push({ severity: 'warning', code: 'description_missing', message: `${METHOD} ${path} has no summary or description`, pointer });
      const examples: ToolExample[] = !missingExample && required.length > 0 ? [{ title: 'From the spec', arguments: exampleArgs, source: 'spec' }] : [];
      const security = Array.isArray(op.security) ? (op.security as Array<Record<string, string[]>>) : globalSecurity;
      const inputSchema: JsonSchema = { type: 'object', properties, ...(required.length ? { required: [...new Set(required)] } : {}), additionalProperties: false, ...(Object.keys(rootDefs).length ? { $defs: rootDefs } : {}) };
      const pagination = detectPagination(params.map((p) => p.name), responses, resolver);

      drafts.push({
        baseName,
        pyName: '',
        title: titleFrom(op.summary, baseName),
        description: desc.text,
        kind: 'http',
        inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
        binding: {
          type: 'http',
          method: METHOD,
          pathTemplate: path,
          params,
          ...(body ? { body } : {}),
          successStatuses: successStatuses.sort((a, b) => a - b),
          responseContentType,
          ...(pagination ? { pagination } : {}),
          security,
          ...(errorBody ? { errorBody } : {}),
        },
        risk,
        tags: Array.isArray(op.tags) ? (op.tags as unknown[]).filter((t): t is string => typeof t === 'string') : [],
        hidden: false,
        pinned: false,
        deprecated: op.deprecated === true,
        examples,
        sourceRef: { ...(operationId ? { operationId } : {}), method: METHOD, path, pointer },
        overlayApplied: [],
        key: operationId ? `operationId:${operationId}` : `${METHOD} ${path}`,
      });
    }
  }

  const listed = (xs: string[]) => `${xs.slice(0, 5).join(', ')}${xs.length > 5 ? ` and ${xs.length - 5} more` : ''}`;
  for (const e of stripped.values()) {
    const what = e.where === 'body' ? `form field "${e.name}"` : `${e.where} parameter "${e.name}"`;
    diagnostics.push({
      severity: 'info',
      code: 'auth_param_stripped',
      message: `${what} is ${CREDENTIAL_WHY[e.reason]}; the gateway sets credentials from the environment's auth, so it is not a tool argument (${e.ops.length} operation(s): ${listed(e.ops)})`,
    });
  }
  if (errorBodies.length)
    diagnostics.push({ severity: 'info', code: 'error_body_detected', message: `${errorBodies.length} operation(s) answer errors as {"ok": false, "error": …} with a 2xx status; those responses are returned as errors (overlay response.error: false turns this off): ${listed(errorBodies)}` });
  if (droppedBodies.length)
    diagnostics.push({ severity: 'info', code: 'empty_body_dropped', message: `${droppedBodies.length} GET/HEAD/DELETE operation(s) declare a request body with no fields; the tools take no body argument and send none: ${listed(droppedBodies)}` });
  // servers: without a document-level one, the server most operations declare is the API's (environment hint);
  // an operation whose own server differs from it keeps it in its binding (used while the environment's base URL is
  // the API's server; an environment pointing elsewhere wins)
  if (opServers.size) {
    if (serverUrl === null) {
      const counts = new Map<string, number>();
      for (const u of opServers.values()) counts.set(u, (counts.get(u) ?? 0) + 1);
      serverUrl = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    }
    const own: string[] = [];
    const base = absoluteServerUrl([{ url: serverUrl }]);
    for (const [i, url] of opServers) {
      const d = drafts[i];
      if (!d || url === base || d.binding.type !== 'http') continue;
      d.binding.server = { url, base };
      own.push(`${d.binding.method} ${d.binding.pathTemplate} → ${url}`);
    }
    if (own.length)
      diagnostics.push({ severity: 'info', code: 'operation_server', message: `${own.length} operation(s) declare their own server; calls go there while the environment's base URL is the API's server (${serverUrl}): ${listed(own)}` });
  }
  const kb = (n: number) => `${Math.round(n / 1024)} KB`;
  if (trimmedOutputs.length)
    diagnostics.push({ severity: 'info', code: 'output_schema_trimmed', message: `${trimmedOutputs.length} output schema(s) reference more components than fit in ${kb(OUTPUT_SCHEMA_LIMITS.maxBytes)}; the farthest are left open (any value): ${listed(trimmedOutputs)}` });
  if (droppedOutputs.length)
    diagnostics.push({ severity: 'info', code: 'output_schema_omitted', message: `${droppedOutputs.length} response schema(s) are larger than ${kb(OUTPUT_SCHEMA_LIMITS.maxBytes)} on their own and are not published as outputSchema: ${listed(droppedOutputs)}` });
  if (trimmedInputs.length) diagnostics.push({ severity: 'warning', code: 'input_schema_trimmed', message: `${trimmedInputs.length} input schema(s) are too large; deeply nested parts accept any value: ${listed(trimmedInputs)}` });

  if (drafts.length > opts.maxTools) {
    diagnostics.push({ severity: 'error', code: 'too_many_tools', message: `The spec has ${drafts.length} operations; the limit is ${opts.maxTools}. Only the first ${opts.maxTools} are compiled.` });
    drafts.length = opts.maxTools;
  }
  const { names, collided } = uniquify(drafts.map((d) => d.baseName));
  for (const i of collided) diagnostics.push({ severity: 'warning', code: 'name_collision', message: `Tool name "${drafts[i]!.baseName}" is used more than once; renamed to "${names[i]}"`, pointer: (drafts[i]!.sourceRef as { pointer: string }).pointer });
  const tools: ToolDef[] = drafts.map(({ baseName: _b, ...d }, i) => ({ ...d, name: names[i]!, pySignature: '', defHash: '' }));
  const authHint = authHintOf(doc, drafts.map((d) => (d.binding.type === 'http' ? d.binding.security : [])));
  return { tools, diagnostics, operationCount, title, apiVersion, serverUrl, authHint };
}
