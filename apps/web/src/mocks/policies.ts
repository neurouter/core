/**
 * Mock policy sets (Cedar design §12, §14): an org set and one set per environment, with revisions. Shorthand only:
 * the mock "compiles" a rule to a one-line Cedar comment and validates nothing beyond tool names.
 */
import type { Policy, PolicyDraftView, PolicyRevisionDetail, PolicySetView, PolicyValidation } from '@neurouter/shared';
import { PEOPLE, iso } from './demo-data';
import type { MockDb } from './db';

type Ctx = { request: Request; params: Record<string, string | readonly string[] | undefined> };
type Content = { defaultEffect: 'allow' | 'deny'; shorthand: Policy[]; cedar: string | null };
type MockSet = { managedBy: 'console' | 'file'; revisions: PolicyRevisionDetail[] };

const by = { id: PEOPLE.jon.id, name: PEOPLE.jon.name };

function validation(db: MockDb, c: Content, scope: 'org' | 'env', envId: string | null): PolicyValidation {
  const servers = db.servers.filter((s) => !envId || s.envs.some((e) => e.id === envId));
  const tools = new Set(servers.flatMap((s) => s.tools.map((t) => t.name)));
  const issues = c.shorthand.flatMap((p) =>
    ('deny' in p ? (p.deny.tools ?? []) : []).filter((t) => !tools.has(t)).map((t) => ({ severity: 'warning' as const, code: 'unknown_tool', message: `${p.name}: no tool named "${t}" in the checked builds`, policyId: `${scope}:${p.name}` })),
  );
  return {
    ok: true,
    compiled: c.shorthand.map((p) => `@id("${scope}:${p.name}")\nforbid (principal, action, resource);`).join('\n\n') + (c.cedar ? `\n\n${c.cedar}` : ''),
    policies: c.shorthand.map((p) => ({ id: `${scope}:${p.name}`, name: p.name, effect: 'forbid' as const, source: 'shorthand' as const, appliesTo: 'deny' in p && p.deny.tools ? p.deny.tools.filter((t) => tools.has(t)).length : null })),
    issues,
    builds: servers.flatMap((s) => {
      const envs = s.envs.filter((e) => !envId || e.id === envId);
      const b = envs[0]?.build;
      return b ? [{ serverId: s.seed.id, serverSlug: s.seed.slug, buildId: b.id, buildHash: b.hash, environments: envs.map((e) => e.slug), errors: [], warnings: [] }] : [];
    }),
    checkedAt: iso(Date.now()),
  };
}

/** Policy sets per mock db (several fixture sets over one db share them). */
const STATE = new WeakMap<MockDb, Map<string, MockSet>>();
const DRAFTS = new WeakMap<MockDb, Map<string, PolicyDraftView>>();

export function policyFixtures(db: MockDb) {
  const sets = STATE.get(db) ?? new Map<string, MockSet>();
  STATE.set(db, sets);
  const p = (ctx: Ctx, k: string) => String(ctx.params[k] ?? '');
  const envOf = (id: string) => db.servers.flatMap((s) => s.envs).find((e) => e.id === id) ?? null;
  const json = async <T>(ctx: Ctx): Promise<T> => {
    try {
      return (await ctx.request.clone().json()) as T;
    } catch {
      return {} as T;
    }
  };
  const problem = (status: number, code: string, title: string, detail: string) =>
    new Response(JSON.stringify({ type: `https://neurouter.dev/problems/${code.replace(/_/g, '-')}`, title, status, code, detail, requestId: `req_mock_${code}` }), { status, headers: { 'content-type': 'application/problem+json' } });

  const setOf = (key: string): MockSet => {
    let s = sets.get(key);
    if (!s) {
      s = { managedBy: 'console', revisions: [] };
      if (key === 'org') {
        // the demo org layer: one rule, published once
        s.revisions.push(revision(db, 'org', null, { defaultEffect: 'allow', shorthand: [{ name: 'no-deletes', deny: { tags: ['destructive'] }, message: 'Deletes are blocked organization-wide.' }], cedar: null }, 1, 'console', 'Block destructive tools everywhere', null));
      } else {
        const e = envOf(key.slice(4));
        if (e?.managedBy === 'file') s.managedBy = 'file';
        if (e) s.revisions.push(revision(db, 'env', e.id, { defaultEffect: 'allow', shorthand: e.policies as Policy[], cedar: null }, 1, 'migration', 'Imported from environment policies', null));
      }
      sets.set(key, s);
    }
    return s;
  };
  const view = (key: string): PolicySetView => {
    const s = setOf(key);
    const pub = s.revisions.at(-1) ?? null;
    const envId = key === 'org' ? null : key.slice(4);
    const c: Content = pub ? { defaultEffect: pub.defaultEffect, shorthand: pub.shorthand, cedar: pub.cedar } : { defaultEffect: 'allow', shorthand: [], cedar: null };
    return {
      scope: key === 'org' ? 'org' : 'environment',
      environmentId: envId,
      defaultEffect: c.defaultEffect,
      managedBy: s.managedBy,
      fileManaged: s.managedBy === 'file',
      config: s.managedBy === 'file' ? { path: 'neurouter.yaml', line: 58 } : null,
      published: pub,
      current: pub ? validation(db, c, key === 'org' ? 'org' : 'env', envId) : null,
      engine: { enabled: true, notEnforced: [] },
      ...(envId ? { promotionBlocked: null } : {}),
    };
  };
  const keyOf = (ctx: Ctx) => {
    const id = p(ctx, 'id');
    return envOf(id) ? `env:${id}` : null;
  };
  const notFound = (what: string) => problem(404, 'not_found', 'Not found', `${what} not found`);
  const unavailable = (what: string) => problem(404, 'not_found', 'Not found', `${what} is not available on this server`);
  const drafts = DRAFTS.get(db) ?? new Map<string, PolicyDraftView>();
  DRAFTS.set(db, drafts);
  const saveDraft = async (ctx: Ctx, key: string): Promise<{ draft: PolicyDraftView }> => {
    const b = await json<Partial<Content> & { basedOnRev?: number | null }>(ctx);
    const pub = setOf(key).revisions.at(-1) ?? null;
    const base = drafts.get(key) ?? { defaultEffect: pub?.defaultEffect ?? 'allow', shorthand: pub?.shorthand ?? [], cedar: pub?.cedar ?? null };
    const d: PolicyDraftView = {
      scope: key === 'org' ? 'org' : 'environment',
      environmentId: key === 'org' ? null : key.slice(4),
      defaultEffect: key === 'org' ? 'allow' : (b.defaultEffect ?? base.defaultEffect),
      shorthand: b.shorthand ?? base.shorthand,
      cedar: b.cedar === undefined ? base.cedar : b.cedar,
      basedOnRev: b.basedOnRev ?? pub?.rev ?? 0,
      stale: false,
      updatedBy: by,
      updatedAt: iso(Date.now()),
    };
    drafts.set(key, d);
    return { draft: d };
  };
  const row = ({ shorthand: _s, cedar: _c, validation: _v, ...r }: PolicyRevisionDetail) => r;
  const revisions = (key: string) => ({ items: [...setOf(key).revisions].reverse().map(row), nextCursor: null });
  const revisionOf = (key: string, rev: number) => setOf(key).revisions.find((r) => r.rev === rev) ?? notFound(`Policy revision ${rev}`);
  const revert = async (ctx: Ctx, key: string) => {
    const s = setOf(key);
    if (s.managedBy === 'file') return problem(409, 'config_managed', 'Managed by neurouter.yaml', 'These policies are defined in neurouter.yaml; change them there');
    const b = await json<{ rev?: number; message?: string }>(ctx);
    const from = s.revisions.find((r) => r.rev === b.rev);
    if (!from) return notFound(`Policy revision ${b.rev}`);
    const cur = s.revisions.at(-1)!;
    const r = revision(db, key === 'org' ? 'org' : 'env', key === 'org' ? null : key.slice(4), { defaultEffect: from.defaultEffect, shorthand: from.shorthand, cedar: from.cedar }, cur.rev + 1, 'revert', b.message ?? `revert to v${from.rev}`, cur.rev);
    s.revisions.push(r);
    const e = key === 'org' ? null : envOf(key.slice(4));
    if (e) e.policies = r.shorthand;
    return { status: 'published' as const, set: view(key), revision: row(r), warnings: [] };
  };
  const put = async (ctx: Ctx, key: string) => {
    const s = setOf(key);
    if (s.managedBy === 'file') return problem(409, 'config_managed', 'Managed by neurouter.yaml', 'These policies are defined in neurouter.yaml; change them there');
    const b = await json<{ shorthand?: Policy[]; cedar?: string | null; defaultEffect?: 'allow' | 'deny'; message?: string }>(ctx);
    const cur = s.revisions.at(-1);
    const cedar = b.cedar === undefined ? (cur?.cedar ?? null) : b.cedar || null;
    const r = revision(db, key === 'org' ? 'org' : 'env', key === 'org' ? null : key.slice(4), { defaultEffect: b.defaultEffect ?? cur?.defaultEffect ?? 'allow', shorthand: b.shorthand ?? cur?.shorthand ?? [], cedar }, (cur?.rev ?? 0) + 1, 'api', b.message ?? '', cur?.rev ?? null);
    s.revisions.push(r);
    const e = key === 'org' ? null : envOf(key.slice(4));
    if (e) e.policies = r.shorthand;
    return { status: 'published' as const, set: view(key), revision: row(r), warnings: [] };
  };

  return {
    'policies.getEnv': (ctx: Ctx) => {
      const k = keyOf(ctx);
      return k ? view(k) : notFound('Environment');
    },
    'policies.putEnv': async (ctx: Ctx) => {
      const k = keyOf(ctx);
      return k ? put(ctx, k) : notFound('Environment');
    },
    'policies.envRevisions': (ctx: Ctx) => {
      const k = keyOf(ctx);
      return k ? revisions(k) : notFound('Environment');
    },
    'policies.envRevision': (ctx: Ctx) => {
      const k = keyOf(ctx);
      return k ? revisionOf(k, Number(p(ctx, 'rev'))) : notFound('Environment');
    },
    'policies.revertEnv': async (ctx: Ctx) => {
      const k = keyOf(ctx);
      return k ? revert(ctx, k) : notFound('Environment');
    },
    'policies.getOrg': () => view('org'),
    'policies.putOrg': async (ctx: Ctx) => put(ctx, 'org'),
    'policies.orgRevisions': () => revisions('org'),
    'policies.orgRevision': (ctx: Ctx) => revisionOf('org', Number(p(ctx, 'rev'))),
    'policies.revertOrg': async (ctx: Ctx) => revert(ctx, 'org'),
    'policies.validate': async (ctx: Ctx) => {
      const b = await json<{ scope?: 'org' | 'environment'; environmentId?: string; shorthand?: Policy[] }>(ctx);
      return validation(db, { defaultEffect: 'allow', shorthand: b.shorthand ?? [], cedar: null }, b.scope === 'org' ? 'org' : 'env', b.environmentId ?? null);
    },
    // editor drafts: kept per set in memory; the demo has no host policy tools (simulation, analysis)
    'policies.envDraft': (ctx: Ctx) => {
      const k = keyOf(ctx);
      return k ? { draft: drafts.get(k) ?? null } : notFound('Environment');
    },
    'policies.putEnvDraft': async (ctx: Ctx) => {
      const k = keyOf(ctx);
      return k ? saveDraft(ctx, k) : notFound('Environment');
    },
    'policies.deleteEnvDraft': (ctx: Ctx) => {
      const k = keyOf(ctx);
      if (!k) return notFound('Environment');
      drafts.delete(k);
      return new Response(null, { status: 204 });
    },
    'policies.orgDraft': () => ({ draft: drafts.get('org') ?? null }),
    'policies.putOrgDraft': async (ctx: Ctx) => saveDraft(ctx, 'org'),
    'policies.deleteOrgDraft': () => {
      drafts.delete('org');
      return new Response(null, { status: 204 });
    },
    'policies.simulate': () => unavailable('Policy simulation'),
    'policies.simulation': () => unavailable('Policy simulation'),
    'policies.analyze': () => unavailable('Policy analysis'),
    'policies.cedarSchema': (ctx: Ctx) => {
      const s = db.servers.find((x) => x.seed.id === p(ctx, 'id'));
      const b = s?.envs.map((e) => e.build).find((x) => x?.id === p(ctx, 'buildId'));
      if (!s || !b) return notFound('Build');
      const actions = s.tools.map((t) => `  action "${t.name}" in [Action::"tools/call"] appliesTo { principal: [Agent], resource: Tool, context: {} };`);
      return { serverId: s.seed.id, buildId: b.id, buildHash: b.hash, schema: `namespace Neurouter {\n${actions.join('\n')}\n}\n` };
    },
  };
}

function revision(db: MockDb, scope: 'org' | 'env', envId: string | null, c: Content, rev: number, source: PolicyRevisionDetail['source'], message: string, basedOnRev: number | null): PolicyRevisionDetail {
  return {
    id: `pol_${envId ?? 'org'}_${rev}`,
    rev,
    source,
    message,
    hash: `p${rev}${(envId ?? 'org').length}`,
    basedOnRev,
    defaultEffect: c.defaultEffect,
    ruleCount: c.shorthand.length,
    hasCedar: Boolean(c.cedar),
    errorCount: 0,
    createdBy: source === 'migration' ? null : by,
    createdAt: iso(Date.now() - (rev === 1 ? 3 * 86_400_000 : 0)),
    shorthand: c.shorthand,
    cedar: c.cedar,
    validation: validation(db, c, scope, envId),
  };
}
