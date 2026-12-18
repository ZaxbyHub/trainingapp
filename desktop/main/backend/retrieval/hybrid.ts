// retrieval/hybrid.ts — the B7 hybrid retrieval pipeline (issue #65).
//
// Pipeline: query embedding (injected EmbeddingSurface) -> vec0 KNN top-legK
// UNION chunks_fts FTS5 top-legK -> Reciprocal Rank Fusion (score +=
// 1/(rrfK + rank + 1), dedup by chunk id — same formula as the browser fusion
// web_ui/src/lib/search/rrf-fusion.ts and the Python reference utils.py
// rrf_fuse) -> recencyWeight(chunk) multiplier -> optional worker cross-encoder
// rerank over the fused window (reranker scores REPLACE the fused scores;
// window-out candidates are dropped; the calibrated relevanceFloor applies to
// reranker scores ONLY) -> topK slice.
//
// C4 (issue #71) adds a pack-aware stage BEFORE that hook: fused candidates
// are screened through pack version precedence (inactive-pack exclusion +
// cross-pack chunk_id dedup with publishedAt/semver/id precedence) and the
// linear recency multiplier (retrieval/recency.ts), then the frozen
// recencyWeight hook still applies (exactly 1 by default, so pack-free
// stores rank bit-identically to the B7 pipeline).
//
// better-sqlite3 is synchronous, so the store legs run on the calling thread;
// the reranker (ONNX inference) runs in a dedicated worker thread
// (retrieval/reranker.ts + rerank-worker.ts) — never on the main/event-loop
// thread (the web_ui defect this design must not reproduce,
// web_ui/src/lib/search/reranker.ts:187-233).
import { StoreUnavailableError, type StoreHandle } from '../store/sqlite-store.js';
import type { EmbeddingSurface } from '../ingest/embedder.js';
import { applyRecencyPrior, precedenceWinner, type PackClaim } from './recency.js';
import { DEFAULT_RETRIEVAL_CONFIG } from './config.js';
import { normalizeForSearch } from '../ingest/normalize.js';

/** One retrieved chunk with its final score (fused RRF*recency, or reranker). */
export interface RetrievedChunk {
  chunkId: string;
  pageNumber?: number;
  text: string;
  source: string;
  score: number;
  /** C4 (issue #71): pack attribution of the precedence-winning claim; null for unpackaged chunks. */
  packId?: string | null;
  packVersion?: string | null;
  packPublishedAt?: string | null;
}

/** Cross-encoder scoring surface (implemented by the worker-backed reranker). */
export interface RerankerSurface {
  score(query: string, candidates: string[]): Promise<number[]>;
}

export interface HybridRetrievalOptions {
  store: StoreHandle;
  /** Reject a retired store before the first native read after embedding. */
  assertStoreActive?: () => void;
  embedder: EmbeddingSurface;
  /** Final slice; default 10 (the browser balanced preset). */
  topK?: number;
  /** Per-leg fetch and rerank window K = topK * candidateMultiplier; default 3. */
  candidateMultiplier?: number;
  /** RRF constant; default 60. */
  rrfK?: number;
  reranker?: RerankerSurface | null;
  /** Floor on RERANKER scores only; rows with score < floor are dropped (== floor kept). */
  relevanceFloor?: number;
  hybridFloor?: number;
  /** Recency multiplier per fused chunk; default recencyWeight (inert until C4/#71). */
  recency?: (chunk: RetrievedChunk) => number;
  /** C4 (issue #71) packs.recency.floor override; default 0.85 (recency.ts). */
  packsRecencyFloor?: number;
  /** C4 (issue #71) packs.recency.floorMonths override; default 18 (recency.ts). */
  packsRecencyFloorMonths?: number;
}

export interface RetrievedChunkAttribution {
  packId?: string | null;
  packVersion?: string | null;
  packPublishedAt?: string | null;
}

/**
 * Per-query retrieval options (settings-wiring-honesty). `rerank: false` skips
 * the reranker for this query only — the fused path, exactly the
 * rerank-disabled semantics. Omitted or true keeps the surface's own choice.
 */
export interface RetrievalQueryOptions {
  rerank?: boolean;
}

export interface RetrievalSurface {
  search(
    query: string,
    nResults?: number,
    options?: RetrievalQueryOptions,
  ): Promise<
    Array<{
      text: string;
      source: string;
      similarity: number;
      /** Per-request decision, independent of subsequent worker failures. */
      evidenceMode?: 'hybrid' | 'ettin' | 'unfiltered';
      chunkId?: string;
      pageNumber?: number;
    } & RetrievedChunkAttribution>
  >;
  /**
   * Live reranker capability for settings and legacy surfaces only.
   * Results from this implementation carry their own evidenceMode.
   */
  readonly floorActive?: boolean;
  /**
   * settings-wiring-honesty: the rerank choice this surface was configured
   * with (desktop default hybrid, explicit env true opts in) — the value a query
   * follows when the user has not explicitly set rag_reranking_enabled.
   * Optional. Custom surfaces inherit the shared hybrid default.
   */
  readonly rerankDefault?: boolean;
}

/** Reciprocal Rank Fusion over ranked chunk-id legs; dedup by chunk id. */
export function rrfFuse(vectorLeg: string[], ftsLeg: string[], rrfK: number): Map<string, number> {
  const fused = new Map<string, number>();
  for (const [rank, chunkId] of vectorLeg.entries()) {
    fused.set(chunkId, (fused.get(chunkId) ?? 0) + 1 / (rrfK + rank + 1));
  }
  for (const [rank, chunkId] of ftsLeg.entries()) {
    fused.set(chunkId, (fused.get(chunkId) ?? 0) + 1 / (rrfK + rank + 1));
  }
  return fused;
}

/**
 * C4 (issue #71) extension point: recency/version weighting of fused chunks.
 * Inert by contract until Knowledge Pack precedence lands — exactly 1 for
 * every input, asserted by C6.
 */
export function recencyWeight(_chunk: unknown): number {
  return 1;
}

/**
 * FTS5 MATCH does not accept raw user syntax safely (quotes, `*`, `AND`/`OR`/
 * `NOT`/`NEAR`, `^`, `:` are all operators). Whole-token operators are dropped;
 * every other token is normalized and its inner hazard characters are
 * STRIPPED while the term itself is KEPT, emitted as a double-quoted phrase
 * (pr323 review PRR-003: dropping the whole token deleted terms the base
 * build matched — smart-quoted pastes lost their entire lexical leg). Tokens
 * reduced to nothing by the strip are skipped; a query reduced to nothing
 * yields an empty FTS leg instead of a thrown syntax error.
 */
export function sanitizeFtsQuery(query: string): string | null {
  const operators = new Set(['and', 'or', 'not', 'near']);
  const terms: string[] = [];
  for (const raw of query.split(/\s+/)) {
    // Normalize BEFORE the operator/forbidden-character checks (critic r1: NFKC can
    // produce ASCII specials from fullwidth forms, e.g. U+FF02 -> '"'; evaluating the
    // checks on the normalized token keeps FTS syntax hazards out).
    const normalized = normalizeForSearch(raw);
    if (normalized.length === 0) continue;
    const lowered = normalized.toLowerCase();
    if (operators.has(lowered)) continue;
    // pr323 review PRR-003: normalization FOLDS typographic quotes into the
    // guarded ASCII chars (U+201C/U+201D/U+FF02 -> '"'), so dropping the token
    // here silently deleted terms the base build kept and matched (a smart-
    // quoted "efficacy" paste lost its whole lexical leg). Keep the term:
    // strip the hazardous characters from WITHIN the token (FTS5 doubles an
    // inner quote inside a quoted phrase; we remove rather than rely on
    // tokenizer-specific escaping), then emit the quoted remainder. Tokens
    // reduced to nothing by the strip are skipped.
    const sanitized = normalized.replace(/["*():^&]/g, '');
    if (sanitized.length === 0) continue;
    terms.push(`"${sanitized}"`);
  }
  if (terms.length === 0) return null;
  return terms.join(' ');
}

interface ChunkRow {
  pageNumber: number | null;
  id: string;
  text: string;
  path: string;
  /** Pack attribution resolved by claimant: the doc_claims 'pack:<id>' rows joined to ACTIVE packs, with the legacy docs.pack_id used only when the doc has no claim row of any kind. Null for user-claimed or unpackaged docs. */
  packId: string | null;
  /** Active pack-version attribution; null when the claimant pack has no active version or the doc is unpackaged. */
  packVersion: string | null;
  packPublishedAt: string | null;
}

function loadChunkRows(store: StoreHandle, chunkIds: string[]): Map<string, ChunkRow[]> {
  // C4 (issue #71) + #278 claimants join. Pack attribution resolves from
  // doc_claims: each 'pack:<id>' claim row LEFT JOINs its pack's ACTIVE
  // versions (one row per active pack version — the engineered both-active
  // state stays a multi-claim input to the precedence prior; no GROUP BY).
  // The legacy docs.pack_id path survives only through the independent
  // NOT EXISTS branch, used when the doc has NO claim row of ANY kind —
  // fixtures that seed raw docs.pack_id keep today's semantics, while any
  // claim (a surviving 'user' claim included) suppresses the fallback so a
  // stale docs.pack_id can never be resurrected after claim-aware removal.
  // A pack claim whose pack has no active row yields packId set with NULL
  // version fields -> the prior drops the chunk as an orphan; a user-only
  // claim yields NULL pack fields (neutral).
  const rows = new Map<string, ChunkRow[]>();
  if (chunkIds.length === 0) return rows;
  const placeholders = chunkIds.map(() => '?').join(', ');
  const found = store.db
    .prepare(
      `SELECT c.id AS id, c.text AS text, c.page_number AS pageNumber, d.path AS path,
              COALESCE(substr(dc.claimant, 6), legacy.packId) AS packId,
              COALESCE(p.version, legacy.packVersion) AS packVersion,
              COALESCE(p.published_at, legacy.packPublishedAt) AS packPublishedAt
       FROM chunks c
       JOIN docs d ON c.doc_id = d.id
       LEFT JOIN doc_claims dc ON dc.doc_id = d.id AND dc.claimant LIKE 'pack:%'
       LEFT JOIN packs p ON p.id = substr(dc.claimant, 6) AND p.active = 1
       LEFT JOIN (
           SELECT d0.id AS doc_id, d0.pack_id AS packId,
                  lp.version AS packVersion, lp.published_at AS packPublishedAt
           FROM docs d0
           LEFT JOIN packs lp ON lp.id = d0.pack_id AND lp.active = 1
           WHERE NOT EXISTS (SELECT 1 FROM doc_claims ac WHERE ac.doc_id = d0.id)
       ) legacy ON legacy.doc_id = d.id
       WHERE c.id IN (${placeholders})`,
    )
    .all(...chunkIds) as Array<ChunkRow>;
  for (const row of found) {
    const list = rows.get(row.id);
    if (list) list.push(row);
    else rows.set(row.id, [row]);
  }
  return rows;
}

/**
 * The hybrid pipeline. Empty store -> [] (the reranker is never called). The
 * relevanceFloor gates reranker-scale sigmoid scores only; when no reranker
 * runs, RRF-scale fused scores compete for the topK slice untouched.
 */
export async function hybridRetrieve(
  query: string,
  options: HybridRetrievalOptions,
): Promise<RetrievedChunk[]> {
  const topK = options.topK ?? 10;
  const candidateMultiplier = options.candidateMultiplier ?? 3;
  const rrfK = options.rrfK ?? 60;
  const legK = topK * candidateMultiplier;
  const recency = options.recency ?? recencyWeight;
  // Defense-in-depth cap (PRR-010, PR #102 review): the HTTP layer bounds
  // /search and /ask queries, but EngineSurface callers bypass it — keep any
  // single query from amplifying into a multi-megabyte embed/FTS5 expression.
  const boundedQuery = query.length > 8000 ? query.slice(0, 8000) : query;

  // Vector leg: embed the query exactly once, then the interop-pinned vec0
  // KNN form (contracts/tests/store-interop are the canonical query shape).
  const [queryVector] = await options.embedder.embed([boundedQuery]);
  options.assertStoreActive?.();
  // Prebuilt packs can contain unnormalized vectors. Keep the indexed
  // L2 candidate window, but evaluate its gate using the actual cosine.
  const gated = !options.reranker && (options.hybridFloor ?? 0) > 0;
  const vector = JSON.stringify(queryVector);
  const vectorRows = options.store.db
    .prepare(
      gated
        ? 'SELECT chunk_id, distance, 1 - vec_distance_cosine(embedding, ?) AS cosine FROM embeddings WHERE embedding MATCH ? AND k = ? ORDER BY distance'
        : 'SELECT chunk_id, distance FROM embeddings WHERE embedding MATCH ? AND k = ? ORDER BY distance',
    )
    .all(...(gated ? [vector, vector, legK] : [vector, legK])) as Array<{ chunk_id: string; cosine?: number | null }>;
  const vectorLeg = vectorRows.map((row) => row.chunk_id).slice(0, legK);

  // FTS5 leg: sanitized user query, best match first (rank is negated bm25).
  const ftsMatch = sanitizeFtsQuery(boundedQuery);
  const ftsLeg = (
    ftsMatch === null
      ? []
      : (options.store.db
          .prepare('SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?')
          .all(ftsMatch, legK) as Array<{ chunk_id: string }>)
  ).map((row) => row.chunk_id);

  // Whole questions rarely match FTS's implicit AND. Give each quoted
  // phrase its own small window so a comparison can find separate rows.
  const phrases = new Set<string>();
  for (const match of boundedQuery.matchAll(/["“]([^"”\n]{2,240})["”]/gu)) {
    for (const part of match[1]!.split(/_{2,}/)) {
      const words = normalizeForSearch(part).match(/[\p{L}\p{N}]+/gu);
      if (words && words.join('').length >= 3) phrases.add('"' + words.join(' ') + '"');
      if (phrases.size >= 4) break;
    }
    if (phrases.size >= 4) break;
  }
  const fused = rrfFuse(vectorLeg, ftsLeg, rrfK);
  for (const phrase of phrases) {
    const matches = options.store.db.prepare(
      'SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?',
    ).all(phrase, Math.min(legK, 8)) as Array<{ chunk_id: string }>;
    for (const [index, { chunk_id }] of matches.entries()) {
      fused.set(chunk_id, (fused.get(chunk_id) ?? 0) + 1 / (rrfK + index + 1));
    }
    // A phrase match is a candidate, never a substitute for the cosine gate.
    if (gated) {
      const score = options.store.db.prepare(
        'SELECT chunk_id, 1 - vec_distance_cosine(embedding, ?) AS cosine FROM embeddings WHERE chunk_id = ?',
      );
      for (const { chunk_id } of matches) {
        if (vectorRows.some(v => v.chunk_id === chunk_id)) continue;
        const row = score.get(vector, chunk_id) as typeof vectorRows[number] | undefined;
        if (row) vectorRows.push(row);
      }
    }
  }
  if (fused.size === 0) return [];
  const rows = loadChunkRows(options.store, [...fused.keys()]);

  // C4 (issue #71): build each fused chunk's pack claims from the joined
  // rows, then run the precedence/recency prior. A chunk whose doc is
  // claimed by a pack with NO active version is an orphan -> empty claim
  // list (the prior excludes it); a chunk with no pack claimant (user-only
  // or unpackaged) stays neutral. #278: precedenceWinner now resolves over
  // the FULL active-claimant set, so citation attribution names a pack that
  // actually still claims the doc.
  const packMetadataByChunk = new Map<string, PackClaim[]>();
  for (const [chunkId, chunkRows] of rows) {
    const memberOfPack = chunkRows.some((row) => row.packId !== null);
    if (!memberOfPack) continue;
    const claims: PackClaim[] = chunkRows
      .filter((row) => row.packVersion !== null && row.packId !== null)
      .map((row) => ({
        packId: row.packId as string,
        version: row.packVersion as string,
        publishedAt: row.packPublishedAt,
        active: true,
      }));
    packMetadataByChunk.set(chunkId, claims);
  }
  const ranked = applyRecencyPrior([...fused.entries()], packMetadataByChunk, {
    floor: options.packsRecencyFloor,
    floorMonths: options.packsRecencyFloorMonths,
  });

  // Winning claim per surviving chunk for citation attribution.
  const winnerByChunk = new Map<string, PackClaim>();
  for (const [chunkId] of ranked) {
    const claims = packMetadataByChunk.get(chunkId);
    if (claims === undefined) continue;
    const winner = claims.length > 0 ? precedenceWinner(claims) : null;
    if (winner !== null) winnerByChunk.set(chunkId, winner);
  }

  // Ranked (prior) score * frozen recency hook, ordered descending.
  let ordered: RetrievedChunk[] = ranked
    .map(([chunkId, score]) => {
      const chunkRows = rows.get(chunkId);
      const row = chunkRows?.[0];
      const winner = winnerByChunk.get(chunkId);
      const chunk: RetrievedChunk = {
        chunkId,
        text: row?.text ?? '',
        ...(row?.pageNumber != null ? { pageNumber: row.pageNumber } : {}),
        source: row?.path ?? '',
        score,
        packId: winner?.packId ?? row?.packId ?? null,
        packVersion: winner?.version ?? null,
        packPublishedAt: winner?.publishedAt ?? null,
      };
      return { ...chunk, score: score * recency(chunk) };
    })
    .sort((a, b) => b.score - a.score);

  if (options.reranker) {
    // The reranker re-scores the fused window (first legK candidates, in fused
    // order) with calibrated relevance; window-out candidates are dropped.
    const window = ordered.slice(0, legK);
    const scores = await options.reranker.score(
      boundedQuery,
      window.map((chunk) => chunk.text),
    );
    const floor = options.relevanceFloor;
    ordered = window
      .map((chunk, index) => {
        const raw = scores[index];
        const score = typeof raw === 'number' ? raw : Number(raw);
        // NaN poisoning path: the q8 model could emit NaN, typeof 'number'
        // passes it, and a NaN sort comparator breaks ordering (V8 treats it
        // as 0). Map any non-finite score to the lowest useful score instead
        // (PRR-005, PR #102 review).
        return { ...chunk, score: Number.isFinite(score) ? score : 0 };
      })
      .filter((chunk) => (floor === undefined ? true : chunk.score >= floor))
      .sort((a, b) => b.score - a.score);
  }

  // Keep fusion order and score intact.
  // A lexical-only row outside the vector window has no verified distance.
  if (gated && options.hybridFloor !== undefined) {
    const floor = options.hybridFloor;
    const eligible = new Set(vectorRows
      .filter(({ cosine }) => typeof cosine === 'number' && Number.isFinite(cosine) && cosine >= floor)
      .map(row => row.chunk_id));
    ordered = ordered.filter(row => eligible.has(row.chunkId));
  }

  return ordered.slice(0, topK);
}

/**
 * Adapter from the pipeline to the frozen /search wire shape
 * (contracts/api.openapi.yaml SearchResult: {text, source, similarity}).
 * similarity carries the final score verbatim (fused RRF*recency when no
 * reranker ran, the cross-encoder sigmoid otherwise).
 */
class RerankerScoringError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function createRetrievalSurface(options: {
  store: StoreHandle | (() => StoreHandle | null);
  embedder: EmbeddingSurface;
  reranker?: RerankerSurface | null;
  config?: {
    topK?: number;
    candidateMultiplier?: number;
    rerank?: boolean;
    rerankDefault?: boolean;
    rrfK?: number;
    relevanceFloor?: number;
    hybridFloor?: number;
    packsRecencyFloor?: number;
    packsRecencyFloorMonths?: number;
  };
}): RetrievalSurface {
  const config = options.config ?? {};
  const rerankDefault = config.rerank !== false && (config.rerankDefault ?? DEFAULT_RETRIEVAL_CONFIG.rerankDefault);
  const effectiveReranker =
    config.rerank === false ? null : (options.reranker ?? null);
  let rerankerWarned = false;
  // Latched for the surface's lifetime: after the first reranker failure every
  // later query stays on fused ordering. A per-call retry would re-walk the
  // broken worker on each query while only the log line latched (PRR-004,
  // PR #102 review).
  let reranker = effectiveReranker;
  // Report live reranker capability separately from per-request evidence.
  // Issue #280 (C3): a floor of 0 (or an unset/invalid one) never actually
  // GATES anything — every finite score passes `score >= 0`, and the
  // non-finite-to-0 mapping keeps even those rows — so floorActive must not
  // claim a floor decision in that configuration either. Reads
  // config.relevanceFloor (the surface factory's own record; the bare
  // `floor` identifier lives only inside the per-query retrieval function).
  let floorActive =
    effectiveReranker !== null && typeof config.relevanceFloor === 'number' && config.relevanceFloor > 0;
  return {
    get floorActive() {
      return floorActive;
    },
    rerankDefault,
    async search(query, nResults, queryOptions) {
      const source = options.store;
      const store = typeof source === 'function' ? source() : source;
      if (store === null) throw new StoreUnavailableError();
      const assertStoreActive = () => {
        if (typeof source === 'function' && source() !== store) throw new StoreUnavailableError();
      };
      const request = { store, embedder: options.embedder, assertStoreActive };
      const topK = config.topK ?? 10;
      // settings-wiring-honesty: an explicit per-query `rerank: false` (the
      // user's rag_reranking_enabled) takes the fused path for
      // this query only; the surface-level latch and floorActive are not
      // touched, so the next rerank-on query uses the reranker again.
      if (reranker !== null && (queryOptions?.rerank ?? rerankDefault)) {
        // Production isolation: a broken reranker worker must never 500
        // /search — that query degrades to fused ordering (the
        // same semantics as rerank disabled) after a single warning, and the
        // latch keeps later queries on the degraded path.
        const scorer = reranker;
        const isolatedScorer: RerankerSurface = {
          async score(text, candidates) {
            try {
              return await scorer.score(text, candidates);
            } catch (cause) {
              throw new RerankerScoringError(cause);
            }
          },
        };
        try {
          return await runSearch(query, nResults, topK, isolatedScorer, config, request);
        } catch (err) {
          if (!(err instanceof RerankerScoringError)) throw err;
          assertStoreActive();
          if (!rerankerWarned) {
            rerankerWarned = true;
            console.error(
              `[trainingapp-backend] reranker failed once (degrading to fused ordering): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          reranker = null;
          floorActive = false;
        }
      }
      return runSearch(query, nResults, topK, null, config, request);
    },
  };
}

async function runSearch(
  query: string,
  nResults: number | undefined,
  topK: number,
  reranker: RerankerSurface | null,
  config: {
    candidateMultiplier?: number;
    rerank?: boolean;
    rerankDefault?: boolean;
    rrfK?: number;
    relevanceFloor?: number;
    hybridFloor?: number;
    packsRecencyFloor?: number;
    packsRecencyFloorMonths?: number;
  },
  options: { store: StoreHandle; embedder: EmbeddingSurface; assertStoreActive: () => void },
): Promise<Array<{ text: string; source: string; similarity: number }>> {
  const retrieve = (text: string) => hybridRetrieve(text, {
    store: options.store,
    embedder: options.embedder,
    assertStoreActive: options.assertStoreActive,
    topK,
    candidateMultiplier: config.candidateMultiplier,
    rrfK: config.rrfK,
    reranker,
    // The floor is meaningful only when a reranker will run (hybridRetrieve
    // enforces the same rule internally; passing it unconditionally is safe).
    relevanceFloor: config.relevanceFloor,
    hybridFloor: config.hybridFloor,
    // C4 (issue #71): resolved packs.recency.* values reach the prior so the
    // env contract is honored end to end, not merely parsed.
    packsRecencyFloor: config.packsRecencyFloor,
    packsRecencyFloorMonths: config.packsRecencyFloorMonths,
  });
  let chunks = await retrieve(query);
  options.assertStoreActive();

  // Split only unqualified row comparisons. Retain the original top
  // passage and never join on similar column names or filenames alone.
  if (!reranker && (config.hybridFloor ?? 0) > 0 && (nResults ?? topK) >= 3 &&
      query.length <= 500 && /\b(?:rows?|columns?)\b/i.test(query) &&
      /\b(?:both|compare|between|common|shared|versus|vs)\b/i.test(query)) {
    const quoted = /["“]([^"”\n]{2,120})["”]/gu;
    const names = [...query.matchAll(quoted)].map(m => m[1]!.trim().toLowerCase());
    // Never discard a date, form, location or other qualifier by reducing
    // a scoped request to two names. Unknown vocabulary keeps normal RAG.
    const comparisonWords = new Set([
      'a', 'an', 'the', 'these', 'and', 'are', 'is', 'have', 'has', 'do', 'does', 'for', 'of',
      'how', 'many', 'which', 'what', 'both', 'common', 'shared', 'share', 'between', 'compare',
      'versus', 'vs', 'row', 'rows', 'column', 'columns', 'count', 'total', 'number', 'list',
      'x', 'marked', 'unmarked', 'checked', 'empty', 'blank', 'dash', 'means',
      'give', 'one', 'integer', 'answer', 'only', 'cite', 'sources', 'please', 'return',
    ]);
    const words = query.replace(quoted, ' ').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    if (names.length === 2 && names[0] !== names[1] && words.every(word => comparisonWords.has(word))) {
      const rowsFor = async (name: string) => {
        const hits = await retrieve('Row: "' + name + '"');
        options.assertStoreActive();
        return hits.flatMap(hit => hit.text.split('\n').flatMap(line => {
          const row = /^\(matrix (\d+)\) Row: (.+?) \| (.+)$/.exec(line);
          if (!row || row[2]!.toLowerCase() !== name) return [];
          const cells = row[3]!.split(' | ');
          if (cells.length < 2 || !cells.every(c => /: [xX✓✔—]$/.test(c))) return [];
          return [{ hit, line, table: row[1], columns: cells.map(c => c.slice(0, -3)) }];
        }));
      };
      const left = await rowsFor(names[0]!);
      const right = await rowsFor(names[1]!);
      const document = options.store.db.prepare('SELECT doc_id FROM chunks WHERE id = ?');
      const docId = (hit: RetrievedChunk) =>
        (document.get(hit.chunkId) as { doc_id: string } | undefined)?.doc_id;
      const pairs = new Map<string, { a: typeof left[number]; b: typeof right[number] }>();
      for (const a of left) {
        const id = docId(a.hit);
        if (!id) continue;
        for (const b of right) {
          if (a.table !== b.table || JSON.stringify(a.columns) !== JSON.stringify(b.columns) ||
              docId(b.hit) !== id) continue;
          // Overlap may repeat an identical pair in adjacent chunks.
          pairs.set(JSON.stringify([id, a.line, b.line]), { a, b });
        }
      }
      if (pairs.size === 1) {
        const { a, b } = [...pairs.values()][0]!;
        const pair = a.hit.chunkId === b.hit.chunkId
          ? [{ ...a.hit, text: [a.line, b.line].join('\n') }]
          : [{ ...a.hit, text: a.line }, { ...b.hit, text: b.line }];
        const rest = chunks.filter(c => !pair.some(r => r.chunkId === c.chunkId));
        chunks = [...pair, ...rest];
      }
    }
  }
  const evidenceMode = reranker
    ? (config.relevanceFloor ?? 0) > 0 ? 'ettin' : 'unfiltered'
    : (config.hybridFloor ?? 0) > 0 ? 'hybrid' : 'unfiltered';
  return chunks.slice(0, nResults ?? topK).map((chunk) => ({
    text: chunk.text,
    ...(chunk.pageNumber !== undefined ? { pageNumber: chunk.pageNumber } : {}),
    source: chunk.source,
    similarity: chunk.score,
    evidenceMode,
    // D6 (issue #82): the learn assembler joins cited chunk ids against the
    // links/docs tables; consumers that ignore it are unaffected.
    chunkId: chunk.chunkId,
    // C4 (issue #71): pack attribution for citations.
    packId: chunk.packId,
    packVersion: chunk.packVersion,
    packPublishedAt: chunk.packPublishedAt,
  }));
}
