import type { Kysely } from 'kysely';
import type { MainDB } from '../db/schema.js';
import { sha256Hex } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';
import { parseJsonColumn, toJsonColumn } from '../lib/json.js';
import type { EnvelopeService } from '../secrets/envelope.service.js';
import type { LegacySession } from './client.js';

/** Idle lifetime of a legacy upstream session (docs/mcp-upstreams.md, "Sessions"). */
export const SESSION_IDLE_MS = 30 * 60_000;
/** At most this many sessions per environment; the oldest go first. */
export const SESSIONS_PER_ENVIRONMENT = 10_000;
const LRU_MAX = 2000;

export interface SessionKey {
  tenantId: string;
  environmentId: string;
  /** `user:<id>`, `shared` or `service`: a session started with one credential is never used with another */
  ownerKey: string;
  /** Neurouter's own task or session key; `client:<id>` when there is none */
  conversationKey: string;
}

const aadOf = (k: SessionKey) => `neurouter-core:upstream-mcp-session:${k.environmentId}:${k.ownerKey}:${k.conversationKey}`;
const lruKey = (k: SessionKey) => `${k.tenantId}|${k.environmentId}|${k.ownerKey}|${k.conversationKey}`;

/**
 * Sessions of upstream MCP servers on protocol 2025-11-25 and earlier. The session id is sealed with the tenant's
 * key, its associated data binding it to (environment, credential owner, conversation), so a row copied to another
 * key cannot be opened. Any replica can use a stored session: it is only a header. Fronted by a small in-process
 * cache.
 */
export class McpSessionStore {
  private readonly lru = new Map<string, { s: LegacySession; expiresAt: number }>();

  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly envelope: EnvelopeService,
    private readonly now: () => number,
    private readonly idleMs = SESSION_IDLE_MS,
  ) {}

  async get(k: SessionKey): Promise<LegacySession | null> {
    const now = this.now();
    const hit = this.lru.get(lruKey(k));
    if (hit && hit.expiresAt > now) {
      this.touch(k, hit);
      return hit.s;
    }
    const row = await this.db.selectFrom('upstream_mcp_sessions').selectAll().where('tenant_id', '=', k.tenantId).where('environment_id', '=', k.environmentId).where('owner_key', '=', k.ownerKey).where('conversation_key', '=', k.conversationKey).executeTakeFirst();
    if (!row || Number(row.expires_at) <= now) return null;
    let id: string;
    try {
      id = (await this.envelope.open(k.tenantId, { dekId: row.dek_id, nonce: row.session_nonce, ciphertext: row.session_ciphertext }, aadOf(k))).toString('utf8');
    } catch {
      return null;
    }
    const s: LegacySession = { id: id || null, protocolVersion: row.protocol_version, capabilities: parseJsonColumn<Record<string, unknown>>(row.capabilities) ?? {} };
    const entry = { s, expiresAt: now + this.idleMs };
    this.remember(k, entry);
    this.touch(k, entry);
    return s;
  }

  /** Stores a new session (the last write wins when two replicas start one for the same key at once). */
  async put(k: SessionKey, s: LegacySession): Promise<void> {
    const now = this.now();
    const sealed = await this.envelope.seal(k.tenantId, Buffer.from(s.id ?? '', 'utf8'), aadOf(k));
    const values = { dek_id: sealed.dekId, session_nonce: sealed.nonce, session_ciphertext: sealed.ciphertext, protocol_version: s.protocolVersion, capabilities: toJsonColumn(s.capabilities), last_used_at: now, expires_at: now + this.idleMs };
    await this.db
      .insertInto('upstream_mcp_sessions')
      .values({ id: newId(), tenant_id: k.tenantId, environment_id: k.environmentId, owner_key: k.ownerKey, conversation_key: k.conversationKey, created_at: now, ...values })
      .onConflict((oc) => oc.columns(['tenant_id', 'environment_id', 'owner_key', 'conversation_key']).doUpdateSet(values))
      .execute();
    this.remember(k, { s, expiresAt: now + this.idleMs });
    await this.evict(k.tenantId, k.environmentId);
  }

  async delete(k: SessionKey): Promise<void> {
    this.lru.delete(lruKey(k));
    await this.db.deleteFrom('upstream_mcp_sessions').where('tenant_id', '=', k.tenantId).where('environment_id', '=', k.environmentId).where('owner_key', '=', k.ownerKey).where('conversation_key', '=', k.conversationKey).execute();
  }

  /** Every session of a credential owner (sign-out, revoked grant) or of an environment (owner omitted). */
  async deleteOwner(tenantId: string, environmentId: string, ownerKey?: string): Promise<number> {
    for (const key of [...this.lru.keys()]) if (key.startsWith(`${tenantId}|${environmentId}|${ownerKey ? `${ownerKey}|` : ''}`)) this.lru.delete(key);
    let q = this.db.deleteFrom('upstream_mcp_sessions').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId);
    if (ownerKey) q = q.where('owner_key', '=', ownerKey);
    return Number((await q.executeTakeFirst()).numDeletedRows);
  }

  /** Expired rows (system job, every 10 minutes); returns them so the caller can end them upstream (best effort). */
  async expired(limit = 500): Promise<Array<SessionKey & { session: LegacySession }>> {
    const now = this.now();
    // tenant-scope: system-job (expired sessions of every tenant)
    const rows = await this.db.selectFrom('upstream_mcp_sessions').selectAll().where('expires_at', '<=', now).limit(limit).execute();
    const out: Array<SessionKey & { session: LegacySession }> = [];
    for (const r of rows) {
      const k: SessionKey = { tenantId: r.tenant_id, environmentId: r.environment_id, ownerKey: r.owner_key, conversationKey: r.conversation_key };
      try {
        const id = (await this.envelope.open(r.tenant_id, { dekId: r.dek_id, nonce: r.session_nonce, ciphertext: r.session_ciphertext }, aadOf(k))).toString('utf8');
        out.push({ ...k, session: { id: id || null, protocolVersion: r.protocol_version, capabilities: {} } });
      } catch {
        // unreadable: just delete it
      }
      // tenant-scope: system-job (the row just read)
      await this.db.deleteFrom('upstream_mcp_sessions').where('id', '=', r.id).execute();
      this.lru.delete(lruKey(k));
    }
    return out;
  }

  private touch(k: SessionKey, entry: { s: LegacySession; expiresAt: number }): void {
    const now = this.now();
    entry.expiresAt = now + this.idleMs;
    void this.db
      .updateTable('upstream_mcp_sessions')
      .set({ last_used_at: now, expires_at: now + this.idleMs })
      .where('tenant_id', '=', k.tenantId)
      .where('environment_id', '=', k.environmentId)
      .where('owner_key', '=', k.ownerKey)
      .where('conversation_key', '=', k.conversationKey)
      .execute()
      .catch(() => {});
  }

  private remember(k: SessionKey, entry: { s: LegacySession; expiresAt: number }): void {
    if (this.lru.size >= LRU_MAX) this.lru.delete(this.lru.keys().next().value!);
    this.lru.set(lruKey(k), entry);
  }

  private async evict(tenantId: string, environmentId: string): Promise<void> {
    const n = await this.db.selectFrom('upstream_mcp_sessions').select((eb) => eb.fn.countAll<number>().as('n')).where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).executeTakeFirst();
    const over = Number(n?.n ?? 0) - SESSIONS_PER_ENVIRONMENT;
    if (over <= 0) return;
    const old = await this.db.selectFrom('upstream_mcp_sessions').select('id').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).orderBy('last_used_at').limit(over).execute();
    if (old.length) await this.db.deleteFrom('upstream_mcp_sessions').where('tenant_id', '=', tenantId).where('id', 'in', old.map((r) => r.id)).execute();
  }
}

/** A stable, non-reversible conversation key (the raw inbound session id is never stored). */
export function conversationKeyOf(raw: string): string {
  return sha256Hex(raw).slice(0, 32);
}
