/**
 * Documents page with drag-and-drop upload, document list, and IndexedDB persistence.
 */

import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { DropZone } from '../components/DropZone';
import { DocumentList } from '../components/DocumentList';
import { useToast } from '../components/ToastProvider';
import { documentEntryIdentity, type DocumentEntry } from '../types/document';
import { extractDocument, SUPPORTED_EXTENSIONS } from '../lib/processing/extractor-factory';
import { TextChunker } from '../lib/processing/text-chunker';
import { loadDocuments, saveDocuments, upsertDocument, deleteDocument as deleteDocumentFromStore, onDocumentsRemoteChange } from '../lib/storage/document-store';
import { withDocumentOperation } from '../lib/storage/document-operation-lock';
import { classifyDuplicateUpload, type DuplicateGuardEntry } from '../lib/documents/duplicate-guard';
import { REINDEX_FLAG_KEY } from '../lib/storage/persisted-keys';
import { getEmbeddingService } from '../lib/embeddings/embedding-service';
import { ensureEmbeddingServiceReady } from '../hooks/useServiceInitialization';
import { getVectorIndex } from '../lib/search/vector-index';
import { getKeywordIndex } from '../lib/search/keyword-index';
import { getUserDocReembedState, retryUserDocReembed, subscribeUserDocReembed, type UserDocReembedState } from '../lib/search/user-doc-reembed';
import { isElectron, useDesktopSession } from '../lib/desktop-session';
import { PacksPanel } from '../components/PacksPanel';
import { usePackClient } from '../lib/packs/pack-client';
import { ApiError, type DocumentInfo, type UploadBatchResponse } from '../lib/api';
import { Badge, Banner, Button, Icon, IconButton, PageHeader, Skeleton, Tabs } from '../ui';
import './documents.css';

/**
 * #273 (C9/C10 shared guardrail): remove a document's chunks from both
 * search indexes. Returns per-attempt success; callers decide the failure
 * policy — the terminal-state purge is best-effort (logged, never masks the
 * original error), document deletion fails closed (keep the row + error
 * toast) so a failed removal never strands orphan chunks under a deleted row.
 */
/**
 * The outcome of a purge. `removedVector` / `removedKeyword` / `removedRow`
 * say which stages COMPLETED: a later stage can fail after an earlier one
 * already removed part of the document's searchable footprint, and the user
 * must not be told the previous copy was simply "kept".
 */
interface PurgeResult {
  ok: boolean;
  reason?: string;
  removedVector?: boolean;
  removedKeyword?: boolean;
  removedRow?: boolean;
}

async function purgeDocFromIndexes(docId: string): Promise<PurgeResult> {
  const vectorIndex = getVectorIndex();
  if (!vectorIndex.isReady()) {
    // IR-6: attempt idempotent initialization once — a delete arriving before
    // boot finished should still be able to clean the indexes.
    try {
      await vectorIndex.initialize();
    } catch (initError) {
      console.warn(`Vector index init during purge failed:`, initError);
    }
    if (!vectorIndex.isReady()) {
      return { ok: false, reason: 'vector index not ready' };
    }
  }
  let removedVector = false;
  try {
    await vectorIndex.removeByDocId(docId);
    // #402 (CS-001): the LIVE removal has happened - the document's vector
    // entries are gone from the running index even if the save below fails.
    removedVector = true;
    await vectorIndex.save();
  } catch (error) {
    console.error(`Failed to remove doc ${docId} from vector index:`, error);
    // The live removal is reported even when the save failed: the report must
    // not hide a removal that already happened.
    return { ok: false, reason: 'vector index removal failed', removedVector };
  }
  const keywordIndex = getKeywordIndex();
  if (!keywordIndex.isReady()) {
    try {
      await keywordIndex.initialize();
    } catch (initError) {
      console.warn(`Keyword index init during purge failed:`, initError);
    }
    if (!keywordIndex.isReady()) {
      // #402 (CS-001): the VECTOR stage already completed - the report must
      // say so, or the user is told the previous copy was kept while its
      // vector entries are gone.
      return { ok: false, reason: 'keyword index not ready', removedVector };
    }
  }
  let removedKeyword = false;
  try {
    keywordIndex.removeByDocId(docId);
    // #402 (CS-001): the LIVE removal has happened - the document's keyword
    // entries are gone from the running index even if the save below fails.
    removedKeyword = true;
    await keywordIndex.save();
  } catch (error) {
    console.error(`Failed to remove doc ${docId} from keyword index:`, error);
    // The live removal is reported even when the save failed: the report must
    // not hide a removal that already happened.
    return {
      ok: false,
      reason: 'keyword index removal failed',
      removedVector,
      removedKeyword,
    };
  }
  return { ok: true, removedVector, removedKeyword: true };
}

/**
 * #402: purge the index footprint AND the persisted row of a document that a
 * fresh upload is about to supersede.
 *
 * A re-add after a vector-index invalidation must REPLACE the surviving
 * document, not sit beside it: the keyword index carries no version gate, so
 * the old chunk text survives the bump and a plain re-upload would leave the
 * old and the new chunk sets side by side (the exact harm the F5 duplicate
 * check exists to prevent).
 *
 * Fails closed like handleDelete: when the index purge fails the row is KEPT
 * and the caller reports the failure, because a half-removed document would
 * leave orphan chunks under a row the user believes is gone.
 */
async function purgeSupersededDocument(docId: string): Promise<PurgeResult> {
  return withDocumentOperation(docId, async () => {
  const purge = await purgeDocFromIndexes(docId);
  if (!purge.ok) {
    return purge;
  }
  try {
    await deleteDocumentFromStore(docId);
  } catch (error) {
    console.error(`Failed to delete superseded document ${docId}:`, error);
    return {
      ok: false,
      reason: 'document store removal failed',
      removedVector: purge.removedVector,
      removedKeyword: purge.removedKeyword,
      removedRow: false,
    };
  }
  return { ...purge, removedRow: true };
  });
}

/**
 * #273 (C12): walk an error's cause chain looking for a storage-quota
 * failure. The store layers now preserve the raw DOMException as cause, so
 * the page can name the real problem (C11) instead of a generic toast.
 */
function isQuotaError(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 6 && cursor != null; depth++) {
    const e = cursor as { name?: string; message?: string };
    if (e.name === 'QuotaExceededError') return true;
    if (typeof e.message === 'string' && e.message.includes('QuotaExceededError')) return true;
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return false;
}

const QUOTA_ERROR_MESSAGE =
  'Browser storage is full. The document could not be indexed. Remove documents you no longer need or free up browser storage, then try again.';

let persistRequested = false;

/**
 * #273 (C13/AC of issue #273 item persist): ask the browser to persist
 * storage before the first ingest, exactly once per page session. Fully
 * best-effort: capability absence or a rejected persist() never blocks or
 * fails the ingest (the attempt is still consumed, so repeated ingests do
 * not re-call).
 */
async function requestPersistenceOnce(): Promise<void> {
  if (persistRequested) return;
  persistRequested = true;
  try {
    const storage = navigator.storage;
    if (!storage) return;
    const persisted =
      typeof storage.persisted === 'function' ? await storage.persisted() : false;
    if (persisted === true) return;
    if (typeof storage.persist === 'function') {
      await storage.persist();
    }
  } catch {
    // Best-effort by contract: never block ingest on persistence.
  }
}

const DOCUMENTS_DESCRIPTION = 'Add files and knowledge packs that Chat can search and cite.';

const MAX_BATCH_FILES = 20;
const MAX_BATCH_CONTENT_BYTES = 50 * 1024 * 1024;

interface RetryableUpload {
  file: File;
  selectionPosition: number;
}

function isBatchUploadResponse(value: unknown, expectedFiles: readonly File[]): value is UploadBatchResponse {
  if (typeof value !== 'object' || value === null) return false;
  const response = value as Partial<UploadBatchResponse>;
  const expectedCount = expectedFiles.length;
  return (
    response.total_files === expectedCount &&
    Number.isSafeInteger(response.total_files) &&
    Array.isArray(response.results) &&
    response.results.length === expectedCount &&
    response.results.every(
      (result, index) =>
        typeof result === 'object' &&
        result !== null &&
        typeof result.filename === 'string' &&
        typeof result.success === 'boolean' &&
        result.filename === expectedFiles[index]?.name &&
        (result.success ? Number.isSafeInteger(result.chunks_added) && result.chunks_added >= 0 : typeof result.error === 'string' && result.error.length > 0)
    ) &&
    Number.isSafeInteger(response.successful) &&
    Number.isSafeInteger(response.failed) &&
    response.successful === response.results.filter((result) => result.success).length &&
    response.failed === response.results.filter((result) => !result.success).length
  );
}

function isDefiniteHttpRejection(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false;
  const status = error.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * The batch endpoint rejects these request-level conditions before handing
 * any file to ingestion. Other HTTP failures can happen after partial work,
 * so a missing receipt for them remains uncertain.
 */
function isDefinitePreIngestBatchRejection(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false;
  const status = error.status;
  return typeof status === 'number' && [400, 401, 403, 413, 415, 422].includes(status);
}

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

/**
 * PRR-007 recovery: a browser/tab close during processing leaves documents
 * persisted with a non-terminal status ('processing'/'uploading') and no
 * in-flight promise to resume them. Reset any such stale document to 'error'
 * so it doesn't render stuck forever; the user can delete and re-add it.
 * Applied to the mount load AND to the remote reload's foreign rows (reviewer
 * round-2 Q1): a raw row imported from another tab's crash must not render
 * stuck — and after another tab deletes it, the merge must drop it instead of
 * retaining a zombie the debounced save would re-put.
 */
function recoverInterrupted(docs: DocumentEntry[]): DocumentEntry[] {
  return docs.map((doc) =>
    doc.status === 'processing' || doc.status === 'uploading'
      ? {
          ...doc,
          status: 'error' as const,
          errorMessage: 'Processing was interrupted. Please delete and re-add this document.',
        }
      : doc
  );
}

/**
 * B9 (issue #67): map the frozen contract's DocumentInfo (id = source PATH,
 * see document-surface.ts) to the page's display row. The server store is the
 * authoritative source in Electron mode; fileSize is unknown server-side and
 * intentionally 0 (never displayed from the server row).
 */
function serverDocToEntry(doc: DocumentInfo): DocumentEntry {
  const fileName = doc.id.split(/[\/]/).pop() ?? doc.id;
  const fileType = (fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1) : '').toLowerCase();
  return {
    id: doc.id,
    ...(typeof doc.doc_id === 'string' && doc.doc_id.trim() !== '' ? { serverDocId: doc.doc_id } : {}),
    ...(typeof doc.generation === 'string' && doc.generation ? { serverGeneration: doc.generation } : {}),
    ...(doc.can_delete !== undefined ? { canDelete: doc.can_delete } : {}),
    serverListed: true,
    fileName,
    fileSize: 0,
    fileType,
    status: 'ready' as const,
    progress: 100,
    chunkCount: doc.chunk_count,
    uploadedAt: Date.now(),
  };
}

function canonicalDocumentPath(path: string): string {
  const value = path.replace(/\\/g, '/');
  if (!value) return '';

  const drive = /^([a-z]:)(?:\/|$)/i.exec(value);
  const unc = !drive && value.startsWith('//');
  const absolute = !!drive || unc || value.startsWith('/');
  const prefix = drive ? `${drive[1]}/` : unc ? '//' : value.startsWith('/') ? '/' : '';
  const rest = drive ? value.slice(drive[0].length) : unc ? value.slice(2) : value.replace(/^\/+/, '');
  const parts: string[] = [];
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push(part);
      continue;
    }
    parts.push(part);
  }

  const canonical = `${prefix}${parts.join('/')}`;
  return canonical;
}

function serverDocsToEntries(docs: DocumentInfo[]): DocumentEntry[] {
  const entries = docs.map(serverDocToEntry);
  const pathCounts = new Map<string, number>();
  const seenServerIds = new Set<string>();
  for (const entry of entries) {
    const key = canonicalDocumentPath(entry.id);
    if (key) pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1);
  }

  const seenLegacyPaths = new Set<string>();
  return entries.flatMap((entry) => {
    if (entry.serverDocId) {
      if (seenServerIds.has(entry.serverDocId)) return [];
      seenServerIds.add(entry.serverDocId);
      return [entry];
    }
    const key = canonicalDocumentPath(entry.id);
    if (key && seenLegacyPaths.has(key)) return [];
    if (key) seenLegacyPaths.add(key);
    if (!entry.serverDocId && key && (pathCounts.get(key) ?? 0) > 1) {
      return [{ ...entry, canDelete: false }];
    }
    return [entry];
  });
}

function uploadSourcePath(file: File): string | undefined {
  const path = (file as File & { path?: unknown }).path;
  return typeof path === 'string' && path.trim() !== '' ? path : undefined;
}

function hasUniqueServerMatch(upload: DocumentEntry, serverEntries: DocumentEntry[]): boolean {
  if (upload.uploadSourcePath) {
    const pathKey = canonicalDocumentPath(upload.uploadSourcePath);
    const pathMatches = serverEntries.filter((entry) => canonicalDocumentPath(entry.id) === pathKey);
    if (pathMatches.length > 0) return pathMatches.length === 1;
  }

  // Older upload APIs list the exact source name as the row id. A basename
  // from some other directory is not enough to attach a server identity.
  const sameName = serverEntries.filter((entry) => entry.fileName.toLowerCase() === upload.fileName.toLowerCase());
  return sameName.length === 1 && sameName[0].id === upload.fileName;
}

function mergeServerDocumentListing(docs: DocumentInfo[], current: DocumentEntry[]): DocumentEntry[] {
  const serverEntries = serverDocsToEntries(docs);
  const unresolvedUploads = current.filter(
    (entry) => entry.pendingUpload && (entry.status !== 'ready' || !hasUniqueServerMatch(entry, serverEntries))
  );
  return [...serverEntries, ...unresolvedUploads];
}

/**
 * A polite role=status region that is mounted EMPTY and receives its content
 * one commit later: a live region inserted together with its content is not
 * reliably announced (PRR-151-041; the same pattern as App.tsx's
 * LateFilledStatus).
 */
function LateFilledStatus({ children }: { children: ReactNode }) {
  const [filled, setFilled] = useState(false);
  useEffect(() => {
    setFilled(true);
  }, []);
  return <div role="status">{filled ? children : null}</div>;
}

/**
 * #402: the key under which an in-flight upload's name+size is reserved, so
 * a concurrent drop of the same file is skipped instead of ingesting a
 * second copy while the first replacement is still purging.
 */
function uploadReservationKey(fileName: string, fileSize: number): string {
  return JSON.stringify([fileName, fileSize]);
}

interface UploadReservation {
  fileName: string;
  fileSize: number;
  /** Accepted rows still waiting to land in state. */
  pending: number;
  /** The accepted rows' document ids. */
  docIds: Set<string>;
}

/**
 * #402: claim a name+size for an accepted upload. The reservation covers the
 * window in which the accepted row is NOT in state yet (the purge), so a
 * concurrent drop of the same file is skipped instead of ingesting a second
 * copy.
 */
function reserveUpload(
  reservations: Map<string, UploadReservation>,
  entry: DocumentEntry
): void {
  const key = uploadReservationKey(entry.fileName, entry.fileSize);
  const current = reservations.get(key);
  if (current) {
    current.pending += 1;
    current.docIds.add(entry.id);
    return;
  }
  reservations.set(key, {
    fileName: entry.fileName,
    fileSize: entry.fileSize,
    pending: 1,
    docIds: new Set([entry.id]),
  });
}

/**
 * #402: release the reservation of ONE accepted row (it landed in state, or
 * it will never land). Idempotent: a row that is already released is a no-op.
 */
function releaseUploadDoc(
  reservations: Map<string, UploadReservation>,
  docId: string
): void {
  for (const [key, reservation] of reservations) {
    if (!reservation.docIds.has(docId)) continue;
    reservation.docIds.delete(docId);
    reservation.pending -= 1;
    if (reservation.pending <= 0) {
      reservations.delete(key);
    }
    return;
  }
}

export function DocumentsPage() {
  // U3b: surface user-facing failures (and delete success) as toasts.
  const { showToast } = useToast();
  // Electron uses the desktop backend as the authoritative document store:
  // uploads and listing use its API, and #412 adds per-document delete by
  // stable store id with a server ownership guard. Browser-local behavior is
  // unchanged when the preload bridge is absent.
  const { session: desktopSession } = useDesktopSession();
  const electronMode = isElectron() && desktopSession !== null;
  const [clearAllConfirming, setClearAllConfirming] = useState(false);
  // F3: true while a clear-all request is in flight — uploads started in this
  // window are skipped so they cannot re-add documents after the clear lands.
  const clearInFlightRef = useRef(false);
  const uploadGenerationRef = useRef(0);
  const uploadInFlightRef = useRef(false);
  // Files accepted for upload but not yet passed to an API request. If
  // clear-all fails, these are known not to have reached ingestion and can
  // safely remain selected for retry.
  const queuedUploadRowsRef = useRef<Map<string, RetryableUpload>>(new Map());
  // Document ids in the exact API request currently awaiting a receipt.
  const activeUploadRowsRef = useRef<Map<string, RetryableUpload>>(new Map());
  const failedClearGenerationRef = useRef<number | null>(null);
  const confirmedClearGenerationRef = useRef<number | null>(null);
  const [retryableUploads, setRetryableUploads] = useState<Map<string, RetryableUpload>>(() => new Map());
  const [selectedRetryIds, setSelectedRetryIds] = useState<Set<string>>(() => new Set());
  const [retryInFlight, setRetryInFlight] = useState(false);
  // A rejected or malformed upload receipt can hide a backend commit. Keep
  // those source names protected until clear-all is confirmed.
  const uncertainUploadNamesRef = useRef<Set<string>>(new Set());
  const addUncertainUploadNames = useCallback((names: Iterable<string>) => {
    for (const name of names) uncertainUploadNamesRef.current.add(name);
  }, []);
  const removeUncertainUploadNames = useCallback((names: Iterable<string>) => {
    for (const name of names) uncertainUploadNamesRef.current.delete(name);
  }, []);
  const clearUncertainUploadNames = useCallback(() => {
    uncertainUploadNamesRef.current.clear();
  }, []);
  const canApplyUploadResult = useCallback((generation: number) => {
    const lastConfirmedClear = confirmedClearGenerationRef.current;
    if (lastConfirmedClear !== null && generation < lastConfirmedClear) return false;
    return generation === uploadGenerationRef.current ||
      (clearInFlightRef.current && lastConfirmedClear !== uploadGenerationRef.current) ||
      failedClearGenerationRef.current === uploadGenerationRef.current;
  }, []);
  const beginTrackedUploadRequest = useCallback((items: readonly { id: string; retry: RetryableUpload }[]) => {
    for (const { id, retry } of items) {
      queuedUploadRowsRef.current.delete(id);
      activeUploadRowsRef.current.set(id, retry);
    }
  }, []);
  const finishTrackedUploadRequest = useCallback((items: readonly { id: string }[]) => {
    for (const { id } of items) activeUploadRowsRef.current.delete(id);
  }, []);
  const [documents, setDocuments] = useState<DocumentEntry[]>([]);
  const [repairState, setRepairState] = useState<UserDocReembedState>(() => getUserDocReembedState());
  const [isLoading, setIsLoading] = useState(true);
  useEffect(() => subscribeUserDocReembed(setRepairState), []);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // PRR-017: docId of a fail-closed delete whose retained row should receive
  // focus. Carried as STATE (not a ref off deletingId) because act/React
  // batching can collapse deletingId's null -> docId -> null into no visible
  // transition, which a [deletingId]-keyed effect would never observe.
  const [focusAfterDeleteId, setFocusAfterDeleteId] = useState<string | null>(null);
  // F9: one-time banner when the embedding model was upgraded and the stored
  // vector index was discarded as incompatible (see VECTOR_INDEX_VERSION).
  const [showReindexNotice, setShowReindexNotice] = useState(false);
  // F5: transient notice shown when a duplicate file upload is skipped.
  const [duplicateNotice, setDuplicateNotice] = useState<string | null>(null);
  // browser-training-parity (ADR-0012, superseding ADR-0009's gate): both
  // apps install knowledge/training packs through the same PackClient seam —
  // the desktop loopback pack API in Electron, the origin-private browser
  // pack store otherwise.
  const packClient = usePackClient();
  // Lumen phase 6 ("Documents | Training packs" tabs, identical in both apps).
  const [activeTab, setActiveTab] = useState<'documents' | 'training'>('documents');
  // Tab slots the single, always-mounted PacksPanel portals into: its knowledge
  // section in the Documents tab, its training-class rows in the Training packs
  // tab (one instance: one install input, one set of toasts). The Tabs primitive
  // mounts only the active panel, so the inactive slot is null.
  const [knowledgePacksSlot, setKnowledgePacksSlot] = useState<HTMLDivElement | null>(null);
  const [trainingPacksSlot, setTrainingPacksSlot] = useState<HTMLDivElement | null>(null);
  // Bumped after installs this page makes itself (DropZone .zip), so the panel
  // re-lists in the desktop app too (its pack client has no change subscription).
  const [packsRefreshToken, setPacksRefreshToken] = useState(0);
  // The header Upload action opens the DropZone's own file input. From the
  // Training packs tab the DropZone is not mounted yet: switch tabs, then open
  // it once the zone registered (still inside the click's user activation).
  const openDocumentPickerRef = useRef<(() => void) | null>(null);
  const uploadActionRef = useRef<HTMLButtonElement | null>(null);
  const retrySectionRef = useRef<HTMLElement | null>(null);
  const restoreRetryFocusRef = useRef(false);
  const pendingUploadRef = useRef(false);
  useEffect(() => {
    if (activeTab !== 'documents' || !pendingUploadRef.current) return;
    const open = openDocumentPickerRef.current;
    if (open === null) return;
    pendingUploadRef.current = false;
    open();
  });
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // F4/F13: latest documents mirror so the debounced save reads CURRENT state
  // at fire-time (not the schedule-time snapshot) and the unmount flush can
  // capture the newest state.
  const latestDocumentsRef = useRef<DocumentEntry[]>([]);
  const desktopListingQueueRef = useRef<Promise<void>>(Promise.resolve());
  const desktopListingEpochRef = useRef(0);
  const refreshDesktopDocumentListing = useCallback(async (isCurrent: () => boolean = () => true) => {
    if (!desktopSession) return;
    const request = desktopListingQueueRef.current.then(async () => {
      if (!isCurrent()) return;
      const epoch = desktopListingEpochRef.current;
      const { documents: listedDocuments } = await desktopSession.apiClient.listDocuments();
      if (!isCurrent() || epoch !== desktopListingEpochRef.current) return;
      setDocuments((current) => mergeServerDocumentListing(listedDocuments, current));
    });
    desktopListingQueueRef.current = request.catch(() => undefined);
    await request;
  }, [desktopSession]);
  const refreshAfterDesktopUpload = useCallback(async (generation: number) => {
    try {
      await refreshDesktopDocumentListing(() => canApplyUploadResult(generation));
    } catch (error) {
      console.error('Failed to confirm an uploaded document in the desktop library:', error);
      if (canApplyUploadResult(generation)) {
        showToast('The desktop document list could not be refreshed. Reopen Documents to confirm uploaded files.', 'error');
      }
    }
  }, [canApplyUploadResult, refreshDesktopDocumentListing, showToast]);
  // F3: in-flight processFile promises keyed by docId, so handleDelete can wait
  // for processing to settle before removing chunks (avoids orphan chunks).
  // #402: the promise settles with whether the document became searchable, so
  // a replacement can wait for the complete terminal cleanup of the row it
  // supersedes before deleting it.
  const processingPromisesRef = useRef<Map<string, Promise<boolean>>>(new Map());
  // U2: per-document AbortControllers keyed by docId. processFile arms one at
  // start and checks controller.signal between stages; the UI Cancel button
  // calls controller.abort() so the next check throws (caught -> terminal error).
  const cancelControllersRef = useRef<Map<string, AbortController>>(new Map());
  // Round-6 ownership (reviewer round-3 Finding 1): ids accepted into THIS
  // tab's upload queue, from accept time until their processFile run ends (or
  // a delete lands). The merge's live/foreign split classifies by OWNERSHIP,
  // not by controller — queued files have no controller yet, and the 500ms
  // bulk save persists them; recovering such a row would stamp a false
  // 'interrupted' error on this tab's own live queue.
  const ownedIdsRef = useRef<Set<string>>(new Set());
  // Foreign rows recovered from raw non-terminal status on the latest reload
  // (reviewer round-3 Q1): this tab's saves never re-put them — if another
  // tab deleted the underlying doc between the reload and the debounce
  // firing, re-putting would resurrect it on disk.
  const recoveredForeignIdsRef = useRef<Set<string>>(new Set());
  // #402: ids whose document row was REMOVED from state by a replacement
  // (the old copy was purged from the indexes and the store). The debounced
  // save is an ADDITION-ONLY upsert, so a save firing before the removal has
  // committed would re-create the deleted row. This tombstone is filled
  // BEFORE the purge starts and filtered out of every save until the row is
  // gone from state.
  const supersededIdsRef = useRef<Set<string>>(new Set());
  // #402: name+size pairs an in-flight replacement has claimed. The guard
  // consults them like the rows accepted in the current batch, so a second
  // drop of the same file during the multi-second purge is skipped instead of
  // ingesting a second copy.
  const reservedUploadsRef = useRef<Map<string, UploadReservation>>(new Map());
  // #402 (UUI-001): the id of the replacement row that should receive focus
  // when the replacement removed the row that had it, plus the announcement
  // shown to assistive tech. The announcement carries a sequence number: two
  // successive replacements can produce the SAME text, and a live region only
  // announces a CHANGE - without the sequence, the second one would be
  // silent.
  const [focusAfterReplaceId, setFocusAfterReplaceId] = useState<string | null>(null);
  const [replacementNotice, setReplacementNotice] = useState<{ seq: number; text: string } | null>(
    null
  );
  const replacementNoticeSeqRef = useRef(0);
  // #402: the name+size pairs an in-flight replacement has claimed, exposed to
  // the duplicate guard exactly like the rows accepted in the current batch.
  const reservedUploadEntries = useCallback((): DuplicateGuardEntry[] => {
    const entries: DuplicateGuardEntry[] = [];
    reservedUploadsRef.current.forEach((entry) => {
      if (entry.pending > 0) {
        entries.push({ fileName: entry.fileName, fileSize: entry.fileSize });
      }
    });
    return entries;
  }, []);

  // #402: may a fresh upload REPLACE this matching document instead of being
  // skipped as a duplicate?
  //
  // Two cases, and BOTH are decided by state that is durable across the
  // invalidation — never by the document's chunk count:
  //
  //  1. The vectors were wiped. After a VECTOR_INDEX_VERSION bump the
  //     document row survives with its original chunk count while the vector
  //     store is discarded, so the row's chunk count is NOT a signal. The
  //     vector index's own view is: it holds no mapping for the document id
  //     (hasDocEntries), the same test the pack index-health pass uses to
  //     detect a wiped store (pack-index-health.ts). The index must be READY
  //     for that answer to mean anything, so an unready index treats every
  //     row as a duplicate (skip, never replace) — the pre-#402 behaviour.
  //
  //  2. The upload FAILED. Its index footprint was purged at terminal state,
  //     so the row holds no index data either — and the user-facing messages
  //     tell the user to try again, which the duplicate check used to block.
  //     A row whose status is 'error' is therefore replaceable.
  //
  // The guard's old `chunkCount === 0` bypass could not express either case:
  // no browser-local writer sets chunkCount to 0, and the desktop path DOES
  // produce zero-chunk rows (chunkCount comes from `result.chunks_added`,
  // which is 0 for content the backend already holds), so reusing it would
  // have let a same-session desktop re-drop through.
  const isReplaceableDoc = useCallback((entry: DuplicateGuardEntry | DocumentEntry): boolean => {
    // #402: a row this tab recovered as "interrupted" is ANOTHER TAB's live
    // upload - that tab may still be indexing it. Superseding it would delete
    // the other tab's vectors, its keyword chunks and its row, and that tab
    // would write its own row back: two rows and two chunk sets for one file.
    // It stays a duplicate, exactly as before this PR.
    if (entry.id !== undefined && recoveredForeignIdsRef.current.has(entry.id)) {
      return false;
    }
    // Only TERMINAL rows are candidates. An 'uploading'/'processing' row is
    // still being indexed — it has no vector entries YET, but it is not a
    // leftover shell, and superseding it would pull the ground out from
    // under the in-flight ingest.
    if (entry.status === 'error') {
      // A failed upload holds no index data (its footprint was purged at
      // terminal state) — the retry must supersede the dead row.
      return true;
    }
    if (entry.status !== 'ready') {
      return false;
    }
    const vectorIndex = getVectorIndex();
    if (!vectorIndex.isReady()) {
      // Cannot tell whether the vectors survived — keep the pre-#402
      // behaviour and skip rather than destroy a healthy document.
      return false;
    }
    if (!vectorIndex.isMappingAuthoritative()) {
      // The index is ready, but its mapping did not load cleanly: an empty
      // mapping here means the READ failed, not that the vectors were wiped
      // (#402, ST-002). Replacing on that signal would destroy a healthy
      // document, so fail closed and skip the upload.
      return false;
    }
    const docId = entry.id;
    if (docId === undefined) {
      return false;
    }
    // The vector index holds no mapping for this document: its vectors were
    // wiped by the invalidation, so the row is a leftover shell.
    return !vectorIndex.hasDocEntries(docId);
  }, []);

  // F9: surface the re-index requirement once. The flag is set by VectorIndex
  // on version mismatch; cleared here on dismiss so the user sees it once.
  useEffect(() => {
    try {
      if (typeof localStorage !== 'undefined' && localStorage.getItem(REINDEX_FLAG_KEY) === '1') {
        setShowReindexNotice(true);
      }
    } catch {
      /* private mode / storage disabled */
    }
  }, []);

  const dismissReindexNotice = useCallback(() => {
    setShowReindexNotice(false);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(REINDEX_FLAG_KEY);
      }
    } catch {
      /* private mode / storage disabled */
    }
  }, []);

  // Load documents from IndexedDB on mount.
  // F1: run the one-time orphan-namespace migration before loading so any
  // documents left in a legacy per-session namespace are folded into the
  // current stable profile first. Migration is best-effort and never throws.
  useEffect(() => {
    let cancelled = false;
    async function load() {
      // B9: server-backed listing in Electron mode (no IndexedDB, no migration).
      if (electronMode && desktopSession) {
        try {
          await refreshDesktopDocumentListing(() => !cancelled);
        } catch (error) {
          console.error('Failed to load documents from the desktop backend:', error);
          showToast('Failed to load documents from the desktop backend.', 'error');
        } finally {
          if (!cancelled) setIsLoading(false);
        }
        return;
      }
      try {
        // R4-4 (issue #34 item 6p): the automatic orphan-namespace merge is
        // RETIRED — unregistered legacy prefixes are surfaced in Settings →
        // Profile data with explicit Adopt/Delete rows instead of being
        // silently folded in here.
        const docs = await loadDocuments();
        if (cancelled) return;
        // #402: the rows this tab renders as "interrupted" are another tab's
        // LIVE uploads (it may still be indexing them) - they are tracked so
        // the replacement path never supersedes one.
        recoveredForeignIdsRef.current = new Set(
          docs
            .filter((doc) => doc.status === 'processing' || doc.status === 'uploading')
            .map((doc) => doc.id)
        );
        setDocuments(recoverInterrupted(docs));
      } catch (error) {
        console.error('Failed to load documents:', error);
        showToast('Failed to load documents. Please reload the page.', 'error');
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [electronMode, desktopSession, refreshDesktopDocumentListing, showToast]);

  // #270 (PC-3 production subscriber): when another tab commits a document
  // change, reload this tab's list so it never serves — and later re-saves —
  // a stale snapshot. Two protections:
  // - Merge, don't replace (PRR-005): rows that are queued or processing in
  //   THIS tab but not yet persisted (their debounce save has not fired) are
  //   absent from the loaded list; a pure replace would drop them — queued
  //   files have no cancel controller until their processFile starts — and
  //   orphan their index chunks when they later settle.
  // - Coalesce (PRR-021): announcement bursts collapse into one reload.
  useEffect(() => {
    if (electronMode) return;
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    // Serialized reload (reviewer round-4b follow-up): the 100ms timer
    // coalesces bursts but does not prevent a SECOND reload from starting
    // while the first is still awaiting loadDocuments — two overlapping merge
    // updaters race, and whichever finishes last wins (a stale snapshot could
    // overwrite fresher state). Single-flight with ONE queued trailing run,
    // the same shape the keyword/vector stores use.
    let reloadRunning = false;
    let reloadQueued = false;
    let reloadStopped = false;
    const runReload = () => {
      void (async () => {
        try {
          const loaded = await loadDocuments();
          if (reloadStopped) return; // unmounted mid-load: never merge
          // Classification depends only on refs (stable across this await): a
          // `loaded` row this tab OWNS — accepted into its queue or carrying a
          // cancel controller — serves this tab's LIVE copy, because the
          // 500ms bulk save persists QUEUED rows before any controller exists
          // (reviewer round-3 Finding 1: controller-only classification
          // recovered this tab's own live queue row as a foreign
          // interruption). Recovery applies only to rows with NO local owner.
          const inFlight = new Set(cancelControllersRef.current.keys());
          const owned = ownedIdsRef.current;
          const liveIds = new Set(
            loaded.filter((doc) => inFlight.has(doc.id) || owned.has(doc.id)).map((doc) => doc.id)
          );
          // Rows this pass recovers from raw non-terminal foreign status are
          // never re-put by this tab's saves (reviewer round-3 Q1): an
          // intervening remote delete must not be resurrected by the
          // debounce firing while the recovered copy still sits in state.
          recoveredForeignIdsRef.current = new Set(
            loaded
              .filter(
                (doc) =>
                  !liveIds.has(doc.id) &&
                  (doc.status === 'processing' || doc.status === 'uploading')
              )
              .map((doc) => doc.id)
          );
          setDocuments((prev) => {
            const loadedIds = new Set(loaded.map((doc) => doc.id));
            // No gate on ABSENT rows: files still QUEUED behind the
            // sequential processFile loop have no controller yet but are just
            // as un-persisted — dropping them orphans their chunks (their
            // terminal upsert is gated on finding this row). Absent +
            // non-terminal implies this tab's own row: foreign rows only ever
            // arrive through `loaded`, and unrecovered foreign ones arrive as
            // terminal or 'error' status.
            const queued = prev.filter(
              (doc) =>
                !loadedIds.has(doc.id) &&
                (doc.status === 'uploading' || doc.status === 'processing')
            );
            const merged = [
              // Owned rows: this tab's live copy wins over the persisted one.
              // Served from `prev` only — if the row is gone from prev (a
              // local delete won the race against this reload), the stale
              // `loaded` snapshot must NOT re-insert it (reviewer round-4 Q4).
              ...prev.filter((doc) => liveIds.has(doc.id)),
              // Foreign rows recover interrupted statuses (mount recovery
              // mirrored — reviewer round-2 Q1): a crashed tab's raw row
              // never renders stuck and, once deleted elsewhere, is not
              // retained (the 'error' copy fails the keep filter above).
              ...recoverInterrupted(loaded.filter((doc) => !liveIds.has(doc.id))),
              ...queued,
            ];
            merged.sort((a, b) => b.uploadedAt - a.uploadedAt);
            return merged;
          });
        } catch (error) {
          console.error('Failed to reload documents after a remote change:', error);
        } finally {
          reloadRunning = false;
          if (reloadQueued) {
            reloadQueued = false;
            // Drain through the GUARDED entry (reviewer round-4c Finding):
            // runReload() directly would leave the guard DOWN during the
            // trailing run, letting a later timer fire a concurrent load —
            // the same shape the stores use (scheduleRefresh, not load).
            if (!reloadStopped) reload();
          }
        }
      })();
    };
    const reload = () => {
      if (reloadRunning) {
        reloadQueued = true;
        return;
      }
      reloadRunning = true;
      runReload();
    };
    const onRemote = () => {
      if (reloadTimer !== undefined) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(reload, 100);
    };
    const unsubscribe = onDocumentsRemoteChange(onRemote);
    return () => {
      reloadStopped = true;
      if (reloadTimer !== undefined) clearTimeout(reloadTimer);
      unsubscribe();
    };
  }, [electronMode]);

  // Keep the latest-documents ref in sync so the debounced save and the unmount
  // flush always read CURRENT state (F4/F13).
  useEffect(() => {
    latestDocumentsRef.current = documents;
    // #402: a reservation covers the window in which the accepted row is not
    // in state yet (the purge). Once the row has LANDED in state it protects
    // itself - an in-flight row is skipped by the status guard, a ready row as
    // a healthy duplicate - so the reservation is released per upload.
    if (reservedUploadsRef.current.size > 0) {
      const landed = new Set(documents.map((doc) => doc.id));
      for (const docId of Array.from(landed)) {
        releaseUploadDoc(reservedUploadsRef.current, docId);
      }
    }
    // #402: a superseded id has done its job once its row is gone from state
    // (the save can no longer resurrect it). Prune it then, so the tombstone
    // does not grow without bound.
    if (supersededIdsRef.current.size > 0) {
      const present = new Set(documents.map((doc) => doc.id));
      supersededIdsRef.current.forEach((id) => {
        if (!present.has(id)) supersededIdsRef.current.delete(id);
      });
    }
  }, [documents]);

  // PRR-017: land the fail-closed delete's focus hand-off on the retained
  // row's delete control. The confirm button already unmounted (the list's
  // neighbour hand-off owns focus at confirm time), and while deletingId is
  // still set the control is disabled — focus() on a disabled button no-ops.
  // Retry across renders until the button is present and enabled; consume the
  // request only on a successful focus so a not-yet-flushed commit (act can
  // collapse the intermediate deletingId transition) is retried on the next
  // keyed run instead of being dropped.
  useEffect(() => {
    const docId = focusAfterDeleteId;
    if (docId === null) return;
    // Match the ROW by id: file names are not unique, so an aria-label
    // comparison could hand focus to a same-named neighbour's control.
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-doc-id]')).find(
      (el) => el.dataset.docId === docId
    );
    const retained = row?.querySelector<HTMLButtonElement>('button[data-doc-action="delete"]');
    if (!retained || retained.disabled) return;
    retained.focus();
    setFocusAfterDeleteId(null);
  }, [focusAfterDeleteId, deletingId]);

  // #402 (UUI-001): the replacement removed the row that had focus. Hand the
  // focus to the REPLACEMENT row (the new copy of the same file) so the user
  // is not dropped on <body>; retry until the row is mounted.
  useEffect(() => {
    const docId = focusAfterReplaceId;
    if (docId === null) return;
    // The request is honoured only while the focus is LOST. If the user has
    // since focused something else, the request is stale: a pending request
    // must never STEAL a user-directed focus (and the list is virtualized, so
    // the replacement row may mount long after the removal).
    const active = document.activeElement as HTMLElement | null;
    const focusLost = active === null || active === document.body || !active.isConnected;
    if (!focusLost) {
      setFocusAfterReplaceId(null);
      return;
    }
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-doc-id]')).find(
      (el) => el.dataset.docId === docId
    );
    const target = row?.querySelector<HTMLElement>('[data-doc-action="delete"]');
    if (!target) {
      // The replacement row is not mounted (the list is virtualized and the
      // replacement is at the top). Fall back to the list itself, the same
      // hand-off the delete path uses, so the focus never lands on <body>.
      const list = document.querySelector<HTMLElement>('.app-doc-list');
      if (list) {
        list.setAttribute('tabindex', '-1');
        list.focus();
        setFocusAfterReplaceId(null);
      }
      return;
    }
    target.focus();
    setFocusAfterReplaceId(null);
  }, [focusAfterReplaceId, documents]);

  // Save documents to IndexedDB when they change (debounced).
  // F13: the save callback reads latestDocumentsRef.current at FIRE TIME rather
  // than closing over the schedule-time `documents` snapshot, so a stale armed
  // timer cannot resurrect a just-deleted document via clear-and-rewrite-all.
  useEffect(() => {
    if (isLoading || electronMode) return;

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }

    saveTimeoutRef.current = setTimeout(async () => {
      try {
        // #402: superseded rows are filtered out — a save re-armed during a
        // purge would otherwise re-create the row the purge just deleted.
        const toSave = latestDocumentsRef.current.filter(
          (doc) => !recoveredForeignIdsRef.current.has(doc.id) && !supersededIdsRef.current.has(doc.id)
        );
        await saveDocuments(toSave);
      } catch (error) {
        console.error('Failed to save documents:', error);
        showToast('Failed to save document changes. They may not persist after reload.', 'error');
      }
    }, 500);

    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
      }
    };
  }, [documents, isLoading, electronMode]);

  // F4: flush the pending debounced save on unmount so navigating away within
  // the 500ms debounce window does not lose the latest document-list change.
  // This is best-effort: SPA navigation keeps the IndexedDB transaction alive,
  // but a hard tab close / bfcache eviction may abort it (documented residual).
  useEffect(() => {
    return () => {
      if (electronMode) return;
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
        void saveDocuments(
          latestDocumentsRef.current.filter(
            (doc) => !recoveredForeignIdsRef.current.has(doc.id) && !supersededIdsRef.current.has(doc.id)
          )
        ).catch((error) => {
          console.error('Failed to flush documents on unmount:', error);
        });
      }
    };
  }, [electronMode]);

  // Process a single file and update document state.
  // F3: the in-flight promise is registered in processingPromisesRef so
  // handleDelete can await it (delete-while-processing would otherwise leave
  // orphan chunks). Registered immediately and cleared in a finally.
  const processFile = useCallback(async (file: File, docId: string) => {
    const run = async () => {
      const chunker = new TextChunker();

      // U2: arm a per-document AbortController so the UI Cancel button can stop
      // indexing before the next batch. Replaced on every processFile invocation.
      const controller = new AbortController();
      cancelControllersRef.current.set(docId, controller);
      // Helper: if the user cancelled, mark the doc terminal and throw so the
      // outer catch records a single 'Indexing cancelled' error.
      const throwIfCancelled = () => {
        if (controller.signal.aborted) {
          throw new Error('Indexing cancelled');
        }
      };
      // U3 (#275): the queued-row ownership gate lives in the accept loop
      // (ownedIdsRef check before each processFile). PR #285 review
      // (PRR-002/PRR-007): in-process throwIfDeleted checkpoints would be
      // UNREACHABLE — handleDelete awaits the in-flight run before it
      // removes ownership, so no in-process checkpoint can ever observe a
      // removed id — and were removed as PR-introduced dead code; the
      // documented delete design (await the run, then purge) is unchanged.

    try {
      // C12: ask the browser to persist storage before the first ingest
      // (once per page session, best-effort; see requestPersistenceOnce).
      await requestPersistenceOnce();

      // Update status to processing
      setDocuments((prev) =>
        prev.map((doc) =>
          doc.id === docId ? { ...doc, status: 'processing', progress: 30 } : doc
        )
      );

      // Extract text from document
      const extractionResult = await extractDocument(file);
      throwIfCancelled(); // U2: check cancel after extraction

      setDocuments((prev) =>
        prev.map((doc) =>
          doc.id === docId ? { ...doc, progress: 60 } : doc
        )
      );

      // Chunk the extracted text
      const chunks = chunker.chunkText(
        extractionResult.fullText,
        file.name,
        extractionResult.pages
      );

      // Set docId on all chunks before indexing
      for (const chunk of chunks) {
        chunk.docId = docId;
      }

      // Update progress to show indexing phase
      setDocuments((prev) =>
        prev.map((doc) =>
          doc.id === docId ? { ...doc, progress: 75 } : doc
        )
      );
      throwIfCancelled(); // U2: check cancel before model init

      // F2: ensure BOTH the embedding service and the vector index are ready
      // before deciding whether to vector-index. The embedding model is
      // deferred to first use (useServiceInitialization), and the vector index
      // initializes on boot — awaiting both resolves any boot/first-use race
      // so a document uploaded before the first chat query is actually indexed
      // (previously it was silently skipped and marked 'ready' with no vectors).
      // Show a "loading model" progress stage so the UI isn't silent during the
      // (one-time) model load.
      setDocuments((prev) =>
        prev.map((doc) =>
          doc.id === docId
            ? { ...doc, status: 'processing', progress: 78 }
            : doc
        )
      );
      const embeddingOk = await ensureEmbeddingServiceReady();
      const vectorIndex = getVectorIndex();
      try {
        await vectorIndex.initialize(); // idempotent
      } catch (initError) {
        console.error('Vector index initialization failed:', initError);
      }
      const embeddingService = getEmbeddingService();
      const keywordIndex = getKeywordIndex();

      // F2: if the embedding model could not initialize, surface a clear error
      // instead of silently marking the document ready (which left it invisible
      // to semantic search forever).
      if (!embeddingOk || !embeddingService.isReady() || !vectorIndex.isReady()) {
        throw new Error(
          'Could not initialize the embedding search model. The document was added but is not searchable by semantic search. Reload the page and try again.'
        );
      }

      // Vector index: embed and add. Pass the chunk's already-present text,
      // source (filename) and page so vector search results carry real text and
      // citation metadata (F1/F7). NOTE: this minimal metadata capture overlaps
      // with PR-4 (#23), which owns broader ingestion work.
      //
      // U2: the embedding loop is the long pole. encodeBatch already supports an
      // onProgress callback (embedding-service.ts:225), so map its (processed,
      // total) onto the indexing band of the progress bar. Earlier milestones
      // reserved 30 (start) / 60 (extracted) / 75 (chunked) / 78 (model ready).
      // Embedding runs the bar from 78 up to 95; the post-embedding keyword +
      // finalize stages fill 90-100 below. Stage label is surfaced via the
      // existing errorMessage field (used creatively as in-flight status text)
      // WITHOUT changing the DocumentEntry type; cleared on success.
      setDocuments((prev) =>
        prev.map((doc) =>
          doc.id === docId
            ? { ...doc, errorMessage: 'Generating embeddings\u2026' }
            : doc
        )
      );
      try {
        const texts = chunks.map((c) => c.text);
        const vectors = await embeddingService.encodeBatch(texts, (processed, total) => {
          if (total <= 0) return;
          // Map embedding progress onto the 78 -> 95 band.
          const embeddingProgress = 78 + Math.round((processed / total) * 17);
          setDocuments((prev) =>
            prev.map((doc) =>
              doc.id === docId ? { ...doc, progress: embeddingProgress } : doc
            )
          );
        });
        // C8: a cancel issued during encodeBatch lands here — the batch is
        // done but NOTHING has been written to either index yet. Bail out
        // before the writes so a cancelled document never becomes searchable.
        throwIfCancelled();
        const entries = chunks.map((chunk, i) => ({
          docId: chunk.docId!,
          chunkIndex: chunk.chunkIndex,
          vector: vectors[i],
          text: chunk.text,     // F1: real chunk text for grounded context
          source: chunk.source, // F7: filename for citations
          page: chunk.page,     // F7: page number for citations
        }));
        await vectorIndex.addBatch(entries);
        await vectorIndex.save();
        // C8: a cancel issued while the vector save ran must still stop the
        // keyword stage from writing a half-indexed document.
        throwIfCancelled();
      } catch (indexError) {
        // #273 (C10/AC10): a vector-stage failure is TERMINAL — the document
        // must not be marked ready while its chunks are missing from the
        // vector index (that was the false-ready class this batch closes).
        // The outer catch records the error row, purges both indexes, and
        // toasts.
        throw indexError;
      }

      // Keyword index: add text chunks
      if (keywordIndex.isReady()) {
        // U2: stage label for the keyword-indexing phase (reuses errorMessage
        // creatively; cleared on success below).
        setDocuments((prev) =>
          prev.map((doc) =>
            doc.id === docId
              ? { ...doc, errorMessage: 'Indexing keywords\u2026' }
              : doc
          )
        );
        try {
          keywordIndex.addDocuments(chunks);
          await keywordIndex.save();
        } catch (indexError) {
          // #273 (AC10): a keyword-stage failure is TERMINAL for the same
          // reason (never ready on a failed stage).
          throw indexError;
        }
      }
      throwIfCancelled(); // U2: check cancel before finalize

      // Update progress to 90 after indexing and clear the in-flight status text.
      setDocuments((prev) =>
        prev.map((doc) =>
          doc.id === docId
            ? { ...doc, progress: 90, errorMessage: undefined }
            : doc
        )
      );

      setDocuments((prev) =>
        prev.map((doc) =>
          doc.id === docId
            ? {
                ...doc,
                status: 'ready',
                progress: 100,
                chunkCount: chunks.length,
                errorMessage: undefined,
              }
            : doc
        )
      );
      // PC-13: persist the terminal row through the per-document production
      // path (upsert), not just the bulk debounced list save.
      const readyRow = latestDocumentsRef.current.find((doc) => doc.id === docId);
      if (readyRow) {
        void upsertDocument({
          ...readyRow,
          status: 'ready',
          progress: 100,
          chunkCount: chunks.length,
          errorMessage: undefined,
        }).catch((persistError: unknown) =>
          console.error('Failed to persist document row:', persistError)
        );
      }
      // #402: the run reached a searchable document.
      return true;
    } catch (error) {
      const errorMessage =
        error instanceof Error
          ? error.message
          : typeof error === 'object' && error !== null && 'error' in error
          ? String((error as Record<string, unknown>).error)
          : 'Unknown error occurred';
      const wasCancelled = controller.signal.aborted;
      console.error('Failed to process document:', error);
      // C11: a storage-quota failure (directly or anywhere in the cause
      // chain) names the real problem and the remedy instead of a generic
      // message.
      const recordedMessage = isQuotaError(error) ? QUOTA_ERROR_MESSAGE : errorMessage;

      setDocuments((prev) =>
        prev.map((doc) =>
          doc.id === docId
            ? { ...doc, status: 'error', errorMessage: recordedMessage }
            : doc
        )
      );
      // AC10: a terminal state owns its index footprint — purge whatever was
      // written so a failed/cancelled document never answers queries.
      // Best-effort by contract: a purge failure is logged, never masks the
      // original error.
      let errorRowPersisted = false;
      const persistTerminalErrorRow = async () => {
        const errorRow = supersededIdsRef.current.has(docId)
          ? undefined
          : latestDocumentsRef.current.find((doc) => doc.id === docId);
        if (errorRow) {
          errorRowPersisted = true;
          await upsertDocument({ ...errorRow, status: 'error', errorMessage: recordedMessage }).catch(
            (persistError: unknown) => console.error('Failed to persist document row:', persistError)
          );
        }
      };
      try {
        await withDocumentOperation(docId, async () => {
          try {
            const purge = await purgeDocFromIndexes(docId);
            if (!purge.ok) {
              console.warn(`[DocumentsPage] terminal purge for ${docId} incomplete: ${purge.reason ?? 'unknown'}`);
            }
          } catch (purgeError) {
            console.error('[DocumentsPage] terminal purge failed:', purgeError);
          }
          // On the acquired-lock path, persist before releasing it so a
          // subsequent repair cannot observe the stale ready row.
          await persistTerminalErrorRow();
        });
      } catch (purgeError) {
        console.error('[DocumentsPage] terminal purge failed:', purgeError);
      }
      // Lock rejection (or an earlier callback failure) must not suppress the
      // durable terminal state. The flag prevents a second upsert on the path
      // where the callback already attempted it.
      if (!errorRowPersisted) await persistTerminalErrorRow();
      // PC-13: persist the terminal error row through the production path.
      //
      // #402: the row is NOT re-persisted when a replacement has superseded
      // it (its tombstone says the row must not come back) - otherwise a
      // retry's purge could delete the row and this late write could put it
      // back, leaving the old and the replacement rows in the store.
      // U3b: surface indexing/quota/init failures as a toast. Cancellation is
      // user-initiated, so it stays silent here (the doc already shows the
      // terminal 'Indexing cancelled' state). The error-state map and the
      // terminal upsert above are both row-presence gated (a removed row
      // matches nothing), which is what keeps a deleted row from ever being
      // re-created.
      if (!wasCancelled) {
        showToast(`Failed to process "${file.name}": ${recordedMessage}`, 'error');
      }
      // #402: the run ended in a terminal error, not in a searchable document.
      return false;
    } finally {
      // U2: drop this run's AbortController unless a newer run replaced it.
      if (cancelControllersRef.current.get(docId) === controller) {
        cancelControllersRef.current.delete(docId);
      }
      // Ownership ends when the run settles (terminal row); a later reload
      // then treats the row on its persisted status alone.
      ownedIdsRef.current.delete(docId);
    }
    }; // end run()

    const p = run();
    processingPromisesRef.current.set(docId, p);
    try {
      // #402: the caller learns whether the document became searchable, so a
      // replacement can announce what ACTUALLY happened.
      return await p;
    } finally {
      // Only delete our entry if it still points at this promise (a later call
      // for the same docId may have replaced it).
      if (processingPromisesRef.current.get(docId) === p) {
        processingPromisesRef.current.delete(docId);
      }
    }
  }, []);

  // Handle file selection from DropZone.
  // F5: skip files that duplicate an existing document by fileName + fileSize
  // (re-uploading previously created a second independent set of chunks in both
  // indexes). Skipped files surface a transient notice.
  const processSelectedFiles = useCallback(
    async (files: File[]) => {
      // B9 (issue #67): Electron mode uploads through the desktop backend
      // (/ingest/file) — extraction, chunking, embedding and indexing all
      // happen server-side. The browser-local pipeline below is untouched.
      if (electronMode && desktopSession) {
        // C7 (issue #74): a dropped .zip is a knowledge pack — route it to
        // the pack install API instead of the document pipeline. Plain files
        // keep the existing upload path unchanged (C3 preserving).
        const zipFiles = files.filter((f) => f.name.toLowerCase().endsWith('.zip'));
        const docFiles = files.filter((f) => !f.name.toLowerCase().endsWith('.zip'));
        const singleSelectedDocument = docFiles.length === 1;
        for (const zip of zipFiles) {
          try {
            const result = await desktopSession.apiClient.installPack(zip);
            showToast(`Installed ${result.packId} v${result.version}`, 'success');
            setPacksRefreshToken((n) => n + 1);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            showToast(`Failed to install pack "${zip.name}": ${message}`, 'error');
          }
        }
        if (docFiles.length === 0) return;
        // F5 parity: same fileName+fileSize dedupe as the browser-local branch,
        // via the SAME shared guard so the two branches cannot drift apart.
        // #402: replacement is deliberately DISABLED here — the desktop
        // backend owns its corpus, the browser-local vector index never boots
        // in Electron (App.tsx passes `skip: isElectron()`), and re-uploading
        // the same bytes is a content-sha256 no-op in the ingest pipeline.
        // So a desktop duplicate is always skipped, never superseded.
        const existing = latestDocumentsRef.current;
        const accepted: { file: File; entry: DocumentEntry }[] = [];
        const skipped: string[] = [];
        const uncertainSkipped: string[] = [];
        for (const file of docFiles) {
          if (uncertainUploadNamesRef.current.has(file.name)) {
            uncertainSkipped.push(file.name);
            continue;
          }
          const outcome = classifyDuplicateUpload(
            file.name,
            file.size,
            existing,
            accepted.map((a) => a.entry),
            () => false
          );
          if (outcome.kind !== 'accept') {
            skipped.push(file.name);
            continue;
          }
          accepted.push({
            file,
            entry: {
              id: generateId(),
              canDelete: false,
              pendingUpload: true,
              ...(uploadSourcePath(file) ? { uploadSourcePath: uploadSourcePath(file) } : {}),
              fileName: file.name,
              fileSize: file.size,
              fileType: file.name.slice(file.name.lastIndexOf('.')).toLowerCase(),
              status: 'uploading' as const,
              progress: 30,
              uploadedAt: Date.now(),
            },
          });
        }
        const notices: string[] = [];
        if (skipped.length > 0) {
          notices.push(skipped.length === 1
            ? `Skipped duplicate file: ${skipped[0]}`
            : `Skipped ${skipped.length} duplicate files`);
        }
        if (uncertainSkipped.length > 0) {
          const names = [...new Set(uncertainSkipped)];
          const preview = names.slice(0, 3).map((name) => `"${name}"`).join(', ');
          const extra = names.length > 3 ? ` and ${names.length - 3} more` : '';
          notices.push(
            `Skipped ${preview}${extra}: a previous upload may already have been saved. Rename the file or check the desktop library before adding it again.`
          );
        }
        if (notices.length > 0) setDuplicateNotice(notices.join(' '));
        if (accepted.length === 0) return;
        if (clearInFlightRef.current || uploadInFlightRef.current) {
          showToast('Uploads are unavailable while another document operation is running.', 'error');
          return;
        }
        uploadInFlightRef.current = true;
        const generation = uploadGenerationRef.current;
        const selectionPositionById = new Map(accepted.map(({ entry }, index) => [entry.id, index + 1]));
        for (const { file, entry } of accepted) {
          queuedUploadRowsRef.current.set(entry.id, {
            file,
            selectionPosition: selectionPositionById.get(entry.id) ?? 1,
          });
        }
        setDocuments((prev) => [...accepted.map(({ entry }) => entry), ...prev]);
        const priorOutcomes = new Map<string, 'committed' | 'unknown'>();

        const groups: typeof accepted[] = [];
        let group: typeof accepted = [];
        let groupBytes = 0;
        for (const item of accepted) {
          const oversized = item.file.size > MAX_BATCH_CONTENT_BYTES;
          if (group.length > 0 && (group.length >= MAX_BATCH_FILES || groupBytes + item.file.size > MAX_BATCH_CONTENT_BYTES || oversized)) {
            groups.push(group);
            group = [];
            groupBytes = 0;
          }
          if (oversized) {
            groups.push([item]);
          } else {
            group.push(item);
            groupBytes += item.file.size;
          }
        }
        if (group.length > 0) groups.push(group);

        const updateRow = (id: string, update: Partial<DocumentEntry>) => {
          if (!canApplyUploadResult(generation)) return;
          setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, ...update } : doc));
        };
        const markUnknown = (items: typeof accepted, error: unknown) => {
          if (!canApplyUploadResult(generation)) return;
          const detail = error instanceof Error ? error.message : String(error);
          addUncertainUploadNames(items.map(({ file }) => file.name));
          for (const { entry } of items) {
            priorOutcomes.set(entry.fileName, 'unknown');
            updateRow(entry.id, { status: 'error', errorMessage: `Upload outcome unknown: ${detail}` });
          }
          showToast(`Upload outcome unknown: ${detail}`, 'error');
        };
        const markBatchHttpRejection = (items: typeof accepted, error: unknown) => {
          if (!canApplyUploadResult(generation)) return;
          const detail = error instanceof Error ? error.message : String(error);
          const names = new Set(items.map(({ file }) => file.name));
          removeUncertainUploadNames(names);
          const failures = new Map<string, RetryableUpload>();
          for (const { file, entry } of items) {
            updateRow(entry.id, { status: 'error', errorMessage: detail });
            failures.set(entry.id, {
              file,
              selectionPosition: selectionPositionById.get(entry.id) ?? 1,
            });
          }
          setRetryableUploads((previous) => new Map([...previous, ...failures]));
          showToast(`Batch upload was rejected before ingestion: ${detail}`, 'error');
        };
        const markBatchReceipt = (items: typeof accepted, response: UploadBatchResponse) => {
          if (!isBatchUploadResponse(response, items.map(({ file }) => file))) {
            markUnknown(items, new Error('The server returned an incomplete upload receipt.'));
            return;
          }
          if (!canApplyUploadResult(generation)) return;
          const names = new Set(items.map(({ file }) => file.name));
          removeUncertainUploadNames(names);
          const failures = new Map<string, RetryableUpload>();
          items.forEach(({ file, entry }, index) => {
            const result = response.results[index];
            if (result.success) {
              priorOutcomes.set(file.name, 'committed');
              updateRow(entry.id, { status: 'ready', progress: 100, chunkCount: result.chunks_added, errorMessage: undefined });
            } else {
              const reason = result.error || 'Upload failed';
              updateRow(entry.id, { status: 'error', errorMessage: reason });
              failures.set(entry.id, { file, selectionPosition: selectionPositionById.get(entry.id) ?? index + 1 });
            }
          });
          if (failures.size > 0) {
            setRetryableUploads((previous) => new Map([...previous, ...failures]));
          }
          if (response.successful > 0) {
            window.dispatchEvent(new CustomEvent('documents-changed'));
          }
        };

        try {
          for (const originalItems of groups) {
            if (uploadGenerationRef.current !== generation || clearInFlightRef.current) break;
            const items = originalItems.filter(({ file, entry }) => {
              const prior = priorOutcomes.get(file.name);
              if (!prior) return true;
              const reason = prior === 'committed'
                ? `A previous upload of "${file.name}" succeeded.`
                : `A previous upload of "${file.name}" may already have been saved.`;
              queuedUploadRowsRef.current.delete(entry.id);
              updateRow(entry.id, { status: 'error', errorMessage: `${reason} Rename this file before adding it again.` });
              return false;
            });
            if (items.length === 0) continue;
            if (items.length === 1 && (singleSelectedDocument || items[0].file.size > MAX_BATCH_CONTENT_BYTES)) {
              const { file, entry } = items[0];
              const tracked = [{ id: entry.id, retry: {
                file,
                selectionPosition: selectionPositionById.get(entry.id) ?? 1,
              } }];
              beginTrackedUploadRequest(tracked);
              try {
                const result = await desktopSession.apiClient.uploadFile(file);
                if (!canApplyUploadResult(generation)) break;
                removeUncertainUploadNames([file.name]);
                if (!result.success) {
                  const reason = result.message || 'Upload failed';
                  updateRow(entry.id, { status: 'error', errorMessage: reason });
                  setRetryableUploads((previous) => new Map(previous).set(entry.id, {
                    file,
                    selectionPosition: selectionPositionById.get(entry.id) ?? 1,
                  }));
                  showToast(`Failed to upload "${file.name}": ${reason}`, 'error');
                  continue;
                }
                priorOutcomes.set(file.name, 'committed');
                updateRow(entry.id, { status: 'ready', progress: 100, chunkCount: result.chunks_added, errorMessage: undefined });
                window.dispatchEvent(new CustomEvent('documents-changed'));
              } catch (error) {
                if (!canApplyUploadResult(generation)) break;
                const message = error instanceof Error ? error.message : String(error);
                if (!isDefiniteHttpRejection(error)) {
                  priorOutcomes.set(file.name, 'unknown');
                  addUncertainUploadNames([file.name]);
                } else {
                  removeUncertainUploadNames([file.name]);
                }
                updateRow(entry.id, { status: 'error', errorMessage: message });
                showToast(`Failed to upload "${file.name}": ${message}`, 'error');
              } finally {
                finishTrackedUploadRequest(tracked);
                await refreshAfterDesktopUpload(generation);
              }
            } else {
              const tracked = items.map(({ file, entry }) => ({
                id: entry.id,
                retry: {
                  file,
                  selectionPosition: selectionPositionById.get(entry.id) ?? 1,
                },
              }));
              beginTrackedUploadRequest(tracked);
              try {
                const response = await desktopSession.apiClient.uploadBatch(items.map(({ file }) => file));
                markBatchReceipt(items, response);
              } catch (error) {
                if (isDefinitePreIngestBatchRejection(error)) markBatchHttpRejection(items, error);
                else markUnknown(items, error);
              } finally {
                finishTrackedUploadRequest(tracked);
                await refreshAfterDesktopUpload(generation);
              }
            }
          }
        } finally {
          if (!clearInFlightRef.current) {
            for (const { entry } of accepted) queuedUploadRowsRef.current.delete(entry.id);
          }
          uploadInFlightRef.current = false;
        }
        return;
      }

      // Browser app (ADR-0012): a dropped or picked .zip is a knowledge pack,
      // exactly as in the desktop branch above — it installs through the
      // browser pack store (every archive guard, manifest gate and signature
      // policy applies) and never reaches the document pipeline.
      if (!electronMode) {
        const zipFiles = files.filter((f) => f.name.toLowerCase().endsWith('.zip'));
        const docFiles = files.filter((f) => !f.name.toLowerCase().endsWith('.zip'));
        if (zipFiles.length > 0 && packClient === null) {
          // No pack client yet (Electron before its desktop session exists): the dropzone
          // still advertises .zip, so say why nothing was installed instead of dropping it.
          const names = zipFiles.slice(0, 3).map((f) => f.name).join(', ');
          const extra = zipFiles.length > 3 ? ` and ${zipFiles.length - 3} more` : '';
          showToast(
            `Could not install ${names}${extra}: knowledge packs are not available right now (the desktop backend has not connected). Try again in a moment; if this persists, restart the app.`,
            'error'
          );
        } else if (packClient !== null) {
          for (const zip of zipFiles) {
            try {
              const result = await packClient.installPack(zip);
              showToast(`Installed ${result.packId} v${result.version}`, 'success');
              setPacksRefreshToken((n) => n + 1);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              showToast(`Failed to install pack "${zip.name}": ${message}`, 'error');
            }
          }
        }
        if (docFiles.length === 0) {
          return;
        }
        files = docFiles;
      }

      const existing = latestDocumentsRef.current;
      const accepted: { file: File; entry: DocumentEntry; supersedes: DocumentEntry[] }[] = [];
      const skipped: string[] = [];

      for (const file of files) {
        // F5/PRR-010: dedup against both the existing documents AND any entries
        // already accepted in THIS batch, so two identical files dropped together
        // don't both create independent chunk sets.
        // #402: the shared guard also decides whether a matching document may
        // be REPLACED rather than skipped — see `isReplaceableDoc` for why the
        // replacement test keys on the vector index rather than the document's
        // chunk count.
        // #402: the in-flight reservations of a CONCURRENT drop are treated
        // like this batch's accepted entries, so a second drop of the same
        // file during the purge is skipped instead of ingesting a second copy.
        const outcome = classifyDuplicateUpload(
          file.name,
          file.size,
          existing,
          [...accepted.map((a) => a.entry), ...reservedUploadEntries()],
          isReplaceableDoc
        );
        if (outcome.kind === 'skip') {
          skipped.push(file.name);
          continue;
        }
        accepted.push({
          file,
          entry: {
            id: generateId(),
            fileName: file.name,
            fileSize: file.size,
            fileType: file.name.slice(file.name.lastIndexOf('.')).toLowerCase(),
            status: 'uploading' as const,
            progress: 0,
            uploadedAt: Date.now(),
          },
          supersedes: outcome.kind === 'replace' ? (outcome.superseded as DocumentEntry[]) : [],
        });
      }

      if (skipped.length > 0) {
        setDuplicateNotice(
          skipped.length === 1
            ? `Skipped duplicate file: ${skipped[0]}`
            : `Skipped ${skipped.length} duplicate files`
        );
      }

      if (accepted.length === 0) {
        return;
      }

      // #402: purge the superseded documents' index footprint AND their rows
      // BEFORE any new chunk is written. The keyword index carries no version
      // gate, so the old chunk text survives the invalidation — without this
      // purge the corpus would end up holding the old and the new chunk sets
      // side by side for the same file, which is the exact harm the F5
      // duplicate check exists to prevent.
      //
      // Fails closed, like handleDelete: when a purge fails the old row is
      // KEPT and the replacing upload is SKIPPED, because ingesting it
      // alongside the surviving chunk set would double the corpus.
      //
      // #402: EVERY accepted name+size is RESERVED synchronously, BEFORE the
      // first purge await. Until the accepted rows land in state they are
      // invisible to a concurrent drop, so a second drop of the same file
      // would be accepted and ingested as a second copy. The reservation is
      // released per upload as soon as its row lands in state (see the
      // latest-documents effect) and, as a safety net, in the finally below.
      for (const item of accepted) {
        reserveUpload(reservedUploadsRef.current, item.entry);
      }
      try {
        const ingestable: typeof accepted = [];
        const supersededIds = new Set<string>();
        // #402 (CS-001): a replacement is only announced when its purge
        // COMPLETED and the re-add was ingested. A partial purge removed some
        // old copies but ingested nothing, so it is reported by the error
        // message alone - never as a replacement.
        const replacedFiles: { entryId: string; fileName: string; removed: number }[] = [];
        for (const item of accepted) {
          let purgeOk = true;
          let purged = 0;
          for (const supersededDoc of item.supersedes) {
            // #402: wait for the superseded document's OWN terminal cleanup to
            // finish before its row is deleted. A failed upload persists its
            // error row at terminal state; without this wait that late write
            // could land AFTER the delete and put the old row back, leaving
            // the old and the replacement rows in the store.
            const inFlight = processingPromisesRef.current.get(supersededDoc.id);
            if (inFlight) {
              await inFlight;
            }
            // #402: the tombstone is filled BEFORE the purge, so a save
            // re-armed during the purge cannot re-create the row this purge
            // removes (saveDocuments is an addition-only upsert).
            supersededIdsRef.current.add(supersededDoc.id);
            const purge = await purgeSupersededDocument(supersededDoc.id);
            if (!purge.ok) {
              purgeOk = false;
              // The row stays in state, so it must stay savable: drop the
              // tombstone for it again.
              supersededIdsRef.current.delete(supersededDoc.id);
              // #402: the message says "please try again", so this upload's
              // reservation is released NOW - the user must not be told to
              // retry while the rest of the batch still holds its name+size.
              releaseUploadDoc(reservedUploadsRef.current, item.entry.id);
              // #402 (CS-001): report what ACTUALLY happened. A purge can
              // fail after an earlier stage already removed part of the
              // copy's searchable footprint, so "the previous copy was kept"
              // would be false - the removed stages are named.
              const total = item.supersedes.length;
              const removedStages: string[] = [];
              if (purge.removedVector) removedStages.push('vector');
              if (purge.removedKeyword) removedStages.push('keyword');
              const copiesNote =
                purged === 0
                  ? 'No old copy was fully removed'
                  : `Removed ${purged} of ${total} old copies`;
              const stagesNote =
                removedStages.length > 0
                  ? `, and the failed copy's ${removedStages.join(' and ')} entries were removed from the search index`
                  : '';
              showToast(
                `Could not replace "${item.file.name}": ${purge.reason ?? 'the search index could not be updated'}. ${copiesNote}${stagesNote}; its row was kept — please try again.`,
                'error'
              );
              break;
            }
            purged += 1;
            supersededIds.add(supersededDoc.id);
          }
          if (purgeOk) {
            ingestable.push(item);
            if (item.supersedes.length > 0) {
              replacedFiles.push({
                entryId: item.entry.id,
                fileName: item.file.name,
                removed: purged,
              });
            }
          }
        }

        // #402 (UUI-001): if the row that had focus is one of the superseded
        // rows, the focus would be dropped on <body> when it unmounts. Hand
        // it to the replacement row instead.
        const focusedRow = document.activeElement?.closest('[data-doc-id]');
        const focusedDocId = focusedRow?.getAttribute('data-doc-id') ?? null;
        const focusTarget =
          focusedDocId !== null && supersededIds.has(focusedDocId)
            ? ingestable.find((item) => item.supersedes.some((doc) => doc.id === focusedDocId))?.entry.id
            : undefined;

        // Cancel the armed debounced save HERE, just before the removal is
        // committed: a save armed earlier and firing during the purge would
        // carry the pre-purge snapshot — the tombstone above already keeps
        // that save from resurrecting the superseded row.
        if (accepted.some((item) => item.supersedes.length > 0) && saveTimeoutRef.current) {
          clearTimeout(saveTimeoutRef.current);
          saveTimeoutRef.current = null;
        }

        // Add new entries to state, dropping the rows they supersede so the
        // list shows ONE row per file (the re-added one). This runs even when
        // every purge failed, so the documents change re-arms the debounced
        // save that was cancelled above.
        setDocuments((prev) => [
          ...ingestable.map((a) => a.entry),
          ...prev.filter((doc) => !supersededIds.has(doc.id)),
        ]);
        // Ownership starts at accept time — before any controller exists.
        for (const { entry } of ingestable) {
          ownedIdsRef.current.add(entry.id);
        }
        if (focusTarget !== undefined) {
          setFocusAfterReplaceId(focusTarget);
        }

        // Process each accepted file
        const announcements: string[] = [];
        for (const { file, entry } of ingestable) {
          // U3 (#275): the loop iterates the LOCAL `accepted` array — deleting
          // a row from state does not stop the loop, so a row deleted while
          // queued behind an earlier file would still be indexed. Skip rows
          // whose ownership was removed before their turn starts.
          if (!ownedIdsRef.current.has(entry.id)) {
            continue;
          }
          const indexed = await processFile(file, entry.id);
          // #402 (CS-001/UUI-001): announce ONLY what actually happened - the
          // replacement completed AND the re-added file became searchable. A
          // partial purge, or a re-add that failed to index, is reported by
          // its own message and is never announced as a replacement. The
          // replacement is tied to the ACCEPTED ENTRY, not to the file name:
          // a batch may hold two files with the same name and different
          // sizes, and only one of them may have replaced a row.
          const replaced = replacedFiles.find((r) => r.entryId === entry.id);
          if (indexed && replaced) {
            announcements.push(
              `Replaced ${replaced.removed} previous cop${replaced.removed === 1 ? 'y' : 'ies'} of "${replaced.fileName}" with the re-added file.`
            );
          }
        }
        if (announcements.length > 0) {
          // #402 (UUI-001): a distinct event per announcement — two
          // replacements with the same text must both be announced.
          setReplacementNotice({
            seq: (replacementNoticeSeqRef.current += 1),
            text: announcements.join(' '),
          });
        }
      } finally {
        for (const item of accepted) {
          releaseUploadDoc(reservedUploadsRef.current, item.entry.id);
        }
      }
    },
    [
      processFile,
      electronMode,
      desktopSession,
      packClient,
      showToast,
      reservedUploadEntries,
      canApplyUploadResult,
      addUncertainUploadNames,
      removeUncertainUploadNames,
      beginTrackedUploadRequest,
      finishTrackedUploadRequest,
      refreshAfterDesktopUpload,
    ]
  );

  // Phase-6 review L5: a training pack that appears DURING a drop (a mixed
  // bulk drop installs its .zip packs first, then uploads the documents) must
  // not swap the Documents tab away mid-upload. The switch waits until every
  // in-flight drop has finished.
  const dropsInFlightRef = useRef(0);
  const deferredTrainingSwitchRef = useRef(false);
  // Latest tab, read by the (stable) pack callbacks: a pack that appears while the
  // Training packs tab is already showing needs no switch and no deferral.
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  // A MANUAL tab change (tab click or the header Upload action) supersedes a
  // pending deferred switch: the user already chose where to be, and a stale
  // deferral would later yank the tab with no announcement or focus handling
  // (the PacksPanel signal is consumed by the first Training-tab mount).
  // The PacksPanel's own pending signal is dropped in step (switchSignalResetKey).
  const [switchSignalResetKey, setSwitchSignalResetKey] = useState(0);
  const selectTab = useCallback((tab: 'documents' | 'training') => {
    deferredTrainingSwitchRef.current = false;
    setSwitchSignalResetKey((key) => key + 1);
    setActiveTab(tab);
  }, []);
  const retrySelectedUploads = useCallback(async () => {
    if (!desktopSession || clearInFlightRef.current || uploadInFlightRef.current || retryInFlight) return;
    const selected = [...selectedRetryIds]
      .map((id) => ({ id, retry: retryableUploads.get(id) }))
      .filter((item): item is { id: string; retry: RetryableUpload } => item.retry !== undefined)
      .sort((a, b) => a.retry.selectionPosition - b.retry.selectionPosition);
    if (selected.length === 0) return;
    restoreRetryFocusRef.current = retrySectionRef.current?.contains(document.activeElement) === true;
    const currentRows = [...latestDocumentsRef.current, ...documents];
    const hasReadyDuplicate = ({ id, retry }: (typeof selected)[number]) => currentRows.some(
      (doc) => doc.id !== id && doc.status === 'ready' && doc.fileName === retry.file.name
    );
    const blocked = selected.filter((item) =>
      hasReadyDuplicate(item) || uncertainUploadNamesRef.current.has(item.retry.file.name)
    );
    if (blocked.length > 0) {
      const blockedIds = new Set(blocked.map(({ id }) => id));
      for (const { id, retry } of blocked) {
        const reason = hasReadyDuplicate({ id, retry })
          ? `A successful "${retry.file.name}" already exists.`
          : `A previous upload of "${retry.file.name}" may already have been saved.`;
        setDocuments((prev) => prev.map((doc) => doc.id === id
          ? { ...doc, status: 'error', errorMessage: `${reason} Rename this failed file before adding it again.` }
          : doc));
      }
      setRetryableUploads((prev) => {
        const next = new Map(prev);
        for (const id of blockedIds) next.delete(id);
        return next;
      });
      setSelectedRetryIds((prev) => new Set([...prev].filter((id) => !blockedIds.has(id))));
    }
    const eligible = selected.filter(({ id }) => !blocked.some((item) => item.id === id));
    if (eligible.length === 0) {
      return;
    }
    uploadInFlightRef.current = true;
    setRetryInFlight(true);
    const generation = uploadGenerationRef.current;
    const priorOutcomes = new Map<string, 'committed' | 'unknown'>();
    for (const { id, retry } of eligible) {
      queuedUploadRowsRef.current.set(id, retry);
      setDocuments((prev) => prev.map((doc) => doc.id === id ? {
        ...doc,
        status: 'uploading',
        canDelete: false,
        pendingUpload: true,
        uploadSourcePath: uploadSourcePath(retry.file) ?? doc.uploadSourcePath,
        errorMessage: undefined,
      } : doc));
    }
    const batches: typeof eligible[] = [];
    let batch: typeof eligible = [];
    let bytes = 0;
    for (const item of eligible) {
      if (item.retry.file.size > MAX_BATCH_CONTENT_BYTES) {
        if (batch.length) batches.push(batch);
        batches.push([item]);
        batch = [];
        bytes = 0;
      } else {
        if (batch.length >= MAX_BATCH_FILES || bytes + item.retry.file.size > MAX_BATCH_CONTENT_BYTES) {
          batches.push(batch);
          batch = [];
          bytes = 0;
        }
        batch.push(item);
        bytes += item.retry.file.size;
      }
    }
    if (batch.length) batches.push(batch);
    try {
      for (const originalItems of batches) {
        if (uploadGenerationRef.current !== generation || clearInFlightRef.current) break;
        const items = originalItems.filter(({ id, retry }) => {
          const prior = priorOutcomes.get(retry.file.name);
          if (!prior) return true;
          const reason = prior === 'committed'
            ? `A previous retry of "${retry.file.name}" succeeded.`
            : `A previous retry of "${retry.file.name}" may already have been saved.`;
          queuedUploadRowsRef.current.delete(id);
          setDocuments((prev) => prev.map((doc) => doc.id === id
            ? { ...doc, status: 'error', errorMessage: `${reason} Rename this file before adding it again.` }
            : doc));
          setRetryableUploads((prev) => {
            const next = new Map(prev);
            next.delete(id);
            return next;
          });
          setSelectedRetryIds((prev) => new Set([...prev].filter((selectedId) => selectedId !== id)));
          return false;
        });
        if (items.length === 0) continue;
        const removeSelectedIds = (ids: ReadonlySet<string>) => setSelectedRetryIds((previous) =>
          new Set([...previous].filter((id) => !ids.has(id)))
        );
        if (items.length === 1 && items[0].retry.file.size > MAX_BATCH_CONTENT_BYTES) {
          const [{ id, retry }] = items;
          const tracked = [{ id, retry }];
          beginTrackedUploadRequest(tracked);
          try {
            const response = await desktopSession.apiClient.uploadFile(retry.file);
            if (!canApplyUploadResult(generation)) break;
            removeUncertainUploadNames([retry.file.name]);
            if (response.success) {
              priorOutcomes.set(retry.file.name, 'committed');
              setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, status: 'ready', progress: 100, chunkCount: response.chunks_added, errorMessage: undefined } : doc));
              setRetryableUploads((prev) => {
                const next = new Map(prev);
                next.delete(id);
                return next;
              });
              removeSelectedIds(new Set([id]));
              window.dispatchEvent(new CustomEvent('documents-changed'));
            } else {
              setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, status: 'error', errorMessage: response.message || 'Upload failed' } : doc));
            }
          } catch (error) {
            if (!canApplyUploadResult(generation)) break;
            const detail = error instanceof Error ? error.message : String(error);
            if (!isDefiniteHttpRejection(error)) {
              priorOutcomes.set(retry.file.name, 'unknown');
              addUncertainUploadNames([retry.file.name]);
              setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, status: 'error', errorMessage: `Upload outcome unknown: ${detail}` } : doc));
              setRetryableUploads((prev) => {
                const next = new Map(prev);
                next.delete(id);
                return next;
              });
              removeSelectedIds(new Set([id]));
            } else {
              removeUncertainUploadNames([retry.file.name]);
              setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, status: 'error', errorMessage: detail } : doc));
              setRetryableUploads((prev) => new Map(prev).set(id, retry));
            }
          } finally {
            finishTrackedUploadRequest(tracked);
            await refreshAfterDesktopUpload(generation);
          }
          continue;
        }

        const tracked = items.map(({ id, retry }) => ({ id, retry }));
        beginTrackedUploadRequest(tracked);
        try {
          const response = await desktopSession.apiClient.uploadBatch(items.map(({ retry }) => retry.file));
          if (!canApplyUploadResult(generation)) break;
          if (!isBatchUploadResponse(response, items.map(({ retry }) => retry.file))) {
            throw new Error('The server returned an incomplete upload receipt.');
          }
          removeUncertainUploadNames(items.map(({ retry }) => retry.file.name));
          const failed = new Map<string, RetryableUpload>();
          const succeeded = new Set<string>();
          items.forEach(({ id, retry }, index) => {
            const result = response.results[index];
            if (result.success) {
              priorOutcomes.set(retry.file.name, 'committed');
              setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, status: 'ready', progress: 100, chunkCount: result.chunks_added, errorMessage: undefined } : doc));
              succeeded.add(id);
            } else {
              setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, status: 'error', errorMessage: result.error || 'Upload failed' } : doc));
              failed.set(id, retry);
            }
          });
          setRetryableUploads((prev) => {
            const next = new Map(prev);
            for (const { id } of items) next.delete(id);
            for (const [id, retry] of failed) next.set(id, retry);
            return next;
          });
          removeSelectedIds(succeeded);
          if (response.successful > 0) window.dispatchEvent(new CustomEvent('documents-changed'));
        } catch (error) {
          if (!canApplyUploadResult(generation)) break;
          const detail = error instanceof Error ? error.message : String(error);
          if (isDefinitePreIngestBatchRejection(error)) {
            removeUncertainUploadNames(items.map(({ retry }) => retry.file.name));
            const rejected = new Map(items.map(({ id, retry }) => [id, retry]));
            for (const { id } of items) {
              setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, status: 'error', errorMessage: detail } : doc));
            }
            setRetryableUploads((prev) => new Map([...prev, ...rejected]));
            showToast(`Batch upload was rejected before ingestion: ${detail}`, 'error');
          } else {
            for (const { id, retry } of items) {
              priorOutcomes.set(retry.file.name, 'unknown');
              setDocuments((prev) => prev.map((doc) => doc.id === id ? { ...doc, status: 'error', errorMessage: `Upload outcome unknown: ${detail}` } : doc));
            }
            addUncertainUploadNames(items.map(({ retry }) => retry.file.name));
            setRetryableUploads((prev) => {
              const next = new Map(prev);
              for (const { id } of items) next.delete(id);
              return next;
            });
            removeSelectedIds(new Set(items.map(({ id }) => id)));
            showToast(`Upload outcome unknown: ${detail}`, 'error');
          }
        } finally {
          finishTrackedUploadRequest(tracked);
          await refreshAfterDesktopUpload(generation);
        }
      }
    } finally {
      if (!clearInFlightRef.current) {
        for (const { id } of eligible) queuedUploadRowsRef.current.delete(id);
      }
      uploadInFlightRef.current = false;
      setRetryInFlight(false);
    }
  }, [
    beginTrackedUploadRequest,
    addUncertainUploadNames,
    canApplyUploadResult,
    desktopSession,
    documents,
    finishTrackedUploadRequest,
    refreshAfterDesktopUpload,
    removeUncertainUploadNames,
    retryInFlight,
    selectedRetryIds,
    retryableUploads,
    showToast,
  ]);

  // When the last selected retry removes its panel, return focus to the
  // persistent Upload action only if focus was in the retry panel and the
  // user has not moved to another control while the request was running.
  useEffect(() => {
    if (retryInFlight || !restoreRetryFocusRef.current) return;
    const retryPanelWasRemoved = retryableUploads.size === 0;
    const active = document.activeElement;
    const focusWasLostWithPanel = active === document.body || active === document.documentElement;
    const focusStillInPanel = retrySectionRef.current?.contains(active) === true;
    restoreRetryFocusRef.current = false;
    if (retryPanelWasRemoved && (focusWasLostWithPanel || focusStillInPanel)) uploadActionRef.current?.focus();
  }, [retryInFlight, retryableUploads.size]);

  const handleTrainingPackAdded = useCallback(() => {
    if (activeTabRef.current === 'training') return;
    if (dropsInFlightRef.current > 0) {
      deferredTrainingSwitchRef.current = true;
      return;
    }
    setActiveTab('training');
  }, []);
  const handleFilesSelected = useCallback(
    async (files: File[]) => {
      dropsInFlightRef.current += 1;
      try {
        await processSelectedFiles(files);
      } finally {
        dropsInFlightRef.current -= 1;
        if (dropsInFlightRef.current === 0 && deferredTrainingSwitchRef.current) {
          deferredTrainingSwitchRef.current = false;
          setActiveTab('training');
        }
      }
    },
    [processSelectedFiles]
  );

  // Auto-dismiss the duplicate notice after a few seconds.
  useEffect(() => {
    if (!duplicateNotice) return;
    const t = setTimeout(() => setDuplicateNotice(null), 4000);
    return () => clearTimeout(t);
  }, [duplicateNotice]);

  // #402 (UUI-001): the replacement notice is transient too. The timer is
  // keyed by the SEQUENCE, so a second replacement re-arms it.
  useEffect(() => {
    if (!replacementNotice) return;
    const t = setTimeout(() => setReplacementNotice(null), 6000);
    return () => clearTimeout(t);
  }, [replacementNotice]);

  // F6 (issue #67 review): a hidden-then-reshown confirm button must never
  // stay armed — reset when there is nothing left to clear.
  useEffect(() => {
    if (documents.length === 0) setClearAllConfirming(false);
  }, [documents.length]);

  // U2: per-document indexing cancel. Aborts the AbortController armed in
  // processFile; the next throwIfCancelled() checkpoint (or the embedding batch
  // boundary) records the terminal 'Indexing cancelled' state. No-op if the
  // document isn't currently being indexed.
  const handleCancelIndexing = useCallback((docId: string) => {
    const controller = cancelControllersRef.current.get(docId);
    if (controller) {
      controller.abort();
    }
  }, []);

  // Handle document deletion.
  // F3: if the document is still being processed, await the in-flight
  // processFile first so its addBatch/save either completes (and is then
  // removed) or the delete sees the terminal state — preventing permanent
  // orphan chunks from a delete-while-processing race. processFile never
  // rejects (top-level try/catch), so this resolves even on extraction failure.
  // F13: cancel any pending debounced save so a stale snapshot can't resurrect
  // the deleted document; the state update below re-arms the debounce with the
  // post-delete list (read from the ref at fire time).
  const handleDelete = useCallback(async (docId: string, generation?: string) => {
    if (electronMode) {
      if (!desktopSession) return;
      if (!generation) {
        showToast('Update the desktop backend before deleting this document.', 'error');
        return;
      }
      const matchingEntries = latestDocumentsRef.current.filter(
        (doc) => doc.serverListed && documentEntryIdentity(doc) === docId
      );
      if (matchingEntries.length > 1) return;
      const entry = matchingEntries[0];
      if (entry?.canDelete === false && entry.serverGeneration === generation) return;
      if (entry && !entry.serverDocId) {
        const pathKey = canonicalDocumentPath(entry.id);
        const sameServerPath = latestDocumentsRef.current.filter(
          (doc) => doc.serverListed && !doc.serverDocId && canonicalDocumentPath(doc.id) === pathKey
        );
        if (!pathKey || sameServerPath.length !== 1) return;
      }
      setDeletingId(docId);
      try {
        // The confirmation supplies both the reference and the generation it selected.
        await desktopSession.apiClient.deleteDocument(docId, generation);
        desktopListingEpochRef.current += 1;
        setDocuments((previous) => previous.filter((doc) => !(
          doc.serverListed && documentEntryIdentity(doc) === docId && doc.serverGeneration === generation
        )));
        window.dispatchEvent(new CustomEvent('documents-changed'));
        try {
          await refreshDesktopDocumentListing();
          showToast('Document deleted', 'success');
        } catch (refreshError) {
          const message = refreshError instanceof Error ? refreshError.message : String(refreshError);
          showToast(`Document deleted, but the desktop library could not refresh: ${message}`, 'error');
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 409 && error.code === 'stale_generation') {
          try {
            await refreshDesktopDocumentListing();
            showToast('This document changed. Select it again before deleting.', 'error');
          } catch (refreshError) {
            console.error('Failed to refresh the changed desktop document:', refreshError);
            showToast('This document changed. Reopen Documents before deleting it.', 'error');
          }
        } else {
          console.error('Failed to delete desktop document:', error);
          showToast('Failed to delete document. Please try again.', 'error');
        }
      } finally {
        setDeletingId((current) => current === docId ? null : current);
      }
      return;
    }
    setDeletingId(docId);

    try {
      // F3: wait for in-flight processing to settle.
      const inFlight = processingPromisesRef.current.get(docId);
      if (inFlight) {
        await inFlight;
      }

      // C10: remove from the search indexes BEFORE dropping the row, and
      // fail closed — if a removal fails (or an index cannot be made ready)
      // the row stays visible so the user can retry, and no orphan chunks
      // are stranded under a deleted row.
      const purge = await withDocumentOperation(docId, async () => {
        const result = await purgeDocFromIndexes(docId);
        if (result.ok) await deleteDocumentFromStore(docId);
        return result;
      });
      if (!purge.ok) {
        const docName =
          latestDocumentsRef.current.find((doc) => doc.id === docId)?.fileName ??
          'this document';
        showToast(
          `Could not fully remove "${docName}" from the search index. Please try again.`,
          'error'
        );
        // PRR-017: the confirm button unmounted with the dialog and the
        // row's delete control may still be disabled (deletingId clears only
        // in finally) — carry the focus request as state; the effect below
        // lands it once the control is present and enabled.
        setFocusAfterDeleteId(docId);
        return;
      }

      // #402: tombstone the id before the row leaves state, so a save that
      // fires between here and the removal commits cannot re-create it
      // (saveDocuments is an addition-only upsert — the same hazard the
      // replacement path has, on the same save).
      supersededIdsRef.current.add(docId);

      // F13: cancel any armed debounced save so it cannot fire with a stale
      // snapshot that still includes this document.
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }

      // Remove from state
      setDocuments((prev) => prev.filter((doc) => doc.id !== docId));
      ownedIdsRef.current.delete(docId);
      // U3b: confirm the deletion to the user.
      showToast('Document deleted', 'success');
    } catch (error) {
      console.error('Failed to delete document:', error);
      showToast('Failed to delete document. Please try again.', 'error');
    } finally {
      setDeletingId(null);
    }
  }, [desktopSession, electronMode, refreshDesktopDocumentListing, showToast]);

  // B9 (issue #67): Electron-mode clear-all (the contract's DELETE /documents).
  // Two-step confirm because it removes EVERY document on the backend.
  const handleClearAll = useCallback(async () => {
    if (!electronMode || !desktopSession || clearInFlightRef.current) return;
    if (!clearAllConfirming) {
      setClearAllConfirming(true);
      return;
    }
    setClearAllConfirming(false);
    clearInFlightRef.current = true;
    failedClearGenerationRef.current = null;
    uploadGenerationRef.current += 1;
    try {
      try {
        await desktopSession.apiClient.clearDocuments();
      } catch (error) {
        failedClearGenerationRef.current = uploadGenerationRef.current;
        const message = error instanceof Error ? error.message : String(error);
        const activeRows = new Map(activeUploadRowsRef.current);
        const queuedRows = new Map(queuedUploadRowsRef.current);
        const activeNames = new Set([...activeRows.values()].map(({ file }) => file.name));
        const activeIds = new Set(activeRows.keys());
        const queuedIds = new Set(queuedRows.keys());
        addUncertainUploadNames(activeNames);
        setDocuments((previous) => previous.map((doc) => {
          if (doc.status !== 'uploading') return doc;
          if (activeIds.has(doc.id)) {
            return { ...doc, status: 'error', errorMessage: 'Upload outcome unknown after clear failed while the request was in flight.' };
          }
          if (queuedIds.has(doc.id)) {
            return { ...doc, status: 'error', errorMessage: 'Upload was not sent because clear-all interrupted it. Select it to retry.' };
          }
          return doc;
        }));
        if (queuedRows.size > 0) {
          setRetryableUploads((previous) => new Map([...previous, ...queuedRows]));
          setSelectedRetryIds((previous) => new Set([...previous, ...queuedIds]));
          queuedUploadRowsRef.current.clear();
        }
        showToast(`Failed to clear documents: ${message}`, 'error');
        return;
      }

      // DELETE is confirmed. Reset the visible library and retry state now,
      // even if the follow-up listing request later fails.
      failedClearGenerationRef.current = null;
      confirmedClearGenerationRef.current = uploadGenerationRef.current;
      desktopListingEpochRef.current += 1;
      queuedUploadRowsRef.current.clear();
      activeUploadRowsRef.current.clear();
      setRetryableUploads(new Map());
      setSelectedRetryIds(new Set());
      clearUncertainUploadNames();
      setDocuments([]);
      window.dispatchEvent(new CustomEvent('documents-changed'));
      try {
        await refreshDesktopDocumentListing();
        showToast('All documents cleared from the desktop library', 'success');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        showToast(`Documents were cleared, but the desktop library could not refresh: ${message}`, 'error');
      }
    } finally {
      clearInFlightRef.current = false;
    }
  }, [
    addUncertainUploadNames,
    clearAllConfirming,
    clearUncertainUploadNames,
    desktopSession,
    electronMode,
    refreshDesktopDocumentListing,
    showToast,
  ]);

  // Count supported documents
  const supportedCount = documents.filter((doc) =>
    SUPPORTED_EXTENSIONS.includes(doc.fileType)
  ).length;

  if (isLoading) {
    return (
      <div className="app-page">
        <PageHeader title="Documents" description={DOCUMENTS_DESCRIPTION} />
        <div className="app-docs__loading" role="status" aria-busy="true" aria-label="Loading documents">
          <Skeleton height={60} />
          <Skeleton height={60} />
          <Skeleton height={60} />
        </div>
      </div>
    );
  }

  // "Documents" tab body: the knowledge-packs panel (it also owns the training
  // rows, portaled into the other tab), the dropzone and the document table.
  const documentsBody = (
    <>
      {/* Knowledge Packs panel — both apps (C7 issue #74; browser parity
          ADR-0012): the same panel over the PackClient seam. Mounted above
          the document drop zone. */}
      {packClient !== null && <div className="app-docs__panel-fixed" ref={setKnowledgePacksSlot} />}

      {/* Drop zone */}
      <div className="app-docs__panel-fixed">
        <DropZone
          onFilesSelected={handleFilesSelected}
          accept={[...SUPPORTED_EXTENSIONS, '.zip'].join(',')}
          openPickerRef={openDocumentPickerRef}
          onFilesRejected={async (rejectedFiles) => {
            // U7a: surface skipped filenames so the user knows files were
            // discarded (previously DropZone filtered silently). Pack zips
            // are accepted (and installed) in both apps, so they never land
            // here.
            const unsupportedNames = rejectedFiles.map((file) => file.name);
            if (unsupportedNames.length > 0) {
              const preview = unsupportedNames.slice(0, 3).join(', ');
              const extra = unsupportedNames.length > 3 ? ` and ${unsupportedNames.length - 3} more` : '';
              showToast(`Unsupported file type: ${preview}${extra}`, 'error');
            }
          }}
        />
      </div>

      {/* Document table: its own scroll region (the list virtualizes against it). */}
      <div className="app-docs__list-region">
        {electronMode && retryableUploads.size > 0 && (
          <section aria-label="Failed batch uploads" className="app-docs__retry" ref={retrySectionRef}>
            <fieldset aria-disabled={retryInFlight || undefined}>
              <legend>Some files failed to upload. Select the files to retry.</legend>
              {[...retryableUploads.entries()]
                .sort((a, b) => a[1].selectionPosition - b[1].selectionPosition)
                .map(([id, retry]) => (
                  <label key={id}>
                    <input
                      type="checkbox"
                      checked={selectedRetryIds.has(id)}
                      onChange={(event) => {
                        if (retryInFlight) return;
                        setSelectedRetryIds((previous) => {
                          const next = new Set(previous);
                          if (event.target.checked) next.add(id);
                          else next.delete(id);
                          return next;
                        });
                      }}
                    />
                    <span>{retry.file.name}</span>
                    <span className="ui-visually-hidden"> (failed upload {retry.selectionPosition})</span>
                  </label>
                ))}
              <Button
                onClick={() => void retrySelectedUploads()}
                aria-disabled={retryInFlight || selectedRetryIds.size === 0}
              >
                {retryInFlight ? 'Retrying selected files…' : 'Retry selected files'}
              </Button>
            </fieldset>
          </section>
        )}
        <DocumentList
          documents={documents}
          onDelete={handleDelete}
          deletingId={deletingId}
          onCancelIndexing={electronMode ? undefined : handleCancelIndexing}
        />
      </div>
    </>
  );

  return (
    <div className="app-page">
      {/* Header (Lumen phases 3 and 6): title, the document count, the
          Electron-only two-step Clear all, and Upload (opens the dropzone's own
          file input, so there is still exactly one document file input). */}
      <PageHeader
        title="Documents"
        description={DOCUMENTS_DESCRIPTION}
        actions={
          <>
            {supportedCount > 0 && (
              <Badge>
                {supportedCount} document{supportedCount !== 1 ? 's' : ''}
              </Badge>
            )}
            {electronMode && documents.length > 0 && (
              <Button
                size="sm"
                variant={clearAllConfirming ? 'danger' : 'secondary'}
                onClick={handleClearAll}
                aria-label={clearAllConfirming ? 'Confirm clear all documents' : 'Clear all documents'}
              >
                {clearAllConfirming ? 'Click again to clear ALL documents' : 'Clear all'}
              </Button>
            )}
            <Button
              ref={uploadActionRef}
              size="sm"
              variant="primary"
              onClick={() => {
                const open = openDocumentPickerRef.current;
                if (activeTab === 'documents' && open !== null) {
                  // The user is choosing files right now: that supersedes a pending deferred
                  // Training-tab switch (selectTab clears it). Otherwise the finishing drop
                  // would switch tabs while the OS file dialog is open and unmount this
                  // very file input (the Tabs render only the active panel).
                  selectTab('documents');
                  open();
                  return;
                }
                pendingUploadRef.current = true;
                selectTab('documents');
              }}
            >
              <Icon name="upload" size={16} />
              Upload
            </Button>
          </>
        }
      />
      <div className="app-docs">
        {/* F9: one-time re-index notice after an embedding-model upgrade. */}
        {showReindexNotice && (
          <Banner
            tone="info"
            className="app-docs__fixed"
            action={<IconButton icon="x" size="sm" aria-label="Dismiss notice" onClick={dismissReindexNotice} />}
          >
            The search index was upgraded. Re-add your documents to rebuild the index and restore full retrieval quality.
          </Banner>
        )}

        {repairState.status === 'running' && repairState.work && (
          <Banner tone="info" className="app-docs__fixed">
            Restoring search for {repairState.work.docId}: {repairState.work.done}/{repairState.work.total} chunks ({repairState.progress}%).
          </Banner>
        )}
        {repairState.status === 'failed' && repairState.error && (
          <Banner
            tone="danger"
            className="app-docs__fixed"
            action={<Button size="sm" onClick={() => void retryUserDocReembed()}>Retry</Button>}
          >
            User document search repair failed: {repairState.error}
          </Banner>
        )}

        {/* F5: transient duplicate-upload notice. */}
        {duplicateNotice && (
          <Banner tone="info" className="app-docs__fixed">
            {duplicateNotice}
          </Banner>
        )}

        {/* #402 (UUI-001): the replacement announcement — a role="status" live
            region, so assistive tech hears that the old copy was replaced. The
            KEY is the sequence: two successive replacements can carry the
            same text, and a live region only announces a CHANGE — remounting
            the banner makes each announcement its own event. */}
        {replacementNotice && (
          <Banner
            key={replacementNotice.seq}
            tone="info"
            live={false}
            className="app-docs__fixed"
          >
            <LateFilledStatus>{replacementNotice.text}</LateFilledStatus>
          </Banner>
        )}

        {packClient !== null ? (
          <Tabs
            label="Library sections"
            className="app-docs__tabs"
            value={activeTab}
            onChange={(id) => selectTab(id === 'training' ? 'training' : 'documents')}
            items={[
              { id: 'documents', label: 'Documents', panel: documentsBody },
              {
                id: 'training',
                label: 'Training packs',
                // PacksPanel portals the training-class rows in here.
                panel: <div className="app-docs__training" ref={setTrainingPacksSlot} />,
              },
            ]}
          />
        ) : (
          <div className="app-docs__single">{documentsBody}</div>
        )}

        {/* The pack owner: always mounted (after the tabs, so the DropZone's
            input stays the first file input in DOM order). In place it renders
            only the hidden pack-install-input; its sections portal into the
            mounted tab slot. */}
        {packClient !== null && (
          <PacksPanel
            client={packClient}
            slots={{ knowledge: knowledgePacksSlot, training: trainingPacksSlot }}
            // A training pack that appears (installed here, by the dropzone, or
            // elsewhere in this tab) is shown where it lives.
            onTrainingPackAdded={handleTrainingPackAdded}
            switchSignalResetKey={switchSignalResetKey}
            refreshToken={packsRefreshToken}
          />
        )}
      </div>
    </div>
  );
}
