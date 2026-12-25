// The guarded loopback backend listener (issue #61, Workstream B3).
//
// Composition contract (docs/security/desktop.md, "B3 integration contract"):
//   1. Bind 127.0.0.1 on a RANDOM FREE PORT (the OS assigns; caller listens).
//   2. The B2 loopback guard is mounted in front of EVERY route — including
//      /health and /auth/* — via a single guard call site before any routing.
//   3. The adapter builds the ABSOLUTE url the guard requires and folds
//      header case through the fetch Headers implementation. OPTIONS
//      (CORS preflight) is answered only AFTER the guard's gates.
//   4. The token header name comes from the caller (resolveSecurityConfig()),
//      never hard-coded, and the transport never uses Authorization: Bearer.
//   5. Rejections are static; nothing echoes the token or request material,
//      and nothing logs the token or full URLs at info level.
//
// Two backends sit behind this one listener: the local StubEngine (node
// mode) or a transparent HTTP proxy to the spawned sidecar (sidecar mode).
// Electron-free: runs under plain node (CI conformance + acceptance checks).
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { originAllowed, type LoopbackGuard } from '../security/loopback-guard.js';
import { DEFAULT_ALLOWED_ORIGINS, DEFAULT_TOKEN_HEADER_NAME } from '../security/defaults.js';
import { RESERVED_PROFILE_HEADER_NAME, ModelNotConfiguredError, type Citation, type CitedChunk, type EngineQueryResult, type EngineSurface, type Grounding, type IngestFileInput, type ModelStatus, type PackSurface, type PinnedSlideEvidence } from './types.js';
import { deleteDocument, isCanonicalDocumentGeneration } from './store/document-surface.js';
import { parsePinnedSlide, PinnedSlideUnavailableError, resolvePinnedSlide, type PinnedSlideRequest } from './pinned-slide.js';
import { classifyTopic, type SafetyTurnMetadata } from './safety-classifier.js';
import { SAFETY_REFUSAL_TEXT } from './safety-notice.js';
import { PackUploadError, stagePackUpload } from './packs/upload.js';
import { PackManagerError } from './store/pack-manager.js';
import { StoreUnavailableError, type StoreHandle } from './store/sqlite-store.js';
import { ExternalProviderError } from './net/provider-error.js';
import { extensionOf, isSupportedFile } from './ingest/extractors.js';

/** universal-provider-settings-overhaul: external.* keys never reach settings.json. */
function isExternalKey(key: string): boolean {
  return key.startsWith('external.');
}

const JSON_BODY_CAP_BYTES = 1024 * 1024; // 1 MB for JSON routes
const MULTIPART_BODY_CAP_BYTES = 60 * 1024 * 1024; // 60 MB (contract cap is 50 MB)
const LEGACY_PACK_BUFFER_CAP_BYTES = 50 * 1024 * 1024;

export interface BackendServerOptions {
  guard: LoopbackGuard;
  tokenHeaderName?: string;
  allowedOrigins?: string[];
  /** Node mode: the local engine answering the routes. */
  engine?: EngineSurface;
  /** Native document writes keep their admission-time generation through body parsing. */
  getDocumentStore?: () => StoreHandle | null;
  /** Sidecar mode: forward every request to this loopback upstream port. */
  upstreamPort?: number;
  /**
   * B8 (issue #66): generation/ingestion serialization. When wired, /ask and
   * /ask/stream execute under the scheduler's FIFO mutex (max
   * maxConcurrentGenerations) and its observability feeds the host's
   * upgrade predicate. Optional: old constructions keep working unwired.
   */
  scheduler?: {
    runGeneration<T>(fn: () => Promise<T>): Promise<T>;
  };
  /**
   * B8 (issue #66): the telemetry snapshot provider for GET /telemetry/memory.
   * Provider FUNCTION shape (host wires `() => ({ snapshot, downgrade })`).
   * When absent the known route degrades to a contract-safe 503 — never 404.
   */
  telemetry?: () => {
    snapshot: Record<string, number>;
    downgrade: { effectiveProfile: 'quality' | 'fast'; downgraded: boolean };
  };
  /**
   * B9 (issue #67): the model-presence provider for GET /status/models.
   * Host wires `() => engine.modelStatus()`. When absent the known route
   * degrades to a contract-safe 503 — never 404 (same shape as telemetry).
   */
  modelStatus?: () => ModelStatus;
  /**
   * issue #155: the GPU re-probe action for POST /settings/inference/gpu-test.
   * Host wires its probe runner. When absent the known route degrades to a
   * contract-safe 503 — never 404, same shape as telemetry and modelStatus.
   */
  gpuTest?: () => Promise<{ backend: 'vulkan' | 'cpu'; ok: boolean; reason: string; device?: string | null }>;
  /**
   * C7 (issue #74): the pack lifecycle surface behind the /packs routes.
   * Provider FUNCTION shape (`() => PackSurface | null`) because the host
   * constructs its PackManager lazily with the store. When absent (or the
   * provider returns null) the known routes degrade to a contract-safe 503 —
   * never 404 (same convention as telemetry/modelStatus).
   */
  packs?: () => PackSurface | null;
  /**
   * B9 (issue #67): persistence sink for accepted PUT /settings snapshots.
   * Host wires an atomic writer (settings.json beside the profile store).
   * Called ONLY after the engine accepted the patch; when absent, settings
   * stay engine-memory-only (CI stub runs without a store path).
   * settings-wiring-honesty: `removeKeys` (from an accepted `reset`
   * directive) are DELETED from the persisted snapshot so the next boot does
   * not replay them as explicit values.
   */
  persistSettings?: (settings: Record<string, unknown>, removeKeys?: string[]) => void;
  /**
   * universal-provider-settings-overhaul: persistence sink for the NON-SECRET
   * external.* settings snapshot (<profileDir>/external.json — a sidecar, so
   * settings.json never contains external.* and older builds keep loading
   * it). Called only after the engine accepted a patch/reset touching
   * external.* keys. The API key is never part of the snapshot.
   */
  persistExternal?: (snapshot: Record<string, unknown>) => void | Promise<void>;
  /**
   * Issue #280 (C4): post-commit settings observer, invoked after
   * commitSettingsChange returns ok on PUT /settings — for both a patch and
   * an accepted reset — with the ORIGINAL request patch object as received
   * (the reset directive keeps its `{reset: [...]}` shape). Runs BEFORE the
   * response is sent, matching the side-effect-then-response order the
   * persistence sinks already follow inside commitSettingsChange. Optional:
   * hosts without live-following settings keep working unwired.
   */
  onSettingsApplied?: (patch: Record<string, unknown>) => void | Promise<void>;
  /** #373: one mutex shared by HTTP settings commits and host apply seams. */
  settingsCommitMutex?: <T>(work: () => Promise<T>) => Promise<T>;
  /** #373 test/main seam fired after entering the serialized commit section. */
  onSettingsSectionEntry?: (section: { patch: Record<string, unknown> }) => void;
}

export const MEDICAL_IDLE_MS = 15 * 60_000;

class MedicalSessionConflict extends Error {}

function medicalRules(question: string): string[] {
  const rules = classifyTopic(question).matchedRules;
  if (/\b(?:real|actual|my|our) patient\b|\bmy (?:child|baby|son|daughter|spouse|wife|husband|parent)\b|\b(?:go to|take .{1,30} to) (?:the )?(?:er|emergency room|hospital)\b/i.test(question)) {
    return [...rules, 'medical-real-case'];
  }
  return rules;
}

// The 23 contract operations (contracts/api.openapi.yaml). Unknown paths get
// 404, known paths with a wrong method get 405 — the route TABLE is the
// conformance surface. (/telemetry/memory arrives with B8, issue #66: it is
// token-guarded like every route — it reveals process memory — and degrades
// to a contract-safe 503 when no telemetry provider is wired. /status/models
// arrives with B9, issue #67: model presence for the renderer's first-run
// gate — same known-route/503 degradation when no provider is wired.)
export const CONTRACT_ROUTES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['/health', new Set(['GET'])],
  ['/auth/status', new Set(['GET'])],
  ['/auth/token', new Set(['POST'])],
  ['/ask', new Set(['POST'])],
  ['/ask/stream', new Set(['POST'])],
  ['/medical/session', new Set(['POST'])],
  ['/medical/stream', new Set(['POST'])],
  ['/ingest', new Set(['POST'])],
  ['/ingest/file', new Set(['POST'])],
  ['/ingest/batch', new Set(['POST'])],
  ['/documents', new Set(['GET', 'DELETE'])],
  ['/documents/{doc_id}', new Set(['DELETE'])],
  ['/search', new Set(['POST'])],
  ['/settings', new Set(['GET', 'PUT'])],
  // universal-provider-settings-overhaul: desktop-backend-only connection test
  // for a draft external endpoint (persists nothing; token-guarded).
  ['/settings/external/test', new Set(['POST'])],
  // issue #155: re-run the out-of-process GPU capability probe on demand, so a
  // machine whose driver or hardware changed can recover from a stale negative
  // verdict. Persists nothing by itself; the host adopts what it returns.
  ['/settings/inference/gpu-test', new Set(['POST'])],
  ['/stats', new Set(['GET'])],
  ['/telemetry/memory', new Set(['GET'])],
  ['/status/models', new Set(['GET'])],
  // C7 (issue #74): pack lifecycle surface. POST-for-action subpaths match
  // the /ingest* convention — the dispatch has no parameterized routes.
  ['/packs', new Set(['GET'])],
  ['/packs/install', new Set(['POST'])],
  ['/packs/rollback', new Set(['POST'])],
  ['/packs/remove', new Set(['POST'])],
]);

function sendJson(res: ServerResponse, status: number, body: unknown, cors?: CorsContext): void {
  const headers: Record<string, string | string[]> = { 'content-type': 'application/json' };
  applyCorsHeaders(headers, cors);
  if (process.env.TRAININGAPP_CORS_DEBUG) {
    console.error(`[cors-debug] respond ${status} acao=${String(headers['access-control-allow-origin'])} corp=${String(headers['cross-origin-resource-policy'])}`);
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

interface CorsContext {
  origin: string | null;
  allowedOrigins: string[];
  allowHeaders: string;
}

function corsContext(req: IncomingMessage, allowedOrigins: string[], tokenHeaderName: string): CorsContext {
  const origin = req.headers.origin ?? null;
  const requested = req.headers['access-control-request-headers'];
  return {
    origin: typeof origin === 'string' ? origin : null,
    allowedOrigins,
    allowHeaders:
      typeof requested === 'string' && requested.length > 0
        ? requested
        : [tokenHeaderName, RESERVED_PROFILE_HEADER_NAME, 'content-type', 'authorization'].join(', '),
  };
}

function applyCorsHeaders(headers: Record<string, string | string[]>, cors?: CorsContext): void {
  if (!cors) return;
  // The guard already rejected disallowed origins before we get here, so
  // echoing the request origin is safe.
  if (cors.origin && originAllowed(cors.origin, cors.allowedOrigins)) {
    headers['access-control-allow-origin'] = cors.origin;
    headers['vary'] = 'Origin';
    // Cross-origin requests from an allowed origin may opt into credentials
    // (e.g. the renderer's connectivity probe sends credentials: 'include'
    // against the Python surface's cookie convention); CORS requires the
    // explicit flag whenever that happens. Loopback + token still gate all
    // data access, so credentialed reads of a 204/JSON status stay safe.
    headers['access-control-allow-credentials'] = 'true';
  }
  headers['access-control-allow-methods'] = 'GET, POST, PUT, DELETE, OPTIONS';
  headers['access-control-allow-headers'] = cors.allowHeaders;
  // Chromium's Private Network Access preflight (local page -> loopback
  // backend across ports) requires this affirmative answer or the request
  // fails with net::ERR_FAILED even when ACAO is present.
  headers['access-control-allow-private-network'] = 'true';
  // B9 (issue #67): the dev/preview renderer runs under COEP require-corp
  // (vite preview headers for SharedArrayBuffer), and the packaged app://
  // renderer sets the same header (B2 security headers). Under COEP, every
  // cross-origin response needs CORP or it is blocked BEFORE CORS applies —
  // which made every backend fetch fail from the renderer. The backend is
  // loopback-only and token-guarded, so declaring the resource loadable
  // cross-origin changes nothing about data authorization.
  headers['cross-origin-resource-policy'] = 'cross-origin';
}

/** Read a request body with a hard cap. Rejects null when over the cap. */
function readBody(req: IncomingMessage, capBytes: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > capBytes) {
        // Stop buffering and resolve — do NOT destroy() the request here.
        // Killing the socket before the route's 413 flushed made the
        // documented 413 response unobservable (clients saw a connection
        // reset). The route replies 413; Node then closes the connection
        // because the request was never fully read.
        if (!capped) {
          capped = true;
          chunks.length = 0;
          resolve(null);
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!capped) resolve(Buffer.concat(chunks));
    });
    req.on('error', () => {
      if (!capped) resolve(null);
    });
    req.on('close', () => {
      if (!capped && !req.complete) resolve(null);
    });
  });
}

function parseQuestionRequest(body: Buffer | null): { ok: true; value: { question: string; n_results?: number; history?: unknown[]; pinned_slide?: PinnedSlideRequest } } | { ok: false; errors: string[] } {
  if (body === null || body.length === 0) return { ok: false, errors: ['body: request body is required'] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return { ok: false, errors: ['body: invalid JSON'] };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, errors: ['body: expected a JSON object'] };
  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];
  const question = typeof obj.question === 'string' ? obj.question.trim() : '';
  if (question.length === 0) errors.push('question: required, must be a non-empty string');
  if (question.length > 2000) errors.push('question: must be at most 2000 characters');
  let n_results: number | undefined;
  if (obj.n_results !== undefined) {
    if (!Number.isInteger(obj.n_results) || Number(obj.n_results) < 1 || Number(obj.n_results) > 10) {
      errors.push('n_results: must be an integer between 1 and 10');
    } else {
      n_results = Number(obj.n_results);
    }
  }
  if (obj.history !== undefined) {
    if (!Array.isArray(obj.history)) {
      errors.push('history: must be an array of {role, content} turns');
    } else if (obj.history.length > 20) {
      errors.push('history: must contain at most 20 turns');
    }
  }
  const pinnedSlide = obj.pinned_slide === undefined ? null : parsePinnedSlide(obj.pinned_slide);
  if (obj.pinned_slide !== undefined && pinnedSlide === null) {
    errors.push('pinned_slide: expected a bounded slide_id and optional pack_id');
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { question, n_results, history: Array.isArray(obj.history) ? obj.history : undefined, ...(pinnedSlide === null ? {} : { pinned_slide: pinnedSlide }) } };
}

// Issue #519: wire history carries no safety flag, so re-classify user turns
// server-side. A refused question must not reach the model with the next
// question, and the assistant answer that followed it is dropped too,
// whatever its text: a stored answer to a refused question may predate the
// safety rails. Orphaned refusal text is dropped as well. Malformed entries
// pass through unchanged; the engine drops entries it cannot use.
export function stripRefusedHistoryTurns(history: unknown[]): unknown[] {
  const wellFormed = (turn: unknown): { role: string; content: string } | null =>
    typeof turn === 'object' && turn !== null
      && typeof (turn as { role?: unknown }).role === 'string'
      && typeof (turn as { content?: unknown }).content === 'string'
      ? (turn as { role: string; content: string })
      : null;
  const kept: unknown[] = [];
  for (let i = 0; i < history.length; i++) {
    const turn = wellFormed(history[i]);
    if (turn === null) {
      kept.push(history[i]);
      continue;
    }
    if (turn.role === 'assistant' && turn.content === SAFETY_REFUSAL_TEXT) continue;
    if (turn.role === 'user' && classifyTopic(turn.content).outOfScope) {
      const next = wellFormed(history[i + 1]);
      if (next !== null && next.role === 'assistant') i++;
      continue;
    }
    kept.push(history[i]);
  }
  return kept;
}

function documentIdentifier(path: string): string | null {
  const segment = /^\/documents\/([^/]+)$/.exec(path)?.[1];
  if (segment === undefined) return null;
  try {
    const value = decodeURIComponent(segment);
    return value.length > 0 && value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
  } catch {
    return null;
  }
}

function parseSearchRequest(body: Buffer | null): { ok: true; value: { query: string; n_results: number } } | { ok: false; errors: string[] } {
  if (body === null || body.length === 0) return { ok: false, errors: ['body: request body is required'] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return { ok: false, errors: ['body: invalid JSON'] };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, errors: ['body: expected a JSON object'] };
  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];
  const query = typeof obj.query === 'string' ? obj.query.trim() : '';
  if (query.length === 0) errors.push('query: required, must be a non-empty string');
  if (query.length > 500) errors.push('query: must be at most 500 characters');
  let n_results = 5;
  if (obj.n_results !== undefined) {
    if (!Number.isInteger(obj.n_results) || Number(obj.n_results) < 1 || Number(obj.n_results) > 20) {
      errors.push('n_results: must be an integer between 1 and 20');
    } else {
      n_results = Number(obj.n_results);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { query, n_results } };
}

function validationError(res: ServerResponse, errors: string[], cors?: CorsContext): void {
  sendJson(res, 422, { detail: 'Request validation failed', errors }, cors);
}

/**
 * PR #140 review (FB140-001): the settings sidecar write failed after the
 * engine accepted a change. Restore the engine to `snapshot` (taken with
 * captureSettingsState() before the change) so memory matches what is saved
 * on disk, and return the 500 detail. An engine without the snapshot seam
 * (test doubles) cannot be rolled back, and the detail says so.
 *
 * PR #142 rebase RB-001: the snapshot also covers external.* and the
 * SecretStore entries, and restoring them writes the SecretStore back, which
 * can fail; `rewriteExternal` (passed when external.json was already written
 * by this change) re-writes external.json from the restored engine. "nothing
 * was changed" is claimed only when every one of those steps succeeded;
 * otherwise the detail names what could not be undone.
 */
export function rollBackUnsavedSettings(
  engine: EngineSurface,
  snapshot: unknown,
  kind: 'change' | 'reset',
  err: unknown,
  rewriteExternal?: () => void,
): string {
  const reason = err instanceof Error ? err.message : String(err);
  if (snapshot !== undefined && typeof engine.restoreSettingsState === 'function') {
    const leftovers: string[] = [];
    let keyRestored = true;
    try {
      engine.restoreSettingsState(snapshot);
    } catch (restoreErr) {
      // Stage B RB-001: the engine then refuses the stored key (fail closed)
      // until a key is saved or cleared, so say exactly that — the key is
      // NOT "back in effect".
      keyRestored = false;
      leftovers.push(
        `the stored API key could not be put back (${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}), so the saved API key will not be used until you enter it again in Settings → Model & connection`,
      );
    }
    if (rewriteExternal !== undefined) {
      try {
        rewriteExternal();
      } catch (rewriteErr) {
        leftovers.push(
          `the external model settings file could not be restored (${rewriteErr instanceof Error ? rewriteErr.message : String(rewriteErr)}), so the next start may apply the unsaved external model settings`,
        );
      }
    }
    if (leftovers.length === 0) return `Settings could not be saved, so nothing was changed: ${reason}`;
    const restored = keyRestored
      ? 'The previous settings are back in effect'
      : 'The previous settings other than the API key are back in effect';
    return `Settings could not be saved: ${reason}. ${restored}, but ${leftovers.join('; and ')}.`;
  }
  return kind === 'reset'
    ? `Settings were reset but could not be persisted: ${reason}`
    : `Settings were applied but could not be persisted: ${reason}`;
}

type SettingsCommitResult =
  | { ok: true }
  | { ok: false; status: 400 | 422 | 500; detail: string; errors?: string[] };

/**
 * One settings change (a PUT patch, a PUT reset, or the first-run
 * applyEngineSettings seam), all-or-nothing as far as the disk allows:
 *   1. capture the engine's settings state (incl. external.* and the
 *      SecretStore entries, RB-001);
 *   2. apply — a SecretStore failure during apply (F-014: a key delete that
 *      could not be written) THROWS and is rolled back like a failed save;
 *   3. persist external.json FIRST, settings.json LAST;
 *   4. on any failure restore the engine (and the SecretStore) and, when
 *      external.json was already written, re-write it from the restored
 *      engine, so neither memory nor a sidecar is left ahead of the other.
 */
export function createSettingsCommitMutex(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

const engineSettingsMutexes = new WeakMap<EngineSurface, <T>(work: () => Promise<T>) => Promise<T>>();

/** One mutex per engine, shared by every host/server seam around that engine. */
export function settingsCommitMutexFor(engine: EngineSurface): <T>(work: () => Promise<T>) => Promise<T> {
  let mutex = engineSettingsMutexes.get(engine);
  if (mutex === undefined) {
    mutex = createSettingsCommitMutex();
    engineSettingsMutexes.set(engine, mutex);
  }
  return mutex;
}

export async function commitSettingsChange(
  engine: EngineSurface,
  kind: 'change' | 'reset',
  apply: (context: { auditBatch: ReturnType<NonNullable<EngineSurface['beginSettingsRequest']>> | null }) => { ok: true } | { ok: false; status: 400 | 422; detail: string; errors?: string[] },
  persist: { external?: () => void | Promise<void>; settings?: () => void | Promise<void> },
): Promise<SettingsCommitResult> {
  const batch = engine.beginSettingsRequest?.() ?? null;
  const before = engine.captureSettingsState?.();
  let applied: ReturnType<typeof apply>;
  try {
    applied = apply({ auditBatch: batch });
  } catch (err) {
    batch?.discard();
    return { ok: false, status: 500, detail: rollBackUnsavedSettings(engine, before, kind, err) };
  }
  if (!applied.ok) {
    batch?.discard();
    return applied;
  }
  let externalWritten = false;
  try {
    if (persist.external !== undefined) {
      await persist.external();
      externalWritten = true;
    }
    await persist.settings?.();
    await batch?.flush();
  } catch (err) {
    batch?.discard();
    return {
      ok: false,
      status: 500,
      detail: rollBackUnsavedSettings(engine, before, kind, err, externalWritten ? persist.external : undefined),
    };
  }
  return { ok: true };
}

/**
 * C7 (issue #74): parse a JSON body of two optional string fields
 * (pack_id required non-empty; version/to_version rules vary per route).
 */
function parsePackActionBody(
  body: Buffer | null,
): { ok: true; value: { pack_id: string; version?: string; to_version?: string } } | { ok: false; errors: string[] } {
  if (body === null || body.length === 0) return { ok: false, errors: ['body: request body is required'] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return { ok: false, errors: ['body: invalid JSON'] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, errors: ['body: expected a JSON object'] };
  }
  const obj = parsed as Record<string, unknown>;
  const errors: string[] = [];
  let packId = '';
  if (typeof obj.pack_id === 'string' && obj.pack_id.trim().length > 0 && obj.pack_id.length <= 200) {
    packId = obj.pack_id;
  } else {
    errors.push('pack_id: required non-empty string (max 200 chars)');
  }
  let version: string | undefined;
  if (obj.version !== undefined) {
    if (typeof obj.version === 'string' && obj.version.length > 0 && obj.version.length <= 50) {
      version = obj.version;
    } else {
      errors.push('version: optional non-empty string (max 50 chars)');
    }
  }
  let toVersion: string | undefined;
  if (obj.to_version !== undefined) {
    if (typeof obj.to_version === 'string' && obj.to_version.length > 0 && obj.to_version.length <= 50) {
      toVersion = obj.to_version;
    } else {
      errors.push('to_version: optional non-empty string (max 50 chars)');
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { pack_id: packId, version, to_version: toVersion } };
}

/** C7 (issue #74): map PackManager refusals to the contract's 409 conflict. */
function packConflict(res: ServerResponse, error: unknown, cors?: CorsContext): boolean {
  if (error instanceof PackManagerError) {
    sendJson(res, 409, { detail: error.message }, cors);
    return true;
  }
  return false;
}

/** C7 (issue #74): resolve the host-wired pack surface or answer the 503. */
function requirePackSurface(
  res: ServerResponse,
  packs: (() => PackSurface | null) | undefined,
  cors?: CorsContext,
): PackSurface | null {
  const surface = packs?.() ?? null;
  if (surface === null) {
    sendJson(res, 503, { detail: 'Pack management is not wired on this host' }, cors);
    return null;
  }
  return surface;
}

/**
 * Drive one /ask/stream request: token events, then EXACTLY ONE terminal
 * (done — with cancelled:true when the client went away — or error), then
 * close. Client disconnect sets the cancellation flag before the terminal.
 * Exported for the cancellation-semantics spec (b3-server.test.ts), which
 * drives it with a recording response double.
 */
/**
 * C4 (issue #71): the serialized citations array for an /ask result,
 * derived from the internal cited chunks (which are never sent verbatim).
 * Older chunks and non-paginated sources have no page number.
 */
function citationsFromResult(result: { cited?: CitedChunk[] }): Citation[] {
  return (result.cited ?? []).map((cited) => ({
    source: cited.source ?? '',
    page: cited.pageNumber ?? null,
    ...(cited.excerpt === undefined ? {} : { excerpt: cited.excerpt }),
    pack_id: cited.packId ?? null,
    pack_version: cited.packVersion ?? null,
    pack_published_at: cited.packPublishedAt ?? null,
  }));
}

/**
 * C5 (issue #72): grounded/general provenance of one query result. Engines
 * stamp it (see EngineQueryResult.grounding); the "general" fallback keeps
 * engine doubles that predate the field contract-faithful.
 */
function groundingFromResult(result: EngineQueryResult): Grounding {
  return result.grounding ?? 'general';
}

export async function runAskStream(
  res: ServerResponse,
  engine: EngineSurface,
  question: string,
  opts: { medical?: { session: string; retrieval: boolean }; n_results?: number; history?: unknown[]; pinnedSlide?: PinnedSlideEvidence; refusal?: SafetyTurnMetadata },
  cors?: CorsContext,
): Promise<void> {
  let streamOpen = true;
  let clientGone = false;
  const cancellation = {
    isSet: () => clientGone,
  };
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
    'cross-origin-resource-policy': 'cross-origin',
    ...(cors?.origin && originAllowed(cors.origin, cors.allowedOrigins)
      ? { 'access-control-allow-origin': cors.origin, 'vary': 'Origin' }
      : {}),
  });
  const emit = (payload: Record<string, unknown>): void => {
    if (!streamOpen) return;
    // Frozen SSE frame shape: `data: {json}\r\n\r\n` (payload-discriminated).
    res.write(`data: ${JSON.stringify(payload)}\r\n\r\n`);
  };
  const finish = (): void => {
    if (!streamOpen) return;
    streamOpen = false;
    res.end();
  };
  // Client disconnect: mark cancelled so the engine stops, then terminate the
  // stream with the single cancelled-done terminal (frozen semantics).
  res.on('close', () => {
    clientGone = true;
    if (streamOpen) {
      // C5 (issue #72): every terminal done event carries provenance; the
      // client disappeared before any evidence reached it -> "general".
      emit({ done: true, cancelled: true, sources: [], context_length: 0, grounding: 'general' });
      finish();
    }
  });
  try {
    if (opts.refusal !== undefined) {
      emit({ token: SAFETY_REFUSAL_TEXT });
      emit({ done: true, sources: [], context_length: 0, inference_time: 0, grounding: 'general', learn: [], citations: [], safety: opts.refusal });
      return;
    }
    const result = await engine.query(question, {
      ...(opts.medical ? { medical: opts.medical } : {}),
      nResults: opts.n_results,
      history: opts.history,
      ...(opts.pinnedSlide === undefined ? {} : { pinnedSlide: opts.pinnedSlide }),
      cancellationEvent: cancellation,
      streamCallback: (token) => emit({ token }),
    });
    if (result.cancelled || clientGone) {
      // Frozen cancellation semantics (b3-server spec): the cancelled terminal
      // carries exactly done/cancelled/sources/context_length/inference_time —
      // learn is emitted on SUCCESS responses only.
      emit({
        done: true,
        cancelled: true,
        sources: result.sources,
        context_length: result.context_length,
        inference_time: result.inference_time,
        // C5 (issue #72): required on every terminal done event (cancelled
        // answers resolve to "general" — nothing was delivered).
        grounding: groundingFromResult(result),
      });
    } else {
      emit({
        done: true,
        sources: result.sources,
        context_length: result.context_length,
        inference_time: result.inference_time,
        // C5 (issue #72): grounded/general provenance on every terminal.
        grounding: groundingFromResult(result),
        learn: result.learn ?? [],
        // C4 (issue #71): pack-attributed citations on the success terminal.
        citations: citationsFromResult(result),
      });
    }
  } catch (err) {
    // universal-provider-settings-overhaul (AC11): external endpoint failures
    // carry their classified, key-free message and kind; anything else keeps
    // the generic frame (no internal detail leaks).
    if (err instanceof ExternalProviderError) emit({ error: err.message, kind: err.kind });
    else if (err instanceof StoreUnavailableError) emit({ error: err.message });
    else emit({ error: 'An error occurred processing your question' });
  } finally {
    finish();
  }
}

/** Proxy a request to the sidecar upstream (sidecar mode). SSE-safe. */
function proxyToUpstream(req: IncomingMessage, res: ServerResponse, upstreamPort: number, tokenHeaderName: string, cors?: CorsContext): void {
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  // The sidecar never sees the transport token; the profile slot survives
  // (B6 will read it end-to-end). node:http already lowercases header names.
  delete headers[tokenHeaderName.toLowerCase()];
  delete headers.host;
  delete headers.connection;
  const upstream = http.request(
    { host: '127.0.0.1', port: upstreamPort, path: req.url, method: req.method, headers },
    (upRes) => {
      const outHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(upRes.headers)) {
        if (value !== undefined) outHeaders[name] = value;
      }
      applyCorsHeaders(outHeaders, cors);
      res.writeHead(upRes.statusCode ?? 502, outHeaders);
      upRes.pipe(res);
      // Half-open stream discipline: if the upstream dies mid-response,
      // tear the client socket down after a best-effort terminal write —
      // never hang a half-open stream.
      upRes.on('error', () => {
        res.destroy();
      });
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 502, { detail: 'Backend sidecar is not responding' }, cors);
    } else {
      res.destroy();
    }
  });
  req.pipe(upstream);
  req.on('error', () => upstream.destroy());
}

/**
 * Create the guarded backend listener. Callers own the lifecycle:
 * `listenOnRandomPort(server)` binds it; `server.close()` stops it.
 */
export function createBackendServer(opts: BackendServerOptions): http.Server {
  // PackManager serializes lifecycle operations. Keep at most one request per
  // server parsing/staging a pack archive so uploads cannot pile up while
  // waiting for that lock.
  let activePackUploads = 0;
  const maxConcurrentPackUploads = 1;
  const acquireDocumentStore = (): (() => void) => {
    const getStore = opts.getDocumentStore;
    if (getStore === undefined) return () => {};
    const store = getStore();
    if (store === null) throw new StoreUnavailableError();
    return () => {
      if (getStore() !== store) throw new StoreUnavailableError();
    };
  };
  const tokenHeaderName = opts.tokenHeaderName ?? DEFAULT_TOKEN_HEADER_NAME;
  const allowedOrigins = opts.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS;
  const settingsCommitMutex = opts.settingsCommitMutex ?? (opts.engine === undefined ? createSettingsCommitMutex() : settingsCommitMutexFor(opts.engine));

  type TrainingSession = { id: string; streams: number; timer?: NodeJS.Timeout };
  let trainingSession: TrainingSession | undefined;
  let closed = false;
  const forgetSession = () => {
    clearTimeout(trainingSession?.timer);
    trainingSession = undefined;
  };
  const releaseSession = async (id: string) => {
    if (trainingSession?.id === id) forgetSession();
    await opts.engine?.endMedical?.(id);
  };
  const reconcileSession = () => {
    // Memory pressure can end a session independently of an HTTP request.
    if (trainingSession && opts.engine?.isMedicalActive?.(trainingSession.id) === false) forgetSession();
  };
  const armExpiry = (session: TrainingSession) => {
    if (session !== trainingSession || session.streams > 0) return;
    session.timer = setTimeout(() => {
      if (session === trainingSession && !session.streams) void releaseSession(session.id).catch(() => {});
    }, MEDICAL_IDLE_MS);
    session.timer.unref();
  };
  const server = http.createServer((req, res) => {
    // Guard adapter: the guard REQUIRES an absolute url (a bare path fails
    // closed) and case-insensitive header lookup (Headers folds case).
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : '127.0.0.1';
    const absoluteUrl = `http://${hostHeader}${req.url ?? '/'}`;
    const headers = new Headers(req.headers as Record<string, string>);
    const cors = corsContext(req, allowedOrigins, tokenHeaderName);
    if (process.env.TRAININGAPP_CORS_DEBUG) {
      console.error(`[cors-debug] ${req.method} ${req.url} origin=${String(req.headers.origin)} acrm=${String(req.headers['access-control-request-method'])} acrh=${String(req.headers['access-control-request-headers'])} allowlist=${JSON.stringify(allowedOrigins)}`);
    }

    // SINGLE guard call site: every request — no exceptions — traverses the
    // gate before any routing or backend logic (B3 contract item 2).
    const verdict = opts.guard({ url: absoluteUrl, headers, method: req.method });
    if (verdict !== null) {
      if (process.env.TRAININGAPP_CORS_DEBUG) {
        console.error(`[cors-debug] guard REJECT ${verdict.status} for ${req.method} ${req.url} tokenPresent=${String((req.headers as Record<string, unknown>)['x-desktop-token'] != null)} acrm=${String(req.headers['access-control-request-method'])} len=${JSON.stringify(req.headers['content-length'] ?? null)}`);
      }
      res.writeHead(verdict.status, { 'content-type': 'text/plain' });
      res.end(verdict.status === 401 ? 'Unauthorized' : 'Forbidden');
      return;
    }

    // OPTIONS (CORS preflight): answered only AFTER the guard's gates.
    if (req.method === 'OPTIONS') {
      const preflight: Record<string, string | string[]> = {
        'access-control-max-age': '600',
      };
      applyCorsHeaders(preflight, cors);
      res.writeHead(204, preflight);
      res.end();
      return;
    }

    // Sidecar mode: the guarded listener fronts the spawned backend; forward
    // everything (the upstream owns contract conformance).
    if (opts.upstreamPort !== undefined && req.url?.startsWith('/medical/')) {
      sendJson(res, 503, { detail: 'Medical Training requires the local desktop engine.' }, cors);
      return;
    }
    if (opts.upstreamPort !== undefined) {
      proxyToUpstream(req, res, opts.upstreamPort, tokenHeaderName, cors);
      return;
    }

    // Node mode: route the frozen contract against the local engine.
    const engine = opts.engine;
    if (!engine) {
      sendJson(res, 500, { detail: 'Backend host misconfigured: neither engine nor upstream' }, cors);
      return;
    }
    // B8 (issue #66): when the host wired the scheduler, /ask + /ask/stream
    // execute under the FIFO generation mutex. Unwired constructions keep the
    // old unwrapped semantics (the transport cannot serialize what it was
    // never handed).
    const runGeneration = opts.scheduler
      ? <T,>(fn: () => Promise<T>): Promise<T> => opts.scheduler!.runGeneration(fn)
      : <T,>(fn: () => Promise<T>): Promise<T> => fn();
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const routePath = /^\/documents\/[^/]+$/.test(path) ? '/documents/{doc_id}' : path;
    const methods = CONTRACT_ROUTES.get(routePath);
    if (methods === undefined) {
      sendJson(res, 404, { detail: 'Not found' }, cors);
      return;
    }
    if (!methods.has(req.method ?? '')) {
      sendJson(res, 405, { detail: 'Method not allowed' }, cors);
      return;
    }

    void (async () => {
      let activeStream: TrainingSession | undefined;
      try {
        switch (`${req.method} ${routePath}`) {
          case 'GET /health':
            sendJson(res, 200, { status: 'ok', engine_ready: true }, cors);
            return;
          case 'GET /auth/status':
            // Desktop backend auth mirrors the Python default (auth disabled):
            // docs/security/desktop.md pins transport security to the B2 guard
            // precisely so it does not depend on backend auth settings.
            sendJson(res, 200, { enabled: false, jwt_available: false, methods: [] }, cors);
            return;
          case 'POST /auth/token':
            sendJson(
              res,
              503,
              { detail: 'Authentication is not enabled on this server. Check /auth/status for current configuration.' },
              cors,
            );
            return;
          case 'POST /medical/session': {
            if (!engine.startMedical || !engine.endMedical) {
              sendJson(res, 503, { detail: 'Medical Training requires the local desktop engine.' }, cors);
              return;
            }
            const body = await readBody(req, JSON_BODY_CAP_BYTES);
            let input: { action?: unknown; agreed?: unknown; session?: unknown } | null = null;
            try { input = JSON.parse(body?.toString('utf8') ?? ''); } catch { /* reject below */ }
            if (input?.action === 'end' && typeof input.session === 'string') {
              await releaseSession(input.session);
              sendJson(res, 200, { ended: true }, cors);
              return;
            }
            if (input?.action !== 'start' || input.agreed !== true) {
              sendJson(res, 403, { detail: 'Accept the training-only agreement first.' }, cors);
              return;
            }
            const id = randomUUID();
            const release = () => releaseSession(id);
            res.once('close', () => { if (!res.writableEnded) void release().catch(() => {}); });
            try {
              await runGeneration(async () => {
                // A cancelled queued request must not revoke a live session.
                if (closed || res.destroyed) return;
                forgetSession();
                await engine.startMedical!(id);
                if (!closed && !res.destroyed) {
                  trainingSession = { id, streams: 0 };
                  armExpiry(trainingSession);
                }
              });
              if (res.destroyed || trainingSession?.id !== id) {
                await release();
                if (!res.destroyed) sendJson(res, 409, { detail: 'Training session replaced.' }, cors);
                return;
              }
              sendJson(res, 200, { session: id }, cors);
            } catch (err) {
              await release();
              sendJson(res, 503, { detail: err instanceof ModelNotConfiguredError && err.detail.startsWith('Insufficient')
                ? err.detail : 'MedGemma could not load. Check that the medical model is installed and try again.' }, cors);
            }
            return;
          }
          case 'POST /medical/stream':
          case 'POST /ask':
          case 'POST /ask/stream': {
            const body = await readBody(req, JSON_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'Request body too large' }, cors);
              return;
            }
            const parsed = parseQuestionRequest(body);
            if (!parsed.ok) {
              validationError(res, parsed.errors, cors);
              return;
            }
            let medical: { session: string; retrieval: boolean } | undefined;
            reconcileSession();
            if (path === '/medical/stream') {
              const input = JSON.parse(body.toString('utf8'));
              if (!trainingSession || input.session !== trainingSession.id || parsed.value.pinned_slide !== undefined) {
                sendJson(res, 403, { detail: 'Reopen Medical Training and agree before continuing.' }, cors);
                return;
              }
              activeStream = trainingSession;
              activeStream.streams++;
              clearTimeout(activeStream.timer);
              medical = { session: trainingSession.id, retrieval: input.retrieval === true };
            }
            const classification = classifyTopic(parsed.value.question);
            if (medical) {
              classification.matchedRules = medicalRules(parsed.value.question);
              classification.outOfScope = classification.matchedRules.length > 0;
              // Treat client history as untrusted. Refused turns must never
              // reach the model via the next otherwise innocuous question.
              if (parsed.value.history?.some(turn => {
                const content = (turn as {content?: unknown} | null)?.content;
                return typeof content === 'string' && medicalRules(content).length > 0;
              })) parsed.value.history = [];
            }
            if (classification.outOfScope) {
              const safety: SafetyTurnMetadata = { category: 'clinical', matchedRules: classification.matchedRules };
              console.info('[trainingapp-audit]', { event: 'clinical_refusal', ...safety });
              if (path === '/ask/stream' || medical) {
                await runAskStream(res, engine, parsed.value.question, { refusal: safety }, cors);
              } else {
                sendJson(res, 200, { question: parsed.value.question, answer: SAFETY_REFUSAL_TEXT, sources: [], context_length: 0, inference_time: 0, grounding: 'general', learn: [], citations: [], safety }, cors);
              }
              return;
            }
            if (!medical && parsed.value.history !== undefined) {
              parsed.value.history = stripRefusedHistoryTurns(parsed.value.history);
            }
            const checkChatAdmission = () => {
              reconcileSession();
              if (!medical && trainingSession && engine.externalSnapshot?.()['external.enabled'] !== true) {
                throw new MedicalSessionConflict('End Medical Training before using local Chat.');
              }
            };
            checkChatAdmission();
            const pinnedOptions = (): { pinnedSlide?: PinnedSlideEvidence } => {
              const pin = parsed.value.pinned_slide;
              if (pin === undefined) return {};
              const external = engine.externalSnapshot?.();
              if (external?.['external.enabled'] === true && external['external.grounded'] === false) return {};
              const store = opts.getDocumentStore?.() ?? null;
              const evidence = store === null ? undefined : resolvePinnedSlide(store, pin);
              if (evidence === undefined) throw new PinnedSlideUnavailableError();
              return { pinnedSlide: evidence };
            };
            if (path === '/ask') {
              // Issue #246 (AC5): a gpu-test swap refuses with the same 503 as
              // the stream preflight — before any generation work starts.
              const askPausedReason = engine.queriesPaused?.() ?? null;
              if (askPausedReason !== null) {
                sendJson(res, 503, { detail: `${askPausedReason} Retry in a moment.` }, cors);
                return;
              }
              let result;
              try {
                result = await runGeneration(() => {
                  checkChatAdmission();
                  return engine.query(parsed.value.question, {
                    nResults: parsed.value.n_results,
                    history: parsed.value.history,
                    ...pinnedOptions(),
                  });
                });
              } catch (err) {
                // B4 (issue #62): no staged model is the contract's 503
                // "engine not initialized" response with a load diagnostic.
                if (err instanceof ModelNotConfiguredError) {
                  sendJson(res, 503, { detail: err.detail }, cors);
                  return;
                }
                // universal-provider-settings-overhaul (AC11): the external
                // endpoint failed — the classified, key-free message.
                if (err instanceof ExternalProviderError) {
                  sendJson(res, 502, { detail: err.message, kind: err.kind }, cors);
                  return;
                }
                throw err;
              }
              sendJson(
                res,
                200,
                {
                  question: parsed.value.question,
                  answer: result.answer,
                  sources: result.sources,
                  context_length: result.context_length,
                  inference_time: result.inference_time,
                  // C5 (issue #72): grounded/general provenance (required).
                  grounding: groundingFromResult(result),
                  // D6 (issue #82): always emitted on success (possibly []),
                  // per the contract wording. Explicit-payload construction —
                  // only the serializable learn rows cross the wire, never
                  // result.cited.
                  learn: result.learn ?? [],
                  // C4 (issue #71): pack-attributed citations derived from the
                  // internal cited chunks; always emitted on success.
                  citations: citationsFromResult(result),
                },
                cors,
              );
            } else {
              // B8 (issue #66): preflight stays OUTSIDE the generation mutex —
              // a missing model must answer its 503 immediately, never queue
              // behind an in-flight generation. Only the actual
              // generation-carrying stream runs under the scheduler.
              // Issue #246 (AC5): a gpu-test swap refuses here with the same
              // 503, BEFORE any SSE byte is written — never a 200-then-error.
              const pausedReason = engine.queriesPaused?.() ?? null;
              if (pausedReason !== null) {
                sendJson(res, 503, { detail: `${pausedReason} Retry in a moment.` }, cors);
                return;
              }
              try {
                const hasPin = parsed.value.pinned_slide !== undefined;
                if (!hasPin && !medical) await engine.preflight?.();
                await runGeneration(async () => {
                  checkChatAdmission();
                  if (medical && res.destroyed) return;
                  if (medical && trainingSession?.id !== medical.session) {
                    sendJson(res, 403, { detail: 'Training session ended.' }, cors);
                    return;
                  }
                  // Resolve after queued pack updates and before model readiness checks.
                  const pin = pinnedOptions();
                  if (hasPin) await engine.preflight?.();
                  await runAskStream(res, engine, parsed.value.question, {
                    ...(medical ? { medical } : {}),
                    n_results: parsed.value.n_results,
                    history: parsed.value.history,
                    ...pin,
                  }, cors);
                });
              } catch (err) {
                if (err instanceof ModelNotConfiguredError) {
                  sendJson(res, 503, { detail: err.detail }, cors);
                  return;
                }
                throw err;
              }
            }
            return;
          }
          case 'POST /ingest': {
            const assertAdmittedStore = acquireDocumentStore();
            const body = await readBody(req, JSON_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'Request body too large' }, cors);
              return;
            }
            let directory = '';
            try {
              const obj = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
              directory = typeof obj.directory === 'string' ? obj.directory : '';
            } catch {
              validationError(res, ['body: invalid JSON'], cors);
              return;
            }
            if (directory.length === 0) {
              sendJson(res, 400, { detail: 'Invalid directory path' }, cors);
              return;
            }
            assertAdmittedStore();
            sendJson(res, 200, await engine.ingestDirectory(directory), cors);
            return;
          }
          case 'POST /ingest/file': {
            const assertAdmittedStore = acquireDocumentStore();
            // B6 (issue #64): real multipart parsing via the fetch Request
            // implementation (undici formData()). Contract: field `file`,
            // 50MB cap enforced by the body reader above.
            const body = await readBody(req, MULTIPART_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'File too large. Maximum size is 50MB.' }, cors);
              return;
            }
            let input: IngestFileInput | undefined;
            try {
              const form = await new Request('http://127.0.0.1/', {
                method: 'POST',
                headers: { 'content-type': req.headers['content-type'] ?? 'multipart/form-data' },
                body: new Uint8Array(body),
              }).formData();
              const file = form.get('file');
              if (file instanceof File && file.size > 0) {
                input = { name: file.name || 'upload', data: new Uint8Array(await file.arrayBuffer()) };
              }
            } catch {
              // Malformed multipart falls through to the 400 below.
            }
            if (input === undefined) {
              sendJson(res, 400, { detail: 'Missing/invalid file part (multipart field "file")' }, cors);
              return;
            }
            if (!isSupportedFile(input.name)) {
              const extension = extensionOf(input.name);
              const detail = extension && extension !== '.'
                ? `Unsupported file type: ${extension}`
                : 'Unsupported file type: choose a file with a supported extension';
              sendJson(res, 400, { detail }, cors);
              return;
            }
            assertAdmittedStore();
            sendJson(res, 200, await engine.ingestFile(input), cors);
            return;
          }
          case 'POST /ingest/batch': {
            const assertAdmittedStore = acquireDocumentStore();
            // B6 (issue #64): real multipart batch parsing. Contract: field
            // `files` (array, max 20 — over is a 400).
            const body = await readBody(req, MULTIPART_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'Request body too large' }, cors);
              return;
            }
            let entries: FormDataEntryValue[] = [];
            try {
              const form = await new Request('http://127.0.0.1/', {
                method: 'POST',
                headers: { 'content-type': req.headers['content-type'] ?? 'multipart/form-data' },
                body: new Uint8Array(body),
              }).formData();
              entries = form.getAll('files');
            } catch {
              // Malformed multipart falls through to the 400 below.
            }
            if (entries.length > 20) {
              sendJson(res, 400, { detail: 'Too many files: batch ingest accepts at most 20 files' }, cors);
              return;
            }
            if (entries.length === 0) {
              sendJson(res, 400, { detail: 'Missing/invalid files part (multipart field "files")' }, cors);
              return;
            }
            const files = entries.filter((entry): entry is File => entry instanceof File);
            if (files.length !== entries.length) {
              sendJson(res, 400, { detail: 'Invalid files part (multipart field "files")' }, cors);
              return;
            }
            const inputs: IngestFileInput[] = await Promise.all(
              files.map(async (file) => ({
                name: file.name || 'upload',
                data: new Uint8Array(await file.arrayBuffer()),
              })),
            );
            assertAdmittedStore();
            sendJson(res, 200, await engine.ingestBatch(inputs), cors);
            return;
          }
          case 'GET /documents':
            sendJson(res, 200, await engine.listDocuments(), cors);
            return;
          case 'DELETE /documents':
            await engine.clearDocuments();
            sendJson(res, 200, { status: 'cleared' }, cors);
            return;
          case 'DELETE /documents/{doc_id}': {
            const identifier = documentIdentifier(path);
            if (identifier === null) {
              validationError(res, ['doc_id: expected a non-empty document identifier'], cors);
              return;
            }
            const store = opts.getDocumentStore?.() ?? null;
            if (store === null) throw new StoreUnavailableError();
            const generations = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.getAll('generation');
            if (generations.length === 0) {
              sendJson(res, 428, { detail: 'Document generation is required' }, cors);
              return;
            }
            const expectedGeneration = generations[0];
            if (generations.length !== 1 || !isCanonicalDocumentGeneration(expectedGeneration)) {
              sendJson(res, 422, { detail: 'Invalid document generation' }, cors);
              return;
            }
            const result = deleteDocument(store, identifier, expectedGeneration);
            if (result === 'conflict') {
              sendJson(res, 409, { detail: 'The document has a pack claim or its identifier is ambiguous.' }, cors);
            } else if (result === 'not_found') {
              sendJson(res, 404, { detail: 'Document not found' }, cors);
            } else if (result === 'stale_generation') {
              sendJson(res, 409, { code: 'stale_generation', detail: 'The selected document generation no longer matches' }, cors);
            } else {
              sendJson(res, 200, { status: 'deleted' }, cors);
            }
            return;
          }
          case 'POST /search': {
            const body = await readBody(req, JSON_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'Request body too large' }, cors);
              return;
            }
            const parsed = parseSearchRequest(body);
            if (!parsed.ok) {
              validationError(res, parsed.errors, cors);
              return;
            }
            sendJson(res, 200, await engine.search(parsed.value.query, parsed.value.n_results), cors);
            return;
          }
          case 'GET /settings':
            sendJson(res, 200, engine.responseSettings(), cors);
            return;
          case 'PUT /settings': {
            const body = await readBody(req, JSON_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'Request body too large' }, cors);
              return;
            }
            let patch: Record<string, unknown>;
            try {
              const parsedBody = JSON.parse(body.toString('utf8')) as unknown;
              if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
                validationError(res, ['body: expected a JSON object'], cors);
                return;
              }
              patch = parsedBody as Record<string, unknown>;
            } catch {
              validationError(res, ['body: invalid JSON'], cors);
              return;
            }
            await settingsCommitMutex(async () => {
              // Feedback cluster C: the section-entry seam fires INSIDE the
              // serialized commit section — after this request has ACQUIRED
              // the settings-commit mutex, never before (a queued request no
              // longer announces itself at route arrival).
              opts.onSettingsSectionEntry?.({ patch });
              // settings-wiring-honesty: `reset` is a route directive, never a
              // stored key — stripped here before applySettingsPatch, never
              // persisted, never replayed at boot. It stands alone so a request
              // is either a reset or a patch (all-or-nothing, no partial commit).
              if (Object.prototype.hasOwnProperty.call(patch, 'reset')) {
                if (Object.keys(patch).length !== 1) {
                  validationError(res, ['reset: cannot be combined with setting values'], cors);
                  return;
                }
                if (typeof engine.resetSettings !== 'function') {
                  validationError(res, ['reset: not supported by this engine'], cors);
                  return;
                }
                // PR #140 review (FB140-001) + PR #142 RB-001: a failed save
                // (or a SecretStore delete that fails) rolls the engine and the
                // SecretStore back — memory never claims a change the sidecars
                // did not record. resetSettings validates the array shape.
                const resetEngine = engine as EngineSurface & { resetSettings: NonNullable<EngineSurface['resetSettings']> };
                const resetKeys = Array.isArray(patch.reset) ? (patch.reset as unknown[]) : [];
                const resetExternal = resetKeys.some((key) => typeof key === 'string' && isExternalKey(key));
                const resetOther = resetKeys.filter((key): key is string => typeof key === 'string' && !isExternalKey(key));
                const resetResult = await commitSettingsChange(engine, 'reset', (context) => resetEngine.resetSettings(patch.reset, context), {
                  ...(opts.persistExternal && resetExternal && typeof engine.externalSnapshot === 'function'
                    ? { external: () => opts.persistExternal?.(engine.externalSnapshot?.() ?? {}) }
                    : {}),
                  ...(opts.persistSettings && resetOther.length > 0
                    ? { settings: () => opts.persistSettings?.({}, resetOther) }
                    : {}),
                });
                if (!resetResult.ok) {
                  if (resetResult.status === 500) sendJson(res, 500, { detail: resetResult.detail }, cors);
                  else if (resetResult.status === 400) sendJson(res, 400, { detail: resetResult.detail }, cors);
                  else validationError(res, resetResult.errors ?? [resetResult.detail], cors);
                  return;
                }
                // Issue #280 (C4): the observer sees the reset-shaped payload
                // (the original request object) after the commit succeeded.
                await opts.onSettingsApplied?.(patch);
                sendJson(res, 200, engine.responseSettings(), cors);
                return;
              }
              // B9 (issue #67): persistence is a post-validation side effect —
              // only a patch the engine ACCEPTED is snapshotted (in PATCH form,
              // i.e. the same key names applySettingsPatch validates), so the
              // sidecar round-trips through the boot-time apply exactly. Hosts
              // without a profile dir pass no sink and keep engine-memory only.
              // universal-provider-settings-overhaul: external.* goes to its own
              // sidecar (never settings.json); the key goes to neither.
              const settingsPatch: Record<string, unknown> = {};
              let touchesExternal = false;
              for (const [key, value] of Object.entries(patch)) {
                if (isExternalKey(key)) touchesExternal = true;
                else settingsPatch[key] = value;
              }
              // external.json is written FIRST and settings.json LAST; a failure
              // anywhere rolls the engine, the SecretStore and (when already
              // written) external.json back (commitSettingsChange).
              const result = await commitSettingsChange(engine, 'change', (context) => engine.applySettingsPatch(patch, context), {
                ...(opts.persistExternal && touchesExternal && typeof engine.externalSnapshot === 'function'
                  ? { external: () => opts.persistExternal?.(engine.externalSnapshot?.() ?? {}) }
                  : {}),
                ...(opts.persistSettings && Object.keys(settingsPatch).length > 0
                  ? { settings: () => opts.persistSettings?.(settingsPatch) }
                  : {}),
              });
              if (!result.ok) {
                if (result.status === 500) sendJson(res, 500, { detail: result.detail }, cors);
                else if (result.status === 400) sendJson(res, 400, { detail: result.detail }, cors);
                else validationError(res, result.errors ?? [result.detail], cors);
                return;
              }
              // Issue #280 (C4): post-commit observer — the ORIGINAL patch as
              // received (same side-effect-then-response order the persistence
              // sinks follow inside commitSettingsChange).
              await opts.onSettingsApplied?.(patch);
              sendJson(res, 200, engine.responseSettings(), cors);
              return;
            });
            return;
          }
          case 'POST /settings/inference/gpu-test': {
            // issue #155: no body is read and nothing is persisted here; the
            // host's probe runner decides both. A failure is still a 200 with
            // ok:false, because "this machine has no usable GPU" is an ANSWER,
            // not an error - the same shape POST /settings/external/test uses.
            if (typeof opts.gpuTest !== 'function') {
              sendJson(res, 503, { detail: 'GPU probing is not wired on this host' }, cors);
              return;
            }
            let outcome: { backend: 'vulkan' | 'cpu'; ok: boolean; reason: string; device?: string | null };
            try {
              outcome = await opts.gpuTest();
            } catch (err) {
              // A probe that throws is contained HERE rather than becoming a 500
              // the operator has to interpret: report it as a CPU verdict.
              outcome = {
                backend: 'cpu',
                ok: false,
                reason: `GPU probe failed: ${err instanceof Error ? err.message : String(err)}`,
                device: null,
              };
            }
            sendJson(res, 200, outcome, cors);
            return;
          }
          case 'POST /settings/external/test': {
            const body = await readBody(req, JSON_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'Request body too large' }, cors);
              return;
            }
            let draft: Record<string, unknown>;
            try {
              const parsedBody = JSON.parse(body.toString('utf8')) as unknown;
              if (typeof parsedBody !== 'object' || parsedBody === null || Array.isArray(parsedBody)) {
                validationError(res, ['body: expected a JSON object'], cors);
                return;
              }
              draft = parsedBody as Record<string, unknown>;
            } catch {
              validationError(res, ['body: invalid JSON'], cors);
              return;
            }
            if (typeof engine.probeExternal !== 'function') {
              sendJson(res, 501, { detail: 'External model endpoints are not supported by this backend engine' }, cors);
              return;
            }
            // PR #142 review F-002: a client that disconnects aborts the
            // upstream work (the probe also has its own aggregate deadline).
            // `res` 'close' fires on a dropped connection; after a normal
            // response it fires with writableEnded already true.
            const probeAbort = new AbortController();
            const onProbeClose = (): void => {
              if (!res.writableEnded) probeAbort.abort();
            };
            res.once('close', onProbeClose);
            if (req.socket.destroyed) probeAbort.abort();
            try {
              const outcome = await engine.probeExternal(draft, { signal: probeAbort.signal });
              if (!probeAbort.signal.aborted) sendJson(res, 200, outcome, cors);
            } finally {
              res.off('close', onProbeClose);
            }
            return;
          }
          case 'GET /stats':
            sendJson(res, 200, await engine.getStats(), cors);
            return;
          case 'GET /telemetry/memory': {
            // B8 (issue #66): token-guarded above (every route traverses the
            // guard), so this reveals process memory only to the host's own
            // renderer. Unwired hosts degrade to a contract-safe 503 — the
            // path is KNOWN (405 semantics apply), never silently 404.
            if (!opts.telemetry) {
              sendJson(res, 503, { detail: 'Memory telemetry is not wired on this host' }, cors);
              return;
            }
            sendJson(res, 200, opts.telemetry(), cors);
            return;
          }
          case 'GET /status/models': {
            // B9 (issue #67): per-profile GGUF presence for the renderer's
            // first-run gate. Token-guarded above like every route. Unwired
            // hosts degrade to a contract-safe 503 — the path is KNOWN,
            // never silently 404 (mirrors /telemetry/memory).
            if (!opts.modelStatus) {
              sendJson(res, 503, { detail: 'Model status is not wired on this host' }, cors);
              return;
            }
            sendJson(res, 200, opts.modelStatus(), cors);
            return;
          }
          case 'GET /packs': {
            // C7 (issue #74): installed pack versions for the renderer's
            // Knowledge Packs panel. Unwired hosts degrade to a contract-safe
            // 503 (same convention as telemetry/modelStatus above).
            const packs = requirePackSurface(res, opts.packs, cors);
            if (packs === null) return;
            try {
              sendJson(res, 200, { packs: await packs.list() }, cors);
            } catch (err) {
              if (packConflict(res, err, cors)) return;
              throw err;
            }
            return;
          }
          case 'POST /packs/install': {
            const packs = requirePackSurface(res, opts.packs, cors);
            if (packs === null) return;
            if (activePackUploads >= maxConcurrentPackUploads) {
              // Do not parse or drain an untrusted competing body. The close
              // bounds the unread request lifecycle after the retryable reply.
              res.setHeader('Connection', 'close');
              sendJson(res, 409, {
                detail: 'A pack upload or install is already in progress. Retry after it completes.',
              }, cors);
              return;
            }
            activePackUploads += 1;
            try {
              const assertAdmittedStore = acquireDocumentStore();
              const staged = await stagePackUpload(req, req.headers['content-type'] ?? '');
              let installed;
              try {
                assertAdmittedStore();
                if (packs.installZipFile !== undefined) {
                  installed = await packs.installZipFile(staged.path, staged.filename);
                } else {
                  // Legacy in-process adapters keep the previous buffer limit.
                  if ((await stat(staged.path)).size > LEGACY_PACK_BUFFER_CAP_BYTES) {
                    sendJson(res, 413, { detail: 'This pack adapter accepts files up to 50 MiB.' }, cors);
                    return;
                  }
                  installed = await packs.installZip(await readFile(staged.path), staged.filename);
                }
              } finally {
                await staged.cleanup();
              }
              sendJson(res, 200, installed, cors);
            } catch (err) {
              if (err instanceof PackUploadError) {
                sendJson(res, err.status, { detail: err.message }, cors);
                return;
              }
              if (packConflict(res, err, cors)) return;
              if (err instanceof RangeError || (err instanceof Error && err.message.includes('accepts .zip'))) {
                validationError(res, [err.message], cors);
                return;
              }
              throw err;
            } finally {
              // Runs for successful installs, 413 returns, parse failures, and
              // request aborts (including failures before staging completes).
              activePackUploads -= 1;
            }
            return;
          }
          case 'POST /packs/rollback': {
            // C7 (issue #74): reactivate an installed older version of a pack.
            const packs = requirePackSurface(res, opts.packs, cors);
            if (packs === null) return;
            const body = await readBody(req, JSON_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'Request body too large' }, cors);
              return;
            }
            const parsed = parsePackActionBody(body);
            if (!parsed.ok) {
              validationError(res, parsed.errors, cors);
              return;
            }
            if (!parsed.value.to_version) {
              validationError(res, ['to_version: required non-empty string'], cors);
              return;
            }
            try {
              await packs.rollback(parsed.value.pack_id, parsed.value.to_version);
            } catch (err) {
              if (packConflict(res, err, cors)) return;
              throw err;
            }
            sendJson(res, 200, { ok: true }, cors);
            return;
          }
          case 'POST /packs/remove': {
            // C7 (issue #74): remove one version (version given) or every
            // installed version of a pack. Irreversible from the UI — the
            // renderer gates it behind its confirmation dialog.
            const packs = requirePackSurface(res, opts.packs, cors);
            if (packs === null) return;
            const body = await readBody(req, JSON_BODY_CAP_BYTES);
            if (body === null) {
              sendJson(res, 413, { detail: 'Request body too large' }, cors);
              return;
            }
            const parsed = parsePackActionBody(body);
            if (!parsed.ok) {
              validationError(res, parsed.errors, cors);
              return;
            }
            try {
              const removed = await packs.remove(parsed.value.pack_id, parsed.value.version);
              sendJson(res, 200, { removed }, cors);
            } catch (err) {
              if (packConflict(res, err, cors)) return;
              throw err;
            }
            return;
          }
          default:
            sendJson(res, 404, { detail: 'Not found' }, cors);
            return;
        }
      } catch (err) {
        if (!res.headersSent) {
          if (err instanceof StoreUnavailableError) {
            sendJson(res, 503, { detail: err.message }, cors);
          } else if (err instanceof PinnedSlideUnavailableError || err instanceof MedicalSessionConflict) {
            sendJson(res, 409, { detail: err.message }, cors);
          } else {
            sendJson(res, 500, { detail: 'An internal error occurred' }, cors);
          }
        } else {
          res.destroy();
        }
      } finally {
        if (activeStream) {
          activeStream.streams--;
          armExpiry(activeStream);
        }
      }
    })();
  });
  server.once('close', () => {
    closed = true;
    if (trainingSession) void releaseSession(trainingSession.id).catch(() => {});
  });
  return server;
}

/** Bind a server to 127.0.0.1 on an OS-assigned random free port. */
export function listenOnRandomPort(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('backend listener did not bind a TCP port'));
        return;
      }
      resolve(address.port);
    });
  });
}
