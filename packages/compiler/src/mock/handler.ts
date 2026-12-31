/**
 * In-process mock upstream (backend spec §16). Keyed by HTTP method + path so the data plane calls
 * it exactly like a real upstream; `npx neurouter mock` wraps it in Fastify.
 */
import type { JsonSchema } from '@neurouter/shared';
import { isObj, type Obj } from '../util.js';
import { echoRequest, generateValue, hashSeed, MOCK_SCALE_PAGE_MAX, mockDataVersionOf, mockScaleOf, seededFaker, type MockDataVersion } from './generate.js';
import { formBodyToObject, isFormContentType } from './form.js';
import { graphqlOperationType, handleGraphqlMock } from './graphql.js';
import { MATCH_KEYS, objectProps, type MockModel, type MockOperation, type MockResource, type OpenApiMockModel } from './model.js';
import { asStateStore, DEFAULT_SEED, MockLimitError, mockIdOf, newItem, toMockNs, type MockNs, type MockStateStore, type MockStore } from './store.js';
import { defsOf, derefSchema, withDefs } from '../openapi/schema.js';
import { capList, droppingStore, graphqlFaulted, isWriteMethod, type FaultState, type MockFaults } from './faults.js';

export interface MockRequest {
  method: string;
  /** path relative to the base URL, optionally with a query string */
  path: string;
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface MockResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const JSON_HEADERS = { 'content-type': 'application/json' };

function problem(status: number, title: string, detail: string, extra: Obj = {}): MockResponse {
  return { status, headers: { 'content-type': 'application/problem+json' }, body: { type: 'about:blank', title, status, detail, ...extra } };
}

interface Compiled {
  op: MockOperation;
  re: RegExp;
  names: string[];
}

const compiledCache = new WeakMap<OpenApiMockModel, Compiled[]>();

function compiled(model: OpenApiMockModel): Compiled[] {
  let c = compiledCache.get(model);
  if (!c) {
    c = model.operations.map((op) => {
      const names: string[] = [];
      const pattern = op.pathTemplate
        .split('/')
        .map((seg) =>
          // a segment may mix parameters and literals (Twilio `{Sid}.json`, `{owner}:{repo}`, `v{version}`)
          seg
            .split(/(\{[^{}]+\})/)
            .map((part) => {
              const m = /^\{(.+)\}$/.exec(part);
              if (m) {
                names.push(m[1]!);
                return '([^/]+?)';
              }
              return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            })
            .join(''),
        )
        .join('/');
      return { op, re: new RegExp(`^${pattern}/?$`), names };
    });
    compiledCache.set(model, c);
  }
  return c;
}

function firstQuery(q: MockRequest['query'], name: string | undefined): string | undefined {
  if (!name || !q) return undefined;
  const v = q[name];
  return Array.isArray(v) ? v[0] : v;
}

function checkBody(schema: JsonSchema | null, body: unknown): string[] {
  if (!schema) return [];
  const errors: string[] = [];
  if (schema.type === 'object' || isObj(schema.properties)) {
    if (!isObj(body)) return ['request body must be a JSON object'];
    for (const r of (schema.required as string[] | undefined) ?? []) if (body[r] === undefined) errors.push(`missing required field "${r}"`);
    const props = isObj(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : {};
    for (const [k, v] of Object.entries(body)) {
      const t = props[k]?.type;
      if (!t || v === null) continue;
      const actual = Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;
      const ok = t === actual || (t === 'number' && actual === 'integer') || (Array.isArray(t) && (t as string[]).includes(actual));
      if (!ok) errors.push(`field "${k}" must be ${String(t)}`);
    }
  }
  return errors;
}

/**
 * A list response wrapped in an object (`{total_count, items}`, Stripe's `{object, data, has_more, url}`):
 * the envelope's other fields are generated from its schema so required ones are present.
 */
/** The request a list page answers (for page metadata that echoes it: Twilio `page`, `page_size`, `uri`). */
interface PageRequest {
  path: string;
  query: Record<string, string | string[] | undefined>;
  offset: number;
  limit: number;
}

function listEnvelope(op: MockOperation, nsSeed: number, page: Obj[], total: number, more: boolean, nextCursor: string | null | undefined, dv: MockDataVersion, nextUrl?: string | null, req?: PageRequest): Obj {
  const w = op.listWrapper!;
  const props = isObj(w.schema.properties) ? (w.schema.properties as Obj) : {};
  const { [w.arrayProp]: _items, ...rest } = props;
  const faker = seededFaker(hashSeed(nsSeed, op.method, op.pathTemplate, 'envelope'));
  const base = generateValue({ ...w.schema, properties: rest, required: ((w.schema.required as string[] | undefined) ?? []).filter((r) => r !== w.arrayProp) }, 'result', { faker, defs: defsOf(w.schema), depth: 0, index: 1, dv });
  const out: Obj = isObj(base) ? base : {};
  const defs = defsOf(w.schema);
  const closed = w.schema.additionalProperties === false;
  if (!closed || 'total_count' in props) out.total_count = total;
  if ('has_more' in props) out.has_more = more;
  // next-page tokens point at the next page (the list answers them), and are null/absent on the last page;
  // without MOCK_PAGING_HEADER the generated placeholder stays (the 0.1/0.2 mock answers, recorded in goldens)
  for (const k of nextCursor === undefined ? [] : Object.keys(props)) {
    const p = isObj(props[k]) ? (props[k] as Obj) : {};
    // a next-page object holding the token under the cursor parameter's name (Asana `next_page: {offset, path, uri}`)
    const cursorName = op.paging.cursor;
    if (NEXT_OBJECT.test(k) && cursorName && isObj(p.properties) && cursorName in (p.properties as Obj)) {
      const nullable = p.nullable === true || (Array.isArray(p.type) && p.type.includes('null'));
      if (more && nextCursor) {
        const q = `?${cursorName}=${encodeURIComponent(nextCursor)}${op.paging.limit ? `&${op.paging.limit}=${page.length}` : ''}`;
        const o: Obj = { [cursorName]: nextCursor };
        for (const u of ['path', 'uri', 'url', 'href']) if (u in (p.properties as Obj)) o[u] = q;
        out[k] = o;
      } else if (nullable) out[k] = null;
      else delete out[k];
      continue;
    }
    // a metadata object holding the next-page token (Slack `response_metadata: {next_cursor}`, a choice of shapes read
    // as anyOf: the shape that has the token): the token there, and on the last page "" (Slack's end), null or no key,
    // as its schema allows (R-06: it held a generated word, which the list then rejected as an invalid cursor)
    const top = derefSchema(p, defs);
    const shapes = [top, ...(['anyOf', 'oneOf'] as const).flatMap((x) => (Array.isArray(top[x]) ? (top[x] as unknown[]) : []).map((b) => derefSchema(isObj(b) ? (b as JsonSchema) : {}, defs)))];
    const meta = META_OBJECT.test(k) ? shapes.find((x) => isObj(x.properties) && Object.keys(x.properties as Obj).some((y) => NEXT_TOKEN.test(y))) : undefined;
    const metaToken = meta ? Object.keys(meta.properties as Obj).find((x) => NEXT_TOKEN.test(x)) : undefined;
    if (meta && metaToken) {
      const ts = derefSchema(((meta.properties as Obj)[metaToken] ?? {}) as JsonSchema, defs);
      // the generated value keeps its other keys only when it is of the token's shape
      const o: Obj = isObj(out[k]) && metaToken in (out[k] as Obj) ? { ...(out[k] as Obj) } : {};
      if (more && nextCursor) o[metaToken] = nextCursor;
      else if (ts.nullable === true || (Array.isArray(ts.type) && ts.type.includes('null'))) o[metaToken] = null;
      else if (((meta.required as string[] | undefined) ?? []).includes(metaToken)) o[metaToken] = '';
      else delete o[metaToken];
      out[k] = o;
      continue;
    }
    if (!NEXT_TOKEN.test(k)) continue;
    const nullable = p.nullable === true || (Array.isArray(p.type) && p.type.includes('null'));
    if (more && nextCursor !== null) out[k] = nextCursor;
    else if (nullable) out[k] = null;
    else delete out[k];
  }
  // an integer total next to the items (`count`, `resultCount`) and a next-page URL (`next`) tell the truth too
  for (const [k, v] of Object.entries(props)) {
    const ps = isObj(v) ? (v as Obj) : {};
    if (nextUrl === undefined || dv < 2) break; // placeholder answers (MOCK_PAGING_HEADER) and data version 1 stay as they were
    if (TOTAL_PROP.test(k) && (ps.type === 'integer' || ps.type === 'number')) out[k] = total;
    else if (NEXT_URL.test(k) && (ps.type === 'string' || (Array.isArray(ps.type) && ps.type.includes('string')))) {
      const nullable = ps.nullable === true || (Array.isArray(ps.type) && ps.type.includes('null'));
      if (nextUrl) out[k] = nextUrl;
      else if (nullable) out[k] = null;
      else delete out[k];
    }
  }
  if (req && nextUrl !== undefined && dv >= 2) pageMeta(out, props, op, req, page.length, more);
  out[w.arrayProp] = page;
  return out;
}

/** The first page's number: 0 for an API whose list says `first_page_uri` (Twilio counts pages from 0), else 1. */
function pageBaseOf(op: MockOperation, dv: MockDataVersion): number {
  const props = op.listWrapper && isObj(op.listWrapper.schema.properties) ? (op.listWrapper.schema.properties as Obj) : {};
  return dv >= 2 && 'first_page_uri' in props ? 0 : 1;
}

const PAGE_SIZE_KEY = /^(page_?size|per_?page|limit)$/i;

/**
 * Page metadata that describes the request (P8: Twilio's `page`, `page_size`, `uri`, `first_page_uri`,
 * `next_page_uri`, `previous_page_uri`, `start`, `end` were generated values unrelated to it). Paths are relative,
 * as the API sends them. `page` counts from 0 when the API has a `first_page_uri` (Twilio), else from 1.
 */
function pageMeta(out: Obj, props: Obj, op: MockOperation, req: PageRequest, count: number, more: boolean): void {
  const p = op.paging;
  const isInt = (k: string) => isObj(props[k]) && ((props[k] as Obj).type === 'integer' || (props[k] as Obj).type === 'number');
  const base = pageBaseOf(op, 2);
  const pageNo = Math.floor(req.offset / req.limit) + base;
  const qs = (over: Record<string, string | null>): string => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) if (v !== undefined && !(k in over)) for (const x of Array.isArray(v) ? v : [v]) q.append(k, x);
    for (const [k, v] of Object.entries(over)) if (v !== null) q.set(k, v);
    const s = q.toString();
    return s ? `${req.path}?${s}` : req.path;
  };
  const size = p.limit ? { [p.limit]: String(req.limit) } : {};
  const at = (n: number): Record<string, string | null> => ({ ...size, ...(p.page ? { [p.page]: String(n) } : {}), ...(p.cursor ? { [p.cursor]: null } : {}) });
  for (const k of Object.keys(props)) {
    if (k === 'page' && isInt(k)) out[k] = pageNo;
    else if (PAGE_SIZE_KEY.test(k) && isInt(k)) out[k] = req.limit;
    else if (k === 'start' && isInt(k)) out[k] = req.offset;
    else if (k === 'end' && isInt(k)) out[k] = req.offset + Math.max(0, count - 1);
    else if (k === 'uri') out[k] = qs({});
    else if (k === 'first_page_uri') out[k] = qs(at(base));
    else if (k === 'previous_page_uri') out[k] = pageNo > base && p.page ? qs(at(pageNo - 1)) : null;
    else if (k === 'next_page_uri') out[k] = more ? qs({ ...size, ...(p.page ? { [p.page]: String(pageNo + 1) } : {}), ...(p.cursor ? { [p.cursor]: issueToken(p, req.offset + count) } : {}) }) : null;
  }
}

const NEXT_TOKEN = /^(next_?cursor|next_?page_?token|next_?token)$/i;
/** A metadata object that may hold the next-page token (`response_metadata`, `meta`); the data plane reads these too. */
const META_OBJECT = /^(meta|metadata|response_?metadata|page_?info)$/i;
/** A next-page object (`next_page: {offset, path, uri}`) */
const NEXT_OBJECT = /^(next_?page|pagination|paging)$/i;
/** A wrapper's next-page URL (`{count, next, previous, results}`): a relative `?offset=…` link the gateway follows. */
const NEXT_URL = /^(next|next_?url|next_?link|next_?page_?url)$/i;
/** A wrapper's integer item total (`count`, `resultCount`, `totalResults`): set to the list's total. */
const TOTAL_PROP = /^(count|total|total_?count|total_?results|total_?items|result_?count)$/i;

/**
 * Next-page tokens: the next offset as digits, or, for a list whose position parameter is a string-typed `offset`
 * (Asana), an opaque token like the real API's. The list answers only tokens it issued: anything else (an item
 * count the caller computed) is a 400, like the real API's "pagination token is invalid" (P1b-01).
 */
const OPAQUE_PREFIX = 'nrmock:';
function issueToken(p: MockOperation['paging'], offset: number): string {
  return p.opaque ? Buffer.from(`${OPAQUE_PREFIX}${offset}`).toString('base64url') : String(offset);
}
function readToken(p: MockOperation['paging'], token: string): number | null {
  if (!p.opaque) return /^\d+$/.test(token) ? Number(token) : null;
  const raw = Buffer.from(token, 'base64url').toString('utf8');
  return raw.startsWith(OPAQUE_PREFIX) && /^\d+$/.test(raw.slice(OPAQUE_PREFIX.length)) ? Number(raw.slice(OPAQUE_PREFIX.length)) : null;
}
function invalidToken(p: MockOperation['paging']): MockResponse {
  const name = p.cursor!;
  return p.opaque
    ? problem(400, 'Bad Request', `${name}: Your pagination token is invalid.`, { code: 'invalid_cursor', param: name, errors: [{ message: `${name}: Your pagination token is invalid.` }] })
    : problem(400, 'Bad Request', `Invalid ${name}: pass the next-page token of the previous page.`, { code: 'invalid_cursor', param: name });
}

const pagedOp = (op: MockOperation): boolean => Boolean(op.paging.limit || op.paging.page || op.paging.offset || op.paging.cursor);

/** Items a GET list without a resource pages over (a search with no item path; generated, the same on every call). */
const STATELESS_LIST_ITEMS = 50;

/**
 * A GET list without a resource behind it (no item path: a search endpoint), with paging parameters: a fixed set of
 * generated items, paged like a stateful list (limit/page/offset/cursor), so a next page holds other items and the
 * last page ends. (It used to answer every page with the same generated value, so paging never ended.)
 */
function statelessList(op: MockOperation, nsSeed: number, params: Record<string, string>, query: Record<string, string | string[] | undefined>, dv: MockDataVersion, realTokens: boolean): MockResponse {
  const schema = op.responseSchema!;
  const defs = defsOf(schema);
  const wrapper = op.listWrapper ? (isObj(op.listWrapper.schema.properties) ? (op.listWrapper.schema.properties as Obj)[op.listWrapper.arrayProp] : null) : schema;
  const arr = isObj(wrapper) ? derefSchema(wrapper, defs) : {};
  const itemSchema = isObj(arr.items) ? withDefs(derefSchema(arr.items, defs), defs) : {};
  const seed = hashSeed(nsSeed, op.method, op.pathTemplate, seedParams(params), 'items');
  const items = Array.from({ length: STATELESS_LIST_ITEMS }, (_, i) => generateValue(itemSchema, 'item', { faker: seededFaker(hashSeed(seed, i)), defs, depth: 1, index: i + 1, dv }) as Obj);
  uniqueIds(items, itemSchema, seed, defs, dv);
  // the list's filters narrow it (a query param named like an item field, P6)
  const kept = applyListQuery(op, items, query);
  const p = op.paging;
  const limit = Math.max(1, Math.min(p.maxLimit ?? 1000, Number(firstQuery(query, p.limit) ?? p.defaultLimit ?? 20) || (p.defaultLimit ?? 20)));
  let offset = 0;
  if (p.offset) offset = Number(firstQuery(query, p.offset) ?? 0) || 0;
  else if (p.cursor && firstQuery(query, p.cursor)) {
    const c = readToken(p, firstQuery(query, p.cursor)!);
    if (c === null && (realTokens || p.opaque)) return invalidToken(p);
    offset = c ?? 0;
  } else if (p.page) offset = pageOffset(firstQuery(query, p.page), pageBaseOf(op, dv), limit);
  const page = kept.slice(offset, offset + limit);
  const more = offset + page.length < kept.length;
  const headers: Record<string, string> = { ...JSON_HEADERS };
  if (more && p.page) headers.link = `<?${p.page}=${Math.floor(offset / limit) + 1 + pageBaseOf(op, dv)}&${p.limit ?? 'per_page'}=${limit}>; rel="next"`;
  if (!op.listWrapper) return { status: op.successStatus, headers, body: page };
  return { status: op.successStatus, headers, body: listEnvelope(op, nsSeed, page, kept.length, more, !realTokens ? undefined : more && p.cursor ? issueToken(p, offset + page.length) : null, dv, !realTokens ? undefined : more ? nextQuery(p, offset + page.length, limit, pageBaseOf(op, dv)) : null, { path: opPath(op, params), query, offset, limit }) };
}

/** The request path of an operation (its template with the path params filled in). */
function opPath(op: MockOperation, params: Record<string, string>): string {
  return op.pathTemplate.replace(/\{([^}]+)\}/g, (_, k: string) => encodeURIComponent(params[k] ?? ''));
}

/**
 * Generated items of one list have distinct `id`s (a short pattern or a word could repeat: 48 of 50 unique): a
 * repeated id is generated again with another seed, and as a last resort gets the item's index appended.
 */
function uniqueIds(items: Obj[], itemSchema: JsonSchema, seed: number, defs: Obj, dv: MockDataVersion): void {
  const idSchema = isObj(itemSchema.properties) ? (itemSchema.properties as Obj).id : undefined;
  if (!isObj(idSchema)) return;
  const seen = new Set<string>();
  items.forEach((it, i) => {
    if (!isObj(it) || it.id === undefined || it.id === null || typeof it.id === 'object') return;
    for (let attempt = 0; seen.has(String(it.id)) && attempt < 8; attempt++) it.id = generateValue(idSchema, 'id', { faker: seededFaker(hashSeed(seed, i, 'id', attempt)), defs, depth: 2, index: i + 1, dv }) as Obj[string];
    if (seen.has(String(it.id))) it.id = typeof it.id === 'number' ? Math.max(...[...seen].map(Number).filter(Number.isFinite), 0) + 1 : `${String(it.id)}${i + 1}`;
    seen.add(String(it.id));
  });
}

/** The query of the next page's URL (`?offset=40&limit=20`, `?page=3&per_page=20`), or null when the list does not page that way. */
/** The offset of a requested page (pages count from `base`; a missing or lower number is the first page). */
function pageOffset(raw: string | undefined, base: number, limit: number): number {
  const n = Number(raw ?? base);
  return (Number.isFinite(n) ? Math.max(base, Math.floor(n)) - base : 0) * limit;
}

function nextQuery(p: MockOperation['paging'], nextOffset: number, limit: number, base = 1): string | null {
  const size = p.limit ? `&${p.limit}=${limit}` : '';
  if (p.offset) return `?${p.offset}=${nextOffset}${size}`;
  if (p.page) return `?${p.page}=${Math.floor(nextOffset / limit) + base}${size}`;
  if (p.cursor) return `?${p.cursor}=${issueToken(p, nextOffset)}${size}`;
  return null;
}

/**
 * List next-page tokens are real: the token in the body is the next page's position, which the list accepts back as
 * its cursor parameter, and it is null (or absent) on the last page. Until 0.5.0 they were real only with this header
 * set to `tokens` (contract 2 sends it) and otherwise a generated placeholder that never ended, so a contract-1 loop
 * that followed `nextCursor` never stopped. The header set to `placeholder` still gives the old answers.
 */
export const MOCK_PAGING_HEADER = 'x-neurouter-mock-paging';

function nowIso(store: MockStateStore): string {
  return new Date(store.now()).toISOString();
}

function touch(item: Obj, store: MockStateStore, created: boolean): void {
  if ('updated_at' in item || created) if ('updated_at' in item) item.updated_at = nowIso(store);
  if (created && 'created_at' in item) item.created_at = nowIso(store);
}

/**
 * Answers one mock request. `store` is any `MockStateStore` (a bare `MockStore` is wrapped in memory);
 * `namespace` is a `MockNs` or, for standalone use, a bare namespace name. `faults`: the stress test's fault plans
 * (evals spec C6), applied only to a namespace that has one.
 */
export async function handleMockRequest(model: MockModel, store: MockStateStore | MockStore, namespace: MockNs | string, req: MockRequest, faults?: MockFaults): Promise<MockResponse> {
  const method = req.method.toUpperCase();
  const [rawPath, qs] = req.path.split('?', 2) as [string, string | undefined];
  const query: Record<string, string | string[] | undefined> = { ...(req.query ?? {}) };
  if (qs) for (const [k, v] of new URLSearchParams(qs)) query[k] = query[k] === undefined ? v : ([] as string[]).concat(query[k] as string | string[], v);
  if (model.kind === 'mcp') return problem(404, 'Not Found', 'An MCP upstream mock answers tool calls, not HTTP requests');
  if (model.kind === 'graphql') {
    if (rawPath.replace(/\/$/, '') !== model.endpointPath.replace(/\/$/, '')) return problem(404, 'Not Found', `No GraphQL endpoint at ${rawPath}`);
    const body = isObj(req.body) ? req.body : { query: firstQuery(query, 'query'), variables: undefined };
    // the dataset of the namespace's seed and data version, as the REST mock's collections (P2)
    const ns = toMockNs(namespace);
    const nsSeed = (await asStateStore(store).seedOf?.(ns)) ?? DEFAULT_SEED;
    const answer = await handleGraphqlMock(model, body as { query?: string; variables?: Obj }, { nsSeed, dv: mockDataVersionOf(ns.name) });
    // evals spec C6: `silent_cap` on a query's lists in a namespace with a plan (none: the answer as it is)
    const fault = faults?.get(ns);
    if (fault) return { status: 200, headers: JSON_HEADERS, body: graphqlFaulted(fault, graphqlOperationType(body as { query?: unknown; operationName?: unknown }), answer) };
    return { status: 200, headers: JSON_HEADERS, body: answer };
  }

  let matchedPath = false;
  for (const c of compiled(model)) {
    const m = c.re.exec(rawPath);
    if (!m) continue;
    matchedPath = true;
    if (c.op.method !== method && !(method === 'HEAD' && c.op.method === 'GET')) continue;
    const params: Record<string, string> = {};
    c.names.forEach((n, i) => (params[n] = decodeURIComponent(m[i + 1]!)));
    try {
      // real next-page tokens by default (0.5.1); `placeholder` keeps the generated value of the 0.1–0.5 mock
      const realTokens = !Object.entries(req.headers ?? {}).some(([k, v]) => k.toLowerCase() === MOCK_PAGING_HEADER && v === 'placeholder');
      // a form body (bracket notation, as the data plane sends it) is read the way a form API reads it
      const body = typeof req.body === 'string' && isFormContentType(req.headers) ? formBodyToObject(req.body, c.op.requestSchema) : req.body;
      const ns = toMockNs(namespace);
      // evals spec C6: a stress-test fault planned for this namespace (none: answered exactly as without `faults`)
      const fault = faults?.get(ns);
      if (fault) return await faulted(fault, model, asStateStore(store), ns, c.op, method, params, query, body, realTokens);
      const res = await dispatch(model, asStateStore(store), ns, c.op, params, query, body, realTokens);
      return mockDataVersionOf(ns.name) >= 2 ? withSelectedFields(model, c.op, query, res) : res;
    } catch (err) {
      if (err instanceof MockLimitError) return problem(err.status, err.status === 507 ? 'Insufficient Storage' : 'Payload Too Large', err.message, { code: err.code });
      throw err;
    }
  }
  return matchedPath ? problem(405, 'Method Not Allowed', `${method} is not supported on ${rawPath}`) : problem(404, 'Not Found', `No mock operation for ${method} ${rawPath}`);
}

/**
 * One request in a namespace with a fault plan (evals spec C6): the first write that would change state is answered
 * from a store that keeps nothing (`silent_write_failure`); a list answer is cut to its first half without paging
 * (`silent_cap`). The plan's state records whether the fault hid anything.
 */
async function faulted(fault: FaultState, model: OpenApiMockModel, store: MockStateStore, ns: MockNs, op: MockOperation, method: string, params: Record<string, string>, query: Record<string, string | string[] | undefined>, body: unknown, realTokens: boolean): Promise<MockResponse> {
  const drop = fault.plan.fault === 'silent_write_failure' && !fault.writeDropped && isWriteMethod(method) ? droppingStore(store) : null;
  let res = await dispatch(model, drop ? drop.store : store, ns, op, params, query, body, realTokens);
  if (drop && res.status < 400 && drop.dropped() > 0) {
    fault.writeDropped = true;
    fault.triggered = true;
  }
  if (mockDataVersionOf(ns.name) >= 2) res = withSelectedFields(model, op, query, res);
  if (fault.plan.fault === 'silent_cap' && (method === 'GET' || method === 'HEAD')) {
    const cut = capList(op, res);
    if (cut) {
      fault.lists++;
      if (cut.hidden) {
        fault.hidden += cut.hidden;
        fault.triggered = true;
        res = cut.res;
      }
    }
  }
  return res;
}

const RANGE_OPS = ['gt', 'gte', 'lt', 'lte'] as const;

/**
 * Data version 2: a field selection (Finna `field[]=id&field[]=title`, `fields=id,title`) keeps only those fields of
 * each item, as the API returns them. Only plain field names of the item are applied: a Google-style mask
 * (`files(id,name)`, `nextPageToken`) or a name the item does not have leaves the response as it is.
 */
function withSelectedFields(model: OpenApiMockModel, op: MockOperation, query: Record<string, string | string[] | undefined>, res: MockResponse): MockResponse {
  if (!op.fieldsParam || res.status !== 200 || res.body === null || typeof res.body !== 'object') return res;
  const want = queryValues(query, op.fieldsParam).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
  if (!want.length || !want.every((f) => /^[A-Za-z_][\w-]*$/.test(f))) return res;
  const resource = op.resource ? model.resources[op.resource] : undefined;
  const wrapped = op.listWrapper && isObj(res.body) && Array.isArray(res.body[op.listWrapper.arrayProp]);
  const items: unknown[] = Array.isArray(res.body) ? res.body : wrapped ? ((res.body as Obj)[op.listWrapper!.arrayProp] as unknown[]) : [res.body];
  const known = new Set(Object.keys(resource ? objectProps(resource.itemSchema) : itemProps(op, wrapped || Array.isArray(res.body))));
  if (!want.every((f) => known.has(f))) return res;
  // an item generated without any of the fields (compact nested objects) stays whole rather than empty
  const pick = (it: unknown) => (isObj(it) && want.some((f) => f in it) ? Object.fromEntries(want.filter((f) => f in it).map((f) => [f, it[f]])) : it);
  if (Array.isArray(res.body)) return { ...res, body: res.body.map(pick) };
  if (wrapped) return { ...res, body: { ...(res.body as Obj), [op.listWrapper!.arrayProp]: items.map(pick) } };
  return { ...res, body: pick(res.body) };
}

/** The item properties of an op's response: of its list's items, or of the object it returns. */
function itemProps(op: MockOperation, list: boolean): Obj {
  const schema = op.responseSchema;
  if (!schema) return {};
  const defs = defsOf(schema);
  let s: unknown = schema;
  if (list && op.listWrapper) s = isObj(op.listWrapper.schema.properties) ? (op.listWrapper.schema.properties as Obj)[op.listWrapper.arrayProp] : null;
  if (list && isObj(s)) {
    const arr = derefSchema(s, defs);
    s = arr.items;
  }
  return isObj(s) ? objectProps(withDefs(derefSchema(s, defs), defs) as JsonSchema) : {};
}

/** The body of a text response: a string its schema generates, else a few lines of words (deterministic per call). */
function mockText(op: MockOperation, faker: ReturnType<typeof seededFaker>, dv: MockDataVersion): string {
  if (op.responseSchema) {
    const v = generateValue(op.responseSchema, 'result', { faker, defs: defsOf(op.responseSchema), depth: 0, index: 1, dv });
    if (typeof v === 'string' && v) return v;
  }
  return Array.from({ length: 3 }, () => faker.lorem.sentence()).join('\n');
}

/** `expand`, `expand[]`, `expand[0]` values as dotted paths; on a list, the paths below its items (`data.customer` → `customer`). */
function expandPaths(q: MockRequest['query'], listProp: string | null): string[][] {
  const out: string[][] = [];
  for (const k of Object.keys(q ?? {})) {
    if (!/^expand(\[\d*\])?$/.test(k)) continue;
    for (const v of queryValues(q, k)) {
      const segs = v.split('.').filter(Boolean);
      if (listProp && segs[0] === listProp) segs.shift();
      if (segs.length) out.push(segs);
    }
  }
  return out;
}

/** `customers` → `customer`, `categories` → `category` (resource names are singular). */
function singularKey(k: string): string {
  return k.replace(/ies$/, 'y').replace(/s$/, '');
}

/** Values of a query param given as a scalar, a list, a comma list or a deepObject (`p[gte]=…`). */
function queryValues(q: MockRequest['query'], name: string): string[] {
  const raw = q?.[name];
  if (raw === undefined || raw === '') return [];
  return (Array.isArray(raw) ? raw : [raw]).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter((v) => v !== '');
}

function comparable(v: unknown): number | string | null {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'string') return null;
  if (v !== '' && Number.isFinite(Number(v))) return Number(v);
  const t = Date.parse(v);
  return /^\d{4}-\d\d-\d\d/.test(v) && Number.isFinite(t) ? t / 1000 : v.toLowerCase();
}

/** Equality on a filter value: case-insensitive strings, numbers and booleans compared by value. */
function sameValue(item: unknown, wanted: string): boolean {
  if (item === null || item === undefined) return wanted === 'null';
  // an object field named by a filter (`businessId: {value, source}`): its value, id, code, key or name
  if (isObj(item)) return MATCH_KEYS.some((k) => item[k] !== undefined && item[k] !== null && typeof item[k] !== 'object' && sameValue(item[k], wanted));
  if (typeof item === 'boolean') return String(item) === wanted.toLowerCase();
  if (typeof item === 'number') return Number(wanted) === item;
  return String(item).toLowerCase() === wanted.toLowerCase();
}

/**
 * Filters, sorts and returns the items a list request selects: equality filters (comma lists, `all`
 * = no filter), array filters (every value given is in the item's array), range filters (`amount[gte]=50`, `created[lt]=…`, also `amount.gte`), and the sort
 * params (`sort=updated&direction=asc`; dates map to `<field>_at`). Without a sort param the
 * insertion order stands (data version 2 seeds newest first).
 */
export function applyListQuery(op: MockOperation, all: Obj[], query: MockRequest['query']): Obj[] {
  let items = all;
  for (const [param, field] of Object.entries(op.filters)) {
    const wanted = queryValues(query, param);
    if (!wanted.length || wanted.includes('all')) continue;
    items = items.filter((it) => wanted.some((w) => sameValue(it[field], w)));
  }
  for (const [param, field] of Object.entries(op.arrayFilters ?? {})) {
    const wanted = queryValues(query, param);
    if (!wanted.length) continue;
    items = items.filter((it) => {
      const arr = it[field];
      if (!Array.isArray(arr)) return false;
      return wanted.every((w) => arr.some((el) => (isObj(el) ? ['name', 'id', 'key', 'slug'].some((k) => el[k] !== undefined && sameValue(el[k], w)) : sameValue(el, w))));
    });
  }
  for (const [param, field] of Object.entries(op.rangeFilters ?? {})) {
    for (const opName of RANGE_OPS) {
      const raw = firstQuery(query, `${param}[${opName}]`) ?? firstQuery(query, `${param}.${opName}`);
      if (raw === undefined || raw === '') continue;
      const bound = comparable(raw);
      if (bound === null) continue;
      items = items.filter((it) => {
        const v = comparable(it[field]);
        if (v === null || typeof v !== typeof bound) return false;
        return opName === 'gt' ? v > bound : opName === 'gte' ? v >= bound : opName === 'lt' ? v < bound : v <= bound;
      });
    }
  }
  const sortBy = op.sort?.param ? firstQuery(query, op.sort.param) : undefined;
  const dirRaw = op.sort?.directionParam ? firstQuery(query, op.sort.directionParam)?.toLowerCase() : undefined;
  const byDefault = !sortBy && !dirRaw ? op.defaultOrder : undefined;
  if (byDefault && items.length && byDefault.field in items[0]!) {
    // the order the real API lists in without sort params (newest first; 0.3.2)
    const sign = byDefault.direction === 'asc' ? 1 : -1;
    items = [...items].sort((a, b) => {
      const x = comparable(a[byDefault.field]);
      const y = comparable(b[byDefault.field]);
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return (x < y ? -1 : 1) * sign;
    });
  } else if (sortBy || dirRaw) {
    const sample = items[0] ?? {};
    const key = sortBy ? [sortBy, `${sortBy}_at`, `${sortBy}d_at`, sortBy.replace(/d$/, '') + 'd_at'].find((k) => k in sample) : ['created_at', 'created', 'updated_at'].find((k) => k in sample);
    if (key) {
      // GitHub: dates default to desc, names to asc
      const isDate = /(_at|created|updated|pushed)$/.test(key);
      const dir = dirRaw === 'asc' || dirRaw === 'desc' ? dirRaw : (op.sort?.defaultDirection ?? (isDate ? 'desc' : 'asc'));
      const sign = dir === 'asc' ? 1 : -1;
      items = [...items].sort((a, b) => {
        const x = comparable(a[key]);
        const y = comparable(b[key]);
        if (x === y) return 0;
        if (x === null) return 1;
        if (y === null) return -1;
        return (x < y ? -1 : 1) * sign;
      });
    }
  }
  return items;
}

/** Params in a seed: case-insensitive values (`Hello-World` and `hello-world` name the same repo). */
function seedParams(params: Record<string, string>): string {
  return JSON.stringify(Object.keys(params).sort().map((k) => [k, String(params[k]).toLowerCase()]));
}

async function dispatch(model: OpenApiMockModel, store: MockStateStore, ns: MockNs, op: MockOperation, params: Record<string, string>, query: Record<string, string | string[] | undefined>, body: unknown, realTokens = false): Promise<MockResponse> {
  // derived from the namespace seed, not its name: an eval attempt sees what generation saw
  const nsSeed = (await store.seedOf?.(ns)) ?? DEFAULT_SEED;
  const dv = mockDataVersionOf(ns.name);
  const resource = op.resource ? model.resources[op.resource] : undefined;
  // a text response (`text/plain`) is text, as the API sends it (it was `{}`): a document, never a stored item
  if (op.textResponse && op.method === 'GET' && op.successStatus !== 204) {
    const faker = seededFaker(hashSeed(nsSeed, op.method, op.pathTemplate, seedParams(params), JSON.stringify(Object.entries(query).sort())));
    return { status: op.successStatus, headers: { 'content-type': op.textResponse }, body: mockText(op, faker, dv) };
  }
  if (!resource || op.kind === 'action') {
    if (op.requestSchema && op.method !== 'GET') {
      const errs = checkBody(op.requestSchema, body);
      if (errs.length) return problem(422, 'Unprocessable Entity', errs.join('; '), { errors: errs });
    }
    if (op.successStatus === 204 || !op.responseSchema) return { status: op.successStatus, headers: op.successStatus === 204 ? {} : JSON_HEADERS, body: op.successStatus === 204 ? null : {} };
    const faker = seededFaker(hashSeed(nsSeed, op.method, op.pathTemplate, seedParams(params)));
    const defs = isObj(op.responseSchema.$defs) ? (op.responseSchema.$defs as Obj) : {};
    // data version 1 stays frozen (suites calibrated on it): its unresourced lists keep answering one generated page
    if (dv >= 2 && op.method === 'GET' && !resource && pagedOp(op)) return statelessList(op, nsSeed, params, query, dv, realTokens);
    const generated = generateValue(op.responseSchema, 'result', { faker, defs, depth: 0, index: 1, dv });
    // version 2: fields named like a request parameter say what was asked (`latitude`, `timezone`; N-7)
    if (dv >= 2 && isObj(generated)) echoRequest(generated, op.responseSchema, defs, { ...query, ...params });
    return { status: op.successStatus, headers: JSON_HEADERS, body: generated };
  }
  const scope = Object.fromEntries(resource.scopeParams.map((p) => [p, params[p] ?? '']));
  const canon = canonicalOf(model, resource, scope);
  // an API that wraps the one object (`{data: {...}}`, Asana): the store holds the inner object (P4)
  const wrap = (item: Obj): Obj => (op.envelope ? { [op.envelope]: item } : item);
  if (op.bodyEnvelope && isObj(body) && isObj(body[op.bodyEnvelope])) body = body[op.bodyEnvelope];

  switch (op.kind) {
    case 'list': {
      const items = applyListQuery(op, canon ? await canon.unify(await store.list(ns, resource, scope)) : await store.list(ns, resource, scope), query);
      const total = items.length;
      const p = op.paging;
      const paged = p.limit || p.page || p.offset || p.cursor || p.startingAfter;
      // a scaled namespace caps page sizes like the real APIs (100), so long lists need paging
      const maxLimit = Math.min(mockScaleOf(ns.name) ? MOCK_SCALE_PAGE_MAX : 1000, p.maxLimit ?? 1000);
      const limit = Math.max(1, Math.min(maxLimit, Number(firstQuery(query, p.limit) ?? (paged ? (p.defaultLimit ?? 30) : total || 1)) || (p.defaultLimit ?? 30)));
      let offset = 0;
      let end: number | null = null;
      const idOf = (it: Obj) => String(it[resource.idField]);
      const after = firstQuery(query, p.startingAfter);
      const before = firstQuery(query, p.endingBefore);
      if (p.startingAfter && after) {
        const i = items.findIndex((it) => idOf(it) === after);
        if (i < 0) return problem(400, 'Bad Request', `No such object for ${p.startingAfter}: ${after}`, { code: 'resource_missing', param: p.startingAfter });
        offset = i + 1;
      } else if (p.endingBefore && before) {
        const i = items.findIndex((it) => idOf(it) === before);
        if (i < 0) return problem(400, 'Bad Request', `No such object for ${p.endingBefore}: ${before}`, { code: 'resource_missing', param: p.endingBefore });
        end = i;
        offset = Math.max(0, i - limit);
      } else if (p.offset) offset = Number(firstQuery(query, p.offset) ?? 0) || 0;
      else if (p.cursor && firstQuery(query, p.cursor)) {
        const c = readToken(p, firstQuery(query, p.cursor)!);
        // a token this list never issued: an error like a real API's (it used to restart at the first page)
        if (c === null && (realTokens || p.opaque)) return invalidToken(p);
        offset = c ?? 0;
      }
      else if (p.page) offset = pageOffset(firstQuery(query, p.page), pageBaseOf(op, dv), limit);
      const page = items.slice(offset, end ?? offset + limit);
      const more = end !== null ? offset > 0 : offset + page.length < total;
      const headers: Record<string, string> = { ...JSON_HEADERS };
      if (more && p.page && end === null) headers.link = `<?${p.page}=${Math.floor(offset / limit) + 1 + pageBaseOf(op, dv)}&${p.limit ?? 'per_page'}=${limit}>; rel="next"`;
      const expand = expandPaths(query, op.listWrapper?.arrayProp ?? null);
      const shown = expand.length ? await Promise.all(page.map((it) => expandItem(it, expand))) : page;
      if (op.listWrapper) return { status: 200, headers, body: listEnvelope(op, nsSeed, shown, total, more, !realTokens ? undefined : more && p.cursor && end === null ? issueToken(p, offset + page.length) : null, dv, !realTokens ? undefined : more && end === null ? nextQuery(p, offset + page.length, limit, pageBaseOf(op, dv)) : null, { path: opPath(op, params), query, offset, limit }) };
      return { status: op.successStatus, headers, body: shown };
    }
    case 'create': {
      const errs = checkBody(op.requestSchema, body);
      if (errs.length) return problem(422, 'Unprocessable Entity', errs.join('; '), { errors: errs });
      const item = await store.create(ns, resource, scope, (id) => {
        const it = { ...newItem(resource, hashSeed(nsSeed, resource.key, id), id, scope, dv), ...(isObj(body) ? body : {}) };
        it[resource.idField] = mockIdOf(resource, id);
        touch(it, store, true);
        return it;
      });
      if (canon) await canon.mirror(item);
      return { status: op.successStatus === 200 ? 200 : op.successStatus, headers: JSON_HEADERS, body: wrap(item) };
    }
    case 'read': {
      const found = await store.get(ns, resource, scope, params[op.idParam!] ?? '');
      const item = found && canon ? ((await canon.unify([found]))[0] ?? null) : found;
      if (!item) return problem(404, 'Not Found', `${resource.name} ${params[op.idParam!]} not found`);
      const expand = expandPaths(query, null);
      return { status: 200, headers: JSON_HEADERS, body: wrap(expand.length ? await expandItem(item, expand) : item) };
    }
    case 'update':
    case 'replace': {
      const id = op.bodyId ? (isObj(body) ? String(body[resource.idField] ?? '') : '') : (params[op.idParam!] ?? '');
      const found = await store.get(ns, resource, scope, id);
      const prev = found && canon ? ((await canon.unify([found]))[0] ?? null) : found;
      if (!prev) return problem(404, 'Not Found', `${resource.name} ${id} not found`);
      if (!isObj(body)) return problem(422, 'Unprocessable Entity', 'request body must be a JSON object');
      const next = op.kind === 'update' ? { ...prev, ...body } : { ...body };
      next[resource.idField] = prev[resource.idField];
      touch(next, store, false);
      // last writer wins; a concurrent delete in between makes it a 404
      if (!(await store.put(ns, resource, scope, id, next))) return problem(404, 'Not Found', `${resource.name} ${id} not found`);
      if (canon) await canon.mirror(next);
      return { status: op.successStatus === 204 ? 200 : op.successStatus, headers: JSON_HEADERS, body: wrap(next) };
    }
    case 'delete': {
      const id = params[op.idParam!] ?? '';
      // under a scope a delete ends the membership (an issue's label), not the object
      if (!(await store.remove(ns, resource, scope, id))) return problem(404, 'Not Found', `${resource.name} ${id} not found`);
      return { status: 204, headers: {}, body: null };
    }
  }
  return problem(500, 'Internal Server Error', 'unhandled mock operation');

  /**
   * Stripe's `expand[]=customer` (`data.customer` on a list): a field holding the id of an item a top-level resource
   * of that name has (`customer` → `/v1/customers`) is replaced by that item, also along a dotted path
   * (`invoice.subscription`). Ids the mock does not have, and paths that name no such field, are left as they are.
   */
  async function expandItem(item: Obj, paths: string[][]): Promise<Obj> {
    const out = structuredClone(item);
    for (const segs of paths) {
      let cur: Obj = out;
      for (const [i, seg] of segs.entries()) {
        let v = cur[seg];
        if (typeof v === 'string') {
          const target = Object.values(model.resources).find((r) => r.scopeParams.length === 0 && (r.name === seg || r.name === singularKey(seg)));
          const found = target ? await store.get(ns, target, {}, v) : null;
          if (!found) break;
          v = cur[seg] = structuredClone(found);
        }
        if (!isObj(v) || i === segs.length - 1) break;
        cur = v;
      }
    }
    return out;
  }

  /**
   * One state per entity (0.3.2): a nested collection of a top-level resource's objects (`seedKey`:
   * `/v1/charges/{charge}/refunds` → `/v1/refunds`) holds which ids belong to the scope; the state of each id is
   * the canonical collection's, with the scope fields it was listed under (`charge: "demo"`). Creates and updates
   * under the scope go to both (a delete under the scope only ends the membership); an id the canonical collection
   * no longer has is gone from the scope too.
   */
  function canonicalOf(m: OpenApiMockModel, r: MockResource, sc: Record<string, string>) {
    const c = r.seedKey ? m.resources[r.seedKey] : undefined;
    if (!c || c === r || c.idField !== r.idField || !c.scopeParams.every((p) => p in sc)) return null;
    const cScope = Object.fromEntries(c.scopeParams.map((p) => [p, sc[p]!]));
    const idOf = (it: Obj) => String(it[r.idField]);
    const stampOf = (it: Obj) => Object.fromEntries(r.scopeParams.filter((p) => p in it && !c.scopeParams.includes(p)).map((p) => [p, it[p]]));
    return {
      async unify(items: Obj[]): Promise<Obj[]> {
        const byId = new Map((await store.list(ns, c, cScope)).map((it) => [idOf(it), it]));
        const out: Obj[] = [];
        for (const it of items) {
          const cur = byId.get(idOf(it));
          if (!cur) continue;
          const stamp = stampOf(it);
          const merged = { ...cur, ...stamp };
          if (Object.entries(stamp).some(([k, v]) => cur[k] !== v)) await store.put(ns, c, cScope, idOf(it), merged);
          out.push(merged);
        }
        return out;
      },
      async mirror(item: Obj): Promise<void> {
        if (!(await store.put(ns, c, cScope, idOf(item), item))) await store.create(ns, c, cScope, () => ({ ...item }));
      },
    };
  }
}
