import type { Kysely } from 'kysely';
import type { MainDB } from '../../kernel/db/schema.js';
import type { Embedder } from './embedder.js';
import { fuseRankings } from './hybrid.js';
import type { KeywordIndex } from './keyword-index.js';
import type { VectorHit, VectorIndex } from './vector-index.js';

/** Candidates taken from each ranked list before fusion. */
export const LIST_DEPTH = 50;

export type SearchMode = 'hybrid' | 'keyword';

export interface RankedTool {
  id: string;
  name: string;
  score: number;
  /**
   * Cosine similarity of the query and the tool document (1 − cosine distance, 2 decimals) when the tool is in the
   * vector list; null in keyword mode or when only the keyword list found it. The scale is specific to the embedding
   * model: compare it only with a floor calibrated for that model (`weakSimilarityFloor`).
   */
  similarity: number | null;
}

export interface ToolSearchOptions {
  /**
   * Below this best top-3 similarity a hybrid search has no strong match (the embedder's calibrated floor, see
   * `weakSimilarityFloor`); null: not calibrated for the configured embedder (the keyword-coverage rule applies).
   */
  weakSimilarity?: number | null;
}

/**
 * Tool search (§9.4, COPY/ADAPT Hub search.service): the caller passes the ACL-allowed tool ids
 * (visible tools of the build the principal may call), nothing else is ever scored (ACL before
 * ranking). Keyword list (FTS5 bm25 / ts_rank_cd) + vector list (cosine over local embeddings,
 * skipped until the model is ready) fused by RRF (k = 60) + exact-name boost.
 */
export class ToolSearchService {
  constructor(
    private readonly db: Kysely<MainDB>,
    private readonly keyword: KeywordIndex,
    private readonly vectors: VectorIndex | null = null,
    private readonly embedder: Embedder | null = null,
    private readonly log?: { debug: (o: object, m: string) => void },
    private readonly opts: ToolSearchOptions = {},
  ) {}

  mode(): SearchMode {
    return this.vectors && this.embedder?.status() === 'ready' ? 'hybrid' : 'keyword';
  }

  /** The "no strong match" similarity floor of the configured embedder (null: use the keyword-coverage rule). */
  weakSimilarity(): number | null {
    return this.opts.weakSimilarity ?? null;
  }

  private async vectorList(query: string, ids: readonly string[]): Promise<VectorHit[]> {
    if (!this.vectors || !this.embedder || this.embedder.status() !== 'ready') return [];
    try {
      // a partly embedded tool set (a rebuild or compiler upgrade being indexed in the background) skews the fusion:
      // the embedded tools get two ranks, the others one, so e.g. admin channel tools outranked
      // `conversations_history` for "read channel history". Keyword-only until the whole allowed set is embedded.
      if (this.vectors.covered && (await this.vectors.covered(ids, this.embedder.modelId)) < ids.length) return [];
      const q = await this.embedder.embedQuery(query);
      return await this.vectors.search(q, ids, this.embedder.modelId, LIST_DEPTH);
    } catch (err) {
      this.log?.debug({ err }, 'vector search skipped; keyword-only for this request');
      return [];
    }
  }

  /** `allowed`: tool row id → exposed name. */
  async search(query: string, allowed: ReadonlyMap<string, string>, limit: number): Promise<{ ranked: RankedTool[]; mode: SearchMode }> {
    const ids = [...allowed.keys()];
    if (!ids.length) return { ranked: [], mode: this.mode() };
    const q = query.trim().toLowerCase();
    const [kw, vecHits] = await Promise.all([this.keyword.search(query, ids, LIST_DEPTH), this.vectorList(query, ids)]);
    const vec = vecHits.map((h) => h.toolId);
    const similarity = new Map(vecHits.map((h) => [h.toolId, Math.round((1 - h.distance) * 100) / 100]));
    const exact = new Set(ids.filter((id) => allowed.get(id)?.toLowerCase() === q || allowed.get(id)?.toLowerCase() === q.replace(/\s+/g, '_')));
    const mode: SearchMode = vec.length ? 'hybrid' : 'keyword';
    const fused = fuseRankings({ lists: [kw.map((h) => h.toolId), vec], allowed: new Set(ids), names: new Map(allowed), exact, limit: Math.max(limit * 3, 25) });
    // name-coverage boost: prefer tools whose name words are all asked for (create an issue → issues_create
    // before issues_create_comment). Small enough to only reorder near-ties of the fused ranking.
    const qWords = new Set(stemWords(query));
    // P1b-10: the stems make `user` and `users` one word, so the boost cannot tell the single-record tool from the
    // list (and a keyword rank that counts how often a description repeats the word then decides). A tenth as much
    // again for name words in the very form the query uses: "the current user" → get_user, "list users" → get_users.
    const qForms = new Set(nameWords(query));
    const ranked = fused
      .map((c) => {
        const name = allowed.get(c.id) ?? '';
        const covered = nameCoverage(qWords, name);
        const forms = nameWords(name).filter((w) => !NAME_STOP.has(w));
        const sameForm = forms.length ? forms.filter((w) => qForms.has(w)).length / forms.length : 0;
        return { ...c, score: c.score + covered * 0.01 + sameForm * 0.001 };
      })
      .sort((a, b) => b.score - a.score || (allowed.get(a.id) ?? '').localeCompare(allowed.get(b.id) ?? ''))
      .slice(0, limit);
    return { mode, ranked: ranked.map((c) => ({ id: c.id, name: allowed.get(c.id) ?? '', score: Math.round(c.score * 1e6) / 1e6, similarity: similarity.get(c.id) ?? null })) };
  }
}

/** Connector words that carry no meaning in tool names (`issues_list_for_repo`). */
const NAME_STOP = new Set(['for', 'by', 'in', 'of', 'the', 'a', 'an', 'to', 'on', 'and', 'or', 'with', 'from']);

/**
 * The share of a tool name's words (stems, connector words left out) that the query words ask for: 1 when the query
 * names every word of the tool (`delete a repository` → `repos_delete`). `queryWords`: `new Set(stemWords(query))`.
 */
export function nameCoverage(queryWords: ReadonlySet<string>, name: string): number {
  const all = stemWords(name).filter((w) => !NAME_STOP.has(w));
  // a word the name repeats (`get_topups_topup`) counts once
  const words = [...new Set(all)];
  // the HTTP verb a name starts with (`post_customers`): the intent words agents use ask for it
  const verb = all[0];
  const intent = (w: string) => w === verb && (HTTP_VERB_INTENTS[w]?.some((i) => queryWords.has(i)) ?? false);
  const hit = (w: string) => queryWords.has(w) || intent(w) || [...queryWords].some((q) => q.length >= 4 && w.length >= 4 && (q.startsWith(w) || w.startsWith(q)));
  return words.length ? words.filter(hit).length / words.length : 0;
}

/**
 * HTTP-verb-prefixed names (`post_customers`, `delete_customers_customer`): the verb a name starts with is asked for
 * by the intent words agents use ("create a customer" → post_customers). Stems (`stemWords`). Not `get`: many
 * catalogs use it as an ordinary verb (`get_customer`), and "find orders of a customer" must stay `list_orders`.
 */
const HTTP_VERB_INTENTS: Readonly<Record<string, readonly string[]>> = {
  post: ['create', 'add', 'new', 'make', 'send', 'submit', 'insert'],
  put: ['update', 'replace', 'set', 'edit', 'change', 'modify', 'upsert'],
  patch: ['update', 'edit', 'change', 'modify', 'set'],
  delete: ['remove', 'destroy', 'erase', 'drop'],
};

/** Lower-cased words as written (`get_users` → get, users). */
function nameWords(s: string): string[] {
  return s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** Lower-cased word stems (`issues_create` → issue, create). */
export function stemWords(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}
