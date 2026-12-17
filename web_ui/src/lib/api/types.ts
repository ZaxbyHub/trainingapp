/**
 * TypeScript interfaces matching FastAPI backend request/response shapes.
 * All field names use snake_case to match the Python backend.
 */

/**
 * Auth Types
 */
export interface TokenRequest {
  api_key: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: string;
}

export interface AuthStatusResponse {
  enabled: boolean;
  auth_required: boolean;
  method: string;
}

/**
 * Document Types
 */
export interface DocumentInfo {
  id: string;
  chunk_count: number;
  /** Stable store identity for exact per-document deletion. Older servers omit it. */
  doc_id?: string;
  /** Older listings may omit the generation required for deletion. */
  generation?: string;
  /** False when a knowledge pack still owns this document. Older servers omit it. */
  can_delete?: boolean;
}

export interface ListDocumentsResponse {
  documents: DocumentInfo[];
  total: number;
}

export interface UploadFileResponse {
  success: boolean;
  documents: number;
  chunks_added: number;
  message?: string;
}

export interface BatchFileResult {
  filename: string;
  success: boolean;
  chunks_added: number;
  error?: string;
}

export interface UploadBatchResponse {
  total_files: number;
  successful: number;
  failed: number;
  results: BatchFileResult[];
}

export interface IngestDirectoryResponse {
  success: boolean;
  documents: number;
  chunks_added: number;
  message?: string;
}

export interface DeleteDocumentsResponse {
  status: string;
}

/**
 * Question Types
 */
export interface AskRequest {
  question: string;
  n_results?: number;
}

/** One Learn-panel entry (issue #82 / D6) — mirrors api_server.py LearnResult. */
export interface LearnResult {
  slide_id: string;
  title: string;
  section: string;
  score: number;
  reason: 'direct' | 'linked';
  snippet?: string;
  pack_id?: string;
}

/** C4 (issue #71): pack-attributed citation (mirror of the OpenAPI Citation schema). */
export interface Citation {
  source: string;
  page: number | null;
  /** Bounded verbatim excerpt for the citation popover. Older servers omit it. */
  excerpt?: string | null;
  pack_id: string | null;
  pack_version: string | null;
  pack_published_at: string | null;
}

/**
 * C7 (issue #74): one installed pack version, as the ApiClient surfaces it to
 * the UI — camelCase mirrors of the wire's pack_id/source_class/published_at
 * (the frozen check stubs define this shape; see
 * DocumentsPage.packs.test.tsx).
 */
export interface PackInfo {
  packId: string;
  version: string;
  name: string | null;
  sourceClass: string | null;
  publishedAt: string | null;
  active: boolean;
  supersedes: string[];
}

/** C7 (issue #74): install outcome as the ApiClient surfaces it to the UI. */
export interface InstallPackResult {
  packId: string;
  version: string;
}

/** C7 (issue #74): wire row exactly as the /packs route emits it. */
export interface PackInfoWire {
  pack_id: string;
  version: string;
  name: string | null;
  source_class: string | null;
  published_at: string | null;
  active: boolean;
  supersedes: string[];
}

/** C7 (issue #74): GET /packs wire response. */
export interface PacksListResponse {
  packs: PackInfoWire[];
}

/** C7 (issue #74): POST /packs/install wire response (server paths deliberately not exposed). */
export interface InstallPackWireResponse {
  pack_id: string;
  version: string;
  docs_installed: number;
  chunks_added: number;
  superseded: string[];
  warnings: string[];
}

/** C7 (issue #74): POST /packs/rollback + /packs/remove bodies/responses. */
export interface PackRollbackResponse {
  ok: boolean;
}

export interface PackRemoveResponse {
  removed: number;
}

/** C5 (issue #72): grounded/general provenance (mirror of the OpenAPI enum). */
export type Grounding = 'grounded' | 'general';

export interface AskResponse {
  question: string;
  answer: string;
  sources: string[];
  context_length: number;
  inference_time: number;
  /** C5 (issue #72): provenance of the answer's evidence set; tolerate absence on older servers. */
  grounding?: Grounding;
  learn?: LearnResult[];
  /** C4 (issue #71): pack-attributed per-chunk citations; additive — tolerate absence on older servers. */
  citations?: Citation[];
}

export interface SearchRequest {
  query: string;
  n_results: number;
}

export interface SearchResult {
  text: string;
  source: string;
  similarity: number;
}

export interface SearchResponse {
  results: SearchResult[];
}

/**
 * Settings Types
 */
export interface SettingsUpdate {
  chunk_size?: number;
  chunk_overlap?: number;
  n_results?: number;
  embedding_model?: string;
  llm_backend?: string;
  [key: string]: unknown;
}

/**
 * settings-wiring-honesty: the explicitly set preset values (null when not
 * set), per contracts/api.openapi.yaml SettingsResponse.requested.
 */
export interface SettingsRequestedValues {
  n_results?: number | null;
  reranking_enabled?: boolean | null;
  max_tokens?: number | null;
  temperature?: number | null;
}

/** settings-wiring-honesty: the values the next desktop query uses (SettingsResponse.effective). */
export interface SettingsEffectiveValues {
  n_results?: number;
  reranking_enabled?: boolean;
  max_tokens?: number;
  temperature?: number;
}

export interface SettingsResponse {
  chunk_size: number;
  chunk_overlap: number;
  n_results: number;
  embedding_model: string;
  llm_backend?: string;
  // settings-wiring-honesty: OPTIONAL desktop-backend properties (the Python
  // backend and older desktop builds omit them), matching the OpenAPI schema.
  /** rag_* keys a client explicitly set. */
  explicit_keys?: string[];
  /** Explicitly set preset values, null when not set. */
  requested?: SettingsRequestedValues;
  /** The values the next query uses. */
  effective?: SettingsEffectiveValues;
  /** Whether a reranker can run on this installation. */
  reranking_available?: boolean;
  /** Stored rag_* keys no desktop query or ingest reads. */
  not_applied?: string[];
  [key: string]: unknown;
}

/**
 * Desktop backend only (universal-provider-settings-overhaul): body and result
 * of POST /settings/external/test. The key is optional (a draft key is used
 * for this probe only and never persisted); without one, the backend uses the
 * stored key only when the draft URL's origin equals the key's bound origin.
 */
export interface ExternalProbeRequest {
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  model?: string;
  apiKey?: string;
}

export interface ExternalProbeResponse {
  ok: boolean;
  kind?: 'network' | 'auth' | 'model' | 'timeout' | 'server' | 'other';
  message: string;
  models: string[];
}

/**
 * Stats Types
 */
/**
 * B9 (issue #67): GET /status/models payload — per-profile GGUF presence.
 * `engine` distinguishes the CI/dev stub fixture (answers /ask without
 * weights; never gated) from a real engine whose weights are missing.
 * 'external' (desktop backend only, universal-provider-settings-overhaul):
 * generation runs on a configured external endpoint, so absent local GGUFs
 * never gate chat.
 */
export interface ModelStatus {
  engine: 'stub' | 'llama.cpp' | 'external';
  profile: string;
  models: {
    quality: { present: boolean; path?: string; loadedModel?: string };
    fast: { present: boolean; path?: string; loadedModel?: string };
  };
  /** #133: resident-model load state ('loading' => chat disabled with a
   *  notice; optional because older/backends may omit it). */
  resident?: {
    state: 'idle' | 'loading' | 'ready';
    profile: string | null;
    loadStartedAt: number | null;
  };
  /** issue #155: the GPU decision the engine made. Absent when an external
   *  endpoint generates. `reason` is always non-empty so a CPU fallback can be
   *  explained rather than guessed at. */
  gpu?: {
    backend: 'vulkan' | 'cpu';
    ok: boolean;
    reason: string;
    device?: string | null;
  };
}

/** issue #155: the result of a GPU capability probe run, the same shape as
 *  the `gpu` member of ModelStatus. */
export interface GpuProbeResult {
  backend: 'vulkan' | 'cpu';
  ok: boolean;
  reason: string;
  device?: string | null;
}

export interface StatsResponse {
  document_count: number;
  chunk_count: number;
  embedding_model: string;
  llm_backend?: string;
  documents: string[];
}

/**
 * Error Types
 */
export interface ApiErrorResponse {
  detail: string;
  code?: string;
}

export class ApiError extends Error {
  status: number;
  detail: string;
  code: string | undefined;

  constructor(status: number, detail: string, code?: string) {
    super(detail);
    this.name = 'ApiError';
    this.status = status;
    this.detail = detail;
    this.code = code;
  }
}

/**
 * SSE Stream Types
 */
export interface StreamTokenEvent {
  token: string;
}

export interface StreamDoneEvent {
  safety?: { category: 'clinical' };
  sources: string[];
  context_length: number;
  inference_time: number;
  /** C5 (issue #72): provenance on every terminal done event; tolerate absence on older servers. */
  grounding?: Grounding;
  /** D6 (issue #82): Learn-panel rows; clients must tolerate absence on older servers. */
  learn?: LearnResult[];
  /** C4 (issue #71): pack-attributed per-chunk citations; additive — tolerate absence on older servers. */
  citations?: Citation[];
}
