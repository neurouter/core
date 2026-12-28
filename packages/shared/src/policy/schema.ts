import type { JsonSchema, ToolDef } from '../domain/tool-model.js';
import { cedarString } from './cedar-text.js';

/**
 * Per-server Cedar schema from the tools' input schemas. The conventions follow Cedar's own MCP schema generator
 * (one action per tool in the `tools/call` group, typed `context.args`), with our own number policy, agent-visible
 * argument names and deterministic output.
 *
 * JSON Schema → Cedar: string → String, integer → Long, number → decimal, boolean → Bool, array of T → Set<T>, object
 * with `properties` → record (an attribute is optional unless `required` and without a default), a primitive
 * `oneOf`/`anyOf` of one type → that type, object branches → one merged record with every attribute optional.
 * Everything else (open maps, mixed unions, arrays without items, nesting deeper than `MAX_DEPTH`) is omitted from
 * `context.args`; those arguments stay readable as text through `context.call.getTag("<arg>")`.
 */

export type CedarType =
  | { k: 'String' }
  | { k: 'Long' }
  | { k: 'Bool' }
  | { k: 'decimal' }
  | { k: 'Set'; of: CedarType }
  | { k: 'Record'; attrs: Record<string, CedarAttr> };
export interface CedarAttr {
  type: CedarType;
  required: boolean;
}
export type CedarRecord = Extract<CedarType, { k: 'Record' }>;

/** Nesting cap for argument types (records and sets); deeper parts are omitted. Keeps request depth far below the engine's limit. */
export const MAX_ARG_DEPTH = 8;

interface Ctx {
  root: JsonSchema;
  refs: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function resolveRef(s: Record<string, unknown>, c: Ctx): Record<string, unknown> | null {
  const ref = s.$ref;
  if (typeof ref !== 'string') return s;
  if (!ref.startsWith('#/') || c.refs > MAX_ARG_DEPTH) return null;
  let cur: unknown = c.root;
  for (const raw of ref.slice(2).split('/')) {
    const seg = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObj(cur)) return null;
    cur = cur[seg];
  }
  if (!isObj(cur)) return null;
  c.refs++;
  const out = resolveRef(cur, c);
  c.refs--;
  return out;
}

function typesOf(s: Record<string, unknown>): string[] {
  const t = s.type;
  if (typeof t === 'string') return [t];
  if (Array.isArray(t)) return t.filter((x): x is string => typeof x === 'string');
  const vals = Array.isArray(s.enum) ? s.enum : 'const' in s ? [s.const] : null;
  if (vals?.length) {
    const kinds = new Set(vals.filter((v) => v !== null).map((v) => (typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v)));
    if (kinds.size === 1) return [...kinds];
    if (kinds.size === 2 && kinds.has('integer') && kinds.has('number')) return ['number'];
    return [];
  }
  if (isObj(s.properties)) return ['object'];
  if (isObj(s.items)) return ['array'];
  return [];
}

function same(a: CedarType, b: CedarType): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Merges object branches: every attribute optional; attributes whose types conflict are dropped. */
function mergeRecords(rs: CedarRecord[]): CedarRecord {
  const attrs: Record<string, CedarAttr> = Object.create(null) as Record<string, CedarAttr>;
  const conflict = new Set<string>();
  for (const r of rs) {
    for (const [k, a] of Object.entries(r.attrs)) {
      if (conflict.has(k)) continue;
      const prev = attrs[k];
      if (prev && !same(prev.type, a.type)) {
        conflict.add(k);
        delete attrs[k];
        continue;
      }
      attrs[k] = { type: a.type, required: false };
    }
  }
  return { k: 'Record', attrs };
}

function convert(schema: unknown, c: Ctx, depth: number): CedarType | null {
  if (!isObj(schema) || depth > MAX_ARG_DEPTH) return null;
  const s = resolveRef(schema, c);
  if (!s) return null;
  for (const key of ['oneOf', 'anyOf'] as const) {
    const branches = s[key];
    if (!Array.isArray(branches) || !branches.length) continue;
    const ts = branches.map((b) => (isObj(b) && typesOf(resolveRef(b, c) ?? {}).join() === 'null' ? 'null' : convert(b, c, depth)));
    const real = ts.filter((t) => t !== 'null');
    if (!real.length || real.some((t) => t === null)) return null;
    const types = real as CedarType[];
    if (types.every((t) => same(t, types[0]!))) return types[0]!;
    if (types.every((t) => t.k === 'Record')) return mergeRecords(types as CedarRecord[]);
    if (types.every((t) => t.k === 'Long' || t.k === 'decimal')) return { k: 'decimal' };
    return null;
  }
  if (Array.isArray(s.allOf) && s.allOf.length) {
    const parts = s.allOf.map((b) => convert(b, c, depth));
    const own = isObj(s.properties) ? convert({ ...s, allOf: undefined }, c, depth) : null;
    const all = [...parts, ...(own ? [own] : [])];
    if (all.length === 1 && all[0]) return all[0];
    if (all.every((t): t is CedarRecord => t?.k === 'Record')) {
      const attrs: Record<string, CedarAttr> = Object.create(null) as Record<string, CedarAttr>;
      for (const r of all) for (const [k, a] of Object.entries(r.attrs)) {
        const prev = attrs[k];
        if (prev && !same(prev.type, a.type)) return null;
        attrs[k] = { type: a.type, required: a.required || (prev?.required ?? false) };
      }
      return { k: 'Record', attrs };
    }
    return null;
  }
  const types = typesOf(s).filter((t) => t !== 'null');
  if (types.length !== 1) {
    if (types.length === 2 && types.includes('integer') && types.includes('number')) return { k: 'decimal' };
    return null;
  }
  switch (types[0]) {
    case 'string':
      return { k: 'String' };
    case 'integer':
      return { k: 'Long' };
    case 'number':
      return { k: 'decimal' };
    case 'boolean':
      return { k: 'Bool' };
    case 'array': {
      const of = convert(s.items, c, depth + 1);
      return of ? { k: 'Set', of } : null;
    }
    case 'object':
      return recordOf(s, c, depth + 1);
    default:
      return null;
  }
}

function recordOf(s: Record<string, unknown>, c: Ctx, depth: number): CedarRecord | null {
  if (!isObj(s.properties)) return null;
  const required = new Set(Array.isArray(s.required) ? s.required.filter((x): x is string => typeof x === 'string') : []);
  const attrs: Record<string, CedarAttr> = Object.create(null) as Record<string, CedarAttr>;
  for (const name of Object.keys(s.properties).sort()) {
    const ps = s.properties[name];
    const t = convert(ps, c, depth);
    if (!t) continue;
    const resolved = isObj(ps) ? resolveRef(ps, c) : null;
    const hasDefault = resolved !== null && 'default' in resolved;
    attrs[name] = { type: t, required: required.has(name) && !hasDefault };
  }
  return { k: 'Record', attrs };
}

/** The Cedar record type of a tool's `context.args` (agent-visible names; hidden args are not in the input schema). */
export function argsTypeOf(inputSchema: JsonSchema): CedarRecord {
  const c: Ctx = { root: inputSchema, refs: 0 };
  const s = resolveRef(inputSchema, c);
  return (s && recordOf(s, c, 1)) ?? { k: 'Record', attrs: Object.create(null) as Record<string, CedarAttr> };
}

export function typeText(t: CedarType): string {
  switch (t.k) {
    case 'Set':
      return `Set<${typeText(t.of)}>`;
    case 'Record': {
      const parts = Object.entries(t.attrs).map(([k, a]) => `${cedarString(k)}${a.required ? '' : '?'}: ${typeText(a.type)}`);
      return parts.length ? `{ ${parts.join(', ')} }` : '{}';
    }
    default:
      return t.k;
  }
}

/** A mapped IdP claim (`identity.claims`, phase 4): its Cedar type. */
export type ClaimType = 'string' | 'long' | 'bool' | 'set';

export interface SchemaOptions {
  /** Mapped claims (`principal.claims.*`); none until claims mapping is configured. */
  claims?: Record<string, ClaimType>;
  /** IANA zones the policy set names (`context.time.local`). */
  zones?: readonly string[];
  /** Derived booleans the policy set uses (`context.derived`), besides `nr_raw_url`. */
  derived?: readonly string[];
  /**
   * Former tool names declared as actions too (`former → current`), with the current tool's context. Only for
   * validation, and only for policies that name the current tool next to the former one: an overlay rename keeps both
   * names in a policy until no environment runs a build with the old one.
   */
  aliases?: Readonly<Record<string, string>>;
}

const CLAIM_TEXT: Record<ClaimType, string> = { string: 'String', long: 'Long', bool: 'Bool', set: 'Set<String>' };

/** Context attributes every action shares (§5.4): how the call came in, the environment, clock, task and client. */
function sharedContextText(o: SchemaOptions): string[] {
  const local = (o.zones ?? []).map((z) => `${cedarString(z)}: Long`).join(', ');
  return ['mode: String', 'via: String', 'dry_run: Bool', 'env: Env', 'origin: String', `time: { now: datetime, utc_minute: Long, local: { ${local} } }`, 'task: Task', 'client: { name?: String }', 'ip?: ipaddr'];
}

/** Context attributes every per-tool action shares (§5.4); `args` is added per tool. */
function contextText(o: SchemaOptions, args: string | null): string {
  const derived = ['nr_raw_url', ...(o.derived ?? [])].map((d) => `${cedarString(d)}: Bool`).join(', ');
  return [...(args ? [`args: ${args}`] : []), 'call: Call', ...sharedContextText(o), `derived: { ${derived} }`].join(', ');
}

/**
 * The Cedar schema of one server build (§5.6): principals, `Tool`/`Server`, the `tools/call` action group and one
 * action per visible tool. Deterministic for the same input (tools sorted by name, attributes by key).
 */
export function cedarSchema(tools: readonly ToolDef[], o: SchemaOptions = {}): string {
  const claims = Object.entries(o.claims ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, t]) => `${cedarString(k)}?: ${CLAIM_TEXT[t]}`).join(', ');
  const lines = [
    `type Claims = { ${claims} };`,
    'entity Group;',
    // an API key's owner (`ApiKey.owner`) is known only by id, account, claims and groups: name and scopes are optional;
    // `role` and `email_domain` only for an active member of the organization
    'entity User in [Group] = { name?: String, role?: String, email_domain?: String, scopes?: Set<String>, claims: Claims, client_id?: String };',
    'entity Customer in [Group] = { name: String, environment: String, scopes: Set<String>, claims: Claims };',
    'entity ApiKey = { name: String, purpose: String, profile?: String, scopes: Set<String>, owner: User };',
    'entity External in [Group] = { name: String, issuer: String, subject: String, scopes: Set<String>, claims: Claims };',
    'entity Server = { slug: String };',
    'entity Tool in [Server] = { name: String, kind: String, tags: Set<String>, read_only: Bool, write: Bool, destructive: Bool, idempotent: Bool, open_world: Bool, deprecated: Bool, pinned: Bool, method?: String, path_template?: String, operation?: String, path_args: Set<String>, upstream_tool?: String, upstream_read_only_hint?: Bool, upstream_destructive_hint?: Bool };',
    'entity Call tags String;',
    'type Env = { slug: String, kind: String };',
    'type Task = { present: Bool, ok_tools: Set<String>, ok_tags: Set<String>, calls: Long };',
    'action "tools/call";',
    // a script run (§8.4), once before the script runs: the code as its hash and size, the tools it names
    `action "scripts/run" appliesTo { principal: [User, Customer, ApiKey, External], resource: [Server], context: { code_hash: String, code_bytes: Long, named_tools: Set<String>, ${sharedContextText(o).join(', ')} } };`,
  ];
  const visible = tools.filter((t) => !t.hidden).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const t of visible) {
    lines.push(`type ${t.name}_Args = ${typeText(argsTypeOf(t.inputSchema))};`);
    lines.push(`action ${cedarString(t.name)} in [Action::"tools/call"] appliesTo { principal: [User, Customer, ApiKey, External], resource: [Tool], context: { ${contextText(o, `${t.name}_Args`)} } };`);
  }
  const names = new Set(visible.map((t) => t.name));
  for (const [former, current] of Object.entries(o.aliases ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (names.has(former) || !names.has(current)) continue;
    lines.push(`action ${cedarString(former)} in [Action::"tools/call"] appliesTo { principal: [User, Customer, ApiKey, External], resource: [Tool], context: { ${contextText(o, `${current}_Args`)} } };`);
  }
  return `${lines.join('\n')}\n`;
}
