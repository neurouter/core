import { compile, type CompileResult } from '@neurouter/compiler';
import { ALL_ENDPOINTS, buildOpenApi, hasCapability, type Capability } from '@neurouter/shared';
import type { TenantRole } from '../tenancy/types.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { CLASSIFICATION, VIRTUAL_TOOLS, exposedTools, isExposed, toolTags } from './classification.js';
import { requiredAdminScope, roleAllows } from './policies.js';
import { adminBuildInput, pruneSchemaPath } from './spec.js';

/**
 * The Admin MCP classification (docs/admin-mcp.md): every endpoint of the REST contract is either an admin tool or
 * deliberately not one. A new endpoint without a decision fails here, so it ships hidden and CI says why.
 */
describe('Admin MCP classification', () => {
  it('every registry endpoint has a decision, and no decision names a removed endpoint', () => {
    const keys: string[] = ALL_ENDPOINTS.map((e) => e.key);
    const missing = keys.filter((k) => !(k in CLASSIFICATION));
    const extra = Object.keys(CLASSIFICATION).filter((k) => !keys.includes(k));
    expect(missing, `classify these endpoints in kernel/admin-mcp/classification.ts (expose them as tools or say why not): ${missing.join(', ')}`).toEqual([]);
    expect(extra, 'classifications of endpoints that no longer exist').toEqual([]);
  });

  it('tool names are unique snake_case verb_noun names', () => {
    const names = [...Object.values(CLASSIFICATION).filter(isExposed).map((c) => c.tool), ...Object.keys(VIRTUAL_TOOLS)];
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z]+(_[a-z0-9]+)*$/);
    for (const n of names) expect(n.length).toBeLessThanOrEqual(48);
  });

  it('a GET is a read and a read is a GET, unless the classification says why', () => {
    for (const { key, def } of ALL_ENDPOINTS) {
      const c = CLASSIFICATION[key];
      if (!isExposed(c)) continue;
      const get = def.method === 'GET';
      if (get !== (c.class === 'R')) expect(c.why, `${key}: ${def.method} classed ${c.class} needs a reason (why)`).toBeTruthy();
    }
  });

  it('excluded endpoints say why', () => {
    for (const [key, c] of Object.entries(CLASSIFICATION)) if (!c.expose) expect(c.reason.length, key).toBeGreaterThan(10);
  });

  it('the hard limits: approving, members, invites, IdP mapping, organizations, sign-in and the Admin MCP itself are never tools', () => {
    const never = ['approvals.decide', 'members.update', 'members.remove', 'members.invite', 'settings.updateIdentity', 'environments.setSecret', 'auth.logout', 'me.get', 'invites.accept'];
    for (const k of never) if (k in CLASSIFICATION) expect(isExposed(CLASSIFICATION[k]), k).toBe(false);
    for (const k of Object.keys(CLASSIFICATION)) {
      if (/^(adminMcp|keyReveals|tenants|invites|auth)\./.test(k)) expect(isExposed(CLASSIFICATION[k]), k).toBe(false);
    }
    // secretRequests.get is the person's page, create is the agent's ask
    expect(isExposed(CLASSIFICATION['secretRequests.get'])).toBe(false);
    expect(isExposed(CLASSIFICATION['secretRequests.create'])).toBe(true);
  });

  it('destructive tools carry risk:destructive and security-relevant tools are tagged', () => {
    for (const [k, c] of Object.entries(CLASSIFICATION)) {
      if (!isExposed(c)) continue;
      if (c.class === 'D') expect(toolTags(c), k).toContain('risk:destructive');
      if (/^(keys\.(create|revoke)|oauthGrants\.revoke|oauthClients\.(block|unblock))$/.test(k)) expect(c.scope, k).toBe('keys');
    }
    expect(toolTags(CLASSIFICATION['servers.delete'] as never)).toEqual(expect.arrayContaining(['risk:destructive', 'risk:owner-if-prod']));
  });

  it('MCP upstreams: accepting held builds or a new authorization server, and ending sign-ins, always need an approval; trust and env refs too', () => {
    const c = (k: string) => CLASSIFICATION[k] as Extract<(typeof CLASSIFICATION)[string], { expose: true }>;
    for (const k of ['mcpUpstreams.accept', 'mcpUpstreams.acceptIssuer', 'mcpUpstreams.sharedDisconnect', 'mcpUpstreams.revokeConnection']) {
      expect(isExposed(CLASSIFICATION[k]), k).toBe(true);
      expect(toolTags(c(k)), k).toContain('risk:security');
    }
    // the shared sign-in happens in a person's browser
    expect(isExposed(CLASSIFICATION['mcpUpstreams.sharedConnect'])).toBe(false);
    const upd = c('mcpUpstreams.update').security!;
    expect(upd({ id: 'x', annotationTrust: 'trust' })).toBe(true);
    expect(upd({ id: 'x', sync: { accept: 'all' } })).toBe(true);
    expect(upd({ id: 'x', sourceEnvironmentId: 'e' })).toBe(true);
    expect(upd({ id: 'x', sync: { interval: '1h', accept: 'additive' }, annotationTrust: 'verify' })).toBe(false);
    // a deployment variable sent to a URL the agent chose (GraphQL introspection header)
    const src = { source: { graphqlEndpoint: 'https://example.test/graphql', headerRef: { name: 'Authorization', secretRef: 'env:SOME_TOKEN' } } };
    for (const k of ['specs.preview', 'specs.reimport', 'servers.create']) {
      expect(c(k).security!(src), k).toBe(true);
      expect(c(k).security!({ source: { url: 'https://example.test/openapi.json' } }), k).toBe(false);
    }
    // the overlay editor's checks are reads
    for (const k of ['overlays.impact', 'overlays.searchPreview', 'overlays.selectors', 'tools.byKey']) expect(c(k).class, k).toBe('R');
  });

  it('hidden argument paths exist in the request body they hide', () => {
    for (const { key, def } of ALL_ENDPOINTS) {
      const c = CLASSIFICATION[key];
      if (!isExposed(c) || !c.hideArgs?.length) continue;
      const doc = buildOpenApi({ endpoints: [{ key, def }] });
      const op = Object.values(Object.values(doc.paths)[0]!)[0]!;
      const schema = (op.requestBody as { content: Record<string, { schema: unknown }> } | undefined)?.content['application/json']?.schema;
      for (const p of c.hideArgs) {
        const before = JSON.stringify(schema);
        const copy = JSON.parse(before);
        pruneSchemaPath(copy, p.split('.'));
        expect(JSON.stringify(copy), `${key}: ${p} is not in the body schema`).not.toBe(before);
      }
    }
  });

  it('role parity: a tool is usable by exactly the roles the console endpoint allows', () => {
    const roles: TenantRole[] = ['owner', 'admin', 'viewer'];
    for (const { key, def } of ALL_ENDPOINTS) {
      const c = CLASSIFICATION[key];
      if (!isExposed(c)) continue;
      for (const r of roles) {
        const console = (def.access as readonly string[]).includes('user') || (def.access as readonly string[]).some((a) => hasCapability(r, a as Capability));
        expect(roleAllows(r, def.access as readonly string[], (role, cap) => hasCapability(role, cap as Capability)), `${key} for ${r}`).toBe(console);
      }
    }
  });

  it('the scope a tool needs follows its class and area', () => {
    const tools = exposedTools();
    expect(requiredAdminScope({ tags: toolTags(tools.get('list_servers')!.c), risk: { write: false } })).toBe('admin:read');
    expect(requiredAdminScope({ tags: toolTags(tools.get('create_server')!.c), risk: { write: true } })).toBe('admin:write');
    expect(requiredAdminScope({ tags: toolTags(tools.get('create_api_key')!.c), risk: { write: true } })).toBe('admin:keys');
    expect(requiredAdminScope({ tags: toolTags(tools.get('request_secret')!.c), risk: { write: true } })).toBe('admin:secrets');
  });
});

describe('Admin MCP generated build', () => {
  let input: ReturnType<typeof adminBuildInput>;
  let out: CompileResult;
  beforeAll(async () => {
    input = adminBuildInput({ version: 'test' });
    out = await compile({ spec: { bytes: Buffer.from(input.spec), format: 'openapi-3.1' }, overlay: input.overlay, namespace: '_admin' });
  }, 60_000);

  it('compiles with no errors and no orphaned overlay keys', () => {
    expect(out.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(out.orphanedOverlayKeys).toEqual([]);
  });

  it('every exposed endpoint becomes the tool its classification names, with matching write marks', () => {
    const byName = new Map(out.tools.filter((x) => !x.hidden).map((x) => [x.name, x]));
    for (const [name, { c }] of exposedTools()) {
      const tool = byName.get(name);
      expect(tool, `${name} is missing from the build`).toBeTruthy();
      expect(tool!.risk.write, `${name} write mark`).toBe(c.class !== 'R');
      expect(tool!.risk.destructive, `${name} destructive mark`).toBe(c.class === 'D');
      for (const tag of toolTags(c)) expect(tool!.tags, `${name} tags`).toContain(tag);
    }
    expect(byName.size).toBe(exposedTools().size);
  });

  it('meets the lint bar (agent-facing descriptions and argument docs)', () => {
    expect(out.lint.score).toBeGreaterThanOrEqual(90);
  });

  it('hides secret-valued body fields from the tools', () => {
    const settings = out.tools.find((x) => x.name === 'update_settings');
    expect(JSON.stringify(settings?.inputSchema ?? {})).not.toMatch(/anthropicKey|webhookSecret/);
    const preview = out.tools.find((x) => x.name === 'preview_spec');
    expect(JSON.stringify(preview?.inputSchema ?? {})).not.toMatch(/"headers"/);
  });

  it('is deterministic (the hash only changes when the contract or classification does)', () => {
    expect(adminBuildInput({ version: 'test' }).hash).toBe(input.hash);
  });
});
