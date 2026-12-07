import { createHash, randomBytes } from 'node:crypto';
import type { Kysely } from 'kysely';
import { ERROR_CATALOG, errorTitle, fillTemplate, type ErrorCode } from '@neurouter/shared';
import type { MainDB } from '../../kernel/db/schema.js';
import { toJsonColumn } from '../../kernel/lib/json.js';

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export function base62(bytes: number, len: number): string {
  let out = '';
  for (const b of randomBytes(bytes)) out += B62[b % 62];
  return out.slice(0, len);
}

export const newErrorId = (): string => `err_${base62(24, 16)}`;

export const ERROR_EVENT_TTL_MS = 7 * 86_400_000;

export interface ErrorEventInput {
  tenantId: string;
  taskId: string | null;
  auditId: string | null;
  toolName: string | null;
  code: ErrorCode;
  detail: Record<string, unknown>;
  /** who may explain it: the server, environment and credential of the failed call (like result handles) */
  scope?: ErrorScope;
}

/** The caller an error id belongs to. */
export interface ErrorScope {
  serverId: string;
  environmentId: string;
  credentialKey: string;
}

/** Stored in `detail` (no column): a hash of the scope, never returned. */
const SCOPE_KEY = '$scope';
const scopeHash = (s: ErrorScope): string => createHash('sha256').update(`${s.serverId}|${s.environmentId}|${s.credentialKey}`).digest('base64url').slice(0, 22);

/** `error_events` rows (§7.2): what `neurouter_explain_error` explains. Detail must already be redacted. */
export class ErrorEvents {
  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly now: () => number,
  ) {}

  async record(e: ErrorEventInput): Promise<string> {
    const errorId = newErrorId();
    const t = this.now();
    await this.db
      .insertInto('error_events')
      .values({ error_id: errorId, tenant_id: e.tenantId, task_id: e.taskId, audit_id: e.auditId, tool_name: e.toolName, code: e.code, detail: toJsonColumn(e.scope ? { ...e.detail, [SCOPE_KEY]: scopeHash(e.scope) } : e.detail), created_at: t, expires_at: t + ERROR_EVENT_TTL_MS })
      .execute();
    return errorId;
  }

  /**
   * The error, for its own caller only: an id recorded with a scope is unknown to another server, environment or
   * credential of the tenant (the same answer as an expired one).
   */
  async get(tenantId: string, errorId: string, scope?: ErrorScope): Promise<{ code: ErrorCode; detail: Record<string, unknown>; toolName: string | null; auditId: string | null; taskId: string | null } | null> {
    const r = await this.db.selectFrom('error_events').selectAll().where('error_id', '=', errorId).where('tenant_id', '=', tenantId).executeTakeFirst();
    if (!r || r.expires_at <= this.now()) return null;
    const stored = typeof r.detail === 'string' ? (JSON.parse(r.detail) as Record<string, unknown>) : (r.detail as unknown as Record<string, unknown>);
    const { [SCOPE_KEY]: owner, ...detail } = stored;
    if (scope && typeof owner === 'string' && owner !== scopeHash(scope)) return null;
    return { code: r.code as ErrorCode, detail, toolName: r.tool_name, auditId: r.audit_id, taskId: r.task_id };
  }
}

/** Explanation for an error code with its placeholders filled. */
export function explain(code: ErrorCode, detail: Record<string, unknown>): { code: ErrorCode; title: string; explanation: string; how_to_fix: string } {
  const c = ERROR_CATALOG[code] ?? ERROR_CATALOG.upstream_error;
  return { code, title: ERROR_CATALOG[code] ? errorTitle(code, detail) : c.title, explanation: fillTemplate(c.explanation, detail), how_to_fix: fillTemplate(c.howToFix, detail) };
}

export { errorResult, hintsFor, type ToolErrorResult } from '../envelope/v1.js';
