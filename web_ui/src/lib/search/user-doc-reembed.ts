import type { DocumentEntry } from '../../types/document';
import type { EmbeddingEntry, EmbeddingVector } from '../../types/embedding';
import { loadDocumentsOrThrow } from '../storage/document-store';
import { withDocumentOperation } from '../storage/document-operation-lock';
import { getKeywordIndex } from './keyword-index';
import { getVectorIndex } from './vector-index';

export interface UserDocReembedDeps {
  /** The embedding model's readiness gate, injected by the owner. */
  ensureEmbeddingReady: () => Promise<boolean>;
}
export interface UserDocReembedProgress {
  done: number;
  total: number;
  docId: string;
}
export interface UserDocReembedState {
  status: 'idle' | 'running' | 'failed' | 'complete';
  progress: number;
  message: string | null;
  error: string | null;
  work: UserDocReembedProgress | null;
}
type Listener = (state: UserDocReembedState) => void;
const state: UserDocReembedState = { status: 'idle', progress: 0, message: null, error: null, work: null };
const listeners = new Set<Listener>();
let deps: UserDocReembedDeps | null = null;
let inFlight: Promise<void> | null = null;
let inFlightGeneration: number | null = null;
let rerunRequested = false;
let authorityUnsub: (() => void) | null = null;
let readyEventHandler: ((event: Event) => void) | null = null;
let generation = 0;

function publish(next: Partial<UserDocReembedState>): void {
  Object.assign(state, next);
  for (const listener of listeners) listener({ ...state });
}

// Bound each request against the embedding worker's deadline.
const REPAIR_EMBED_BATCH_SIZE = 8;

async function runPass(runGeneration: number): Promise<void> {
  const current = () => runGeneration === generation && deps !== null;
  const vector = getVectorIndex();
  const keyword = getKeywordIndex();
  await Promise.all([vector.initialize(), keyword.initialize()]);
  if (runGeneration !== generation || !vector.isReady() || !keyword.isReady() || !vector.isMappingAuthoritative()) return;
  const vectorGeneration = vector.getLifecycleGeneration();
  const ownsVector = () => vector.getLifecycleGeneration() === vectorGeneration;
  const requireVector = () => {
    if (!ownsVector()) {
      throw new Error('Search index restarted during repair. Retry restoring document search.');
    }
  };

  const storedDocs: DocumentEntry[] = await loadDocumentsOrThrow();
  if (!current()) return;
  requireVector();
  const storedIds = new Set(storedDocs.filter((doc) => doc.status === 'ready').map((doc) => doc.id));
  const userChunks = keyword.findChunks(
    (chunk) => !chunk.packId && chunk.docId !== undefined && storedIds.has(chunk.docId),
    keyword.size(),
  );
  const chunksByDocument = new Map<string, typeof userChunks>();
  for (const chunk of userChunks) {
    if (chunk.docId === undefined) continue;
    const chunks = chunksByDocument.get(chunk.docId) ?? [];
    chunks.push(chunk);
    chunksByDocument.set(chunk.docId, chunks);
  }
  const candidates = [...chunksByDocument].flatMap(([docId, chunks]) => {
    const chunkIndexes = new Set(chunks.map((chunk) => chunk.chunkIndex));
    const entries = vector.docEntries(docId);
    // R1: the repair replaces the vectors of the chunks the KEYWORD INDEX
    // holds, because those are the only ones it can re-create. An entry
    // that covers a chunk the keyword index does NOT hold is left alone:
    // it belongs to a concurrent writer, and the repair has no text for
    // that chunk, so it could never put the vector back.
    const replaced = entries.filter((entry) => chunkIndexes.has(entry.chunkIndex));
    const covered = new Set(replaced.map((entry) => entry.chunkIndex));
    // A document needs repair when one of ITS chunks has no vector. The
    // test is COVERAGE and not the entry COUNT: a concurrent writer's
    // extra entry must not make the document look like it needs repair
    // again, or every pass would re-embed it for ever.
    if (chunks.every((chunk) => covered.has(chunk.chunkIndex))) return [];
    return [{ docId, chunks, chunkIndexes }];
  });
  if (candidates.length === 0) {
    if (storedIds.size > 0 && userChunks.length === 0) {
      // Fail-closed positive evidence before publishing `complete` on zero
      // candidates: chunkCount is OPTIONAL on the persisted row, so an
      // absent count is UNKNOWN evidence, not evidence of an empty
      // document - only an explicit zero count may complete with no
      // keyword chunks. Any non-zero count with no keyword chunks means
      // the index lost data it is known to hold.
      const readyDocs = storedDocs.filter((doc) => doc.status === 'ready');
      const unknownChunkCount = readyDocs.some((doc) => doc.chunkCount === undefined);
      const nonZeroChunkCount = readyDocs.some((doc) => (doc.chunkCount ?? 0) > 0);
      if (unknownChunkCount || nonZeroChunkCount) {
        throw new Error(unknownChunkCount && !nonZeroChunkCount
          ? 'Stored documents report no reliable chunk count and the keyword index reported no chunks; the repair cannot prove the corpus is empty. Retry or reopen the app.'
          : 'Keyword index reported no chunks although stored documents exist; the index may be unreadable. Retry or reopen the app.');
      }
    }
    publish({ status: 'complete', progress: 0, message: null, error: null, work: null });
    return;
  }
  if (typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function') {
    throw new Error('Automatic search repair requires cross-tab browser locks. Reopen this app in a browser that supports Web Locks, then retry.');
  }
  publish({ status: 'running', progress: 0, message: null, error: null, work: null });
  if (deps === null || !(await deps.ensureEmbeddingReady())) {
    if (!current()) return;
    requireVector();
    throw new Error('Could not initialize the embedding search model. User document vectors were not restored.');
  }
  if (!current()) return;
  requireVector();
  const embeddingService = (await import('../embeddings/embedding-service')).getEmbeddingService();
  if (!current()) return;
  requireVector();
  const candidateCount = candidates.length;
  const totalChunks = candidates.reduce((sum, candidate) => sum + candidate.chunks.length, 0);
  let completedChunks = 0;
  for (let candidateIndex = 0; candidateIndex < candidateCount; candidateIndex += 1) {
    const { docId, chunks, chunkIndexes } = candidates[candidateIndex];
    publish({ status: 'running', progress: Math.round((completedChunks / totalChunks) * 100), message: `Restoring search vectors for ${docId}`, error: null, work: { done: completedChunks, total: totalChunks, docId } });
    const vectors: EmbeddingVector[] = [];
    for (let offset = 0; offset < chunks.length; offset += REPAIR_EMBED_BATCH_SIZE) {
      const batch = chunks.slice(offset, offset + REPAIR_EMBED_BATCH_SIZE);
      const encoded = await embeddingService.encodeBatch(batch.map((chunk) => chunk.text ?? ''), (done: number) => {
        if (!current() || !ownsVector()) return;
        const cumulativeDone = completedChunks + offset + Math.min(done, batch.length);
        const percentage = Math.round((cumulativeDone / totalChunks) * 100);
        publish({ status: 'running', progress: Math.max(state.progress, percentage), message: `Restoring search vectors for ${docId}`, error: null, work: { done: cumulativeDone, total: totalChunks, docId } });
      });
      if (!current()) return;
      requireVector();
      if (encoded.length !== batch.length) throw new Error('Incomplete embedding batch during vector repair.');
      vectors.push(...encoded);
    }
    completedChunks += chunks.length;
    if (runGeneration !== generation) return;
    requireVector();
    // Re-check both the durable row and authority immediately before any write:
    // a remote deletion or refresh during embedding must not resurrect stale data.
    await withDocumentOperation(docId, () => vector.withStableMapping(async (save) => {
      if (!current() || !ownsVector()) return;
      const latestDocs = await loadDocumentsOrThrow();
      if (!current() || !ownsVector()) return;
      if (!vector.isMappingAuthoritative()) {
        throw new Error('Mapping authority changed during vector repair.');
      }
      if (!latestDocs.some((doc) => doc.id === docId && doc.status === 'ready')) return;
      const entries: EmbeddingEntry[] = chunks.map((chunk, index) => ({
        docId,
        chunkIndex: chunk.chunkIndex,
        vector: vectors[index],
        text: chunk.text,
        source: chunk.source,
        page: chunk.page,
      }));
      let insertedIds: string[] = [];
      let staleEntries: EmbeddingEntry[] = [];
      try {
        if (!vector.isMappingAuthoritative()) {
          throw new Error('Mapping authority changed during vector repair.');
        }
        const latestBeforeRemoval = await loadDocumentsOrThrow();
        if (!latestBeforeRemoval.some((doc) => doc.id === docId && doc.status === 'ready') || !current() || !ownsVector()) return;
        if (!vector.isMappingAuthoritative()) {
          throw new Error('Mapping authority changed during vector repair.');
        }
        // Resolve IDs under both locks. A merge during embedding can move
        // these chunks to other numeric IDs and reassign their former IDs.
        const stale = vector.docEntrySnapshots(docId)
          .filter((snapshot) => chunkIndexes.has(snapshot.entry.chunkIndex));
        const staleIds = stale.map((snapshot) => snapshot.id);
        staleEntries = stale.map((snapshot) => snapshot.entry);
        // Remove EXACTLY the entries that cover the chunks this repair
        // re-embeds (R1): a document-wide removal would also delete a
        // concurrent writer's vector for a chunk this document does NOT
        // have - and the repair has no text for that chunk, so it could
        // never put that vector back.
        if (staleIds.length > 0) {
          await vector.removeEntriesByIds(staleIds, docId);
          if (!current() || !ownsVector()) return;
          if (!vector.isMappingAuthoritative()) {
            throw new Error('Mapping authority changed during vector repair.');
          }
        }
        insertedIds = await vector.addBatch(entries);
        if (!vector.isMappingAuthoritative()) {
          throw new Error('Mapping authority changed during vector repair.');
        }
        const beforeSaveDocs = await loadDocumentsOrThrow();
        if (!vector.isMappingAuthoritative()) {
          throw new Error('Mapping authority changed during vector repair.');
        }
        if (!current() || !ownsVector() || !beforeSaveDocs.some((doc) => doc.id === docId && doc.status === 'ready')) {
          if (ownsVector() && insertedIds.length > 0) await vector.removeEntriesByIds(insertedIds, docId);
          insertedIds = [];
          return;
        }
        // The COMPLETENESS of the re-embedded set (the approved algorithm's
        // success assertion), in the FOUR directions that matter:
        //
        //   1. one vector was embedded per chunk;
        //   2. every embedded vector is STILL LIVE - the insertions were
        //      not lost (the old count-based assertion caught this too);
        //   3. every chunk of the document is covered by a live entry - the
        //      re-embedded set really is complete (this is what the old
        //      count-based assertion expressed, per chunk rather than as a
        //      total, so a concurrent writer's extra entry cannot fail it);
        //   4. the removal removed what it set out to remove - no live
        //      entry is one of the removed ids, UNLESS it is one of THIS
        //      repair's own insertions. The shipped native does NOT hand
        //      back a freed slot (its ids come from its own cursor and
        //      continue upward), so that exclusion is a TOLERANCE for an
        //      allocator that does, not a production case.
        //
        // A concurrent writer's entry that lands after the removal is an
        // ARRIVAL: it is neither embedded nor removed, and constraining it
        // would fail a correct repair and roll back its work.
        const live = vector.docEntries(docId);
        const liveIds = new Set(live.map((entry) => entry.id));
        const inserted = new Set(insertedIds);
        const covered = new Set(
          live.filter((entry) => chunkIndexes.has(entry.chunkIndex)).map((entry) => entry.chunkIndex),
        );
        const missingChunk = chunks.find((chunk) => !covered.has(chunk.chunkIndex));
        const leftover = staleIds.some((id) => liveIds.has(id) && !inserted.has(id));
        const insertedLost = insertedIds.some((id) => !liveIds.has(id));
        if (insertedIds.length !== chunks.length || missingChunk !== undefined || leftover || insertedLost) {
          throw new Error(
            `Incomplete vector repair for ${docId}: expected ${chunks.length}, inserted ${insertedIds.length}, live ${live.length}`
            + ` | missingChunk=${missingChunk === undefined ? 'none' : missingChunk.chunkIndex}`
            + ` leftover=${leftover} insertedLost=${insertedLost}`,
          );
        }
        await save();
      } catch (error) {
        // Restore the captured stale coverage for EVERY failed post-removal
        // replacement - an addBatch throw, a completeness throw, a rejected
        // save, or an authority loss (the adjudicated Shape 2: on any such
        // failure the doc's old vectors are gone from the live index, so
        // they are re-added best-effort before rethrowing). ROLL THE
        // REPAIR'S OWN INSERTIONS BACK FIRST: the real addBatch preflights
        // capacity ("Index is full"), so on a near-full index the
        // replacement occupies the very capacity the stale entries need -
        // a restore attempted before the rollback would be rejected, the
        // rollback would then delete the replacement, and NEITHER coverage
        // would survive. Both legs are best-effort: a failure on either is
        // logged and never masks the original error, a failed rollback still
        // leaves the restore worth attempting (over-coverage beats
        // under-coverage - the next successful pass reconciles), and each
        // leg re-checks the generation (ownsVector) so a lifecycle change
        // mid-catch never writes into a dead generation.
        if (ownsVector() && insertedIds.length > 0) {
          try {
            await vector.removeEntriesByIds(insertedIds, docId);
          } catch (rollbackError) {
            console.error(`Failed to roll back repair insertions for ${docId}:`, rollbackError);
          }
        }
        if (ownsVector() && staleEntries.length > 0) {
          try {
            await vector.addBatch(staleEntries);
          } catch (restoreError) {
            console.error(`Failed to restore stale vectors for ${docId}:`, restoreError);
          }
        }
        throw error;
      }
    }), true);
    if (!current()) return;
    requireVector();
  }
  if (current()) publish({ status: 'complete', progress: candidateCount > 0 ? 100 : 0, message: null, error: null, work: null });
}

function requestPass(authorityRecovery = false): Promise<void> {
  if (inFlight !== null) {
    if (inFlightGeneration !== generation || authorityRecovery) rerunRequested = true;
    return inFlight;
  }
  const runGeneration = generation;
  const run = (async () => {
    do {
      rerunRequested = false;
      try {
        await runPass(runGeneration);
        // A successful pass handles any authority notification that arrived
        // while it was running; only failures need the queued recovery pass.
        if (state.status === 'complete') rerunRequested = false;
      } catch (error) {
        if (runGeneration !== generation) return;
        publish({
          status: 'failed', progress: 0, message: null, work: null,
          error: error instanceof Error ? error.message : String(error),
        });
        if (!(rerunRequested && deps !== null)) return;
      }
    } while (rerunRequested && runGeneration === generation);
  })().finally(() => {
    if (inFlight === run) {
      inFlight = null;
      inFlightGeneration = null;
      if (rerunRequested && deps !== null && runGeneration !== generation) {
        rerunRequested = false;
        void requestPass();
      }
    }
  });
  inFlight = run;
  inFlightGeneration = runGeneration;
  return run;
}

export function registerUserDocReembedBoot(nextDeps: UserDocReembedDeps): void {
  deps = nextDeps;
  generation += 1;
  authorityUnsub?.();
  const vector = getVectorIndex();
  let subscribing = true;
  authorityUnsub = vector.onMappingAuthority((authoritative) => {
    if (!subscribing && authoritative) void requestPass(true);
  });
  subscribing = false;
  if (typeof window !== 'undefined') {
    if (readyEventHandler !== null) window.removeEventListener('embedding-service-ready', readyEventHandler);
    readyEventHandler = (event: Event) => {
      if ((event as CustomEvent<{ ready?: boolean }>).detail?.ready === true && state.status === 'failed') {
        void requestPass();
      }
    };
    window.addEventListener('embedding-service-ready', readyEventHandler);
  }
  void requestPass();
}

export function retryUserDocReembed(): Promise<void> {
  if (state.status !== 'failed') return Promise.resolve();
  return requestPass();
}
export function getUserDocReembedState(): UserDocReembedState { return { ...state }; }
export function subscribeUserDocReembed(listener: Listener): () => void {
  listeners.add(listener);
  listener({ ...state });
  return () => listeners.delete(listener);
}

/** Test/application lifecycle guard for module-scoped repair subscriptions. */
export function isUserDocReembedBootRegistered(): boolean {
  return deps !== null;
}
export function disposeUserDocReembedBoot(): void {
  generation += 1;
  authorityUnsub?.();
  authorityUnsub = null;
  if (typeof window !== 'undefined' && readyEventHandler !== null) {
    window.removeEventListener('embedding-service-ready', readyEventHandler);
  }
  readyEventHandler = null;
  deps = null;
  rerunRequested = false;
  publish({ status: 'idle', progress: 0, message: null, error: null, work: null });
}
