import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, REPO_ROOT, type TestContext } from '../../test/fakes/app-context.js';

/** neurouter.yaml policy layers: `org.policies`, environment `policies` / `cedar` / `defaultEffect` (file revisions). */

const yaml = (env: string, org = '') => `version: 1
${org}servers:
  - slug: petstore
    name: Petstore
    spec: { path: ${join(REPO_ROOT, 'examples/petstore/openapi.yaml')} }
    environments:
      - slug: dev
        kind: dev
        baseUrl: https://petstore.example.test
${env}`;

describe('config-sync: policy layers from neurouter.yaml', () => {
  let t: TestContext;
  let dir: string;
  let file: string;
  let envId: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nr-policy-yaml-'));
    file = join(dir, 'neurouter.yaml');
    writeFileSync(join(dir, 'dev.cedar'), '@id("pet-one") @message("Pet 1 is private.")\nforbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_id == 1 };\n');
    writeFileSync(
      file,
      yaml(
        `        defaultEffect: allow
        policies:
          - name: no-deletes
            deny: { tools: [delete_pet] }
        cedar: { path: dev.cedar }
`,
        `org:
  policies:
    rules:
      - name: org-no-orders
        deny: { tools: [place_order] }
`,
      ),
    );
    t = await createTestContext({ NEUROUTER_CONFIG: file });
    const s = (await t.json(t.admin, { url: '/api/servers' }, 200)).items.find((x: any) => x.slug === 'petstore');
    envId = (await t.json(t.admin, { url: `/api/servers/${s.id}/environments` }, 200)).items.find((e: any) => e.slug === 'dev').id;
  }, 60_000);
  afterAll(async () => t?.close());

  it('publishes file revisions; the sets are file-managed and read-only in the console', async () => {
    const env = await t.json(t.admin, { url: `/api/environments/${envId}/policies` }, 200);
    expect(env).toMatchObject({ managedBy: 'file', fileManaged: true, config: { path: file }, published: { rev: 1, source: 'file', ruleCount: 1, hasCedar: true } });
    expect(env.current.policies.map((p: any) => p.id)).toEqual(['env:no-deletes', 'env:pet-one']);
    const org = await t.json(t.admin, { url: '/api/policies/org' }, 200);
    expect(org).toMatchObject({ managedBy: 'file', published: { rev: 1, source: 'file', ruleCount: 1 } });
    const put = await t.as(t.admin, { method: 'PUT', url: `/api/environments/${envId}/policies`, payload: { shorthand: [] } });
    expect(put.statusCode).toBe(409);
    expect(JSON.parse(put.body).code).toBe('config_managed');
    expect((await t.as(t.admin, { method: 'PUT', url: '/api/policies/org', payload: { shorthand: [] } })).statusCode).toBe(409);
  });

  it('a reload with the same content writes no revision; a change writes one', async () => {
    expect((await t.json(t.admin, { method: 'POST', url: '/api/config/reload' }, 200)).status).toBe('ok');
    expect((await t.json(t.admin, { url: `/api/environments/${envId}/policies/revisions` }, 200)).items).toHaveLength(1);
    writeFileSync(join(dir, 'dev.cedar'), '@id("pet-two")\nforbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.pet_id == 2 };\n');
    expect((await t.json(t.admin, { method: 'POST', url: '/api/config/reload' }, 200)).status).toBe('ok');
    const revs = (await t.json(t.admin, { url: `/api/environments/${envId}/policies/revisions` }, 200)).items;
    expect(revs.map((r: any) => [r.rev, r.source])).toEqual([[2, 'file'], [1, 'file']]);
  });

  it('a layer that does not validate is reported and keeps its last revision', async () => {
    writeFileSync(join(dir, 'dev.cedar'), 'forbid (principal, action == Action::"get_pet_by_id", resource) when { context.args.nope == 2 };\n');
    const r = await t.json(t.admin, { method: 'POST', url: '/api/config/reload' }, 422);
    const d = r.diagnostics.find((x: any) => x.code === 'policy_invalid');
    expect(d.message).toMatch(/^servers\.0\.environments\.0: the policies were not applied .*petstore build \w{8}: .*nope/);
    const v = await t.json(t.admin, { url: `/api/environments/${envId}/policies` }, 200);
    expect(v.published.rev).toBe(2);
  });
});

describe('config-sync: native Cedar authoring needs no flag', () => {
  let t: TestContext;
  afterAll(async () => t?.close());

  it('native Cedar, defaultEffect deny and org policies in the file are applied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nr-policy-yaml-native-'));
    const file = join(dir, 'neurouter.yaml');
    writeFileSync(file, yaml(`        defaultEffect: deny\n        cedar: { inline: '@id("all") permit (principal, action, resource);' }\n`, 'org:\n  policies:\n    rules:\n      - { name: x, deny: { tags: [danger] } }\n'));
    t = await createTestContext({ NEUROUTER_CONFIG: file });
    const st = await t.s.services.configSync.state();
    expect(st.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const s = (await t.json(t.admin, { url: '/api/servers' }, 200)).items.find((x: any) => x.slug === 'petstore');
    const envId = (await t.json(t.admin, { url: `/api/servers/${s.id}/environments` }, 200)).items.find((e: any) => e.slug === 'dev').id;
    expect(await t.json(t.admin, { url: `/api/environments/${envId}/policies` }, 200)).toMatchObject({ defaultEffect: 'deny', published: { rev: 1, hasCedar: true }, engine: { enabled: true, notEnforced: [] } });
    expect(await t.json(t.admin, { url: '/api/policies/org' }, 200)).toMatchObject({ published: { rev: 1, ruleCount: 1 } });
  }, 60_000);
});
