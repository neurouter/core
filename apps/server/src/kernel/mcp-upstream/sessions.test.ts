import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Databases } from '../db/index.js';
import { EnvelopeService } from '../secrets/envelope.service.js';
import { EnvKeyring } from '../secrets/keyring.js';
import { FakeClock } from '../../test/fakes/context.js';
import { createTestDatabases } from '../../test/fakes/test-db.js';
import { conversationKeyOf, McpSessionStore, SESSION_IDLE_MS, type SessionKey } from './sessions.js';

const T = DEFAULT_TENANT_ID;

describe('legacy upstream MCP sessions', () => {
  let dbs: Databases;
  let clock: FakeClock;
  let envelope: EnvelopeService;
  const key = (o: Partial<SessionKey> = {}): SessionKey => ({ tenantId: T, environmentId: 'e1', ownerKey: 'user:u1', conversationKey: conversationKeyOf('session:abc'), ...o });

  beforeEach(async () => {
    dbs = await createTestDatabases();
    clock = new FakeClock(Date.now());
    const db = dbs.main.db;
    const now = clock.now();
    await db.insertInto('servers').values({ id: 's1', tenant_id: T, slug: 'tracker', name: 'Tracker', kind: 'mcp', created_at: now, updated_at: now }).execute();
    await db.insertInto('environments').values({ id: 'e1', tenant_id: T, server_id: 's1', slug: 'dev', name: 'Dev', kind: 'dev', base_url: 'https://mcp.example.test/mcp', created_at: now, updated_at: now }).execute();
    envelope = new EnvelopeService(db, new EnvKeyring(new Map([['k1', randomBytes(32)]]), 'k1'), clock);
  });
  afterEach(async () => {
    await dbs.close();
  });

  it('stored sealed, per (environment, owner, conversation); another replica reads it', async () => {
    const a = new McpSessionStore(dbs.main.db, envelope, () => clock.now());
    await a.put(key(), { id: 'sess-secret-1', protocolVersion: '2025-11-25', capabilities: {} });
    const row = await dbs.main.db.selectFrom('upstream_mcp_sessions').selectAll().executeTakeFirstOrThrow();
    expect(Buffer.from(row.session_ciphertext).toString()).not.toContain('sess-secret-1');
    const b = new McpSessionStore(dbs.main.db, envelope, () => clock.now());
    expect((await b.get(key()))?.id).toBe('sess-secret-1');
    expect(await b.get(key({ ownerKey: 'user:u2' }))).toBeNull();
    expect(await b.get(key({ ownerKey: 'shared' }))).toBeNull();
    expect(await b.get(key({ conversationKey: conversationKeyOf('session:other') }))).toBeNull();
    expect(await b.get(key({ tenantId: 'other-tenant' }))).toBeNull();
  });

  it('a row moved to another owner cannot be opened (bound by associated data)', async () => {
    const a = new McpSessionStore(dbs.main.db, envelope, () => clock.now());
    await a.put(key(), { id: 'sess-u1', protocolVersion: '2025-06-18', capabilities: {} });
    await dbs.main.db.updateTable('upstream_mcp_sessions').set({ owner_key: 'user:u2' }).execute();
    const b = new McpSessionStore(dbs.main.db, envelope, () => clock.now());
    expect(await b.get(key({ ownerKey: 'user:u2' }))).toBeNull();
  });

  it('expires after the idle time; deleteOwner removes one owner’s sessions', async () => {
    const a = new McpSessionStore(dbs.main.db, envelope, () => clock.now());
    await a.put(key(), { id: 's1', protocolVersion: '2025-11-25', capabilities: {} });
    await a.put(key({ ownerKey: 'user:u2' }), { id: 's2', protocolVersion: '2025-11-25', capabilities: {} });
    expect(await a.deleteOwner(T, 'e1', 'user:u2')).toBe(1);
    const b = new McpSessionStore(dbs.main.db, envelope, () => clock.now());
    expect(await b.get(key({ ownerKey: 'user:u2' }))).toBeNull();
    clock.advance(SESSION_IDLE_MS + 1);
    expect(await b.get(key())).toBeNull();
    expect((await b.expired()).map((x) => x.session.id)).toEqual(['s1']);
  });

  it('conversation keys are hashed (no raw task or session ids at rest)', () => {
    expect(conversationKeyOf('session:abc')).not.toContain('abc');
    expect(conversationKeyOf('session:abc')).toBe(conversationKeyOf('session:abc'));
  });
});
