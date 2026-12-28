import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildProgram } from './main.js';
import { parseHeaders } from './commands/mcp.js';
import { legacyServer, sdkServer, type FakeServer } from '../../../apps/server/src/test/fakes/mcp-upstream.js';

async function run(args: string[]): Promise<{ code: number | undefined; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')));
  process.exitCode = undefined;
  try {
    await buildProgram().exitOverride().parseAsync(['node', 'neurouter', ...args]);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  const code = process.exitCode as number | undefined;
  process.exitCode = undefined;
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** A fake MCP server on a local port (the CLI uses the global fetch). */
async function serve(f: FakeServer): Promise<{ url: string; close: () => void }> {
  const srv: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      void f.fetch(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, ...(body && req.method !== 'GET' ? { body } : {}) })).then(async (r) => {
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
      });
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`, close: () => srv.close() };
}

describe('neurouter mcp', () => {
  let modern: Awaited<ReturnType<typeof serve>>;
  let legacy: Awaited<ReturnType<typeof serve>>;
  let legacyFake: FakeServer;
  beforeAll(async () => {
    modern = await serve(sdkServer({ legacy: 'reject' }));
    legacyFake = legacyServer('2025-06-18');
    legacy = await serve(legacyFake);
  });
  afterAll(() => {
    modern.close();
    legacy.close();
  });

  it('inspect: protocol version, transport and server', async () => {
    const r = await run(['mcp', 'inspect', modern.url]);
    expect(r.out).toContain('protocol   2026-07-28 (stateless)');
    expect(r.out).toContain('streamable HTTP');
    const l = await run(['mcp', 'inspect', legacy.url]);
    expect(l.out).toContain('protocol   2025-06-18 (sessions)');
  });

  it('snapshot: writes the mcp-tools/1 document; compile --mcp-url builds tools from it', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'nr-mcp-')), 'tools.json');
    await run(['mcp', 'snapshot', legacy.url, '--out', out]);
    const doc = JSON.parse(readFileSync(out, 'utf8'));
    expect(doc.format).toBe('mcp-tools/1');
    expect(doc.tools).toHaveLength(2);
    const c = await run(['compile', '--mcp-url', modern.url]);
    expect(c.out).toMatch(/2 tools/);
    expect(c.out).toMatch(/R get_issue/);
    expect(c.out).toMatch(/W create_issue/);
  });

  it('headers: "Name: value", env:NAME read from the environment', () => {
    process.env.NR_TEST_MCP_TOKEN = 'tok';
    expect(parseHeaders(['Authorization: Bearer env:NR_TEST_MCP_TOKEN'])).toEqual({ authorization: 'Bearer env:NR_TEST_MCP_TOKEN' });
    expect(parseHeaders(['Authorization: env:NR_TEST_MCP_TOKEN'])).toEqual({ authorization: 'tok' });
    expect(() => parseHeaders(['nonsense'])).toThrow(/Name: value/);
  });
});
