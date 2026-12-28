import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { RunningServer } from '../../server.js';

export type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown> };

/** An MCP client on the Admin MCP (`/mcp/_admin` on a single-tenant deployment). */
export async function adminClient(s: RunningServer, token: string, opts: { url?: boolean; path?: string; name?: string } = {}): Promise<Client> {
  const client = new Client({ name: opts.name ?? 'admin-agent', version: '2.0.0' }, { capabilities: opts.url ? { elicitation: { url: {} } } : {} } as never);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.url}${opts.path ?? '/mcp/_admin'}`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

/** The whole envelope (contract 2) or result. */
function envelope(r: ToolResult): any {
  if (r.structuredContent) return r.structuredContent;
  const t = r.content.find((c) => c.type === 'text')?.text ?? '';
  try {
    return JSON.parse(t);
  } catch {
    return { text: t };
  }
}

/** Calls a tool: `e` the envelope, `b` its data, `text` every text part. */
export async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ r: ToolResult; e: any; b: any; text: string }> {
  const r = (await c.callTool({ name, arguments: args })) as ToolResult;
  const e = envelope(r);
  const b = e && typeof e === 'object' && 'ok' in e && 'data' in e ? (e.data ?? e) : e;
  return { r, e, b, text: r.content.map((x) => x.text ?? '').join('\n') };
}
