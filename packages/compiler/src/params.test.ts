import { describe, expect, it } from 'vitest';
import type { HttpBinding } from '@neurouter/shared';
import { compileText, NOTES_SPEC, spec31 } from './test/fixtures.js';

const ok = { '200': { description: 'ok' } };

describe('parameters and bodies', () => {
  it('spreads small object bodies and drops readOnly inputs / writeOnly outputs', async () => {
    const r = await compileText(NOTES_SPEC);
    const create = r.tools.find((t) => t.name === 'create_note')!;
    const props = create.inputSchema.properties as Record<string, unknown>;
    expect(Object.keys(props)).toEqual(['project', 'title', 'body', 'state']);
    expect(create.inputSchema.required).toEqual(['project', 'title']);
    expect(create.inputSchema.additionalProperties).toBe(false);
    expect((create.binding as HttpBinding).body).toEqual({ arg: null, contentType: 'application/json', spread: true, properties: ['id', 'title', 'body', 'state'].filter((p) => p !== 'id') });
    const out = create.outputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(out.properties)).not.toContain('secret');
    expect(Object.keys(out.properties)).toContain('id');
  });

  it('keeps a single body arg when spreading would clash or exceed 20 props', async () => {
    const big = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, { type: 'string' }]));
    const r = await compileText(
      spec31({
        '/a/{id}': { post: { operationId: 'clash', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } }, responses: ok } },
        '/b': { post: { operationId: 'big', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: big } } } }, responses: ok } },
        '/c': { post: { operationId: 'arr', requestBody: { content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } } }, responses: ok } },
      }),
    );
    expect((r.tools[0]!.binding as HttpBinding).body).toMatchObject({ arg: 'body', spread: false });
    expect(r.tools[0]!.inputSchema.required).toEqual(['id', 'body']);
    expect((r.tools[1]!.binding as HttpBinding).body).toMatchObject({ arg: 'body', spread: false });
    expect((r.tools[2]!.binding as HttpBinding).body).toMatchObject({ arg: 'body', spread: false });
  });

  it('prefixes colliding parameter names with their location and snake_cases names', async () => {
    const r = await compileText(
      spec31({
        '/x/{id}': {
          get: {
            operationId: 'x',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
              { name: 'id', in: 'query', schema: { type: 'string' } },
              { name: 'pageSize', in: 'query', schema: { type: 'integer' } },
            ],
            responses: ok,
          },
        },
      }),
    );
    expect((r.tools[0]!.binding as HttpBinding).params.map((p) => [p.arg, p.in, p.name])).toEqual([
      ['path_id', 'path', 'id'],
      ['query_id', 'query', 'id'],
      ['page_size', 'query', 'pageSize'],
    ]);
  });

  it('strips credential parameters (Authorization, Cookie, apiKey scheme names)', async () => {
    const r = await compileText(
      spec31(
        {
          '/x': {
            get: {
              operationId: 'x',
              parameters: [
                { name: 'Authorization', in: 'header', schema: { type: 'string' } },
                { name: 'X-Api-Key', in: 'header', schema: { type: 'string' } },
                { name: 'X-Trace', in: 'header', schema: { type: 'string' } },
              ],
              responses: ok,
            },
          },
        },
        { securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'X-Api-Key' } } },
      ),
    );
    expect(Object.keys(r.tools[0]!.inputSchema.properties as object)).toEqual(['x_trace']);
    expect(r.diagnostics.filter((d) => d.code === 'auth_param_stripped')).toHaveLength(2);
  });

  it('strips credentials by name (access_token, oauth_token, X-API-Key) and token/key only with credential evidence', async () => {
    const str = { type: 'string' };
    const r = await compileText(
      spec31(
        {
          '/chat.postMessage': {
            post: {
              operationId: 'chat_post_message',
              parameters: [
                { name: 'token', in: 'header', required: true, description: 'Authentication token. Requires scope: `chat:write`', schema: str },
                { name: 'oauth_token', in: 'query', schema: str },
                { name: 'access_token', in: 'query', schema: str },
                { name: 'X-API-Key', in: 'header', schema: str },
                { name: 'key', in: 'query', description: 'API key. Your API key identifies your project.', schema: str },
              ],
              responses: ok,
            },
          },
          '/caches': { get: { operationId: 'caches', parameters: [{ name: 'key', in: 'query', description: 'A key for identifying the cache.', schema: str }], responses: ok } },
          '/packages/{token}/restore': {
            post: {
              operationId: 'restore',
              parameters: [
                { name: 'token', in: 'path', required: true, description: 'Authentication token', schema: str },
                { name: 'token', in: 'query', description: 'package token', schema: str },
              ],
              responses: ok,
            },
          },
          '/verify': { get: { operationId: 'verify', parameters: [{ name: 'token', in: 'query', schema: str }], responses: ok } },
        },
        { securitySchemes: { slackAuth: { type: 'oauth2', flows: { authorizationCode: { authorizationUrl: 'https://x.test/a', tokenUrl: 'https://x.test/t', scopes: {} } } } } },
      ),
    );
    const args = (name: string) => (r.tools.find((t) => t.name === name)!.binding as HttpBinding).params.map((p) => `${p.in}:${p.name}`);
    expect(args('chat_post_message')).toEqual([]);
    expect(r.tools[0]!.inputSchema.required).toBeUndefined();
    expect(args('caches')).toEqual(['query:key']);
    expect(args('restore')).toEqual(['path:token', 'query:token']);
    expect(args('verify')).toEqual(['query:token']);
    const msgs = r.diagnostics.filter((d) => d.code === 'auth_param_stripped').map((d) => d.message);
    expect(msgs).toHaveLength(5);
    expect(msgs[0]).toBe('header parameter "token" is a credential by its name and description; the gateway sets credentials from the environment\'s auth, so it is not a tool argument (1 operation(s): POST /chat.postMessage)');
    expect(msgs[1]).toContain('query parameter "oauth_token" is a credential by its name;');
  });

  it('strips token/key when a security scheme description names it, and counts operations in one diagnostic', async () => {
    const get = (id: string) => ({ get: { operationId: id, parameters: [{ name: 'key', in: 'query', schema: { type: 'string' } }, { name: 'q', in: 'query', schema: { type: 'string' } }], responses: ok } });
    const r = await compileText(spec31({ '/a': get('a'), '/b': get('b') }, { securitySchemes: { oauth: { type: 'oauth2', description: 'Or send an API key in the `key` query parameter.', flows: {} } } }));
    expect(r.tools.map((t) => (t.binding as HttpBinding).params.map((p) => p.name))).toEqual([['q'], ['q']]);
    const d = r.diagnostics.filter((x) => x.code === 'auth_param_stripped');
    expect(d).toHaveLength(1);
    expect(d[0]!.message).toContain('(2 operation(s): GET /a, GET /b)');
  });

  it('strips credential fields of a form body (Swagger formData), keeping the body when no field is left', async () => {
    const form = (props: Record<string, unknown>, req: string[]) => ({ required: true, content: { 'application/x-www-form-urlencoded': { schema: { type: 'object', properties: props, required: req } } } });
    const token = { type: 'string', description: 'Authentication token. Requires scope: `chat:write`' };
    const r = await compileText(
      spec31({
        '/chat.delete': { post: { operationId: 'chat_delete', requestBody: form({ token, channel: { type: 'string' }, ts: { type: 'string' } }, ['token', 'channel']), responses: ok } },
        '/auth.test': { post: { operationId: 'auth_test', requestBody: form({ token }, ['token']), responses: ok } },
        '/notes': { post: { operationId: 'notes', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { token, text: { type: 'string' } } } } } }, responses: ok } },
      }),
    );
    const [del, test, notes] = r.tools;
    expect(Object.keys(del!.inputSchema.properties as object)).toEqual(['channel', 'ts']);
    expect(del!.inputSchema.required).toEqual(['channel']);
    expect((del!.binding as HttpBinding).body).toEqual({ arg: null, contentType: 'application/x-www-form-urlencoded', spread: true, properties: ['channel', 'ts'] });
    expect(test!.inputSchema.properties).toEqual({});
    expect((test!.binding as HttpBinding).body).toEqual({ arg: null, contentType: 'application/x-www-form-urlencoded', spread: true, properties: [] });
    // JSON bodies are data: left alone
    expect(Object.keys(notes!.inputSchema.properties as object)).toEqual(['token', 'text']);
    expect(r.diagnostics.filter((d) => d.code === 'auth_param_stripped').map((d) => d.message)).toEqual([
      'form field "token" is a credential by its name and description; the gateway sets credentials from the environment\'s auth, so it is not a tool argument (2 operation(s): POST /chat.delete, POST /auth.test)',
    ]);
  });

  it('takes the output schema from */* or application/* when JSON is not declared, and prefers JSON', async () => {
    const obj = (p: string) => ({ type: 'object', properties: { [p]: { type: 'string' } } });
    const res = (content: Record<string, unknown>) => ({ get: { operationId: Object.keys(content).join('_').replace(/\W+/g, '_') || 'none', responses: { '200': { description: 'ok', content } } } });
    const r = await compileText(
      spec31({
        '/a': res({ '*/*': { schema: obj('star') } }),
        '/b': res({ 'application/xml': { schema: obj('xml') }, 'application/*': { schema: obj('app') } }),
        '/c': res({ '*/*': { schema: obj('star') }, 'application/json;charset=UTF-8': { schema: obj('json') } }),
        '/d': res({ '*/*': {}, 'text/csv': { schema: { type: 'string' } } }),
        '/e': res({ 'application/xml': { schema: obj('xml') } }),
        '/f': res({ 'application/vnd.api+json': { schema: obj('vnd') }, '*/*': { schema: obj('star') } }),
      }),
    );
    const out = r.tools.map((t) => [(t.binding as HttpBinding).responseContentType, Object.keys((t.outputSchema as { properties?: object } | undefined)?.properties ?? {})]);
    expect(out).toEqual([
      ['*/*', ['star']],
      ['application/*', ['app']],
      ['application/json', ['json']],
      ['*/*', []],
      ['application/xml', []],
      ['application/vnd.api+json', ['vnd']],
    ]);
  });

  it('keeps recursive schemas as $defs references', async () => {
    const r = await compileText(
      spec31(
        { '/tree': { post: { operationId: 'tree', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } } }, responses: ok } } },
        { schemas: { Node: { type: 'object', properties: { name: { type: 'string' }, children: { type: 'array', items: { $ref: '#/components/schemas/Node' } } } } } },
      ),
    );
    const t = r.tools[0]!;
    expect(t.inputSchema.$defs).toHaveProperty('Node');
    expect((t.inputSchema.properties as Record<string, { items?: unknown }>).children!.items).toEqual({ $ref: '#/$defs/Node' });
  });

  it('builds examples from parameter and body examples', async () => {
    const r = await compileText(
      spec31({ '/p/{id}': { get: { operationId: 'p', parameters: [{ name: 'id', in: 'path', required: true, example: 7, schema: { type: 'integer' } }], responses: ok } } }),
    );
    expect(r.tools[0]!.examples).toEqual([{ title: 'From the spec', arguments: { id: 7 }, source: 'spec' }]);
  });
});
