import { compile } from '@neurouter/compiler';
import type { ToolDef } from '@neurouter/shared';
import { describe, expect, it } from 'vitest';
import { applyPosition, nextSignals, pagingPlan, splitArgs, v2InputSchema } from './plan.js';

const SDL = `
type Query {
  "List stations."
  stations(skip: Int, take: Int, where: String): [Station!]!
  "List users."
  users(first: Int = 10, after: String): UserConnection!
  "List trains."
  trains(offset: Int, limit: Int): [Station!]!
  "List places."
  places(page: Int, pageSize: Int): [Station!]!
  "Get a station."
  station(code: String!, take: Int): Station
}
type Station { code: String! name: String! }
type UserConnection { edges: [UserEdge!]! pageInfo: PageInfo! totalCount: Int! }
type UserEdge { cursor: String! node: User! }
type User { id: ID! name: String! }
type PageInfo { hasNextPage: Boolean! endCursor: String }
`;

async function tools(): Promise<Record<string, ToolDef>> {
  const r = await compile({ spec: { bytes: new TextEncoder().encode(SDL) }, namespace: 'g' });
  return Object.fromEntries(r.tools.map((t) => [t.name, t]));
}

describe('GraphQL paging arguments (P1-08)', () => {
  it('skip/take, first/after, offset/limit and page/pageSize page a list tool', async () => {
    const t = await tools();
    expect(pagingPlan(t.stations!)).toMatchObject({ list: true, size: { arg: 'take', name: 'take' }, offset: { arg: 'skip' }, names: { cursor: 'cursor', limit: 'limit' }, replaced: ['skip', 'take'] });
    expect(pagingPlan(t.users!)).toMatchObject({ list: true, size: { arg: 'first' }, cursor: { arg: 'after' }, names: { cursor: 'cursor', limit: 'limit' }, replaced: ['after', 'first'] });
    expect(pagingPlan(t.trains!)).toMatchObject({ list: true, size: { arg: 'limit' }, offset: { arg: 'offset' }, names: { limit: 'limit' } });
    expect(pagingPlan(t.places!)).toMatchObject({ list: true, size: { arg: 'pageSize' }, page: { arg: 'page' } });
    // not a list: the arguments stay as they are
    const one = pagingPlan(t.station!);
    expect(one.list).toBe(false);
    expect(one.size).toBeUndefined();
    expect(Object.keys(v2InputSchema(t.stations!).properties as object)).toEqual(['where', 'cursor', 'limit', 'fields']);
    expect(Object.keys(v2InputSchema(t.users!).properties as object)).toEqual(['cursor', 'limit', 'fields']);
  });

  it('take/skip: limit maps to take; a full page has more and the next one starts at skip + count', async () => {
    const t = (await tools()).stations!;
    const plan = pagingPlan(t);
    const split = splitArgs(plan, { limit: 5, where: 'x' });
    expect(split.upstream).toEqual({ take: 5, where: 'x' });
    const items = Array.from({ length: 5 }, (_, i) => ({ code: `S${i}` }));
    const s1 = nextSignals(plan, split.upstream, items, {}, 'https://api.test', undefined);
    expect(s1).toMatchObject({ more: true, next: { k: 'o', n: 5 }, first: true });
    const spec = { ...split.upstream };
    applyPosition(t, plan, spec, s1.next!);
    expect(spec).toEqual({ take: 5, skip: 5, where: 'x' });
    expect(nextSignals(plan, spec, items.slice(0, 2), {}, 'https://api.test', undefined)).toMatchObject({ more: false, next: null, first: false });
  });

  it('first/after (Relay): the next cursor is pageInfo.endCursor while hasNextPage', async () => {
    const t = (await tools()).users!;
    const plan = pagingPlan(t);
    const body = { edges: [{ cursor: 'a1', node: { id: '1', name: 'A' } }], pageInfo: { hasNextPage: true, endCursor: 'YXJyYXk6MA' }, totalCount: 7 };
    const s1 = nextSignals(plan, { first: 1 }, body, {}, 'https://api.test', 10);
    expect(s1).toMatchObject({ more: true, next: { k: 'u', v: 'YXJyYXk6MA' }, total: 7 });
    const spec: Record<string, unknown> = { first: 1 };
    applyPosition(t, plan, spec, s1.next!);
    expect(spec).toEqual({ first: 1, after: 'YXJyYXk6MA' });
    expect(nextSignals(plan, spec, { ...body, pageInfo: { hasNextPage: false, endCursor: 'x' } }, {}, 'https://api.test', 10).more).toBe(false);
  });
});
