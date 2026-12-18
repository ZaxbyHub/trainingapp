// retrieval/config.ts — hybrid retrieval configuration (issue #65, B7).
//
// Separate evidence scales. Sigmoid scores come from the trained Ettin
// head. For hybrid search use BGE cosine on normalized vectors. RRF scores
// are ordinal and must never be compared to either floor (ADR-0007).

export interface RetrievalConfig {
  /** Final result slice (`retrieval.topK`); per-leg fetch is topK * candidateMultiplier. */
  topK: number;
  /** Over-retrieval factor per leg and the reranker candidate window size. */
  candidateMultiplier: number;
  /** Capability gate. Explicit env false also forbids per-query opt-in. */
  rerank: boolean;
  /** Default request when the user has not chosen a mode. */
  rerankDefault: boolean;
  /** Reciprocal Rank Fusion constant: score += 1/(rrfK + rank + 1). */
  rrfK: number;
  /** Calibrated floor on reranker sigmoid scores (scores < floor are dropped). */
  relevanceFloor: number;
  /** Minimum BGE cosine for fused retrieval without a scorer. */
  hybridFloor: number;
  /** C4 (issue #71) packs.recency.floor: multiplier floor reached at floorMonths age. */
  packsRecencyFloor: number;
  /** C4 (issue #71) packs.recency.floorMonths: age (30.44-day months) at which the floor is reached. */
  packsRecencyFloorMonths: number;
  /** C4 (issue #71) packs.recency.halfLifeMonths: RESERVED for the optional exponential variant; NOT wired. */
  packsRecencyHalfLifeMonths: number;
}

export const RETRIEVAL_TOPK_ENV = 'TRAININGAPP_RETRIEVAL_TOPK';
export const RETRIEVAL_CANDIDATE_MULTIPLIER_ENV = 'TRAININGAPP_RETRIEVAL_CANDIDATE_MULTIPLIER';
export const RETRIEVAL_RERANK_ENV = 'TRAININGAPP_RETRIEVAL_RERANK';
export const RETRIEVAL_RRF_K_ENV = 'TRAININGAPP_RETRIEVAL_RRF_K';
export const RETRIEVAL_HYBRID_FLOOR_ENV = 'TRAININGAPP_RETRIEVAL_HYBRID_FLOOR';
export const RETRIEVAL_RELEVANCE_FLOOR_ENV = 'TRAININGAPP_RETRIEVAL_RELEVANCE_FLOOR';
export const PACKS_RECENCY_FLOOR_ENV = 'TRAININGAPP_PACKS_RECENCY_FLOOR';
export const PACKS_RECENCY_FLOOR_MONTHS_ENV = 'TRAININGAPP_PACKS_RECENCY_FLOOR_MONTHS';
export const PACKS_RECENCY_HALF_LIFE_MONTHS_ENV = 'TRAININGAPP_PACKS_RECENCY_HALF_LIFE_MONTHS';

/**
 * Calibrated on the ettin-reranker-32m-v1 cross-encoder over the A4 tier-0
 * eval set (positives = expected-document chunks, negatives = other docs);
 * procedure and results in docs/adr/0007-relevance-floor-calibration.md.
 * Must stay in lockstep with the ADR's `floor:` line (pinned by C2).
 */
export const CALIBRATED_RELEVANCE_FLOOR = 0.999070998058581;
export const CALIBRATED_HYBRID_FLOOR = 0.6431916803121567;

export const DEFAULT_RETRIEVAL_CONFIG: Readonly<RetrievalConfig> = Object.freeze({
  topK: 10,
  candidateMultiplier: 3,
  rerank: true,
  rerankDefault: false,
  rrfK: 60,
  relevanceFloor: CALIBRATED_RELEVANCE_FLOOR,
  hybridFloor: CALIBRATED_HYBRID_FLOOR,
  packsRecencyFloor: 0.85,
  packsRecencyFloorMonths: 18,
  packsRecencyHalfLifeMonths: 9,
});

const POSITIVE_INT_PATTERN = /^\d+$/;

// Upper sanity bounds (PRR-011, PR #102 review): an unbounded topK (or
// multiplier) turns legK = topK * multiplier into an absurd vec0 KNN `k`
// (e.g. ~3e9 from TOPK=999999999). Out-of-range values fall back to the
// default, matching the established per-key invalid-input behavior.
const TOPK_MAX = 1000;
const CANDIDATE_MULTIPLIER_MAX = 100;
const RRF_K_MAX = 10000;
const FLOOR_MONTHS_MAX = 1200;

function positiveInt(value: string | undefined, fallback: number, max: number): number {
  if (value !== undefined && POSITIVE_INT_PATTERN.test(value)) {
    const parsed = Number.parseInt(value, 10);
    if (parsed >= 1 && parsed <= max) return parsed;
  }
  return fallback;
}

function boolOrFallback(value: string | undefined, fallback: boolean): boolean {
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return fallback;
}

function floorOrFallback(
  value: string | undefined,
  fallback: number,
  opts: { inclusiveMax?: boolean } = {},
): number {
  if (value !== undefined && value.length > 0) {
    const parsed = Number.parseFloat(value);
    const maxOk = opts.inclusiveMax ? parsed <= 1 : parsed < 1;
    if (Number.isFinite(parsed) && parsed >= 0 && maxOk) return parsed;
  }
  return fallback;
}

/** Resolve the retrieval config from an env-like record (defaults on invalid input). */
export function resolveRetrievalConfig(env?: Record<string, string | undefined>): RetrievalConfig {
  const source = env ?? process.env;
  return {
    topK: positiveInt(source[RETRIEVAL_TOPK_ENV], DEFAULT_RETRIEVAL_CONFIG.topK, TOPK_MAX),
    candidateMultiplier: positiveInt(
      source[RETRIEVAL_CANDIDATE_MULTIPLIER_ENV],
      DEFAULT_RETRIEVAL_CONFIG.candidateMultiplier,
      CANDIDATE_MULTIPLIER_MAX,
    ),
    rerank: boolOrFallback(source[RETRIEVAL_RERANK_ENV], DEFAULT_RETRIEVAL_CONFIG.rerank),
    rerankDefault: boolOrFallback(source[RETRIEVAL_RERANK_ENV], DEFAULT_RETRIEVAL_CONFIG.rerankDefault),
    rrfK: positiveInt(source[RETRIEVAL_RRF_K_ENV], DEFAULT_RETRIEVAL_CONFIG.rrfK, RRF_K_MAX),
    hybridFloor: floorOrFallback(source[RETRIEVAL_HYBRID_FLOOR_ENV], DEFAULT_RETRIEVAL_CONFIG.hybridFloor),
    relevanceFloor: floorOrFallback(
      source[RETRIEVAL_RELEVANCE_FLOOR_ENV],
      DEFAULT_RETRIEVAL_CONFIG.relevanceFloor,
    ),
    packsRecencyFloor: floorOrFallback(
      source[PACKS_RECENCY_FLOOR_ENV],
      DEFAULT_RETRIEVAL_CONFIG.packsRecencyFloor,
      // The OpenAPI contract allows floor = 1.0 (no decay); unlike the
      // reranker relevanceFloor, the recency floor's maximum is inclusive.
      { inclusiveMax: true },
    ),
    packsRecencyFloorMonths: positiveInt(
      source[PACKS_RECENCY_FLOOR_MONTHS_ENV],
      DEFAULT_RETRIEVAL_CONFIG.packsRecencyFloorMonths,
      FLOOR_MONTHS_MAX,
    ),
    packsRecencyHalfLifeMonths: positiveInt(
      source[PACKS_RECENCY_HALF_LIFE_MONTHS_ENV],
      DEFAULT_RETRIEVAL_CONFIG.packsRecencyHalfLifeMonths,
      FLOOR_MONTHS_MAX,
    ),
  };
}
