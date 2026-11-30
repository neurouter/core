/**
 * `extensions.entitlements` (0.5.3): what an organization's plan includes. A plan without code mode must not be
 * offered code mode anywhere (tools/list, the connect summary, `me.features`, Settings, OAuth scopes), and the
 * console learns the plan's resource limits before a create is refused. Without the hook nothing changes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import type { TenantEntitlements } from '../../extensions.js';
import { consoleOn, type TestContext } from '../fakes/app-context.js';
import { bootServer, keyFor, mcpClient } from '../fakes/server.js';

describe('entitlements hook (extensions.entitlements)', () => {
  let s: RunningServer;
  let t: TestContext;
  let plan: TenantEntitlements = {};
  let failing = false;
  beforeAll(async () => {
    s = await bootServer({}, {
      entitlements: async () => {
        if (failing) throw new Error('plan lookup failed');
        return plan;
      },
    });
    t = await consoleOn(s);
  }, 60_000);
  afterAll(async () => s?.close());

  const setPlan = (p: TenantEntitlements) => {
    plan = p;
    s.services.runtime.invalidate();
  };
  const listed = async (scopes: Array<'tools:read' | 'tools:write' | 'code:run'>) => {
    const c = await mcpClient(s, 'petstore', 'dev', await keyFor(s, 'petstore', 'dev', scopes));
    const names = (await c.listTools()).tools.map((x) => x.name);
    await c.close();
    return names;
  };
  const srvId = async () => (await t.json<{ items: Array<{ id: string; slug: string }> }>(t.admin, { method: 'GET', url: '/api/servers' })).items.find((x) => x.slug === 'petstore')!.id;

  it('a plan with code mode (or no answer) keeps code mode everywhere', async () => {
    setPlan({});
    expect(await listed(['tools:read', 'code:run'])).toContain('run_script');
    const me = await t.json<{ features: { codeMode: boolean } }>(t.admin, { method: 'GET', url: '/api/me' });
    expect(me.features.codeMode).toBe(true);
    const e = await t.json(t.admin, { method: 'GET', url: '/api/me/entitlements' });
    expect(e).toEqual({ plan: null, codeMode: { available: true }, limits: {}, upgradeUrl: null });
    const set = await t.json<{ codeMode: { available: boolean } }>(t.admin, { method: 'GET', url: '/api/settings' });
    expect(set.codeMode.available).toBe(true);
  });

  it('a plan without code mode: run_script is not listed, and the console says code mode is unavailable', async () => {
    setPlan({ plan: 'Free', codeMode: false, limits: { server: { used: 1, limit: 1 }, api_key: { used: 0, limit: 10 } }, upgradeUrl: 'https://example.test/pricing' });
    try {
      expect(await listed(['tools:read', 'code:run'])).not.toContain('run_script');
      const me = await t.json<{ features: { codeMode: boolean } }>(t.admin, { method: 'GET', url: '/api/me' });
      expect(me.features.codeMode).toBe(false);
      const e = await t.json(t.admin, { method: 'GET', url: '/api/me/entitlements' });
      expect(e).toEqual({ plan: 'Free', codeMode: { available: false }, limits: { server: { used: 1, limit: 1 }, api_key: { used: 0, limit: 10 } }, upgradeUrl: 'https://example.test/pricing' });
      const set = await t.json<{ codeMode: { enabled: boolean; available: boolean } }>(t.admin, { method: 'GET', url: '/api/settings' });
      expect(set.codeMode).toMatchObject({ enabled: true, available: false });
      const id = await srvId();
      const cfg = await t.json<{ summary: { codeMode: boolean } }>(t.admin, { method: 'GET', url: `/api/servers/${id}/connect` });
      expect(cfg.summary.codeMode).toBe(false);
    } finally {
      setPlan({});
    }
  });

  it('a failing hook fails closed for code mode', async () => {
    failing = true;
    s.services.runtime.invalidate();
    try {
      expect(await listed(['tools:read', 'code:run'])).not.toContain('run_script');
    } finally {
      failing = false;
      s.services.runtime.invalidate();
    }
    expect(await listed(['tools:read', 'code:run'])).toContain('run_script');
  });

  it('only sane limits and safe upgrade links reach the console', async () => {
    setPlan({ limits: { server: { used: 2, limit: Number.MAX_SAFE_INTEGER }, member: { used: -1, limit: 3 }, environment: { used: 0, limit: 1 } }, upgradeUrl: 'javascript:alert(1)' });
    try {
      const e = await t.json(t.admin, { method: 'GET', url: '/api/me/entitlements' });
      expect(e).toEqual({ plan: null, codeMode: { available: true }, limits: { environment: { used: 0, limit: 1 } }, upgradeUrl: null });
    } finally {
      setPlan({});
    }
  });

  it('without a signed-in user the endpoint answers 401', async () => {
    expect((await t.as(null, { method: 'GET', url: '/api/me/entitlements' })).statusCode).toBe(401);
  });
});
