import { describe, expect, it } from 'vitest';
import { graphqlProbeVerdict, operationProbeVerdict, probeVerdict } from './probe.js';

const U = 'https://api.example.test/v1/customers';

describe('Test connection verdicts (0.5.2)', () => {
  it('a real read operation: 2xx/3xx/401/403 and other 4xx are reachable; 404 and 5xx fail', () => {
    for (const s of [200, 204, 302, 400, 401, 403, 405, 422, 429]) expect(operationProbeVerdict(U, s, 'GetCustomers'), String(s)).toMatchObject({ ok: true, outcome: 'ok' });
    for (const s of [404, 500, 502, 503]) expect(operationProbeVerdict(U, s, 'GetCustomers'), String(s)).toMatchObject({ ok: false, outcome: 'fail' });
    expect(operationProbeVerdict(U, 401, 'GetCustomers').detail).toMatch(/^GET https:\/\/api\.example\.test\/v1\/customers \(GetCustomers\) answered 401: the API is reachable and asks for a credential/);
    expect(operationProbeVerdict(U, 404, 'GetCustomers').detail).toMatch(/GetCustomers is in the spec but not at that URL\. Check the base URL/);
    // a base URL that repeats the first segment of the spec's paths (official Stripe spec + base .../v1)
    const doubled = operationProbeVerdict('https://api.stripe.com/v1/v1/files', 404, 'GetFiles', { baseUrl: 'https://api.stripe.com/v1/', pathTemplate: '/v1/files' });
    expect(doubled).toMatchObject({ ok: false, outcome: 'fail' });
    expect(doubled.detail).toContain("the spec's paths already start with /v1, so the base URL should not end with it. Try https://api.stripe.com.");
    expect(operationProbeVerdict('https://x.test/api/v3/store/inventory', 404, 'getInventory', { baseUrl: 'https://x.test/api/v3', pathTemplate: '/store/inventory' }).detail).toContain('Check the base URL');
  });

  it('the base URL (no operation to try): 404 is a warning that says what was probed; 5xx and other 4xx fail', () => {
    for (const s of [200, 204, 301, 401, 403, 405]) expect(probeVerdict('https://x.test/api', s), String(s)).toMatchObject({ ok: true, outcome: 'ok' });
    expect(probeVerdict('https://x.test/api', 404)).toMatchObject({ ok: true, outcome: 'warning' });
    expect(probeVerdict('https://x.test/api', 404).detail).toMatch(/^HEAD https:\/\/x\.test\/api answered 404: reachable; the base path itself answers 404/);
    for (const s of [400, 410, 500, 502]) expect(probeVerdict('https://x.test/api', s), String(s)).toMatchObject({ ok: false, outcome: 'fail' });
  });

  it('GraphQL is unchanged: 404/405 fail, 401/403 reachable', () => {
    expect(graphqlProbeVerdict('https://x.test/graphql', 200)).toMatchObject({ ok: true, outcome: 'ok' });
    expect(graphqlProbeVerdict('https://x.test/graphql', 401)).toMatchObject({ ok: true, outcome: 'ok' });
    for (const s of [404, 405, 500]) expect(graphqlProbeVerdict('https://x.test/graphql', s)).toMatchObject({ ok: false, outcome: 'fail' });
  });
});
