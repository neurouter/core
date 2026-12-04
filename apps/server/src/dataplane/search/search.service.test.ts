import { describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import type { MainDB } from '../../kernel/db/schema.js';
import { FakeEmbedder } from '../../test/fakes/fake-embedder.js';
import type { KeywordIndex } from './keyword-index.js';
import { ToolSearchService } from './search.service.js';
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
