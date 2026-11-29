/** Per-model options (backend §11.2). All three Phase 1 models produce 384-dim vectors. */
export interface ModelProfile {
  pooling: 'cls' | 'mean';
  /** Prepended to queries (not to documents). */
  queryPrefix: string;
  dims: number;
}

const RETRIEVAL_PREFIX = 'Represent this sentence for searching relevant passages: ';

export const DEFAULT_EMBEDDING_MODEL = 'onnx-community/granite-embedding-small-english-r2-ONNX';

export const MODEL_PROFILES: Readonly<Record<string, ModelProfile>> = {
  [DEFAULT_EMBEDDING_MODEL]: { pooling: 'cls', queryPrefix: '', dims: 384 },
  'Snowflake/snowflake-arctic-embed-s': { pooling: 'cls', queryPrefix: RETRIEVAL_PREFIX, dims: 384 },
  'Xenova/bge-small-en-v1.5': { pooling: 'cls', queryPrefix: RETRIEVAL_PREFIX, dims: 384 },
};

/** Unknown models: mean pooling, no prefix, dims from config. */
export function modelProfile(model: string, dims: number): ModelProfile {
  return MODEL_PROFILES[model] ?? { pooling: 'mean', queryPrefix: '', dims };
}

/**
 * "No strong match" floors for `search_tools` (contract 2): below this best top-3 cosine similarity (2 decimals) a
 * hybrid search reports `match: "weak"`. Per model and dtype, because the similarity scale is model-specific;
 * re-check when the model changes. granite-embedding-small-english-r2 q8: on 168 short agent-style queries (12 with
 * no fitting tool) the best top-3 similarity separated "nothing fits" with AUC 0.99; a floor of 0.86 flagged 11 of
 * the 12 and 4 of the 156 answerable queries. It does not transfer to long natural-language prompts.
 */
export const WEAK_SIMILARITY_FLOORS: Readonly<Record<string, Partial<Record<string, number>>>> = {
  [DEFAULT_EMBEDDING_MODEL]: { q8: 0.86 },
};

/** The calibrated floor for a model and dtype; an explicit override (0..1) wins, 0 turns the similarity rule off. */
export function weakSimilarityFloor(model: string, dtype: string, override?: number): number | null {
  if (override !== undefined) return override > 0 ? override : null;
  return WEAK_SIMILARITY_FLOORS[model]?.[dtype] ?? null;
}
