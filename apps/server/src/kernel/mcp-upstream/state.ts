import type { Kysely } from 'kysely';
import type { MainDB } from '../db/schema.js';
import { parseJsonColumn, toJsonColumn } from '../lib/json.js';
import type { McpEraInfo } from './client.js';

/** `environments.upstream_state` of an MCP-upstream environment (docs/mcp-upstreams.md). */
export interface UpstreamState {
  /** the last era probe: what the server speaks (never drives behavior beyond the protocol choice) */
  probe?: McpEraInfo & { probedAt: number; url: string };
  lastSyncAt?: number;
  /**
   * the member whose per-user credential lists the tools when a sync has no actor (scheduled or call-triggered):
   * the user of the last successful manual sync that needed a credential; used only while they are a member
   */
  syncUserId?: string | null;
  lastSyncError?: string | null;
  /** sha256 of the canonical snapshot this environment's upstream offered at the last check */
  toolsHash?: string;
  /** tools whose upstream definition differs from the pinned build's */
  drift?: Array<{ tool: string; kind: 'risk_raised' | 'schema_changed' | 'description_changed' | 'removed' | 'added' }>;
  /** upstream tool names blocked because their risk was raised upstream (until a build with it is accepted) */
  blockedTools?: string[];
  /** a newer build waiting for review on this environment */
  pendingBuildId?: string | null;
  pendingChanges?: Array<{ tool: string; class: 'additive' | 'neutral' | 'needs_review'; kinds: string[]; personRequired: boolean }>;
  /** last call-triggered sync (unknown tool, HeaderMismatch): debounced to one per 5 minutes */
  lastTriggeredSyncAt?: number;
  /** a non-compliant legacy server that needs `initialize` on every call */
  legacyHandshake?: 'session' | 'per_call';
}

export function parseUpstreamState(v: unknown): UpstreamState {
  try {
    return (parseJsonColumn<UpstreamState>(v) ?? {}) as UpstreamState;
  } catch {
    return {};
  }
}

/** Reads and patches `environments.upstream_state` (a JSON merge of the top-level keys). */
export class UpstreamStateStore {
  constructor(private readonly db: Kysely<MainDB>) {}

  async get(tenantId: string, environmentId: string): Promise<UpstreamState> {
    const row = await this.db.selectFrom('environments').select('upstream_state').where('tenant_id', '=', tenantId).where('id', '=', environmentId).executeTakeFirst();
    return parseUpstreamState(row?.upstream_state);
  }

  async patch(tenantId: string, environmentId: string, patch: Partial<UpstreamState>): Promise<UpstreamState> {
    const cur = await this.get(tenantId, environmentId);
    const next: UpstreamState = { ...cur, ...patch };
    for (const [k, v] of Object.entries(next)) if (v === undefined) delete (next as Record<string, unknown>)[k];
    await this.db.updateTable('environments').set({ upstream_state: toJsonColumn(next) }).where('tenant_id', '=', tenantId).where('id', '=', environmentId).execute();
    return next;
  }
}
