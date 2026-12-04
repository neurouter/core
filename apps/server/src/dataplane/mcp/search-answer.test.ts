import type { ToolDef } from '@neurouter/shared';
import { describe, expect, it } from 'vitest';
import { joinHints } from '../envelope/hint.js';
import { adaptiveCount, coverage, matchCount, matchLabel, parseSearchArgs, scopeSplit, scopeTie, searchPageTotal, serverWords, type RankedHit } from './search-answer.js';
import { weakSimilarityFloor, DEFAULT_EMBEDDING_MODEL } from '../search/model-profiles.js';

function tool(name: string, method: string, path: string): ToolDef {
  return {
    name,
    title: name,
    description: name.replace(/_/g, ' '),
    kind: 'operation',
    inputSchema: { type: 'object', properties: {} },
    binding: { type: 'http', method, pathTemplate: path, params: [], successStatuses: [200], responseContentType: 'application/json', security: [] },
    risk: { readOnly: method === 'GET', destructive: false, idempotent: true, openWorld: true, write: method !== 'GET' },
    tags: [],
    hidden: false,
    pinned: false,
    deprecated: false,
    examples: [],
    pySignature: '',
    sourceRef: { pointer: '' },
    overlayApplied: [],
    key: name,
    defHash: `h-${name}`,
  } as unknown as ToolDef;
}

const hit = (name: string, score: number, extra: Partial<RankedHit> = {}): RankedHit => ({ name, title: name, description: name.replace(/_/g, ' '), score, tool: tool(name, 'GET', `/x/${name}`), ...extra });

describe('search_tools request (contract 2)', () => {
  it('query: one operation, default 8 hits, limit 1..25 (explicit turns the adaptive cut off)', () => {
    expect(parseSearchArgs({ query: ' cancel an order ' }, 'search_tools')).toEqual({ ok: true, req: { queries: ['cancel an order'], batch: false, limit: 8, explicit: false } });
    expect(parseSearchArgs({ query: 'x', limit: 99 }, 'search_tools')).toMatchObject({ ok: true, req: { limit: 25, explicit: true } });
  });

  it('queries: grouped, 3 hits per query by default with several, limit is per query (at most 10)', () => {
    expect(parseSearchArgs({ queries: ['find a customer', 'list their orders'] }, 'search_tools')).toEqual({ ok: true, req: { queries: ['find a customer', 'list their orders'], batch: true, limit: 3, explicit: false } });
    expect(parseSearchArgs({ queries: ['a b', 'c d'], limit: 20 }, 'search_tools')).toMatchObject({ ok: true, req: { limit: 10, explicit: true } });
    // a single item keeps the one-query default
    expect(parseSearchArgs({ queries: ['find a customer'] }, 'search_tools')).toMatchObject({ ok: true, req: { batch: true, limit: 8 } });
  });

  it('exactly one of query and queries: none or both is invalid_args with a next call when one can be built', () => {
    const none = parseSearchArgs({}, 'search_tools');
    expect(none).toMatchObject({ ok: false, next: [] });
    const both = parseSearchArgs({ query: 'a', queries: ['b', 'a'] }, 'search_tools');
    expect(both).toMatchObject({ ok: false, message: 'search_tools takes query or queries, not both', next: [{ tool: 'search_tools', args: { queries: ['a', 'b'] } }] });
  });

  it('queries must be 1–5 non-empty strings; the fix keeps the valid ones', () => {
    expect(parseSearchArgs({ queries: [] }, 'search_tools')).toMatchObject({ ok: false, next: [] });
    expect(parseSearchArgs({ queries: 'one string' }, 'search_tools')).toMatchObject({ ok: false, issues: [{ path: '/queries', keyword: 'type' }], next: [{ args: { queries: ['one string'] } }] });
    expect(parseSearchArgs({ queries: ['a', 'b', 'c', 'd', 'e', 'f'] }, 'search_tools')).toMatchObject({ ok: false, issues: [{ keyword: 'maxItems' }], next: [{ args: { queries: ['a', 'b', 'c', 'd', 'e'] } }] });
    expect(parseSearchArgs({ queries: ['ok', '', 3] }, 'search_tools')).toMatchObject({ ok: false, next: [{ args: { queries: ['ok'] } }] });
    expect(parseSearchArgs({ query: '' }, 'search_tools')).toMatchObject({ ok: false, message: 'search_tools needs a query of 1–500 characters' });
  });
});

describe('adaptive cut and honest counts', () => {
  it('cuts at a gap of 0.005 below the top hit, between 1 and max', () => {
    const hits = [hit('a', 0.04), hit('b', 0.038), hit('c', 0.0349), hit('d', 0.03)];
    expect(adaptiveCount(hits, 8)).toBe(2);
    expect(adaptiveCount(hits, 1)).toBe(1);
    expect(adaptiveCount([hit('a', 0.04), hit('b', 0.01)], 8)).toBe(1);
    expect(adaptiveCount([], 8)).toBe(0);
  });

  it('ops tools ranked among the hits stay; matches are hits within 0.01 of the top plus ops tools', () => {
    const ops: RankedHit = { name: 'neurouter_report', title: 'Report', description: 'report', score: 0 };
    expect(adaptiveCount([ops, hit('a', 0.04), hit('b', 0.02)], 8)).toBe(2);
    expect(matchCount([hit('a', 0.04), hit('b', 0.031), hit('c', 0.029), ops])).toBe(3);
    expect(matchCount([ops])).toBe(1);
  });
});

describe('weak match', () => {
  it('hybrid with a calibrated floor: the best top-3 similarity decides', () => {
    const hits = [hit('a', 0.04, { similarity: 0.84 }), hit('b', 0.03, { similarity: 0.85 }), hit('c', 0.02, { similarity: 0.86 }), hit('d', 0.01, { similarity: 0.99 })];
    expect(matchLabel('anything', hits, { mode: 'hybrid', floor: 0.86 })).toBe('strong');
    expect(matchLabel('anything', hits.slice(0, 2), { mode: 'hybrid', floor: 0.86 })).toBe('weak');
    // a hit only the keyword list found has no similarity: it counts as 0
    expect(matchLabel('anything', [hit('a', 0.04, { similarity: null })], { mode: 'hybrid', floor: 0.86 })).toBe('weak');
  });

  it('keyword-only (or no floor for the embedder): best top-3 keyword coverage below 0.2', () => {
    const hits = [hit('list_orders', 0.016), hit('get_order', 0.015)];
    expect(matchLabel('list my orders', hits, { mode: 'keyword', floor: 0.86 })).toBe('strong');
    expect(matchLabel('weather forecast temperature humidity wind order', hits, { mode: 'keyword', floor: null })).toBe('weak');
    expect(matchLabel('weather forecast temperature humidity wind order', hits, { mode: 'hybrid', floor: null })).toBe('weak');
  });

  it('no hits is none; ops tools only is strong', () => {
    expect(matchLabel('x', [], { mode: 'keyword', floor: null })).toBe('none');
    expect(matchLabel('neurouter report', [{ name: 'neurouter_report', title: 'Report', description: 'report', score: 0 }], { mode: 'keyword', floor: null })).toBe('strong');
  });

  it('coverage ignores stop words and the API name', () => {
    const t = { name: 'list_topups', title: 'List top-ups', description: 'Returns a list of top-ups.' };
    expect(coverage('list the stripe topups', t)).toBe(0.5);
    expect(coverage('list the stripe topups', t, serverWords('stripe-api', 'Stripe'))).toBe(1);
  });

  it('per-embedder floors: granite q8 is calibrated (0.86); others are not; an override wins, 0 turns it off', () => {
    expect(weakSimilarityFloor(DEFAULT_EMBEDDING_MODEL, 'q8')).toBe(0.86);
    expect(weakSimilarityFloor(DEFAULT_EMBEDDING_MODEL, 'fp32')).toBeNull();
    expect(weakSimilarityFloor('Xenova/bge-small-en-v1.5', 'q8')).toBeNull();
    expect(weakSimilarityFloor('Xenova/bge-small-en-v1.5', 'q8', 0.7)).toBe(0.7);
    expect(weakSimilarityFloor(DEFAULT_EMBEDDING_MODEL, 'q8', 0)).toBeNull();
  });
});

describe('scope near-ties', () => {
  const t = (name: string, method: string, path: string, score: number): RankedHit => ({ name, title: name, description: name, score, tool: tool(name, method, path) });

  it('the same operation for the authenticated user, an organization and a repository', () => {
    const hits = [
      t('codespaces_create_or_update_secret_for_authenticated_user', 'PUT', '/user/codespaces/secrets/{secret_name}', 0.04),
      t('codespaces_create_or_update_org_secret', 'PUT', '/orgs/{org}/codespaces/secrets/{secret_name}', 0.039),
      t('codespaces_get_secret_for_authenticated_user', 'GET', '/user/codespaces/secrets/{secret_name}', 0.0385),
      t('codespaces_create_or_update_repo_secret', 'PUT', '/repos/{owner}/{repo}/codespaces/secrets/{secret_name}', 0.038),
    ];
    expect(scopeTie(hits)).toEqual({
      tools: ['codespaces_create_or_update_secret_for_authenticated_user', 'codespaces_create_or_update_org_secret', 'codespaces_create_or_update_repo_secret'],
      differs_by:
        'scope: codespaces_create_or_update_secret_for_authenticated_user → the authenticated user; codespaces_create_or_update_org_secret → an organization (org); codespaces_create_or_update_repo_secret → a repository (owner, repo)',
    });
  });

  it('never for list vs get of one resource, nor for hits far below the top', () => {
    expect(scopeTie([t('users_list_ssh_signing_keys', 'GET', '/user/ssh_signing_keys', 0.04), t('users_get_ssh_signing_key', 'GET', '/user/ssh_signing_keys/{ssh_signing_key_id}', 0.0399)])).toBeNull();
    expect(scopeTie([t('repos_list_for_user', 'GET', '/users/{username}/repos', 0.04), t('repos_list_for_org', 'GET', '/orgs/{org}/repos', 0.03)])).toBeNull();
    expect(scopeTie([t('repos_list_for_user', 'GET', '/users/{username}/repos', 0.04), t('repos_list_for_org', 'GET', '/orgs/{org}/repos', 0.038)])).toMatchObject({ differs_by: 'scope: repos_list_for_user → a user by name (username); repos_list_for_org → an organization (org)' });
  });

  it('paths without an owner segment have no scope', () => {
    expect(scopeSplit(tool('x', 'GET', '/orders'))).toBeNull();
    expect(scopeSplit(tool('x', 'GET', '/{tenant}/orders'))).toBeNull();
    expect(scopeSplit(tool('x', 'GET', '/v1/customers/{customer}'))).toMatchObject({ scope: 'v1', rest: 'customers/{}' });
  });
});

describe('hint', () => {
  it('joins sentences in order while they fit; the first is always kept, clipped', () => {
    expect(joinHints(['A.', 'B.', '', 'C.'], 200)).toBe('A. B. C.');
    expect(joinHints(['A'.repeat(150), 'B'.repeat(60), 'C.'], 200)).toBe(`${'A'.repeat(150)} C.`);
    expect(joinHints(['A'.repeat(250)], 200)).toHaveLength(200);
    expect(joinHints([], 200)).toBeUndefined();
  });
});

describe('P1-23: search_tools page.total with queries', () => {
  it('is never below page.count: a weak group that shows more hits than it counts as matches adds what it shows', () => {
    // queries[0] strong (5 shown of 6 matches: more), queries[1] weak (1 shown, 0 over the floor)
    const groups = [
      { total: 6, shown: 5, more: 1 },
      { total: 0, shown: 1, more: 0 },
    ];
    expect(searchPageTotal(groups, false)).toBe(7);
    expect(searchPageTotal(groups, false)).toBeGreaterThanOrEqual(groups.reduce((n, g) => n + g.shown, 0));
  });
  it('is the count when no group has more, and unknown (null) past the search depth', () => {
    expect(searchPageTotal([{ total: 0, shown: 3, more: 0 }, { total: 2, shown: 2, more: 0 }], false)).toBe(5);
    expect(searchPageTotal([{ total: 40, shown: 5, more: 35 }], true)).toBeNull();
  });
});
