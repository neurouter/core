import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor, REPO_ROOT } from '../fakes/server.js';

type Env = Record<string, any>;
const V2_CODE = { 'x-neurouter-contract': '2', 'x-neurouter-exposure': 'code' };

/**
 * H5 (0.3.1 A/B, stripe, code, contract 2, stripe_support_case_transcript_unavailable #3): one
 * `search_tools({"query": "support case ticket conversations messages list retrieve Stripe support account review",
 * "limit": 25, "detail": "full"})` returned 45,271 chars (25 hits, each with its input schema and docstring).
 * The same call shape on the GitHub subset in the repo.
 */
describe('contract 2: search_tools output is capped (H5)', () => {
  let s: RunningServer;
  let key: string;
  let keySmall: string;
  const gh = resolve(REPO_ROOT, 'examples/github');
  const search = async (args: Record<string, unknown>, env = 'mock'): Promise<{ r: Env; chars: number }> => {
    const c = rawMcp(`${s.url}/mcp/github/${env}`, env === 'mock' ? key : keySmall, { headers: V2_CODE });
    await c.initialize();
    const res = (await c.call('search_tools', args)).result as Env;
    return { r: assertEnvelope(res, 'search_tools'), chars: (res.content[0].text as string).length };
  };

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nr-h5-'));
    const file = join(dir, 'neurouter.yaml');
    const env = (slug: string, extra = '') => `{ slug: ${slug}, kind: dev, baseUrl: "mock:", writes: { enabled: true }, codeMode: true${extra} }`;
    writeFileSync(
      file,
      [
        'version: 1',
        'settings:',
        '  codeMode: { enabled: true }',
        'servers:',
        `  - { slug: github, name: GitHub REST, spec: { path: ${JSON.stringify(join(gh, 'github-subset.json'))} }, overlay: ${JSON.stringify(join(gh, 'agent-ready.overlay.yaml'))}, exposure: { contract: 2 }, environments: [${env('mock')}, ${env('small', ', limits: { searchResultChars: 3000 }')}] }`,
      ].join('\n'),
    );
    s = await bootServer({ NEUROUTER_CONFIG: file });
    key = await keyFor(s, 'github', 'mock', ['tools:read', 'tools:write', 'code:run']);
    keySmall = await keyFor(s, 'github', 'small', ['tools:read', 'tools:write', 'code:run']);
  }, 120_000);
  afterAll(async () => {
    await s?.close();
  });

  it('limit 25 + detail "full": the result fits the default 8,192-char budget, keeps the best hits whole, and says how to get more', async () => {
    const { r, chars } = await search({ query: 'list repositories issues pull requests commits branches releases for an organization or user', limit: 25, detail: 'full' });
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(JSON.stringify(r.data).length).toBeLessThanOrEqual(8192);
    expect(chars).toBeLessThan(8192 + 1200);
    const tools = r.data.tools as Env[];
    // the top hits keep their full detail (code mode: the docstring); later hits keep purpose and signature
    expect(tools[0]!.doc).toBeDefined();
    expect(tools.at(-1)!.doc).toBeUndefined();
    expect(tools.at(-1)!.signature).toBeDefined();
    // marked: what was dropped, and the call that gets one tool in full
    expect(r.truncated).toMatchObject({ next: { tool: 'search_tools', args: { limit: 1, detail: 'full' } } });
    expect(r.truncated.omitted_bytes).toBeGreaterThan(0);
    expect(r.hint).toMatch(/narrower query|detail/i);
    // the next call returns that one tool with its full detail
    const one = await search(r.truncated.next.args);
    expect(one.r.data.tools[0].name).toBe(r.truncated.next.args.query);
    expect(one.r.data.tools[0].doc).toBeDefined();
    expect(one.r.truncated).toBeNull();
  });

  it('a small result is untouched; the budget is configurable per environment (limits.searchResultChars)', async () => {
    const brief = await search({ query: 'get a repository', limit: 3 });
    expect(brief.r.truncated).toBeNull();
    const small = await search({ query: 'list repositories issues pull requests commits branches releases for an organization or user', limit: 25, detail: 'full' }, 'small');
    expect(JSON.stringify(small.r.data).length).toBeLessThanOrEqual(3000);
    expect(small.r.data.tools.length).toBeGreaterThan(0);
    expect(small.r.truncated).not.toBeNull();
  });
});

/**
 * P3b-03: a large REST API's create-message operation has a form body of 40 fields with long descriptions (~19 KB of
 * detail). `search_tools({"query": "create_message", "limit": 1, "detail": "full"})` stripped its whole input schema
 * to fit the 8,192-char search budget, the signature said only `body?: object`, and `truncated.next` was the same
 * call. One tool asked for in full now gets a tool result's budget, a list compacts schemas before it drops them, and
 * code mode shows the TypedDict of the body.
 */
describe('contract 2: one tool in full is never cut to nothing (P3b-03)', () => {
  let s: RunningServer;
  let key: string;
  const long = (n: string) => `The ${n} of the message. ${'This parameter is described at length in the reference, with examples, defaults and the rules that apply to it. '.repeat(3)}`;
  const fieldNames = ['To', 'From', 'Body', ...Array.from({ length: 37 }, (_, i) => `Option${i + 1}`)];
  const formBody = (names: string[], nested = false) => ({
    type: 'object',
    required: ['To'],
    properties: Object.fromEntries(names.map((n) => [n, nested ? { type: 'object', description: long(n), properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`sub${i}`, { type: 'object', description: long(`sub${i}`), properties: { leaf: { type: 'string', description: long('leaf') }, other: { type: 'integer', description: long('other') } } }])) } : { type: 'string', description: long(n) }])),
  });
  const ok = { '200': { description: 'ok', content: { 'application/json': { schema: { type: 'object', properties: { sid: { type: 'string' }, status: { type: 'string' } } } } } } };
  const acct = { name: 'AccountSid', in: 'path', required: true, schema: { type: 'string' } };
  const spec = {
    openapi: '3.0.3',
    info: { title: 'Messaging', version: '1' },
    paths: {
      '/Accounts/{AccountSid}/Messages.json': {
        post: { operationId: 'CreateMessage', summary: 'Send a message', parameters: [acct], requestBody: { content: { 'application/x-www-form-urlencoded': { schema: formBody(fieldNames) } } }, responses: ok },
        get: { operationId: 'ListMessage', summary: 'List messages', parameters: [acct], responses: ok },
      },
      '/Accounts/{AccountSid}/Messages/{Sid}.json': { get: { operationId: 'FetchMessage', summary: 'Fetch a message', parameters: [acct, { name: 'Sid', in: 'path', required: true, schema: { type: 'string' } }], responses: ok } },
      '/Accounts/{AccountSid}/Sessions.json': { post: { operationId: 'CreateSession', summary: 'Create a session', parameters: [acct], requestBody: { content: { 'application/json': { schema: formBody(fieldNames, true) } } }, responses: ok } },
    },
  };
  const search = async (args: Record<string, unknown>, exposure: 'tool' | 'code' = 'tool'): Promise<Env> => {
    const c = rawMcp(`${s.url}/mcp/messaging/mock`, key, { headers: { 'x-neurouter-contract': '2', 'x-neurouter-exposure': exposure } });
    await c.initialize();
    return assertEnvelope((await c.call('search_tools', args)).result, 'search_tools');
  };

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nr-p3b03-'));
    writeFileSync(join(dir, 'messaging.json'), JSON.stringify(spec));
    writeFileSync(
      join(dir, 'neurouter.yaml'),
      ['version: 1', 'settings:', '  codeMode: { enabled: true }', 'servers:', `  - { slug: messaging, name: Messaging, spec: { path: ${JSON.stringify(join(dir, 'messaging.json'))} }, exposure: { contract: 2 }, environments: [{ slug: mock, kind: dev, baseUrl: "mock:", writes: { enabled: true }, codeMode: true }] }`].join('\n'),
    );
    s = await bootServer({ NEUROUTER_CONFIG: join(dir, 'neurouter.yaml') });
    key = await keyFor(s, 'messaging', 'mock', ['tools:read', 'tools:write', 'code:run']);
  }, 120_000);
  afterAll(async () => {
    await s?.close();
  });

  it('limit 1 + detail "full": the whole input schema, every body field with its required flag, and no next call back to itself', async () => {
    const args = { query: 'create_message', limit: 1, detail: 'full' };
    const r = await search(args);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    const t = r.data.tools[0] as Env;
    expect(t.name).toBe('create_message');
    // over the 8,192-char search budget on its own (it used to lose its whole schema)
    expect(JSON.stringify(t.input_schema).length).toBeGreaterThan(8192);
    const body = t.input_schema.properties.body;
    expect(Object.keys(body.properties)).toEqual(fieldNames);
    expect(body.required).toEqual(['To']);
    expect(body.properties.To.description).toMatch(/^The To of the message/);
    if (r.truncated) expect(r.truncated.next).not.toEqual({ tool: 'search_tools', args });
  });

  it('a body too large even for one tool keeps every top-level parameter (descriptions and deep nesting go first); nothing points back', async () => {
    const args = { query: 'create_session', limit: 1, detail: 'full' };
    const r = await search(args);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    const t = r.data.tools[0] as Env;
    expect(t.input_schema, 'the schema is compacted, not dropped').toBeDefined();
    expect(Object.keys(t.input_schema.properties.body.properties)).toEqual(fieldNames);
    expect(t.input_schema.properties.body.required).toEqual(['To']);
    expect(JSON.stringify(r.data).length).toBeLessThanOrEqual(24 * 1024);
    expect(r.truncated).toBeNull();
    expect(r.hint).toMatch(/create_session fit to \d+ chars without parameter descriptions/);
  });

  it('several hits: top schemas are compacted before anything is dropped, and truncated.next shows a cut hit in full', async () => {
    const args = { query: 'send create message session', limit: 4, detail: 'full' };
    const r = await search(args);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(JSON.stringify(r.data).length).toBeLessThanOrEqual(8192);
    const send = (r.data.tools as Env[]).find((t) => t.name === 'create_message');
    expect(Object.keys(send!.input_schema.properties.body.properties)).toEqual(fieldNames);
    expect(send!.input_schema.properties.body.required).toEqual(['To']);
    expect(r.truncated.next.args).toMatchObject({ limit: 1, detail: 'full' });
    expect(r.truncated.next.args).not.toEqual(args);
    const one = await search(r.truncated.next.args);
    expect(one.data.tools[0].name).toBe(r.truncated.next.args.query);
    expect(one.data.tools[0].input_schema).toBeDefined();
  });

  it('code mode: the hit shows the TypedDict of the body the signature names', async () => {
    const r = await search({ query: 'create_message', limit: 1, detail: 'full' }, 'code');
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    const t = r.data.tools[0] as Env;
    expect(t.signature).toMatch(/body: (\w+) \| None/);
    const cls = /body: (\w+) \| None/.exec(t.signature)![1];
    expect(t.types).toContain(`class ${cls}(TypedDict):\n    To: str\n    From: NotRequired[str]\n    Body: NotRequired[str]`);
  });
});
