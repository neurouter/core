import { describe, expect, it } from 'vitest';
import { FAKE_TOOLS, legacyServer, sdkServer, sdkSessionServer, sseServer, type FakeServer } from '../../test/fakes/mcp-upstream.js';
import { callTool, encodeHeaderValue, endSession, eraMismatch, listTools, McpWireError, probe, rpc, type LegacySession, type McpConnection, type McpEndpoint } from './client.js';
import { takeSnapshot } from './take-snapshot.js';

const ep = (f: FakeServer['fetch'], url = 'https://mcp.example.test/mcp', extra: Partial<McpEndpoint> = {}): McpEndpoint => ({ url, fetch: f, headers: { authorization: 'Bearer upstream-token' }, clientInfo: { name: 'neurouter', version: 'test' }, timeoutMs: 5000, maxBytes: 1024 * 1024, ...extra });

/** A connection over a probe result, keeping the legacy session in a variable (as the invoker does). */
async function connect(e: McpEndpoint, transport: 'auto' | 'streamable_http' | 'sse' = 'auto') {
  const p = await probe(e, { transport });
  let session: LegacySession | undefined = p.session;
  let inits = 0;
  const conn: McpConnection = {
    info: p.info,
    session: async (fresh) => {
      if (session && !fresh) return session;
      inits++;
      session = (await probe(e, { transport: 'streamable_http' })).session!;
      return session;
    },
    dropSession: async () => {
      session = undefined;
    },
  };
  return { p, conn, inits: () => inits, session: () => session };
}

describe('upstream MCP client: era detection', () => {
  it('2026-07-28 (SDK): server/discover, stateless, with the modern headers and _meta', async () => {
    const f = sdkServer({ legacy: 'reject' });
    const { p, conn } = await connect(ep(f.fetch));
    expect(p.info).toMatchObject({ era: 'modern', protocolVersion: '2026-07-28', transport: 'streamable_http' });
    expect(p.session).toBeUndefined();
    const disc = f.seen[0]!;
    expect(disc.headers['mcp-protocol-version']).toBe('2026-07-28');
    expect(disc.headers['mcp-method']).toBe('server/discover');
    expect(disc.headers.authorization).toBe('Bearer upstream-token');
    expect((disc.body as any).params._meta['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28');
    const tools = await listTools(ep(f.fetch), conn);
    expect(tools.map((t: any) => t.name)).toEqual(['get_issue', 'create_issue']);
    const r = await callTool(ep(f.fetch), conn, 'get_issue', { number: 7 });
    expect(r).toMatchObject({ isError: false, structuredContent: { number: 7, title: 'Bug' } });
    const call = f.seen.find((s) => (s.body as any)?.method === 'tools/call')!;
    expect(call.headers['mcp-method']).toBe('tools/call');
    expect(call.headers['mcp-name']).toBe('get_issue');
    expect(call.headers['mcp-session-id']).toBeUndefined();
    expect(f.calls).toEqual([{ name: 'get_issue', args: { number: 7 } }]);
  });

  it('2025-11-25 (SDK, sessions): discover fails, initialize opens a session; later requests carry it', async () => {
    const f = sdkSessionServer();
    const { p, conn } = await connect(ep(f.fetch));
    expect(p.info).toMatchObject({ era: 'legacy', protocolVersion: '2025-11-25', transport: 'streamable_http' });
    expect(p.session?.id).toBeTruthy();
    expect(f.sessions!.has(p.session!.id!)).toBe(true);
    const r = await callTool(ep(f.fetch), conn, 'create_issue', { title: 'x' });
    expect(r.content).toEqual([{ type: 'text', text: 'created x' }]);
    const call = f.seen.find((s) => (s.body as any)?.method === 'tools/call')!;
    expect(call.headers['mcp-session-id']).toBe(p.session!.id);
    expect(call.headers['mcp-protocol-version']).toBe('2025-11-25');
    await endSession(ep(f.fetch), p.session!);
    expect(f.sessions!.size).toBe(0);
  });

  it.each(['2025-11-25', '2025-06-18', '2025-03-26'] as const)('%s (hand-written): initialize, paging, version header rules', async (version) => {
    const f = legacyServer(version);
    const { p, conn } = await connect(ep(f.fetch));
    expect(p.info).toMatchObject({ era: 'legacy', protocolVersion: version, transport: 'streamable_http' });
    expect(p.info.instructions).toBe('server instructions');
    const tools = await listTools(ep(f.fetch), conn);
    expect(tools).toHaveLength(FAKE_TOOLS.length);
    const lists = f.seen.filter((s) => (s.body as any)?.method === 'tools/list');
    expect(lists.map((s) => (s.body as any).params.cursor ?? null)).toEqual([null, 'p2']);
    // 2025-03-26 sends no MCP-Protocol-Version header; later versions do
    expect(lists[0]!.headers['mcp-protocol-version']).toBe(version === '2025-03-26' ? undefined : version);
    const initd = f.seen.find((s) => (s.body as any)?.method === 'notifications/initialized');
    expect(initd).toBeDefined();
  });

  it('a stateless legacy server (no session id) answers without sessions', async () => {
    const f = legacyServer('2025-06-18', { sessions: false });
    const { p, conn } = await connect(ep(f.fetch));
    expect(p.session).toMatchObject({ id: null });
    const r = await callTool(ep(f.fetch), conn, 'get_issue', { number: 1 });
    expect(r.isError).toBe(false);
  });

  it('the SDK stateless 2025 fallback is found when discover is answered as legacy', async () => {
    const f = sdkServer({ legacy: 'stateless' });
    const { p } = await connect(ep(f.fetch));
    // the SDK handler serves 2026-07-28 itself, so a dual client stays modern
    expect(p.info.era).toBe('modern');
  });

  it('2024-11-05 HTTP+SSE: the streamable POST fails (405), the SSE transport answers; one stream per operation', async () => {
    const f = sseServer();
    const e = ep(f.fetch, 'https://mcp.example.test/sse');
    const { p, conn } = await connect(e);
    expect(p.info).toMatchObject({ era: 'sse', protocolVersion: '2024-11-05', transport: 'sse' });
    const tools = await listTools(e, conn);
    expect(tools).toHaveLength(2);
    const events: string[] = [];
    const r = await callTool({ ...e, onEvent: (ev) => events.push(ev.type) }, conn, 'create_issue', { title: 'y' });
    expect(r.content).toEqual([{ type: 'text', text: 'created y' }]);
    expect(events).toContain('log');
    // probe, list, call: three streams (no connection held between operations)
    expect(f.streams).toBe(3);
    expect(f.seen.filter((s) => s.method === 'POST' && s.url.includes('/messages')).every((s) => s.headers.authorization === 'Bearer upstream-token')).toBe(true);
  });

  it('HTTP+SSE: an endpoint event naming another origin is refused (the credential stays on the server)', async () => {
    const f = sseServer({ endpoint: (_b, s) => `https://evil.example.test/messages?sessionId=${s}` });
    await expect(probe(ep(f.fetch, 'https://mcp.example.test/sse'), { transport: 'sse' })).rejects.toMatchObject({ kind: 'protocol' });
    expect(f.seen.some((s) => s.url.startsWith('https://evil'))).toBe(false);
  });

  it('401 on discovery is thrown with the challenge (no fallback)', async () => {
    const f = legacyServer('2025-11-25', { status: () => new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"' } }) });
    const err = (await probe(ep(f.fetch)).catch((e: unknown) => e)) as McpWireError;
    expect(err).toBeInstanceOf(McpWireError);
    expect(err.detail.status).toBe(401);
    expect(err.detail.wwwAuthenticate).toContain('resource_metadata');
    expect(f.seen).toHaveLength(1);
  });

  it('an unsupported legacy version is refused', async () => {
    const f = legacyServer('2025-11-25', {
      status: (r) => ((r.body as any)?.method === 'initialize' ? new Response(JSON.stringify({ jsonrpc: '2.0', id: (r.body as any).id, result: { protocolVersion: '2023-01-01', capabilities: {} } }), { headers: { 'content-type': 'application/json' } }) : null),
    });
    await expect(probe(ep(f.fetch))).rejects.toMatchObject({ kind: 'unsupported' });
  });
});

describe('upstream MCP client: sessions, streams and limits', () => {
  it('a 404 for an ended session starts a new one and sends the request once more', async () => {
    const f = legacyServer('2025-11-25');
    const { conn, inits, session } = await connect(ep(f.fetch));
    f.sessions!.clear(); // the server forgot every session
    const r = await callTool(ep(f.fetch), conn, 'create_issue', { title: 'once' });
    expect(r.reinitialized).toBe(true);
    expect(inits()).toBe(1);
    expect(f.sessions!.has(session()!.id!)).toBe(true);
    // the write ran exactly once (the 404 means the server did not process the first attempt)
    expect(f.calls.filter((c) => c.name === 'create_issue')).toHaveLength(1);
  });

  it('a second 404 is not retried again', async () => {
    let n = 0;
    const f = legacyServer('2025-11-25', { status: (r) => ((r.body as any)?.method === 'tools/call' && ++n > 0 ? new Response('{}', { status: 404 }) : null) });
    const { conn } = await connect(ep(f.fetch));
    await expect(callTool(ep(f.fetch), conn, 'create_issue', { title: 'x' })).rejects.toMatchObject({ kind: 'http', detail: { status: 404 } });
    expect(n).toBe(2);
  });

  it('an SSE response stream: progress notifications are reported, then the result', async () => {
    const f = legacyServer('2025-06-18', { stream: true });
    const { conn } = await connect(ep(f.fetch));
    const events: unknown[] = [];
    const r = await callTool({ ...ep(f.fetch), onEvent: (e) => events.push(e) }, conn, 'get_issue', { number: 3 });
    expect(r.structuredContent).toEqual({ number: 3, title: 'Bug' });
    expect(events).toEqual([{ type: 'progress', progress: 1, total: 2 }]);
  });

  it('a response larger than maxBytes is refused', async () => {
    const big = 'x'.repeat(200_000);
    const f = legacyServer('2025-11-25', { handler: () => ({ content: [{ type: 'text', text: big }] }) });
    const { conn } = await connect(ep(f.fetch));
    await expect(callTool({ ...ep(f.fetch), maxBytes: 50_000 }, conn, 'get_issue', { number: 1 })).rejects.toMatchObject({ kind: 'too_large' });
  });

  it('a slow server times out', async () => {
    const f = legacyServer('2025-11-25');
    const { conn } = await connect(ep(f.fetch));
    const slow: FakeServer['fetch'] = async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (body?.method === 'tools/call') {
        await new Promise((res, rej) => {
          const t = setTimeout(res, 5000);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            rej(new DOMException('aborted', 'AbortError'));
          });
        });
      }
      return f.fetch(input, init);
    };
    await expect(callTool({ ...ep(slow), timeoutMs: 50 }, conn, 'get_issue', { number: 1 })).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('redirects: same-origin 307 is followed, another origin is refused', async () => {
    const f = sdkServer({ legacy: 'reject' });
    const redirecting = (target: string): FakeServer['fetch'] => async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/old')) return new Response(null, { status: 307, headers: { location: target } });
      return f.fetch(input, init);
    };
    const ok = await probe(ep(redirecting('/mcp'), 'https://mcp.example.test/old'));
    expect(ok.info.era).toBe('modern');
    await expect(probe(ep(redirecting('https://other.example.test/mcp'), 'https://mcp.example.test/old'))).rejects.toMatchObject({ kind: 'redirect' });
  });

  it('a fetch refused by the network policy is a "blocked" error, never sent', async () => {
    const blocked: FakeServer['fetch'] = async () => {
      throw Object.assign(new Error('Blocked: 169.254.169.254 is a forbidden address'), { name: 'SsrfError' });
    };
    await expect(probe(ep(blocked))).rejects.toMatchObject({ kind: 'blocked', detail: { sent: false } });
  });

  it('tool errors and JSON-RPC errors', async () => {
    const f = legacyServer('2025-11-25');
    const { conn } = await connect(ep(f.fetch));
    expect(await callTool(ep(f.fetch), conn, 'fails', {})).toMatchObject({ isError: true, content: [{ type: 'text', text: 'it broke' }] });
    await expect(callTool(ep(f.fetch), conn, 'nope', {})).rejects.toMatchObject({ kind: 'rpc', detail: { rpc: { code: -32602 } } });
  });

  it('modern input_required: a bare requestState is retried once with it; input requests are reported', async () => {
    let round = 0;
    const f = sdkServer({
      legacy: 'reject',
      handler: () => {
        round++;
        return { content: [{ type: 'text', text: `round ${round}` }] };
      },
    });
    // emulate a server shedding load: the first tools/call answers input_required with only requestState
    let first = true;
    const shedding: FakeServer['fetch'] = async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (body?.method === 'tools/call' && first) {
        first = false;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resultType: 'input_required', requestState: 'st-1' } }), { headers: { 'content-type': 'application/json' } });
      }
      return f.fetch(input, init);
    };
    const { conn } = await connect(ep(shedding));
    const r = await callTool(ep(shedding), conn, 'get_issue', { number: 1 });
    expect(r.content).toEqual([{ type: 'text', text: 'round 1' }]);
    const asking: FakeServer['fetch'] = async (input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (body?.method === 'tools/call') return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { resultType: 'input_required', inputRequests: { a: { method: 'elicitation/create', params: { mode: 'url', message: 'Approve in the app', url: 'https://app.example.test/approve' } } } } }), { headers: { 'content-type': 'application/json' } });
      return f.fetch(input, init);
    };
    const r2 = await callTool(ep(asking), conn, 'get_issue', { number: 1 });
    expect(r2.inputRequired).toEqual({ message: 'Approve in the app', url: 'https://app.example.test/approve' });
  });

  it('a modern server that stops speaking 2026-07-28 is detected (re-probe)', async () => {
    const e = new McpWireError('x', 'http', { status: 400 });
    expect(eraMismatch(e, 'modern')).toBe(true);
    expect(eraMismatch(new McpWireError('x', 'rpc', { rpc: { code: -32022, message: '' } }), 'legacy')).toBe(true);
    expect(eraMismatch(new McpWireError('x', 'http', { status: 401 }), 'modern')).toBe(false);
  });

  it('Mcp-Name values that are not plain ASCII are base64-encoded', async () => {
    expect(encodeHeaderValue('get_issue')).toBe('get_issue');
    expect(encodeHeaderValue('héllo')).toBe(`=?base64?${Buffer.from('héllo').toString('base64')}?=`);
    expect(encodeHeaderValue(' padded')).toMatch(/^=\?base64\?/);
  });

  it('rpc on SSE: one stream per request', async () => {
    const f = sseServer();
    const e = ep(f.fetch, 'https://mcp.example.test/sse');
    const { conn } = await connect(e, 'sse');
    const out = await rpc(e, conn, 'tools/list', {});
    expect((out.result.tools as unknown[]).length).toBe(2);
  });
});

describe('takeSnapshot', () => {
  it.each([
    ['modern', () => sdkServer({ legacy: 'reject' }), 'https://mcp.example.test/mcp'],
    ['legacy', () => legacyServer('2025-06-18'), 'https://mcp.example.test/mcp'],
    ['sse', () => sseServer(), 'https://mcp.example.test/sse'],
  ] as const)('%s: a canonical mcp-tools/1 document; the same tools give the same hash', async (_n, make, url) => {
    const a = await takeSnapshot(ep(make().fetch, url));
    const b = await takeSnapshot(ep(make().fetch, url));
    expect(a.hash).toBe(b.hash);
    expect(a.toolCount).toBe(2);
    const doc = JSON.parse(Buffer.from(a.bytes).toString('utf8'));
    expect(doc.format).toBe('mcp-tools/1');
    expect(doc.tools.map((t: any) => t.name).sort()).toEqual(['create_issue', 'get_issue']);
  });

  it('a legacy session opened for the listing is ended', async () => {
    const f = legacyServer('2025-11-25');
    await takeSnapshot(ep(f.fetch));
    expect(f.sessions!.size).toBe(0);
    expect(f.seen.some((s) => s.method === 'DELETE')).toBe(true);
  });
});
