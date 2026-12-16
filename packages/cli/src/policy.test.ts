import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { buildProgram } from './main.js';

const ROOT = resolve(import.meta.dirname, '../../..');

async function run(args: string[]): Promise<{ code: number | undefined; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')));
  process.exitCode = undefined;
  try {
    await buildProgram().exitOverride().parseAsync(['node', 'neurouter', ...args]);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  const code = process.exitCode as number | undefined;
  process.exitCode = undefined;
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('neurouter policy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nr-policy-'));
  const f = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const tools = join(dir, 'tools.json');
  beforeAll(async () => {
    const r = await run(['compile', '--spec', join(ROOT, 'examples/petstore/openapi.yaml'), '--namespace', 'petstore', '--out', tools]);
    expect(r.code).toBeUndefined();
  }, 30_000);

  const rules = () => f('rules.yaml', '- name: no-deletes\n  deny: { tools: [delete_pet, delet_order] }\n  message: No deletes.\n');
  const cedar = () => f('policies.cedar', '@id("pet-one") @message("Pet 1 is private.")\nforbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_id == 1 };\n');

  it('validate: per-policy "applies to", unknown-tool warnings, ok', async () => {
    const r = await run(['policy', 'validate', '--tools', tools, '--rules', rules(), '--cedar', cedar()]);
    expect(r.code).toBeUndefined();
    expect(r.out).toContain('forbid env:no-deletes  (applies to 1 tool)');
    expect(r.out).toContain('forbid env:pet-one  (applies to 1 tool)');
    expect(r.err).toContain('warning: unknown_tool: env:no-deletes: no-deletes: no checked build has a tool named "delet_order"');
    expect(r.out).toMatch(/ok$/);
  });

  it('validate: a type error against the build exits 1 with the policy id', async () => {
    const bad = f('bad.cedar', '@id("typo")\nforbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_idd == 1 };\n');
    const r = await run(['policy', 'validate', '--tools', tools, '--cedar', bad]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/error: cedar_validation: env:typo: .*pet_idd/);
  });

  it('validate: org rules naming per-tool actions are rejected', async () => {
    const r = await run(['policy', 'validate', '--scope', 'org', '--tools', tools, '--cedar', cedar()]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('org_per_tool_action');
  });

  it('validate against an exported schema (API response JSON)', async () => {
    const { cedarSchema } = await import('@neurouter/shared/policy');
    const { readTools } = await import('./commands/policy.js');
    const schema = f('schema.json', JSON.stringify({ schema: cedarSchema(readTools(tools)) }));
    expect((await run(['policy', 'validate', '--schema', schema, '--cedar', cedar()])).code).toBeUndefined();
    const bad = f('bad2.cedar', 'forbid (principal, action == Action::"no_such_tool", resource);');
    expect((await run(['policy', 'validate', '--schema', schema, '--cedar', bad])).code).toBe(1);
  });

  it('compile prints the layered Cedar', async () => {
    const r = await run(['policy', 'compile', '--rules', rules()]);
    expect(r.out).toContain('@id("env:no-deletes")');
    expect(r.out).toContain('forbid');
  });

  it('test runs a table of requests and reports PASS/FAIL', async () => {
    const cases = f(
      'cases.yaml',
      [
        'cases:',
        '  - { name: pet one is private, tool: get_pet_by_id, args: { pet_id: 1 }, expect: deny, policy: env:pet-one }',
        '  - { name: pet two is fine, tool: get_pet_by_id, args: { pet_id: 2 }, expect: allow }',
        '  - { name: no deletes, tool: delete_pet, args: { pet_id: 2 }, expect: deny, policy: no-deletes }',
        '  - { name: org blocks orders, tool: place_order, args: {}, expect: deny, policy: org-no-orders }',
        '  - { name: wrong expectation, tool: get_inventory, expect: deny }',
      ].join('\n'),
    );
    const org = f('org.yaml', '- name: org-no-orders\n  deny: { tools: [place_order] }\n');
    const r = await run(['policy', 'test', '--tools', tools, '--rules', rules(), '--cedar', cedar(), '--org-rules', org, '--cases', cases]);
    expect(r.out).toContain('PASS pet one is private: deny (env:pet-one)');
    expect(r.out).toContain('PASS pet two is fine: allow');
    expect(r.out).toContain('PASS no deletes: deny (no-deletes)');
    expect(r.out).toContain('PASS org blocks orders: deny (org-no-orders)');
    expect(r.out).toContain('FAIL wrong expectation: expected deny, got allow');
    expect(r.out).toContain('4 passed, 1 failed');
    expect(r.code).toBe(1);
  });

  it('test with defaultEffect deny: only permitted calls pass', async () => {
    const permit = f('permit.cedar', '@id("reads")\npermit (principal, action in Action::"tools/call", resource) when { resource.read_only };\n');
    const cases = f('cases2.yaml', '- { tool: get_inventory, expect: allow }\n- { tool: delete_pet, args: { pet_id: 3 }, expect: deny, policy: nr:default-deny }\n');
    const r = await run(['policy', 'test', '--tools', tools, '--cedar', permit, '--default-effect', 'deny', '--cases', cases]);
    expect(r.out).toContain('2 passed, 0 failed');
    expect(r.code).toBeUndefined();
  });
});
