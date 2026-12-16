/* Test helpers for the policy engine tests (not imported by production code). */
import type { ToolDef } from '@neurouter/shared';
import type { PolicySpec } from '../../kernel/runtime-config.js';
import type { PolicyCallContext, PolicyInput, PriorCall } from '../../dataplane/pipeline/cedar-request.js';
import { compiledFor, type CedarEngine, type EngineSet, type PolicyOutcome } from '../../dataplane/pipeline/cedar.js';
import { evaluateReference } from '../oracle/yaml-reference.js';

export function tool(name: string, o: { tags?: string[]; path?: string[]; renamed?: Record<string, string>; write?: boolean; kind?: 'http' | 'graphql' | 'composite'; inputSchema?: Record<string, unknown> } = {}): ToolDef {
  const kind = o.kind ?? 'http';
  const binding =
    kind === 'http'
      ? { type: 'http' as const, method: o.write ? ('POST' as const) : ('GET' as const), pathTemplate: `/${name}/${(o.path ?? []).map((p) => `{${p}}`).join('/')}`, params: (o.path ?? []).map((p) => ({ arg: p, in: 'path' as const, name: p, required: true })), successStatuses: [200], responseContentType: 'application/json', security: [] }
      : kind === 'graphql'
        ? { type: 'graphql' as const, operationType: o.write ? ('mutation' as const) : ('query' as const), document: '', variables: [], resultPath: [] }
        : { type: 'composite' as const, script: '', namespace: 'x' };
  return {
    name,
    pyName: `x.${name}`,
    title: name,
    description: name,
    kind,
    inputSchema: o.inputSchema ?? { type: 'object', properties: {} },
    binding,
    risk: { readOnly: !o.write, destructive: false, idempotent: !o.write, openWorld: true, write: Boolean(o.write) },
    tags: o.tags ?? [],
    hidden: false,
    pinned: false,
    deprecated: false,
    examples: [],
    pySignature: '',
    sourceRef: { pointer: '' },
    ...(o.renamed ? { args: { renamed: o.renamed } } : {}),
    overlayApplied: [],
    key: name,
    defHash: name,
  } as ToolDef;
}

export function callCtx(o: Partial<PolicyCallContext> = {}): PolicyCallContext {
  return {
    principal: { type: 'api_key', userId: 'u1', apiKeyId: 'k1', scopes: ['tools:read', 'tools:write'], profile: null, purpose: 'user', name: 'key', rateLimit: null },
    environment: { id: 'env1', slug: 'dev', kind: 'dev' },
    server: { id: 's1', slug: 'srv' },
    mode: 'tool',
    via: 'direct',
    dryRun: false,
    origin: 'live',
    client: { name: 'test', version: null, protocolVersion: null, era: 'modern', caps: null },
    ip: '127.0.0.1',
    taskId: 'task1',
    ...o,
  };
}

export function input(t: ToolDef, args: Record<string, unknown> = {}, history: PriorCall[] = [], now = new Date('2026-12-16T10:00:00Z'), ctx = callCtx()): PolicyInput {
  return { ctx, tool: t, args, history, now };
}

/** The test-only reference evaluator's answer (test/oracle/yaml-reference.ts) as a policy outcome. */
export function reference(rules: readonly PolicySpec[], i: PolicyInput): PolicyOutcome {
  const r = evaluateReference(rules, i.tool, i.args, i.history, i.now);
  return r.deny ? { kind: 'deny', policy: r.policy, message: r.message, policies: [] } : { kind: 'allow', policies: [] };
}

/** True when both answer the same for the agent (allow/deny, policy name and message). */
export function sameAnswer(a: PolicyOutcome, b: PolicyOutcome): boolean {
  if (a.kind === 'allow' || b.kind === 'allow') return a.kind === b.kind;
  if (a.kind === 'refuse' || b.kind === 'refuse') return false;
  return a.policy === b.policy && a.message === b.message;
}

let slot = 0;
/** Reference vs Cedar on one input; returns both answers and whether they agree. */
export function compare(engine: CedarEngine, rules: readonly PolicySpec[], i: PolicyInput, set: EngineSet = compiledFor(rules)): { reference: PolicyOutcome; cedar: PolicyOutcome; same: boolean } {
  const r = reference(rules, i);
  const c = engine.decide(`slot${slot++ % 4}`, set, i);
  return { reference: r, cedar: c, same: sameAnswer(r, c) };
}
