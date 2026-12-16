import * as z from 'zod';
import { Policy, type ToolDef } from '@neurouter/shared';
import type { ShorthandPolicy } from '@neurouter/shared/policy';
import { CedarEngine, type PolicyOutcome } from './dataplane/pipeline/cedar.js';
import type { PolicyCallContext } from './dataplane/pipeline/cedar-request.js';
import type { Principal } from './dataplane/pipeline/context.js';
import type { PriorCall } from './dataplane/pipeline/legacy-policy.js';
import { buildLayeredSet, type PolicyLayers } from './kernel/policy/native.js';
import { validateLayer, type LayerValidation } from './kernel/policy/validate.js';
import { policyWasm } from './kernel/policy/wasm.js';

/**
 * Offline policy tooling for the CLI (`neurouter policy validate|compile|test`): the same validation the console API
 * runs on save, and the cedar engine's decisions on a table of requests, without a server or database.
 */

export interface OfflineLayer {
  scope: 'org' | 'env';
  defaultEffect: 'allow' | 'deny';
  shorthand: ShorthandPolicy[];
  cedar: string | null;
}

/** Validates a layer against the tools of a build (`tools`) or an exported Cedar schema (`schema`), or neither. */
export function checkPolicyLayer(layer: OfflineLayer, against: { tools?: readonly ToolDef[]; schema?: string; label?: string }): LayerValidation {
  const label = against.label ?? 'build';
  const targets = against.tools || against.schema ? [{ serverId: label, serverSlug: label, buildId: label, buildHash: '', environments: [], tools: against.tools ?? [], ...(against.schema !== undefined && !against.tools ? { schema: against.schema } : {}) }] : [];
  return validateLayer(layer, targets);
}

/** One row of a `neurouter policy test` table. */
export interface PolicyCase {
  name?: string;
  tool: string;
  args?: Record<string, unknown>;
  /** The caller: an API key (default) or a signed-in user, with IdP groups and claims. */
  principal?: { type?: 'api_key' | 'user'; id?: string; scopes?: string[]; groups?: string[]; claims?: Record<string, string | string[]> };
  environment?: { slug?: string; kind?: 'dev' | 'qa' | 'prod' };
  mode?: 'tool' | 'code';
  dryRun?: boolean;
  /** Earlier calls of the task, oldest first. */
  history?: Array<{ tool: string; ok?: boolean }>;
  /** ISO time of the call (default: now). */
  now?: string;
  expect: 'allow' | 'deny';
  /** The policy expected to decide a deny (`org:…`, `env:…`, a shorthand name, or `nr:default-deny`). */
  policy?: string;
}

export interface PolicyCaseResult {
  name: string;
  ok: boolean;
  expected: string;
  got: string;
  policy: string | null;
  message: string | null;
}

/** Runs each case through the cedar engine on the layered set (org layer + environment layer + built-ins). */
export function runPolicyCases(input: { tools: readonly ToolDef[]; org?: { shorthand: ShorthandPolicy[]; cedar: string | null } | null; env: { shorthand: ShorthandPolicy[]; cedar: string | null }; defaultEffect: 'allow' | 'deny'; cases: readonly PolicyCase[] }): PolicyCaseResult[] {
  const layers: PolicyLayers = { org: input.org ?? null, env: input.env, defaultEffect: input.defaultEffect };
  const set = buildLayeredSet(policyWasm(), layers);
  const engine = new CedarEngine();
  const byName = new Map(input.tools.map((t) => [t.name, t]));
  return input.cases.map((c, i): PolicyCaseResult => {
    const name = c.name ?? `case ${i + 1}: ${c.tool}`;
    const expected = c.expect + (c.policy ? ` (${c.policy})` : '');
    const tool = byName.get(c.tool);
    if (!tool) return { name, ok: false, expected, got: `unknown tool "${c.tool}"`, policy: null, message: null };
    const out = engine.decide('cli', set, { ctx: callContext(c), tool, args: c.args ?? {}, history: historyOf(c, byName), now: c.now ? new Date(c.now) : new Date() });
    const got = outcomeLabel(out);
    const policy = out.kind === 'deny' || out.kind === 'error' ? out.policy : null;
    const decided = out.kind === 'allow' ? 'allow' : 'deny';
    const policyOk = !c.policy || policy === c.policy || (policy !== null && set.meta[c.policy]?.name === policy);
    return { name, ok: decided === c.expect && (c.expect === 'allow' || policyOk), expected, got, policy, message: out.kind === 'deny' || out.kind === 'error' ? out.message : out.kind === 'refuse' ? `${out.arg} ${out.reason}` : null };
  });
}

function outcomeLabel(o: PolicyOutcome): string {
  if (o.kind === 'allow') return 'allow';
  if (o.kind === 'refuse') return `deny (refused: ${o.arg} ${o.reason})`;
  return `deny (${o.policy})${o.kind === 'error' ? ` error: ${o.errors.join('; ')}` : ''}`;
}

function historyOf(c: PolicyCase, tools: Map<string, ToolDef>): PriorCall[] {
  return (c.history ?? []).map((h) => ({ tool: h.tool, tags: tools.get(h.tool)?.tags ?? [], ok: h.ok ?? true }));
}

function callContext(c: PolicyCase): PolicyCallContext {
  const p = c.principal ?? {};
  const scopes = (p.scopes ?? ['tools:read', 'tools:write']) as Principal['scopes'];
  const idp = { groups: p.groups ?? [], claims: p.claims ?? {} };
  const principal: Principal =
    p.type === 'user'
      ? { type: 'user', userId: p.id ?? 'user', oauthTokenId: 'token', oauthClientId: 'client', scopes, familyId: 'family', name: p.id ?? 'user', ...idp }
      : { type: 'api_key', userId: p.id ?? 'user', apiKeyId: 'key', scopes, profile: null, purpose: 'user', name: 'key', rateLimit: null, owner: idp };
  const env = c.environment ?? {};
  return {
    principal,
    environment: { id: 'env', slug: env.slug ?? 'dev', kind: env.kind ?? 'dev' },
    server: { id: 'server', slug: 'server' },
    mode: c.mode ?? 'tool',
    via: 'direct',
    dryRun: c.dryRun ?? false,
    origin: 'live',
    client: { name: 'neurouter-cli', version: null, protocolVersion: null, era: 'modern', caps: null },
    ip: '127.0.0.1',
    taskId: 'task',
  };
}

const issuesOf = (e: z.ZodError) => e.issues.slice(0, 3).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');

/** Shorthand rules as YAML/JSON gives them: a list, or `{ policies: [...] }` / `{ rules: [...] }`. Throws on invalid input. */
export function parsePolicyRules(raw: unknown): ShorthandPolicy[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? ((raw as { policies?: unknown }).policies ?? (raw as { rules?: unknown }).rules) : raw === null || raw === undefined ? [] : raw;
  const r = z.array(Policy).safeParse(list);
  if (!r.success) throw new Error(`not a list of shorthand policies: ${issuesOf(r.error)}`);
  return r.data as ShorthandPolicy[];
}

const PolicyCaseSchema = z.strictObject({
  name: z.string().optional(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()).optional(),
  principal: z
    .strictObject({ type: z.enum(['api_key', 'user']).optional(), id: z.string().optional(), scopes: z.array(z.string()).optional(), groups: z.array(z.string()).optional(), claims: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional() })
    .optional(),
  environment: z.strictObject({ slug: z.string().optional(), kind: z.enum(['dev', 'qa', 'prod']).optional() }).optional(),
  mode: z.enum(['tool', 'code']).optional(),
  dryRun: z.boolean().optional(),
  history: z.array(z.strictObject({ tool: z.string(), ok: z.boolean().optional() })).optional(),
  now: z.iso.datetime({ offset: true }).optional(),
  expect: z.enum(['allow', 'deny']),
  policy: z.string().optional(),
});

/** A test table: a list of cases, or `{ cases: [...] }`. Throws on invalid input. */
export function parsePolicyCases(raw: unknown): PolicyCase[] {
  const list = Array.isArray(raw) ? raw : (raw as { cases?: unknown } | null)?.cases;
  const r = z.array(PolicyCaseSchema).safeParse(list);
  if (!r.success) throw new Error(`not a list of test cases: ${issuesOf(r.error)}`);
  return r.data as PolicyCase[];
}
