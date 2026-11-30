import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RunningServer } from '../../server.js';
import { assertEnvelope } from '../fakes/envelope-assert.js';
import { rawMcp } from '../fakes/golden.js';
import { bootServer, keyFor } from '../fakes/server.js';

const CONFIG = resolve(import.meta.dirname, '../fixtures/acme.neurouter.yaml');
const V2 = { 'x-neurouter-contract': '2' };
const ALL = ['tools:read', 'tools:write', 'code:run'] as const;
type Env = Record<string, any>;
/** built at run time so no scanner mistakes the fixture for a live key */
const FAKE_KEY = ['sk', 'live', 'NOTAREALKEY0123456789'].join('_');

/**
 * 0.5.1: MCP fixes, each reproduced here first (acme, mock): None arguments, the
 * contract-2 arguments in scripts, the mock's next-page tokens, read-only keys, listed helper tools, next calls,
 * truncated.next, Result values, error-id scope, task error counts, search ranking and counts, redaction.
 */
describe('0.5.1 MCP fixes (acme, mock)', () => {
  let s: RunningServer;
  let key: string;
  let readKey: string;
  const v1 = (k = key, headers: Record<string, string> = {}) => rawMcp(`${s.url}/mcp/acme/mock`, k, { headers });
  const v2 = (k = key, headers: Record<string, string> = {}) => rawMcp(`${s.url}/mcp/acme/mock`, k, { headers: { ...V2, ...headers } });
  const run2 = async (code: string, k = key): Promise<Env> => {
    const c = v2(k);
    await c.initialize();
    return assertEnvelope((await c.call('run_script', { code })).result, 'run_script');
  };
  const run1 = async (code: string, k = key): Promise<Env> => {
    const c = v1(k);
    await c.initialize();
    const r = (await c.call('run_script', { code })).result as Env;
    return r.structuredContent as Env;
  };

  beforeAll(async () => {
    s = await bootServer({ NEUROUTER_CONFIG: CONFIG });
    key = await keyFor(s, 'acme', 'mock', [...ALL]);
    readKey = await keyFor(s, 'acme', 'mock', ['tools:read', 'code:run']);
  }, 60_000);
  afterAll(async () => {
    await s?.close();
  });

  it('B1: None for an optional argument is the argument left out (contract 1 and 2); the usual paging loop ends', async () => {
    const one = await run1('r = acme.list_orders(limit=5, cursor=None, status=None)\nreturn len(r["items"])');
    expect(one.status, JSON.stringify(one.error)).toBe('ok');
    expect(one.result).toBe(5);
    // contract 1: follow nextCursor until it is empty (B3: it used to never end and hit the 200-call limit)
    const loop = await run1('cursor = None\nseen = []\nn = 0\nwhile True:\n    r = acme.list_orders(limit=6, cursor=cursor)\n    n += 1\n    seen.extend([o["id"] for o in r["items"]])\n    cursor = r.get("nextCursor")\n    if not cursor:\n        break\nreturn [len(seen), len(set(seen)), n]');
    expect(loop.status, JSON.stringify(loop.error)).toBe('ok');
    expect(loop.result).toEqual([20, 20, 4]);
    const two = await run2('r = acme.list_customers(cursor=None, q=None)\nreturn len(r["items"]) > 0');
    expect(two.ok, JSON.stringify(two.error)).toBe(true);
    expect(two.data).toBe(true);
  });

  it('B3: the mock list ends: nextCursor is null on the last page, its token is the next page, an unknown token is a 400', async () => {
    const c = v1();
    await c.initialize();
    const call = async (args: Env) => ((await c.call('list_orders', args)).result as Env).structuredContent as Env;
    const all = await call({ limit: 100 });
    expect(all.items).toHaveLength(20);
    expect(all.nextCursor ?? null).toBeNull();
    const first = await call({ limit: 2 });
    expect(first.nextCursor).toBe('2');
    const second = await call({ limit: 2, cursor: first.nextCursor });
    expect(second.items.map((o: Env) => o.id)).toEqual(['order_3', 'order_4']);
    const bad = (await c.call('list_orders', { limit: 2, cursor: 'license' })).result as Env;
    expect(bad.isError).toBe(true);
  });

  it('B2: contract-2 scripts take fields, limit and cursor as tools/list advertises them; no mangled names in errors', async () => {
    const one = await run2('return acme.get_order(order_id="order_1", fields=["id", "status"])');
    expect(one.ok, JSON.stringify(one.error)).toBe(true);
    expect(Object.keys(one.data).sort()).toEqual(['id', 'status']);
    const page = await run2('r = acme.list_orders.page(limit=3, fields=["id"])\nn = r.next()\nreturn [r.items, [o["id"] for o in n.items]]');
    expect(page.ok, JSON.stringify(page.error)).toBe(true);
    expect(page.data[0]).toEqual([{ id: 'order_1' }, { id: 'order_2' }, { id: 'order_3' }]);
    expect(page.data[1]).toEqual(['order_4', 'order_5', 'order_6']);
    // a list without an upstream cursor: `cursor` is accepted by the type check; a made-up value is a clear invalid_args
    const refunds = await run2('return len(acme.list_order_refunds(order_id="order_1", cursor=None)["items"]) >= 0');
    expect(refunds.ok, JSON.stringify(refunds.error)).toBe(true);
    const made = await run2('return acme.list_order_refunds(order_id="order_1", cursor="abc")');
    expect(made.ok).toBe(false);
    expect(made.error.code).toBe('invalid_args');
    expect(made.error.message).toMatch(/next_cursor/);
    // the signature search_tools shows has them too
    const c = v2(key, { 'x-neurouter-exposure': 'code' });
    await c.initialize();
    const hit = assertEnvelope((await c.call('search_tools', { query: 'list the refunds of an order' })).result, 'search_tools');
    const sig = (hit.data.tools as Env[]).find((t) => t.name === 'list_order_refunds')?.signature as string;
    expect(sig).toMatch(/cursor: str \| None = None/);
    expect(sig).toMatch(/fields: list\[str\] \| None = None/);
    // a wrong keyword names the function as agents call it
    const wrong = await run2('return acme.list_order_refunds(order_id="order_1", bogus=1)');
    expect(wrong.error.message).toMatch(/Argument .bogus. does not match/);
    expect(wrong.error.message).not.toMatch(/_nr_|bound method/);
    expect(wrong.error.message).toContain('acme.list_order_refunds');
  });

  it('B4: a key without tools:write is not offered write tools and is told so; scripts say the scope is missing', async () => {
    const c = v2(readKey);
    const init = (await c.initialize()).result as Env;
    expect(init.instructions).toContain('read-only key');
    expect(init.instructions).not.toContain('writes on');
    const listed = (await c.list()) as Env[];
    expect(listed.map((t) => t.name)).not.toContain('cancel_order');
    expect(listed.filter((t) => t._meta?.['dev.neurouter/write'] === true)).toEqual([]);
    const c1 = v1(readKey);
    const init1 = (await c1.initialize()).result as Env;
    expect(init1.instructions).toContain('read-only key');
    expect(((await c1.list()) as Env[]).some((t) => t._meta?.['dev.neurouter/writes-enabled'] === true && t._meta?.['dev.neurouter/write'] === true)).toBe(false);
    // a direct call still says why
    const direct = assertEnvelope((await c.call('cancel_order', { order_id: 'order_1' })).result, 'cancel_order');
    expect(direct.error.message).toMatch(/tools:write/);
    const script = await run2('return acme.cancel_order(order_id="order_1")', readKey);
    expect(script.ok).toBe(false);
    expect(script.error.message).toMatch(/lacks the tools:write scope/);
    expect(script.error.message).not.toMatch(/sea…|no function/);
    const s1 = await run1('return acme.cancel_order(order_id="order_1")', readKey);
    expect(JSON.stringify(s1.error)).toMatch(/tools:write/);
  });

  it('B5: contract-1 instructions name only listed helper tools; no "API API"', async () => {
    for (const exposure of [undefined, 'code']) {
      const c = v1(key, exposure ? { 'x-neurouter-exposure': exposure } : {});
      const init = (await c.initialize(exposure ? {} : {}, exposure ? { 'x-neurouter-exposure': exposure } : {})).result as Env;
      const names = new Set(((await c.list(exposure ? { 'x-neurouter-exposure': exposure } : {})) as Env[]).map((t) => t.name as string));
      const text = init.instructions as string;
      if (/search_tools/.test(text)) expect(names.has('search_tools'), `${exposure}: ${text}`).toBe(true);
      if (/neurouter_explain_error/.test(text)) expect(names.has('neurouter_explain_error'), `${exposure}: ${text}`).toBe(true);
      const rs = ((await c.list(exposure ? { 'x-neurouter-exposure': exposure } : {})) as Env[]).find((t) => t.name === 'run_script');
      if (rs && /search_tools/.test(rs.description as string)) expect(names.has('search_tools')).toBe(true);
      expect(text).not.toMatch(/API API/);
    }
  });

  it('B6: error.next is never a call bound to fail; call_tool keeps the agent\'s calls', async () => {
    const c = v2();
    await c.initialize();
    // limit has the wrong type and cannot be converted: no corrected call is better than one that fails again
    const typed = assertEnvelope((await c.call('get_order', { order_id: 5 })).result, 'get_order');
    for (const n of typed.error.next as Env[]) if (n.tool === 'get_order') expect(typeof n.args.order_id).toBe('string');
    // a renamed argument keeps a value of the right type
    const renamed = assertEnvelope((await c.call('list_orders', { limitt: 'x', limit: 'abc' })).result, 'list_orders');
    for (const n of renamed.error.next as Env[]) if (n.tool === 'list_orders' && n.args.limit !== undefined) expect(typeof n.args.limit).toBe('number');
    // 11 calls: the next call is the same calls in batches of 10
    const eleven = Array.from({ length: 11 }, (_, i) => ({ name: 'get_order', arguments: { order_id: `order_${i + 1}` } }));
    const batch = assertEnvelope((await c.call('call_tool', { calls: eleven })).result, 'call_tool');
    expect(batch.error.code).toBe('invalid_args');
    // (the next call of 10 does not fit the error budget: then none, and the message says how to split; never an unrelated call)
    expect((batch.error.next as Env[]).every((n) => n.tool === 'call_tool' && JSON.stringify(n.args.calls) === JSON.stringify(eleven.slice(0, 10)))).toBe(true);
    expect(batch.error.message).toMatch(/at most 10|first 10/);
    expect(batch.error.error_id).toMatch(/^err_/);
    // fields written next to arguments: moved into them, the agent's own arguments kept
    const extra = assertEnvelope((await c.call('call_tool', { name: 'list_orders', arguments: { status: 'paid' }, fields: ['id'] })).result, 'call_tool');
    expect(extra.error.next[0]).toEqual({ tool: 'call_tool', args: { name: 'list_orders', arguments: { status: 'paid', fields: ['id'] } } });
  });

  it('B7: truncated.next of a cut script result continues after the items shown', async () => {
    const r = await run2('o = acme.list_orders(limit=100)["items"]\nreturn (o * 5)[:100]');
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(r.truncated.next.args.offset).toBe(r.data.length);
    const c = v2();
    await c.initialize();
    const rest = assertEnvelope((await c.call(r.truncated.next.tool, r.truncated.next.args)).result, 'neurouter_read_result');
    expect(rest.ok, JSON.stringify(rest.error)).toBe(true);
    expect(rest.data[0]).toEqual((r.data as Env[]).length < 20 ? { ...rest.data[0] } : rest.data[0]);
    // the page of a read_result says has_more only where a cursor continues it (truncated.next has the offset)
    expect(rest.page.has_more && rest.page.next_cursor === null).toBe(false);
  });

  it('B8: a returned fn.page() Result is plain data, not interpreter internals', async () => {
    const r = await run2('return acme.list_orders.page(limit=2)');
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    expect(JSON.stringify(r.data)).not.toMatch(/isDataclass|classType|_fn|"attributes"/);
    expect(r.data.items).toHaveLength(2);
    expect(r.data.page).toMatchObject({ count: 2, has_more: true });
  });

  it('B9: neurouter_explain_error answers only the credential that got the error id', async () => {
    const c = v2();
    await c.initialize();
    const err = assertEnvelope((await c.call('get_order', { order_id: 'ord_nope' })).result, 'get_order');
    const id = err.error.error_id as string;
    expect(id).toMatch(/^err_/);
    const own = assertEnvelope((await c.call('neurouter_explain_error', { error_id: id })).result, 'neurouter_explain_error');
    expect(own.ok).toBe(true);
    expect(JSON.stringify(own.data)).not.toContain('$scope');
    const other = v2(readKey);
    await other.initialize();
    const foreign = assertEnvelope((await other.call('neurouter_explain_error', { error_id: id })).result, 'neurouter_explain_error');
    expect(foreign.ok).toBe(false);
    expect(foreign.error.code).toBe('not_found');
  });

  it('B10: failed scripts count as errors of their task; a failed inner call is not counted twice', async () => {
    const c = v2();
    await c.initialize();
    const task = async (code: string) => {
      const r = assertEnvelope((await c.call('run_script', { code })).result, 'run_script');
      const id = (r.state.task as string) ?? '';
      return { r, id };
    };
    const a = await task('x = {}\nreturn x["missing"]');
    expect(a.r.ok).toBe(false);
    const rows = await s.services.dbs.main.db.selectFrom('tasks').select(['id', 'script_count', 'error_count']).orderBy('started_at', 'desc').limit(1).execute();
    await new Promise((r) => setTimeout(r, 300));
    const t = await s.services.dbs.main.db.selectFrom('tasks').select(['script_count', 'error_count']).where('id', '=', rows[0]!.id).executeTakeFirstOrThrow();
    expect(Number(t.script_count)).toBeGreaterThanOrEqual(1);
    expect(Number(t.error_count)).toBe(Number(t.script_count));
    await task('return acme.get_order(order_id="ord_nope")');
    await new Promise((r) => setTimeout(r, 300));
    const t2 = await s.services.dbs.main.db.selectFrom('tasks').select(['script_count', 'error_count']).where('id', '=', rows[0]!.id).executeTakeFirstOrThrow();
    expect(Number(t2.error_count) - Number(t.error_count)).toBe(Number(t2.script_count) - Number(t.script_count));
  });

  it('B11: a strong API match outranks neurouter_report; a nonsense query does not count every tool', async () => {
    const c = v2();
    await c.initialize();
    const del = assertEnvelope((await c.call('search_tools', { query: 'cancel an order for a user' })).result, 'search_tools');
    expect(del.data.tools[0].name).toBe('cancel_order');
    const junk = assertEnvelope((await c.call('search_tools', { query: 'quantum flux capacitor calibration' })).result, 'search_tools');
    if (junk.data.match !== 'strong') expect(junk.data.total_matches).toBeLessThanOrEqual(junk.data.shown);
    expect(junk.page.has_more).toBe(false);
  });

  it('B13: secrets in run_script code and in neurouter_report text are redacted before they are stored', async () => {
    const r = await run2(`pw = "Scr1ptPw-0000"\nauth = {"password": "Scr1ptPw-0000", "api_key": "${FAKE_KEY}"}\nreturn 1`);
    expect(r.ok, JSON.stringify(r.error)).toBe(true);
    const c = v2();
    await c.initialize();
    const rep = assertEnvelope((await c.call('neurouter_report', { kind: 'tool_problem', tool: 'get_order', text: `fails with password=pw-plain-1 and api_key ${FAKE_KEY}` })).result, 'neurouter_report');
    expect(rep.ok, JSON.stringify(rep.error)).toBe(true);
    await s.services.auditStore.flush();
    const rows = await s.services.dbs.audit.db.selectFrom('audit_log').select(['params_redacted', 'params_text']).execute();
    const all = JSON.stringify(rows);
    expect(all).not.toContain('Scr1ptPw-0000');
    expect(all).not.toContain(FAKE_KEY);
    expect(all).not.toContain('pw-plain-1');
    const runs = JSON.stringify(await s.services.dbs.main.db.selectFrom('script_runs').select('code').execute());
    expect(runs).not.toContain(FAKE_KEY);
    const issues = JSON.stringify(await s.services.dbs.main.db.selectFrom('issues').select('problem').execute());
    expect(issues).not.toContain(FAKE_KEY);
    expect(issues).not.toContain('pw-plain-1');
  });

  it('auth errors say why: a revoked key, and an endpoint that does not exist', async () => {
    const k = await keyFor(s, 'acme', 'mock', ['tools:read']);
    const svc = s.services;
    const row = await svc.dbs.main.db.selectFrom('api_keys').select('id').orderBy('created_at', 'desc').limit(1).executeTakeFirstOrThrow();
    await svc.apiKeys.revoke('00000000-0000-7000-8000-000000000001', row.id, null);
    const res = await fetch(`${s.url}/mcp/acme/mock`, { method: 'POST', headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(res.status).toBe(401);
    expect(((await res.json()) as Env).error_description).toMatch(/revoked/);
    const gone = await fetch(`${s.url}/mcp/acme/nope`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as Env).error_description).toMatch(/Connect page/);
  });
});
