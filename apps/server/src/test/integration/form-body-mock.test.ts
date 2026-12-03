import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const SPEC = resolve(import.meta.dirname, '../fixtures/stripe-form.openapi.json');
type Env = Record<string, any>;

/** Form-encoded writes through the whole tool pipeline against the in-process mock (Stripe operations). */
describe('form bodies against the mock (Stripe)', () => {
  let s: RunningServer;
  let c: ReturnType<typeof rawMcp>;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nr-form-'));
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      `version: 1
servers:
  - slug: stripe
    name: Stripe
    spec: { path: ${SPEC} }
    exposure: { contract: 2 }
    environments:
      - { slug: mock, kind: dev, baseUrl: "mock:", writes: { enabled: true } }
`,
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml') });
    c = rawMcp(`${s.url}/mcp/stripe/mock`, await keyFor(s, 'stripe', 'mock', ['tools:read', 'tools:write']), { headers: { 'x-neurouter-contract': '2' } });
    await c.initialize();
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  const call = async (name: string, args: Record<string, unknown>): Promise<Env> => assertEnvelope((await c.call(name, args)).result, name);

  it('nested objects and arrays reach the mock as objects and arrays, and read back the same', async () => {
    const created = await call('post_customers', { body: { email: 'a@example.com', metadata: { order_id: '6735' }, preferred_locales: ['fi', 'en'], address: { city: 'Helsinki' } } });
    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    expect(created.data).toMatchObject({ email: 'a@example.com', metadata: { order_id: '6735' }, preferred_locales: ['fi', 'en'], address: { city: 'Helsinki' } });
    const got = await call('get_customers_customer', { customer: created.data.id });
    expect(got.data).toMatchObject({ id: created.data.id, metadata: { order_id: '6735' }, preferred_locales: ['fi', 'en'] });
  });
});
