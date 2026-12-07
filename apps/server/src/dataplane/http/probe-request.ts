import type { HttpBinding, ToolDef } from '@neurouter/shared';
import { applyArgTransforms, buildHttpRequest, callBaseUrl, toSpecArgs, type BuiltRequest } from './request-builder.js';

/** Session operations: a GET to them is not a read of the API's data (and a GET logout has a side effect). */
const SESSION_OP = /log_?in|log_?out|sign_?in|sign_?out|log_?on|log_?off/i;

/** The arguments a tool call made with no agent arguments sends: overlay defaults and hidden args only. */
function bareArgs(tool: ToolDef): Record<string, unknown> {
  return toSpecArgs(tool, applyArgTransforms(tool, {}));
}

const filled = (v: unknown) => v !== undefined && v !== null && v !== '';

/** Files and archives: a probe must not download them (a bulk export can be hundreds of MB). */
const BINARY_TYPE = /^(application\/(zip|gzip|x-gzip|x-tar|x-7z-compressed|x-bzip2?|octet-stream|pdf|vnd\.|msword|x-zip-compressed)|image\/|audio\/|video\/|font\/)/i;
/** Operations named as bulk transfers (`download`, `export`, `dump`, `bulk`, `archive`, `backup`). */
const BULK_OP = /(^|[^a-z])(download|export|dump|bulk|archive|backup)(s|ed|ing)?([^a-z]|$)/i;

/** 0: a JSON response, 1: unknown (no response type), 2: another text type. */
function responseRank(tool: ToolDef & { binding: HttpBinding }): number {
  const t = tool.binding.responseContentType?.toLowerCase() ?? null;
  if (t === null) return 1;
  return t === 'application/json' || t.endsWith('+json') || t === 'text/json' ? 0 : 2;
}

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
  if (b.responseContentType && BINARY_TYPE.test(b.responseContentType)) return false;
  if (BULK_OP.test(`${opId.replace(/([a-z])([A-Z])/g, '$1_$2')} ${tool.name} ${b.pathTemplate}`)) return false;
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
 * (a required body) filled by the overlay, so in practice none; not a login/logout operation; not a file or archive
 * download (a binary response type, or a download/export/dump/bulk/archive/backup name: PRH's bulk zip of every
 * company is 100+ MB). Among those, in order: visible and not deprecated first; JSON responses first, then
 * operations with no declared response type, then other text; list-style first (see {@link listStyle}); no parameters at all first; fewer path
 * segments; shorter path; then path and tool name alphabetically. Null when nothing is eligible.
 */
export function probeOperation(tools: readonly ToolDef[]): (ToolDef & { binding: HttpBinding }) | null {
  const candidates = tools.filter(eligible).map((t) => {
    const path = t.binding.pathTemplate;
    const key: Array<number | string> = [t.hidden || t.deprecated ? 1 : 0, responseRank(t), listStyle(t) ? 0 : 1, t.binding.params.length ? 1 : 0, path.split('/').filter(Boolean).length, path.length, path, t.name];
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
 * path template, overlay defaults). `auth`: the environment's resolved credential and static headers, given only when
 * the probe tests the saved base URL (P1b-15); without it the request carries neither. The host check is the call's
 * business, not the probe's: the probe may test an unsaved base URL.
 */
export function probeRequest(tool: ToolDef, baseUrl: string, version: string, auth: ProbeAuth | null = null): BuiltRequest {
  return buildHttpRequest(tool, bareArgs(tool), { baseUrl, headers: auth?.staticHeaders ?? {}, allowedHosts: [new URL(callBaseUrl(tool, baseUrl)).host], credentials: { headers: auth?.headers ?? {}, query: auth?.query ?? {} } }, version);
}

/** A resolved credential (and static headers) the probe sends, as a call to the environment would. */
export interface ProbeAuth {
  headers: Record<string, string>;
  query: Record<string, string>;
  staticHeaders: Record<string, string>;
}
