/**
 * audit-worker-fallback-recovery.test.ts — issue #440 AC1 regression spec.
 *
 * RED at base, GREEN after the fix. The check file itself is new at the
 * anchor, so the anchor leg reports the issue's absence signature
 * ("No test files found"); copied into the base tree it fails on the frozen
 * contract assertions below (the disclosure fields do not exist there).
 *
 * Sequence under test — one orchestrator session, ONE preserved question asked
 * three times (ask, retry after failure, retry healthy):
 *   1. cold start                  — readiness gate false (embedder never came up)
 *   2. forced embedding timeout    — encode rejects with the service's bounded
 *      reply-timeout error (the EMBEDDING_REPLY_TIMEOUT_MS path in
 *      embedding-service.ts), simulated at the orchestrator boundary
 *   3. healthy request             — gate passes again, encode succeeds,
 *      vector index used (semantic retrieval restored)
 *
 * FROZEN ANSWER CONTRACT — the public `RAGEvent` `complete.data` payload that
 * ChatPage persists onto the chat message and ChatMessageBubble consumes.
 * Field names are frozen by this spec; the fix must emit exactly these:
 *
 *   retrievalMode: 'hybrid' | 'keyword-only'
 *       The retrieval mode that ACTUALLY ran for THIS answer. 'hybrid' means
 *       the query embedding was obtained and the vector index was searched;
 *       'keyword-only' means semantic retrieval did not run for this answer.
 *   degradationCause:
 *       'embedding-unavailable' | 'embedding-encode-failed' |
 *       'vector-index-not-ready' | 'vector-search-failed' | null
 *       The set-site cause for THIS answer (null when not degraded). The four
 *       values map 1:1 onto the four degradation set-sites in
 *       rag-orchestrator.ts (gate-false, encode failure, vector index not
 *       ready, vector search error). A forced reply-timeout is an encode
 *       failure ('embedding-encode-failed'); its exact bounded message stays
 *       observable as the session health-store cause.
 *   retryAvailable: boolean
 *       true iff this answer is degraded and may be retried with the SAME
 *       preserved question; false on a healthy answer.
 *   retrievalDegraded (existing field, unchanged): true iff degraded.
 *
 * Run: `cd web_ui && npx vitest run src/__tests__/audit-worker-fallback-recovery.test.ts`
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SearchResult } from '../types/search';
import type { LLMMessage } from '../types/llm';
import type { EmbeddingVector } from '../types/embedding';

// --- Frozen contract type (declared here so the check does not depend on the
// production type gaining the fields; the fix must satisfy THIS shape). ---
interface FrozenCompleteData {
  answer: string;
  sources: string[];
  chunks: SearchResult[];
  grounding: 'grounded' | 'general';
  abstain?: boolean;
  abstainReason?: 'insufficient_evidence' | 'retrieval_degraded';
  retrievalDegraded?: boolean;
  retrievalMode?: 'hybrid' | 'keyword-only';
  degradationCause?:
    | 'embedding-unavailable'
    | 'embedding-encode-failed'
    | 'vector-index-not-ready'
    | 'vector-search-failed'
    | null;
  retryAvailable?: boolean;
  requestId?: string;
  stageTimings?: {
    embedding?: { ms: number; status: 'ran' | 'skipped' | 'failed' };
    vectorSearch?: { ms: number; status: 'ran' | 'skipped' | 'failed' };
    keywordSearch?: { ms: number; status: 'ran' | 'skipped' | 'failed' };
    fusion?: { ms: number; status: 'ran' | 'skipped' | 'failed' };
    rerank?: { ms: number; status: 'ran' | 'skipped' | 'failed' };
    generation?: { ms: number; status: 'ran' | 'skipped' | 'failed' };
    total?: number;
  };
}
interface FrozenCompleteEvent {
  type: 'complete';
  data: FrozenCompleteData;
}

// --- Mocked collaborators (same harness shape as rag-orchestrator.test.ts).
// The module under test is the REAL rag-orchestrator resolved relative to
// this file (tree under test), never an installed copy. ---

vi.mock('../lib/embeddings/embedding-service', () => ({
  getEmbeddingService: vi.fn(),
}));
vi.mock('../lib/search/vector-index', () => ({
  getVectorIndex: vi.fn(),
}));
vi.mock('../lib/search/keyword-index', () => ({
  getKeywordIndex: vi.fn(),
}));
vi.mock('../lib/search/reranker', () => ({
  getRerankerService: vi.fn(),
}));
vi.mock('../lib/llm/llm-factory', () => ({
  getLLMService: vi.fn(),
}));
vi.mock('../hooks/useServiceInitialization', () => ({
  ensureEmbeddingServiceReady: vi.fn(),
  ensureReadinessGateChecked: vi.fn(),
}));

import { RAGOrchestrator } from '../lib/rag/rag-orchestrator';
import { getEmbeddingService } from '../lib/embeddings/embedding-service';
import { getVectorIndex } from '../lib/search/vector-index';
import { getKeywordIndex } from '../lib/search/keyword-index';
import { getRerankerService } from '../lib/search/reranker';
import { getLLMService } from '../lib/llm/llm-factory';
import {
  ensureEmbeddingServiceReady,
  ensureReadinessGateChecked,
} from '../hooks/useServiceInitialization';
import { getRetrievalHealth, resetRetrievalHealth } from '../lib/rag/retrieval-health';

type Mocks = {
  encodeWithMetadata: ReturnType<typeof vi.fn>;
  encodeBatch: ReturnType<typeof vi.fn>;
  vectorIsReady: ReturnType<typeof vi.fn>;
  vectorSearch: ReturnType<typeof vi.fn>;
  keywordSearch: ReturnType<typeof vi.fn>;
  generateComplete: ReturnType<typeof vi.fn>;
  prompts: LLMMessage[][];
};

const QUESTION = 'What is the launch code for the north vault?';
const TIMEOUT_MESSAGE = 'Embedding worker reply timed out after 30000 ms';
/** Wall-clock bound for settling the failed request (the service's own 30s
 *  reply bound is exercised for real in the e2e spec; here the encode mock
 *  rejects immediately, so settling must be near-instant). */
const SETTLE_BOUND_MS = 5_000;

const KEYWORD_HITS: SearchResult[] = [
  { docId: 'kw-1', chunkIndex: 0, score: 0.5, text: 'Launch sequence note for the north vault.' },
];
const VECTOR_HITS: SearchResult[] = [
  { docId: 'vec-1', chunkIndex: 0, score: 0.9, text: 'North vault launch code documentation.' },
];

function makeMocks(): Mocks {
  const prompts: LLMMessage[][] = [];
  const generateComplete = vi.fn(async (messages: LLMMessage[]) => {
    prompts.push(messages);
    return 'Recorded answer.';
  });
  const embedding = new Float32Array(768).fill(0.1) as EmbeddingVector;
  return {
    encodeWithMetadata: vi.fn(async () => ({ vector: embedding, text: QUESTION, dimensions: 768 })),
    encodeBatch: vi.fn(async () => []),
    vectorIsReady: vi.fn(() => true),
    vectorSearch: vi.fn(async () => VECTOR_HITS),
    keywordSearch: vi.fn(() => KEYWORD_HITS),
    generateComplete,
    prompts,
  };
}

function install(m: Mocks): void {
  (getEmbeddingService as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
    encodeWithMetadata: m.encodeWithMetadata,
    encodeBatch: m.encodeBatch,
    isReady: () => true,
  });
  (getVectorIndex as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
    isReady: m.vectorIsReady,
    search: m.vectorSearch,
  });
  (getKeywordIndex as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
    isReady: () => true,
    search: m.keywordSearch,
  });
  (getRerankerService as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
    isReady: () => false,
    canRerank: () => false,
    rerank: vi.fn(async () => []),
  });
  (getLLMService as unknown as ReturnType<typeof vi.fn>).mockReturnValue({
    generate: vi.fn(),
    generateComplete: m.generateComplete,
    isReady: () => true,
  });
  (ensureReadinessGateChecked as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ready: true });
}

/** Drain one query, returning its events plus the wall-clock settle time.
 *  A hang is reported as settleMs = Infinity so the bound assertion fails
 *  with its own tagged message instead of a generic test timeout. */
async function drain(
  orchestrator: RAGOrchestrator,
  question: string,
): Promise<{ events: Array<{ type: string; data?: unknown }>; settleMs: number }> {
  const started = Date.now();
  const events: Array<{ type: string; data?: unknown }> = [];
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
  }, SETTLE_BOUND_MS);
  try {
    for await (const event of orchestrator.query(question, { streamTokens: false, rerank: false })) {
      if (timedOut) break;
      events.push(event);
    }
  } finally {
    clearTimeout(timer);
  }
  return { events, settleMs: timedOut ? Number.POSITIVE_INFINITY : Date.now() - started };
}

function completeOf(events: Array<{ type: string; data?: unknown }>): FrozenCompleteEvent {
  const found = events.find((e) => e.type === 'complete');
  expect(found, 'AC1: every attempt must settle with a complete event').toBeDefined();
  return found as unknown as FrozenCompleteEvent;
}

describe('AC1: cold start -> forced embedding timeout -> healthy request (frozen disclosure contract)', () => {
  let m: Mocks;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRetrievalHealth();
    m = makeMocks();
    install(m);
    (ensureEmbeddingServiceReady as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetRetrievalHealth();
  });

  test(
    'discloses actual mode and retry per answer, bounds the failed request, preserves the question, restores semantic retrieval',
    { timeout: 30_000 },
    async () => {
      const orchestrator = new RAGOrchestrator();

      // --- Attempt 1: cold start (readiness gate false; embedder never came up).
      (ensureEmbeddingServiceReady as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(false);
      const q1 = await drain(orchestrator, QUESTION);
      const cold = completeOf(q1.events);
      const healthAfterCold = getRetrievalHealth();

      // --- Attempt 2: gate passes, but the bounded worker reply times out.
      (ensureEmbeddingServiceReady as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      m.encodeWithMetadata.mockRejectedValueOnce(new Error(TIMEOUT_MESSAGE));
      const q2 = await drain(orchestrator, QUESTION);
      const timedOut = completeOf(q2.events);
      // Captured BEFORE attempt 3: the healthy attempt re-marks the session ok.
      const healthAfterTimeout = getRetrievalHealth();

      // --- Attempt 3: healthy — same question, semantic retrieval back.
      const vectorSearchesBeforeHealthy = m.vectorSearch.mock.calls.length;
      const q3 = await drain(orchestrator, QUESTION);
      const healthy = completeOf(q3.events);

      // (1) The failed request is BOUND and non-fatal: it settles, and no
      // event ever reports a fatal embedding stage error across the sequence.
      expect(
        q2.settleMs,
        'AC1 bounded: the forced-timeout request must settle within the bound',
      ).toBeLessThan(SETTLE_BOUND_MS);
      for (const [label, q] of [['cold', q1], ['timeout', q2], ['healthy', q3]] as const) {
        const fatalEmbedding = q.events.filter(
          (e) => e.type === 'error' && (e.data as { stage?: string }).stage === 'embedding',
        );
        expect(
          fatalEmbedding,
          `AC1 non-fatal: the ${label} attempt must not emit a fatal embedding error`,
        ).toHaveLength(0);
      }

      // (2) The cold-start answer NAMES its actual mode and offers retry.
      expect(
        cold.data.retrievalDegraded,
        'AC1 cold-start: retrievalDegraded stays true (existing contract)',
      ).toBe(true);
      expect(
        cold.data.retrievalMode,
        "AC1 cold-start disclosure: complete.data.retrievalMode must be 'keyword-only'",
      ).toBe('keyword-only');
      expect(
        cold.data.degradationCause,
        "AC1 cold-start disclosure: complete.data.degradationCause must be 'embedding-unavailable'",
      ).toBe('embedding-unavailable');
      expect(
        cold.data.retryAvailable,
        'AC1 cold-start disclosure: complete.data.retryAvailable must be true',
      ).toBe(true);

      // (3) The forced-timeout answer NAMES its actual mode — a DIFFERENT
      // cause than the cold start (the four causes must not collapse into
      // one disclosure) — and offers retry.
      expect(
        timedOut.data.retrievalDegraded,
        'AC1 timeout: retrievalDegraded stays true (existing contract)',
      ).toBe(true);
      expect(
        timedOut.data.retrievalMode,
        "AC1 timeout disclosure: complete.data.retrievalMode must be 'keyword-only'",
      ).toBe('keyword-only');
      expect(
        timedOut.data.degradationCause,
        "AC1 timeout disclosure: complete.data.degradationCause must be 'embedding-encode-failed' (distinct from the cold-start cause)",
      ).toBe('embedding-encode-failed');
      expect(
        timedOut.data.retryAvailable,
        'AC1 timeout disclosure: complete.data.retryAvailable must be true',
      ).toBe(true);
      // The bounded reply-timeout message stays observable on the session store.
      expect(
        healthAfterCold.status,
        'AC1 cold start: session health marks keyword-only',
      ).toBe('keyword-only');
      expect(
        healthAfterTimeout.status,
        'AC1 timeout: session health marks keyword-only',
      ).toBe('keyword-only');
      expect(
        healthAfterTimeout.status === 'keyword-only' ? healthAfterTimeout.cause : '',
        'AC1 timeout: session health cause names the bounded reply timeout',
      ).toMatch(/timed out/);

      // (4) The question is preserved: the failed attempt and the healthy
      // retry both still carry the SAME original question in the prompt.
      const questionIn = (index: number): boolean =>
        (m.prompts[index] ?? []).some(
          (msg) => msg.role === 'user' && msg.content.includes(`Question: ${QUESTION}`),
        );
      expect(questionIn(0), 'AC1 preservation: the cold-start attempt keeps the question').toBe(true);
      expect(questionIn(1), 'AC1 preservation: the failed attempt keeps the question').toBe(true);
      expect(questionIn(2), 'AC1 preservation: the healthy retry re-runs the same question').toBe(true);

      // (5) The healthy attempt RESTORES semantic retrieval: session health
      // recovers, the vector index is actually used, and the answer reports
      // hybrid mode with no degradation and no retry demand.
      expect(
        getRetrievalHealth().status,
        'AC1 recovery: session health returns to ok on the healthy attempt',
      ).toBe('ok');
      expect(
        m.vectorSearch.mock.calls.length - vectorSearchesBeforeHealthy,
        'AC1 recovery: the vector index is searched on the healthy attempt',
      ).toBeGreaterThan(0);
      expect(
        healthy.data.retrievalDegraded,
        'AC1 recovery: the healthy answer is not degraded',
      ).toBe(false);
      expect(
        healthy.data.retrievalMode,
        "AC1 recovery: complete.data.retrievalMode must be 'hybrid'",
      ).toBe('hybrid');
      expect(
        healthy.data.degradationCause,
        'AC1 recovery: complete.data.degradationCause must be null on a healthy answer',
      ).toBeNull();
      expect(
        healthy.data.retryAvailable,
        'AC1 recovery: complete.data.retryAvailable must be false on a healthy answer',
      ).toBe(false);
      expect(
        healthy.data.answer.length,
        'AC1 recovery: the healthy attempt answers',
      ).toBeGreaterThan(0);
      // (6) Stage timing/readiness and a bounded synthetic request id are part
      // of the answer contract (issue #440 Scope), on degraded and healthy
      // answers alike.
      for (const [label, event] of [['cold', cold], ['timeout', timedOut], ['healthy', healthy]] as const) {
        expect(typeof event.data.requestId, `AC1 ${label}: requestId must be a bounded synthetic id`).toBe('string');
        expect((event.data.requestId ?? '').length, `AC1 ${label}: requestId must be non-empty`).toBeGreaterThan(0);
        const timings = event.data.stageTimings;
        expect(timings, `AC1 ${label}: stageTimings must be present`).toBeTruthy();
        for (const stage of ['embedding', 'vectorSearch', 'keywordSearch', 'fusion', 'rerank', 'generation'] as const) {
          const entry = timings?.[stage];
          expect(entry, `AC1 ${label}: stage ${stage} must be reported`).toBeTruthy();
          expect(['ran', 'skipped', 'failed'], `AC1 ${label}: stage ${stage} must carry an explicit status`).toContain(entry!.status);
          expect(typeof entry!.ms, `AC1 ${label}: stage ${stage} must carry ms`).toBe('number');
          expect(entry!.ms, `AC1 ${label}: stage ${stage} ms must be non-negative`).toBeGreaterThanOrEqual(0);
        }
        expect(typeof timings?.total, `AC1 ${label}: total must be a number`).toBe('number');
        expect(Number.isFinite(timings?.total), `AC1 ${label}: total must be finite`).toBe(true);
      }
      expect(
        new Set([cold.data.requestId, timedOut.data.requestId, healthy.data.requestId]).size,
        'AC1: each answer carries its own bounded request id',
      ).toBe(3);
    },
  );

  test(
    'the abstain emission site carries the same frozen disclosure contract',
    { timeout: 30_000 },
    async () => {
      // Degraded AND no keyword evidence: the short-circuit abstain complete
      // (rag-orchestrator.ts abstain branch) must disclose mode/cause/retry too.
      const orchestrator = new RAGOrchestrator();
      m.vectorIsReady.mockReturnValue(false);
      m.keywordSearch.mockReturnValue([]);

      const run = await drain(orchestrator, QUESTION);
      const abstain = completeOf(run.events);

      expect(
        abstain.data.abstain,
        'AC1 abstain path: the empty-evidence attempt abstains',
      ).toBe(true);
      expect(
        abstain.data.abstainReason,
        'AC1 abstain path: abstainReason stays retrieval_degraded',
      ).toBe('retrieval_degraded');
      expect(
        abstain.data.retrievalDegraded,
        'AC1 abstain path: retrievalDegraded stays true (existing contract)',
      ).toBe(true);
      expect(
        abstain.data.retrievalMode,
        "AC1 abstain disclosure: complete.data.retrievalMode must be 'keyword-only'",
      ).toBe('keyword-only');
      expect(
        abstain.data.degradationCause,
        "AC1 abstain disclosure: complete.data.degradationCause must be 'vector-index-not-ready'",
      ).toBe('vector-index-not-ready');
      expect(
        abstain.data.retryAvailable,
        'AC1 abstain disclosure: complete.data.retryAvailable must be true',
      ).toBe(true);
    },
  );

  test(
    'a vector-search failure is disclosed with its own cause',
    { timeout: 30_000 },
    async () => {
      // The fourth degradation set-site: the query embedding succeeded and the
      // index was ready, but the vector search threw. It must not collapse into
      // the embedding-failure disclosure.
      const orchestrator = new RAGOrchestrator();
      m.vectorSearch.mockRejectedValueOnce(new Error('vector index exploded'));

      const run = await drain(orchestrator, QUESTION);
      const failed = completeOf(run.events);

      expect(
        failed.data.retrievalDegraded,
        'AC1 vector-search failure: retrievalDegraded stays true',
      ).toBe(true);
      expect(
        failed.data.retrievalMode,
        "AC1 vector-search failure: complete.data.retrievalMode must be 'keyword-only'",
      ).toBe('keyword-only');
      expect(
        failed.data.degradationCause,
        "AC1 vector-search failure: complete.data.degradationCause must be 'vector-search-failed'",
      ).toBe('vector-search-failed');
      expect(
        failed.data.retryAvailable,
        'AC1 vector-search failure: complete.data.retryAvailable must be true',
      ).toBe(true);
    },
  );
});
