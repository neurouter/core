/**
 * Quota hooks (`extensions.quotas`, multi-tenancy spec §6.2) at their enforcement points: the pipeline (every tool
 * call, inner script calls included), the console creates and eval runs. Also: post-commit audit hooks never run in
 * the async context of whoever enqueued the event. Core's default enforcer allows everything (the other suites).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { RunningServer } from '../../server.js';
import { EXTENSION_FEATURES } from '../../index.js';
import { newId } from '../../kernel/lib/ids.js';
import { consoleOn, type TestContext } from '../fakes/app-context.js';
import { FakeQuotaEnforcer } from '../fakes/extensions.js';
import { bootServer, keyFor, mcpClient } from '../fakes/server.js';

const als = new AsyncLocalStorage<{ req: string }>();

describe('quota hooks (extensions.quotas)', () => {
  let s: RunningServer;
  let t: TestContext;
  const quotas = new FakeQuotaEnforcer();
  const usageSeen: unknown[] = [];
  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_EVAL_LLM: 'stub' }, { quotas, usage: { record: (e) => void (e.length && usageSeen.push(als.getStore())) } });
    t = await consoleOn(s);
  }, 60_000);
  afterAll(async () => s?.close());

  const auditRow = async (toolName: string, via: string) => {
    await s.services.auditStore.flush();
    return s.services.dbs.audit.db.selectFrom('audit_log').select(['decision', 'decision_reason', 'error_code', 'status', 'via']).where('tool_name', '=', toolName).where('via', '=', via).orderBy('seq', 'desc').executeTakeFirstOrThrow();
  };

  it('feature-detects the wired capabilities', () => {
    expect(EXTENSION_FEATURES).toEqual(expect.arrayContaining(['database.poolFactory', 'background.detached', 'quotas.tool_call', 'quotas.create', 'quotas.eval_run', 'quotas.script_start', 'auth.providers', 'auth.noMembership', 'entitlements', 'approvals']));
  });

  it('allowed: a tool call is checked once with the tenant and its path, and runs', async () => {
    const c = await mcpClient(s, 'petstore', 'dev', await keyFor(s, 'petstore', 'dev', ['tools:read']));
    quotas.calls.length = 0;
    const r = await c.callTool({ name: 'get_pet_by_id', arguments: { pet_id: 1 } });
    await c.close();
    expect(r.isError).toBeFalsy();
    expect(quotas.calls).toEqual([{ tenant: expect.objectContaining({ id: DEFAULT_TENANT_ID, slug: expect.any(String), status: 'active' }), op: { kind: 'tool_call', via: 'direct' } }]);
  });

  it('denied: the call fails with quota_exceeded, audited as denied_rate_limit with the decision code', async () => {
    quotas.deny('tool_call', { message: 'The monthly tool-call allowance is used up.', retryAfterMs: 90_000, upgradeUrl: 'https://example.test/limits', meter: 'tool_calls' });
    try {
      const c = await mcpClient(s, 'petstore', 'dev', await keyFor(s, 'petstore', 'dev', ['tools:read']));
      const r = await c.callTool({ name: 'get_pet_by_id', arguments: { pet_id: 1 } });
      await c.close();
      expect(r.isError).toBe(true);
      const err = (r.structuredContent as { error: { code: string; message: string } }).error;
      expect(err.code).toBe('quota_exceeded');
      expect(err.message).toContain('The monthly tool-call allowance is used up.');
      expect(err.message).toContain('https://example.test/limits');
      expect((r._meta as Record<string, unknown>)['dev.neurouter/retry-after-ms']).toBe(90_000);
      expect(await auditRow('get_pet_by_id', 'direct')).toEqual({ decision: 'denied_rate_limit', decision_reason: 'quota_exceeded', error_code: 'quota_exceeded', status: 'blocked', via: 'direct' });
    } finally {
      quotas.allow();
    }
  });

  it('denied: contract 2 renders limit_exceeded with the quota data', async () => {
    quotas.deny('tool_call', { code: 'budget_cap', message: 'Budget cap reached.', upgradeUrl: 'https://example.test/limits' });
    try {
      const c = await mcpClient(s, 'petstore', 'dev', await keyFor(s, 'petstore', 'dev', ['tools:read']), { headers: { 'x-neurouter-contract': '2' } });
      const r = await c.callTool({ name: 'get_pet_by_id', arguments: { pet_id: 1 } });
      await c.close();
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.structuredContent)).toContain('limit_exceeded');
      expect(JSON.stringify(r.structuredContent)).toContain('https://example.test/limits');
      expect(await auditRow('get_pet_by_id', 'direct')).toMatchObject({ decision: 'denied_rate_limit', decision_reason: 'budget_cap', error_code: 'quota_exceeded' });
    } finally {
      quotas.allow();
    }
  });

  it('denied: inner script calls are checked (via script) and fail in the script', async () => {
    quotas.calls.length = 0;
    quotas.deny('tool_call');
    try {
      const c = await mcpClient(s, 'petstore', 'dev', await keyFor(s, 'petstore', 'dev', ['tools:read', 'code:run']));
      const r = await c.callTool({ name: 'run_script', arguments: { code: 'p = petstore.get_pet_by_id(pet_id=1)\nreturn p["id"]' } });
      await c.close();
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain('Quota exceeded (tool_call)');
      expect(quotas.calls.map((x) => x.op)).toContainEqual({ kind: 'tool_call', via: 'script' });
      expect(await auditRow('get_pet_by_id', 'script')).toMatchObject({ decision: 'denied_rate_limit', error_code: 'quota_exceeded' });
    } finally {
      quotas.allow();
    }
  });

  it('script_start: checked before a script runs; a denial runs nothing (no inner calls, no script run row)', async () => {
    const db = s.services.dbs.main.db;
    const scriptRuns = async () => (await db.selectFrom('script_runs').select('id').execute()).length;
    quotas.calls.length = 0;
    const c0 = await mcpClient(s, 'petstore', 'dev', await keyFor(s, 'petstore', 'dev', ['tools:read', 'code:run']));
    const ok = await c0.callTool({ name: 'run_script', arguments: { code: 'return 6 * 7' } });
    await c0.close();
    expect(ok.isError).toBeFalsy();
    expect(quotas.calls).toContainEqual({ tenant: expect.objectContaining({ id: DEFAULT_TENANT_ID }), op: { kind: 'script_start' } });
    const before = await scriptRuns();
    quotas.deny('script_start', { message: 'Code mode is not included in this plan.', upgradeUrl: 'https://example.test/limits' });
    quotas.calls.length = 0;
    try {
      const c = await mcpClient(s, 'petstore', 'dev', await keyFor(s, 'petstore', 'dev', ['tools:read', 'code:run']));
      const r = await c.callTool({ name: 'run_script', arguments: { code: 'p = petstore.get_pet_by_id(pet_id=1)\nreturn p["id"]' } });
      await c.close();
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toContain('Code mode is not included in this plan.');
      expect(JSON.stringify(r.content)).toContain('https://example.test/limits');
      expect(quotas.calls.map((x) => x.op)).toEqual([{ kind: 'script_start' }]);
      expect(await scriptRuns()).toBe(before);
    } finally {
      quotas.allow();
    }
  });

  it('creates: servers, environments, API keys and invites answer 403 plan_limit and write nothing', async () => {
    const db = s.services.dbs.main.db;
    const count = async (table: 'servers' | 'environments' | 'api_keys' | 'invites') => Number((await db.selectFrom(table).select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow()).n);
    const before = { servers: await count('servers'), environments: await count('environments'), api_keys: await count('api_keys'), invites: await count('invites') };
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const dev = (await s.services.servers.environments(srv.id)).find((e) => e.slug === 'dev')!;
    quotas.deny('create', { code: 'plan_required', message: 'This plan allows no more of these.', upgradeUrl: 'https://example.test/limits' });
    quotas.calls.length = 0;
    try {
      const reqs = [
        { method: 'POST' as const, url: '/api/servers', payload: { slug: 'quota-srv', name: 'Q', source: { url: 'https://example.test/openapi.json' } } },
        { method: 'POST' as const, url: `/api/servers/${srv.id}/environments`, payload: { slug: 'quota-env', kind: 'dev', baseUrl: 'mock:' } },
        { method: 'POST' as const, url: '/api/keys', payload: { name: 'quota-key', serverId: srv.id, environmentId: dev.id, scopes: ['tools:read'] } },
        { method: 'POST' as const, url: '/api/members/invites', payload: { email: 'quota@example.test', role: 'viewer' } },
      ];
      for (const r of reqs) {
        const res = await t.as(t.admin, r);
        expect(res.statusCode, `${r.url}: ${res.body}`).toBe(403);
        expect(JSON.parse(res.body)).toMatchObject({ code: 'forbidden', reason: 'plan_limit', quotaCode: 'plan_required', upgradeUrl: 'https://example.test/limits', detail: 'This plan allows no more of these.' });
      }
      expect(quotas.calls.map((x) => x.op)).toEqual([
        { kind: 'create', resource: 'server' },
        { kind: 'create', resource: 'environment' },
        { kind: 'create', resource: 'api_key' },
        { kind: 'create', resource: 'member' },
      ]);
      expect({ servers: await count('servers'), environments: await count('environments'), api_keys: await count('api_keys'), invites: await count('invites') }).toEqual(before);
    } finally {
      quotas.allow();
    }
    // allowed again: the same create goes through
    expect((await t.as(t.admin, { method: 'POST', url: '/api/keys', payload: { name: 'quota-key', serverId: srv.id, environmentId: dev.id, scopes: ['tools:read'] } })).statusCode).toBe(201);
  });

  it('eval runs: 429 quota_exceeded with Retry-After, checked with the task runs, nothing written', async () => {
    const db = s.services.dbs.main.db;
    const srv = (await s.services.servers.bySlug(DEFAULT_TENANT_ID, 'petstore'))!;
    const runs = async () => (await db.selectFrom('eval_runs').select('id').execute()).length;
    const suites = async () => (await db.selectFrom('eval_suites').select('id').execute()).length;
    const before = { runs: await runs(), suites: await suites() };
    quotas.deny('eval_run', { message: 'No eval task runs left this month.', retryAfterMs: 3_600_000 });
    quotas.calls.length = 0;
    try {
      const res = await t.as(t.admin, { method: 'POST', url: '/api/eval-runs', payload: { serverId: srv.id, preset: 'quick', modes: ['tool'] } });
      expect(res.statusCode, res.body).toBe(429);
      expect(res.headers['retry-after']).toBe('3600');
      expect(JSON.parse(res.body)).toMatchObject({ code: 'rate_limited', reason: 'quota_exceeded', quotaCode: 'quota_exceeded', detail: 'No eval task runs left this month.' });
      // quick preset, no suite yet: the generator's quick counts (12 tasks) × 1 model × 1 mode × 1 repeat
      expect(quotas.calls.map((x) => x.op)).toEqual([{ kind: 'eval_run', taskRuns: 12 }]);
      expect({ runs: await runs(), suites: await suites() }).toEqual(before);
    } finally {
      quotas.allow();
    }
  });

  it('post-commit hooks (usage sink, postCommit) run outside the async context of the code that recorded the event', async () => {
    const hookSeen: unknown[] = [];
    const hook = () => void hookSeen.push(als.getStore());
    s.services.postCommit.push(hook);
    usageSeen.length = 0;
    try {
      als.run({ req: 'r1' }, () => s.services.auditStore.record({ id: newId(), ts: Date.now(), kind: 'tool_call', tenantId: DEFAULT_TENANT_ID, toolName: 'ctx_probe', decision: 'allowed', status: 'ok' }));
      await als.run({ req: 'r2' }, () => s.services.auditStore.flush());
      await vi.waitFor(() => expect(usageSeen.length).toBeGreaterThan(0));
      expect(hookSeen.length).toBeGreaterThan(0);
      expect([...hookSeen, ...usageSeen].every((x) => x === undefined)).toBe(true);
    } finally {
      s.services.postCommit.splice(s.services.postCommit.indexOf(hook), 1);
    }
  });
});
