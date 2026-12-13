/**
 * #409 C6: boot-window authority, cleanup and transition contracts.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { VectorIndex, VECTOR_INDEX_VERSION } from './vector-index';

const h = vi.hoisted(() => ({
  subscribers: [] as Array<() => void>,
  loadQueue: [] as Array<Promise<unknown>>,
  loadCalls: 0,
  failWasmInit: false,
  failSnapshotLoad: false,
  insertedBeforeFailure: false,
  // The native batch insert under-delivers: it lands N-1 of N vectors and
  // drops the FIRST input (the shipped edgevec 0.6.0, at the production
  // dimension and configuration). The mock reproduces exactly that.
  batchUnderDelivers: false,
  // The Nth single insert faults AFTER it advanced the native's cursor and
  // recorded the id - the repository's own batch-path mock models the same
  // shape (`insertedBeforeFailure`), and the fallback's sequential inserts
  // have to survive it.
  failInsertAtCall: null as number | null,
  // The persisted snapshot is ABSENT: the save merge builds a fresh
  // baseline (the real `EdgeVec.load` either resolves an instance or
  // rejects - it never resolves null).
  loadNotFound: false,
  mapping: [] as Array<{ id: number; docId: string; chunkIndex: number }>,
  setMappingRead: undefined as undefined | (() => void),
  reset() {
    this.subscribers = [];
    this.loadQueue = [];
    this.loadCalls = 0;
    this.failWasmInit = false;
    this.failSnapshotLoad = false;
    this.insertedBeforeFailure = false;
    this.batchUnderDelivers = false;
    this.failInsertAtCall = null;
    this.loadNotFound = false;
    this.mapping = [];
    this.setMappingRead = undefined;
  },
}));

vi.mock('../storage/cross-tab-channel', () => ({
  createStoreChannel: () => ({
    postChange: vi.fn(),
    onRemoteChange: (callback: () => void) => {
      h.subscribers.push(callback);
      return () => { h.subscribers = h.subscribers.filter((entry) => entry !== callback); };
    },
  }),
}));

const edgeInstances: Array<{ free: ReturnType<typeof vi.fn>; liveCount: ReturnType<typeof vi.fn>; softDelete: ReturnType<typeof vi.fn>; insert: ReturnType<typeof vi.fn>; insertBatchWithProgress: ReturnType<typeof vi.fn>; nextId: number; insertedIds: number[]; insertCalls: number }> = [];
vi.mock('edgevec', () => {
  const init = vi.fn(async () => {
    if (h.failWasmInit) throw new Error('wasm boot failed');
  });
  const load = vi.fn(async () => {
    h.loadCalls += 1;
    if (h.failSnapshotLoad) {
      throw new Error('corrupt snapshot');
    }
    if (h.loadNotFound) {
      throw new Error('index not found');
    }
    return h.loadQueue.shift() ?? null;
  });
  const EdgeVec = vi.fn(function () {
    const instance = {
      free: vi.fn(),
      nextId: 0,
      insertCalls: 0,
      deletedIds: new Set<number>(),
      liveCount: vi.fn(function (this: { nextId: number; deletedIds: Set<number> }) { return this.nextId - this.deletedIds.size; }),
      softDelete: vi.fn(function (this: { deletedIds: Set<number> }, id: number) { this.deletedIds.add(id); return true; }),
      canInsert: vi.fn(() => true),
      insert: vi.fn(function (this: { nextId: number; insertedIds: number[]; insertCalls: number }) {
        const id = this.nextId++;
        this.insertedIds.push(id);
        const call = this.insertCalls++;
        if (h.insertedBeforeFailure && id === 1) throw new Error('batch fault after mutation');
        if (h.failInsertAtCall !== null && call === h.failInsertAtCall) {
          throw new Error('sequential insert fault after mutation');
        }
        return id;
      }),
      // The NATIVE batch insert, modelled the way the real one allocates: the
      // ids come from the index's own cursor, contiguously, and the cursor
      // advances. (This is the repository's KEY invariant, pinned by
      // web_ui/src/lib/search/vector-index.test.ts.)
      insertBatchWithProgress: vi.fn((vectors: Float32Array[]) => {
        if (h.batchUnderDelivers) {
          // The native's real behaviour: the FIRST input's id is consumed
          // but its vector never lands, so the ids it reports belong to the
          // inputs AFTER it.
          const landed = vectors.slice(1);
          const ids = BigUint64Array.from(landed.map((_, i) => BigInt(instance.nextId + 1 + i)));
          instance.nextId += vectors.length;
          instance.insertedIds.push(...Array.from(ids, Number));
          return { inserted: landed.length, total: vectors.length, ids, free: vi.fn() };
        }
        const ids = BigUint64Array.from(vectors.map((_, i) => BigInt(instance.nextId + i)));
        instance.nextId += vectors.length;
        instance.insertedIds.push(...Array.from(ids, Number));
        if (h.insertedBeforeFailure) throw new Error('batch fault after mutation');
        return { inserted: vectors.length, total: vectors.length, ids, free: vi.fn() };
      }),
      insertedIds: [] as number[],
      save: vi.fn(async () => undefined),
    };
    edgeInstances.push(instance);
    return instance;
  }) as unknown as { new (config: unknown): (typeof edgeInstances)[number]; load: typeof load };
  EdgeVec.load = load;
  const EdgeVecConfig = vi.fn(function (this: Record<string, unknown>) { this.free = vi.fn(); });
  return { default: init, EdgeVec, EdgeVecConfig, load, __esModule: true };
});

function installIdb(version = VECTOR_INDEX_VERSION, mappingRead?: Promise<void>): void {
  const fake = {
    open: vi.fn(() => {
      const request: Record<string, unknown> = {
        result: {
          objectStoreNames: { contains: () => true },
          close: vi.fn(),
          transaction: () => {
            const tx: Record<string, unknown> = {};
            tx.objectStore = () => ({
              get: (key: string) => {
                const result: Record<string, unknown> = {
                  result: key === 'version'
                    ? { version }
                    : { data: h.mapping },
                };
                const deliver = () => (result.onsuccess as (() => void) | null)?.();
                if (key === 'idMapping' && mappingRead) mappingRead.then(deliver);
                else queueMicrotask(deliver);
                return result;
              },
              put: vi.fn(() => queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.())),
            });
            return tx;
          },
        },
      };
      queueMicrotask(() => (request.onsuccess as (() => void) | null)?.());
      return request;
    }),
  };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: fake });
}

beforeEach(() => {
  h.reset();
  edgeInstances.length = 0;
  vi.clearAllMocks();
  installIdb();
});
afterEach(() => {
  VectorIndex.getInstance().dispose();
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('#409 C6: vector index boot authority', () => {
  test('loaded, fresh-empty, version-discarded and failed loads preserve their authority meaning', async () => {
    const fresh = VectorIndex.getInstance();
    h.loadQueue = [Promise.resolve(null)];
    await fresh.initialize();
    expect(fresh.getLoadOutcome()).toBe('fresh-empty');
    fresh.dispose();

    installIdb(VECTOR_INDEX_VERSION - 1);
    const discarded = VectorIndex.getInstance();
    await discarded.initialize();
    expect(discarded.getLoadOutcome()).toBe('version-discarded');
    discarded.dispose();

    installIdb();
    h.mapping = [{ id: 81, docId: 'loaded-doc', chunkIndex: 0 }];
    h.loadQueue = [Promise.resolve({ free: vi.fn(), liveCount: () => 1 })];
    const loaded = VectorIndex.getInstance();
    await loaded.initialize();
    expect(loaded.getLoadOutcome()).toBe('loaded');
    expect(loaded.hasDocEntries('loaded-doc')).toBe(true);
    loaded.dispose();
  });

  test('a hard snapshot failure leaves boot unready and retryable', async () => {
    const index = VectorIndex.getInstance();
    const edgevec = await import('edgevec');
    (edgevec as unknown as { load: ReturnType<typeof vi.fn> }).load.mockRejectedValueOnce(new Error('corrupt snapshot'));
    await expect(index.initialize()).rejects.toThrow('boot snapshot load failed');
    expect(index.isReady()).toBe(false);
    expect(index.getLoadOutcome()).toBe('failed');
    expect(h.subscribers).toHaveLength(0);
    h.failSnapshotLoad = false;
    h.loadQueue = [Promise.resolve(null)];
    await index.initialize();
    expect(index.isReady()).toBe(true);
  });

  test('a boot-time generation change remains ready but non-authoritative until reconciliation', async () => {
    const boot = defer<null>();
    const reconciliation = defer<{ free: ReturnType<typeof vi.fn>; liveCount: () => number }>();
    installIdb(VECTOR_INDEX_VERSION);
    h.loadQueue = [boot.promise, reconciliation.promise];
    h.mapping = [{ id: 81, docId: 'foreign-doc', chunkIndex: 0 }];
    const index = VectorIndex.getInstance();
    const init = index.initialize();
    await vi.waitFor(() => expect(h.loadCalls).toBe(1));
    await vi.waitFor(() => expect(h.subscribers).toHaveLength(1));
    h.subscribers[0]();
    h.subscribers[0]();
    expect(h.loadCalls).toBe(1);
    expect(index.isMappingAuthoritative()).toBe(false);
    boot.resolve(null);
    await init;
    expect(index.isReady()).toBe(true);
    expect(index.isMappingAuthoritative()).toBe(false);
    await vi.waitFor(() => expect(h.loadCalls).toBe(2));
    reconciliation.resolve({ free: vi.fn(), liveCount: () => 1 });
    await vi.waitFor(() => expect(index.isMappingAuthoritative()).toBe(true));
    expect(index.hasDocEntries('foreign-doc')).toBe(true);
  });

  test('disposal during the mapping await prevents readiness and frees the loaded instance', async () => {
    const mappingRead = defer<void>();
    installIdb(VECTOR_INDEX_VERSION, mappingRead.promise);
    const loaded = { free: vi.fn(), liveCount: () => 1 };
    h.loadQueue = [Promise.resolve(loaded)];
    const index = VectorIndex.getInstance();
    const init = index.initialize();
    await vi.waitFor(() => expect(h.loadCalls).toBe(1));
    await Promise.resolve();
    index.dispose();
    mappingRead.resolve();
    await init;
    expect(index.isReady()).toBe(false);
    expect(index.isMappingAuthoritative()).toBe(false);
    expect(loaded.free).toHaveBeenCalledTimes(1);
  });

  test('a hard EdgeVec.load failure leaves the index unready and retryable', async () => {
    const index = VectorIndex.getInstance();
    const edgevec = await import('edgevec');
    (edgevec as unknown as { load: ReturnType<typeof vi.fn> }).load.mockRejectedValueOnce(new Error('corrupt snapshot'));
    await expect(index.initialize()).rejects.toThrow('boot snapshot load failed');
    expect(index.isReady()).toBe(false);
    expect(index.getLoadOutcome()).toBe('failed');
    expect(h.subscribers).toHaveLength(0);
    h.loadQueue = [Promise.resolve(null)];
    await index.initialize();
    expect(index.isReady()).toBe(true);
    expect(h.subscribers).toHaveLength(1);
  });

  test('boot failure can be retried with one remote subscription and initialize is idempotent', async () => {
    h.loadQueue = [Promise.resolve(null)];
    const index = VectorIndex.getInstance();
    // Fail WASM initialization before a database load; retry should recreate it.
    h.failWasmInit = true;
    await expect(index.initialize()).rejects.toThrow('wasm boot failed');
    expect(h.subscribers).toHaveLength(0);
    h.failWasmInit = false;
    installIdb(VECTOR_INDEX_VERSION);
    await Promise.all([index.initialize(), index.initialize()]);
    expect(h.subscribers).toHaveLength(1);
  });

  test('authority subscriptions replay and fire for every authoritative outcome and merge restoration', async () => {
    const listener = vi.fn();
    const index = VectorIndex.getInstance();
    h.loadQueue = [Promise.resolve(null)];
    await index.initialize();
    const unsubscribe = index.onMappingAuthority(listener);
    expect(listener).toHaveBeenLastCalledWith(true);

    listener.mockClear();
    index.markMappingStale();
    h.loadQueue = [Promise.resolve({ free: vi.fn(), liveCount: () => 1 })];
    h.mapping = [{ id: 14, docId: 'loaded-doc', chunkIndex: 0 }];
    await index.load();
    expect(listener).toHaveBeenLastCalledWith(true);

    listener.mockClear();
    index.markMappingStale();
    h.loadQueue = [Promise.resolve({ free: vi.fn(), liveCount: () => 0 })];
    await index.load();
    installIdb(VECTOR_INDEX_VERSION - 1);
    await index.load();
    expect(listener).toHaveBeenLastCalledWith(true);

    // Centralization is a structural guard: no assignment outside the one transition method.
    const source = await (await import('node:fs/promises')).readFile(new URL('./vector-index.ts', `file://${process.cwd().replace(/\\/g, '/')}/src/lib/search/vector-index.boot-authority.test.ts`), 'utf8');
    const assignments = source.match(/this\.loadOutcome\s*=(?!=)/g) ?? [];
    expect(assignments).toHaveLength(1);
    expect(source).toContain('transitionMappingOutcome');
    unsubscribe();
  });

  test('addBatch failure after partial native mutation removes only this batch and preserves existing entries', async () => {
    const index = VectorIndex.getInstance();
    h.loadQueue = [Promise.resolve(null)];
    await index.initialize();
    // A CONCURRENT writer's vector, inserted BEFORE the batch. The native
    // insert is ONE synchronous call, so no other writer can run during it -
    // a concurrent writer's ids are therefore always outside this call's own
    // range, and the exact rollback must not touch them.
    await index.addVector(new Float32Array(768), 'concurrent-doc', 0);
    const native = edgeInstances[0];
    // The native advances its cursor and records the id, then throws - the
    // shape the repository's own mock models. The id it allocated must be
    // removed, and no other id may be touched.
    h.insertedBeforeFailure = true;
    const failure = await index
      .addBatch([
        { docId: 'repair-doc', chunkIndex: 0, vector: new Float32Array(768) },
        { docId: 'repair-doc', chunkIndex: 1, vector: new Float32Array(768) },
      ])
      .catch((error) => error);
    h.insertedBeforeFailure = false;
    await index.addVector(new Float32Array(768), 'other-doc', 0);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toContain('batch fault after mutation');
    // the concurrent writer's vector SURVIVES
    expect(index.docEntryCount('concurrent-doc')).toBe(1);
    // the batch's own vectors are gone
    expect(index.docEntryCount('repair-doc')).toBe(0);
    // and only the id the failing insert had allocated was rolled back
    expect(native.softDelete).toHaveBeenCalledWith(1);
    expect(native.softDelete).not.toHaveBeenCalledWith(0);
    expect(index.docEntryCount('other-doc')).toBe(1);
  });

  test('PC-49: rolls back the actual inserted id after a tombstoned high id survives load', async () => {
    const tombstonedId = 7;
    const unrelatedIds = [3, 6];
    const deletedIds = new Set([tombstonedId]);
    let nextNativeId = 8;
    const insertedIds = Array.from({ length: nextNativeId }, (_, id) => id);
    const native = {
      free: vi.fn(),
      liveCount: vi.fn(() => nextNativeId - deletedIds.size),
      deletedCount: vi.fn(() => deletedIds.size),
      softDelete: vi.fn((id: number) => { deletedIds.add(id); return true; }),
      insert: vi.fn(() => {
        const id = nextNativeId++;
        insertedIds.push(id);
        native.liveCount.mockReturnValue(nextNativeId - deletedIds.size);
        throw new Error('native insert fault after mutation');
      }),
      // The native batch insert lands its id and then throws, exactly as the
      // native call can do.
      insertBatchWithProgress: vi.fn((vectors: Float32Array[]) => {
        const ids = BigUint64Array.from(vectors.map((_, i) => BigInt(nextNativeId + i)));
        nextNativeId += vectors.length;
        insertedIds.push(...Array.from(ids, Number));
        native.liveCount.mockReturnValue(nextNativeId - deletedIds.size);
        throw new Error('native insert fault after mutation');
      }),
      nextId: nextNativeId,
      insertedIds,
      save: vi.fn(async () => undefined),
    };
    h.mapping = unrelatedIds.map((id, chunkIndex) => ({ id, docId: `survivor-${id}`, chunkIndex }));
    h.loadQueue = [Promise.resolve(native)];
    const index = VectorIndex.getInstance();
    await index.initialize();

    await expect(index.addBatch([
      { docId: 'repair-doc', chunkIndex: 0, vector: new Float32Array(768) },
    ])).rejects.toThrow('native insert fault after mutation');

    const actualInsertedId = insertedIds[insertedIds.length - 1];
    expect(actualInsertedId).toBe(8);
    expect(deletedIds.has(actualInsertedId)).toBe(true);
    expect(unrelatedIds.every((id) => !deletedIds.has(id))).toBe(true);
    expect(index.docEntryCount('survivor-3')).toBe(1);
    expect(index.docEntryCount('survivor-6')).toBe(1);
  });

  test('addBatch returns inserted ids and removeEntriesByIds removes only those ids', async () => {
    const index = VectorIndex.getInstance();
    h.loadQueue = [Promise.resolve(null)];
    await index.initialize();
    const inserted = await index.addBatch([
      { docId: 'doc-a', chunkIndex: 0, vector: new Float32Array(768) },
      { docId: 'doc-b', chunkIndex: 0, vector: new Float32Array(768) },
    ]);
    expect(inserted).toEqual(['0', '1']);
    await index.removeEntriesByIds([inserted[0]]);
    expect(index.docEntryCount('doc-a')).toBe(0);
    expect(index.docEntryCount('doc-b')).toBe(1);
  });

  test('docEntries returns the live entries of one document with their chunk indices, and a snapshot of them can be removed exactly', async () => {
    // The user-document repair takes a document's live ENTRIES - the id and
    // the chunk index each covers - and later removes exactly the entries
    // that cover the chunks it re-embeds, so a concurrent writer's entry for
    // a chunk the document does not have survives the replacement (the
    // phase-4.5 reviewer's R1).
    const index = VectorIndex.getInstance();
    h.loadQueue = [Promise.resolve(null)];
    await index.initialize();
    const inserted = await index.addBatch([
      { docId: 'doc-a', chunkIndex: 0, vector: new Float32Array(768) },
      { docId: 'doc-a', chunkIndex: 1, vector: new Float32Array(768) },
      { docId: 'doc-b', chunkIndex: 0, vector: new Float32Array(768) },
    ]);
    expect(index.docEntries('doc-a')).toEqual([
      { id: inserted[0], chunkIndex: 0 },
      { id: inserted[1], chunkIndex: 1 },
    ]);
    expect(index.docEntries('doc-b')).toEqual([{ id: inserted[2], chunkIndex: 0 }]);
    expect(index.docEntries('doc-unknown')).toEqual([]);
    expect(index.docEntries('doc-a')).toHaveLength(index.docEntryCount('doc-a'));

    // The SNAPSHOT is taken first - that is the repair's order - and a
    // concurrent writer's entry arrives after it.
    const snapshot = index.docEntries('doc-a');
    const concurrent = await index.addBatch([
      { docId: 'doc-a', chunkIndex: 2, vector: new Float32Array(768) },
    ]);
    expect(snapshot.map((entry) => entry.id)).not.toContain(concurrent[0]);
    expect(index.docEntries('doc-a').map((entry) => entry.id)).toContain(concurrent[0]);

    // Removing the snapshot leaves the concurrent writer's entry live.
    await index.removeEntriesByIds(snapshot.map((entry) => entry.id));
    expect(index.docEntries('doc-a').map((entry) => entry.id)).toEqual([concurrent[0]]);
    expect(index.docEntryCount('doc-a')).toBe(1);
    expect(index.docEntryCount('doc-b')).toBe(1);
  });

  test('the save merge persists EVERY chunk, each mapped to its own chunk index', async () => {
    // The merge PERSISTS the index, so it must deliver every vector it was
    // asked to save and map each persisted id to its OWN chunk. The repair's
    // completeness assertion runs BEFORE the save, so nothing upstream of
    // the merge would notice a shortfall here.
    //
    // The native's batch under-delivers (it lands N-1 of N and drops the
    // first input), so the merge must not use it.
    const index = VectorIndex.getInstance();
    h.batchUnderDelivers = true;
    h.loadNotFound = true;
    await index.initialize();
    await index.addBatch([
      { docId: 'doc-a', chunkIndex: 0, vector: new Float32Array(768).fill(0.1) },
      { docId: 'doc-a', chunkIndex: 1, vector: new Float32Array(768).fill(0.2) },
      { docId: 'doc-a', chunkIndex: 2, vector: new Float32Array(768).fill(0.3) },
    ]);
    await index.save();
    // Every chunk survived the merge, each mapped to its own chunk index.
    expect(index.docEntryCount('doc-a')).toBe(3);
    expect(index.docEntries('doc-a').map((entry) => entry.chunkIndex)).toEqual([0, 1, 2]);
  });

  test('a sequential insert that faults after allocating leaves no batch vector live', async () => {
    // The native advanced its cursor and recorded the id, then threw. The
    // fallback's sequential inserts must account for that id: no vector of
    // the failed batch may be left live, and the class's id cursor must
    // stay in step with the native's - a cursor that lagged would make a
    // LATER failed batch roll back ids from the wrong starting point.
    const index = VectorIndex.getInstance();
    h.batchUnderDelivers = true;
    // The second sequential insert faults.
    h.failInsertAtCall = 1;
    h.loadQueue = [Promise.resolve(null)];
    await index.initialize();
    await expect(
      index.addBatch([
        { docId: 'doc-a', chunkIndex: 0, vector: new Float32Array(768).fill(0.1) },
        { docId: 'doc-a', chunkIndex: 1, vector: new Float32Array(768).fill(0.2) },
        { docId: 'doc-a', chunkIndex: 2, vector: new Float32Array(768).fill(0.3) },
      ]),
    ).rejects.toThrow();
    // Nothing of the failed batch is mapped.
    expect(index.docEntryCount('doc-a')).toBe(0);
    // The native's ids were all removed: the ones the fallback landed and
    // the one the failing insert had allocated.
    const instance = edgeInstances[edgeInstances.length - 1] as unknown as {
      insertedIds: number[];
      deletedIds: Set<number>;
      nextId: number;
    };
    for (const id of instance.insertedIds) {
      expect(instance.deletedIds.has(id)).toBe(true);
    }
    // And the class's cursor is the native's.
    const internals = index as unknown as { nextInternalId: number };
    expect(internals.nextInternalId).toBe(instance.nextId);
  });

  test('addBatch maps every entry to the id the native returned for it', async () => {
    // The batch is inserted ONE VECTOR AT A TIME, because the native's
    // batch insert lands N-1 of N vectors and drops the FIRST input (its
    // ids belong to the inputs after it), and rolling that shortfall back
    // leaves the native's search graph broken.
    const index = VectorIndex.getInstance();
    h.loadQueue = [Promise.resolve(null)];
    await index.initialize();

    const inserted = await index.addBatch([
      { docId: 'doc-a', chunkIndex: 0, vector: new Float32Array(768).fill(0.1) },
      { docId: 'doc-a', chunkIndex: 1, vector: new Float32Array(768).fill(0.2) },
      { docId: 'doc-a', chunkIndex: 2, vector: new Float32Array(768).fill(0.3) },
    ]);

    // Every vector landed, and every entry is mapped to its OWN id.
    expect(inserted).toHaveLength(3);
    expect(index.docEntryCount('doc-a')).toBe(3);
    expect(index.docEntries('doc-a')).toEqual([
      { id: inserted[0], chunkIndex: 0 },
      { id: inserted[1], chunkIndex: 1 },
      { id: inserted[2], chunkIndex: 2 },
    ]);
  });
});
