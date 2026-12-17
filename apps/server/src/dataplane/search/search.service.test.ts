import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { MainDB } from '../../kernel/db/schema.js';
import { FakeEmbedder } from '../../test/fakes/fake-embedder.js';
import type { KeywordIndex } from './keyword-index.js';
import { nameCoverage, stemWords, ToolSearchService } from './search.service.js';
import type { VectorIndex } from './vector-index.js';

const allowed = new Map([
  ['t1', 'list_orders'],
  ['t2', 'get_order'],
  ['t3', 'cancel_order'],
]);

const keyword = (ids: string[]) => ({ search: async () => ids.map((toolId, i) => ({ toolId, rank: i })) }) as unknown as KeywordIndex;
const vectors = (hits: Array<{ toolId: string; distance: number }>) => ({ search: async () => hits }) as unknown as VectorIndex;
const db = {} as Kysely<MainDB>;

describe('ToolSearchService: cosine similarity is carried through', () => {
  it('hybrid: each hit in the vector list has 1 − distance (2 decimals); keyword-only hits have null', async () => {
    const svc = new ToolSearchService(db, keyword(['t3', 't1']), vectors([{ toolId: 't1', distance: 0.0812 }, { toolId: 't2', distance: 0.1349 }]), new FakeEmbedder(), undefined, { weakSimilarity: 0.86 });
    const { ranked, mode } = await svc.search('list orders', allowed, 10);
    expect(mode).toBe('hybrid');
    expect(Object.fromEntries(ranked.map((r) => [r.name, r.similarity]))).toEqual({ list_orders: 0.92, get_order: 0.87, cancel_order: null });
    expect(svc.weakSimilarity()).toBe(0.86);
  });

  it('keyword mode (embedder not ready): every similarity is null', async () => {
    const emb = new FakeEmbedder();
    emb.state = 'disabled';
    const svc = new ToolSearchService(db, keyword(['t1', 't2']), vectors([{ toolId: 't1', distance: 0.1 }]), emb);
    const { ranked, mode } = await svc.search('list orders', allowed, 10);
    expect(mode).toBe('keyword');
    expect(ranked.map((r) => r.similarity)).toEqual([null, null]);
    expect(svc.weakSimilarity()).toBeNull();
  });
});

describe('ToolSearchService: singular and plural (P1b-10)', () => {
  const users = new Map([
    ['u1', 'get_users'],
    ['u2', 'get_user_task_list_for_user'],
    ['u3', 'get_user'],
    ['u4', 'get_user_for_workspace'],
  ]);
  // the keyword half ranks the list first (its description says "user" most often); the vector half the single user
  const kw = keyword(['u1', 'u2', 'u3', 'u4']);
  const vec = vectors([
    { toolId: 'u3', distance: 0.18 },
    { toolId: 'u1', distance: 0.21 },
    { toolId: 'u4', distance: 0.21 },
    { toolId: 'u2', distance: 0.22 },
  ]);

  it('a query for one user ranks the single-record tool first; one for users the list', async () => {
    const svc = new ToolSearchService(db, kw, vec, new FakeEmbedder());
    expect((await svc.search('who am I (current user)', users, 5)).ranked.map((r) => r.name).slice(0, 2)).toEqual(['get_user', 'get_users']);
    const list = new ToolSearchService(db, kw, vectors([{ toolId: 'u1', distance: 0.15 }, { toolId: 'u3', distance: 0.18 }]), new FakeEmbedder());
    expect((await list.search('list users', users, 5)).ranked[0]!.name).toBe('get_users');
  });
});

/**
 * F5: Stripe-style names start with the HTTP verb and repeat the resource for one record (`post_customers` creates,
 * `post_customers_customer` updates, `get_topups_topup` retrieves one). "create a customer" never asked for `post`,
 * and the repeated word counted twice, so the one-record tools outranked the collection ones.
 */
describe('ToolSearchService: HTTP-verb names (F5)', () => {
  const stripe = new Map([
    ['c1', 'post_customers_customer'],
    ['c2', 'delete_customers_customer'],
    ['c3', 'get_customers_customer'],
    ['c4', 'post_customers'],
    ['c5', 'get_customers'],
  ]);
  // the fused lists put the asked-for tool just ahead (a near-tie), and the update tool right behind it
  const svcFor = (first: string, second: string) => {
    const rest = ['c1', 'c2', 'c3', 'c4', 'c5'].filter((id) => id !== first && id !== second);
    const order = [first, second, ...rest];
    return new ToolSearchService(db, keyword(order), vectors(order.map((toolId, i) => ({ toolId, distance: 0.2 + i / 100 }))), new FakeEmbedder());
  };
  const top = async (q: string, first: string, second: string) => (await svcFor(first, second).search(q, stripe, 5)).ranked[0]!.name;

  it('intent verbs ask for the HTTP verb a name starts with (create → post, remove → delete); a repeated word counts once', async () => {
    // master: `post` asked for nothing and `customer` counted twice, so the update tool's name won the near-tie
    expect(await top('create a customer', 'c4', 'c1')).toBe('post_customers');
    expect(await top('Create a new customer', 'c4', 'c1')).toBe('post_customers');
    expect(await top('list customers', 'c5', 'c3')).toBe('get_customers');
    expect(await top('remove a customer', 'c2', 'c1')).toBe('delete_customers_customer');
  });

  it('a word a name repeats counts once; a verb inside a name is not an HTTP verb', () => {
    const words = new Set(stemWords('list top-ups'));
    expect(nameCoverage(words, 'get_topups_topup')).toBe(nameCoverage(words, 'get_topups'));
    expect(nameCoverage(new Set(stemWords('create a customer')), 'post_customers')).toBe(1);
    // GitHub-style: `get` in the middle of a name is the operation's own word, not an HTTP verb
    expect(nameCoverage(new Set(stemWords('list repositories')), 'orgs_get_immutable_releases_settings')).toBe(0);
  });
});

/**
 * While a rebuilt tool set is still being embedded in the background, the vector list holds only some of the
 * allowed tools. Fused with the keyword list, those get two ranks and the rest one, so a partly embedded set ranked
 * unrelated tools above the one the query names ("read channel history" → admin channel tools before
 * `conversations_history`). The vector list is used only once every allowed tool is embedded.
 */
describe('ToolSearchService: a partly embedded tool set searches by keyword', () => {
  const tools = new Map([
    ['c1', 'conversations_history'],
    ['c2', 'admin_conversations_get_teams'],
    ['c3', 'admin_usergroups_list_channels'],
  ]);
  // the keyword list finds the right tool first; only the two admin tools are embedded yet
  const kw = keyword(['c1', 'c2', 'c3']);
  const partial = (n: number) => ({ search: async () => [{ toolId: 'c2', distance: 0.17 }, { toolId: 'c3', distance: 0.19 }], covered: async () => n }) as unknown as VectorIndex;

  it('keyword-only (and the keyword ranking) until the whole allowed set has vectors', async () => {
    const svc = new ToolSearchService(db, kw, partial(2), new FakeEmbedder());
    const r = await svc.search('read channel history', tools, 3);
    expect(r.mode).toBe('keyword');
    expect(r.ranked[0]!.name).toBe('conversations_history');
    expect(r.ranked.every((x) => x.similarity === null)).toBe(true);
  });

  it('hybrid once every allowed tool is embedded', async () => {
    const svc = new ToolSearchService(db, kw, partial(3), new FakeEmbedder());
    expect((await svc.search('read channel history', tools, 3)).mode).toBe('hybrid');
  });
});
