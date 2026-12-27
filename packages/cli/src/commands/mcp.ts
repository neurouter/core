import { writeFileSync } from 'node:fs';
import { mcpProbe, McpWireError, takeSnapshot } from '@neurouter/server';
import { CLI_VERSION } from '../version.js';

/** `--header "Name: value"` (repeatable) → headers; values may be `env:NAME` to read the environment. */
export function parseHeaders(list: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of list) {
    const i = h.indexOf(':');
    if (i <= 0) throw new Error(`--header "${h}": expected "Name: value"`);
    const name = h.slice(0, i).trim();
    let value = h.slice(i + 1).trim();
    if (value.startsWith('env:')) {
      const v = process.env[value.slice(4)];
      if (v === undefined) throw new Error(`--header ${name}: environment variable ${value.slice(4)} is not set`);
      value = v;
    }
    out[name.toLowerCase()] = value;
  }
  return out;
}

const endpoint = (url: string, headers: Record<string, string>, timeoutMs = 30_000) => ({ url, fetch, headers: { 'user-agent': `neurouter-cli/${CLI_VERSION}`, ...headers }, clientInfo: { name: 'neurouter-cli', version: CLI_VERSION }, timeoutMs, maxBytes: 16 * 1024 * 1024 });

function explain(err: unknown): never {
  if (err instanceof McpWireError && err.kind === 'http' && (err.detail.status === 401 || err.detail.status === 403)) {
    throw new Error(`the MCP server answered ${err.detail.status}: it needs a credential (--header "Authorization: Bearer env:TOKEN"). OAuth sign-in is done by the server (the console's import), not the CLI.`);
  }
  throw err;
}

/** `neurouter mcp inspect <url>`: the era, protocol version, transport and server info of an MCP server. */
export async function cmdMcpInspect(url: string, o: { header?: string[]; transport?: 'auto' | 'streamable_http' | 'sse' }): Promise<void> {
  const p = await mcpProbe(endpoint(url, parseHeaders(o.header)), { transport: o.transport ?? 'auto' }).catch(explain);
  const si = p.info.serverInfo;
  console.log(`${url}`);
  console.log(`  protocol   ${p.info.protocolVersion} (${p.info.era === 'modern' ? 'stateless' : p.info.era === 'legacy' ? `sessions${p.session?.id ? '' : ', none assigned'}` : 'HTTP+SSE, deprecated'})`);
  console.log(`  transport  ${p.info.transport === 'sse' ? 'HTTP+SSE' : 'streamable HTTP'}`);
  if (si) console.log(`  server     ${si.title ?? si.name}${si.version ? ` ${si.version}` : ''}`);
  console.log(`  tools      ${p.info.capabilities.tools ? 'yes' : 'not declared'}`);
  if (p.info.instructions) console.log(`  instructions (not passed to agents): ${p.info.instructions.slice(0, 300)}`);
}

/** `neurouter mcp snapshot <url>`: lists every tool and writes the `mcp-tools/1` snapshot the compiler reads. */
export async function cmdMcpSnapshot(url: string, o: { header?: string[]; transport?: 'auto' | 'streamable_http' | 'sse'; out?: string }): Promise<void> {
  const snap = await takeSnapshot(endpoint(url, parseHeaders(o.header)), { transport: o.transport ?? 'auto', credential: o.header?.length ? 'operator' : 'none' }).catch(explain);
  const text = Buffer.from(snap.bytes).toString('utf8');
  if (o.out) {
    writeFileSync(o.out, text);
    console.error(`${snap.toolCount} tools from ${url} (${snap.info.protocolVersion}) → ${o.out} (sha256 ${snap.hash.slice(0, 12)})`);
  } else process.stdout.write(`${text}\n`);
}

/** The snapshot of an MCP URL as compile input (`neurouter compile --mcp-url`). */
export async function mcpSnapshotBytes(url: string, headers: string[] | undefined, transport: 'auto' | 'streamable_http' | 'sse' = 'auto'): Promise<Uint8Array> {
  return (await takeSnapshot(endpoint(url, parseHeaders(headers)), { transport }).catch(explain)).bytes;
}

