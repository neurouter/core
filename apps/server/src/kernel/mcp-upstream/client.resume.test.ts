/**
 * SSE stream resumption (MCP 2025-11-25 basic/transports, "Resumability and Redelivery"): a server may close the
 * connection of a response stream after an event with an id (polling); the client reconnects with an HTTP GET that
 * carries `Last-Event-ID` (after the `retry` delay) and reads on. 2026-07-28 streams are not resumable.
 */
import { describe, expect, it } from 'vitest';
import { callTool, probe, type LegacySession, type McpConnection, type McpEndpoint } from './client.js';

interface Seen {
  method: string;
  headers: Record<string, string>;
  rpc?: string;
}

const sse = (chunks: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const x of chunks) c.enqueue(new TextEncoder().encode(x));
        c.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

/** A 2025-11-25 server that answers tools/call by priming a stream, closing it, and replaying on a GET. */
function pollingServer(opts: { resumable?: boolean; modern?: boolean } = {}) {
  const seen: Seen[] = [];
  let callId: unknown;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as { id?: unknown; method?: string }) : undefined;
    seen.push({ method, headers, ...(body?.method ? { rpc: body.method } : {}) });
    if (method === 'GET') {
      if (opts.resumable === false || headers['last-event-id'] !== 'call-1' || headers['mcp-session-id'] !== 'sess-1') return new Response(null, { status: 405 });
      return sse([`id: call-2\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: callId, result: { content: [{ type: 'text', text: 'done' }] } })}\n\n`]);
    }
    if (body?.method === 'server/discover') {
      if (opts.modern) return Response.json({ jsonrpc: '2.0', id: body.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } });
      return new Response('', { status: 400 });
    }
    if (body?.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'poll', version: '1' } } }, { headers: { 'mcp-session-id': 'sess-1' } });
    if (body?.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (body?.method === 'tools/call') {
      callId = body.id;
      // prime the stream with an event id and an empty data field, ask for a 5 ms retry, close the connection
      return sse(['id: call-1\ndata:\n\n', 'retry: 5\n\n']);
    }
    return new Response(null, { status: 404 });
  };
  return { fetch, seen };
}

const ep = (fetch: McpEndpoint['fetch']): McpEndpoint => ({ url: 'https://mcp.example.test/mcp', fetch, headers: {}, clientInfo: { name: 'neurouter', version: 'test' }, timeoutMs: 5000, maxBytes: 1 << 20 });

async function conn(e: McpEndpoint): Promise<McpConnection> {
  const p = await probe(e);
  const s: LegacySession | undefined = p.session;
  return { info: p.info, ...(s ? { session: async () => s } : {}) };
}

describe('upstream MCP client: SSE resumption', () => {
  it('2025-11-25: a stream closed before the response is resumed with GET + Last-Event-ID (and the session)', async () => {
    const f = pollingServer();
    const e = ep(f.fetch);
    const r = await callTool(e, await conn(e), 'slow', {});
    expect(r).toMatchObject({ isError: false, content: [{ type: 'text', text: 'done' }] });
    const get = f.seen.find((s) => s.method === 'GET')!;
    expect(get.headers).toMatchObject({ 'last-event-id': 'call-1', 'mcp-session-id': 'sess-1', 'mcp-protocol-version': '2025-11-25' });
    expect(get.headers.accept).toContain('text/event-stream');
    // the tool ran once: no second POST of tools/call
    expect(f.seen.filter((s) => s.rpc === 'tools/call')).toHaveLength(1);
  });

  it('a server that cannot resume: a transport error that says the request reached the server', async () => {
    const f = pollingServer({ resumable: false });
    const e = ep(f.fetch);
    await expect(callTool(e, await conn(e), 'slow', {})).rejects.toMatchObject({ kind: 'transport', detail: { sent: true } });
    expect(f.seen.filter((s) => s.rpc === 'tools/call')).toHaveLength(1);
  });

  it('2026-07-28 streams are not resumable: no GET', async () => {
    const f = pollingServer({ modern: true });
    const e = ep(f.fetch);
    await expect(callTool(e, await conn(e), 'slow', {})).rejects.toMatchObject({ kind: 'transport' });
    expect(f.seen.some((s) => s.method === 'GET')).toBe(false);
  });
});
