import { ADMIN_SERVER_SLUG } from '@neurouter/shared';
import { CLASSIFICATION, isExposed, type Classification } from '../../kernel/admin-mcp/classification.js';
import type { SystemCallIdentity } from '../../kernel/admin-mcp/upstream.js';
import { mentionsSystem } from '../../kernel/admin-mcp/hooks.js';
import type { InternalCalls } from './internal-calls.js';
import type { AdminSystem } from './service.js';

/**
 * What the console API lets an in-process admin call do (docs/admin-mcp.md, "What it can't do"), checked in
 * `installWebAuth` on top of the console's own role checks:
 * - only endpoints the classification exposes (plus the few the hand-written tools compose) are reachable;
 * - anything that names the organization's system server or environment (its policies, write switches, keys,
 *   overlay, deletion) answers 403 `admin_mcp_self`: the agent can't change the rules that govern it;
 * - write-only secret fields the tools don't offer are refused if sent anyway.
 * Console sessions may not change the system server through the generic endpoints either (Settings → Agents does),
 * except its own policy set (the organization's admin layer) and kill switches.
 */

/** Console endpoints each hand-written tool calls (whoami, get_job, rotate_api_key). */
export const VIRTUAL_TOOL_KEYS: Readonly<Record<string, readonly string[]>> = {
  whoami: ['me.get', 'me.entitlements'],
  get_job: ['jobs.get'],
  rotate_api_key: ['keys.create'],
};

/**
 * Reads a generated tool's call makes before its own endpoint: saving or publishing an overlay draft first reads the
 * draft's ETag for `If-Match` (invoker.ts), since agent tools carry no header arguments.
 */
export const TOOL_PRE_READS: Readonly<Record<string, readonly string[]>> = {
  edit_overlay_draft: ['overlays.getDraft'],
  publish_overlay: ['overlays.getDraft'],
};

/** Console endpoints the hand-written tools call. */
export const ADMIN_HELPER_KEYS: ReadonlySet<string> = new Set(Object.values(VIRTUAL_TOOL_KEYS).flat());

/** Writes a console session may still make on the system server or environment. */
export const SESSION_SYSTEM_WRITE_KEYS: ReadonlySet<string> = new Set([
  'policies.putEnv', 'policies.revertEnv', 'policies.putEnvDraft', 'policies.deleteEnvDraft', 'policies.validate', 'policies.simulate', 'policies.analyze',
  'killSwitches.set', 'killSwitches.clear',
]);

export interface AdminGuardDeps {
  calls: InternalCalls;
  systemOf(tenantId: string): Promise<AdminSystem | null>;
  /** Host classifications (`extensions.adminApi`). */
  host?: Record<string, Classification>;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set when the request is an in-process Admin MCP call (the identity of the agent and its user). */
    adminCall: SystemCallIdentity | null;
  }
}

export function internalAllowed(key: string, host: Record<string, Classification> = {}): boolean {
  if (ADMIN_HELPER_KEYS.has(key)) return true;
  return isExposed(host[key] ?? CLASSIFICATION[key]);
}

/**
 * Whether an admin call made for `toolName` may reach the endpoint `key`: only the tool's own endpoint (or, for a
 * hand-written tool, the endpoints it composes). A request that lands anywhere else (a path argument that changed the
 * route, a future collision between two paths) is refused, so a tool's scope, risk tags and approval rule always
 * describe the endpoint that actually runs.
 */
export function toolMayReach(toolName: string, key: string, host: Record<string, Classification> = {}): boolean {
  const virtual = VIRTUAL_TOOL_KEYS[toolName];
  if (virtual) return virtual.includes(key);
  if (TOOL_PRE_READS[toolName]?.includes(key)) return true;
  const c = host[key] ?? CLASSIFICATION[key];
  return isExposed(c) && c.tool === toolName;
}

export function hiddenPaths(key: string, host: Record<string, Classification> = {}): string[] {
  const c = host[key] ?? CLASSIFICATION[key];
  return isExposed(c) ? (c.hideArgs ?? []) : [];
}

/** Whether `obj` has a value at the dotted path (through arrays and unions alike). */
export function hasPath(obj: unknown, path: string): boolean {
  const [head, ...rest] = path.split('.');
  if (Array.isArray(obj)) return obj.some((x) => hasPath(x, path));
  if (!obj || typeof obj !== 'object' || !head) return false;
  const v = (obj as Record<string, unknown>)[head];
  if (v === undefined) return false;
  return rest.length ? hasPath(v, rest.join('.')) : true;
}

/** Whether any string in the values names the system server or environment (see `mentionsSystem`). */
export const mentions = mentionsSystem;

export function systemRefs(sys: AdminSystem): ReadonlySet<string> {
  return new Set([sys.serverId, sys.environmentId, ADMIN_SERVER_SLUG]);
}
