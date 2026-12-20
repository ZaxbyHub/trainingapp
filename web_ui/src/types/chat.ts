/**
 * Shared chat types for the Document Q&A application.
 */

import type { LearnResult } from '../lib/api/types';
import type { SafetyTurnMetadata } from '../lib/rag/safety-classifier';

export type MessageRole = 'user' | 'assistant' | 'system';

/** A rendered image attached to a chat message (preview only; no raw bytes). */
export interface ChatImage {
  id: string;
  /** Data URL used to render the thumbnail. */
  dataUrl: string;
  mimeType: string;
  fileName?: string;
}

/** Structured, per-chunk citation reference rendered as a numbered pill (F7). */
export interface CitationRef {
  docId: string;
  chunkIndex: number;
  /** Filename of the source document. */
  source?: string;
  /** Page number within the source document, when known. */
  page?: number;
  /** Chunk text (or a snippet) shown on click-through. */
  text?: string;
  /** C7 (issue #74): owning knowledge pack id, when the chunk came from a pack. */
  packId?: string;
  /** C7 (issue #74): active pack version the cited chunk is attributed to. */
  packVersion?: string;
  /** C7 (issue #74): pack manifest published_at (RFC3339), when known. */
  packPublishedAt?: string;
}

/** Cross-page navigation into the embedded training player (D6, issue #82). */
export interface TrainingTarget {
  packId?: string;
  slideId: string;
}

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  /** Source filenames (legacy render path; kept for backward compatibility). */
  sources?: string[];
  /** Structured numbered citations, aligned with the model's [1],[2] order (F7). */
  citations?: CitationRef[];
  /** C5 (issue #72): grounded/general provenance of this answer; present when
   *  the answering surface emitted it (badge render input). */
  grounding?: 'grounded' | 'general';
  /** Learn-panel rows (issue #82): "where to learn this" deep links. */
  learn?: LearnResult[];
  /** True when the pipeline abstained (no usable evidence) instead of answering (F2). */
  abstain?: boolean;
  /** Why the pipeline abstained. */
  abstainReason?: 'insufficient_evidence' | 'retrieval_degraded';
  /** True when retrieval ran keyword-only because semantic search was unavailable (F4). */
  retrievalDegraded?: boolean;
  /** #440: the retrieval mode that actually ran for this answer. */
  retrievalMode?: 'hybrid' | 'vector-only' | 'keyword-only' | 'unavailable';
  /** #440: first degradation cause (null when healthy). */
  degradationCause?: 'embedding-unavailable' | 'embedding-encode-failed' | 'vector-index-not-ready' | 'vector-search-failed' | null;
  /** #440: true iff degraded (the preserved question can be retried). */
  retryAvailable?: boolean;
  /** #440: bounded synthetic per-answer request id. */
  requestId?: string;
  /** #440: per-stage readiness/timing evidence. */
  stageTimings?: { total?: number };
  /** Issue #365 (WI4): set when this answer is a safety-branch refusal (the
   *  question was detected as out-of-scope clinical advice). Persisted so a
   *  reloaded conversation still renders the safety notice instead of the
   *  grounding badge, and suppresses copy/citation actions on the refusal. */
  safety?: SafetyTurnMetadata;
  /** Structured error string when generation failed mid-stream (S6). Rendered
   *  as a styled error card instead of being injected into `content`. */
  error?: string;
  /** #269 (AC7): the user stopped this answer (Stop). Persisted so a reloaded
   *  conversation still renders the "Response stopped" note instead of
   *  masquerading as a finished answer. Wins over `interrupted` when both. */
  stopped?: boolean;
  /** #269 (AC5/AC6): the answer was interrupted mid-stream (a checkpointed
   *  partial); the bubble renders the interrupted note beside the partial
   *  content. Cleared by the terminal save when the turn completes. */
  interrupted?: boolean;
  timestamp: number;
  /** Transient UI flag — stripped before persistence (S3). Drives the
   *  streaming cursor; never persisted to IndexedDB. */
  isStreaming?: boolean;
  /** Images the user attached to this message (multimodal). */
  images?: ChatImage[];
}

export interface ChatState {
  messages: ChatMessage[];
  isLoading: boolean;
  error: string | null;
}
