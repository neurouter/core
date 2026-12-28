/**
 * The schema mock of an MCP upstream (docs/mcp-upstreams.md, "Mock environment"): a tool with an output schema
 * answers a value generated from it; a tool without one answers a text block echoing the arguments. Labeled, so
 * nobody mistakes it for the server's real answers.
 */
import type { McpMockModel } from './compile-mcp.js';
import { generateValue, hashSeed, seededFaker } from '../mock/generate.js';
import { isObj } from '../util.js';

export interface McpMockResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  /** "schema mock: …" label for meta */
  label: string;
}

export function mcpMockCall(model: McpMockModel, toolName: string, args: Record<string, unknown>, seed = 1): McpMockResult {
  const t = model.tools[toolName];
  if (!t) return { content: [{ type: 'text', text: `Unknown tool: ${toolName}` }], isError: true, label: 'schema mock' };
  if (isObj(t.outputSchema)) {
    const schema = t.outputSchema;
    const defs = isObj(schema.$defs) ? schema.$defs : isObj(schema.definitions) ? schema.definitions : {};
    const value = generateValue(schema, toolName, { faker: seededFaker(hashSeed('mcp-mock', toolName, seed, JSON.stringify(args))), defs, depth: 0, index: 1 });
    const structured = isObj(value) ? value : { value };
    return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured, label: 'schema mock: generated from the output schema' };
  }
  return { content: [{ type: 'text', text: `mock result for ${toolName} with arguments ${JSON.stringify(args)}` }], label: 'schema mock: the server gave no output schema' };
}
