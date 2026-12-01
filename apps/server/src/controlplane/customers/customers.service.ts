import type { Kysely } from 'kysely';
import type { AuditRecorder } from '../../kernel/audit/recorder.js';
import type { MainDB } from '../../kernel/db/schema.js';
import type { Clock } from '../../kernel/lib/clock.js';
import { AppError } from '../../kernel/lib/errors.js';
import { newId } from '../../kernel/lib/ids.js';

/** A customer of an environment open to customers (no Neurouter account). */
export interface CustomerRow {
  id: string;
  userId: string;
  /** The name they signed in with. */
  label: string;
  status: 'active' | 'blocked';
  createdAt: number;
  lastSignInAt: number;
  /** Last MCP call (any of their connections), null when never used. */
  lastUsedAt: number | null;
  /** Active MCP connections (OAuth grants). */
  connections: number;
}

/** A customer the organization blocked: sign-in is refused until unblocked. */
export class CustomerBlocked extends Error {
  constructor() {
    super('Your access to this service was turned off by its owner.');
    this.name = 'CustomerBlocked';
  }
}

/**
 * The API subject a customer is keyed by: the JWT `sub` of the API's own token when it has one (stable across
 * renamed logins), else the sign-in name as typed (case-insensitive).
 */
export function customerSubject(accessToken: string, username: string): string {
  const parts = accessToken.split('.');
  if (parts.length === 3) {
    try {
      const sub = (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: unknown }).sub;
      if ((typeof sub === 'string' && sub) || typeof sub === 'number') return `sub:${String(sub).slice(0, 256)}`;
    } catch {
      /* not a JWT */
    }
  }
  return `name:${username.trim().toLowerCase().slice(0, 256)}`;
}

/**
 * Customers (customer access): each is a `users` row without a membership, so it can never open the console,
 * and one `customer_identities` row per (tenant, environment, subject). Their MCP grants and upstream tokens
 * are ordinary per-user rows; signing a customer out revokes both.
 */
export class CustomersService {
  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly clock: Clock,
    private readonly audit: AuditRecorder,
  ) {}

  /** Finds or creates the customer for this sign-in. Throws {@link CustomerBlocked} for a blocked one. */
  async signIn(tenantId: string, environmentId: string, subject: string, label: string): Promise<{ userId: string; created: boolean }> {
    const now = this.clock.now();
    const name = label.trim().slice(0, 200) || 'Customer';
    const found = await this.db
      .selectFrom('customer_identities as ci')
      .innerJoin('users as u', 'u.id', 'ci.user_id')
      .select(['ci.id', 'ci.user_id', 'u.status'])
      .where('ci.tenant_id', '=', tenantId)
      .where('ci.environment_id', '=', environmentId)
      .where('ci.subject', '=', subject)
      .executeTakeFirst();
    if (found) {
      if (found.status !== 'active') throw new CustomerBlocked();
      await this.db.updateTable('customer_identities').set({ label: name, last_sign_in_at: now }).where('id', '=', found.id).where('tenant_id', '=', tenantId).execute();
      await this.db.updateTable('users').set({ name, last_login_at: now, updated_at: now }).where('id', '=', found.user_id).execute();
      return { userId: found.user_id, created: false };
    }
    const userId = newId();
    await this.db.transaction().execute(async (trx) => {
      // a reserved, undeliverable address: customers never sign in to the console (no membership, no identity)
      await trx.insertInto('users').values({ id: userId, tenant_id: tenantId, email: `customer.${userId}@customers.invalid`, name, role: 'viewer', role_source: 'local', status: 'active', last_login_at: now, created_at: now, updated_at: now, oidc_issuer: null, oidc_subject: null, avatar_url: null }).execute();
      await trx.insertInto('customer_identities').values({ id: newId(), tenant_id: tenantId, environment_id: environmentId, user_id: userId, subject, label: name, created_at: now, last_sign_in_at: now }).execute();
    });
    this.audit.auth({ tenantId, userId, action: 'customer.created', reason: `environment ${environmentId}` });
    return { userId, created: true };
  }

  /** Whether this user is a customer of the environment (and not blocked). */
  async isActiveCustomer(tenantId: string, environmentId: string, userId: string): Promise<boolean> {
    const r = await this.db
      .selectFrom('customer_identities as ci')
      .innerJoin('users as u', 'u.id', 'ci.user_id')
      .select('u.status')
      .where('ci.tenant_id', '=', tenantId)
      .where('ci.environment_id', '=', environmentId)
      .where('ci.user_id', '=', userId)
      .executeTakeFirst();
    return r?.status === 'active';
  }

  async list(tenantId: string, environmentId: string): Promise<CustomerRow[]> {
    const now = this.clock.now();
    const rows = await this.db
      .selectFrom('customer_identities as ci')
      .innerJoin('users as u', 'u.id', 'ci.user_id')
      .select(['ci.id', 'ci.user_id', 'ci.label', 'ci.created_at', 'ci.last_sign_in_at', 'u.status'])
      .where('ci.tenant_id', '=', tenantId)
      .where('ci.environment_id', '=', environmentId)
      .orderBy('ci.last_sign_in_at', 'desc')
      .limit(1000)
      .execute();
    if (!rows.length) return [];
    const usage = await this.db
      .selectFrom('oauth_tokens')
      .select((eb) => ['user_id', eb.fn.max('last_used_at').as('last_used'), eb.fn.count<number>('family_id').distinct().as('families')])
      .where('tenant_id', '=', tenantId)
      .where('environment_id', '=', environmentId)
      .where('kind', '=', 'refresh')
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .where(
        'user_id',
        'in',
        rows.map((r) => r.user_id),
      )
      .groupBy('user_id')
      .execute();
    const used = await this.db
      .selectFrom('oauth_tokens')
      .select((eb) => ['user_id', eb.fn.max('last_used_at').as('last_used')])
      .where('tenant_id', '=', tenantId)
      .where('environment_id', '=', environmentId)
      .where(
        'user_id',
        'in',
        rows.map((r) => r.user_id),
      )
      .groupBy('user_id')
      .execute();
    const conns = new Map(usage.map((u) => [u.user_id, Number(u.families)]));
    const last = new Map(used.map((u) => [u.user_id, u.last_used === null ? null : Number(u.last_used)]));
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      label: r.label,
      status: r.status === 'active' ? 'active' : 'blocked',
      createdAt: Number(r.created_at),
      lastSignInAt: Number(r.last_sign_in_at),
      lastUsedAt: last.get(r.user_id) ?? null,
      connections: conns.get(r.user_id) ?? 0,
    }));
  }

  private async find(tenantId: string, environmentId: string, customerId: string) {
    const r = await this.db.selectFrom('customer_identities').select(['id', 'user_id']).where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('id', '=', customerId).executeTakeFirst();
    if (!r) throw AppError.notFound('Customer');
    return r;
  }

  /** Ends every MCP connection of the customer and forgets their API sign-in (they can connect again). */
  async signOut(tenantId: string, environmentId: string, customerId: string, actorId: string | null): Promise<void> {
    const c = await this.find(tenantId, environmentId, customerId);
    const now = this.clock.now();
    await this.db.updateTable('oauth_tokens').set({ revoked_at: now }).where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', c.user_id).where('revoked_at', 'is', null).execute();
    await this.db.deleteFrom('upstream_tokens').where('tenant_id', '=', tenantId).where('environment_id', '=', environmentId).where('user_id', '=', c.user_id).execute();
    this.audit.auth({ tenantId, userId: actorId, action: 'customer.sign_out', reason: `customer ${c.id} environment ${environmentId}` });
  }

  /** Blocks (signs out and refuses sign-in) or unblocks a customer. */
  async setBlocked(tenantId: string, environmentId: string, customerId: string, blocked: boolean, actorId: string | null): Promise<void> {
    const c = await this.find(tenantId, environmentId, customerId);
    if (blocked) await this.signOut(tenantId, environmentId, customerId, actorId);
    await this.db
      .updateTable('users')
      .set({ status: blocked ? 'disabled' : 'active', updated_at: this.clock.now() })
      .where('id', '=', c.user_id)
      .execute();
    this.audit.auth({ tenantId, userId: actorId, action: blocked ? 'customer.block' : 'customer.unblock', reason: `customer ${c.id} environment ${environmentId}` });
  }
}
