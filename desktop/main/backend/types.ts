// Shared types and configuration for the Electron backend host (issue #61).
//
// The selector contract (acceptance spec b3-backend-default.test.ts /
// b3-backend-selector.test.ts): `createBackendHost(config)` returns ONE of two
// implementations behind the SAME `BackendHost` interface, chosen only by
// `backend.mode` (`"node"` default, or `"sidecar"` per ADR-0003 — that ADR
// decided node on measured evidence (docs/adr/0003-desktop-backend.md); the
// sidecar mode stays reachable and flipping the default is a one-line change
// here).
//
// This module must stay electron-free: it is imported by the headless
// dev-server entry that CI and the acceptance checks run under plain node.
import type { RetrievalSurface } from './retrieval/hybrid.js';
import type { PacksSecurityOverrides } from './packs/pack-extract.js';

export type { RetrievalSurface };

export type BackendMode = 'node' | 'sidecar';

/** The ONE interface B4-B9 (#62-#67) import. Never widen per-mode. */
export interface BackendHost {
  readonly mode: BackendMode;
  /** Bind 127.0.0.1 on an OS-assigned random free port (B3 contract, docs/security/desktop.md). */
  start(): Promise<BackendHandle>;
  /** Idempotent; stops listeners and (sidecar mode) the child process. */
  stop(): Promise<void>;
}

/** FROZEN IPC shape (desktop:get-backend): address only — never add token or
 *  secret fields here; credentials travel exclusively via desktopApi.getAuthToken(). */
export interface BackendHandle {
  mode: BackendMode;
  port: number;
  url: string;
}

export interface SidecarLaunchConfig {
  /** Executable to spawn (e.g. a PyInstaller api_server binary, or `python`). */
  command: string;
  args?: string[];
  /** Working directory for the child (documented in docs/security/desktop.md). */
  cwd?: string;
  /** Extra env merged over process.env for the child. */
  env?: Record<string, string>;
  /** Bounded readiness wait for GET /health (ms). PyInstaller onefile
   *  binaries extract themselves on first boot — give that a wide bound. */
  healthTimeoutMs?: number;
}

/** Uploaded-file ingest input (B6, issue #64): /ingest/file + /ingest/batch. */
export interface IngestFileInput {
  name: string;
  data: Uint8Array;
}

export interface IngestResult {
  success: boolean;
  documents: number;
  chunks_added: number;
  message: string | null;
}

export interface BatchIngestResult {
  total_files: number;
  successful: number;
  failed: number;
  results: Array<{ filename: string; success: boolean; chunks_added?: number; error?: string }>;
}

/**
 * The B6 document/store surface an engine can be handed at runtime (host ->).
 * Structural — the concrete implementation lives in store/document-surface.ts
 * and is attached via EngineSurface.attachDocumentSurface (defined here so the
 * CONTRACT module never depends on the implementation).
 */
export interface DocumentSurface {
  listDocuments(): Promise<{ documents: Array<{ id: string; chunk_count: number; generation?: string }>; total: number }>;
  clearDocuments(): Promise<void>;
  ingestDirectory(directory: string): Promise<IngestResult>;
  ingestFile(input?: IngestFileInput): Promise<IngestResult>;
  ingestBatch(inputs?: IngestFileInput[]): Promise<BatchIngestResult>;
  /**
   * The CONFIGURED embedder's id — what this process would embed with right
   * now. Not necessarily what built the stored vectors; see
   * `vectorsEmbeddingModelId` (issue #198).
   */
  readonly embedderModelId: string;
  /**
   * The model that actually BUILT THE STORED VECTORS, from
   * meta.embedding_model_id. Empty string when no vector has ever been written,
   * so callers must fall back to `embedderModelId`.
   *
   * Required rather than optional so no implementation can silently omit it and
   * keep reporting the configured id forever — which is the defect #198
   * records. Mirrored on `StoreDocumentSurface` in
   * `store/document-surface.ts`; this is the interface the engines consume.
   */
  readonly vectorsEmbeddingModelId: string;
}

/** Corruption-recovery choice callback (B6): restore from backup or start fresh. */
export type StoreCorruptionChoice = 'restore' | 'fresh';

/** Ingest progress event shape (B6): `ingest:progress` for B9's bar. */
export interface IngestProgressEvent {
  docId: string;
  phase: string;
  percent: number;
}

/**
 * Memory telemetry event shape (B8, issue #66): `memory:event` for B9.
 * `downgrade` fires once when sustained pressure latches the Quality->Fast
 * switch (carrying the observed free-RAM value); `recovery-eligible` fires
 * once when the recovery window matures; `telemetry` carries informational
 * budget notices (e.g. a worker-pool size >1 rejected by the ORT guardrail);
 * `sampler-stale` (issue #232) fires once when a sampler tick has not settled
 * for over one telemetry interval — workerMemory, pressure observation and
 * further memory events are frozen until a tick completes again.
 */
export interface MemoryEvent {
  type: 'downgrade' | 'recovery-eligible' | 'telemetry' | 'sampler-stale';
  effectiveProfile?: 'quality' | 'fast';
  freeMemMb?: number;
  detail?: string;
}

export interface BackendHostConfig {
  mode?: BackendMode;
  /** Per-launch transport token (from security/token.ts, or a test token). */
  token: string;
  tokenHeaderName?: string;
  allowedOrigins?: string[];
  sidecar?: Partial<SidecarLaunchConfig> & { port?: number };
  /** Env override for mode resolution (tests); defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Node mode only: an explicit engine (B4); defaults to resolveNodeEngine(env). */
  engine?: EngineSurface;
  /** Node mode only (B5, issue #63): absolute path of the per-profile SQLite
   *  store file. When set, start() opens and applies the authoritative
   *  schema (contracts/store.schema.sql) through backend/store/sqlite-store.ts,
   *  failure-isolated: a store error logs via console.error and the host
   *  continues (the store is not load-bearing until B6). When unset, no
   *  store is opened. The Electron bootstrap passes <userData>/store/store.db;
   *  the headless dev-server honors TRAININGAPP_DESKTOP_STORE_PATH.
   *  Sidecar mode never opens the store. */
  storePath?: string;
  /** Node mode only (B5): embedding width recorded in meta.embedding_dims
   *  and used for the vec0 table; defaults to DEFAULT_EMBEDDING_DIMS (384,
   *  the current Python embedder) until ADR-0001 (#55) decides the
   *  production value. */
  storeEmbeddingDims?: number;
  /** Node mode only (universal-provider-settings-overhaul): external model
   *  endpoint wiring for the default engine — the main-process SecretStore
   *  (safeStorage-backed in Electron, in-memory in the headless dev-server)
   *  and the installer-manifest airgap flag. Ignored when `engine` is
   *  injected (the injected engine carries its own). */
  externalProvider?: {
    secretStore?: import('../security/secret-store.js').SecretStore;
    airgap?: boolean;
  };
  /** #373: commit-faithful pack governance sink (emit inside the pack tx). */
  auditSink?: { emit(envelope: import('./audit-outbox.js').DesktopAuditEnvelope): void };
  /** #373 test/main seam: fires when a settings commit section is entered. */
  onSettingsSectionEntry?: (section: { patch: Record<string, unknown> }) => void;
  /** Node mode only (B6, issue #64): directory for store backups created by
   *  the recovery/backup surfaces. Defaults to <storeDir>/backups. */
  storeBackupsDir?: string;
  /** Node mode only (D6, issue #82): installed-packs root so the learn
   *  assembler can enrich results with slide metadata from
   *  <packsRoot>/<packId>/docs/<path>. Optional: without it, learn results
   *  fall back to store-derived titles and empty sections. The Electron
   *  bootstrap passes resolvePacksRoot(). */
  packsRoot?: string;
  /** Node mode only (issue #75, C8): pack-installation security overrides —
   *  extraction limits (maxUncompressedBytes / maxEntries /
   *  maxCompressionRatio), the embedding-model gate target
   *  (embeddingModelId), and the opt-in signature policy (requireSignature +
   *  trustedKeys, ed25519 over the canonical manifest). Every field is
   *  optional; unset fields fall back to the TRAININGAPP_PACKS_* env seam and
   *  then the pinned defaults (2 GiB / 5000 entries / 100:1 / pin
   *  'bge-small-en-v1.5' / signatures off). Shared by the zip-upload
   *  extractor and PackManager's install gates. */
  packsSecurity?: PacksSecurityOverrides;
  /** Node mode only (B6): ingest progress sink. The Electron bootstrap
   *  forwards these to the renderer as `ingest:progress` IPC events. */
  onIngestProgress?: (event: IngestProgressEvent) => void;
  /** Node mode only (B8, issue #66): memory telemetry/downgrade event sink.
   *  The Electron bootstrap forwards these to the renderer as `memory:event`
   *  IPC events (B9 owns the UI). */
  onMemoryEvent?: (event: MemoryEvent) => void;
  /** Node mode only (B6): corruption prompt seam. When the store file fails
   *  the startup integrity check, the host asks the embedder of this callback
   *  whether to restore from the latest backup or start fresh; when unset,
   *  the host auto-recovers (restore when a backup exists, else fresh). */
  onStoreCorruption?: (info: { dbPath: string; message: string }) => Promise<StoreCorruptionChoice>;
  /** Surfacing seam (sidecar mode): called once when the restart budget is
   *  exhausted. Bootstrap wires it to a fail-loud user-visible notice; B9
   *  owns any richer UX. Requests keep getting contract-safe 502s. */
  onGiveUp?: (attempts: number) => void;
}

/**
 * Reserved profile-identifying header slot (issue #61, evidence note): B6
 * (#64) will populate profile-scoped storage later. The host ACCEPTS this
 * header on every route (never rejects it) and ignores the value until B6
 * gives it meaning, so wiring B6 in cannot change the wire contract.
 */
export const RESERVED_PROFILE_HEADER_NAME = 'X-Profile-Id';

/** Env var that flips the default backend mode (tests, dev, ADR flip). */
export const BACKEND_MODE_ENV = 'TRAININGAPP_DESKTOP_BACKEND_MODE';

/**
 * Default backend mode. ADR-0003 (#57) decided node on measured evidence
 * (docs/adr/0003-desktop-backend.md): the spike measured the packaged Node
 * slice streaming end-to-end while the PyInstaller-frozen python-sidecar LLM
 * load is blocked; the selector keeps an ADR flip mechanical (config default
 * change only).
 */
export const DEFAULT_BACKEND_MODE: BackendMode = 'node';

/** Resolve the backend mode: explicit config beats env beats the default. */
export function resolveBackendMode(opts?: {
  mode?: BackendMode;
  env?: Record<string, string | undefined>;
}): BackendMode {
  if (opts?.mode) return opts.mode;
  const raw = (opts?.env ?? process.env)[BACKEND_MODE_ENV];
  if (raw === 'node' || raw === 'sidecar') return raw;
  return DEFAULT_BACKEND_MODE;
}

// ---- engine surface (what the guarded routes call in node mode) ------------

export interface CancellationFlag {
  isSet(): boolean;
}

export interface EngineQueryOptions {
  medical?: { session: string; retrieval: boolean };
  nResults?: number;
  history?: unknown[];
  pinnedSlide?: PinnedSlideEvidence;
  streamCallback?: (token: string) => void;
  cancellationEvent?: CancellationFlag;
  /**
   * Per-call generation budget (issue #223 AC4). Settings override wins when
   * set; the profile default applies when neither is set. Product callers
   * never pass it — the bench driver does.
   */
  maxTokens?: number;
}

/** One Learn-panel entry (issue #82 / D6) — mirrors api_server.py LearnResult. */
export interface LearnResultRow {
  slide_id: string;
  title: string;
  section: string;
  score: number;
  reason: 'direct' | 'linked';
  snippet?: string;
  pack_id?: string;
}

/** A retrieval-cited chunk handed to the learn assembler (issue #82). */
export interface CitedChunk {
  chunkId: string;
  score: number;
  /** C4 (issue #71): pack attribution of the precedence-winning claim; absent/null for unpackaged chunks. */
  source?: string;
  pageNumber?: number;
  excerpt?: string;
  packId?: string | null;
  packVersion?: string | null;
  packPublishedAt?: string | null;
}

export interface PinnedSlideEvidence {
  slideId: string;
  packId: string;
  chunks: Array<CitedChunk & { text: string; source: string }>;
}

/**
 * C4 (issue #71): one /ask citation as serialized on the wire (mirror of the
 * OpenAPI Citation schema). Older and non-paginated documents have no page.
 */
export interface Citation {
  source: string;
  page: number | null;
  excerpt?: string;
  pack_id: string | null;
  pack_version: string | null;
  pack_published_at: string | null;
}

/**
 * C7 (issue #74): one installed pack version as listed by GET /packs (mirror
 * of the OpenAPI PackInfo schema). `name`/`source_class` are nullable so the
 * shape also covers registry rows written before those manifest fields were
 * persisted (the C4 `published_at` additive precedent); live packs-table rows
 * always carry them (NOT NULL columns).
 */
export interface PackInfo {
  pack_id: string;
  version: string;
  name: string | null;
  source_class: string | null;
  published_at: string | null;
  active: boolean;
  supersedes: string[];
}

/**
 * C7 (issue #74): POST /packs/install response body (mirror of the OpenAPI
 * InstallPackResponse schema). Server-filesystem paths are deliberately NOT
 * exposed to the renderer.
 */
export interface InstallPackResponse {
  pack_id: string;
  version: string;
  docs_installed: number;
  chunks_added: number;
  superseded: string[];
  warnings: string[];
}

/**
 * C7 (issue #74): the host-wired pack lifecycle surface behind the /packs
 * routes. The adapter wraps PackManager; the transport layer stays
 * storage-agnostic (and zip extraction lives in the adapter, not here).
 */
export interface PackSurface {
  list(): Promise<PackInfo[]>;
  installZip(zip: Uint8Array, filename: string): Promise<InstallPackResponse>;
  installZipFile?(archivePath: string, filename: string): Promise<InstallPackResponse>;
  rollback(packId: string, toVersion: string): Promise<void>;
  remove(packId: string, version?: string): Promise<number>;
}

/**
 * Learn assembler (issue #82): derives learn[] rows from the cited chunk
 * ids. Synchronous (better-sqlite3); returns null when learn cannot be
 * computed (store closed) so callers omit the field. C5 (issue #72): the
 * second argument carries the answer's grounding value — "general" yields []
 * (mirrors learn_panel.py and web_ui learn-kernel.ts).
 */
export type LearnAssembler = (
  cited: CitedChunk[],
  grounding?: Grounding,
) => LearnResultRow[] | null;

/** C5 (issue #72): grounded/general provenance (mirrors the OpenAPI enum). */
export type Grounding = 'grounded' | 'general';

export interface EngineQueryResult {
  answer: string;
  sources: string[];
  context_length: number;
  inference_time: number;
  cancelled?: boolean;
  /** D6 (issue #82): learn-panel rows; serialized when the engine produced them. */
  learn?: LearnResultRow[];
  /** D6 (issue #82): internal only — NEVER serialized (server builds explicit payloads). */
  cited?: CitedChunk[];
  /**
   * C5 (issue #72): grounded/general provenance of the answer's evidence set.
   * "grounded" iff the final post-ranking evidence set is non-empty AND
   * floor-qualified on a non-cancelled query — the calibrated relevance
   * floor gates scores only while the reranker path is live
   * (RetrievalSurface.floorActive), so a fused/rerank-disabled result
   * resolves "general" rather than claiming a relevance decision the
   * pipeline did not make. Engines stamp it; the server falls back to
   * "general" for engine doubles that omit it.
   */
  grounding?: Grounding;
}

/**
 * B9 (issue #67): per-profile GGUF presence for GET /status/models
 * (contracts/api.openapi.yaml StatusModelsResponse). `engine` lets the
 * renderer tell the CI/dev stub fixture (which answers /ask without weights)
 * apart from a real engine whose weights are missing — only the latter is a
 * first-run blocking state. `path` is informational (staged file location).
 * 'external' (universal-provider-settings-overhaul): generation runs on a
 * configured external endpoint, so absent local GGUFs never block chat.
 */
export interface ModelStatus {
  engine: 'stub' | 'llama.cpp' | 'external';
  profile: string;
  models: {
    quality: { present: boolean; path?: string; loadedModel?: string };
    fast: { present: boolean; path?: string; loadedModel?: string };
  };
  /** #133: resident-model load state for the renderer's chat gating.
   *  `loading` = a model load is in flight (chat disabled with a notice);
   *  `ready` = resident and serving; `idle` = not loaded (dev/CI stub, or a
   *  failed warmup — the first /ask retries the load lazily). */
  resident?: {
    state: 'idle' | 'loading' | 'ready';
    profile: string | null;
    loadStartedAt: number | null;
  };
  /**
   * issue #155: the GPU decision, as the engine actually made it. `backend` is
   * what runs; `ok` is whether a GPU was usable; `reason` is always non-empty so
   * the renderer can explain a CPU fallback instead of guessing; `device` is the
   * adapter identity when the backend reported one. Optional: an external
   * endpoint has no local compute backend.
   */
  gpu?: {
    backend: 'vulkan' | 'cpu';
    ok: boolean;
    reason: string;
    /**
     * PR #159 review PRR-032: optional, matching `contracts/api.openapi.yaml`
     * (`required: [backend, ok, reason]`; `device` is nullable and may be
     * omitted) and `web_ui/src/lib/api/types.ts` (`device?: string | null`).
     * This declaration was the only one of the three that made `device`
     * mandatory, so a contract-generated client and the hand-written renderer
     * type could drift apart. The producer always emits it.
     */
    device?: string | null;
  };
}

/**
 * Thrown when inference is requested but no usable model is staged/loadable.
 * Lives in the CONTRACT module (not any engine implementation) so the
 * transport maps it to the 503 `detail` without depending on a concrete
 * engine — every EngineSurface implementation raises this same type.
 */
export class ModelNotConfiguredError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(detail);
    this.name = 'ModelNotConfiguredError';
    this.detail = detail;
  }
}

/**
 * The backend surface the routes need. StubEngine implements it with
 * documented stubs; B4-B7 will provide the real implementation.
 */
/**
 * The GET /stats payload (issue #198).
 *
 * `embedding_model` is the model that actually BUILT THE STORED VECTORS.
 * `configured_embedding_model` is the model this process is configured to embed
 * with. They are equal in the normal case and DIVERGE after a prebuilt-index
 * pack is installed into an empty store: the pack's vectors were built by the
 * pack's model, while the configured embedder is untouched. Reporting only the
 * configured id there mis-attributes an eval result to an embedding space that
 * did not produce the vectors — a wrong measurement with nothing signalling it,
 * which is worse than a missing field.
 *
 * Mirrored in `contracts/api.openapi.yaml` (StatsResponse) and
 * `api_server.py` (StatsResponse); the response shape is triplicated across all
 * three backend surfaces.
 */
export interface StatsShape {
  document_count: number;
  chunk_count: number;
  /** The model that built the stored vectors (issue #198). */
  embedding_model: string;
  /** The configured embedder's id; equals embedding_model unless a pack import diverged. */
  configured_embedding_model: string;
  llm_backend: string | null;
  documents: string[];
}

export interface SettingsAuditEnvelope {
  eventId: string;
  event: 'settings_change';
  subject: string;
  occurredAt: number;
}

export interface SettingsAuditBatch {
  capture(envelope: SettingsAuditEnvelope): void;
  flush(): void | Promise<void>;
  discard(): void;
}

export interface SettingsCommitContext {
  auditBatch?: SettingsAuditBatch | null;
}

export interface EngineSurface {
  /** #373: one custody batch per outer settings commit. */
  beginSettingsRequest?(): SettingsAuditBatch | null;
  query(question: string, opts?: EngineQueryOptions): Promise<EngineQueryResult>;
  /**
   * B4 (issue #62): best-effort readiness check that throws BEFORE any
   * response byte is written — ModelNotConfiguredError when no model is
   * staged, so the stream route can still answer the contract's 503.
   * Optional: StubEngine no-ops; callers must tolerate its absence.
   */
  preflight?(): Promise<void>;
  startMedical?(session: string): Promise<void>;
  isMedicalActive?(session: string): boolean;
  endMedical?(session: string): Promise<void>;
  /**
   * B9 (issue #67): launch-time model presence for GET /status/models.
   * Reports which inference profiles have their GGUF staged on disk (never
   * whether a model is LOADED) plus the engine discriminator so the renderer
   * can distinguish a real engine with no weights from the CI/dev stub (which
   * answers /ask without weights and must not be gated as absent).
   * Optional: callers must tolerate its absence (test doubles).
   */
  modelStatus?(): ModelStatus;
  /** #133: background model load at app start (chat gating UX). Optional —
   *  hosts without a real engine (CI stub) simply never warm up. */
  warmup?(): Promise<void>;
  /**
   * Issue #246 (AC5/AC8): the NATIVE-SWAP capability group — ONE documented
   * group, consumed all-or-nothing by the host's gpu-test coordination. An
   * engine that lacks ANY member takes the probe-only fallback; a partial
   * swap is never attempted. `shutdown` is deliberately NOT part of the
   * group: it is the separate, host-stop-only terminal teardown.
   */
  pauseQueries?(reason: string): void;
  resumeQueries?(): void;
  queriesPaused?(): string | null;
  joinLoadAndQueue?(): Promise<void>;
  /**
   * REUSABLE unload: defers behind in-flight generation (queue-tail capture),
   * joins a load in flight, and disposes the resident backend awaited — the
   * next query recreates it. Never terminal.
   */
  dispose?(): Promise<void>;
  /** Host start lifecycle reset: clears the terminal flag, any leaked pause,
   *  and bumps the operation generation (suspended old work fails re-checks). */
  resetLifecycle?(): void;
  /** TERMINAL teardown for host stop: blocks all later local construction and
   *  performs the awaited drain-and-dispose. Host stop only — never the swap. */
  shutdown?(): Promise<void>;
  search(query: string, nResults?: number): Promise<Array<{ text: string; source: string; similarity: number }>>;
  listDocuments(): Promise<{ documents: Array<{ id: string; chunk_count: number; generation?: string }>; total: number }>;
  clearDocuments(): Promise<void>;
  getStats(): Promise<StatsShape>;
  applySettingsPatch(patch: Record<string, unknown>, context?: SettingsCommitContext): { ok: true } | { ok: false; status: 400 | 422; detail: string; errors?: string[] };
  /**
   * settings-wiring-honesty: the PUT /settings `reset` directive. Restores the
   * named rag_* keys to their defaults and drops them from the explicitly-set
   * key set, so they follow the env/profile defaults again. Optional: the
   * route answers 422 for engines without it (test doubles).
   */
  resetSettings?(keys: unknown, context?: SettingsCommitContext): { ok: true } | { ok: false; status: 400 | 422; detail: string; errors?: string[] };
  /**
   * PR #140 review (FB140-001): an opaque copy of every value
   * applySettingsPatch / resetSettings can change, and its inverse. The host
   * captures before applying and restores when persisting the change fails,
   * so a 500 leaves the engine exactly as it was. Optional (test doubles);
   * a host without them cannot roll back and says so in its 500 detail.
   * PR #142 RB-001: for an engine with external.* settings the copy includes
   * the SecretStore entries, and restoreSettingsState() writes them back —
   * it restores memory first and THROWS only when that write fails.
   */
  captureSettingsState?(): unknown;
  restoreSettingsState?(snapshot: unknown): void;
  readonly profileThresholdGb?: number;
  readonly recoveryReserveGb?: number;
  responseSettings(): Record<string, unknown>;
  /**
   * universal-provider-settings-overhaul: the non-secret external.* settings
   * snapshot the host persists to <profileDir>/external.json (never
   * settings.json, never the key). Optional: engines without external
   * support return nothing to persist.
   */
  externalSnapshot?(): Record<string, unknown>;
  /**
   * universal-provider-settings-overhaul: POST /settings/external/test — test
   * a draft external endpoint (list models, check the chosen model) without
   * persisting anything. Optional: the route answers 404-equivalent 501 for
   * engines without it. `opts.signal` aborts the upstream work (the route
   * fires it when the client disconnects, PR #142 review F-002).
   */
  probeExternal?(body: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<{
    ok: boolean;
    kind?: string;
    message: string;
    models: string[];
  }>;
  ingestDirectory(directory: string): Promise<IngestResult>;
  /** B6 (issue #64): input carries the uploaded file; the no-input form is
   *  kept so pre-B6 callers/test doubles stay source-compatible (the stub
   *  answers the honest not-implemented payload). */
  ingestFile(input?: IngestFileInput): Promise<IngestResult>;
  ingestBatch(inputs?: IngestFileInput[]): Promise<BatchIngestResult>;
  /**
   * B6 (issue #64): late-bound store/document surface. The HOST opens the
   * store (its lifecycle) and attaches the surface after start(); engines
   * that support it delegate document methods there, falling back to their
   * stub otherwise. Attaching null detaches (host stop).
   */
  attachDocumentSurface?(surface: DocumentSurface | null): void;
  /**
   * B7 (issue #65): late-bound hybrid retrieval surface, mirroring the B6
   * document seam. The host builds it (store + query embedder + optional
   * worker reranker + retrieval.* config) after the store opens; engines that
   * support it delegate search()/query() retrieval there, falling back to
   * their stub otherwise. Attaching null detaches (host stop / B3 mode).
   */
  attachRetrievalSurface?(surface: RetrievalSurface | null): void;
  /**
   * D6 (issue #82): late-bound learn assembler. The host attaches it after
   * the store opens; engines that support it populate EngineQueryResult.learn
   * from the retrieval-cited chunk ids. Attaching null detaches (host stop).
   */
  attachLearnAssembler?(assembler: LearnAssembler | null): void;
}
