import { DEFAULT_TENANT_ID } from '@neurouter/shared';
import { resolve } from 'node:path';
import type { InjectOptions, LightMyRequestResponse } from 'fastify';
import { startServer, type RunningServer } from '../../server.js';
import { SessionService } from '../../controlplane/auth/sessions.js';
import { newId } from '../../kernel/lib/ids.js';

export const REPO_ROOT = resolve(import.meta.dirname, '../../../../..');
export const PETSTORE = resolve(REPO_ROOT, 'examples/petstore/openapi.yaml');

export interface TestUser {
  id: string;
  email: string;
  cookie: string;
  csrf: string;
}

export interface TestContext {
  s: RunningServer;
  admin: TestUser;
  /** Creates a user (a member of the default tenant with that role) and a signed-in session; an existing user keeps its memberships. */
  user(email: string, role: 'owner' | 'admin' | 'viewer'): Promise<TestUser>;
  /** Injects with the user's cookie (+ CSRF on non-GET). `null` = anonymous. */
  as(u: TestUser | null, opts: InjectOptions): Promise<LightMyRequestResponse>;
  /** JSON body helper (throws with the payload on an unexpected status). */
  json<T = any>(u: TestUser | null, opts: InjectOptions, status?: number): Promise<T>;
  close(): Promise<void>;
}

/** Wraps an already running server (e.g. `bootServer()` from ./server.ts) with console session helpers. */
export async function consoleOn(s: RunningServer): Promise<TestContext> {
  return withHelpers(s);
}

/** In-process server (SQLite memory, embeddings off, executor off unless asked), no listening socket. */
export async function createTestContext(env: Record<string, string> = {}, services: NonNullable<Parameters<typeof startServer>[0]>['services'] = {}, extensions?: NonNullable<Parameters<typeof startServer>[0]>['extensions']): Promise<TestContext> {
  return withHelpers(await startServer({
    env: {
      NODE_ENV: 'test',
      PUBLIC_URL: 'http://console.test',
      DATABASE_URL: 'sqlite::memory:',
      EMBEDDINGS_ENABLED: 'false',
      NEUROUTER_EXECUTOR_MODE: 'off',
      LOG_LEVEL: 'error',
      NEUROUTER_LOCAL_LINK: 'true',
      // suites written against agent contract 1 keep it for the servers they create (contract-2 suites pass '2' or negotiate)
      NEUROUTER_NEW_SERVER_CONTRACT: '1',
      // run a whole suite under another policy engine: NEUROUTER_POLICY_ENGINE=cedar|shadow npm test
      ...(process.env.NEUROUTER_POLICY_ENGINE ? { NEUROUTER_POLICY_ENGINE: process.env.NEUROUTER_POLICY_ENGINE } : {}),
      ...env,
    },
    listen: false,
    jobs: false,
    services: { defaultMetrics: false, ...services },
    ...(extensions ? { extensions } : {}),
  }));
}

async function withHelpers(s: RunningServer): Promise<TestContext> {
  const sessions = new SessionService(s.services.dbs.main.db, s.services.clock, { cookieName: s.config.cookieNames.session, secure: false, ttlMs: 3_600_000, idleMs: 3_600_000 });
  const user = async (email: string, role: 'owner' | 'admin' | 'viewer'): Promise<TestUser> => {
    const db = s.services.dbs.main.db;
    let row = await db.selectFrom('users').select('id').where('email', '=', email).executeTakeFirst();
    if (!row) {
      const id = newId();
      const now = Date.now();
      await db.insertInto('users').values({ id, tenant_id: DEFAULT_TENANT_ID, email, name: email.split('@')[0]!, role: role === 'viewer' ? 'viewer' : 'admin', role_source: 'local', created_at: now, updated_at: now }).execute();
      await db.insertInto('memberships').values({ tenant_id: DEFAULT_TENANT_ID, user_id: id, role, role_source: 'local', status: 'active', invited_by: null, created_at: now, updated_at: now }).execute();
      row = { id };
    }
    const sess = await sessions.create(row.id);
    return { id: row.id, email, cookie: `${s.config.cookieNames.session}=${sess.token}`, csrf: sess.csrfToken };
  };
  // the install's operator: the default tenant's owner (OSS: the bootstrap admin)
  const admin = await user('admin@test.dev', 'owner');
  const as = (u: TestUser | null, opts: InjectOptions) =>
    s.app.inject({ ...opts, headers: { ...(opts.headers ?? {}), ...(u ? { cookie: u.cookie, ...(opts.method && opts.method !== 'GET' ? { 'x-csrf-token': u.csrf } : {}) } : {}) } });
  const json = async (u: TestUser | null, opts: InjectOptions, status?: number) => {
    const r = await as(u, opts);
    if (status !== undefined && r.statusCode !== status) throw new Error(`${opts.method ?? 'GET'} ${opts.url} → ${r.statusCode} (expected ${status}): ${r.body.slice(0, 2000)}`);
    return r.body ? JSON.parse(r.body) : null;
  };
  return { s, admin, user, as, json, close: () => s.close() };
}

/** Imports the petstore example through the API (as admin); returns the ServerDetail. */
export async function importPetstore(t: TestContext, slug = 'petstore'): Promise<any> {
  const { readFile } = await import('node:fs/promises');
  const content = await readFile(PETSTORE, 'utf8');
  const out = await t.json(t.admin, { method: 'POST', url: '/api/servers', payload: { slug, name: 'Petstore', source: { content } } }, 202);
  await t.s.services.jobs.idle();
  return out.server;
}
