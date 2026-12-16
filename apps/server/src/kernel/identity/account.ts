import type { Kysely } from 'kysely';
import type { MainDB } from '../db/schema.js';

/** A member's account attributes for policies (Cedar `principal.role`, `principal.email_domain`). */
export interface Account {
  role?: 'owner' | 'admin' | 'viewer';
  emailDomain?: string;
}

/** The domain of an email address in lower case, or undefined when the address has none. */
export function emailDomainOf(email: string | null | undefined): string | undefined {
  if (!email) return undefined;
  const at = email.lastIndexOf('@');
  const d = at > 0 ? email.slice(at + 1).trim().toLowerCase() : '';
  return d && d.length <= 253 && /^[^\s@]+$/.test(d) ? d : undefined;
}

/**
 * A user's account in one organization (Cedar design §5.1, gateway-set): the role of the user's active membership
 * (none when the user is not an active member) and the domain of the account's email. Read when a principal is built
 * (authentication results are cached for 30 s, so a role change applies within that time).
 */
export async function accountOf(db: Kysely<MainDB>, tenantId: string, userId: string): Promise<Account> {
  const u = await db.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirst();
  const m = await db.selectFrom('memberships').select(['role', 'status']).where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst();
  const emailDomain = emailDomainOf(u?.email);
  return { ...(m && m.status === 'active' ? { role: m.role } : {}), ...(emailDomain ? { emailDomain } : {}) };
}
