import { isIP } from 'node:net';
import type { ToolDef } from '@neurouter/shared';
import { argsTypeOf, wellFormed, type CedarRecord, type CedarType, type CompiledPolicySet } from '@neurouter/shared/policy';
import type { IdpAttributes } from '../../kernel/identity/claims.js';
import type { AccountAttributes, RunContext } from './context.js';

/**
 * Builds the Cedar request of one tool call (entities + context, §5). Everything comes from the gateway (the run
 * context, the tool definition, the task history, the clock); only `args` and the `Call` tags come from the agent,
 * and they cross as JSON values, never as policy text.
 *
 * The engine runs without a schema, so the request carries only what the policy set reads (`CompiledPolicySet.needs`);
 * `full` builds everything (native Cedar policies, and the conformance tests against the generated schema).
 */

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type EntityUid = {
  type: string;
  id: string;
};
export interface EntityJson {
  uid: EntityUid;
  attrs: Record<string, Json>;
  parents: EntityUid[];
  tags?: Record<string, string>;
}
export interface CedarRequest {
  principal: EntityUid;
  action: EntityUid;
  resource: EntityUid;
  context: Record<string, Json>;
  entities: EntityJson[];
}

/** What the call needs besides the request: the argument `no-raw-urls` names, or a refused argument (S9). */
export interface BuiltRequest {
  request: CedarRequest;
  rawUrlArg: string | null;
  refused: { arg: string; reason: string } | null;
}

/** One earlier call of the task (data-flow `sequence` rules read the successful ones). */
export interface PriorCall {
  tool: string;
  tags: string[];
  ok: boolean;
}

/** The parts of the run context the request reads. */
export type PolicyCallContext = Pick<RunContext, 'principal' | 'environment' | 'server' | 'mode' | 'via' | 'dryRun' | 'origin' | 'client' | 'ip' | 'taskId' | 'admin'>;

export interface PolicyInput {
  ctx: PolicyCallContext;
  tool: ToolDef;
  /** Validated, defaulted args with agent-visible names (step 5). */
  args: Record<string, unknown>;
  history: readonly PriorCall[];
  now: Date;
}

const entity = (type: string, id: string): { __entity: EntityUid } => ({ __entity: { type, id } });
const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

/* ------------------------------------------------------------------ built-in no-raw-urls */

const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** The first path argument holding an absolute URL or `..` (built-in `no-raw-urls`), or null. */
export function rawUrlArg(tool: ToolDef, args: Record<string, unknown>): string | null {
  if (tool.binding.type !== 'http') return null;
  const pathArgs = new Set(tool.binding.params.filter((p) => p.in === 'path').map((p) => p.arg));
  for (const [visible, orig] of Object.entries(tool.args?.renamed ?? {})) if (pathArgs.has(orig)) pathArgs.add(visible);
  for (const [k, v] of Object.entries(args)) {
    if (!pathArgs.has(k) || typeof v !== 'string') continue;
    if (URL_RE.test(v) || v.includes('..')) return k;
  }
  return null;
}

/* ------------------------------------------------------------------ time */

const formats = new Map<string, Intl.DateTimeFormat | null>();

/** Minute of day in `zone` (an unknown zone falls back to UTC). */
export function localMinute(zone: string, now: Date): number {
  let hh = now.getUTCHours();
  let mm = now.getUTCMinutes();
  let f = formats.get(zone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: false });
    } catch {
      f = null;
    }
    if (formats.size < 1000) formats.set(zone, f);
  }
  if (f) {
    const parts = f.formatToParts(now);
    hh = Number(parts.find((p) => p.type === 'hour')?.value ?? hh) % 24;
    mm = Number(parts.find((p) => p.type === 'minute')?.value ?? mm);
  }
  return hh * 60 + mm;
}

/* ------------------------------------------------------------------ args → typed values */

/** Cedar `decimal`: 4 fraction digits, signed 64-bit. */
const DECIMAL_MAX = 922337203685477;

/** A number a policy references but can't compare exactly (S9): the call is refused as invalid arguments. */
class Refused extends Error {
  constructor(readonly reason: string, readonly arg = '') {
    super(reason);
  }
}

function decimalOf(n: number, strict: boolean): Json | undefined {
  if (!Number.isFinite(n) || Math.abs(n) > DECIMAL_MAX) {
    if (strict) throw new Refused('is outside the range policies can compare');
    return undefined;
  }
  const s = String(n);
  const frac = s.includes('e-') ? 99 : (s.split('.')[1]?.length ?? 0);
  if (frac > 4 && strict) throw new Refused('has more than 4 decimal places, which policies cannot compare exactly');
  const fixed = n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '.0');
  return { __extn: { fn: 'decimal', arg: fixed === '-0.0' ? '0.0' : fixed } };
}

/** A value of Cedar type `t`, or undefined when it doesn't fit (left out). `strict`: refuse numbers instead of rounding. */
function valueOf(t: CedarType, v: unknown, strict: boolean): Json | undefined {
  if (v === null || v === undefined) return undefined;
  switch (t.k) {
    case 'String':
      return typeof v === 'string' ? wellFormed(v) : undefined;
    case 'Bool':
      return typeof v === 'boolean' ? v : undefined;
    case 'Long':
      if (typeof v !== 'number') return undefined;
      if (Number.isSafeInteger(v)) return v;
      if (strict) throw new Refused('is outside the integer range policies can compare');
      return undefined;
    case 'decimal':
      return typeof v === 'number' ? decimalOf(v, strict) : undefined;
    case 'Set': {
      if (!Array.isArray(v)) return undefined;
      const out: Json[] = [];
      for (const x of v) {
        const c = valueOf(t.of, x, strict);
        if (c !== undefined) out.push(c);
      }
      return out;
    }
    case 'Record':
      return typeof v === 'object' && !Array.isArray(v) ? recordValue(t, v as Record<string, unknown>, () => strict) : undefined;
  }
}

/** A record with the declared attributes only (undeclared keys are left out). */
function recordValue(t: CedarRecord, v: Record<string, unknown>, strictFor: (k: string) => boolean): Record<string, Json> {
  const out = dict<Json>();
  for (const [k, a] of Object.entries(t.attrs)) {
    if (!Object.hasOwn(v, k)) continue;
    const c = valueOf(a.type, v[k], strictFor(k));
    if (c !== undefined) out[k] = c;
  }
  return out;
}

const argTypes = new WeakMap<object, CedarRecord>();

/** `context.args` for a tool (types cached per input schema object). Numbers of `strictArgs` are refused, not rounded. */
export function argsValue(tool: ToolDef, args: Record<string, unknown>, strictArgs: ReadonlySet<string>): Record<string, Json> {
  let t = argTypes.get(tool.inputSchema);
  if (!t) {
    t = argsTypeOf(tool.inputSchema);
    argTypes.set(tool.inputSchema, t);
  }
  const out = dict<Json>();
  for (const [k, a] of Object.entries(t.attrs)) {
    if (!Object.hasOwn(args, k)) continue;
    try {
      const c = valueOf(a.type, args[k], strictArgs.has(k));
      if (c !== undefined) out[k] = c;
    } catch (err) {
      if (err instanceof Refused) throw new Refused(err.reason, k);
      throw err;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ principal (§5.1) */

const MAX_GROUPS = 100;
const MAX_CLAIM_BYTES = 256;
const MAX_CLAIM_ITEMS = 100;

/** The IdP attributes behind a principal: its own, or (API keys) its owner's. Absent: none mapped. */
function idpOf(p: RunContext['principal']): Partial<IdpAttributes> | undefined {
  return p.type === 'api_key' ? p.owner : p;
}

const claimString = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && Buffer.byteLength(x) <= MAX_CLAIM_BYTES;

function groupsOf(a: Partial<IdpAttributes> | undefined): EntityUid[] {
  const g = a?.groups;
  if (!Array.isArray(g)) return [];
  return [...new Set(g.filter(claimString).map(wellFormed))].slice(0, MAX_GROUPS).map((id) => ({ type: 'Group', id }));
}

/** Mapped claims (§5.5): a string, or a set of strings; anything else is dropped. Own keys only. */
function claimsOf(a: Partial<IdpAttributes> | undefined): Record<string, Json> {
  const out = dict<Json>();
  const c = a?.claims;
  if (!c || typeof c !== 'object') return out;
  for (const [k, v] of Object.entries(c)) {
    if (claimString(v)) out[wellFormed(k)] = wellFormed(v);
    else if (Array.isArray(v)) out[wellFormed(k)] = [...new Set(v.filter(claimString).map(wellFormed))].slice(0, MAX_CLAIM_ITEMS);
  }
  return out;
}

/**
 * Why the principal's groups are unknown (the IdP did not send the whole set), else null. Policies that reference
 * groups must then not be decided from the partial list (§5.5): see `CedarEngine.decide`.
 */
export function groupsUnknownReason(p: RunContext['principal']): string | null {
  const a = idpOf(p);
  if (!a?.groupsUnknown) return null;
  return a.unknownReason?.trim() || 'groups unknown: the identity provider did not send the full group list';
}

/** The principal's entity uid. */
export function principalUid(p: RunContext['principal']): EntityUid {
  if (p.type === 'api_key') return { type: 'ApiKey', id: p.apiKeyId };
  if (p.type === 'external') return { type: 'External', id: wellFormed(`${p.issuer}|${p.subject}`) };
  return { type: p.customer ? 'Customer' : 'User', id: p.userId };
}

/**
 * A member's account attributes (§5.1, gateway-set): `role` (the organization role: owner, admin or viewer) and
 * `email_domain` (lower-case, from the account's email). Absent for a user who is not an active member, and for
 * customers and external principals.
 */
function accountAttrs(a: AccountAttributes | undefined): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (a?.role) out.role = a.role;
  if (a?.emailDomain) out.email_domain = wellFormed(a.emailDomain);
  return out;
}

/** The principal entity, its owner (API keys: `principal.owner`, with the owner's groups and claims) and their groups. */
export function principalEntities(ctx: PolicyCallContext): EntityJson[] {
  const p = ctx.principal;
  const uid = principalUid(p);
  const scopes = [...p.scopes];
  const idp = idpOf(p);
  const claims = claimsOf(idp);
  const groups = groupsOf(idp);
  const groupEntities = groups.map((g) => ({ uid: g, attrs: {}, parents: [] }));
  if (p.type === 'api_key') {
    const owner = entity('User', p.userId);
    return [
      { uid, attrs: { name: wellFormed(p.name), purpose: p.purpose, ...(p.profile ? { profile: p.profile } : {}), scopes, owner }, parents: [] },
      // the owner is known by id, account (role, email domain), groups and claims here (not by name or scopes)
      { uid: owner.__entity, attrs: { claims, ...accountAttrs(p.account) }, parents: groups },
      ...groupEntities,
    ];
  }
  let attrs: Record<string, Json>;
  if (p.type === 'external') attrs = { name: wellFormed(p.name), issuer: wellFormed(p.issuer), subject: wellFormed(p.subject), scopes, claims };
  else if (p.customer) attrs = { name: wellFormed(p.name), environment: ctx.environment.slug, scopes, claims };
  else attrs = { name: wellFormed(p.name), scopes, claims, ...(p.oauthClientId ? { client_id: p.oauthClientId } : {}), ...accountAttrs(p.account) };
  return [{ uid, attrs, parents: groups }, ...groupEntities];
}

/* ------------------------------------------------------------------ resource (§5.3) */

function mcpHints(a: unknown): Record<string, Json> {
  const o = a && typeof a === 'object' ? (a as Record<string, unknown>) : {};
  return { ...(typeof o.readOnlyHint === 'boolean' ? { upstream_read_only_hint: o.readOnlyHint } : {}), ...(typeof o.destructiveHint === 'boolean' ? { upstream_destructive_hint: o.destructiveHint } : {}) };
}

function toolAttrs(tool: ToolDef, only: readonly string[] | null): Record<string, Json> {
  const b = tool.binding;
  const all: Record<string, Json> = {
    name: tool.name,
    kind: tool.kind,
    tags: [...tool.tags],
    read_only: tool.risk.readOnly,
    write: tool.risk.write,
    destructive: tool.risk.destructive,
    idempotent: tool.risk.idempotent,
    open_world: tool.risk.openWorld,
    deprecated: tool.deprecated,
    pinned: tool.pinned,
    ...(b.type === 'http' ? { method: b.method, path_template: b.pathTemplate } : {}),
    ...(b.type === 'graphql' ? { operation: b.operationType } : {}),
    path_args: b.type === 'http' ? pathArgs(tool) : [],
    // MCP upstreams: the upstream tool and what the server itself claims (Neurouter's own risk is `read_only` etc.)
    ...(b.type === 'mcp' ? { operation: 'tools/call', upstream_tool: b.toolName, ...mcpHints(b.annotations) } : {}),
  };
  if (!only) return all;
  const out: Record<string, Json> = {};
  for (const k of only) if (k in all) out[k] = all[k]!;
  return out;
}

/** Agent-visible names of the tool's path arguments. */
function pathArgs(tool: ToolDef): string[] {
  if (tool.binding.type !== 'http') return [];
  const orig = new Set(tool.binding.params.filter((p) => p.in === 'path').map((p) => p.arg));
  const renamedFrom = new Map(Object.entries(tool.args?.renamed ?? {}).map(([visible, o]) => [o, visible]));
  return [...orig].map((a) => renamedFrom.get(a) ?? a).sort();
}

/* ------------------------------------------------------------------ the request */

/** Legacy `argMatches` view of an argument: the string, or its JSON text. */
function tagView(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return typeof s === 'string' ? wellFormed(s) : undefined;
}

/** Legacy `argMatches` test, verbatim (missing arg, invalid regex: no match). */
function regexHit(args: Record<string, unknown>, arg: string, re: RegExp | null): boolean {
  const v = args[arg];
  try {
    return v !== undefined && re !== null && re.test(typeof v === 'string' ? v : JSON.stringify(v));
  } catch {
    return false;
  }
}

const compiledRegexes = new WeakMap<CompiledPolicySet, Array<RegExp | null>>();
function regexesOf(set: CompiledPolicySet): Array<RegExp | null> {
  let r = compiledRegexes.get(set);
  if (!r) {
    r = set.derived.map((d) => {
      try {
        return new RegExp(d.re);
      } catch {
        return null;
      }
    });
    compiledRegexes.set(set, r);
  }
  return r;
}

/** `context.task` (§9): the tools and tags of the task's successful calls, in a set each. */
function taskSummary(ctx: PolicyCallContext, history: readonly PriorCall[]): Json {
  const okTools = new Set<string>();
  const okTags = new Set<string>();
  for (const h of history) {
    if (!h.ok) continue;
    okTools.add(h.tool);
    for (const t of h.tags) okTags.add(t);
  }
  return { present: ctx.taskId !== null, ok_tools: [...okTools], ok_tags: [...okTags], calls: history.length };
}

/** `context.time` with the zones the set names. */
function timeOf(set: CompiledPolicySet, now: Date, full: boolean): Json {
  const local = dict<Json>();
  for (const z of set.needs.zones) local[z] = localMinute(z, now);
  return { utc_minute: now.getUTCHours() * 60 + now.getUTCMinutes(), local, ...(full ? { now: { __extn: { fn: 'datetime', arg: now.toISOString() } } } : {}) };
}

/** The context every action shares: how the call came in, the environment, the clock, the task, the client. */
function sharedContext(set: CompiledPolicySet, ctx: PolicyCallContext, history: readonly PriorCall[], now: Date): Record<string, Json> {
  const out: Record<string, Json> = {
    mode: ctx.mode,
    via: ctx.via,
    dry_run: ctx.dryRun === true,
    env: { slug: ctx.environment.slug, kind: ctx.environment.kind },
    origin: ctx.origin,
    time: timeOf(set, now, true),
    task: taskSummary(ctx, history),
    client: ctx.client.name ? { name: wellFormed(ctx.client.name) } : {},
  };
  if (ctx.ip && isIP(ctx.ip) && !ctx.ip.includes('%')) out.ip = { __extn: { fn: 'ip', arg: ctx.ip } };
  // Admin MCP (docs/admin-mcp.md): the scopes in effect and what the call changes; only on the system server
  if (ctx.admin) {
    out.scopes = [...ctx.admin.scopes];
    const t = ctx.admin.target ?? { scope: 'none', prod: true, gated: true, security: false };
    out.target = { scope: t.scope, prod: t.prod, gated: t.gated, security: t.security, ...(t.envKind ? { env_kind: t.envKind } : {}) };
  }
  return out;
}

/** The action of a script run (§8.4): evaluated once, before the script runs; the resource is the server. */
export const SCRIPTS_RUN = 'scripts/run';

/** What `Action::"scripts/run"` is decided on (gateway-set; the code only as its hash and size). */
export interface ScriptPolicyInput {
  ctx: PolicyCallContext;
  code: { hash: string; bytes: number };
  /** Tool names of the functions the script names (`scriptFunctions`). */
  namedTools: readonly string[];
  history: readonly PriorCall[];
  now: Date;
}

/** The request of a script run: always the whole request (only native Cedar policies can name this action). */
export function buildScriptRequest(set: CompiledPolicySet, input: ScriptPolicyInput): BuiltRequest {
  const { ctx } = input;
  const server = { type: 'Server', id: ctx.server.slug };
  const context: Record<string, Json> = {
    ...sharedContext(set, ctx, input.history, input.now),
    code_hash: input.code.hash,
    code_bytes: input.code.bytes,
    named_tools: [...new Set(input.namedTools)].sort(),
  };
  const entities: EntityJson[] = [{ uid: { type: 'Action', id: SCRIPTS_RUN }, attrs: {}, parents: [] }, { uid: server, attrs: { slug: ctx.server.slug }, parents: [] }, ...principalEntities(ctx)];
  return { request: { principal: principalUid(ctx.principal), action: { type: 'Action', id: SCRIPTS_RUN }, resource: server, context, entities }, rawUrlArg: null, refused: null };
}

export function buildRequest(set: CompiledPolicySet, input: PolicyInput, opts: { full?: boolean } = {}): BuiltRequest {
  const { ctx, tool, args, history, now } = input;
  const full = opts.full === true || set.needs.full;
  const resourceUid = { type: 'Tool', id: `${ctx.server.slug}/${tool.name}` };
  const entities: EntityJson[] = [{ uid: { type: 'Action', id: tool.name }, attrs: {}, parents: [{ type: 'Action', id: 'tools/call' }] }];

  // derived booleans: no-raw-urls, then the JS regexes
  const raw = rawUrlArg(tool, args);
  const derived: Record<string, Json> = { nr_raw_url: raw !== null };
  const res = regexesOf(set);
  set.derived.forEach((d, i) => {
    derived[d.key] = regexHit(args, d.arg, res[i] ?? null);
  });
  const context: Record<string, Json> = { derived };

  // resource
  const resourceAttrs = full ? null : set.needs.resource;
  if (full || resourceAttrs!.length) entities.push({ uid: resourceUid, attrs: toolAttrs(tool, resourceAttrs), parents: full ? [{ type: 'Server', id: ctx.server.slug }] : [] });
  if (full) entities.push({ uid: { type: 'Server', id: ctx.server.slug }, attrs: { slug: ctx.server.slug }, parents: [] });

  // the call's args as text tags
  const tagNames = full ? Object.keys(args) : set.needs.callTags;
  if (full || tagNames.length) {
    const tags = dict<string>();
    for (const k of tagNames) {
      const v = full ? args[k] : Object.hasOwn(args, k) ? args[k] : undefined;
      if (v === undefined) continue;
      const s = tagView(v);
      if (s !== undefined) tags[wellFormed(k)] = s;
    }
    entities.push({ uid: { type: 'Call', id: 'call' }, attrs: {}, parents: [], tags });
    context.call = entity('Call', 'call');
  }

  if (full || set.needs.task) context.task = taskSummary(ctx, history);
  if (full || set.needs.zones.length) context.time = timeOf(set, now, full);

  let refused: BuiltRequest['refused'] = null;
  if (full) {
    try {
      context.args = argsValue(tool, args, new Set(set.argRefs));
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      refused = { arg: err.arg, reason: err.reason };
      context.args = {};
    }
    Object.assign(context, sharedContext(set, ctx, history, now));
    entities.push(...principalEntities(ctx));
  }

  return { request: { principal: principalUid(ctx.principal), action: { type: 'Action', id: tool.name }, resource: resourceUid, context, entities }, rawUrlArg: raw, refused };
}
