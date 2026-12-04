import type { DocumentEntry } from '../../types/document';
import type { EmbeddingEntry } from '../../types/embedding';
import { loadDocuments } from '../storage/document-store';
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
let rerunRequested = false;
let authorityUnsub: (() => void) | null = null;
let readyEventHandler: ((event: Event) => void) | null = null;
let generation = 0;

function publish(next: Partial<UserDocReembedState>): void {
  Object.assign(state, next);
  for (const listener of listeners) listener({ ...state });
}

function chunksForDocument(docId: string): ReturnType<ReturnType<typeof getKeywordIndex>['findChunks']> {
  const keyword = getKeywordIndex();
  let limit = 10;
  for (;;) {
    const page = keyword.findChunks((meta) => meta.docId === docId, limit);
    if (page.length < limit) return page;
    limit *= 2;
  }
}

async function runPass(runGeneration: number): Promise<void> {
  const vector = getVectorIndex();
  const keyword = getKeywordIndex();
  await Promise.all([vector.initialize(), keyword.initialize()]);
  if (runGeneration !== generation || !vector.isReady() || !keyword.isReady() || !vector.isMappingAuthoritative()) return;

  const allChunks = keyword.findChunks(() => true, keyword.size());
  const docIds = [...new Set(allChunks.filter((chunk) => !chunk.packId && chunk.docId !== undefined).map((chunk) => chunk.docId))];
  const storedDocs: DocumentEntry[] = await loadDocuments();
  const storedIds = new Set(storedDocs.map((doc) => doc.id));
  const candidates = docIds.flatMap((docId) => {
    if (!storedIds.has(docId)) return [];
    const chunks = chunksForDocument(docId).filter((chunk) => !chunk.packId);
    if (chunks.length === 0 || vector.docEntryCount(docId) === chunks.length) return [];
    // R1: the entries this repair replaces are the ones it SEES now, so
    // they are snapshotted now. An entry a concurrent writer adds for the
    // same document AFTER this point is not in the snapshot, and the
    // replacement below leaves it alone.
    return [{ docId, chunks, staleIds: vector.docEntryIds(docId) }];
  });
  if (candidates.length === 0) {
    publish({ status: 'complete', progress: 0, message: null, error: null, work: null });
    return;
  }
  publish({ status: 'running', progress: 0, message: null, error: null, work: null });
  if (deps === null || !(await deps.ensureEmbeddingReady())) {
    throw new Error('Could not initialize the embedding search model. User document vectors were not restored.');
  }
  const embeddingService = (await import('../embeddings/embedding-service')).getEmbeddingService();
  const candidateCount = candidates.length;
  const totalChunks = candidates.reduce((sum, candidate) => sum + candidate.chunks.length, 0);
  let completedChunks = 0;
  for (let candidateIndex = 0; candidateIndex < candidateCount; candidateIndex += 1) {
    const { docId, chunks, staleIds } = candidates[candidateIndex];
    publish({ status: 'running', progress: Math.round((completedChunks / totalChunks) * 100), message: `Restoring search vectors for ${docId}`, error: null, work: { done: completedChunks, total: totalChunks, docId } });
    const vectors = await embeddingService.encodeBatch(chunks.map((chunk) => chunk.text ?? ''), (done: number) => {
      const cumulativeDone = completedChunks + done;
      const percentage = Math.round((cumulativeDone / totalChunks) * 100);
      publish({ status: 'running', progress: Math.max(state.progress, percentage), message: `Restoring search vectors for ${docId}`, error: null, work: { done: cumulativeDone, total: totalChunks, docId } });
    });
    completedChunks += chunks.length;
    if (runGeneration !== generation) return;
    // Re-check both the durable row and authority immediately before any write:
    // a remote deletion or refresh during embedding must not resurrect stale data.
    const latestDocs = await loadDocuments();
    if (!latestDocs.some((doc) => doc.id === docId) || !vector.isMappingAuthoritative()) continue;
    const entries: EmbeddingEntry[] = chunks.map((chunk, index) => ({
      docId,
      chunkIndex: chunk.chunkIndex,
      vector: vectors[index],
      text: chunk.text,
      source: chunk.source,
      page: chunk.page,
    }));
    let insertedIds: string[] = [];
    try {
      if (!vector.isMappingAuthoritative() || !(await loadDocuments()).some((doc) => doc.id === docId)) continue;
      // Remove EXACTLY the entries snapshotted at the candidate selection
      // (R1): a document-wide removal would also delete a concurrent
      // writer's vector for this document, which arrived after the
      // snapshot and is not this repair's to remove.
      if (staleIds.length > 0) {
        await vector.removeEntriesByIds(staleIds);
        if (!vector.isMappingAuthoritative()) {
          publish({ status: 'failed', progress: 0, message: null, error: 'Mapping authority changed during vector repair.', work: null });
          return;
        }
      }
      // The entries that survived the removal are NOT this repair's: they
      // belong to a concurrent writer for the same document, and the repair
      // leaves them alone (R1). They are captured by ID so the completeness
      // assertion below compares sets, not counts, and a writer that lands
      // mid-window cannot make the check fail on a count alone.
      const preservedIds = vector.docEntryIds(docId);
      insertedIds = await vector.addBatch(entries);
      const beforeSaveDocs = await loadDocuments();
      if (!beforeSaveDocs.some((doc) => doc.id === docId) || !vector.isMappingAuthoritative()) {
        if (insertedIds.length > 0) await vector.removeEntriesByIds(insertedIds);
        insertedIds = [];
        continue;
      }
      // The COMPLETENESS of the re-embedded set (the approved algorithm's
      // success assertion), EXACT and set-based: the repair inserted one
      // vector per chunk, and the document's live entries are exactly its
      // own insertions plus the concurrent writer's preserved entries. Any
      // other live entry is leftover state the repair does not account for,
      // and fails the pass as before.
      const inserted = new Set(insertedIds);
      const liveIds = vector.docEntryIds(docId);
      const foreignIds = liveIds.filter((id) => !inserted.has(id));
      const preserved = new Set(preservedIds);
      if (
        insertedIds.length !== chunks.length
        || foreignIds.length !== preserved.size
        || foreignIds.some((id) => !preserved.has(id))
      ) {
        throw new Error(`Incomplete vector repair for ${docId}: expected ${chunks.length}, inserted ${insertedIds.length}, live ${liveIds.length}`);
      }
      await vector.save();
    } catch (error) {
      if (insertedIds.length > 0) await vector.removeEntriesByIds(insertedIds);
      throw error;
    }
  }
  publish({ status: 'complete', progress: candidateCount > 0 ? 100 : 0, message: null, error: null, work: null });
}

function requestPass(): Promise<void> {
  if (inFlight !== null) {
    rerunRequested = true;
    return inFlight;
  }
  const runGeneration = generation;
  const run = (async () => {
    do {
      rerunRequested = false;
      try {
        await runPass(runGeneration);
      } catch (error) {
        publish({
          status: 'failed', progress: 0, message: null, work: null,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    } while (rerunRequested && runGeneration === generation);
  })().finally(() => {
    if (inFlight === run) inFlight = null;
  });
  inFlight = run;
  return run;
}

export function registerUserDocReembedBoot(nextDeps: UserDocReembedDeps): void {
  deps = nextDeps;
  generation += 1;
  authorityUnsub?.();
  const vector = getVectorIndex();
  authorityUnsub = vector.onMappingAuthority((authoritative) => {
    if (authoritative) void requestPass();
  });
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
  inFlight = null;
  publish({ status: 'idle', progress: 0, message: null, error: null, work: null });
}
