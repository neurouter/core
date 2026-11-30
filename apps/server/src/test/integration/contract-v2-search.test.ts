import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope, withoutHitSimilarity } from '../fakes/envelope-assert.js';
import { FakeEmbedder } from '../fakes/fake-embedder.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor, REPO_ROOT } from '../fakes/server.js';

type Env = Record<string, any>;
const ACME = resolve(import.meta.dirname, '../fixtures/acme.neurouter.yaml');

/**
 * Contract-2 `search_tools` with embeddings (hybrid ranking, a fake bag-of-words embedder): `queries` grouped per
 * query, honest counts with the call for more, the weak-match flag from the cosine similarity against the
 * embedder's floor (per query), `similarity` in structuredContent only, scope near-ties; contract 1 unchanged.
 */
describe('contract 2: search_tools answers (hybrid)', () => {
  let s: RunningServer;
  let key: string;
  const call = async (args: Record<string, unknown>, contract = '2'): Promise<{ env: Env; raw: Env }> => {
    const c = rawMcp(`${s.url}/mcp/acme/mock`, key, { headers: { 'x-neurouter-contract': contract } });
    await c.initialize();
    const raw = (await c.call('search_tools', args)).result as Env;
    return { env: contract === '2' ? assertEnvelope(raw, 'search_tools') : raw.structuredContent, raw };
  };

  beforeAll(async () => {
    // the fake embedder's similarities are bag-of-words overlaps: an unrelated query stays under 0.3
    s = await bootServer({ NEUROUTER_CONFIG: ACME }, undefined, { embedder: new FakeEmbedder(), weakSimilarity: 0.3 });
    await s.services.indexer.run({ force: true });
    key = await keyFor(s, 'acme', 'mock', ['tools:read', 'tools:write']);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it('one query: the close matches, shown / total_matches, and the exact call for the rest', async () => {
    const { env } = await call({ query: 'cancel an order' });
    expect(env.data).toMatchObject({ shown: 1, total_matches: 6, match: 'strong', more: { count: 5, next: { tool: 'search_tools', args: { query: 'cancel an order', limit: 6 } } } });
    expect(env.data.tools.map((t: Env) => t.name)).toEqual(['cancel_order']);
    // no cursor continues a search answer (more.next does), so has_more never points at a null next_cursor (0.5.1)
    expect(env.page).toEqual({ count: 1, total: 6, has_more: false, next_cursor: null });
    expect(env.hint).toBe('Showing 1 of 6 matches; more: search_tools({"query":"cancel an order","limit":6}).');
    // the call for more returns them all, with nothing more to get
    const more = await call(env.data.more.next.args);
    expect(more.env.data).toMatchObject({ shown: 6, total_matches: 6 });
    expect(more.env.data.more).toBeUndefined();
    expect(more.env.page.has_more).toBe(false);
  });

  it('similarity is in structuredContent only, not in the text the model reads', async () => {
    const { env, raw } = await call({ query: 'cancel an order' });
    expect(env.data.tools[0].similarity).toBeGreaterThan(0.3);
    expect(raw.content[0].text).not.toContain('similarity');
    expect(raw.content[0].text).toBe(JSON.stringify(withoutHitSimilarity(env)));
  });

  it('nothing fits: match "weak", and the hint names neurouter_report without telling the agent to stop searching', async () => {
    const { env } = await call({ query: 'what is the weather forecast for tomorrow' });
    expect(env.ok).toBe(true);
    expect(env.data.match).toBe('weak');
    expect(Math.max(...env.data.tools.slice(0, 3).map((t: Env) => t.similarity))).toBeLessThan(0.3);
    expect(env.hint).toMatch(/^No strong match for the query\. If no tool fits, call neurouter_report\(\{"kind":"unmet_need","text":"…"\}\)\./);
    expect(env.hint).not.toMatch(/search again/i);
    // 0.5.1: an honest count: only the hits over the weak flag's floor (the ranking returns every tool), so no more.next
    // to page through weak hits, and the hint does not invite it
    expect(env.data.total_matches).toBeLessThanOrEqual(env.data.shown);
    expect(env.data.more).toBeUndefined();
    expect(env.hint).not.toContain('Showing');
  });

  it('queries: one group per query, 3 hits each by default, the weak flag per query', async () => {
    const { env, raw } = await call({ queries: ['refund an order', 'weather forecast tomorrow'] });
    const [a, b] = env.data.results as [Env, Env];
    expect(a).toMatchObject({ query: 'refund an order', shown: 3, match: 'strong' });
    expect(a.tools.map((t: Env) => t.name)).toContain('create_refund');
    expect(b).toMatchObject({ query: 'weather forecast tomorrow', match: 'weak' });
    expect(b.tools.length).toBeLessThanOrEqual(3);
    expect(env.page.count).toBe(a.shown + b.shown);
    expect(env.hint).toMatch(/^No strong match for queries\[1\]\. If no tool fits, call neurouter_report/);
    expect(raw.content[0].text).not.toContain('similarity');
    // limit is per query
    const two = await call({ queries: ['refund an order', 'list the shipments of an order'], limit: 2 });
    expect(two.env.data.results.map((g: Env) => g.tools.length)).toEqual([2, 2]);
    expect(two.env.data.results[1].tools[0].name).toBe('list_shipments');
  });

  it('invalid requests: none, both, or too many queries answer invalid_args with one valid call', async () => {
    const none = await call({});
    expect(none.env.error).toMatchObject({ code: 'invalid_args', next: [] });
    const both = await call({ query: 'refund an order', queries: ['list shipments'] });
    expect(both.env.error).toMatchObject({ code: 'invalid_args', next: [{ tool: 'search_tools', args: { queries: ['refund an order', 'list shipments'] } }] });
    const many = await call({ queries: ['a1', 'b2', 'c3', 'd4', 'e5', 'f6'] });
    expect(many.env.error).toMatchObject({ code: 'invalid_args', next: [{ tool: 'search_tools', args: { queries: ['a1', 'b2', 'c3', 'd4', 'e5'] } }] });
  });

  it('contract 1 is unchanged: query only, no similarity, no counts', async () => {
    const { env } = await call({ query: 'cancel an order' }, '1');
    expect(Object.keys(env).sort()).toEqual(['tools', 'totalVisible']);
    expect(env.tools[0]).not.toHaveProperty('similarity');
    const batch = await call({ queries: ['cancel an order'] }, '1');
    expect(batch.raw.isError).toBe(true);
  });
});

describe('contract 2: scope near-ties (GitHub subset without overlay, keyword ranking)', () => {
  let s: RunningServer;
  let key: string;
  beforeAll(async () => {
    const gh = resolve(REPO_ROOT, 'examples/github');
    const dir = mkdtempSync(join(tmpdir(), 'nr-scope-'));
    const file = join(dir, 'neurouter.yaml');
    writeFileSync(
      file,
      ['version: 1', 'servers:', `  - { slug: github, name: GitHub REST, spec: { path: ${JSON.stringify(join(gh, 'github-subset.json'))} }, exposure: { contract: 2 }, environments: [{ slug: mock, kind: dev, baseUrl: "mock:" }] }`].join('\n'),
    );
    s = await bootServer({ NEUROUTER_CONFIG: file });
    key = await keyFor(s, 'github', 'mock', ['tools:read']);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it('the same list for a user and for an organization: near_tie says how they differ; list vs get never does', async () => {
    const c = rawMcp(`${s.url}/mcp/github/mock`, key, { headers: { 'x-neurouter-contract': '2' } });
    await c.initialize();
    const env = assertEnvelope((await c.call('search_tools', { query: 'repositories of a user or an organization' })).result, 'search');
    expect(env.data.tools.slice(0, 2).map((t: Env) => t.name).sort()).toEqual(['repos_list_for_org', 'repos_list_for_user']);
    expect(env.data.near_tie.tools.sort()).toEqual(['repos_list_for_org', 'repos_list_for_user']);
    expect(env.data.near_tie.differs_by).toMatch(/^scope: .*a user by name \(username\).*an organization \(org\)|^scope: .*an organization \(org\).*a user by name \(username\)/);
    expect(env.hint).toContain('differ only by scope');
    const issue = assertEnvelope((await c.call('search_tools', { query: 'get an issue' })).result, 'issue');
    expect(issue.data.near_tie).toBeUndefined();
  });
});
