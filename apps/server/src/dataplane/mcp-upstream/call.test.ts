import { DEFAULT_TENANT_ID, type McpBinding, type ToolDef } from '@neurouter/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Databases } from '../../kernel/db/index.js';
import { McpSessionStore } from '../../kernel/mcp-upstream/sessions.js';
import { UpstreamStateStore } from '../../kernel/mcp-upstream/state.js';
import { createSafeFetch } from '../../kernel/lib/net/safe-fetch.js';
import { EnvelopeService } from '../../kernel/secrets/envelope.service.js';
import { EnvKeyring } from '../../kernel/secrets/keyring.js';
import type { UpstreamAuthDescriptor } from '../../kernel/runtime-config.js';
import { FakeClock } from '../../test/fakes/context.js';
import { legacyServer, sdkServer, sseServer, type FakeServer } from '../../test/fakes/mcp-upstream.js';
import { createTestDatabases } from '../../test/fakes/test-db.js';
import { CredentialResolver } from '../http/credentials.js';
import { runMcpCall, type McpCallInput, type McpUpstreamHooks } from './call.js';
import { McpInvoker } from './invoker.js';
import { mapMcpResult } from './result.js';

const T = DEFAULT_TENANT_ID;
const URL_ = 'https://mcp.example.test/mcp';

const tool = (name: string, extra: Partial<McpBinding> = {}): ToolDef & { binding: McpBinding } =>
  ({ key: `mcp:${name}`, name, title: name, description: '', inputSchema: { type: 'object' }, risk: { readOnly: true, destructive: false, idempotent: true, openWorld: true, write: false }, tags: [], binding: { type: 'mcp', toolName: name, headerParams: [], ...extra } }) as unknown as ToolDef & { binding: McpBinding };

describe('MCP upstream calls (credential → invoker → mapped result)', () => {
  let dbs: Databases;
  let clock: FakeClock;
  let sessions: McpSessionStore;
  let state: UpstreamStateStore;
  let upstream: FakeServer;
  let invoker: McpInvoker;
  let tokens: Map<string, string>;
  let hooks: Required<McpUpstreamHooks> & { log: string[] };
  let creds: CredentialResolver;

  beforeEach(async () => {
    dbs = await createTestDatabases();
    clock = new FakeClock(Date.now());
    const db = dbs.main.db;
    const now = clock.now();
    await db.insertInto('servers').values({ id: 's1', tenant_id: T, slug: 'tracker', name: 'Tracker', kind: 'mcp', created_at: now, updated_at: now }).execute();
    await db.insertInto('environments').values({ id: 'e1', tenant_id: T, server_id: 's1', slug: 'dev', name: 'Dev', kind: 'dev', base_url: URL_, auth: '{}', created_at: now, updated_at: now }).execute();
    const envelope = new EnvelopeService(db, new EnvKeyring(new Map([['k1', randomBytes(32)]]), 'k1'), clock);
    sessions = new McpSessionStore(db, envelope, () => clock.now());
    state = new UpstreamStateStore(db);
    tokens = new Map([
      ['user:u1', 'tok-u1'],
      ['user:u2', 'tok-u2'],
      ['shared', 'tok-shared'],
    ]);
    creds = new CredentialResolver(async (ref) => (ref === 'env:KEY' ? 'k-123' : null), {
      mcpTokens: async (_t, _e, o) => tokens.get(o.kind === 'shared' ? 'shared' : `user:${o.userId}`) ?? null,
    });
    const log: string[] = [];
    hooks = {
      log,
      tokenRejected: async (_t, _e, o) => {
        log.push(`rejected ${o.kind === 'shared' ? 'shared' : o.userId}`);
        if (o.kind === 'user') tokens.set(`user:${o.userId}`, `tok-${o.userId}-fresh`);
      },
      stepUp: async (_t, e, u, scopes) => {
        log.push(`step-up ${u} ${scopes.join(' ')}`);
        return `https://nr.example.test/oauth/upstream/${e}/connect?step_up=1`;
      },
      syncSoon: (_t, _e, reason) => log.push(`sync ${reason}`),
    };
  });
  afterEach(async () => {
    await dbs.close();
  });

  function use(f: FakeServer) {
    upstream = f;
    invoker = new McpInvoker({ fetchFor: () => f.fetch, sessions, state, now: () => clock.now(), clientInfo: { name: 'neurouter', version: 'test' } });
  }

  const input = (o: Partial<McpCallInput> & { auth?: UpstreamAuthDescriptor } = {}): McpCallInput => ({
    tenantId: T,
    environmentId: 'e1',
    environmentSlug: 'dev',
    url: URL_,
    allowHttp: false,
    auth: { type: 'none' },
    staticHeaders: {},
    tool: tool('get_issue'),
    args: { number: 1 },
    userId: 'u1',
    inbound: null,
    conversation: 'session:c1',
    timeoutMs: 5000,
    maxBytes: 1 << 20,
    maxConcurrent: null,
    trace: {},
    ...o,
  });
  const run = (o: Partial<McpCallInput> = {}) => runMcpCall({ invoker, credentials: creds, publicUrl: 'https://nr.example.test', version: 't', now: () => clock.now(), hooks }, input(o));

  it('maps structuredContent; the era probe is cached in upstream_state', async () => {
    use(sdkServer({ legacy: 'reject' }));
    const out = await run();
    expect(out).toMatchObject({ kind: 'ok', mapped: { value: { number: 1, title: 'Bug' } } });
    const st = await state.get(T, 'e1');
    expect(st.probe).toMatchObject({ era: 'modern', protocolVersion: '2026-07-28', url: URL_ });
    const discovers = () => upstream.seen.filter((s) => (s.body as any)?.method === 'server/discover').length;
    const before = discovers();
    await run();
    expect(discovers()).toBe(before);
  });

  it.each([
    ['bearer', { type: 'bearer', secret: 'env:KEY' }, (s: any) => s.headers.authorization === 'Bearer k-123'],
    ['header', { type: 'header', header: { name: 'X-Api-Key', secret: 'env:KEY' } }, (s: any) => s.headers['x-api-key'] === 'k-123'],
    ['basic', { type: 'basic', username: 'bot', secret: 'env:KEY' }, (s: any) => s.headers.authorization === `Basic ${Buffer.from('bot:k-123').toString('base64')}`],
    ['query', { type: 'query', query: { name: 'key', secret: 'env:KEY' } }, (s: any) => new URL(s.url).searchParams.get('key') === 'k-123'],
  ] as const)('static credential %s reaches the upstream', async (_n, auth, check) => {
    use(sdkServer({ legacy: 'reject' }));
    const out = await run({ auth: auth as UpstreamAuthDescriptor });
    expect(out.kind).toBe('ok');
    const call = upstream.seen.find((s) => (s.body as any)?.method === 'tools/call')!;
    expect(check(call)).toBe(true);
    // the stored probe never carries the query credential
    expect(JSON.stringify(await state.get(T, 'e1'))).not.toContain('k-123');
  });

  it('per-user mcp_oauth: each user’s own token; no token → sign-in link; sessions never cross users', async () => {
    use(legacyServer('2025-11-25'));
    const auth: UpstreamAuthDescriptor = { type: 'mcp_oauth' };
    expect((await run({ auth, userId: 'u1' })).kind).toBe('ok');
    expect((await run({ auth, userId: 'u2' })).kind).toBe('ok');
    const calls = upstream.seen.filter((s) => (s.body as any)?.method === 'tools/call');
    expect(calls.map((c) => c.headers.authorization)).toEqual(['Bearer tok-u1', 'Bearer tok-u2']);
    // two users, the same conversation key: two different upstream sessions
    expect(calls[0]!.headers['mcp-session-id']).not.toBe(calls[1]!.headers['mcp-session-id']);
    // the same user again reuses theirs
    await run({ auth, userId: 'u1' });
    const third = upstream.seen.filter((s) => (s.body as any)?.method === 'tools/call')[2]!;
    expect(third.headers['mcp-session-id']).toBe(calls[0]!.headers['mcp-session-id']);
    const none = await run({ auth, userId: 'u3' });
    expect(none).toMatchObject({ kind: 'fail', code: 'upstream_auth_required' });
    expect((none as any).message).toContain('/oauth/upstream/e1/connect');
  });

  it.each([
    ['oauth_passthrough (broker)', { type: 'oauth_passthrough', authorizationUrl: 'https://as.example.test/a', tokenUrl: 'https://as.example.test/t', clientId: 'c' }],
    ['login_exchange', { type: 'login_exchange', login: { url: 'https://api.example.test/login' } }],
  ] as const)('per-user %s on an MCP upstream: legacy sessions never cross users', async (_n, auth) => {
    use(legacyServer('2025-11-25'));
    creds = new CredentialResolver(async () => null, { upstreamTokens: async (_t, _e, u) => `tok-${u}` });
    expect((await run({ auth: auth as unknown as UpstreamAuthDescriptor, userId: 'u1' })).kind).toBe('ok');
    expect((await run({ auth: auth as unknown as UpstreamAuthDescriptor, userId: 'u2' })).kind).toBe('ok');
    const calls = upstream.seen.filter((s) => (s.body as any)?.method === 'tools/call');
    expect(calls).toHaveLength(2);
    // the same conversation key, two users: two upstream sessions
    expect(calls[0]!.headers['mcp-session-id']).not.toBe(calls[1]!.headers['mcp-session-id']);
  });

  it('forwarded inbound tokens without a user id: one session per token, never shared', async () => {
    use(legacyServer('2025-11-25'));
    const auth: UpstreamAuthDescriptor = { type: 'mcp_oauth', forwardInboundToken: true };
    await run({ auth, userId: null, inbound: { bearer: 'jwt-a', audiences: [URL_] } });
    await run({ auth, userId: null, inbound: { bearer: 'jwt-b', audiences: [URL_] } });
    const calls = upstream.seen.filter((s) => (s.body as any)?.method === 'tools/call');
    expect(calls.map((c) => c.headers.authorization)).toEqual(['Bearer jwt-a', 'Bearer jwt-b']);
    expect(calls[0]!.headers['mcp-session-id']).not.toBe(calls[1]!.headers['mcp-session-id']);
  });

  it('a legacy session is not carried over to another endpoint URL', async () => {
    const a = legacyServer('2025-11-25');
    const b = legacyServer('2025-11-25');
    // one fetch routing two hosts
    const both: FakeServer['fetch'] = (input, init) => (new URL(String(input instanceof Request ? input.url : input)).host === 'mcp2.example.test' ? b.fetch(input, init) : a.fetch(input, init));
    use({ ...a, fetch: both });
    const auth: UpstreamAuthDescriptor = { type: 'mcp_oauth' };
    // both users hold sessions on the first server
    expect((await run({ auth, userId: 'u1' })).kind).toBe('ok');
    expect((await run({ auth, userId: 'u2' })).kind).toBe('ok');
    // the environment moves to another server: u1's call probes it, u2's call follows the cached probe
    expect((await run({ auth, userId: 'u1', url: 'https://mcp2.example.test/mcp' })).kind).toBe('ok');
    expect((await run({ auth, userId: 'u2', url: 'https://mcp2.example.test/mcp' })).kind).toBe('ok');
    const oldIds = new Set(a.seen.map((s) => s.headers['mcp-session-id']).filter(Boolean));
    expect(oldIds.size).toBeGreaterThan(0);
    expect(b.seen.filter((s) => oldIds.has(s.headers['mcp-session-id']))).toHaveLength(0);
  });

  it('shared mcp_oauth: the shared token for everyone; missing → credential_missing', async () => {
    use(sdkServer({ legacy: 'reject' }));
    const auth: UpstreamAuthDescriptor = { type: 'mcp_oauth', mode: 'shared' };
    expect((await run({ auth, userId: 'u1' })).kind).toBe('ok');
    expect(upstream.seen.find((s) => (s.body as any)?.method === 'tools/call')!.headers.authorization).toBe('Bearer tok-shared');
    tokens.delete('shared');
    expect(await run({ auth })).toMatchObject({ kind: 'fail', code: 'credential_missing' });
  });

  it('inbound token forwarding: only when its audience names the upstream (off by default)', async () => {
    use(sdkServer({ legacy: 'reject' }));
    const inbound = { bearer: 'inbound-jwt', audiences: [URL_] };
    // off by default: the user's own token is used
    await run({ auth: { type: 'mcp_oauth' }, inbound });
    // on, audience matches: forwarded
    await run({ auth: { type: 'mcp_oauth', forwardInboundToken: true }, inbound });
    // on, another audience: not forwarded (the user's token instead)
    await run({ auth: { type: 'mcp_oauth', forwardInboundToken: true }, inbound: { bearer: 'inbound-jwt', audiences: ['https://other.example.test'] } });
    const auths = upstream.seen.filter((s) => (s.body as any)?.method === 'tools/call').map((s) => s.headers.authorization);
    expect(auths).toEqual(['Bearer tok-u1', 'Bearer inbound-jwt', 'Bearer tok-u1']);
  });

  it('401: the token is refreshed once and the call retried; a second 401 asks the user to reconnect', async () => {
    const f = sdkServer({ legacy: 'reject' });
    const accepted = new Set(['tok-u1-fresh']);
    use({
      ...f,
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const body = req.method === 'POST' ? ((await req.clone().json().catch(() => null)) as { method?: string; id?: unknown } | null) : null;
        if (body?.method === 'tools/call' && !accepted.has((req.headers.get('authorization') ?? '').slice(7))) return new Response('{}', { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } });
        return f.fetch(req);
      },
    });
    const out = await run({ auth: { type: 'mcp_oauth' } });
    expect(out.kind).toBe('ok');
    expect(hooks.log).toEqual(['rejected u1']);
    accepted.clear();
    const again = await run({ auth: { type: 'mcp_oauth' } });
    expect(again).toMatchObject({ kind: 'fail', code: 'upstream_auth_required' });
  });

  it('403 insufficient_scope: per-user → step-up link with the scopes; shared → upstream_auth', async () => {
    const f = sdkServer({ legacy: 'reject' });
    use({
      ...f,
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const body = req.method === 'POST' ? ((await req.clone().json().catch(() => null)) as { method?: string; id?: unknown } | null) : null;
        if (body?.method === 'tools/call') return new Response('{}', { status: 403, headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="issues:write"' } });
        return f.fetch(req);
      },
    });
    const out = await run({ auth: { type: 'mcp_oauth' } });
    expect(out).toMatchObject({ kind: 'fail', code: 'upstream_auth_required', detail: { scopes: 'issues:write' } });
    expect(hooks.log).toContain('step-up u1 issues:write');
    expect(await run({ auth: { type: 'mcp_oauth', mode: 'shared' } })).toMatchObject({ kind: 'fail', code: 'upstream_auth' });
  });

  it('error mapping: isError, unknown tool (sync soon), invalid params, rate limit, 5xx', async () => {
    use(legacyServer('2025-11-25'));
    expect(await run({ tool: tool('fails') })).toMatchObject({ kind: 'fail', code: 'upstream_tool_error' });
    expect(await run({ tool: tool('gone') })).toMatchObject({ kind: 'fail', code: 'upstream_not_found' });
    expect(hooks.log).toContain('sync unknown_tool');
    let status = 429;
    use(legacyServer('2025-11-25', { status: (r) => ((r.body as any)?.method === 'tools/call' ? new Response('slow down', { status, headers: { 'retry-after': '7' } }) : null) }));
    expect(await run()).toMatchObject({ kind: 'fail', code: 'upstream_rate_limited', retryAfterMs: 7000 });
    status = 502;
    expect(await run()).toMatchObject({ kind: 'fail', code: 'upstream_error', upstreamStatus: 502 });
  });

  it('upstream input_required (MRTR) becomes an error in v1', async () => {
    const f = sdkServer({ legacy: 'reject' });
    use({
      ...f,
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const body = req.method === 'POST' ? ((await req.clone().json().catch(() => null)) as { method?: string; id?: unknown } | null) : null;
        if (body?.method === 'tools/call') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resultType: 'input_required', inputRequests: { q: { method: 'elicitation/create', params: { message: 'Which repo?' } } } } }), { headers: { 'content-type': 'application/json' } });
        return f.fetch(req);
      },
    });
    expect(await run()).toMatchObject({ kind: 'fail', code: 'upstream_input_required' });
  });

  it('legacy session 404: a new session, and a write is sent once more exactly once', async () => {
    use(legacyServer('2025-11-25'));
    await run({ tool: tool('create_issue'), args: { title: 'a' } });
    upstream.sessions!.clear();
    const out = await run({ tool: tool('create_issue'), args: { title: 'b' } });
    expect(out.kind).toBe('ok');
    expect(upstream.calls.map((c) => c.args.title)).toEqual(['a', 'b']);
  });

  it('HTTP+SSE upstream through the invoker', async () => {
    const f = sseServer();
    use(f);
    const out = await run({ url: 'https://mcp.example.test/sse' });
    expect(out).toMatchObject({ kind: 'ok', mapped: { value: { number: 1, title: 'Bug' } } });
  });

  it('SSRF: an MCP URL that is, or resolves to, a metadata or private address is refused before any connection', async () => {
    const policy = { allowPrivate: false, denyCidrs: ['169.254.0.0/16'], allowHttp: 'never' as const };
    const cases: Array<[string, string]> = [
      [URL_, '169.254.169.254'],
      [URL_, '10.0.0.7'],
      [URL_, '127.0.0.1'],
      ['https://169.254.169.254/mcp', '169.254.169.254'],
      ['http://mcp.example.test/mcp', '93.184.216.34'],
    ];
    for (const [url, ip] of cases) {
      const lookups: string[] = [];
      const safe = createSafeFetch({ policy, resolver: async (h) => (lookups.push(h), [{ address: ip, family: 4 }]), timeoutMs: 5000 });
      invoker = new McpInvoker({ fetchFor: () => safe, sessions, state, now: () => clock.now(), clientInfo: { name: 'neurouter', version: 'test' } });
      const out = await run({ url });
      expect(out, `${url} → ${ip}: ${JSON.stringify(out)}`).toMatchObject({ kind: 'fail', code: 'policy_denied', status: 'blocked' });
      await safe.close();
    }
  });
});

describe('MCP result mapping', () => {
  it('structuredContent, a JSON text block, plain text', () => {
    expect(mapMcpResult({ content: [{ type: 'text', text: 'x' }], structuredContent: { a: 1 }, isError: false }, 1 << 20).value).toEqual({ a: 1 });
    expect(mapMcpResult({ content: [{ type: 'text', text: ' {"a":2} ' }], isError: false }, 1 << 20).value).toEqual({ a: 2 });
    expect(mapMcpResult({ content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }], isError: false }, 1 << 20).value).toEqual({ text: 'hello\n\nworld' });
  });

  it('binary blocks pass through within the caps, listed as attachments', () => {
    const small = Buffer.alloc(300).toString('base64');
    const big = Buffer.alloc(1_100_000).toString('base64');
    const r = mapMcpResult({ content: [{ type: 'image', data: small, mimeType: 'image/png' }, { type: 'image', data: big, mimeType: 'image/png' }, { type: 'resource_link', uri: 'https://x.example.test/f', name: 'f' }, { type: 'unknown' }], isError: false }, 1 << 21);
    expect(r.blocks.map((b) => b.type)).toEqual(['image', 'resource_link']);
    expect(r.attachments).toEqual([{ type: 'image', mimeType: 'image/png', bytes: 300 }, { type: 'resource_link', uri: 'https://x.example.test/f' }]);
    expect(r.dropped).toBe(2);
    expect(r.value).toEqual({});
  });
});
