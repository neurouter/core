import { afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { createDatabases, migrateAll, type Databases } from '../db/index.js';
import { accountOf, emailDomainOf } from './account.js';

describe('account attributes (principal.role, principal.email_domain)', () => {
  let dbs: Databases | null = null;
  afterAll(async () => {
    await dbs?.close();
  });

  it('the email domain in lower case; none without one', () => {
    expect(emailDomainOf('Ann@Example.COM')).toBe('example.com');
    expect(emailDomainOf('a@b@sub.example.org')).toBe('sub.example.org');
    for (const e of ['', null, undefined, 'no-at', '@', 'a@', 'a@ex ample.com']) expect(emailDomainOf(e)).toBeUndefined();
  });

  it('the role of an active membership in that organization only', async () => {
    dbs = createDatabases({ databaseUrl: 'sqlite::memory:' });
    await migrateAll(dbs, { embeddingDims: 384 });
    const db = dbs.main.db;
    const now = Date.now();
    await db.insertInto('users').values({ id: 'u1', tenant_id: DEFAULT_TENANT_ID, email: 'Ann@Example.com', created_at: now, updated_at: now }).execute();
    expect(await accountOf(db, DEFAULT_TENANT_ID, 'u1')).toEqual({ emailDomain: 'example.com' });
    await db.insertInto('memberships').values({ tenant_id: DEFAULT_TENANT_ID, user_id: 'u1', role: 'viewer', created_at: now, updated_at: now }).execute();
    expect(await accountOf(db, DEFAULT_TENANT_ID, 'u1')).toEqual({ role: 'viewer', emailDomain: 'example.com' });
    expect(await accountOf(db, 'another-tenant', 'u1')).toEqual({ emailDomain: 'example.com' });
    await db.updateTable('memberships').set({ status: 'disabled' }).where('tenant_id', '=', DEFAULT_TENANT_ID).where('user_id', '=', 'u1').execute();
    expect(await accountOf(db, DEFAULT_TENANT_ID, 'u1')).toEqual({ emailDomain: 'example.com' });
    expect(await accountOf(db, DEFAULT_TENANT_ID, 'nobody')).toEqual({});
  });
});
