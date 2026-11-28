/**
 * 0.4.0 staging F7: Members said "People in Default" (the tenant record's name) while the header said "P11 staging"
 * (the `orgName` setting). Every surface now reads one name: the `orgName` setting, else ORG_NAME on a single-tenant
 * install (the tenant record there is always "Default"), else the tenant record (multi-tenant).
 */
import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../fakes/app-context.js';

describe('organization display name (single-tenant)', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext({ ORG_NAME: 'Acme gateway' });
  });
  afterAll(async () => {
    await t?.close();
  });

  const names = async () => {
    const me = await t.json(t.admin, { method: 'GET', url: '/api/me' }, 200);
    const tenants = await t.json(t.admin, { method: 'GET', url: '/api/tenants' }, 200);
    const inv = await t.json(t.admin, { method: 'POST', url: '/api/members/invites', payload: { email: `x${Date.now()}@example.com`, role: 'viewer' } }, 201);
    const preview = await t.json(t.admin, { method: 'POST', url: '/api/invites/preview', payload: { token: (inv.url as string).split('#t=')[1] } }, 200);
    return { header: me.instance.name, tenant: me.tenant.name, switcher: tenants.items[0].name, invite: preview.tenant.name };
  };

  it('is ORG_NAME until the organization name is set, then the setting, on every surface', async () => {
    expect(await names()).toEqual({ header: 'Acme gateway', tenant: 'Acme gateway', switcher: 'Acme gateway', invite: 'Acme gateway' });
    await t.s.services.settings.set('orgName', 'P11 staging', t.admin.id, DEFAULT_TENANT_ID);
    expect(await names()).toEqual({ header: 'P11 staging', tenant: 'P11 staging', switcher: 'P11 staging', invite: 'P11 staging' });
  });
});
