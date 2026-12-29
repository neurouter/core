import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { compile } from '@neurouter/compiler';
import type { ToolDef } from '@neurouter/shared';
import { cedarSchema, compileShorthand, NR_DEFAULT_ALLOW, NR_NO_RAW_URLS } from '@neurouter/shared/policy';
import { PETSTORE } from '../../test/fakes/app-context.js';
import { buildLayeredSet, failClosedSet, lintNative, MAX_CEDAR_NESTING, parseNative, precheckCedarText } from './native.js';
import { validateLayer, type BuildTarget } from './validate.js';
import { policyWasm } from './wasm.js';

const cedar = policyWasm();
let tools: ToolDef[];
let target: BuildTarget;
beforeAll(async () => {
  tools = (await compile({ spec: { bytes: readFileSync(PETSTORE) }, namespace: 'petstore' })).tools;
  target = { serverId: 's1', serverSlug: 'petstore', buildId: 'b1', buildHash: 'h1', environments: ['dev'], tools };
});

describe('precheckCedarText', () => {
  it('rejects deep nesting before the engine sees it (ignores brackets in strings and comments)', () => {
    const deep = `forbid (principal, action, resource) when { ${'('.repeat(MAX_CEDAR_NESTING + 5)}true${')'.repeat(MAX_CEDAR_NESTING + 5)} };`;
    expect(precheckCedarText(deep)[0]!.code).toBe('cedar_too_deep');
    expect(precheckCedarText(`// ${'('.repeat(200)}\nforbid (principal, action, resource) when { context.x == "${'['.repeat(200)}" };`)).toEqual([]);
    // the engine survives: the text never reached it
    expect(parseNative(cedar, deep, 'env').issues[0]!.code).toBe('cedar_too_deep');
    expect(parseNative(cedar, 'forbid (principal, action, resource);', 'env').policies).toHaveLength(1);
  });

  it('rejects text over the size cap', () => {
    expect(precheckCedarText(`// ${'x'.repeat(70 * 1024)}`)[0]!.code).toBe('cedar_too_large');
  });
});

describe('parseNative', () => {
  it('prefixes ids with the layer, accepts a matching prefix, refuses another layer’s prefix', () => {
    const p = parseNative(cedar, '@id("a") forbid (principal, action, resource);\n@id("env:b") forbid (principal, action, resource);\nforbid (principal, action, resource);', 'env');
    expect(p.issues).toEqual([]);
    expect(p.policies.map((x) => x.id)).toEqual(['env:a', 'env:b', 'env:policy3']);
    const bad = parseNative(cedar, '@id("org:a") forbid (principal, action, resource);', 'env');
    expect(bad.issues[0]!.code).toBe('cedar_id_prefix');
    expect(parseNative(cedar, '@id("nr:x") forbid (principal, action, resource);', 'org').issues[0]!.code).toBe('cedar_id_prefix');
  });

  it('reports duplicates, templates and parse errors as issues (never throws)', () => {
    expect(parseNative(cedar, '@id("a") forbid (principal, action, resource);\n@id("a") permit (principal, action, resource);', 'env').issues[0]!.code).toBe('cedar_id_duplicate');
    expect(parseNative(cedar, 'permit (principal == ?principal, action, resource);', 'env').issues.map((i) => i.code)).toContain('cedar_template');
    expect(parseNative(cedar, 'forbid (principal action resource', 'env').issues[0]!.code).toBe('cedar_parse');
  });

  it('keeps @message', () => {
    expect(parseNative(cedar, '@id("a") @message("No.") forbid (principal, action, resource);', 'env').policies[0]!.message).toBe('No.');
  });

  it('accepts @approval_when on an approval policy; refuses it alone or empty', () => {
    expect(parseNative(cedar, '@id("a") @approval("role:admin") @approval_when("only for refunds over 100") forbid (principal, action, resource);', 'env').issues).toEqual([]);
    expect(parseNative(cedar, '@id("a") @approval_when("only for refunds") forbid (principal, action, resource);', 'env').issues.map((i) => i.code)).toEqual(['approval_annotation']);
    expect(parseNative(cedar, '@id("a") @approval("role:admin") @approval_when("") forbid (principal, action, resource);', 'env').issues.map((i) => i.code)).toEqual(['approval_annotation']);
  });
});

describe('lintNative', () => {
  const lint = (text: string, scope: 'org' | 'env', d: 'allow' | 'deny' = 'allow') => lintNative(parseNative(cedar, text, scope).policies, scope, d).map((i) => `${i.severity}:${i.code}`);
  it('org: per-tool actions are errors; context.args and permits are warnings', () => {
    expect(lint('forbid (principal, action == Action::"get_pet_by_id", resource);', 'org')).toContain('error:org_per_tool_action');
    expect(lint('forbid (principal, action == Action::"scripts/run", resource) when { context.env.kind == "prod" };', 'org')).toEqual([]);
    expect(lint('forbid (principal, action in Action::"tools/call", resource) when { context.args.x == 1 };', 'org')).toEqual(['warning:org_context_args']);
    expect(lint('permit (principal, action in Action::"tools/call", resource) when { resource.read_only };', 'org')).toEqual(['warning:org_permit']);
  });
  it('env: permit in default-allow does nothing; forbid-everything; agent-asserted context in a permit', () => {
    expect(lint('permit (principal, action, resource);', 'env')).toEqual(['warning:permit_no_effect']);
    expect(lint('permit (principal, action, resource);', 'env', 'deny')).toEqual([]);
    expect(lint('forbid (principal, action, resource);', 'env')).toEqual(['warning:forbid_everything']);
    expect(lint('permit (principal, action, resource) when { context.client.name == "x" };', 'env', 'deny')).toEqual(['warning:permit_untrusted_context']);
  });
});

describe('buildLayeredSet', () => {
  const org = { shorthand: [{ name: 'org-rule', deny: { tools: ['place_order'] } }], cedar: '@id("org-native") forbid (principal, action in Action::"tools/call", resource) when { resource.destructive };' };
  const env = { shorthand: [{ name: 'env-rule', deny: { tools: ['delete_pet'] } }], cedar: '@id("env-native") @message("No pet 1.") forbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_id == 1 };' };

  it('orders built-ins, org shorthand, org Cedar, env shorthand, env Cedar, default', () => {
    const s = buildLayeredSet(cedar, { org, env, defaultEffect: 'allow' });
    const ids = Object.keys(s.policies).sort((a, b) => s.meta[a]!.order - s.meta[b]!.order);
    expect(ids).toEqual([NR_NO_RAW_URLS, 'org:org-rule', 'org:org-native', 'env:env-rule', 'env:env-native', NR_DEFAULT_ALLOW]);
    expect(s.meta['env:env-native']).toMatchObject({ name: 'env:env-native', message: 'No pet 1.', source: 'cedar', effect: 'forbid' });
    expect(s.needs.full).toBe(true);
    expect(s.argRefs).toContain('pet_id');
  });

  it('shorthand-only layers equal the layered shorthand compile (existing environments keep their set)', () => {
    const s = buildLayeredSet(cedar, { org: null, env: { shorthand: env.shorthand, cedar: null }, defaultEffect: 'allow' });
    const { hash: _h, ...rest } = s;
    expect(rest).toEqual(compileShorthand(env.shorthand));
  });

  it('defaultEffect deny has no default allow; stored text that does not parse throws (callers fail closed)', () => {
    expect(buildLayeredSet(cedar, { org: null, env, defaultEffect: 'deny' }).policies[NR_DEFAULT_ALLOW]).toBeUndefined();
    expect(() => buildLayeredSet(cedar, { org: null, env: { shorthand: [], cedar: 'forbid (' }, defaultEffect: 'allow' })).toThrow(/do not parse/);
    const closed = failClosedSet('x');
    expect(Object.keys(closed.policies)).toEqual(['nr:policy-error']);
  });
});

describe('validateLayer', () => {
  it('strict validation per build: errors carry the layered policy id; shorthand compiles and validates', () => {
    const v = validateLayer({ scope: 'env', defaultEffect: 'allow', shorthand: [{ name: 'r', deny: { tools: ['delete_pet'], when: { argMatches: { pet_id: '^9+$' } } } }], cedar: '@id("typo") forbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.petid == 1 };' }, [target]);
    expect(v.ok).toBe(false);
    expect(v.builds[0]!.errors.map((e) => e.policyId)).toEqual(['env:typo']);
    expect(v.compiled).toContain('@id("env:r")');
    expect(v.compiled).toContain('@id("typo")');
  });

  it('a former tool name validates only next to the current name (an overlay rename keeps both until nothing runs the old one)', () => {
    const renamed: BuildTarget = { ...target, buildId: 'b-renamed', tools: tools.map((t) => (t.name === 'get_pet_by_id' ? { ...t, name: 'fetch_pet' } : t)), aliases: { get_pet_by_id: 'fetch_pet' } };
    const layer = (text: string) => validateLayer({ scope: 'env', defaultEffect: 'allow', shorthand: [], cedar: text }, [renamed], { cedar });
    expect(layer('@id("both") forbid (principal, action in [Action::"get_pet_by_id", Action::"fetch_pet"], resource) when { context.args.pet_id == 1 };').ok).toBe(true);
    expect(layer('@id("old") forbid (principal, action == Action::"get_pet_by_id", resource);').ok).toBe(false);
    // one policy pairing the names does not let another name the old one alone
    expect(layer('@id("both") forbid (principal, action in [Action::"get_pet_by_id", Action::"fetch_pet"], resource);\n@id("old") forbid (principal, action == Action::"get_pet_by_id", resource);').ok).toBe(false);
    // without the alias (no build of the server had the name), the old name is unknown
    expect(validateLayer({ scope: 'env', defaultEffect: 'allow', shorthand: [], cedar: '@id("both") forbid (principal, action in [Action::"get_pet_by_id", Action::"fetch_pet"], resource);' }, [{ ...renamed, buildId: 'b-renamed-2', aliases: {} }], { cedar }).ok).toBe(false);
  });

  it('org layer: defaultEffect deny is an error', () => {
    expect(validateLayer({ scope: 'org', defaultEffect: 'deny', shorthand: [], cedar: null }, [target]).issues.map((i) => i.code)).toContain('org_default_effect');
  });

  it('"applies to" equals the action set getValidRequestEnvsPolicy derives from the schema (visible tools)', () => {
    const texts = [
      'forbid (principal, action == Action::"get_pet_by_id", resource);',
      'forbid (principal, action in [Action::"get_pet_by_id", Action::"delete_pet"], resource);',
      'forbid (principal, action in Action::"tools/call", resource) when { resource.read_only };',
      'forbid (principal, action, resource);',
    ];
    const schema = cedarSchema(tools);
    for (const text of texts) {
      const v = validateLayer({ scope: 'env', defaultEffect: 'allow', shorthand: [], cedar: text }, [target]);
      const envs = cedar.getValidRequestEnvsPolicy(text as never, schema as never);
      expect(envs.type).toBe('success');
      const actions = envs.type === 'success' ? envs.actions.filter((a) => a !== 'Action::"tools/call"' && a !== 'Action::"scripts/run"') : [];
      expect(v.policies[0]!.appliesTo, text).toBe(actions.length);
    }
  });
});
