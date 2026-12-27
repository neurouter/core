/**
 * The MCP tool snapshot (`SpecFormat` `mcp-tools`): what an MCP upstream's tool list looked like at one moment,
 * stored as a spec revision. Canonical JSON (RFC 8785: sorted keys) with the tools sorted by name, and without
 * per-response fields, so the same list always gives the same bytes and the same spec hash.
 */
import canonicalize from 'canonicalize';
import { isObj, type Obj } from '../util.js';

export const MCP_SNAPSHOT_FORMAT = 'mcp-tools/1';

export interface McpSnapshotTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Obj;
  outputSchema?: Obj;
  annotations?: Obj;
  execution?: Obj;
  _meta?: Obj;
}

export interface McpSnapshot {
  format: typeof MCP_SNAPSHOT_FORMAT;
  source: { url: string; era: 'modern' | 'legacy' | 'sse'; protocolVersion: string; transport?: 'streamable_http' | 'sse' };
  serverInfo?: { name?: string; title?: string; version?: string; description?: string; websiteUrl?: string };
  capabilities?: Obj;
  instructions?: string;
  tools: McpSnapshotTool[];
  takenWith?: { credential: 'shared' | 'operator' | 'none'; scopes?: string[] };
}

/** `_meta` keys under the reserved `io.modelcontextprotocol/` prefix that change per response (not part of the tool). */
const VOLATILE_META = /^io\.modelcontextprotocol\/(?:related-?task|progressToken|requestId|traceparent|tracestate|baggage)/i;
const TOOL_FIELDS = ['name', 'title', 'description', 'inputSchema', 'outputSchema', 'annotations', 'execution', '_meta', 'icons'] as const;

function cleanMeta(m: unknown): Obj | undefined {
  if (!isObj(m)) return undefined;
  const out: Obj = {};
  for (const [k, v] of Object.entries(m)) if (!VOLATILE_META.test(k)) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

/** One upstream tool as kept in a snapshot: the known fields only, volatile `_meta` dropped. */
export function snapshotTool(t: Obj): McpSnapshotTool | null {
  if (typeof t.name !== 'string' || !t.name) return null;
  const out: Obj = {};
  for (const k of TOOL_FIELDS) {
    if (k === 'icons') continue; // icons are never given to agents and change with CDN URLs
    const v = k === '_meta' ? cleanMeta(t._meta) : t[k];
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out as unknown as McpSnapshotTool;
}

/** The canonical snapshot bytes for a listed tool set. Duplicate names keep the first (the compiler reports them). */
export function canonicalSnapshot(s: Omit<McpSnapshot, 'format' | 'tools'> & { tools: unknown[] }): Uint8Array {
  const tools: McpSnapshotTool[] = [];
  for (const raw of s.tools) {
    const t = isObj(raw) ? snapshotTool(raw) : null;
    if (t) tools.push(t);
  }
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const doc: Obj = {
    format: MCP_SNAPSHOT_FORMAT,
    source: s.source,
    ...(s.serverInfo ? { serverInfo: pick(s.serverInfo, ['name', 'title', 'version', 'description', 'websiteUrl']) } : {}),
    ...(s.capabilities ? { capabilities: s.capabilities } : {}),
    ...(typeof s.instructions === 'string' && s.instructions ? { instructions: s.instructions } : {}),
    tools,
    ...(s.takenWith ? { takenWith: s.takenWith } : {}),
  };
  return new TextEncoder().encode(canonicalize(doc) ?? '{}');
}

function pick(o: Obj, keys: string[]): Obj {
  const out: Obj = {};
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) out[k] = o[k];
  return out;
}

/** True for a parsed JSON document that is a snapshot (format detection). */
export function isSnapshotDoc(doc: unknown): boolean {
  return isObj(doc) && doc.format === MCP_SNAPSHOT_FORMAT && Array.isArray(doc.tools);
}

/** Reads a snapshot document; an error message instead when it is not one. */
export function readSnapshot(doc: unknown): { snapshot: McpSnapshot } | { error: string } {
  if (!isObj(doc)) return { error: 'the snapshot is not a JSON object' };
  if (doc.format !== MCP_SNAPSHOT_FORMAT) return { error: `unknown snapshot format ${JSON.stringify(doc.format)} (expected "${MCP_SNAPSHOT_FORMAT}")` };
  if (!Array.isArray(doc.tools)) return { error: 'the snapshot has no "tools" array' };
  const src = isObj(doc.source) ? doc.source : {};
  return {
    snapshot: {
      format: MCP_SNAPSHOT_FORMAT,
      source: { url: typeof src.url === 'string' ? src.url : '', era: src.era === 'legacy' || src.era === 'sse' ? src.era : 'modern', protocolVersion: typeof src.protocolVersion === 'string' ? src.protocolVersion : '' },
      ...(isObj(doc.serverInfo) ? { serverInfo: doc.serverInfo as McpSnapshot['serverInfo'] } : {}),
      ...(isObj(doc.capabilities) ? { capabilities: doc.capabilities } : {}),
      ...(typeof doc.instructions === 'string' ? { instructions: doc.instructions } : {}),
      tools: doc.tools.filter(isObj) as unknown as McpSnapshotTool[],
      ...(isObj(doc.takenWith) ? { takenWith: doc.takenWith as McpSnapshot['takenWith'] } : {}),
    },
  };
}
