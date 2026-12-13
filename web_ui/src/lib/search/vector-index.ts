/**
 * HNSW Vector Index using EdgeVec (Rust/WASM) with IndexedDB persistence.
 * Provides efficient approximate k-NN search for 768-dimensional embeddings
 * (snowflake-arctic-embed-m-v1.5; was 384-dim bge-small-en-v1.5 pre-R9).
 * Designed for offline-first browser usage on 12th-gen i5 / 16GB RAM.
 */

import type { EmbeddingEntry, EmbeddingVector } from '../../types/embedding';
import type { SearchResult, VectorIndexConfig, VectorSearchOptions } from '../../types/search';
import initWasm, { EdgeVec, EdgeVecConfig } from 'edgevec';
import { getStorageDbNames } from '../storage/profile';
import { withStoreLock } from '../storage/cross-tab';
import { createStoreChannel } from '../storage/cross-tab-channel';
import { REINDEX_FLAG_KEY } from '../storage/persisted-keys';

/**
 * F1: the per-store IndexedDB names now derive from the stable localStorage
 * profile prefix (see ../storage/profile) instead of a per-session
 * sessionStorage UUID, so the vector index persists across browser restarts and
 * is shared across tabs.
 */
const DB_NAMES = getStorageDbNames();
const DB_NAME = DB_NAMES.vectorMapping;
const INDEX_NAME = DB_NAMES.vector;

/**
 * Change announcements (#270): successful saves notify other tabs, and this
 * store SUBSCRIBES too — a remote save refreshes this tab's live
 * mapping/snapshot state from the persisted corpus whenever this tab has no
 * unsaved local ops (a refresh would otherwise wipe the metadata those ops
 * live in; the next save merges them anyway). Merge correctness never
 * depends on delivery - every merge-save re-reads the persisted baseline
 * under the store lock.
 */
const changeChannel = createStoreChannel(`${DB_NAME}-changes`);

function postChange(): void {
  changeChannel.postChange();
}

/** Free an EdgeVec instance via Symbol.dispose or free() (PRR-012). */
function disposeEdgeVec(instance: EdgeVec): void {
  if (typeof instance[Symbol.dispose] === 'function') {
    instance[Symbol.dispose]();
  } else if (typeof instance.free === 'function') {
    instance.free();
  }
}

/**
 * #402: how the current mapping came to be populated.
 *  - 'loaded'            the persisted snapshot AND its mapping read cleanly.
 *  - 'fresh-empty'       there is no persisted corpus (first boot).
 *  - 'version-discarded' the persisted corpus was intentionally discarded
 *                        because its content version differs — the mapping is
 *                        empty AND that is the authoritative answer.
 *  - 'failed'            the snapshot or its mapping could not be read; the
 *                        mapping is empty, but that is UNKNOWN, not a
 *                        statement that the vectors are gone.
 */
export type VectorLoadOutcome = 'unknown' | 'loaded' | 'fresh-empty' | 'version-discarded' | 'failed';
type MappingAuthorityListener = (authoritative: boolean) => void;

/** Mapping-row metadata shape shared by the merge helpers below. */
interface VectorMappingMeta {
  docId: string;
  chunkIndex: number;
  text?: string;
  source?: string;
  page?: number;
  packId?: string;
  packVersion?: string;
}

/**
 * Vector index content version. Bump when the persisted idMapping schema OR the
 * embedding space changes. On mismatch with a persisted version we treat the
 * stored index as incompatible and force a re-index (F1/F7 metadata + F9 CLS
 * pooling both change the schema/space from v1).
 *
 * NOTE: this is the *content* version stored as a key alongside the mapping —
 * it is distinct from the IndexedDB open-schema version (the `1` passed to
 * indexedDB.open below), which does not change here.
 */
// Issue #37 R9: bumped 2 → 3 for the snowflake-arctic-embed-m-v1.5 swap (768-
// dim embedding space, incompatible with the prior bge-small 384-dim vectors).
// A persisted corpus from version 2 is discarded and the re-index flag set so
// the UI prompts the user to re-add documents (no production users per issue §4).
// Issue #400: bumped 3 → 4 for the @huggingface/transformers 3.8.1 → 4.3.2
// runtime move (which also moves the bundled onnxruntime-web WASM build). An
// executed probe (eval/embedding-parity-result.md) measured that the two
// runtimes do not produce the same vector for the same text - the same text
// lands at cosine 0.9854-0.9928 across the versions, while each version is
// internally bit-deterministic - so a version-3 corpus lives in a different
// embedding space and is discarded and re-indexed exactly like version 2 was.
export const VECTOR_INDEX_VERSION = 5;
// 4 -> 5: the native metric kernel changes from cosine to l2 (see
// createEdgeVec). Persisted version-4 snapshots were graphed with the broken
// cosine kernel — vectors inserted at scale carry the unreachable-link state
// — so they are discarded and re-indexed exactly like the version-3
// embedding-space change was.
/** localStorage flag set when a version mismatch invalidates the stored corpus,
 *  so the UI can show a one-time "re-add your documents" notice. */

/**
 * Default configuration for the vector index.
 */
const DEFAULT_CONFIG: VectorIndexConfig = {
  dimension: 768,
  metric: 'cosine',
  maxElements: 100000,
  efConstruction: 200,
  M: 16,
};

/**
 * Singleton HNSW vector index for browser-local similarity search.
 * Uses EdgeVec (Rust/WASM) for high-performance vector operations
 * with native IndexedDB persistence for offline-first capability.
 */
export class VectorIndex {
  private static instance: VectorIndex | null = null;

  private index: EdgeVec | null = null;
  private config: VectorIndexConfig;
  private ready: boolean = false;
  private initPromise: Promise<void> | null = null;
  private idMapping: Map<number, VectorMappingMeta> = new Map();
  private disposed: boolean = false;
  /**
   * #402: how the CURRENT mapping came to be populated. `unknown` is the
   * default and means "this instance cannot vouch for its mapping" - the
   * destructive consumers of `hasDocEntries` must refuse to act on it.
   *
   *   'loaded'           - the persisted snapshot AND its mapping read cleanly.
   *   'fresh-empty'      - there is no persisted corpus at all (first boot).
   *   'version-discarded'- the persisted corpus was intentionally discarded
   *                        because its content version differs. The mapping is
   *                        empty AND that is the authoritative answer: the
   *                        vectors really are gone.
   *   'failed'           - the snapshot or its mapping could not be read. The
   *                        mapping is empty, but that is UNKNOWN, not a
   *                        statement that the vectors are gone.
   *
   * The distinction matters: `hasDocEntries` answering false means "no
   * mapping for this doc" - which under 'failed' is a failed READ, not a
   * wiped corpus. loadMapping's error branches clear the mapping and resolve
   * TRUE, so the mapping is empty while the snapshot may still hold vectors;
   * doInitialize sets `ready` regardless of what load() returned. Treating
   * that empty mapping as "the vectors were wiped" would let a transient
   * IndexedDB error authorise DELETING a healthy document.
   */
  private loadOutcome: VectorLoadOutcome = 'unknown';
  private readonly mappingAuthorityListeners = new Set<MappingAuthorityListener>();
  private mappingAuthorityGeneration = 0;
  private booting = false;
  private bootGeneration = 0;
  private bootSnapshotLoadFailed: unknown = null;
  /**
   * #402: what the LAST mapping read established, independently of the
   * snapshot. 'authoritative' = the mapping row was read and its data applied;
   * 'empty' = the read succeeded and there IS no mapping data (the corpus has
   * no resolvable vectors); 'unknown' = the read did not complete, so the
   * mapping's emptiness says NOTHING about the vectors.
   */
  private mappingOutcome: 'authoritative' | 'empty' | 'unknown' = 'unknown';
  /** Unsubscribe for the remote-change refresh (PRR-004); nulled on dispose. */
  private channelUnsub: (() => void) | null = null;
  /**
   * #270: this tab's own mutations since the last successful save - `put`
   * for docIds whose vectors were (re-)added, `remove` for docIds removed.
   * save() merges from the freshly read persisted baseline instead of
   * replacing the whole snapshot blob from in-memory state.
   */
  private pendingOps: Map<string, 'put' | 'remove'> = new Map();
  /**
   * U1 (#275): per-docId op sequence — a monotone counter is bumped at every
   * `pendingOps.set` site, so the save path can tell a re-set op (the same
   * docId put AGAIN after the snapshot was taken, e.g. a same-doc re-put
   * landing inside the merge window) from an untouched snapshot op, where
   * value comparison cannot (a re-put writes the same 'put' string).
   */
  private pendingOpsSeq: Map<string, number> = new Map();
  /** U1: monotone source for pendingOpsSeq values. */
  private pendingOpsCounter = 0;

  /** U1: bump the per-doc op sequence (called beside every pendingOps.set). */
  private bumpOpSeq(docId: string): void {
    this.pendingOpsCounter += 1;
    this.pendingOpsSeq.set(docId, this.pendingOpsCounter);
  }
  /**
   * Raw vectors for entries not yet persisted (cleared after each successful
   * save). The snapshot-rebuild merge needs the raw floats to re-insert them
   * into the freshly loaded baseline instance; EdgeVec exposes no vector
   * export. Disclosed memory cost: about 3KB per unsaved 768-dim vector.
   */
  private vectorsById: Map<number, Float32Array> = new Map();
  /** Monotonic ID allocation cursor, including native tombstones, used to recover a post-mutation insert throw. */
  private nextInternalId = 0;
  /**
   * True when the live instance is the real edgevec WASM: it allocates
   * MONOTONIC ids starting at 1 (executed probe: first insert returns 1,
   * softDelete(0) throws 'invalid vector id', no id reuse after deletes),
   * while the repository's test mock allocates 0-based ids from liveCount().
   * Every cursor derivation must know which allocator it mirrors (PC-88).
   */
  private allocatesFromOne = false;
  /**
   * Lifecycle generation: bumped on every dispose() and every initialize().
   * Async operations capture it before an await and revalidate after — an
   * operation begun in one lifecycle must never publish into or mutate a
   * later one (impl-review round-15 R7: dispose-then-reinitialize during
   * the empty-graph rebuild resets the disposed flag, so a flag-only check
   * admits the old operation into the new lifecycle).
   */
  private lifecycleGeneration = 0;

  /** Identifies the active index lifecycle for coordinating async callers. */
  getLifecycleGeneration(): number {
    return this.lifecycleGeneration;
  }
  /**
   * True when the native stores L2 distances instead of cosine similarities
   * (the createEdgeVec metric switch, executed-probe driven). The search
   * boundary converts distances back to cosine similarity for unit vectors
   * (similarity = 1 - d^2/2), so every downstream score consumer keeps its
   * cosine semantics (learn-links thresholds, rag-orchestrator floors,
   * learn-kernel's descending sort are all similarity-based).
   */
  private usesL2Kernel = false;

  /**
   * Harden a real edgevec instance for this class's contract:
   * 1. edgevec 0.6's search degrades to unreachable results once
   *    tombstoneRatio() reaches the compaction threshold (default 0.3):
   *    newly inserted vectors stay live and mapped but native search can
   *    never return them (executed probes: exact-vector searches return []
   *    at ratio >= 0.3 on the shipped WASM, and compact() — the API's own
   *    reclaim path — panics with a WASM 'unreachable' RuntimeError, and
   *    save/load PRESERVES the poisoned state). Tombstones are unavoidable
   *    here (rollback/replacement), so the ratio gate is disabled entirely;
   *    searches stay exact and memory is reclaimed by the save-merge
   *    rebuild instead. Tolerant of test mocks, which lack the method.
   * 2. Marks the monotonic 1-based allocator so cursor math mirrors the
   *    native's actual allocation.
   */
  private hardenNative(index: EdgeVec | null | undefined): EdgeVec {
    // Test mocks legitimately return null from EdgeVec.load when no
    // instance is queued - tolerate non-objects untouched.
    if (
      index === null ||
      index === undefined ||
      typeof (index as { setCompactionThreshold?: unknown }).setCompactionThreshold !== 'function'
    ) {
      return index as EdgeVec;
    }
    (index as unknown as { setCompactionThreshold(ratio: number): void }).setCompactionThreshold(1.0);
    this.allocatesFromOne = true;
    this.usesL2Kernel = true;
    return index;
  }

  /**
   * Reconstruct EdgeVec's next monotonic ID from its full native population,
   * not only the live mapping (which omits tombstoned IDs). Mapping IDs remain
   * a guard for sparse or partially mapped native snapshots. On the real WASM
   * allocator (monotonic, 1-based, no reuse) the next id is population+1, not
   * population: a fresh empty native hands out id 1 (PC-88).
   */
  private nativeIdHighWater(index: EdgeVec): number {
    const deleted = typeof index.deletedCount === 'function' ? index.deletedCount() : 0;
    const mappedHighWater = Math.max(0, ...Array.from(this.idMapping.keys(), (id) => id + 1));
    const population = index.liveCount() + deleted + (this.allocatesFromOne ? 1 : 0);
    return Math.max(mappedHighWater, this.nextInternalId, population);
  }
  /** Remote-refresh serialization state (PRR-004): see KeywordIndex's twin. */
  private refreshRunning = false;
  private refreshQueued = false;

  /**
   * Get the singleton instance, creating it if necessary.
   */
  static getInstance(): VectorIndex {
    if (VectorIndex.instance === null) {
      VectorIndex.instance = new VectorIndex();
    }
    return VectorIndex.instance;
  }

  /**
   * Private constructor for singleton pattern.
   */
  private constructor(config: Partial<VectorIndexConfig> = {}) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...config,
    };
  }

  /**
   * Initialize the EdgeVec index and load persisted data.
   *
   * @returns Promise that resolves when initialization is complete
   * @throws Error if EdgeVec initialization fails
   */
  async initialize(): Promise<void> {
    if (this.disposed) {
      this.disposed = false;
      this.lifecycleGeneration += 1;
    }
    if (this.ready) {
      return;
    }

    if (this.initPromise !== null) {
      return this.initPromise;
    }
    if (this.loadOutcome === 'failed') this.transitionMappingOutcome('unknown');

    this.initPromise = this.doInitialize();
    return this.initPromise;
  }

  /**
   * Internal initialization logic.
   */
  /**
   * Build a fresh EdgeVec instance with this index's configuration. Shared by
   * doInitialize and the merge-save baseline loader (PC-10: a missing or
   * version-mismatched snapshot merges into a freshly constructed index, not
   * a failed save).
   */
  private async createEdgeVec(): Promise<EdgeVec> {
    // Initialize EdgeVec WASM module - MUST be called before using EdgeVec
    await initWasm();

    const config = new EdgeVecConfig(this.config.dimension);
    // edgevec 0.6.0's COSINE and DOT kernels are broken at scale: executed
    // probes on the shipped WASM show self-search recall collapsing to 0
    // beyond ~4 live vectors under cosine (scores degenerate to 0, links
    // unreachable), while the L2 path returns 24/24 at the same sizes and
    // tolerates tombstones at every ratio. All vectors entering this index
    // are L2-normalized (embedding.worker passes normalize:true), and for
    // L2-normalized inputs the L2 ordering is IDENTICAL to the cosine
    // ordering (d_l2^2 = 2 - 2*cos), so storing L2 distances and converting
    // them back at the search boundary preserves the exact cosine semantics
    // every consumer relies on. VECTOR_INDEX_VERSION bumps to discard
    // broken-kernel snapshots.
    config.metric = 'l2';
    config.ef_construction = this.config.efConstruction;
    config.m = this.config.M;
    // ef_search controls HNSW search quality (higher = better recall, slower).
    // Issue #37 R2: raised from 50 to 128 to support the candidate-multiplier
    // over-fetch path. quality preset fetches up to topK×mult = 64 candidates;
    // ef_search should be ≥ 2× the fetch k to avoid HNSW pruning out the
    // chunks the reranker is meant to consider. edgevec 0.6's search(query,k)
    // takes no per-call ef, so this is set once at construction.
    config.ef_search = 128;
    const index = this.hardenNative(new EdgeVec(config));
    config.free();
    return index;
  }

  private async doInitialize(): Promise<void> {
    let completed = false;
    this.booting = true;
    try {
      const created = await this.createEdgeVec();
      if (this.disposed) {
        disposeEdgeVec(created);
        return;
      }
      this.index = created;
      this.nextInternalId = 0;
      this.bootGeneration = this.remoteGeneration;
      this.bootSnapshotLoadFailed = null;
      if (this.channelUnsub === null) {
        this.channelUnsub = changeChannel.onRemoteChange(() => {
          if (this.disposed) return;
          this.remoteGeneration += 1;
          this.markMappingStale();
          if (this.booting || this.pendingOps.size > 0) return;
          this.scheduleRefresh();
        });
      }

      const loaded = await this.load();
      if (this.disposed) return;
      // A generation change makes this result unknown, not a failed boot. A
      // genuine persisted-snapshot error is different: leave initialization
      // retryable and do not publish readiness for it.
      if (this.bootSnapshotLoadFailed !== null) {
        throw new Error('Vector index boot snapshot load failed', { cause: this.bootSnapshotLoadFailed });
      }
      if (loaded) {
        console.info(`[VectorIndex] Loaded ${this.size()} vectors from IndexedDB`);
      }

      this.booting = false;
      if (
        this.remoteGeneration !== this.bootGeneration &&
        this.pendingOps.size === 0 &&
        !this.disposed
      ) {
        this.scheduleRefresh();
      }
      if (this.disposed) return;
      this.ready = true;
      completed = true;
    } catch (error) {
      if (!this.disposed) {
        if (this.index !== null) disposeEdgeVec(this.index);
        this.index = null;
        this.ready = false;
        this.transitionMappingOutcome('failed');
      }
      throw new Error(
        `Failed to initialize VectorIndex: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    } finally {
      this.booting = false;
      if (!completed) {
        this.channelUnsub?.();
        this.channelUnsub = null;
        this.bootGeneration = 0;
        this.bootSnapshotLoadFailed = null;
        this.initPromise = null;
      }
    }
  }

  /**
   * Check if the index is ready for operations.
   */
  isReady(): boolean {
    return this.ready && this.index !== null && !this.disposed;
  }

  /**
   * Insert a batch of vectors into an EdgeVec instance, ONE AT A TIME, and
   * return the ids they landed, in the order of the inputs.
   *
   * The native BATCH insert cannot be used. edgevec 0.6.0's
   * `insertBatchWithProgress` lands N-1 of N vectors and DROPS THE FIRST
   * input (executed against the shipped WASM at the production dimension
   * and configuration: a batch of 3 lands 2, and a search for each input
   * shows the ids belong to the SECOND and THIRD inputs), so the ids it
   * reports do not correspond to the inputs they are about to be mapped
   * to: a document's last chunk would lose its vector, and every chunk's
   * metadata would be attached to the NEXT chunk's vector.
   *
   * Rolling the shortfall back does not work either. A soft-delete of what
   * the native landed leaves the native's SEARCH GRAPH broken: the
   * vectors are live and mapped, and the index returns NOTHING for them
   * (executed: three sequential inserts after a batch-and-soft-delete
   * produce three live vectors and three EMPTY searches, while the same
   * three sequential inserts on their own are all searchable).
   *
   * The native's single `insert` is therefore the only correct path: it
   * lands every vector, gives it its own id, and leaves the graph
   * searchable. It costs one WASM call per vector, which the embedding
   * dominates.
   *
   * BOTH callers use this: the live index's `addBatch` and the save
   * merge's baseline insert, which PERSISTS the index.
   *
   * The live instance's id CURSOR is maintained here: it is the id the
   * native will hand out next, and a failed insert can consume one more
   * (the native may advance its cursor and then throw), so the cursor
   * must step over it - a cursor that lagged behind the native's would
   * make a later failed insert roll back the wrong id.
   */
  private insertBatchOneByOne(target: EdgeVec, vectors: Float32Array[]): number[] {
    const isLive = target === this.index;
    const ids: number[] = [];
    let pendingId = -1;
    try {
      for (const vector of vectors) {
        // The id the native is about to hand out, for the live instance:
        // its cursor and the class's are in step. On the real WASM the
        // allocator is monotonic from 1, so a never-inserted native's first
        // fault must roll back id 1, not 0 (PC-88: the 0-based assumption
        // attempted softDelete(0) — which the native rejects — and left the
        // leaked id 1 live and unmapped).
        pendingId = isLive ? Math.max(this.nextInternalId, this.allocatesFromOne ? 1 : 0) : -1;
        const id = target.insert(vector);
        if (isLive) this.nextInternalId = Math.max(this.nextInternalId, id + 1);
        ids.push(id);
      }
    } catch (error) {
      // Roll back what this call landed before the throw propagates: a
      // vector without a mapping row cannot be searched, but it would
      // still occupy the index and dilute the k-window.
      for (const id of ids) {
        try {
          target.softDelete(id);
        } catch (rollbackError) {
          console.warn(
            `[VectorIndex] Failed to roll back the sequential insert's internal id ${id}.`,
            rollbackError,
          );
        }
      }
      if (isLive && pendingId >= 0) {
        // The failing insert may have allocated the id the cursor pointed
        // at before the call (the repository's native mock models
        // exactly that: it advances its cursor and records the id, then
        // throws). Remove it and step the cursor past it, so no vector is
        // left live and the cursor stays in step with the native's.
        // Guard: if that id is ALREADY MAPPED it belongs to a live vector,
        // not to the failed insert — a cursor that lagged the native must
        // never soft-delete an unrelated live vector.
        if (this.idMapping.has(pendingId)) {
          console.warn(
            `[VectorIndex] Skipping rollback of internal id ${pendingId}: it is already mapped to a live vector.`,
          );
        } else {
          try {
            target.softDelete(pendingId);
          } catch (rollbackError) {
            console.warn(
              `[VectorIndex] Failed to roll back the failed insert's internal id ${pendingId}.`,
              rollbackError,
            );
          }
        }
        this.nextInternalId = Math.max(this.nextInternalId, pendingId + 1);
      }
      throw error;
    }
    return ids;
  }

  /**
   * PC-85 (executed probes T30-T32): inserting into a graph whose LIVE
   * population is zero strands every new vector — the deleted entry point
   * leaves the inserts reachable-by-nothing (both metrics). When the
   * instance is fully emptied (live 0 + tombstones), swap in a fresh
   * instance: the mapping is empty by construction (every removal path
   * deletes its mapping rows), so the id cursor resets with it.
   *
   * Publication safety (impl-review round-14 R7): the replacement awaits
   * WASM construction, so between capturing the current instance and
   * publishing there is an async window. After the await the capture is
   * revalidated — a concurrent operation's swap or a dispose() invalidates
   * this replacement: a concurrently-installed fresh graph already
   * satisfies this method's purpose (its insert proceeds into THAT graph),
   * and a disposal must not be overwritten, so the newly built instance is
   * freed and the caller's operation aborts cleanly. Callers must treat a
   * thrown 'disposed' error as a voided operation.
   */
  private async ensureInsertableGraph(): Promise<void> {
    if (!this.allocatesFromOne || this.index === null) return;
    if (
      typeof this.index.deletedCount !== 'function' ||
      this.index.liveCount() !== 0 ||
      this.index.deletedCount() === 0 ||
      this.idMapping.size !== 0
    ) {
      return;
    }
    const capturedGeneration = this.lifecycleGeneration;
    const captured = this.index;
    const fresh = this.hardenNative(await this.createEdgeVec());
    if (this.lifecycleGeneration !== capturedGeneration) {
      // The lifecycle this operation began in is gone (disposed, or
      // disposed AND reinitialized - the disposed flag alone resets on
      // reinitialize). Never publish into or mutate a later lifecycle.
      fresh.free();
      throw new Error('VectorIndex lifecycle changed during batch initialization');
    }
    if (this.index !== captured) {
      // Another operation in the SAME lifecycle already swapped in a fresh
      // graph during the await — that graph serves this insert; discard ours.
      fresh.free();
      return;
    }
    this.index = fresh;
    captured.free();
    this.nextInternalId = this.allocatesFromOne ? 1 : 0;
  }

  /**
   * Add a single vector to the index.
   *
   * @param vector - The embedding vector to add
   * @param docId - Document ID this vector belongs to
   * @param chunkIndex - Chunk index within the document
   * @param meta - Optional chunk text/source/page so search() can return real
   *   text and citation metadata (F1/F7). Omitted by older callers.
   */
  async addVector(
    vector: EmbeddingVector,
    docId: string,
    chunkIndex: number,
    meta?: { text?: string; source?: string; page?: number; packId?: string; packVersion?: string }
  ): Promise<void> {
    if (!this.isReady()) {
      throw new Error('VectorIndex not initialized. Call initialize() first.');
    }

    if (!vector || vector.length !== this.config.dimension) {
      throw new Error(
        `Invalid vector dimension: expected ${this.config.dimension}, got ${vector?.length ?? 0}`
      );
    }

    try {
      // Check if index can accept more vectors
      if (!this.index!.canInsert()) {
        throw new Error('Index is full, cannot insert more vectors');
      }

      // PC-85: the single-vector path runs the same zero-live recovery as
      // addBatch (impl-review round-14 R8) - a fully emptied graph would
      // strand this vector exactly the same way.
      await this.ensureInsertableGraph();

      // R9 capacity re-validation after the helper's await (same reasoning
      // as addBatch).
      if (this.index!.liveCount() + 1 > this.config.maxElements) {
        throw new Error(
          `Index is full: ${this.index!.liveCount()} live + 1 new > ${this.config.maxElements} maxElements`
        );
      }

      // Insert vector to EdgeVec index - returns internal ID
      // EdgeVec.insert expects Float32Array, pass directly without conversion
      const internalId = this.index!.insert(vector as Float32Array);
      this.nextInternalId = Math.max(this.nextInternalId, internalId + 1);

      // Store mapping from internal ID to document metadata + chunk text (F1/F7)
      this.idMapping.set(internalId, {
        docId,
        chunkIndex,
        text: meta?.text,
        source: meta?.source,
        page: meta?.page,
        ...(meta?.packId !== undefined ? { packId: meta.packId } : {}),
        ...(meta?.packVersion !== undefined ? { packVersion: meta.packVersion } : {}),
      });
      this.vectorsById.set(internalId, vector as Float32Array);
      this.pendingOps.set(docId, 'put');
      this.bumpOpSeq(docId);
    } catch (error) {
      throw new Error(
        `Failed to add vector: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  /**
   * Add multiple vectors in batch with progress tracking.
   *
   * @param entries - Array of embedding entries to add
   */
  async addBatch(entries: EmbeddingEntry[]): Promise<string[]> {
    if (!this.isReady()) {
      throw new Error('VectorIndex not initialized. Call initialize() first.');
    }

    if (!Array.isArray(entries) || entries.length === 0) {
      return [];
    }

    const insertedIds: string[] = [];
    const landedInternalIds: number[] = [];
    const affectedDocIds = new Set(entries.map((entry) => entry.docId).filter((docId): docId is string => typeof docId === 'string'));
    const pendingOpsBefore = new Map([...affectedDocIds].map((docId) => [docId, this.pendingOps.get(docId)]));
    const pendingOpsSeqBefore = new Map([...affectedDocIds].map((docId) => [docId, this.pendingOpsSeq.get(docId)]));
    // R7/R10 (impl-review round 16): the entry generation and the set of
    // pending-operation docs THIS batch actually writes. The catch below
    // may only restore what the batch itself changed, and only while the
    // lifecycle it began in is still current - a generation-rejected batch
    // (disposed/reinitialized mid-await) must make NO writes to the later
    // lifecycle, and a capacity-rejected concurrent batch must not erase a
    // same-document winner's pending state.
    const entryGeneration = this.lifecycleGeneration;
    const pendingOpsTouched = new Set<string>();
    const total = entries.length;

    try {
      // Convert entries to Float32Array vectors for batch insert
      const vectors: Float32Array[] = [];
      const entryIndices: number[] = [];
      for (let i = 0; i < total; i++) {
        const entry = entries[i];
        if (!entry.vector || entry.vector.length !== this.config.dimension) {
          console.warn(`[VectorIndex] Skipping entry ${i} with invalid vector dimension`);
          continue;
        }
        // The native PANICS on a vector holding a NaN or an infinity
        // ("RuntimeError: unreachable"), and the panic poisons the WASM
        // instance: every later call on it fails, so the index is dead
        // until the app reloads. A non-finite component is skipped here
        // instead - and the caller sees a SHORT insert, which its own
        // completeness assertion rejects.
        let finite = true;
        for (let k = 0; k < entry.vector.length; k++) {
          if (!Number.isFinite(entry.vector[k])) {
            finite = false;
            break;
          }
        }
        if (!finite) {
          console.warn(`[VectorIndex] Skipping entry ${i} with a non-finite vector component`);
          continue;
        }
        vectors.push(entry.vector as Float32Array);
        entryIndices.push(i);
      }

      // Preflight capacity, then let the NATIVE batch insert decide: its ids
      // are allocated from the index's own cursor, which on a fresh index is
      // liveCount() - the repository's KEY invariant, pinned by
      // web_ui/src/lib/search/vector-index.test.ts.
      const currentCount = this.index!.liveCount();
      if (currentCount + vectors.length > this.config.maxElements) {
        throw new Error(
          `Index is full: ${currentCount} live + ${vectors.length} new > ${this.config.maxElements} maxElements`
        );
      }

      // PC-85 (executed probes T30-T32): inserting into a graph whose LIVE
      // population is zero strands every new vector — the deleted entry
      // point leaves the inserts reachable-by-nothing (both metrics).
      await this.ensureInsertableGraph();

      // Capacity re-validation (impl-review round-15 R9): the helper await
      // yields the microtask queue even when no rebuild runs, so two
      // concurrent batches can both pass the preflight above; re-read the
      // live population and re-apply the bound immediately before the
      // synchronous insert.
      if (this.index!.liveCount() + vectors.length > this.config.maxElements) {
        throw new Error(
          `Index is full: ${this.index!.liveCount()} live + ${vectors.length} new > ${this.config.maxElements} maxElements`
        );
      }

      // The native call is ONE wasm call: it either returns the ids it landed
      // or it throws. When it throws, the ids it may have landed are
      // recovered from the live-count DELTA, because the native index
      // allocates contiguously from the cursor this class mirrors.
      const liveBeforeInsert = this.index!.liveCount();
      const cursorBeforeInsert = this.nextInternalId;
      let landedIds: number[];
      try {
        landedIds = this.insertBatchOneByOne(this.index!, vectors);
      } catch (insertError) {
        const landed = this.index!.liveCount() - liveBeforeInsert;
        if (landed > 0) {
          for (let i = 0; i < landed; i += 1) {
            const internalId = cursorBeforeInsert + i;
            try {
              this.index!.softDelete(internalId);
            } catch (rollbackError) {
              console.warn(`[VectorIndex] Failed to roll back partially inserted internal id ${internalId}.`, rollbackError);
            }
            this.idMapping.delete(internalId);
            this.vectorsById.delete(internalId);
            landedInternalIds.push(internalId);
          }
          this.nextInternalId = Math.max(this.nextInternalId, cursorBeforeInsert + landed);
        }
        throw insertError;
      }

      for (const internalId of landedIds) landedInternalIds.push(internalId);

      for (let j = 0; j < landedInternalIds.length; j += 1) {
        const internalId = landedInternalIds[j];
        const entry = entries[entryIndices[j]];
        this.idMapping.set(internalId, {
          docId: entry.docId!,
          chunkIndex: entry.chunkIndex,
          text: entry.text,
          source: entry.source,
          page: entry.page,
          ...(entry.packId !== undefined ? { packId: entry.packId } : {}),
          ...(entry.packVersion !== undefined ? { packVersion: entry.packVersion } : {}),
        });
        this.vectorsById.set(internalId, vectors[j]);
        this.pendingOps.set(entry.docId!, 'put');
        pendingOpsTouched.add(entry.docId!);
        this.bumpOpSeq(entry.docId!);
        insertedIds.push(String(internalId));
        this.nextInternalId = Math.max(this.nextInternalId, internalId + 1);
      }
      console.info(`[VectorIndex] Batch indexed ${insertedIds.length} vectors`);
      return insertedIds;
    } catch (error) {
      // The exact rollback: remove EXACTLY the ids THIS call landed - never a
      // concurrent ingest's - and restore the pending-operation state, then
      // rethrow.
      for (const internalId of landedInternalIds) {
        try {
          this.index!.softDelete(internalId);
        } catch (rollbackError) {
          console.warn(`[VectorIndex] Failed to roll back partially inserted internal id ${internalId}.`, rollbackError);
        }
        this.idMapping.delete(internalId);
        this.vectorsById.delete(internalId);
      }
      if (this.lifecycleGeneration !== entryGeneration) {
        // The lifecycle this batch began in is gone: restore NOTHING. A
        // stale snapshot write here would corrupt the later lifecycle's
        // pending state (round-16 R7).
      } else {
        for (const docId of affectedDocIds) {
          // R10: restore only documents THIS batch actually wrote pending
          // state for - a capacity-rejected concurrent batch must not erase
          // a same-document winner's pending put (a later save would omit
          // the winner's vectors).
          if (!pendingOpsTouched.has(docId)) continue;
          const previousOp = pendingOpsBefore.get(docId);
          if (previousOp === undefined) this.pendingOps.delete(docId);
          else this.pendingOps.set(docId, previousOp);
          const previousSeq = pendingOpsSeqBefore.get(docId);
          if (previousSeq === undefined) this.pendingOpsSeq.delete(docId);
          else this.pendingOpsSeq.set(docId, previousSeq);
        }
      }
      throw new Error(
        `Batch add failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  /**
   * Remove exactly the vector entries returned by addBatch, without marking
   * whole documents for removal or disturbing concurrent insertions.
   */
  async removeEntriesByIds(ids: string[], docId?: string): Promise<void> {
    if (!this.isReady()) {
      throw new Error('VectorIndex not initialized. Call initialize() first.');
    }
    for (const id of ids) {
      const internalId = Number(id);
      if (!Number.isSafeInteger(internalId)) continue;
      const metadata = this.idMapping.get(internalId);
      if (!metadata || (docId !== undefined && metadata.docId !== docId)) continue;
      try {
        this.index!.softDelete(internalId);
      } catch (error) {
        console.warn(`[VectorIndex] softDelete of internal id ${internalId} failed during exact rollback.`, error);
      }
      this.idMapping.delete(internalId);
      this.vectorsById.delete(internalId);
      if (!Array.from(this.idMapping.values()).some((entry) => entry.docId === metadata.docId)) {
        this.pendingOps.set(metadata.docId, 'remove');
      } else {
        this.pendingOps.set(metadata.docId, 'put');
      }
      this.bumpOpSeq(metadata.docId);
    }
  }

  /**
   * Search for k nearest neighbors.
   *
   * @param queryVector - The query vector
   * @param options - Search options (k defaults to 10)
   * @returns Array of search results sorted by score descending
   */
  async search(queryVector: EmbeddingVector, options?: VectorSearchOptions): Promise<SearchResult[]> {
    if (!this.isReady()) {
      throw new Error('VectorIndex not initialized. Call initialize() first.');
    }

    if (!queryVector || queryVector.length !== this.config.dimension) {
      throw new Error(
        `Invalid query vector dimension: expected ${this.config.dimension}, got ${queryVector?.length ?? 0}`
      );
    }

    const k = options?.k ?? 10;

    try {
      // Perform HNSW search - EdgeVec.search takes only query and k
      // Pass Float32Array directly without conversion
      const results = this.index!.search(queryVector as Float32Array, k) as Array<{ id: number; score: number }>;

      // Map results to SearchResult format. F11: skip entries whose internal id
      // has no resolvable metadata (orphaned ids from a non-atomic save or a
      // mapping desync) instead of fabricating `docId:'unknown'` results, which
      // silently polluted RAG retrieval with placeholder chunks.
      const mapped: SearchResult[] = [];
      for (const result of results) {
        const metadata = this.idMapping.get(result.id);
        if (!metadata) {
          console.warn(`[VectorIndex] Skipping search result with unmapped internal id ${result.id}`);
          continue;
        }
        mapped.push({
          docId: metadata.docId,
          chunkIndex: metadata.chunkIndex,
          // The native stores SQUARED L2 distances (createEdgeVec metric
          // switch; executed round-34 probe: the raw score equals the
          // independently computed squared L2 to float precision). For
          // L2-normalized vectors the cosine similarity is exactly
          // 1 - d^2/2, so converting the RAW score directly keeps every
          // downstream consumer's cosine semantics (learn-links thresholds,
          // rag-orchestrator floors, learn-kernel's descending sort are
          // similarity-based). A non-self pair discriminator in the
          // committed native spec pins the units.
          score: this.usesL2Kernel ? 1 - result.score / 2 : result.score,
          text: metadata.text,     // F1: real chunk text
          source: metadata.source, // F7: filename
          page: metadata.page,     // F7: page number
          ...(metadata.packId !== undefined ? { packId: metadata.packId } : {}),
          ...(metadata.packVersion !== undefined ? { packVersion: metadata.packVersion } : {}),
        });
      }
      return mapped;
    } catch (error) {
      throw new Error(
        `Search failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  /**
   * Remove all vectors associated with a document.
   *
   * @param docId - Document ID to remove
   */
  async removeByDocId(docId: string): Promise<void> {
    if (!this.isReady()) {
      throw new Error('VectorIndex not initialized. Call initialize() first.');
    }

    // Record the removal BEFORE any early return: this tab may not hold the
    // docId locally while another tab's saved entries still contain it.
    this.pendingOps.set(docId, 'remove');
    this.bumpOpSeq(docId);
    try {
      // Find all internal IDs associated with this document
      const toRemove: number[] = [];
      for (const [internalId, metadata] of this.idMapping) {
        if (metadata.docId === docId) {
          toRemove.push(internalId);
        }
      }

      // Soft-delete from EdgeVec index using softDelete. PR #285 review
      // (PRR-006): a live-map id can transiently resolve to a vector only in
      // the disposed pre-swap instance (a put that landed inside a save's
      // merge window), and EdgeVec's softDelete REJECTS unknown ids
      // (edgevec.d.ts: "Returns an error if the vector ID doesn't exist").
      // Tolerate per id - warn and drop the stale entry - so one
      // unresolvable id cannot abort the whole purge (the pack paths swallow
      // purge failures via .catch(() => undefined), which would leave silent
      // reload-persistent ghost entries) and later ids in the loop still get
      // removed.
      for (const internalId of toRemove) {
        try {
          this.index!.softDelete(internalId);
        } catch (softDeleteError) {
          console.warn(
            `[VectorIndex] softDelete of internal id ${internalId} failed during remove of ${docId}; dropping the stale mapping entry.`,
            softDeleteError
          );
        }
        this.idMapping.delete(internalId);
        // PRR-011: a removed id can never re-enter idMapping, so its
        // retained raw vector can never be re-inserted — release it or the
        // map grows without bound across delete/re-embed cycles.
        this.vectorsById.delete(internalId);
      }

      console.info(`[VectorIndex] Removed ${toRemove.length} vectors for docId: ${docId}`);
    } catch (error) {
      throw new Error(
        `Remove failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  /**
   * Persist the index to IndexedDB using EdgeVec's native save.
   */
  save(): Promise<void> {
    return this.saveImpl((work) => withStoreLock(`${DB_NAME}-save`, work));
  }

  /**
   * Freeze the native index and its numeric IDs against save and load.
   * Acquire the document operation first. The supplied save runs under the
   * lock this operation holds, so it must be used inside the callback.
   */
  withStableMapping<T>(operation: (save: () => Promise<void>) => Promise<T>): Promise<T> {
    return withStoreLock(`${DB_NAME}-save`, () => operation(() => this.saveImpl((work) => work())));
  }

  private async saveImpl(runMerge: (work: () => Promise<void>) => Promise<void>): Promise<void> {
    if (!this.isReady()) {
      throw new Error('VectorIndex not initialized. Call initialize() first.');
    }

    if (this.pendingOps.size === 0) {
      // Nothing of ours to persist; the baseline (possibly another tab's
      // newer state) stays untouched.
      return;
    }

    try {
      // #402: the generation this merge starts from (see load()).
      const generation = this.remoteGeneration;
      await runMerge(async () => {
        // #270 snapshot-rebuild merge. EdgeVec exposes no vector export, so a
        // merge loads the FRESH persisted baseline as a second instance and
        // re-inserts this tab's unsaved raw vectors into it. Steps:
        //  1. version-aware baseline load (missing snapshot or version
        //     mismatch => a freshly constructed empty instance + empty
        //     mapping - PC-10; a mapping row without a snapshot cannot be
        //     retained, AC3's every-id-resolves invariant);
        //  2. baseline entries of replaced/removed docIds are dropped AND
        //     their vectors soft-deleted so they cannot crowd the search
        //     k-window (PC-12, the existing removeByDocId invariant);
        //  3. put docIds' in-memory entries are carried over when the
        //     baseline holds the same internal id AND docId (saved by this
        //     tab), else re-inserted from the retained raw vector with a
        //     REMAPPED id (per-tab internal id spaces can collide - PC-2);
        //  4. mapping+version written BEFORE the snapshot (the F11 order),
        //     and the live instance swaps only after BOTH writes succeed;
        //  5. only the ops/vectors snapshotted at save start are cleared,
        //     so mutations during the async merge survive (PC-2).
        const snapshot = new Map(this.pendingOps);
        const dropDocIds = new Set(snapshot.keys());
        // U1: per-doc op sequences AT SNAPSHOT TIME. A docId whose live
        // sequence is HIGHER at the overlay/clear points re-set its op after
        // the snapshot (a same-doc re-put landing inside the merge window).
        const snapshotSeq = new Map(this.pendingOpsSeq);

        const persistedVersion = await this.readPersistedVersion();
        let temp: EdgeVec;
        let baselineMappingEntries: Array<[number, VectorMappingMeta]> = [];
        // #402: whether the baseline mapping was really read (a loaded
        // snapshot whose mapping row is missing leaves vectors unmapped).
        let baselineMappingAuthoritative = true;
        if (persistedVersion === VECTOR_INDEX_VERSION) {
          let snapshotLoaded = false;
          try {
            temp = this.hardenNative(await EdgeVec.load(INDEX_NAME));
            snapshotLoaded = true;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (/not found/i.test(message)) {
              // First-ever ingest (or snapshot lost): a mapping row without a
              // snapshot is not retained - baseline is a fresh empty index.
              temp = await this.createEdgeVec();
            } else {
              // Load failed: temp was never assigned — nothing leaks.
              throw error;
            }
          }
          if (snapshotLoaded) {
            try {
              const baseline = await this.readMappingEntries();
              baselineMappingEntries = baseline.entries;
              baselineMappingAuthoritative = baseline.authoritative;
            } catch (readError) {
              // PRR-012: the snapshot instance exists on this path — a
              // rejected mapping read must not leak it.
              disposeEdgeVec(temp);
              throw readError;
            }
          } else {
            baselineMappingEntries = [];
          }
        } else {
          // Version mismatch or absent: consistent with load()'s discard
          // discipline - merge into an empty baseline.
          temp = await this.createEdgeVec();
          baselineMappingEntries = [] as Array<[number, VectorMappingMeta]>;
        }

        // IR-12 (op-aware keep/drop): a baseline entry of a snapshot docId
        // survives ONLY when its internal id STILL RESOLVES in this.idMapping
        // to the same docId (removeByDocId deletes those entries, so a remove
        // op keeps nothing) AND its (docId, chunkIndex) is not superseded by
        // an entry with a RETAINED raw vector (a new put of the same chunk
        // replaces it; the stale vector soft-deletes so it cannot crowd the
        // search k-window, PC-12). Everything else — removed docs, superseded
        // chunks — soft-deletes. A surviving baseline entry keeps its vector
        // LIVE (never soft-deleted), which is what keeps boot-loaded chunks
        // resolvable across an incremental re-put (IR-1).
        // IR-1: supersession is per (docId, chunkIndex). A baseline chunk of a
        // put docId whose chunkIndex the in-memory state re-supplies is
        // REPLACED (soft-deleted, new vector inserted); a baseline chunk whose
        // chunkIndex is absent from the in-memory state is carried forward
        // LIVE (its vector must never be soft-deleted, or the carried mapping
        // id would dangle) — this is what makes a same-tab incremental re-put
        // correct for boot-loaded entries that carry no retained raw vector.
        const superseded = new Set<string>();
        for (const [docId, op] of snapshot) {
          if (op !== 'put') continue;
          for (const [internalId, meta] of this.idMapping) {
            if (meta.docId !== docId) continue;
            // Only entries with a RETAINED raw vector are new puts of this
            // save; boot-loaded copies of the same chunks (no retained
            // vector) must not mark their own chunkIndexes superseded.
            if (this.vectorsById.has(internalId)) {
              superseded.add(`${docId}:${meta.chunkIndex}`);
            }
          }
        }

        const newMapping = new Map<number, VectorMappingMeta>();
        for (const [id, meta] of baselineMappingEntries) {
          if (!dropDocIds.has(meta.docId)) {
            newMapping.set(id, meta);
            continue;
          }
          const inMemory = this.idMapping.get(id);
          if (
            inMemory &&
            inMemory.docId === meta.docId &&
            !superseded.has(`${meta.docId}:${inMemory.chunkIndex}`)
          ) {
            // Still-owned, non-superseded saved chunk: keep live.
            newMapping.set(id, meta);
          } else {
            // Removed doc, or superseded chunk: soft-delete so the stale
            // vector cannot crowd the search k-window (PC-12).
            try {
              temp.softDelete(id);
            } catch (sdError) {
              // PRR-012: a mid-merge throw must not leak the baseline copy.
              disposeEdgeVec(temp);
              throw sdError;
            }
          }
        }

        const insertedOriginalIds: number[] = [];
        const toInsert: Array<{ vector: Float32Array; meta: VectorMappingMeta }> = [];
        for (const [docId, op] of snapshot) {
          if (op !== 'put') continue;
          for (const [internalId, meta] of this.idMapping) {
            if (meta.docId !== docId) continue;
            const carried = newMapping.get(internalId);
            if (carried !== undefined && carried.docId === meta.docId) {
              // OUR OWN entry already carried from the baseline (same id AND
              // docId): its vector is live in temp — nothing to insert.
              continue;
            }
            // PRR-002: any OTHER occupant of this id (a different doc's
            // baseline entry — the aligned-counter two-tab collision) must
            // NOT suppress our insert: fall through and re-insert with a
            // REMAPPED id, per the contract comment above this function.
            if (this.vectorsById.has(internalId) && this.vectorsById.get(internalId) !== undefined) {
              toInsert.push({ vector: this.vectorsById.get(internalId) as Float32Array, meta });
              insertedOriginalIds.push(internalId);
            } else {
              // No raw vector and no baseline carrier (defensive): skip rather
              // than write a mapping entry whose vector cannot resolve (AC3).
              console.warn(
                `[VectorIndex] Skipping mapping entry without a resolvable vector for docId ${meta.docId}`
             );
            }
          }
        }

        if (toInsert.length > 0) {
          // PC-85 (same executed probes as the live path): a fully-emptied
          // baseline (live 0 + tombstones) strands new inserts too — swap in
          // a fresh instance; newMapping is empty in that state by
          // construction.
          if (
            typeof (temp as { setCompactionThreshold?: unknown }).setCompactionThreshold === 'function' &&
            temp.liveCount() === 0 &&
            typeof temp.deletedCount === 'function' &&
            temp.deletedCount() > 0 &&
            newMapping.size === 0
          ) {
            disposeEdgeVec(temp);
            temp = this.hardenNative(await this.createEdgeVec());
          }
          let mergedIds: number[];
          try {
            // The SAME one-at-a-time insert the live path uses: the native
            // batch insert under-delivers, and this path PERSISTS the
            // index, so an under-delivery here would lose the vectors it
            // was meant to save (and map the survivors to the wrong
            // entries). The baseline is a temporary instance that is
            // disposed when the merge throws, so no id-cursor bookkeeping
            // is needed here.
            mergedIds = this.insertBatchOneByOne(
              temp,
              toInsert.map((e) => e.vector),
            );
          } catch (insertError) {
            // PRR-012: a mid-merge throw must not leak the baseline copy.
            disposeEdgeVec(temp);
            throw insertError;
          }
          for (let j = 0; j < mergedIds.length; j++) {
            newMapping.set(mergedIds[j], toInsert[j].meta);
          }
        }

        // F11 order preserved: mapping+version FIRST, then the snapshot. If
        // the snapshot write fails after the mapping row landed, restore the
        // in-memory mapping so the live instance stays consistent with the
        // still-persisted previous snapshot (IR-5).
        //
        // U1 (#275): COPY-FIRST persisted row. `persistedMapping` is an
        // immutable copy of exactly what this save writes, taken BEFORE the
        // swap (post-swap, `newMapping` IS the live map; an overlay applied
        // to it before the write would be persisted WITHOUT its vector — the
        // mapping-without-vector failure mode). The overlay below writes the
        // LIVE map only. `saveMapping()`'s default argument is `this.idMapping`,
        // so the write below passes the copy explicitly.
        const persistedMapping = new Map(newMapping);
        const previousMapping = this.idMapping;
        this.idMapping = newMapping;
        // U1: overlay — swap and reconcile in ONE synchronous block (no await
        // between them, so no put can interleave between overlay and swap).
        // Every entry of the PRE-swap live map that is not already carried in
        // the new map is a mutation registered after this save's merge loop
        // read it (a blind delta):
        //   - `!newMapping.has(id)` — not carried/inserted this save;
        //   - `this.vectorsById.has(id)` — this exact entry has an un-persisted
        //     raw vector, the marker of a not-yet-persisted put (boot-loaded
        //     and superseded entries have none, so stale entries are
        //     structurally excluded and cannot be resurrected);
        //   - the doc still has a live op, re-set after the snapshot (U1 seq:
        //     the docId is new since the snapshot, or its sequence moved) —
        //     covers new-doc puts, remove→put re-puts (whose `toInsert`
        //     discovery skipped the post-snapshot re-put), and put→put
        //     re-puts that land during the merge.
        // The overlay writes ONLY the live map; `persistedMapping` stays
        // snapshot-consistent — no mapping entry is persisted without its
        // vector in this save's snapshot (no dangling ids).
        for (const [id, meta] of previousMapping) {
          if (
            !newMapping.has(id) &&
            // Excludes ids ALREADY inserted this save under remapped ids: a
            // mid-window re-put of a snapshot doc is consumed by the
            // discovery loop (its vector lands in the merged snapshot under
            // a NEW id), so overlaying the original live id here would leave
            // a live-mapping entry whose vector only exists in the disposed
            // pre-swap instance (and a later removeByDocId softDelete on
            // that id throws). The live map must only hold ids that resolve
            // in the live index.
            !insertedOriginalIds.includes(id) &&
            this.vectorsById.has(id) &&
            this.pendingOps.has(meta.docId) &&
            (!snapshot.has(meta.docId) ||
              (this.pendingOpsSeq.get(meta.docId) ?? 0) > (snapshotSeq.get(meta.docId) ?? 0))
          ) {
            newMapping.set(id, meta);
          }
        }
        try {
          await this.saveMapping(persistedMapping);
          await temp.save(INDEX_NAME);
        } catch (writeError) {
          // IR-18: a failed merge-save must not leak the WASM baseline
          // instance (the live index keeps its own instance).
          //
          // U1 rollback: entries that registered into the live map during the
          // two write awaits must survive the restore. Capture the map that
          // was live DURING the awaits BEFORE restoring (post-swap that
          // reference is `newMapping`; the explicit capture names the intent
          // and keeps the loop honest), restore, then re-apply the SAME
          // overlay predicate with the absence test against the RESTORED
          // destination (`!previousMapping.has(id)`), retaining the raw-vector
          // and sequence guards.
          const liveDuringWrites = this.idMapping;
          this.idMapping = previousMapping;
          for (const [id, meta] of liveDuringWrites) {
            if (
              !previousMapping.has(id) &&
              this.vectorsById.has(id) &&
              this.pendingOps.has(meta.docId) &&
              (!snapshot.has(meta.docId) ||
                (this.pendingOpsSeq.get(meta.docId) ?? 0) > (snapshotSeq.get(meta.docId) ?? 0))
            ) {
              previousMapping.set(id, meta);
            }
          }
          // PRR-007: the MERGED mapping row may already be committed on disk
          // (F11 writes mapping before snapshot) — rewrite it to the
          // SNAPSHOT-PAIRED BASELINE (the row read before this save, which is
          // exactly what the still-persisted snapshot represents) so the
          // persisted pair never stays ahead of the snapshot. The in-memory
          // restore above keeps this tab's live truth, which includes the
          // not-yet-persisted inserts; those re-enter through the next save.
          try {
            await this.saveMapping(new Map(baselineMappingEntries));
          } catch {
            // Best-effort: if this also fails, the mapping write itself was
            // the original failure and the row never advanced.
          }
          disposeEdgeVec(temp);
          throw writeError;
        }

        // Swap only after both writes succeeded; dispose the old live
        // instance (same disposal pattern as load()).
        if (this.index) {
          if (typeof this.index[Symbol.dispose] === 'function') {
            this.index[Symbol.dispose]();
          } else if (typeof this.index.free === 'function') {
            this.index.free();
          }
        }
        this.index = temp;
        this.nextInternalId = this.nativeIdHighWater(temp);
        // #402: both writes succeeded, so the merged mapping (which carries
        // the other tab's rows) is complete - the authority a skipped
        // refresh revoked is restored here. It is restored only AFTER the
        // writes: a rolled-back merge left the previous, possibly incomplete,
        // mapping in place and must keep its non-authoritative outcome.
        // It is restored only when the BASELINE mapping was really read: a
        // loaded snapshot whose mapping row is missing keeps vectors that
        // the merged mapping cannot resolve.
        // A remote change that arrived during this merge leaves the mapping
        // stale, so the authority is NOT restored from the older baseline.
        this.transitionMappingOutcome(
          baselineMappingAuthoritative && this.remoteGeneration === generation ? 'loaded' : 'failed'
        );

        // Clear only the snapshotted ops/vectors; mutations made during the
        // async merge survive for the next save. U1: the clear is now
        // SEQUENCE-CONDITIONAL — a snapshot docId whose op was re-set during
        // the window (its live sequence moved past the snapshot's) survives
        // for the next save, which re-inserts its post-snapshot vectors
        // (e.g. the same-doc re-put of an existing snapshot doc).
        for (const docId of snapshot.keys()) {
          if ((this.pendingOpsSeq.get(docId) ?? 0) === (snapshotSeq.get(docId) ?? 0)) {
            this.pendingOps.delete(docId);
            // PR #285 review (PRR-014): the op is gone, so its sequence
            // entry is dead weight — prune it or the seq map grows by one
            // entry per docId ever touched, for the instance's lifetime.
            this.pendingOpsSeq.delete(docId);
          }
        }
        for (const internalId of insertedOriginalIds) {
          this.vectorsById.delete(internalId);
        }
        console.info(
          `[VectorIndex] Saved ${newMapping.size} vectors to IndexedDB (merged ${snapshot.size} local ops)`
        );
      });
      postChange();
    } catch (error) {
      throw new Error(
        `Save failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  /**
   * Read the persisted mapping rows WITHOUT mutating the in-memory mapping
   * (the merge baseline read; load() keeps its own repopulating path).
   */
  private async readMappingEntries(): Promise<{
    entries: Array<[number, VectorMappingMeta]>;
    /**
     * #402: whether the mapping row was really READ. A missing or malformed
     * row is not an empty mapping - it means the baseline is UNKNOWN, and the
     * vectors of a loaded snapshot would have no mapping entries.
     */
    authoritative: boolean;
  }> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      // PRR-003: an I/O error is NOT "there is no mapping" — resolving []
      // here made the merge treat an unreadable baseline as an empty corpus
      // and overwrite the persisted state with only this tab's pending ops.
      request.onerror = () =>
        reject(new Error(`Failed to open IndexedDB to read the persisted mapping: ${request.error}`));
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('mappings')) {
          db.createObjectStore('mappings', { keyPath: 'key' });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('mappings')) {
          db.close();
          // #402: no mappings store at all - the baseline is UNKNOWN, not
          // empty.
          resolve({ entries: [], authoritative: false });
          return;
        }
        const tx = db.transaction('mappings', 'readonly');
        const store = tx.objectStore('mappings');
        const getRequest = store.get('idMapping');
        getRequest.onsuccess = () => {
          const result = getRequest.result;
          db.close();
          if (!result || !Array.isArray(result.data)) {
            // #402: the mapping row is MISSING or malformed - the baseline is
            // not known to be complete.
            resolve({ entries: [], authoritative: false });
            return;
          }
          const entries: Array<[number, VectorMappingMeta]> = [];
          for (const item of result.data) {
            entries.push([
              item.id,
              {
                docId: item.docId,
                chunkIndex: item.chunkIndex,
                text: item.text,
                source: item.source,
                page: item.page,
                ...(item.packId !== undefined ? { packId: item.packId } : {}),
                ...(item.packVersion !== undefined ? { packVersion: item.packVersion } : {}),
              },
            ]);
          }
          resolve({ entries, authoritative: true });
        };
        getRequest.onerror = () => {
          db.close();
          reject(new Error(`Failed to read the persisted mapping: ${getRequest.error}`));
        };
      };
    });
  }

  /**
   * Persist idMapping to IndexedDB as JSON blob.
   */
  private async saveMapping(
    mapping: ReadonlyMap<number, VectorMappingMeta> = this.idMapping
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onerror = () => reject(new Error('Failed to open IndexedDB for mapping save'));

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('mappings')) {
          db.createObjectStore('mappings', { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('mappings', 'readwrite');
        const store = tx.objectStore('mappings');

        const mappingArray = Array.from(mapping.entries()).map(([id, meta]) => ({
          id,
          docId: meta.docId,
          chunkIndex: meta.chunkIndex,
          text: meta.text,
          source: meta.source,
          page: meta.page,
          ...(meta.packId !== undefined ? { packId: meta.packId } : {}),
          ...(meta.packVersion !== undefined ? { packVersion: meta.packVersion } : {}),
        }));

        store.put({ key: 'idMapping', data: mappingArray });
        store.put({ key: 'version', version: VECTOR_INDEX_VERSION });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        // C16: preserve the raw error identity (e.g. QuotaExceededError) as
        // cause, and never leave the save promise pending on abort.
        tx.onabort = () => {
          db.close();
          reject(new Error('Failed to save idMapping (aborted)', { cause: tx.error ?? undefined }));
        };
        tx.onerror = () => {
          db.close();
          reject(new Error('Failed to save idMapping', { cause: tx.error }));
        };
      };
    });
  }

  /**
   * Load idMapping from IndexedDB.
   */
  private async loadMapping(): Promise<boolean> {
    // #402: reset before the read — a stale outcome from an earlier call must
    // never be mistaken for this call's result.
    this.mappingOutcome = 'unknown';
    return new Promise((resolve) => {
      const request = indexedDB.open(DB_NAME, 1);

      request.onerror = () => {
        if (this.disposed) {
          resolve(false);
          return;
        }
        // PRR-004: never wipe live state (unsaved local ops' metadata lives
        // only here) on a read failure during a refresh.
        if (this.pendingOps.size > 0) {
          resolve(false);
          return;
        }
        // IndexedDB might not exist yet, which is fine
        this.idMapping.clear();
        // #402: the mapping could NOT be read, so its emptiness says nothing
        // about the vectors — the read outcome is unknown.
        this.mappingOutcome = 'unknown';
        resolve(true);
      };

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('mappings')) {
          db.createObjectStore('mappings', { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('mappings')) {
          db.close();
          if (this.pendingOps.size > 0) {
            resolve(false);
            return;
          }
          this.idMapping.clear();
          this.mappingOutcome = 'unknown';
          resolve(true);
          return;
        }

        const tx = db.transaction('mappings', 'readonly');
        const store = tx.objectStore('mappings');
        const getRequest = store.get('idMapping');

        getRequest.onsuccess = () => {
          const result = getRequest.result;
          // PRR-004: single sync apply — guard immediately before the only
          // mutation, so an unsaved local op interleaved during the awaits
          // cannot be wiped (no await between this check and the writes).
          if (this.pendingOps.size > 0) {
            db.close();
            resolve(false);
            return;
          }
          if (result && result.data) {
            this.idMapping.clear();
            for (const item of result.data) {
              this.idMapping.set(item.id, {
                docId: item.docId,
                chunkIndex: item.chunkIndex,
                text: item.text,
                source: item.source,
                page: item.page,
                ...(item.packId !== undefined ? { packId: item.packId } : {}),
                ...(item.packVersion !== undefined ? { packVersion: item.packVersion } : {}),
              });
            }
            // #402: the mapping row was read and applied, so it is authoritative.
            this.mappingOutcome = 'authoritative';
          } else {
            this.idMapping.clear();
            // #402: the read SUCCEEDED and there is no mapping data, so the
            // corpus has no resolvable vectors — authoritative emptiness.
            this.mappingOutcome = 'empty';
          }
          db.close();
          resolve(true);
        };

        getRequest.onerror = () => {
          db.close();
          if (this.pendingOps.size > 0) {
            resolve(false);
            return;
          }
          this.idMapping.clear();
          // #402: the mapping read FAILED — emptiness is unknown, not wiped.
          this.mappingOutcome = 'unknown';
          resolve(true);
        };
      };
    });
  }

  /**
   * Read the persisted content version from IndexedDB WITHOUT loading the
   * native EdgeVec blob. Return contract:
   *  - `null`  → there is nothing to check: IndexedDB is unavailable, or the
   *    store is fresh-empty (no version row AND no idMapping row — U6)
   *              (some test contexts) OR the database did not exist before this
   *              call (a brand-new install with no prior corpus). The caller
   *              skips the version check and proceeds with the normal load path.
   *  - `0`     → a mappings store ALREADY EXISTED (pre-upgrade DB) but has no
   *              version key. This is the signature of a pre-v2 index (v1,
   *              mean-pooled) — treated as incompatible and forced through the
   *              re-index path (F9).
   *  - number  → the persisted version (compare to VECTOR_INDEX_VERSION).
   *  - rejects → an IndexedDB I/O error (open/get failed): the save-merge
   *              fails closed on it; load() converts it to "not loaded"
   *              (never to a version decision).
   *
   * The fresh-install distinction is critical: opening a non-existent DB fires
   * `onupgradeneeded` with `oldVersion === 0`, which would otherwise create the
   * store as a read side-effect and then (finding no version row) look
   * indistinguishable from a pre-v2 upgrade — producing a spurious re-index
   * notice for every new user (PRR-001).
   */
  private async readPersistedVersion(): Promise<number | null> {
    // In environments without IndexedDB, return null so the caller proceeds.
    if (typeof indexedDB === 'undefined') {
      return null;
    }
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      // Track whether the DB (and thus the mappings store) existed BEFORE this
      // open call. A brand-new DB fires onupgradeneeded with oldVersion 0.
      let createdFresh = false;

      // PRR-003: an I/O error is NOT "there is nothing to check" — the
      // save-merge must fail closed on it rather than merge into what it
      // believes is a fresh empty corpus.
      request.onerror = () =>
        reject(new Error(`Failed to open IndexedDB to read the persisted index version: ${request.error}`));

      request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
        createdFresh = event.oldVersion === 0;
        const db = request.result;
        if (!db.objectStoreNames.contains('mappings')) {
          db.createObjectStore('mappings', { keyPath: 'key' });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        // Fresh install (DB did not exist before): nothing to re-index.
        if (createdFresh) {
          db.close();
          resolve(null);
          return;
        }
        if (!db.objectStoreNames.contains('mappings')) {
          db.close();
          // Pre-existing DB but no mappings object store → pre-v2 shape.
          resolve(0);
          return;
        }
        const tx = db.transaction('mappings', 'readonly');
        const store = tx.objectStore('mappings');
        const getReq = store.get('version');
        getReq.onsuccess = () => {
          const v = getReq.result?.version;
          if (typeof v === 'number') {
            db.close();
            resolve(v);
            return;
          }
          // U6 (#268): a MISSING version row is ambiguous — a fresh empty
          // store (nothing ever stored) or a genuine pre-v2 (v1) corpus
          // (idMapping rows exist). Disambiguate by consulting the idMapping
          // row itself: present → pre-v2 corpus (resolve 0 → the mismatch
          // check forces the re-index, exactly as before); absent → fresh
          // empty store (resolve null → load()'s null branch loads without
          // warning or flag, so a fresh install no longer claims the corpus
          // was discarded).
          const mapReq = store.get('idMapping');
          mapReq.onsuccess = () => {
            db.close();
            resolve(mapReq.result ? 0 : null);
          };
          mapReq.onerror = () => {
            db.close();
            reject(new Error(`Failed to read the persisted idMapping row: ${mapReq.error}`));
          };
        };
        getReq.onerror = () => {
          db.close();
          reject(new Error(`Failed to read the persisted index version: ${getReq.error}`));
        };
      };
    });
  }

  /**
   * Mark the stored corpus as needing re-indexing (version mismatch). Sets a
   * localStorage flag the UI reads once and clears on notice dismissal.
   */
  private flagReindexRequired(): void {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(REINDEX_FLAG_KEY, '1');
      }
    } catch {
      /* private mode / storage disabled — non-fatal */
    }
  }

  /**
   * Load the index from IndexedDB using EdgeVec's native load.
   *
   * The persisted content version is checked BEFORE the native EdgeVec blob is
   * loaded: on mismatch we skip the load entirely (avoiding a stale v1 HNSW
   * graph whose internal IDs would not match a v2 mapping), flag a re-index,
   * and return false so the index is treated as empty. This is the F9 re-index
   * path — triggered by the CLS-pooling change, which moves the embedding
   * space and makes existing vectors incompatible.
   *
   * @returns true if a saved index was loaded, false if no saved index exists
   */
  /** Serialized remote refresh (PRR-004). */
  private scheduleRefresh(): void {
    if (this.refreshRunning) {
      this.refreshQueued = true;
      return;
    }
    this.refreshRunning = true;
    void this.load()
      .catch((error: unknown) => console.warn('[VectorIndex] remote refresh failed:', error))
      .finally(() => {
        this.refreshRunning = false;
        if (this.refreshQueued) {
          this.refreshQueued = false;
          if (!this.disposed && this.pendingOps.size === 0) this.scheduleRefresh();
        }
      });
  }

  load(): Promise<boolean> {
    return withStoreLock(`${DB_NAME}-save`, () => this.loadWithLockHeld());
  }

  private async loadWithLockHeld(): Promise<boolean> {
    if (this.index === null) {
      throw new Error('VectorIndex not initialized');
    }
    // #402: the generation this read starts from. If a remote change arrives
    // while it is in flight, the baseline it read predates that change and
    // must not restore the authority.
    const generation = this.remoteGeneration;

    // F9: check the persisted content version BEFORE loading the native blob.
    // `null` means nothing is stored to check (no IndexedDB, or a fresh-empty
    // store per U6) — proceed with
    // the normal load path. Any non-null value that isn't VECTOR_INDEX_VERSION —
    // including 0 (a pre-v2/v1 store with no version key, i.e. mean-pooled
    // vectors from a previous build) — is incompatible and MUST be discarded so
    // a CLS-pooling client never loads mean-pooled vectors.
    let persistedVersion: number | null;
    try {
      persistedVersion = await this.readPersistedVersion();
      if (this.disposed) return false;
    } catch (error) {
      // A transient read failure must never fabricate a version decision:
      // log and treat the load as "no saved index" (the same outcome the
      // previous resolve-on-error behavior produced), never as a mismatch.
      // #402: the mapping is left EMPTY here while the snapshot may still
      // hold vectors, so this is 'failed' (unknown), not 'fresh-empty' — a
      // consumer that reads "no vectors for this doc" must not act on it.
      console.error('[VectorIndex] Failed to read the persisted version; not loading:', error);
      this.transitionMappingOutcome('failed');
      return false;
    }
    if (persistedVersion !== null && persistedVersion !== VECTOR_INDEX_VERSION) {
      console.warn(
        `[VectorIndex] Stored index version ${persistedVersion === 0 ? '1 (pre-versioned)' : persistedVersion} ` +
        `is incompatible with current version ${VECTOR_INDEX_VERSION} (embedding space changed). ` +
        `Discarding stored index — re-add documents to rebuild the search index.`
      );
      // #402: the live state (mapping + index) must never claim an
      // authoritative EMPTY mapping while the live index still holds vectors:
      // every document would then look vector-less, and a replacement would
      // destroy a healthy one. Two live states are distinguished:
      //
      //  - the live corpus is INTACT (this is a refresh, and the stored
      //    corpus was replaced by another tab with an incompatible one): the
      //    live mapping still describes the live index, so it stays
      //    authoritative. The stored corpus is gone; this tab's is not.
      //  - the live corpus is EMPTY but a local operation is pending: that
      //    operation's metadata lives ONLY in the live mapping, so the mapping
      //    is preserved - and it stays authoritative only if it WAS (a failed
      //    read leaves it incomplete, and promoting an incomplete mapping
      //    would make a healthy document look vector-less).
      const liveVectors = this.index !== null && this.index.liveCount() > 0;
      if (this.disposed) return false;
      if (liveVectors) {
        // #402: the STORED corpus is incompatible (it will be discarded on the
        // next load), so the re-index notice still applies - the base
        // implementation flagged every mismatch.
        this.flagReindexRequired();
        // The live vectors do NOT prove the live mapping is complete: a
        // failed mapping read leaves the previous snapshot live with an
        // incomplete mapping. The prior authority state is preserved - an
        // unknown mapping is never promoted because vectors exist.
        this.transitionMappingOutcome(this.isMappingAuthoritative() ? 'loaded' : 'failed');
        return false;
      }
      if (this.pendingOps.size > 0) {
        this.transitionMappingOutcome(this.isMappingAuthoritative() ? 'loaded' : 'failed');
        this.flagReindexRequired();
        return false;
      }
      this.idMapping.clear();
      // #402: the corpus was discarded ON PURPOSE, so the empty mapping is
      // the authoritative answer: those vectors really are gone - UNLESS a
      // remote change arrived while the version was being read, in which case
      // this result predates that change and must not restore the authority.
      this.transitionMappingOutcome(this.remoteGeneration === generation ? 'version-discarded' : 'failed');
      this.flagReindexRequired();
      return false;
    }
    let loadedIndex: EdgeVec | null = null;
    let ownsLoadedIndex = false;
    const disposeTemporaryIndex = (): void => {
      if (loadedIndex && ownsLoadedIndex) {
        ownsLoadedIndex = false;
        disposeEdgeVec(loadedIndex);
      }
    };

    try {
      // Use EdgeVec's native static load method (FIX #1)
      loadedIndex = this.hardenNative(await EdgeVec.load(INDEX_NAME));
      ownsLoadedIndex = Boolean(loadedIndex);
      if (this.disposed) {
        disposeTemporaryIndex();
        return false;
      }

      if (!loadedIndex) {
        console.info('[VectorIndex] No saved index found in IndexedDB');
        // #402: a missing stored snapshot says NOTHING about the LIVE state
        // on a refresh - the live index and its mapping are RETAINED. The
        // prior outcome is preserved, and an incomplete live mapping is
        // never promoted to "authoritative, nothing there" (that would let a
        // healthy document look vector-less). At the FIRST load there is no
        // live corpus at all, so the empty mapping is the truthful answer.
        if (this.loadOutcome === 'unknown' && this.remoteGeneration === generation) {
          this.transitionMappingOutcome('fresh-empty');
        } else if (!this.isMappingAuthoritative() || this.remoteGeneration !== generation) {
          this.transitionMappingOutcome('failed');
        }
        return false;
      }

      // Load mapping FIRST — if this fails, we dispose loadedIndex and keep old index intact
      const mappingApplied = await this.loadMapping();
      if (this.disposed) {
        disposeTemporaryIndex();
        return false;
      }
      if (!mappingApplied) {
        // PRR-004: unsaved local ops arrived during the refresh read — abort
        // the swap so their metadata is not wiped; the next save merges.
        disposeTemporaryIndex();
        if (this.disposed) return false;
        // #402: the mapping was not applied, so the mapping's emptiness is
        // UNKNOWN, not a statement that the vectors were wiped.
        this.transitionMappingOutcome('failed');
        return false;
      }

      // A disposal can happen while the mapping read is awaited. The loaded
      // WASM instance belongs to this load until it is safely installed.
      if (this.disposed) {
        disposeTemporaryIndex();
        return false;
      }
      // Only assign index after mapping loads successfully
      if (this.index) {
        disposeEdgeVec(this.index);
      }
      this.index = loadedIndex;
      ownsLoadedIndex = false;
      this.nextInternalId = this.nativeIdHighWater(loadedIndex);
      // #402: the snapshot loaded, but the MAPPING read decides whether the
      // mapping's emptiness is meaningful. 'authoritative' = the mapping row
      // was read and applied, so hasDocEntries() reflects the snapshot.
      // 'empty' = the read succeeded with no mapping row WHILE a snapshot
      // exists, so vectors are present but unreachable and hasDocEntries()
      // cannot be trusted -> 'failed' (unknown), never a wiped corpus.
      // A remote change that arrived during this read leaves the mapping
      // stale, so the authority is NOT restored from the older baseline.
      this.transitionMappingOutcome(
        this.mappingOutcome === 'authoritative' && this.remoteGeneration === generation
          ? 'loaded'
          : 'failed'
      );
      if (this.disposed) return false;

      console.info(`[VectorIndex] Loaded ${this.size()} vectors from IndexedDB`);
      return true;
    } catch (error) {
      if (this.disposed) {
        disposeTemporaryIndex();
        return false;
      }
      // F17: a "not found" rejection is the expected fresh-boot case (no saved
      // index yet). The edgevec stub now rejects on miss (matching the real
      // backend), so log it at info level rather than error — a fresh boot with
      // no prior index must not produce an ERR_CORRUPTION console error. Any
      // other failure (genuine deserialization/corruption) still logs as error.
      const message = error instanceof Error ? error.message : String(error);
      this.bootSnapshotLoadFailed = this.booting && !/not found/i.test(message)
        ? error
        : null;
      // m3: match case-insensitively so a future backend message variant
      // ("Not Found" / "NOT FOUND") still routes to the benign fresh-boot path.
      if (/not found/i.test(message)) {
        console.info('[VectorIndex] No saved index found (fresh boot).');
        // #402: the stored snapshot genuinely does not exist - but on a
        // refresh the LIVE corpus is retained, so the prior outcome stands
        // (an incomplete live mapping is never promoted to authoritative).
        if (this.loadOutcome === 'unknown' && this.remoteGeneration === generation) {
          this.transitionMappingOutcome('fresh-empty');
        } else if (!this.isMappingAuthoritative() || this.remoteGeneration !== generation) {
          this.transitionMappingOutcome('failed');
        }
      } else {
        console.error('[VectorIndex] Load failed:', error);
        // #402: the snapshot could not be READ. The mapping is empty, but
        // that is UNKNOWN — a consumer reading "no vectors for this doc"
        // must not act on it.
        this.transitionMappingOutcome('failed');
      }
      // A load may fail before installation; after publication, only this.index
      // owns the instance and catch cleanup must not free it as a temporary.
      disposeTemporaryIndex();
      // Return false on load failure - index remains empty but usable
      return false;
    }
  }

  /**
   * #402: bumped by every remote change. A load or a merge captures it when
   * it starts and only restores the authority if it is unchanged when it
   * completes: a read whose baseline predates a remote change must not
   * restore the authority from that stale baseline.
   */
  private remoteGeneration = 0;

  /**
   * #402: the live mapping is STALE - another tab changed the corpus while
   * this tab had unsaved local work, so the refresh was skipped. The
   * authority claim is revoked: "no vector entries" could now mean "this tab
   * has not seen the document yet", and a replacement on that signal would
   * destroy the other tab's healthy document.
   *
   * The authority is restored by the next successful merge-save (the merged
   * mapping carries the other tab's rows) or by the next load.
   */
  markMappingStale(): void {
    this.transitionMappingOutcome('failed');
  }

  /**
   * Central authority transition: all outcome writes and all authority
   * notifications pass through this method.
   */
  private transitionMappingOutcome(outcome: VectorLoadOutcome, allowDisposed = false): void {
    if (this.disposed && !allowDisposed) return;
    const wasAuthoritative = this.isMappingAuthoritative();
    this.loadOutcome = outcome;
    const isAuthoritative = this.isMappingAuthoritative();
    if (wasAuthoritative !== isAuthoritative) this.mappingAuthorityGeneration += 1;
    if (this.disposed) return;
    if (isAuthoritative && !wasAuthoritative) {
      const transitionGeneration = this.mappingAuthorityGeneration;
      for (const listener of this.mappingAuthorityListeners) {
        if (
          this.disposed ||
          !this.isMappingAuthoritative() ||
          this.mappingAuthorityGeneration !== transitionGeneration
        ) {
          return;
        }
        try {
          listener(true);
        } catch (error) {
          console.warn('[VectorIndex] Mapping authority listener failed:', error);
        }
        // A callback may synchronously revoke authority and then restore it.
        // In that case the nested transition delivered the new true event; do
        // not continue this now-stale notification pass or emit duplicates.
        if (
          this.disposed ||
          !this.isMappingAuthoritative() ||
          this.mappingAuthorityGeneration !== transitionGeneration
        ) {
          return;
        }
      }
    }
  }

  /** Subscribe to mapping authority transitions and replay the current state. */
  onMappingAuthority(listener: MappingAuthorityListener): () => void {
    if (this.disposed) return () => undefined;
    this.mappingAuthorityListeners.add(listener);
    try {
      listener(this.isMappingAuthoritative());
    } catch (error) {
      // Keep the subscription active and return its disposer: a failed replay
      // must neither escape to callers nor leave them without an unsubscribe.
      console.warn('[VectorIndex] Mapping authority listener failed:', error);
    }
    return () => this.mappingAuthorityListeners.delete(listener);
  }

  /**
   * Whether the current mapping is AUTHORITATIVE about which documents hold
   * vector entries (#402).
   *
   * `hasDocEntries()` answers false for every document when the mapping is
   * empty. That is only meaningful when the mapping was really loaded: a read
   * that FAILED leaves the mapping empty while the snapshot may still hold
   * vectors, and a consumer that reads "no vectors for this document" from
   * that state would destroy a healthy document.
   *
   * Authoritative states:
   * - 'loaded': the snapshot loaded AND its mapping row was read and applied.
   * - 'version-discarded': the stored corpus was discarded on purpose (the
   *   vectors really are gone).
   * - 'fresh-empty': there is no stored snapshot at all, so there are no
   *   vectors to resolve.
   *
   * NOT authoritative: 'failed' (a read failed) and 'unknown' (no load has
   * completed yet) — consumers must fail closed.
   */
  isMappingAuthoritative(): boolean {
    return (
      this.loadOutcome === 'loaded' ||
      this.loadOutcome === 'version-discarded' ||
      this.loadOutcome === 'fresh-empty'
    );
  }

  /**
   * The outcome of the last load attempt (#402), for diagnostics and tests.
   */
  getLoadOutcome(): VectorLoadOutcome {
    return this.loadOutcome;
  }

  /**
   * Whether the loaded mapping holds any entry for a document id (#270 AC6
   * vector-side health probe). Mapping rows only survive a successful
   * snapshot load, so a wiped/lost vector store answers false at boot and the
   * pack health pass clears the embedded flag.
   */
  hasDocEntries(docId: string): boolean {
    for (const meta of this.idMapping.values()) {
      if (meta.docId === docId) return true;
    }
    return false;
  }

  /** Count live mapping rows that belong to one document. */
  docEntryCount(docId: string): number {
    let count = 0;
    for (const metadata of this.idMapping.values()) {
      if (metadata.docId === docId) count += 1;
    }
    return count;
  }

  /**
   * The live entries of one document, each with the chunk index it covers.
   *
   * The id is the internal id as the string `removeEntriesByIds` accepts.
   * The CHUNK INDEX is what says which chunk an entry covers, so a caller
   * can tell the entries it replaces (the chunks it re-embeds) from the
   * entries it must leave alone (a concurrent writer's entry for a chunk
   * this document does not have).
   */
  docEntries(docId: string): Array<{ id: string; chunkIndex: number }> {
    const entries: Array<{ id: string; chunkIndex: number }> = [];
    for (const [internalId, metadata] of this.idMapping) {
      if (metadata.docId === docId) {
        entries.push({ id: String(internalId), chunkIndex: metadata.chunkIndex });
      }
    }
    return entries;
  }

  /**
   * Snapshot the full restorable entries for one document.
   *
   * Each id is the internal id accepted by `removeEntriesByIds`, paired with
   * the mapping metadata and retained vector for that same id. Mappings whose
   * raw vector is unavailable are skipped because they cannot be restored.
   */
  docEntrySnapshots(docId: string): Array<{ id: string; entry: EmbeddingEntry }> {
    const snapshots: Array<{ id: string; entry: EmbeddingEntry }> = [];
    for (const [internalId, metadata] of this.idMapping) {
      if (metadata.docId !== docId) continue;
      const vector = this.vectorsById.get(internalId);
      if (vector === undefined) continue;
      snapshots.push({
        id: String(internalId),
        entry: {
          docId: metadata.docId,
          chunkIndex: metadata.chunkIndex,
          vector: vector.slice(),
          ...(metadata.text !== undefined ? { text: metadata.text } : {}),
          ...(metadata.source !== undefined ? { source: metadata.source } : {}),
          ...(metadata.page !== undefined ? { page: metadata.page } : {}),
          ...(metadata.packId !== undefined ? { packId: metadata.packId } : {}),
          ...(metadata.packVersion !== undefined ? { packVersion: metadata.packVersion } : {}),
        },
      });
    }
    return snapshots;
  }

  /**
   * Get the number of vectors in the index.
   */
  size(): number {
    return this.index?.liveCount() ?? this.idMapping.size;
  }

  /**
   * Dispose of the index and release WASM resources.
   */
  dispose(): void {
    this.disposed = true;
    this.lifecycleGeneration += 1;
    this.channelUnsub?.();
    this.channelUnsub = null;

    if (this.index !== null) {
      // Free WASM resources using Symbol.dispose or free()
      if (typeof this.index[Symbol.dispose] === 'function') {
        this.index[Symbol.dispose]();
      } else if (typeof this.index.free === 'function') {
        this.index.free();
      }
      this.index = null;
    }

    this.idMapping.clear();
    this.nextInternalId = 0;
    this.ready = false;
    this.initPromise = null;
    // #402: the mapping is empty because the index was disposed, which says
    // nothing about the stored corpus.
    this.transitionMappingOutcome('unknown', true);
    this.mappingOutcome = 'unknown';
    this.mappingAuthorityListeners.clear();

    VectorIndex.instance = null;
  }
}

/**
 * Convenience function to get the VectorIndex instance.
 */
export function getVectorIndex(): VectorIndex {
  return VectorIndex.getInstance();
}
