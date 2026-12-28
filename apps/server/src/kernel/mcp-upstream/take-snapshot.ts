/**
 * A tool snapshot of an MCP server (docs/mcp-upstreams.md, "Snapshots"): probe the era, list every tool (paged,
 * bounded), and write the canonical `mcp-tools/1` document the compiler reads. Used by sync, the import wizard and
 * the CLI. A legacy session opened for the listing is ended afterwards.
 */
import { canonicalSnapshot } from '@neurouter/compiler';
import { endSession, LIST_LIMITS, listTools, probe, type LegacySession, type McpConnection, type McpEndpoint, type McpEraInfo } from './client.js';
import { sha256Hex } from '../lib/crypto.js';

export interface TakenSnapshot {
  bytes: Uint8Array;
  hash: string;
  info: McpEraInfo;
  toolCount: number;
}

export async function takeSnapshot(ep: McpEndpoint, opts: { transport?: 'auto' | 'streamable_http' | 'sse'; credential?: 'shared' | 'operator' | 'none'; limits?: typeof LIST_LIMITS; /** the URL recorded in the snapshot when `ep.url` carries a query credential */ sourceUrl?: string } = {}): Promise<TakenSnapshot> {
  const p = await probe(ep, { transport: opts.transport ?? 'auto' });
  let session: LegacySession | undefined = p.session;
  const conn: McpConnection = {
    info: p.info,
    ...(p.info.era !== 'modern'
      ? {
          session: async () => {
            if (session) return session;
            const again = await probe(ep, { transport: p.info.transport === 'sse' ? 'sse' : 'streamable_http' });
            session = again.session;
            if (!session) throw new Error('the server opened no session');
            return session;
          },
          dropSession: async () => {
            session = undefined;
          },
        }
      : {}),
  };
  try {
    const tools = await listTools(ep, conn, opts.limits ?? LIST_LIMITS);
    const bytes = canonicalSnapshot({
      source: { url: opts.sourceUrl ?? ep.url, era: p.info.era, protocolVersion: p.info.protocolVersion, transport: p.info.transport },
      ...(p.info.serverInfo ? { serverInfo: p.info.serverInfo } : {}),
      capabilities: p.info.capabilities,
      ...(p.info.instructions ? { instructions: p.info.instructions } : {}),
      tools,
      ...(opts.credential ? { takenWith: { credential: opts.credential } } : {}),
    });
    return { bytes, hash: sha256Hex(Buffer.from(bytes)), info: p.info, toolCount: tools.length };
  } finally {
    if (session && session.id && p.info.transport === 'streamable_http') await endSession(ep, session).catch(() => undefined);
  }
}
