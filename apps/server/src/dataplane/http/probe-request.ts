import type { HttpBinding, ToolDef } from '@neurouter/shared';
import { applyArgTransforms, buildHttpRequest, toSpecArgs, type BuiltRequest } from './request-builder.js';

/** Session operations: a GET to them is not a read of the API's data (and a GET logout has a side effect). */
const SESSION_OP = /log_?in|log_?out|sign_?in|sign_?out|log_?on|log_?off/i;

/** The arguments a tool call made with no agent arguments sends: overlay defaults and hidden args only. */
function bareArgs(tool: ToolDef): Record<string, unknown> {
  return toSpecArgs(tool, applyArgTransforms(tool, {}));
}

const filled = (v: unknown) => v !== undefined && v !== null && v !== '';

/**
 * A read that can be called with no arguments: a GET whose required parameters (path, query, header, cookie) and
 * required input arguments (a required body) the overlay fills. An optional body is fine: Stripe declares an empty
 * form body on its GETs, and a GET with no arguments sends none.
 */
function eligible(tool: ToolDef): tool is ToolDef & { binding: HttpBinding } {
  const b = tool.binding;
  if (b.type !== 'http' || b.method !== 'GET' || tool.risk.write) return false;
  const opId = 'operationId' in tool.sourceRef ? (tool.sourceRef.operationId ?? '') : '';
  if (SESSION_OP.test(`${opId} ${b.pathTemplate}`.replace(/-/g, '_'))) return false;
  const args = bareArgs(tool);
  const visible = applyArgTransforms(tool, {});
  const required = Array.isArray(tool.inputSchema.required) ? (tool.inputSchema.required as string[]) : [];
  return b.params.every((p) => !p.required || filled(args[p.arg])) && required.every((k) => filled(visible[k]));
}

/** List-style: a paginated operation, an operationId starting with `list`, or a path ending in a plural lowercase word (`/customers`). */
function listStyle(tool: ToolDef & { binding: HttpBinding }): boolean {
  const opId = 'operationId' in tool.sourceRef ? (tool.sourceRef.operationId ?? '') : '';
  const last = tool.binding.pathTemplate.split('/').filter(Boolean).at(-1) ?? '';
  return Boolean(tool.binding.pagination) || /^list/i.test(opId) || /^[a-z][a-z0-9_-]*[^su]s$/.test(last);
}

/**
 * The operation "Test connection" calls on a REST environment (0.5.2): a real read from the build, so a base URL
 * whose root answers 404 (`https://petstore3.swagger.io/api/v3`) is still tested against something that exists.
 * Eligible: an HTTP GET, not a write, every required parameter (path, query, header, cookie) and required argument
 * (a required body) filled by the overlay, so in practice none; not a login/logout operation. Among those, in order:
 * visible and not deprecated first; list-style first (see {@link listStyle}); no parameters at all first; fewer path
 * segments; shorter path; then path and tool name alphabetically. Null when nothing is eligible.
 */
export function probeOperation(tools: readonly ToolDef[]): (ToolDef & { binding: HttpBinding }) | null {
  const candidates = tools.filter(eligible).map((t) => {
    const path = t.binding.pathTemplate;
    const key: Array<number | string> = [t.hidden || t.deprecated ? 1 : 0, listStyle(t) ? 0 : 1, t.binding.params.length ? 1 : 0, path.split('/').filter(Boolean).length, path.length, path, t.name];
    return { t, key };
  });
  candidates.sort((a, b) => {
    for (let i = 0; i < a.key.length; i++) {
      const x = a.key[i]!;
      const y = b.key[i]!;
      if (x !== y) return typeof x === 'number' && typeof y === 'number' ? x - y : String(x) < String(y) ? -1 : 1;
    }
    return 0;
  });
  return candidates[0]?.t ?? null;
}

/**
 * The request the probe sends for `tool`: built by the same {@link buildHttpRequest} as a real call (base URL +
 * path template, overlay defaults), without a credential and without the environment's static headers. The host
 * check is the call's business, not the probe's: the probe may test an unsaved base URL.
 */
export function probeRequest(tool: ToolDef, baseUrl: string, version: string): BuiltRequest {
  return buildHttpRequest(tool, bareArgs(tool), { baseUrl, headers: {}, allowedHosts: [new URL(baseUrl).host], credentials: { headers: {}, query: {} } }, version);
}
