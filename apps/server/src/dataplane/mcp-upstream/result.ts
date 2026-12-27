/**
 * MCP `tools/call` results → the value Neurouter shapes and returns (docs/mcp-upstreams.md, "Result mapping"):
 * `structuredContent` when present; else a single text block that parses as JSON; else `{text}` of the joined
 * text blocks. Image, audio and resource blocks are passed through after Neurouter's own text block, within a size
 * cap, and listed as attachments (contract 2).
 */
import type { ToolCallResult } from '../../kernel/mcp-upstream/client.js';

/** Largest binary content block passed through (spec: 1 MiB per block, within maxResponseBytes). */
export const MAX_BLOCK_BYTES = 1024 * 1024;

export interface McpMappedResult {
  value: unknown;
  /** non-text blocks passed through (image, audio, resource_link, resource) */
  blocks: Array<Record<string, unknown>>;
  /** contract 2: `data.attachments` entries */
  attachments: Array<{ type: string; mimeType?: string; bytes?: number; uri?: string }>;
  /** blocks left out (over the per-block or total cap) */
  dropped: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function mapMcpResult(r: ToolCallResult, maxBytes: number): McpMappedResult {
  const texts: string[] = [];
  const blocks: Array<Record<string, unknown>> = [];
  const attachments: McpMappedResult['attachments'] = [];
  let dropped = 0;
  let budget = maxBytes;
  for (const b of r.content) {
    if (!isObj(b)) continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      texts.push(b.text);
      continue;
    }
    if (b.type === 'image' || b.type === 'audio') {
      const bytes = typeof b.data === 'string' ? Math.floor((b.data.length * 3) / 4) : 0;
      if (bytes > MAX_BLOCK_BYTES || bytes > budget) {
        dropped++;
        continue;
      }
      budget -= bytes;
      blocks.push({ type: b.type, data: b.data, mimeType: typeof b.mimeType === 'string' ? b.mimeType : 'application/octet-stream' });
      attachments.push({ type: b.type, mimeType: typeof b.mimeType === 'string' ? b.mimeType : undefined, bytes });
      continue;
    }
    if (b.type === 'resource_link' || b.type === 'resource') {
      // URIs and metadata are untrusted text; Neurouter does not fetch them
      const size = JSON.stringify(b).length;
      if (size > MAX_BLOCK_BYTES || size > budget) {
        dropped++;
        continue;
      }
      budget -= size;
      blocks.push(b);
      const res = isObj(b.resource) ? b.resource : b;
      attachments.push({ type: String(b.type), ...(typeof res.mimeType === 'string' ? { mimeType: res.mimeType } : {}), ...(typeof res.uri === 'string' ? { uri: res.uri.slice(0, 500) } : {}) });
      continue;
    }
    dropped++;
  }
  let value: unknown;
  if (r.structuredContent !== undefined && r.structuredContent !== null) value = r.structuredContent;
  else if (texts.length === 1) {
    const t = texts[0]!.trim();
    let parsed: unknown;
    if (/^[[{]/.test(t)) {
      try {
        parsed = JSON.parse(t);
      } catch {
        parsed = undefined;
      }
    }
    value = parsed !== undefined ? parsed : { text: texts[0] };
  } else value = texts.length ? { text: texts.join('\n\n') } : blocks.length ? {} : null;
  return { value, blocks, attachments, dropped };
}

/** The upstream's error text of an `isError` result (redacted by the caller; first 1,000 characters). */
export function mcpErrorText(r: ToolCallResult): string {
  const t = r.content
    .filter((b): b is { type: 'text'; text: string } => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join(' ')
    .trim();
  if (t) return t.slice(0, 1000);
  if (isObj(r.structuredContent)) return JSON.stringify(r.structuredContent).slice(0, 1000);
  return 'the tool reported an error without a message';
}
