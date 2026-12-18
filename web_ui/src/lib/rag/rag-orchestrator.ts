/**
 * RAG Orchestrator - Coordinates the full retrieval-augmented generation pipeline.
 *
 * Pipeline flow:
 * 1. Embed query via EmbeddingService
 * 2. Search vector index (topK candidates)
 * 3. Search keyword index (topK candidates)
 * 4. RRF fuse the two result sets
 * 5. Optionally rerank top candidates via RerankerService
 * 6. Build context from top chunks with source metadata
 * 7. Generate answer via WebLLMService with citation instructions
 * 8. Stream tokens as RAGEvent
 *
 * FR-005: Retrieve relevant chunks
 * FR-006: Context assembly
 * FR-007: LLM generation
 * FR-008: Source citations
 */

import type { SearchResult } from '../../types/search';
import type { LearnResult } from '../api/types';
import type { LLMMessage, LLMService } from '../../types/llm';
import type { EmbeddingVector } from '../../types/embedding';

import { getEmbeddingService, type EmbeddingService } from '../embeddings/embedding-service';
import { getVectorIndex, type VectorIndex } from '../search/vector-index';
import { getKeywordIndex, type KeywordIndex } from '../search/keyword-index';
import { rrfFuse, dedupeNearDuplicates } from '../search/rrf-fusion';
import { getRerankerService, type RerankerService } from '../search/reranker';
import { getLLMService } from '../llm/llm-factory';
import { buildLearnResults, type LinkedSlide } from './learn-kernel';
import { linkedSlidesWithin } from './learn-links';
import { DEFAULT_N_CTX } from '../llm/wllama-service';
import { ensureEmbeddingServiceReady, ensureReadinessGateChecked } from '../../hooks/useServiceInitialization';
import { getRetrievalHealth, getLastEmbeddingInitFailure, setKeywordOnly, setOk } from './retrieval-health';
import { classifyTopic, type SafetyTurnMetadata } from './safety-classifier';
import { SAFETY_REFUSAL_TEXT } from './safety-notice';

/**
 * Options for RAG query execution.
 */
/**
 * Issue #40 RC1: one turn of prior conversation. `role` matches the LLM
 * chat-template convention; `content` is the raw message text (history is
 * text-only). Mirrors the {role, content} subset the server's `history` field
 * accepts (api_server.py:187).
 */
export interface RAGHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * #153-3: default token budget for the threaded history window. ~25% of
 * DEFAULT_N_CTX (8192), leaving the rest of the prompt for system, question,
 * pinned context, and retrieved evidence.
 */
export const HISTORY_BUDGET_TOKENS = 2048;

/**
 * #153-3: cap the threaded conversation history to a token budget
 * (chars/4 estimator, matching computeReservedTokens). The browser path
 * threads up to MAX_HISTORY_TURNS turns with NO per-turn char cap, so long
 * turns could previously drive the reserved-token sum to the whole context
 * window and force abstention despite retrieved evidence.
 *
 * Retention rule (user-first):
 *   1. Walk newest→oldest keeping turns that fit the budget; the NEWEST turn
 *      is always kept (tail-truncated to the budget if it alone exceeds).
 *      The walk STOPS at the first older turn that does not fit: keeping an
 *      older turn past a skipped newer one would splice a non-contiguous
 *      window with consecutive same-role turns — the exact shape
 *      history-snapshot.ts documents as rejected by third-party jinja chat
 *      templates.
 *   2. If the kept window has no USER turn, the newest USER turn is forcibly
 *      included (tail-truncated to half the budget) and the window is rebuilt
 *      around the newest exchange — an assistant-only window would degrade
 *      retrieval contextualization to the assistant-fallback and lose the
 *      question's topic.
 *   3. Drop leading assistant turns while length > 1 (user-first re-anchor,
 *      mirroring buildHistorySnapshot's PRR-001 concern).
 *   4. A final exact fit pass trims the newest turn's tail until the joined
 *      text (including one separator per turn — one MORE than the
 *      reservation's join, so the pass is conservative) fits the budget.
 * Returns chronological order. A history that fits the budget passes
 * through with content and window unchanged.
 */
export function capHistoryToBudget(
  history: RAGHistoryTurn[],
  budgetTokens: number = HISTORY_BUDGET_TOKENS
): RAGHistoryTurn[] {
  if (!Array.isArray(history) || history.length === 0) return [];
  const estimate = (content: string): number => estimateTokens(content, CHARS_PER_TOKEN);
  const joinedLength = (window: RAGHistoryTurn[]): number =>
    window.reduce((sum, turn) => sum + budgetUnits(turn.content) + 1, 0);

  // 1. Newest-fit walk; the newest turn is tail-truncated to the budget.
  // (Local named `windowed`, not `window` — the persisted-keys guardrail
  // census flags `window[...]` computed accesses as unresolvable globals.)
  const newestFirst: RAGHistoryTurn[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i]!;
    if (newestFirst.length === 0) {
      const content =
        estimate(turn.content) > budgetTokens
          ? fitPrefix(turn.content, budgetTokens * CHARS_PER_TOKEN)
          : turn.content;
      newestFirst.push({ role: turn.role, content });
      used = estimate(content);
      continue;
    }
    const cost = estimate(turn.content);
    if (used + cost <= budgetTokens) {
      newestFirst.push({ role: turn.role, content: turn.content });
      used += cost;
    } else {
      // Contiguity: stop at the first older turn that does not fit. Keeping
      // older turns past a skipped newer one would splice a non-contiguous
      // window (consecutive same-role turns, orphaned answers).
      break;
    }
  }
  let windowed: RAGHistoryTurn[] = newestFirst.reverse();

  // 2. Force the newest USER turn when the window carries none.
  if (!windowed.some((turn) => turn.role === 'user')) {
    let newestUser: RAGHistoryTurn | undefined;
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i]!.role === 'user') {
        newestUser = history[i];
        break;
      }
    }
    if (newestUser) {
      const reserve = Math.min(estimate(newestUser.content), Math.floor(budgetTokens / 2));
      const userTurn: RAGHistoryTurn = {
        role: 'user',
        content: fitPrefix(newestUser.content, reserve * CHARS_PER_TOKEN),
      };
      // Rebuild around the newest exchange: pair the forced user turn with
      // the NEWEST kept turn (the latest answer), not the oldest — dropping
      // the newest answer would discard the most recent context.
      const answer = windowed[windowed.length - 1]!;
      const answerReserve = Math.max(1, budgetTokens - reserve);
      windowed = [
        userTurn,
        { role: answer.role, content: fitPrefix(answer.content, answerReserve * CHARS_PER_TOKEN) },
      ];
    }
  }

  // 3. User-first: no leading assistant turn when an alternative exists.
  while (windowed.length > 1 && windowed[0]!.role === 'assistant') {
    windowed.shift();
  }

  // 4. Exact fit: trim the newest turn's tail until the joined text fits.
  while (windowed.length > 0 && Math.ceil(joinedLength(windowed) / CHARS_PER_TOKEN) > budgetTokens) {
    const last = windowed[windowed.length - 1]!;
    const excess = joinedLength(windowed) - budgetTokens * CHARS_PER_TOKEN;
    if (budgetUnits(last.content) > excess) {
      last.content = fitPrefix(last.content, budgetUnits(last.content) - excess);
    } else {
      windowed.pop();
    }
  }
  return windowed;
}

export interface RAGQueryOptions {
  /** Number of top results to retrieve from each index (default: 10) */
  topK?: number;
  /**
   * Multiplier on topK controlling how many candidates each retrieval leg
   * fetches before fusion + rerank (Issue #37 R2). Both legs fetch
   * `topK * candidateMultiplier` candidates so the cross-encoder can promote a
   * chunk that ranked below topK in ONE leg but is highly relevant overall.
   * `fast` uses 1 (no rerank → no point over-fetching); `balanced` 3; `quality` 4.
   * Default 1 preserves legacy behavior when unset.
   */
  candidateMultiplier?: number;
  /** Whether to apply reranking to results (default: true) */
  rerank?: boolean;
  /** Whether to stream tokens as they are generated (default: true) */
  streamTokens?: boolean;
  /** Custom system prompt override */
  systemPrompt?: string;
  /** Maximum tokens to generate */
  maxTokens?: number;
  /** Sampling temperature (higher = more creative) */
  temperature?: number;
  /** Nucleus sampling probability threshold */
  topP?: number;
  /** Issue #40 RC2: anti-repetition sampling penalties (forwarded to the engine). */
  repeatPenalty?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  /**
   * Issue #40 RC1: prior conversation turns threaded into the LLM prompt and
   * used to contextualize the retrieval query (RC3). Capped to a token budget
   * by {@link capHistoryToBudget} before use (#153-3), and charged to the
   * token budget so it never starves context. Each turn is plain text.
   */
  history?: RAGHistoryTurn[];
  /**
   * #153-3: token budget for the threaded history window
   * (see {@link capHistoryToBudget}). Default {@link HISTORY_BUDGET_TOKENS}.
   */
  historyBudgetTokens?: number;
  /**
   * D7 (issue #83): text of the training slide the user is currently viewing
   * in the embedded player (title/section + on-screen text, resolved by the
   * caller). Threaded into the LLM prompt's user turn and charged against
   * reservedTokens exactly like `history` is — see {@link computeReservedTokens}.
   * The caller decides staleness; a stale pin must arrive here as `undefined`.
   */
  pinnedContext?: string;
  /**
   * F-004 (PR #142 review): the grounded user-turn framing an EXTERNAL
   * generator gets, shared verbatim with the desktop backend
   * (lib/llm/external-prompts.ts). When set, the user turn opens with
   * `instruction` (instead of the local "Context:" header) and the question
   * follows `questionLabel`. Unset = the local engines' framing, unchanged.
   * Charged to the token budget like every other prompt channel.
   */
  groundedFraming?: GroundedFraming;
  /** AbortSignal for cancelling the in-progress query */
  signal?: AbortSignal;
}

/** See {@link RAGQueryOptions.groundedFraming}. */
export interface GroundedFraming {
  instruction: string;
  questionLabel: string;
}

/**
 * Events emitted during RAG pipeline execution.
 */
export type RAGEvent =
  | { type: 'retrieving'; data: { query: string } }
  | { type: 'retrieved'; data: { vectorResults: SearchResult[]; keywordResults: SearchResult[]; fusedResults: SearchResult[] } }
  | { type: 'reranking'; data: { count: number } }
  | { type: 'reranked'; data: { results: SearchResult[] } }
  | { type: 'generating'; data: { contextLength: number; sourceCount: number } }
  | { type: 'token'; data: string }
  | {
      type: 'complete';
      data: {
        answer: string;
        /** Filenames (deduped from chunk.source, falling back to docId). */
        sources: string[];
        /** The exact contextChunks array passed to buildContext, in order. The
         *  model's [1],[2] citations map onto this array by index. */
        chunks: SearchResult[];
        /** C5 (issue #72): "grounded" when at least one chunk survived the
         *  relevance floor AND the token budget (the same decision that
         *  gates abstention); "general" otherwise. Mirrors the API enum. */
        grounding: 'grounded' | 'general';
        /** Learn-panel rows (issue #82): "where to learn this" deep links. */
        learn?: LearnResult[];
        /** True when the pipeline abstained instead of answering (F2). */
        abstain?: boolean;
        abstainReason?: 'insufficient_evidence' | 'retrieval_degraded';
        /** True when retrieval ran keyword-only (semantic search unavailable) (F4). */
        retrievalDegraded?: boolean;
        /** #440: the retrieval mode that ACTUALLY ran for this answer. */
        retrievalMode?: 'hybrid' | 'vector-only' | 'keyword-only' | 'unavailable';
        /** #440: first degradation cause for this answer (null when healthy). */
        degradationCause?: RetrievalDegradationCause | null;
        /** #440: true iff degraded (the preserved question can be retried). */
        retryAvailable?: boolean;
        /** #440: bounded synthetic per-answer request id. */
        requestId?: string;
        /** #440: per-stage readiness and timing evidence. */
        stageTimings?: RetrievalStageTimings;
        /** Number of context chunks dropped to fit the token budget (F11). */
        contextTrimmed?: number;
        /** Issue #365 (WI4): present when the question was routed through the
         *  safety branch (out-of-scope clinical advice). The answer is the
         *  deterministic refusal; no retrieval or generation ran. Persisted on
         *  the message so the bubble renders the safety notice (not the
         *  grounding badge) and suppresses copy/citation actions after reload. */
        safety?: SafetyTurnMetadata;
      };
    }
  | { type: 'error'; data: { stage: RAGStage; message: string } };

/**
 * Stages where errors can occur in the RAG pipeline.
 */
type RAGStage = 'embedding' | 'vector_search' | 'keyword_search' | 'rrf_fusion' | 'reranking' | 'context' | 'generation';

/** #440: the four distinct reasons browser retrieval can degrade. */
export type RetrievalDegradationCause =
  | 'embedding-unavailable'
  | 'embedding-encode-failed'
  | 'vector-index-not-ready'
  | 'vector-search-failed';

/** #440: per-stage readiness and timing. */
export interface StageTiming {
  ms: number;
  status: 'ran' | 'skipped' | 'failed';
}

export interface RetrievalStageTimings {
  embedding: StageTiming;
  vectorSearch: StageTiming;
  keywordSearch: StageTiming;
  fusion: StageTiming;
  rerank: StageTiming;
  generation: StageTiming;
  total: number;
}

/** #440: the finite total is the sum of the stage times. */
function finishStageTimings(timings: RetrievalStageTimings): RetrievalStageTimings {
  const total =
    timings.embedding.ms +
    timings.vectorSearch.ms +
    timings.keywordSearch.ms +
    timings.fusion.ms +
    timings.rerank.ms +
    timings.generation.ms;
  return { ...timings, total };
}

/**
 * Default system prompt. Issue #40 RC1/RC2: enriched beyond the bare citation
 * instruction to (a) acknowledge the conversation history so the model treats
 * follow-ups as continuing turns, and (b) reinforce anti-repetition. Kept short
 * so it consumes minimal context budget.
 */
const DEFAULT_SYSTEM_PROMPT = 'You are a helpful assistant answering questions about uploaded documents. Use the provided context to answer, and cite sources using [1], [2] notation. The conversation history may provide context for follow-up questions. If the context doesn\'t contain enough information, say so. Do not repeat yourself.';

/**
 * Retrieval query instruction. Issue #37 R9: the value is UNCHANGED from the
 * prior BGE configuration. snowflake-arctic-embed-m-v1.5's model card does NOT
 * require a query prefix (it's a non-instruct model), so keeping the prefix is
 * harmless — it adds context to the query text without degrading arctic's
 * retrieval quality. Applied to the QUERY embedding only; passages stay
 * UN-prefixed (F8).
 */
const QUERY_INSTRUCTION = 'Represent this sentence for searching relevant passages: ';

/**
 * Relevance floors applied AFTER the rerank/slice branch resolves, so the floor
 * must match the score scale contextChunks actually carries (F3, Issue #37 R3).
 *  - When the cross-encoder reran: scores are sigmoid of the relevance logit
 *    for each [query, passage] pair, in (0, 1). For the prior ms-marco reranker,
 *    relevant pairs typically scored >0.5; irrelevant <0.1. The current ettin
 *    reranker (Issue #37 R9) was trained on different data (MTEB-eng-v2); its
 *    exact score histogram is not yet re-validated against this floor. Floor 0.2
 *    is kept (changing it is a follow-up); it may need re-tuning on real corpora.
 *  - When only RRF ran: scores are sums of 1/(60+rank+1); the minimum POSSIBLE
 *    fused score is 1/(60+topK) ≈ 0.0132 for topK=16, so 0.005 has never
 *    dropped anything. {@link MIN_RRF_SCORE} is kept as a literal floor only;
 *    the real degraded-mode relevance signal is the cosine backstop applied to
 *    vector hits in the no-rerank path (see applyDegradedFloor).
 */
const MIN_CROSS_SCORE = 0.2;
const MIN_RRF_SCORE = 0.005;

/** #440: bounded synthetic per-answer request ids. */
let requestCounter = 0;

/**
 * Cosine-similarity floor applied to VECTOR hits in the degraded no-reranker
 * path (Issue #37 R3). When the reranker did not run (fast preset, or reranker
 * model absent), RRF scores carry no absolute-relevance signal — edgevec
 * returns the k nearest regardless of similarity. Dropping vector hits below
 * this cosine threshold removes low-quality matches before RRF fusion so the
 * context does not fill with irrelevant chunks on out-of-corpus questions.
 *
 * VectorIndex.search exposes cosine similarity scores (higher = more
 * similar): the native index stores SQUARED L2 distances on the working L2
 * kernel and VectorIndex converts them back (1 - d^2/2) for L2-normalized
 * embeddings. Empirical range for arctic-embed-m-v1.5 normalized embeddings:
 * in-corpus pairs typically >0.5; unrelated pairs <0.35. 0.4 is a
 * conservative floor that preserves borderline hits while dropping clear
 * non-matches.
 */
const DEGRADED_VECTOR_COSINE_FLOOR = 0.4;

/**
 * Token-budget estimate for keeping the user's question in-prompt under the
 * model context window (F11). No tokenizer is exposed by the LLM service, so a
 * conservative chars-per-token approximation is used with an explicit safety
 * margin. DEFAULT_N_CTX (8192) is sourced from wllama-service — the binding
 * constraint for the default offline engine.
 */
const CHARS_PER_TOKEN = 4;
const TOKEN_SAFETY_MARGIN = 96;

/**
 * RAG Orchestrator - Coordinates embedding search, keyword search, RRF fusion,
 * optional reranking, and LLM generation into a single async pipeline.
 */
export class RAGOrchestrator {
  private embeddingService: EmbeddingService;
  private vectorIndex: VectorIndex;
  private keywordIndex: KeywordIndex;
  private rerankerService: RerankerService;
  private llmService: LLMService;

  /**
   * Create a new RAGOrchestrator with service references.
   * Retrieval services are singletons; the LLM engine can be injected so callers
   * (e.g. ChatPage) can select wllama vs WebLLM. Defaults to the offline-first
   * engine (wllama) via getLLMService() — WebLLM resolves weights from a CDN and
   * breaks the air-gap guarantee, so it must never be the implicit default (F10).
   */
  constructor(opts?: { llmService?: LLMService }) {
    this.embeddingService = getEmbeddingService();
    this.vectorIndex = getVectorIndex();
    this.keywordIndex = getKeywordIndex();
    this.rerankerService = getRerankerService();
    this.llmService = opts?.llmService ?? getLLMService();
  }

  /**
   * Execute the full RAG pipeline for a query.
   *
   * @param question - The user's question
   * @param options - Optional configuration for the pipeline
   * @yields RAGEvent objects describing pipeline progress
   */
  async *query(
    question: string,
    options: RAGQueryOptions = {}
  ): AsyncGenerator<RAGEvent> {
    // Issue #365 (WI4) defense-in-depth: an out-of-scope clinical advice
    // question never reaches embedding, retrieval, reranking, or generation.
    // ChatPage additionally classifies PRE-route (covering the desktop-SSE
    // and ungrounded-external paths that bypass this pipeline); this branch
    // guarantees the invariant for every orchestrator caller. The refusal
    // arrives as one token event + a safety-labeled complete so consumers
    // that render content from token events (ChatPage) display and persist
    // it exactly like a streamed answer.
    const safety = classifyTopic(question);
    if (safety.outOfScope) {
      yield { type: 'token', data: SAFETY_REFUSAL_TEXT };
      yield {
        type: 'complete',
        data: {
          answer: SAFETY_REFUSAL_TEXT,
          sources: [],
          chunks: [],
          // General by construction (no chunks were consulted); the bubble
          // suppresses the badge from the safety field, not the grounding.
          grounding: 'general',
          learn: [],
          abstain: false,
          safety: { category: 'clinical', matchedRules: safety.matchedRules },
        },
      };
      return;
    }

    const topK = options.topK ?? 10;
    const candidateMultiplier = Math.max(1, options.candidateMultiplier ?? 1);
    const fetchK = topK * candidateMultiplier;
    const doRerank = options.rerank ?? true;
    const streamTokens = options.streamTokens ?? true;
    const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    const maxTokens = options.maxTokens;
    const temperature = options.temperature;
    const topP = options.topP;
    // Issue #40 RC2: anti-repetition sampling params. Forwarded to the engine at
    // the generate() call below — without this forward, the penalty fields added
    // to presets/LLMGenerateOptions die at the orchestrator→service boundary.
    const repeatPenalty = options.repeatPenalty;
    const frequencyPenalty = options.frequencyPenalty;
    const presencePenalty = options.presencePenalty;
    // Issue #40 RC1: prior conversation turns. Threaded into the LLM prompt
    // (buildMessages) and used to contextualize the retrieval query (RC3).
    // #153-3: capped to a token budget FIRST so long browser-path histories
    // cannot starve the context budget (the capped window is what is charged,
    // rendered, and contextualized — charge == render, issue #83 invariant).
    const history = capHistoryToBudget(options.history ?? [], options.historyBudgetTokens);
    const signal = options.signal;

    // Ensure lazy services are initialized before the pipeline runs (FR-002)
    if (signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    // F4: capture the readiness result instead of discarding it. The two
    // ensure*() helpers swallow errors (return false / null), so Promise.all
    // always resolves even when the embedding model failed to load. We must
    // inspect the boolean ourselves to know whether semantic search is
    // available — if not, we degrade to keyword-only retrieval instead of
    // throwing fatally later.
    const [embeddingReady] = await Promise.all([
      ensureEmbeddingServiceReady(),
      ensureReadinessGateChecked(),
    ]);
    const semanticAvailable = embeddingReady === true;
    // Readiness CONFIRMED by the gate: restore session health. A later
    // runtime encode failure re-marks degradation below (order matters).
    if (semanticAvailable) {
      setOk();
    }

    if (signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    let fusedResults: SearchResult[] = [];
    let contextChunks: SearchResult[] = [];
    let fullAnswer = '';
    // True when semantic/vector search was unavailable for any reason; surfaces
    // as a non-blocking "retrieval degraded" indicator in the UI (F4).
    let retrievalDegraded = false;
    let degradationCause: RetrievalDegradationCause | null = null;
    let vectorSearchSucceeded = false;
    let keywordSearchSucceeded = false;
    const requestId = `r${(requestCounter += 1)}`;
    const stageTimings: RetrievalStageTimings = {
      embedding: { ms: 0, status: 'skipped' },
      vectorSearch: { ms: 0, status: 'skipped' },
      keywordSearch: { ms: 0, status: 'skipped' },
      fusion: { ms: 0, status: 'skipped' },
      rerank: { ms: 0, status: 'skipped' },
      generation: { ms: 0, status: 'skipped' },
      total: 0,
    };

    // Issue #40 RC3: rewrite a pronoun-heavy / short / continuation follow-up
    // into a self-contained retrieval query using the conversation history.
    // Deterministic heuristic (Option B per the issue) — microseconds, never
    // fails, degrades to the raw question when no rewrite applies. Applied to
    // the EMBEDDING, KEYWORD, and RERANKER inputs (all three consume this
    // variable). The `retrieving` event still emits the raw `question` for UI
    // fidelity — the rewrite is an internal retrieval concern, not something to
    // surface to the user.
    const retrievalQuery = contextualizeRetrievalQuery(question, history);

    // Stage 1: Embed the query
    yield { type: 'retrieving', data: { query: question } };

    if (signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    // F4 + F8: embed the query ONLY when semantic search is available, and
    // prepend the retrieval instruction to the query text (passages stay
    // un-prefixed — only the query side changes, F8).
    let queryEmbedding: EmbeddingVector | null = null;
    if (semanticAvailable) {
      const embeddingStarted = Date.now();
      try {
        const embeddingResult = await this.embeddingService.encodeWithMetadata(
          QUERY_INSTRUCTION + retrievalQuery
        );
        queryEmbedding = embeddingResult.vector;
        stageTimings.embedding = { ms: Date.now() - embeddingStarted, status: 'ran' };
      } catch (err) {
        // Embedding failed at runtime even though the gate passed. Degrade
        // rather than abort the whole query (F4), and mark the SESSION
        // degraded with the concrete cause (U7: degradation must be visible
        // to the health store, not only the per-message flag).
        console.error('[RAGOrchestrator] Query embedding failed, degrading to keyword-only:', err);
        queryEmbedding = null;
        retrievalDegraded = true;
        degradationCause ??= 'embedding-encode-failed';
        stageTimings.embedding = { ms: Date.now() - embeddingStarted, status: 'failed' };
        setKeywordOnly(err instanceof Error ? err.message : 'Query embedding failed');
      }
    } else {
      // Embedding service never came up. Keyword search can still serve a
      // useful (if lower-recall) answer. Mark the session degraded in the
      // health store, and warn ONCE PER SESSION — only on the
      // ok -> keyword-only transition (C8 counts exactly 1 across queries).
      if (getRetrievalHealth().status !== 'keyword-only') {
        console.warn('[RAGOrchestrator] Embedding service unavailable; using keyword-only retrieval');
      }
      // The cause names the REAL failure when one is known (U8: e.g.
      // 'embedding model not staged: <url>'), falling back to the generic
      // line; the transition gate above keeps the warn once-per-session.
      setKeywordOnly(getLastEmbeddingInitFailure() ?? 'Embedding service unavailable');
      retrievalDegraded = true;
      degradationCause ??= 'embedding-unavailable';
    }

    // Stage 2 & 3: Search both indexes. Vector search is gated on having a
    // query embedding (F4); keyword search runs unconditionally — it is
    // independent of the embedding model and healthy on its own.
    let vectorResults: SearchResult[] = [];

    if (queryEmbedding !== null) {
      const vectorStarted = Date.now();
      try {
        if (this.vectorIndex.isReady()) {
          vectorResults = await this.vectorIndex.search(queryEmbedding, { k: fetchK });
          vectorSearchSucceeded = true;
          stageTimings.vectorSearch = { ms: Date.now() - vectorStarted, status: 'ran' };
        } else {
          console.warn('[RAGOrchestrator] VectorIndex not ready, skipping vector search');
          retrievalDegraded = true;
          degradationCause ??= 'vector-index-not-ready';
          stageTimings.vectorSearch = { ms: Date.now() - vectorStarted, status: 'skipped' };
        }
      } catch (err) {
        console.error('[RAGOrchestrator] Vector search failed:', err);
        yield {
          type: 'error',
          data: {
            stage: 'vector_search',
            message: err instanceof Error ? err.message : 'Vector search failed',
          },
        };
        retrievalDegraded = true;
        degradationCause ??= 'vector-search-failed';
        stageTimings.vectorSearch = { ms: Date.now() - vectorStarted, status: 'failed' };
      }
    }

    let keywordResults: SearchResult[] = [];
    const keywordStarted = Date.now();
    try {
      if (this.keywordIndex.isReady()) {
        // Issue #40 RC3: search on the contextualized query so pronoun-heavy
        // follow-ups carry topical signal into FlexSearch.
        keywordResults = this.keywordIndex.search(retrievalQuery, { limit: fetchK });
        keywordSearchSucceeded = true;
        stageTimings.keywordSearch = { ms: Date.now() - keywordStarted, status: 'ran' };
      } else {
        console.warn('[RAGOrchestrator] KeywordIndex not ready, skipping keyword search');
      }
    } catch (err) {
      console.error('[RAGOrchestrator] Keyword search failed:', err);
      yield {
        type: 'error',
        data: {
          stage: 'keyword_search',
          message: err instanceof Error ? err.message : 'Keyword search failed',
        },
      };
      stageTimings.keywordSearch = { ms: Date.now() - keywordStarted, status: 'failed' };
    }

    // Stage 4: RRF fusion (harmless with a single non-empty list; no special-case).
    //
    // Issue #37 R3: when the reranker will NOT run (fast preset, or reranker
    // model absent at runtime), apply a cosine backstop to vector hits BEFORE
    // fusion. edgevec returns the k nearest regardless of absolute similarity,
    // so without this filter an out-of-corpus question fills the context with
    // irrelevant chunks that then flood RRF. The backstop is only meaningful
    // when the reranker is off, because the reranker's own sigmoid floor
    // (MIN_CROSS_SCORE) is the stronger relevance signal when present.
    if (!doRerank && vectorResults.length > 0) {
      const before = vectorResults.length;
      vectorResults = vectorResults.filter((r) => r.score >= DEGRADED_VECTOR_COSINE_FLOOR);
      if (vectorResults.length < before) {
        // issue #248 AC5: the payload carries counts only — the question text
        // never reaches a log surface.
        console.info('[RAG] content-gap (degraded vector floor)', {
          vectorResultsBefore: before,
          droppedByFloor: before - vectorResults.length,
          floor: DEGRADED_VECTOR_COSINE_FLOOR,
        });
      }
    }

    const fusionStarted = Date.now();
    let fusionStatus: StageTiming['status'] = 'skipped';
    try {
      if (vectorResults.length > 0 || keywordResults.length > 0) {
        // #35-B2: RRF dedups only exact identity keys; overlapping adjacent
        // chunks carry different keys and would otherwise occupy a second
        // topK slot and consume context budget twice. Collapse near-duplicate
        // candidates HERE — the single choke point before the `retrieved`
        // event, rerank, and the top-K slice fallbacks.
        fusedResults = dedupeNearDuplicates(rrfFuse([vectorResults, keywordResults], 60));
        fusionStatus = 'ran';
      } else {
        fusedResults = [];
      }
    } catch (err) {
      console.error('[RAGOrchestrator] RRF fusion failed:', err);
      fusionStatus = 'failed';
      yield {
        type: 'error',
        data: {
          stage: 'rrf_fusion',
          message: err instanceof Error ? err.message : 'RRF fusion failed',
        },
      };
    }

    stageTimings.fusion = { ms: Date.now() - fusionStarted, status: fusionStatus };

    yield {
      type: 'retrieved',
      data: { vectorResults, keywordResults, fusedResults },
    };

    // Stage 5: Optional reranking. Track whether the cross-encoder actually ran
    // so the relevance floor is applied on the correct score scale (F3).
    let didRerank = false;
    if (doRerank && fusedResults.length > 0) {
      const rerankStarted = Date.now();
      try {
        if (this.rerankerService.isReady() && this.rerankerService.canRerank(fusedResults.length)) {
          yield { type: 'reranking', data: { count: fusedResults.length } };

          // Issue #40 RC3: rerank on the contextualized query so the
          // cross-encoder scores against a self-contained question.
          const rerankedResults = await this.rerankerService.rerank(retrievalQuery, fusedResults, topK);

          yield { type: 'reranked', data: { results: rerankedResults } };
          contextChunks = rerankedResults;
          didRerank = true;
          stageTimings.rerank = { ms: Date.now() - rerankStarted, status: 'ran' };
        } else {
          contextChunks = fusedResults.slice(0, topK);
          stageTimings.rerank = { ms: Date.now() - rerankStarted, status: 'skipped' };
        }
      } catch (err) {
        console.error('[RAGOrchestrator] Reranking failed, using fused results:', err);
        yield {
          type: 'error',
          data: {
            stage: 'reranking',
            message: err instanceof Error ? err.message : 'Reranking failed',
          },
        };
        contextChunks = fusedResults.slice(0, topK);
        stageTimings.rerank = { ms: Date.now() - rerankStarted, status: 'failed' };
      }
    } else {
      contextChunks = fusedResults.slice(0, topK);
    }

    // F3: relevance floor. Pick the floor by the score scale contextChunks
    // actually carries — cross-encoder scores (after rerank) vs RRF scores.
    if (contextChunks.length > 0) {
      const floor = didRerank ? MIN_CROSS_SCORE : MIN_RRF_SCORE;
      const before = contextChunks.length;
      contextChunks = contextChunks.filter((c) => c.score >= floor);
      if (contextChunks.length < before) {
        // Structured content-gap log for future governance consumers (PR-7 #26
        // wires a real store; the format is stable from now). bestScore is the
        // strongest surviving chunk after the floor (null if all were dropped).
        // issue #248 AC5: result metadata and counts only — no query text, no
        // hashed query ids.
        console.info('[RAG] content-gap', {
          bestScore: contextChunks.length > 0 ? contextChunks[0].score : null,
          droppedByFloor: before - contextChunks.length,
          scale: didRerank ? 'cross-encoder' : 'rrf',
        });
      }
    }

    // F11: token budget. Keep the user's question in-prompt by reserving space
    // for the system prompt, the question, and generation, then fitting only as
    // many ranked chunks (highest first) as the remaining budget allows. Drop
    // whole chunks that overflow — never truncate mid-chunk. Applied BEFORE the
    // abstention check so that budget-induced emptiness also abstains.
    //
    // Issue #40 RC1: history is also in the prompt (threaded by buildMessages),
    // so charge it to reservedTokens here. Without this term, history + context
    // could silently overflow DEFAULT_N_CTX. The caller caps history length; the
    // safety margin covers chat-template control tokens.
    const historyText = history.map((t) => t.content).join('\n');
    // D7 (issue #83): pinnedContext is charged through the same extracted sum
    // as every other prompt channel — dropping the term there would let pin +
    // history + context silently overflow DEFAULT_N_CTX (C3 pins both ways).
    const reservedTokens = computeReservedTokens({
      systemPrompt,
      question,
      historyText,
      pinnedContext: options.pinnedContext,
      groundedInstruction: options.groundedFraming
        ? `${options.groundedFraming.instruction}${options.groundedFraming.questionLabel}`
        : undefined,
      maxTokens,
    });
    const contextBudgetChars = Math.max(0, (DEFAULT_N_CTX - reservedTokens) * CHARS_PER_TOKEN);
    const budgeted = fitContextRows(contextChunks, contextBudgetChars);
    const droppedForBudget = contextChunks.length - budgeted.length;
    contextChunks = budgeted;

    // #364 (E10): drop-conditional browser budget diagnostics — the twin of
    // the desktop '[RAG] budget' drop record (backend/engine.ts). The browser
    // has no LLM tokenizer (wllama/webllm expose none), so every number here
    // is an ESTIMATE and the record labels itself: estimated: true.
    // NUMBERS ONLY — never prompt or chunk content (redaction-safe: the
    // #256 twins' quoted-value rules do not fire on numeric values).
    if (droppedForBudget > 0) {
      console.info('[RAG] budget-parity', {
        estimated: true,
        reservedTokens,
        contextBudgetChars,
        droppedForBudget,
      });
    }

    // C5 (issue #72): grounded/general provenance. Stamped AFTER the F11
    // budget trim and BEFORE the abstention check so every complete event
    // (abstain short-circuit included) carries the same decision the
    // abstention gate just made: non-empty surviving evidence => "grounded".
    const grounding: 'grounded' | 'general' = contextChunks.length > 0 ? 'grounded' : 'general';

    // F2: abstention. If no chunks survive the floor AND budget, short-circuit
    // BEFORE generation so the model never answers from pretrained knowledge
    // with no source. The UI renders a visually distinct abstention state.
    // (Issue #156 removed the former image-question fall-through: the browser
    // LLM is text-only LFM2-1.2B-RAG, so an empty corpus always abstains.)
    if (contextChunks.length === 0) {
      yield {
        type: 'complete',
        data: {
          answer: '',
          sources: [],
          chunks: [],
          grounding,
          // D6 (issue #82): no cited chunks → no learn results.
          learn: [],
          abstain: true,
          abstainReason:
            retrievalDegraded && keywordResults.length === 0
              ? 'retrieval_degraded'
              : 'insufficient_evidence',
          retrievalDegraded,
          retrievalMode: vectorSearchSucceeded ? (keywordSearchSucceeded ? 'hybrid' : 'vector-only') : keywordSearchSucceeded ? 'keyword-only' : 'unavailable',
          degradationCause,
          retryAvailable: retrievalDegraded,
          requestId,
          stageTimings: finishStageTimings(stageTimings),
          contextTrimmed: droppedForBudget > 0 ? droppedForBudget : undefined,
        },
      };
      return;
    }

    // Collect unique source filenames for the legacy sources field (fall back to
    // docId when a chunk has no filename). The structured citations live in the
    // chunks array (F7).
    const sourceSet = new Set<string>();
    for (const chunk of contextChunks) {
      sourceSet.add(chunk.source ?? chunk.docId);
    }
    const sources = Array.from(sourceSet);

    // Stage 6: Build context from chunks
    const contextText = this.buildContext(contextChunks);
    // Issue #40 RC1: thread history into the message array (between system and
    // the current user turn) so the model has conversational continuity.
    // D7 (issue #83): thread the pinned-slide text into the USER turn (C9 pins
    // the placement: never the system prompt, never a history turn).
    const contextMessages = this.buildMessages(
      systemPrompt,
      question,
      contextText,
      history,
      options.pinnedContext,
      options.groundedFraming,
    );

    yield {
      type: 'generating',
      data: { contextLength: contextText.length, sourceCount: sources.length },
    };

    // Stage 7 & 8: Generate answer with streaming.
    // Issue #40 RC2 (NR1 critical fix): forward repeatPenalty/frequencyPenalty/
    // presencePenalty here — without this forward, the penalty fields added to
    // presets/LLMGenerateOptions never cross the orchestrator→service boundary
    // and the anti-repetition fix is a silent no-op.
    const generateOptions = { maxTokens, temperature, topP, repeatPenalty, frequencyPenalty, presencePenalty, signal };
    const generationStarted = Date.now();
    try {
      if (streamTokens) {
        for await (const token of this.llmService.generate(contextMessages, generateOptions)) {
          if (signal?.aborted) {
            throw new DOMException('The operation was aborted.', 'AbortError');
          }
          fullAnswer += token;
          yield { type: 'token', data: token };
        }
      } else {
        fullAnswer = await this.llmService.generateComplete(contextMessages, generateOptions);
        yield { type: 'token', data: fullAnswer };
      }
    } catch (err) {
      console.error('[RAGOrchestrator] Generation failed:', err);
      yield {
        type: 'error',
        data: {
          stage: 'generation',
          message: err instanceof Error ? err.message : 'Generation failed',
        },
      };
      return;
    }
    stageTimings.generation = { ms: Date.now() - generationStarted, status: 'ran' };

    // Stage 9: Yield final complete event. `chunks` is the exact contextChunks
    // array passed to buildContext, in order — the model's [1],[2] citations map
    // onto it by index (F7 numbering invariant).
    //
    // D6 (issue #82): learn[] = the union of direct training-slide hits and
    // linked slides of the cited chunks, ranked and deduped by the same
    // kernel the other surfaces run. browser-training-parity (AC6): the
    // linked half is computed from the vector index (the browser has no #80
    // links table) — best-effort, time-bounded, skipped for general answers.
    let links: LinkedSlide[] = [];
    if (grounding !== 'general' && this.embeddingService.isReady() && this.vectorIndex.isReady()) {
      links = await linkedSlidesWithin(contextChunks, {
        encodeBatch: (texts) => this.embeddingService.encodeBatch(texts),
        search: (vector, k) => this.vectorIndex.search(vector as EmbeddingVector, { k }),
      });
    }
    const learn = buildLearnResults(contextChunks, { grounding, links });
    yield {
      type: 'complete',
      data: {
        answer: fullAnswer,
        sources,
        chunks: contextChunks,
        grounding,
        learn,
        retrievalDegraded,
        retrievalMode: vectorSearchSucceeded ? (keywordSearchSucceeded ? 'hybrid' : 'vector-only') : keywordSearchSucceeded ? 'keyword-only' : 'unavailable',
        degradationCause,
        retryAvailable: retrievalDegraded,
        requestId,
        stageTimings: finishStageTimings(stageTimings),
        contextTrimmed: droppedForBudget > 0 ? droppedForBudget : undefined,
      },
    };
  }

  /**
   * Build a formatted context string from search results. Each chunk is
   * numbered `[i+1]`; the model is instructed to cite using those numbers, and
   * the UI renders citations in the SAME order (F7 numbering invariant).
   *
   * NOTE: this no longer emits a `"Context:\n"` header — `buildMessages` owns
   * the single header (F6 removed the duplicate). It also no longer takes the
   * (unused) `question` parameter.
   */
  private buildContext(chunks: SearchResult[]): string {
    if (chunks.length === 0) {
      return '';
    }

    const contextParts: string[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const chunkText = chunk.text;
      // F1 tripwire: after the fix, every chunk reaching here MUST carry real
      // text. A missing/empty text is a regression — emit a clearly-fake
      // sentinel (never the old `Document chunk from <id>` placeholder, which
      // looked like real content) and log loudly. Do not throw, so the user
      // still gets a degraded answer instead of a hard error.
      if (chunkText === undefined || chunkText.length === 0) {
        console.error('[RAGOrchestrator] chunk reached buildContext with no text (F1 regression)', {
          docId: chunk.docId,
          chunkIndex: chunk.chunkIndex,
        });
        contextParts.push(`[${i + 1}] [MISSING CHUNK TEXT — docId ${chunk.docId}]`);
      } else {
        contextParts.push(`[${i + 1}] ${chunkText}`);
      }
      contextParts.push('');
    }

    return contextParts.join('\n');
  }

  /**
   * Build message array for LLM generation with system prompt and context.
   *
   * Issue #40 RC1: prior conversation turns are threaded between the system
   * prompt and the current user turn, so the model has conversational continuity
   * for follow-up questions. History is plain text and is capped + budgeted by
   * the caller. The chat-template sequence is: system, [...history], user.
   * (Issue #156: the user turn is a plain string — the multimodal content-part
   * shape was retired with the Gemma 4 + mmproj vision projector.)
   */
  private buildMessages(
    systemPrompt: string,
    question: string,
    context: string,
    history?: RAGHistoryTurn[],
    pinnedContext?: string,
    framing?: GroundedFraming
  ): LLMMessage[] {
    // D7 (issue #83): the pinned-slide block lives INSIDE the user turn —
    // after the numbered context (so [i] citation numbering is untouched) and
    // before the question. Empty/whitespace pins render nothing.
    const pinBlock =
      pinnedContext && pinnedContext.trim().length > 0
        ? `\n\nCurrently viewing this slide:\n${pinnedContext}`
        : '';
    // F-004: an external generator gets the desktop's grounded framing
    // (instruction, blank line, numbered passages, question label) so both
    // apps send the same text; local engines keep the "Context:" header.
    const userText = framing
      ? `${framing.instruction}\n\n${context}${pinBlock}\n\n${framing.questionLabel}${question}`
      : `Context:\n${context}${pinBlock}\n\nQuestion: ${question}`;

    const messages: LLMMessage[] = [
      { role: 'system', content: systemPrompt },
    ];
    // Thread prior turns between system and the current turn. Each turn becomes
    // a plain text message in the role it was spoken in.
    if (history && history.length > 0) {
      for (const turn of history) {
        messages.push({ role: turn.role, content: turn.content });
      }
    }
    messages.push({ role: 'user', content: userText });
    return messages;
  }

  /**
   * Clean up all services held by the orchestrator.
   * The underlying services are singletons, so this only performs any
   * orchestrator-local cleanup if necessary.
   */
  dispose(): void {
    // Services are singletons managed by their own classes.
    // This method exists for future cleanup needs and API completeness.
  }
}

// Reserve the UTF-8 byte fallback for dense scripts. The browser has no
// shared loaded tokenizer and rare Han may cost three tokens per character.
const CJK_RANGE = /[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff66-\uff9f]/;
const REPLACEMENT_OR_SURROGATE = /[\ud800-\udfff\ufffd]/;

function budgetUnits(text: string): number {
  let units = 0;
  for (const char of text) {
    if (char.length === 2) units += 4 * CHARS_PER_TOKEN;
    else if (REPLACEMENT_OR_SURROGATE.test(char)) units += 3 * CHARS_PER_TOKEN;
    else units += CJK_RANGE.test(char) ? 3 * CHARS_PER_TOKEN : 1;
  }
  return units;
}

// Include the same numbering and separators that buildContext renders.
export function fitContextRows<T extends { text?: string }>(chunks: T[], budget: number): T[] {
  let used = 0;
  const kept: T[] = [];
  for (const chunk of chunks) {
    const cost = budgetUnits(`[${kept.length + 1}] ${chunk.text ?? ''}\n\n`);
    if (used + cost > budget) continue;
    kept.push(chunk);
    used += cost;
  }
  return kept;
}

function fitPrefix(text: string, limit: number): string {
  let units = 0;
  let end = 0;
  for (const char of text) {
    units += budgetUnits(char);
    if (units > limit) break;
    end += char.length;
  }
  return text.slice(0, end).replace(/[\ud800-\udfff]/gu, '\ufffd');
}

function estimateTokens(text: string, charsPerToken: number): number {
  return Math.ceil(budgetUnits(text ?? '') / charsPerToken);
}

/**
 * Inputs to the prompt's reserved-token sum. Every text channel that
 * `buildMessages` renders into the prompt MUST appear here — that invariant is
 * the Phase 4.2 defect-class guardrail for issue #83 ("a prompt-context
 * channel that is not charged to the token budget").
 */
export interface ReservedTokenInputs {
  systemPrompt: string;
  question: string;
  /** Concatenated prior-turn text (charged as one block, as before #83). */
  historyText: string;
  /** D7 (issue #83): pinned-slide text; charged exactly like history. */
  pinnedContext?: string;
  /** F-004: the external grounded framing text (instruction + question label), when used. */
  groundedInstruction?: string;
  maxTokens?: number;
}

/**
 * Token budget reserved BEFORE context chunks are fitted (F11), extracted in
 * #83 so the every-channel-charged invariant is directly unit-testable
 * (computeReservedTokens must include the pinnedContext term; C3(ii)/(iii)
 * pin the behavioral consequence in both directions).
 */
export function computeReservedTokens(inputs: ReservedTokenInputs): number {
  return (
    estimateTokens(inputs.systemPrompt, CHARS_PER_TOKEN) +
    estimateTokens(inputs.question, CHARS_PER_TOKEN) +
    estimateTokens(inputs.historyText, CHARS_PER_TOKEN) +
    estimateTokens(inputs.pinnedContext ?? '', CHARS_PER_TOKEN) +
    estimateTokens(inputs.groundedInstruction ?? '', CHARS_PER_TOKEN) +
    (inputs.maxTokens ?? 512) +
    TOKEN_SAFETY_MARGIN
  );
}

/**
 * Issue #40 RC3: rewrite a pronoun-heavy / short / continuation follow-up into a
 * self-contained retrieval query using recent conversation history. Deterministic
 * heuristic (Option B per the issue) — runs in microseconds, never fails, and
 * degrades to the original question when no rewrite applies. Applied to the
 * embedding, keyword, and reranker inputs so all three retrieval legs operate on
 * a query with topical signal.
 *
 * Inspired by — but deliberately broader than — the server-side heuristic in
 * rag_engine.py:420-455 (anaphora + short-non-wh + continuation keywords). The
 * browser app is the primary surface and benefits from more aggressive
 * follow-up detection; documented divergences:
 *  - the anaphora set also covers they/them/their + "the second/first/last";
 *  - when no prior USER turn exists it falls back to the last ASSISTANT answer's
 *    first sentence (the server only ever uses last_user_msg).
 * A self-contained question passes through unchanged (preserves first-turn
 * recall — acceptance criterion). Exported for unit testing.
 */
const ANAPHORIC_RE =
  /\b(it|this|that|these|those|they|them|their|the above|the previous|the (?:second|first|last))\b/i;
const FOLLOWUP_WORDS = new Set([
  'more', 'elaborate', 'detail', 'explain', 'expand', 'further',
  'also', 'another', 'compare', 'difference', 'versus', 'vs',
  'similar', 'unlike', 'deeper',
]);
const WH_WORDS = new Set(['what', 'who', 'when', 'where', 'which', 'how', 'why']);

/**
 * Does `question` look like a follow-up that lacks standalone topical signal?
 * Three patterns (mirroring the server's detection, slightly broader):
 *  1. anaphora / pronoun reference (it / this / that / they / ...);
 *  2. very short (<=4 words) AND not starting with a wh-word;
 *  3. continuation keywords (elaborate / more / compare / ...) — but ONLY when
 *     the question does NOT start with a wh-word, so a self-contained comparison
 *     question like "What is X vs Y?" passes through unchanged (a wh-word start
 *     is a strong signal the question is already self-contained, even if it
 *     contains a continuation keyword like "vs").
 */
function isFollowup(question: string): boolean {
  const q = question.trim();
  if (!q) return false;
  const ql = q.toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const first = (ql.split(/\s+/)[0] ?? '').replace(/[^\w]/g, '');
  const startsWithWh = WH_WORDS.has(first);
  // Pattern 1: anaphora / pronoun reference.
  if (ANAPHORIC_RE.test(ql)) return true;
  // Pattern 2: very short non-wh question.
  if (words.length <= 4 && !startsWithWh) return true;
  // Pattern 3: continuation keywords — only when the question does not start
  // with a wh-word (avoids rewriting self-contained "What is X vs Y?" queries).
  if (
    !startsWithWh &&
    words.some((w) => FOLLOWUP_WORDS.has(w.toLowerCase().replace(/[^\w]/g, '')))
  ) {
    return true;
  }
  return false;
}

/**
 * Issue #40 RC3: produce the retrieval query. Returns the original question
 * unchanged when it is already self-contained or when there is no history to
 * contextualize with. Otherwise prepends the most recent substantive USER turn
 * (preferred — it states the topic directly), falling back to the most recent
 * ASSISTANT answer's first sentence.
 */
export function contextualizeRetrievalQuery(
  question: string,
  history: RAGHistoryTurn[]
): string {
  const q = question.trim();
  if (!q || history.length === 0 || !isFollowup(q)) return question;
  // Prefer the most recent substantive USER turn.
  for (let i = history.length - 1; i >= 0; i--) {
    const t = history[i];
    if (t.role === 'user' && t.content.trim()) {
      return `${t.content.trim()} ${question}`;
    }
  }
  // Fall back to the most recent ASSISTANT answer's first sentence.
  for (let i = history.length - 1; i >= 0; i--) {
    const t = history[i];
    if (t.role === 'assistant' && t.content.trim()) {
      const firstSentence = t.content.trim().split(/[.!?\n]/)[0];
      if (firstSentence.trim()) return `${firstSentence.trim()} ${question}`;
    }
  }
  return question;
}

/**
 * Convenience function to create a new RAGOrchestrator instance. Uses the
 * offline-first default engine (wllama) via getLLMService() — never WebLLM,
 * which would fetch weights from a CDN and break the air gap (F10).
 */
export function getRAGOrchestrator(): RAGOrchestrator {
  return new RAGOrchestrator({ llmService: getLLMService() });
}
