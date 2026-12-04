/**
 * Contract-2 `search_tools` answers (contract-v2 §4.4): pure helpers for the request (`query` or `queries`), the
 * adaptive cut, honest counts, the weak-match flag and scope near-ties. Contract 1 does not use this module.
 *
 * Parameters were fixed on stored 0.4.1 rankings (127 curated + 49 full-catalog queries) before they were tested
 * with agents: cutting at a score gap of 0.005 kept recall at 0.99 with 3.8 instead of 8 hits per answer; hits within
 * 0.01 of the top count as matches.
 */
import type { ToolDef } from '@neurouter/shared';
import type { ArgIssue } from '../envelope/draft.js';

/** Hits per answer without `limit`: one query, several queries (per query). */
export const SEARCH_DEFAULT_LIMIT = 8;
export const SEARCH_BATCH_DEFAULT_LIMIT = 3;
/** The largest `limit`: one query, several queries (per query). */
export const SEARCH_MAX_LIMIT = 25;
export const SEARCH_BATCH_MAX_LIMIT = 10;
export const SEARCH_MAX_QUERIES = 5;
export const SEARCH_QUERY_CHARS = 500;
export const SEARCH_BATCH_QUERY_CHARS = 300;
/** Ranked candidates looked at per query (counts and the weak flag need more than the hits shown). */
export const SEARCH_DEPTH = 50;
/** Adaptive cut: hits more than this below the top fused score are left out (unless `limit` is given). */
export const ADAPTIVE_GAP = 0.005;
/** Hits within this of the top fused score count as matches (`total_matches`). */
export const MATCH_WINDOW = 0.01;
/** Keyword-only fallback: weak when no top-3 hit covers this share of the query's content words. */
export const WEAK_COVERAGE = 0.2;

export type MatchLabel = 'strong' | 'weak' | 'none';

export interface SearchRequest {
  /** the queries, trimmed */
  queries: string[];
  /** `queries` was used: the answer is grouped per query */
  batch: boolean;
  /** hits per query */
  limit: number;
  /** the agent set `limit` (no adaptive cut) */
  explicit: boolean;
}

export type ParsedSearch = { ok: true; req: SearchRequest } | { ok: false; message: string; issues: ArgIssue[]; next: Array<{ tool: string; args: Record<string, unknown> }> };

const issue = (path: string, keyword: string, message: string): ArgIssue => ({ path, keyword, params: {}, message });

/** `{query}` or `{queries}` (exactly one), and `limit` (hits per query). */
export function parseSearchArgs(args: Record<string, unknown>, tool: string): ParsedSearch {
  const hasQuery = args.query !== undefined && args.query !== null;
  const hasQueries = args.queries !== undefined && args.queries !== null;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter((x) => x.length > 0 && x.length <= SEARCH_BATCH_QUERY_CHARS);
  if (hasQuery && hasQueries) {
    const merged = [...new Set([...strings(args.query), ...strings(args.queries)])].slice(0, SEARCH_MAX_QUERIES);
    const message = 'search_tools takes query or queries, not both';
    return { ok: false, message, issues: [issue('/queries', 'not', 'pass query (one operation) or queries (one per operation), not both')], next: merged.length ? [{ tool, args: { queries: merged } }] : [] };
  }
  if (!hasQuery && !hasQueries) {
    const message = 'search_tools needs query (one operation) or queries (one per operation)';
    return { ok: false, message, issues: [issue('', 'required', 'query or queries is required')], next: [] };
  }
  const explicit = Number.isInteger(args.limit);
  if (hasQuery) {
    const q = typeof args.query === 'string' ? args.query.trim() : '';
    if (!q || q.length > SEARCH_QUERY_CHARS) {
      const message = `search_tools needs a query of 1–${SEARCH_QUERY_CHARS} characters`;
      return { ok: false, message, issues: [issue('/query', q ? 'maxLength' : 'minLength', `must be 1–${SEARCH_QUERY_CHARS} characters`)], next: [] };
    }
    const limit = explicit ? clamp(args.limit as number, 1, SEARCH_MAX_LIMIT) : SEARCH_DEFAULT_LIMIT;
    return { ok: true, req: { queries: [q], batch: false, limit, explicit } };
  }
  const raw = args.queries;
  const valid = strings(raw);
  const shapeOk = Array.isArray(raw) && raw.length >= 1 && raw.length <= SEARCH_MAX_QUERIES && valid.length === raw.length;
  if (!shapeOk) {
    const message = `search_tools needs queries: 1–${SEARCH_MAX_QUERIES} strings of 1–${SEARCH_BATCH_QUERY_CHARS} characters, one per operation`;
    const fixed = [...new Set(valid)].slice(0, SEARCH_MAX_QUERIES);
    return { ok: false, message, issues: [issue('/queries', Array.isArray(raw) ? (raw.length > SEARCH_MAX_QUERIES ? 'maxItems' : 'items') : 'type', message)], next: fixed.length ? [{ tool, args: { queries: fixed } }] : [] };
  }
  const n = valid.length;
  const limit = explicit ? clamp(args.limit as number, 1, n > 1 ? SEARCH_BATCH_MAX_LIMIT : SEARCH_MAX_LIMIT) : n > 1 ? SEARCH_BATCH_DEFAULT_LIMIT : SEARCH_DEFAULT_LIMIT;
  return { ok: true, req: { queries: valid, batch: true, limit, explicit } };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** What the answer helpers need from one ranked hit. */
export interface RankedHit {
  name: string;
  title: string;
  description: string;
  score: number;
  similarity?: number | null;
  /** the API tool behind the hit (absent for ops tools) */
  tool?: ToolDef;
}

/**
 * The adaptive cut: hits down to ADAPTIVE_GAP below the top API hit, between 1 and `max`. Ops tools (no `tool`) ranked
 * among them stay.
 */
export function adaptiveCount(hits: readonly RankedHit[], max: number): number {
  const top = hits.find((h) => h.tool)?.score;
  if (top === undefined) return Math.min(hits.length, max);
  let n = 0;
  for (const h of hits.slice(0, max)) {
    if (h.tool && h.score < top - ADAPTIVE_GAP) break;
    n++;
  }
  return Math.max(1, Math.min(n, hits.length));
}

/** Matches: API hits within MATCH_WINDOW of the top API hit, plus the ops tools found. */
export function matchCount(hits: readonly RankedHit[]): number {
  const api = hits.filter((h) => h.tool);
  if (!api.length) return hits.length;
  const top = api[0]!.score;
  return api.filter((h) => h.score >= top - MATCH_WINDOW).length + (hits.length - api.length);
}

/* ------------------------------------------------------------------------------------------- weak match */

const STOP = new Set(
  'a an the of for to in on by and or with from my me i is are be it its this that all any each list get show find retrieve fetch tell give look up details detail include including id ids name names their them what which who whose please using via api there current'.split(
    ' ',
  ),
);

function stems(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

/**
 * Share of the query's content words found in a tool's name, title and description (a 5-letter prefix match for long
 * words). `ignore`: words that say nothing about the operation (the API's own name).
 */
export function coverage(query: string, t: { name: string; title?: string; description: string }, ignore: ReadonlySet<string> = new Set()): number {
  const words = [...new Set(stems(query))].filter((w) => !STOP.has(w) && !ignore.has(w) && !/^\d+$/.test(w) && w.length > 2);
  if (!words.length) return 1;
  const hay = new Set(stems(`${t.name} ${t.title ?? ''} ${t.description}`));
  const hit = (w: string) => hay.has(w) || (w.length >= 5 && [...hay].some((h) => h.length >= 5 && h.startsWith(w.slice(0, 5))));
  return words.filter(hit).length / words.length;
}

/** Words of a server's slug and name (`stripe-api` → stripe), left out of the coverage rule. */
export function serverWords(...names: string[]): Set<string> {
  return new Set(names.flatMap((n) => stems(n)));
}

/**
 * Whether the hits fit the query. `none`: no hit at all. With embeddings and a calibrated floor (`floor`), the best
 * cosine similarity of the top 3 API hits decides; keyword-only (or no floor for the embedder): the best top-3
 * keyword coverage. A result of ops tools only (a "neurouter" query) is strong.
 */
export function matchLabel(query: string, hits: readonly RankedHit[], opts: { mode: string; floor: number | null; ignore?: ReadonlySet<string> }): MatchLabel {
  if (!hits.length) return 'none';
  const api = hits.filter((h) => h.tool).slice(0, 3);
  if (!api.length) return 'strong';
  if (opts.mode === 'hybrid' && opts.floor !== null) return Math.max(...api.map((h) => h.similarity ?? 0)) < opts.floor ? 'weak' : 'strong';
  return Math.max(...api.map((h) => coverage(query, h, opts.ignore))) < WEAK_COVERAGE ? 'weak' : 'strong';
}

/* ------------------------------------------------------------------------------------------- scope ties */

const SCOPE_LABELS: Record<string, string> = {
  user: 'the authenticated user',
  users: 'a user by name',
  orgs: 'an organization',
  organizations: 'an organization',
  repos: 'a repository',
  repositories: 'a repository',
  enterprises: 'an enterprise',
  teams: 'a team',
  projects: 'a project',
  accounts: 'an account',
  workspaces: 'a workspace',
};

/** `/repos/{owner}/{repo}/codespaces/secrets` → scope `repos/{owner}/{repo}`, rest `codespaces/secrets` (params as `{}`). */
export function scopeSplit(t: ToolDef): { method: string; scope: string; head: string; params: string[]; rest: string } | null {
  if (t.binding.type !== 'http') return null;
  const parts = t.binding.pathTemplate.split('/').filter(Boolean);
  if (parts.length < 2 || parts[0]!.startsWith('{')) return null;
  let i = 1;
  while (i < parts.length && parts[i]!.startsWith('{')) i++;
  const rest = parts.slice(i).map((p) => (p.startsWith('{') ? '{}' : p)).join('/');
  if (!rest) return null;
  const params = parts.slice(1, i).map((p) => p.replace(/[{}]/g, ''));
  return { method: t.binding.method.toUpperCase(), scope: parts.slice(0, i).join('/'), head: parts[0]!.toLowerCase(), params, rest };
}

/**
 * Scope variants among the top hits: API hits within ADAPTIVE_GAP of the top hit that do the same operation (method
 * and path after the owner) as the top hit, for another owner (the authenticated user, a user, an organization, a
 * repository, an enterprise). Never list vs get (different paths). Null when there are fewer than two.
 */
export function scopeTie(hits: readonly RankedHit[]): { tools: string[]; differs_by: string } | null {
  const api = hits.filter((h) => h.tool);
  const top = api[0];
  if (!top) return null;
  const base = scopeSplit(top.tool!);
  if (!base) return null;
  const group: Array<{ name: string; split: NonNullable<ReturnType<typeof scopeSplit>> }> = [{ name: top.name, split: base }];
  for (const h of api.slice(1)) {
    if (h.score < top.score - ADAPTIVE_GAP || group.length >= 4) break;
    const s = scopeSplit(h.tool!);
    if (s && s.method === base.method && s.rest === base.rest && !group.some((g) => g.split.scope === s.scope)) group.push({ name: h.name, split: s });
  }
  if (group.length < 2) return null;
  const label = (s: NonNullable<ReturnType<typeof scopeSplit>>) => `${SCOPE_LABELS[s.head] ?? `/${s.scope}`}${s.params.length ? ` (${s.params.join(', ')})` : ''}`;
  return { tools: group.map((g) => g.name), differs_by: `scope: ${group.map((g) => `${g.name} → ${label(g.split)}`).join('; ')}` };
}

/**
 * `page.total` of a search answer: the hits shown when no group has more; else the sum over the groups of their
 * matches, at least what each shows (a weak group counts only its hits over the floor in `total_matches` but may show
 * more), so the total is never below `page.count`; null when a group hit the search depth (the count is unknown).
 */
export function searchPageTotal(groups: Array<{ total: number; shown: number; more: number }>, capped: boolean): number | null {
  const count = groups.reduce((n, g) => n + g.shown, 0);
  if (!groups.some((g) => g.more > 0)) return count;
  return capped ? null : groups.reduce((n, g) => n + Math.max(g.total, g.shown), 0);
}
