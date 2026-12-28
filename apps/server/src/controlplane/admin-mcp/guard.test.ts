import { describe, expect, it } from 'vitest';
import { CLASSIFICATION, isExposed } from '../../kernel/admin-mcp/classification.js';
import { mentionsSystem } from '../../kernel/admin-mcp/hooks.js';
import { ADMIN_HELPER_KEYS, hasPath, hiddenPaths, internalAllowed, systemRefs, toolMayReach } from './guard.js';
import { scrubSecrets } from './invoker.js';

const SYS_IDS = { serverId: '01a2b9c1-0000-7000-8000-00000000aaaa', environmentId: '01a2b9c1-0000-7000-8000-00000000bbbb' };
const SYS = SYS_IDS as unknown as Parameters<typeof systemRefs>[0];

describe('Admin MCP guard helpers', () => {
  it('internal calls reach only exposed endpoints and the few helpers the hand-written tools use', () => {
    for (const [key, c] of Object.entries(CLASSIFICATION)) expect(internalAllowed(key), key).toBe(isExposed(c) || ADMIN_HELPER_KEYS.has(key));
    for (const key of ['approvals.decide', 'members.update', 'members.remove', 'members.invite', 'settings.updateIdentity', 'adminMcp.update', 'adminMcp.createKey', 'environments.setSecret', 'keyReveals.reveal']) expect(internalAllowed(key), key).toBe(false);
    expect(internalAllowed('nope.nothing')).toBe(false);
    // a host classification can expose its own endpoints, not re-expose a core one it doesn't own
    expect(internalAllowed('host.thing', { 'host.thing': { expose: true, tool: 'host_thing', class: 'R', scope: 'read' } as never })).toBe(true);
  });

  it('hidden argument paths are found through arrays and nested objects', () => {
    expect(hasPath({ a: { b: 1 } }, 'a.b')).toBe(true);
    expect(hasPath({ a: [{ c: 1 }, { b: 2 }] }, 'a.b')).toBe(true);
    expect(hasPath({ a: { c: 1 } }, 'a.b')).toBe(false);
    expect(hasPath({ a: null }, 'a.b')).toBe(false);
    for (const [key, c] of Object.entries(CLASSIFICATION)) if (isExposed(c) && c.hideArgs) expect(hiddenPaths(key)).toEqual(c.hideArgs);
  });

  it('mentions of the system server: ids, the slug, ids inside longer strings, deep values; fails closed when huge', () => {
    const refs = systemRefs(SYS);
    expect(mentionsSystem(refs, { id: SYS_IDS.serverId })).toBe(true);
    expect(mentionsSystem(refs, { filter: { environmentId: [`x`, SYS_IDS.environmentId] } })).toBe(true);
    expect(mentionsSystem(refs, `/api/servers/${SYS_IDS.serverId}/envs`)).toBe(true);
    expect(mentionsSystem(refs, { server: '_admin' })).toBe(true);
    expect(mentionsSystem(refs, '_admin/admin')).toBe(true);
    expect(mentionsSystem(refs, { server: 'petstore', note: 'about _admin servers' })).toBe(false);
    expect(mentionsSystem(refs, { id: '01a2b9c1-0000-7000-8000-00000000cccc' })).toBe(false);
    const huge = Array.from({ length: 30_000 }, (_, i) => ({ i }));
    expect(mentionsSystem(refs, huge)).toBe(true);
  });

  it('every spelling of a system id that Postgres reads as the same uuid is a mention', () => {
    const refs = systemRefs(SYS);
    const id = SYS_IDS.environmentId;
    const hex = id.replace(/-/g, '');
    for (const v of [id.toUpperCase(), `{${id}}`, `{${id.toUpperCase()}}`, hex, hex.toUpperCase(), hex.match(/.{4}/g)!.join('-'), ` ${id} `, `Environment::"${id.toUpperCase()}"`]) expect(mentionsSystem(refs, { id: v }), v).toBe(true);
    // as a record key, and the slug in any case
    expect(mentionsSystem(refs, { tools: { [id]: true } })).toBe(true);
    expect(mentionsSystem(refs, { target: '_ADMIN/admin/whoami' })).toBe(true);
    expect(mentionsSystem(refs, { server: '_Admin' })).toBe(true);
    expect(mentionsSystem(refs, { id: '01a2b9c1-0000-7000-8000-00000000cccc'.toUpperCase() })).toBe(false);
  });

  it('an admin call reaches only the endpoint of the tool it was made for', () => {
    for (const [key, c] of Object.entries(CLASSIFICATION)) {
      if (!isExposed(c)) continue;
      expect(toolMayReach(c.tool, key), key).toBe(true);
      // and no other exposed endpoint
      const other = Object.entries(CLASSIFICATION).find(([k, o]) => k !== key && isExposed(o))![0];
      expect(toolMayReach(c.tool, other), `${c.tool} → ${other}`).toBe(false);
    }
    expect(toolMayReach('rotate_api_key', 'keys.create')).toBe(true);
    expect(toolMayReach('whoami', 'me.get')).toBe(true);
    expect(toolMayReach('get_job', 'jobs.get')).toBe(true);
    // the helpers only for the tool that composes them
    expect(toolMayReach('list_tasks', 'keys.create')).toBe(false);
    expect(toolMayReach('get_connect_info', 'servers.get')).toBe(false);
    expect(toolMayReach('list_eval_run_tasks', 'tasks.list')).toBe(false);
  });
});

describe('scrubSecrets', () => {
  it('drops secret-named string values at any depth and keeps references, markers and non-strings', () => {
    const out = scrubSecrets({
      token: 'nrk_live_abcdef',
      key: { id: 'k1', displayPrefix: 'nrk_live_ab' },
      items: [{ password: 'hunter2', apiKey: 'sk-123', name: 'x' }, { secret: 'env:API_TOKEN' }],
      nested: { deep: { webhookSecret: 'whsec_1', client_secret: 'cs', clientSecret: 'secret:CLIENT' } },
      value: 42,
      auth: { secret: 'API_TOKEN' },
      secretRef: 'secret:X',
      empty: { token: '' },
    }) as Record<string, any>;
    expect(out.token).toBe('[not shown]');
    expect(out.key).toEqual({ id: 'k1', displayPrefix: 'nrk_live_ab' });
    expect(out.items[0]).toEqual({ password: '[not shown]', apiKey: '[not shown]', name: 'x' });
    expect(out.items[1]).toEqual({ secret: 'env:API_TOKEN' });
    expect(out.nested.deep).toEqual({ webhookSecret: '[not shown]', client_secret: '[not shown]', clientSecret: 'secret:CLIENT' });
    expect(out.value).toBe(42);
    expect(out.auth).toEqual({ secret: 'API_TOKEN' });
    expect(out.secretRef).toBe('secret:X');
    expect(out.empty).toEqual({ token: '' });
  });

  it('fuzz: no literal secret-shaped value under a secret-named key survives', () => {
    const names = ['token', 'secret', 'value', 'apiKey', 'api_key', 'password', 'webhookSecret', 'clientSecret', 'client_secret', 'TOKEN', 'Password'];
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const planted: string[] = [];
    const gen = (depth: number): unknown => {
      if (depth > 4 || rnd() < 0.2) return Math.floor(rnd() * 100);
      if (rnd() < 0.3) return Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => gen(depth + 1));
      const o: Record<string, unknown> = {};
      for (let i = 0; i < 1 + Math.floor(rnd() * 4); i++) {
        if (rnd() < 0.4) {
          const v = `S3CR3T-${planted.length}-${Math.floor(rnd() * 1e9)}`;
          planted.push(v);
          o[names[Math.floor(rnd() * names.length)]!] = v;
        } else o[`f${i}`] = gen(depth + 1);
      }
      return o;
    };
    for (let n = 0; n < 200; n++) {
      const text = JSON.stringify(scrubSecrets(gen(0)));
      for (const p of planted) expect(text).not.toContain(p);
    }
    expect(planted.length).toBeGreaterThan(200);
  });
});
