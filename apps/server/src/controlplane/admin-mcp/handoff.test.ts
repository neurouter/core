import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { bootServer } from '../../test/fakes/server.js';
import { newId } from '../../kernel/lib/ids.js';
import { HANDOFF_TTL_MS } from './handoff.js';

/** The key reveal hand-off (docs/admin-mcp.md): the token is sealed at rest, bound to its row, shown once, to its user only. */
describe('key reveal sealing', () => {
  let s: RunningServer;
  const user = newId();
  const other = newId();
  const keyId = newId();
  const TOKEN = `nrk_live_${'z'.repeat(40)}`;

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_ADMIN_MCP: 'on', NEUROUTER_CONFIG: '', NEUROUTER_EXECUTOR_MODE: 'off' });
  }, 60_000);
  afterAll(async () => s?.close());

  const row = (id: string) => s.services.dbs.main.db.selectFrom('key_reveals').selectAll().where('tenant_id', '=', DEFAULT_TENANT_ID).where('id', '=', id).executeTakeFirstOrThrow();

  it('stores no plaintext, opens once for its user, then erases the sealed bytes', async () => {
    const h = s.services.handoffs;
    const r = await h.sealToken({ tenantId: DEFAULT_TENANT_ID, userId: user, apiKeyId: keyId, token: TOKEN, clientName: 'agent' });
    expect(r.url).toBe(`${s.url}/agent/reveal/${r.id}`);
    expect(r.expiresAt - Date.now()).toBeLessThanOrEqual(HANDOFF_TTL_MS);
    const stored = await row(r.id);
    expect(Buffer.from(stored.sealed!).toString('latin1')).not.toContain(TOKEN.slice(9));
    await expect(h.reveal(DEFAULT_TENANT_ID, r.id, other, true)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await h.reveal(DEFAULT_TENANT_ID, r.id, user, false)).status).toBe('available');
    // a concurrent second reveal loses
    const [a, b] = await Promise.allSettled([h.reveal(DEFAULT_TENANT_ID, r.id, user, true), h.reveal(DEFAULT_TENANT_ID, r.id, user, true)]);
    const ok = [a, b].filter((x) => x.status === 'fulfilled') as PromiseFulfilledResult<{ token: string }>[];
    expect(ok).toHaveLength(1);
    expect(ok[0]!.value.token).toBe(TOKEN);
    expect((await row(r.id)).sealed).toBeNull();
    await expect(h.reveal(DEFAULT_TENANT_ID, r.id, user, true)).rejects.toMatchObject({ code: 'conflict' });
    await expect(h.reveal(B_TENANT, r.id, user, false)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('sealed bytes moved to another row or key do not open', async () => {
    const h = s.services.handoffs;
    const a = await h.sealToken({ tenantId: DEFAULT_TENANT_ID, userId: user, apiKeyId: keyId, token: TOKEN, clientName: null });
    const b = await h.sealToken({ tenantId: DEFAULT_TENANT_ID, userId: user, apiKeyId: newId(), token: 'nrk_live_other', clientName: null });
    const db = s.services.dbs.main.db;
    await db.updateTable('key_reveals').set({ sealed: (await row(a.id)).sealed }).where('tenant_id', '=', DEFAULT_TENANT_ID).where('id', '=', b.id).execute();
    await expect(h.reveal(DEFAULT_TENANT_ID, b.id, user, true)).rejects.toThrow();
  });

  it('expires after the hand-off window', async () => {
    const h = s.services.handoffs;
    const r = await h.sealToken({ tenantId: DEFAULT_TENANT_ID, userId: user, apiKeyId: keyId, token: TOKEN, clientName: null });
    await s.services.dbs.main.db.updateTable('key_reveals').set({ expires_at: Date.now() - 1 }).where('tenant_id', '=', DEFAULT_TENANT_ID).where('id', '=', r.id).execute();
    expect((await h.reveal(DEFAULT_TENANT_ID, r.id, user, false)).status).toBe('expired');
    await expect(h.reveal(DEFAULT_TENANT_ID, r.id, user, true)).rejects.toMatchObject({ code: 'conflict' });
    // an expired link's sealed token does not stay in the database: housekeeping erases it (the row stays, for the page)
    expect((await row(r.id)).sealed).not.toBeNull();
    const out = await h.cleanup();
    expect(out.erased).toBeGreaterThanOrEqual(1);
    expect((await row(r.id)).sealed).toBeNull();
    expect((await h.reveal(DEFAULT_TENANT_ID, r.id, user, false)).status).toBe('expired');
  });
});

const B_TENANT = '00000000-0000-7000-8000-0000000000b9';
