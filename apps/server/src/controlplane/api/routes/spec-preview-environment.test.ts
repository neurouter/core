import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from '../../../test/fakes/app-context.js';

const openapi = (servers: string) => `openapi: 3.1.0
info: { title: Hint API, version: '1' }
${servers}
paths:
  /things:
    get:
      operationId: listThings
      responses: { '200': { description: ok } }
`;

describe('spec preview: OpenAPI servers[0].url as the environment hint', () => {
  let t: TestContext;
  beforeAll(async () => {
    t = await createTestContext();
  }, 60_000);
  afterAll(async () => t?.close());

  const hintOf = async (content: string) => {
    const acc = await t.json(t.admin, { method: 'POST', url: '/api/spec-previews', payload: { source: { content } } }, 202);
    const p = await t.json(t.admin, { url: `/api/spec-previews/${acc.previewId}` }, 200);
    expect(p.status).toBe('ready');
    return p.environmentHint;
  };

  it('an absolute servers[0].url becomes the suggested base URL (no credential, no GraphQL path)', async () => {
    expect(await hintOf(openapi('servers:\n  - url: https://api.hint.test/v1/\n  - url: https://sandbox.hint.test/v1'))).toEqual({ source: 'openapi_servers', baseUrl: 'https://api.hint.test/v1', endpointPath: null, auth: null });
  });

  it.each([
    ['http basic', "components: { securitySchemes: { sid_token: { type: http, scheme: basic } } }\nsecurity: [{ sid_token: [] }]", { type: 'basic', headerName: 'Authorization', secretRef: null }],
    ['http bearer before an OAuth flow', "components: { securitySchemes: { oauth2: { type: oauth2, flows: { authorizationCode: { authorizationUrl: 'https://hint.test/a', tokenUrl: 'https://hint.test/t', scopes: {} } } }, pat: { type: http, scheme: bearer } } }\nsecurity: [{ oauth2: [] }, { pat: [] }]", { type: 'bearer', headerName: 'Authorization', secretRef: null }],
    ['an apiKey header', "components: { securitySchemes: { key: { type: apiKey, in: header, name: X-Api-Key } } }\nsecurity: [{ key: [] }]", { type: 'header', headerName: 'X-Api-Key', secretRef: null }],
    ['an apiKey query parameter', "components: { securitySchemes: { key: { type: apiKey, in: query, name: api_key } } }\nsecurity: [{ key: [] }]", { type: 'query', headerName: 'api_key', secretRef: null }],
    ['a declared scheme without requirements', "components: { securitySchemes: { pat: { type: http, scheme: bearer } } }", { type: 'bearer', headerName: 'Authorization', secretRef: null }],
    ['only a cookie scheme', "components: { securitySchemes: { c: { type: apiKey, in: cookie, name: sid } } }\nsecurity: [{ c: [] }]", null],
  ])('the security scheme gives the credential type (P1b-14): %s', async (_name, security, auth) => {
    expect(await hintOf(`${openapi('servers:\n  - url: https://api.hint.test')}${security}\n`)).toEqual({ source: 'openapi_servers', baseUrl: 'https://api.hint.test', endpointPath: null, auth });
  });

  it.each([
    ['no servers', ''],
    ['a relative URL', 'servers:\n  - url: /api/v3'],
    ['a templated URL', 'servers:\n  - url: https://{region}.hint.test/v1\n    variables: { region: { default: eu } }'],
    ['a non-http URL', 'servers:\n  - url: ftp://files.hint.test'],
  ])('%s → no hint', async (_name, servers) => {
    expect(await hintOf(openapi(servers))).toBeNull();
  });
});
