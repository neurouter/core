import type { Kysely } from 'kysely';
import { hkdf } from '../../kernel/lib/crypto.js';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { MainDB } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';
import { open, pack, seal, unpack } from '../../kernel/secrets/envelope.js';
import type { Keyring } from '../../kernel/secrets/keyring.js';
import type { NamedSecrets } from '../../kernel/secrets/named-secrets.js';

/**
 * The two pages an agent hands its user to (docs/admin-mcp.md, "Secrets"): a value never passes through the agent.
 *
 * - Secret requests: `request_secret` creates one (idempotent per user, environment and name while pending); the
 *   console page `/agent/secret/<id>` (same user only) posts the value to the existing `environments.setSecret`
 *   with the user's session and CSRF; the agent's retry finds the secret set after the request and answers `set`.
 * - Key reveals: the token of a key an agent created is sealed (AES-256-GCM, HKDF from the keyring, bound to the
 *   reveal, tenant, user and key) for 15 minutes and shown once on `/agent/reveal/<id>` (same user only).
 */

export const HANDOFF_TTL_MS = 15 * 60_000;
const REVEAL_INFO = 'neurouter-core:key-reveal';
const aad = (r: { id: string; tenantId: string; userId: string; apiKeyId: string }) => `neurouter-core:key-reveal:v1|${r.id}|${r.tenantId}|${r.userId}|${r.apiKeyId}`;

export interface SecretRequestOutcome {
  id: string;
  status: 'pending' | 'set' | 'expired';
  name: string;
  ref: string;
  url: string | null;
  expiresAt: number;
  updatedAt: number | null;
}

export class AgentHandoffs {
  constructor(
    private readonly d: {
      db: Kysely<MainDB>;
      clock: Clock;
      keyring: Keyring;
      namedSecrets: NamedSecrets;
      audit: AuditRecorder;
      publicUrl: string;
      /**
       * The organization's slug on a multi-tenant deployment (null on a single-organization one). Hand-off links carry
       * it as `?org=` so the console tab opens the page in the request's organization, whichever one it was on.
       */
      orgSlug?: (tenantId: string) => Promise<string | null>;
    },
  ) {}

  private async link(kind: 'secret' | 'reveal', id: string, tenantId: string): Promise<string> {
    const slug = this.d.orgSlug ? await this.d.orgSlug(tenantId) : null;
    return `${this.d.publicUrl}/agent/${kind}/${id}${slug ? `?org=${encodeURIComponent(slug)}` : ''}`;
  }

  secretUrl(id: string, tenantId: string): Promise<string> {
    return this.link('secret', id, tenantId);
  }

  revealUrl(id: string, tenantId: string): Promise<string> {
    return this.link('reveal', id, tenantId);
  }

  /**
   * Housekeeping: a sealed token is erased once its link expires (the row stays, so the page can say it expired), and
   * hand-off rows older than 30 days are deleted.
   */
  async cleanup(now = this.d.clock.now()): Promise<{ erased: number; deleted: number }> {
    const db = this.d.db;
    // tenant-scope: system-job (expired hand-offs of every tenant)
    const erased = await db.updateTable('key_reveals').set({ sealed: null }).where('expires_at', '<=', now).where('sealed', 'is not', null).executeTakeFirst();
    const old = now - 30 * 86_400_000;
    // tenant-scope: system-job (old hand-offs of every tenant)
    const reveals = await db.deleteFrom('key_reveals').where('expires_at', '<=', old).executeTakeFirst();
    // tenant-scope: system-job (old hand-offs of every tenant)
    const requests = await db.deleteFrom('secret_requests').where('expires_at', '<=', old).executeTakeFirst();
    return { erased: Number(erased.numUpdatedRows ?? 0), deleted: Number(reveals.numDeletedRows ?? 0) + Number(requests.numDeletedRows ?? 0) };
  }

  /** `request_secret`: the pending request (new or existing), or `set` once the user has entered the value. */
  async requestSecret(p: { tenantId: string; userId: string; environmentId: string; serverId: string; name: string; credentialKey: string | null; clientName: string | null }): Promise<SecretRequestOutcome> {
    const now = this.d.clock.now();
    const db = this.d.db;
    const ref = `secret:${p.name}`;
    const latest = await db
      .selectFrom('secret_requests')
      .selectAll()
      .where('tenant_id', '=', p.tenantId)
      .where('user_id', '=', p.userId)
      .where('environment_id', '=', p.environmentId)
      .where('name', '=', p.name)
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    if (latest && latest.status !== 'expired') {
      const meta = await this.d.namedSecrets.meta(p.tenantId, 'environment', p.environmentId, p.name);
      if (meta && meta.updatedAt >= latest.created_at) {
        if (latest.status !== 'set') {
          await db.updateTable('secret_requests').set({ status: 'set', fulfilled_at: meta.updatedAt }).where('tenant_id', '=', p.tenantId).where('id', '=', latest.id).execute();
          this.d.audit.admin({ tenantId: p.tenantId, actorUserId: p.userId, action: 'secret_request.fulfil', targetType: 'environment', targetId: p.environmentId, after: { name: p.name, requestId: latest.id } });
        }
        return { id: latest.id, status: 'set', name: p.name, ref, url: null, expiresAt: latest.expires_at, updatedAt: meta.updatedAt };
      }
      if (latest.status === 'pending' && latest.expires_at > now) return { id: latest.id, status: 'pending', name: p.name, ref, url: await this.secretUrl(latest.id, p.tenantId), expiresAt: latest.expires_at, updatedAt: null };
      if (latest.status === 'pending') {
        await db.updateTable('secret_requests').set({ status: 'expired' }).where('tenant_id', '=', p.tenantId).where('id', '=', latest.id).execute();
        this.d.audit.admin({ tenantId: p.tenantId, actorUserId: p.userId, action: 'secret_request.expire', targetType: 'environment', targetId: p.environmentId, after: { name: p.name, requestId: latest.id } });
      }
      // a `set` request whose secret was deleted or replaced since: a new request below
    }
    const id = newId();
    const expiresAt = now + HANDOFF_TTL_MS;
    await db
      .insertInto('secret_requests')
      .values({ id, tenant_id: p.tenantId, user_id: p.userId, server_id: p.serverId, environment_id: p.environmentId, name: p.name, credential_key: p.credentialKey, client_name: p.clientName?.slice(0, 200) ?? null, status: 'pending', created_at: now, expires_at: expiresAt })
      .execute();
    this.d.audit.admin({ tenantId: p.tenantId, actorUserId: p.userId, action: 'secret_request.create', targetType: 'environment', targetId: p.environmentId, after: { name: p.name, requestId: id, client: p.clientName } });
    return { id, status: 'pending', name: p.name, ref, url: await this.secretUrl(id, p.tenantId), expiresAt, updatedAt: null };
  }

  /** The secret page: only the user who started the request sees it. */
  async secretRequest(tenantId: string, id: string, userId: string) {
    const r = await this.d.db.selectFrom('secret_requests').selectAll().where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
    if (!r) throw AppError.notFound('Secret request');
    if (r.user_id !== userId) throw new AppError('forbidden', 'This request was started by another account. Sign in as the user whose agent asked for it.', { extensions: { reason: 'other_user' } });
    const meta = await this.d.namedSecrets.meta(tenantId, 'environment', r.environment_id, r.name);
    const status: 'pending' | 'set' | 'expired' = meta && meta.updatedAt >= r.created_at ? 'set' : r.status === 'pending' && r.expires_at <= this.d.clock.now() ? 'expired' : r.status;
    return { row: r, status };
  }

  /** Seals a new key's token for the reveal page; returns the reveal id. */
  async sealToken(p: { tenantId: string; userId: string; apiKeyId: string; token: string; clientName: string | null }): Promise<{ id: string; url: string; expiresAt: number }> {
    const id = newId();
    const now = this.d.clock.now();
    const kekId = this.d.keyring.activeKekId;
    const sealed = pack(seal(hkdf(this.d.keyring.derivationKey(kekId), REVEAL_INFO), Buffer.from(p.token, 'utf8'), aad({ id, tenantId: p.tenantId, userId: p.userId, apiKeyId: p.apiKeyId })));
    const expiresAt = now + HANDOFF_TTL_MS;
    await this.d.db.insertInto('key_reveals').values({ id, tenant_id: p.tenantId, user_id: p.userId, api_key_id: p.apiKeyId, kek_id: kekId, sealed, client_name: p.clientName?.slice(0, 200) ?? null, created_at: now, expires_at: expiresAt }).execute();
    return { id, url: await this.revealUrl(id, p.tenantId), expiresAt };
  }

  async reveal(tenantId: string, id: string, userId: string, consume: boolean) {
    const r = await this.d.db.selectFrom('key_reveals').selectAll().where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
    if (!r) throw AppError.notFound('Key reveal');
    if (r.user_id !== userId) throw new AppError('forbidden', 'This key was created for another account. Sign in as the user whose agent created it.', { extensions: { reason: 'other_user' } });
    const status: 'available' | 'revealed' | 'expired' = r.revealed_at !== null ? 'revealed' : r.expires_at <= this.d.clock.now() ? 'expired' : 'available';
    if (!consume) return { row: r, status, token: null };
    if (status !== 'available' || !r.sealed) throw new AppError('conflict', status === 'revealed' ? 'This key was already shown once. Rotate it to get a new one.' : 'This link expired. Ask the agent to rotate the key.', { extensions: { reason: status } });
    // single use: the first reveal wins, and the sealed token is erased with it
    const claimed = await this.d.db.updateTable('key_reveals').set({ revealed_at: this.d.clock.now(), sealed: null }).where('tenant_id', '=', tenantId).where('id', '=', id).where('revealed_at', 'is', null).executeTakeFirst();
    if (Number(claimed.numUpdatedRows ?? 0) !== 1) throw new AppError('conflict', 'This key was already shown once.', { extensions: { reason: 'revealed' } });
    const token = open(hkdf(this.d.keyring.derivationKey(r.kek_id), REVEAL_INFO), unpack(r.sealed), aad({ id, tenantId, userId: r.user_id, apiKeyId: r.api_key_id })).toString('utf8');
    this.d.audit.admin({ tenantId, actorUserId: userId, action: 'key.reveal', targetType: 'keys', targetId: r.api_key_id, after: { revealId: id } });
    return { row: r, status: 'revealed' as const, token };
  }
}
