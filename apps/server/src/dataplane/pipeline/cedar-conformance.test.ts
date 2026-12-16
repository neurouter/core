import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type * as CedarWasm from '@cedar-policy/cedar-wasm/nodejs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compile, synthesizeExample } from '@neurouter/compiler';
import { cedarSchema, compileShorthand } from '@neurouter/shared/policy';
import type { ToolDef } from '@neurouter/shared';
import { REPO_ROOT } from '../../test/fakes/server.js';
import { callCtx, input } from '../../test/fakes/policy.js';
import { ArgValidator } from './arg-validate.js';
import { buildRequest, buildScriptRequest } from './cedar-request.js';
import type { PolicyCallContext } from './cedar-request.js';

/**
 * T5: every request the builder makes conforms to the schema generated for the build (`validateRequest: true`), for
 * every visible tool with its checked example, every principal type, and the policy-set features that add context
 * (zones, derived booleans). Builds from specs in the repository (the full GitHub and Stripe descriptions are too large
 * for CI; they were checked in the P0 spike).
 */
const cedar = createRequire(import.meta.url)('@cedar-policy/cedar-wasm/nodejs') as typeof CedarWasm;

const BUILDS: Array<[string, string, string | null, string]> = [
  ['petstore', 'examples/petstore/openapi.yaml', null, 'petstore'],
  ['github subset + agent-ready overlay', 'examples/github/github-subset.json', 'examples/github/agent-ready.overlay.yaml', 'github'],
  ['github subset (raw)', 'examples/github/github-subset.json', null, 'github'],
  ['stripe form fixture', 'apps/server/src/test/fixtures/stripe-form.openapi.json', null, 'stripe'],
  ['acme orders', 'examples/acme-orders/openapi.yaml', null, 'acme'],
  ['graphql countries', 'examples/graphql-countries/schema.graphql', null, 'countries'],
];

const set = compileShorthand([
  { name: 'hours', deny: { tags: ['x'], when: { outsideHours: '08:00-18:00 Europe/Helsinki', argMatches: { q: '^\\d+$' } } } },
  { name: 'flow', deny: { sequence: { first: { tags: ['a'] }, then: { tags: ['b'] } } } },
]);

const principals: Array<[string, PolicyCallContext['principal']]> = [
  ['api key', callCtx().principal],
  ['user', { type: 'user', userId: 'u1', oauthTokenId: 't', oauthClientId: 'c', scopes: ['tools:read'], familyId: 'f', name: 'Ann' }],
  ['customer', { type: 'user', userId: 'u2', oauthTokenId: null, oauthClientId: null, scopes: ['tools:read'], familyId: 'f', name: 'Cu', customer: true }],
  ['external', { type: 'external', subject: 's"1', issuer: 'https://idp.example', scopes: ['tools:read'], bearer: 'x', name: 'Ext' }],
  ['user with groups', { type: 'user', userId: 'u3', oauthTokenId: null, oauthClientId: null, scopes: [], familyId: 'f', name: 'G', groups: ['finance', 'eng'], claims: { region: 'emea', roles: ['a', 'b'] } }],
  ['api key with owner', { type: 'api_key', userId: 'u4', apiKeyId: 'k4', scopes: [], profile: 'p', purpose: 'user', name: 'K', rateLimit: null, owner: { groups: ['finance'], claims: { region: 'emea' } } }],
  ['external, groups unknown', { type: 'external', subject: 's2', issuer: 'https://idp.example', scopes: [], bearer: 'x', name: 'E', groups: ['g'], claims: { roles: ['a'] }, groupsUnknown: true, unknownReason: 'r' }],
  ['member with account', { type: 'user', userId: 'u7', oauthTokenId: 't', oauthClientId: null, scopes: ['tools:read'], familyId: 'f', name: 'M', account: { role: 'viewer', emailDomain: 'example.com' } }],
  ['api key, owner with account', { type: 'api_key', userId: 'u8', apiKeyId: 'k8', scopes: [], profile: null, purpose: 'eval', name: 'K', rateLimit: null, account: { role: 'owner', emailDomain: 'example.org' } }],
];

describe('T5: requests conform to the generated schema', () => {
  it.each(BUILDS)('%s', async (_label, spec, overlay, ns) => {
    const r = await compile({ spec: { bytes: readFileSync(resolve(REPO_ROOT, spec)) }, ...(overlay ? { overlay: readFileSync(resolve(REPO_ROOT, overlay), 'utf8') } : {}), namespace: ns });
    const tools = r.tools.filter((t: ToolDef) => !t.hidden);
    expect(tools.length).toBeGreaterThan(0);
    const schema = cedarSchema(tools, { zones: set.needs.zones, derived: set.derived.map((d) => d.key), claims: { region: 'string', roles: 'set' } });
    const parsed = cedar.preparseSchema(`t5-${ns}-${tools.length}`, schema);
    expect(parsed.type, JSON.stringify(parsed)).toBe('success');
    cedar.preparsePolicySet('t5', { staticPolicies: set.policies });
    const failures: string[] = [];
    let checked = 0;
    let skipped = 0;
    const validator = new ArgValidator();
    for (const t of tools) {
      // calls that reach the policy step passed argument validation: use the examples that conform
      const candidates = [t.checkedExample?.arguments, synthesizeExample(t, null), ...t.examples.map((e) => e.arguments)].filter((x): x is Record<string, unknown> => Boolean(x));
      const valid = candidates.map((c) => ({ c, r: validator.check(t.defHash, t.inputSchema, c) })).find((x) => x.r.ok);
      if (!valid) {
        skipped++;
        continue;
      }
      const ex = (valid.r.ok ? valid.r.value : undefined) ?? valid.c;
      for (const [who, principal] of principals) {
        const b = buildRequest(set, input(t, ex, [{ tool: 'x', tags: ['a'], ok: true }], new Date('2026-03-29T00:30:00Z'), callCtx({ principal, server: { id: 's', slug: ns } })), { full: true });
        const a = cedar.statefulIsAuthorized({ ...b.request, preparsedPolicySetId: 't5', preparsedSchemaName: `t5-${ns}-${tools.length}`, validateRequest: true } as unknown as CedarWasm.StatefulAuthorizationCall);
        checked++;
        const errs = a.type === 'success' ? a.response.diagnostics.errors.map((e) => e.error.message) : a.errors.map((e) => e.message);
        if (errs.length && failures.length < 5) failures.push(`${t.name} (${who}): ${errs.join('; ')}`);
      }
    }
    // a script run (`Action::"scripts/run"`) of every principal, naming some of the build's tools
    for (const [who, principal] of principals) {
      const ctx = callCtx({ principal, server: { id: 's', slug: ns }, mode: 'code', via: 'direct' });
      const b = buildScriptRequest(set, { ctx, code: { hash: 'abc', bytes: 42 }, namedTools: tools.slice(0, 3).map((t) => t.name), history: [{ tool: 'x', tags: ['a'], ok: true }], now: new Date('2026-03-29T00:30:00Z') });
      const a = cedar.statefulIsAuthorized({ ...b.request, preparsedPolicySetId: 't5', preparsedSchemaName: `t5-${ns}-${tools.length}`, validateRequest: true } as unknown as CedarWasm.StatefulAuthorizationCall);
      const errs = a.type === 'success' ? a.response.diagnostics.errors.map((e) => e.error.message) : a.errors.map((e) => e.message);
      if (errs.length && failures.length < 5) failures.push(`scripts/run (${who}): ${errs.join('; ')}`);
    }
    expect(failures).toEqual([]);
    expect(checked).toBe((tools.length - skipped) * principals.length);
    expect(skipped).toBeLessThan(tools.length / 10);
  }, 120_000);
});
