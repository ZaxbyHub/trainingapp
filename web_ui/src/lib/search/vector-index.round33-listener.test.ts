import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  edgeVecLoad: vi.fn(),
  createdIndex: null as unknown,
  postChange: vi.fn(),
}));

vi.mock('edgevec', () => {
  const EdgeVec = vi.fn(function (this: unknown) {
    return mockState.createdIndex;
  });
  (EdgeVec as unknown as { load: ReturnType<typeof vi.fn> }).load = mockState.edgeVecLoad;
  class EdgeVecConfig {
    dimensions: number;
    metric = '';
    ef_search = 0;
    ef_construction = 0;
    m = 0;
    m0 = 0;
    free = vi.fn();
    constructor(dimensions: number) {
      this.dimensions = dimensions;
    }
  }
  return {
    default: vi.fn().mockResolvedValue(undefined),
    EdgeVec,
    EdgeVecConfig,
    load: mockState.edgeVecLoad,
  };
});

vi.mock('../storage/cross-tab', () => ({
  withStoreLock: (_name: string, work: () => Promise<unknown>) => work(),
}));

vi.mock('../storage/cross-tab-channel', () => ({
  createStoreChannel: () => ({
    postChange: mockState.postChange,
    onRemoteChange: () => () => undefined,
  }),
}));

import { VECTOR_INDEX_VERSION, VectorIndex } from './vector-index';

let indexedDBDescriptor: PropertyDescriptor | undefined;
let consoleErrorSpy: ReturnType<typeof vi.spyOn> | null = null;
let mappingWriteCompleteBeforeRestore = false;
let nativeSaveResolved = false;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeNativeIndex(options: {
  liveCount?: number;
  insertId?: number;
  searchResults?: Array<{ id: number; score: number }>;
} = {}) {
  return {
    insert: vi.fn(() => options.insertId ?? 0),
    search: vi.fn(() => options.searchResults ?? []),
    softDelete: vi.fn(),
    save: vi.fn().mockResolvedValue(undefined),
    liveCount: vi.fn(() => options.liveCount ?? 0),
    canInsert: vi.fn(() => true),
    free: vi.fn(),
    [Symbol.dispose]: vi.fn(function (this: { free: () => void }) {
      this.free();
    }),
    deletedCount: vi.fn(() => 0),
  };
}

function installMappingIdb(rows: Map<string, unknown>, onMappingWriteComplete?: () => void): void {
  const idb = {
    open: vi.fn(() => {
      const request: {
        onsuccess: null | (() => void);
        onerror: null | (() => void);
        onupgradeneeded: null | (() => void);
        result: unknown;
      } = { onsuccess: null, onerror: null, onupgradeneeded: null, result: null };
      const db = {
        objectStoreNames: { contains: () => true },
        close: vi.fn(),
        transaction: () => {
          let wroteMappingRow = false;
          let mappingCompletionReported = false;
          let transactionCompletionScheduled = false;
          const transaction: {
            oncomplete: null | (() => void);
            onabort: null | (() => void);
            onerror: null | (() => void);
            objectStore: () => {
              get: (key: string) => { onsuccess: null | (() => void); onerror: null | (() => void); result: unknown };
              put: (value: { key: string }) => object;
            };
          } = {
            oncomplete: null,
            onabort: null,
            onerror: null,
            objectStore: () => ({
              get: (key: string) => {
                const getRequest: { onsuccess: null | (() => void); onerror: null | (() => void); result: unknown } = {
                  onsuccess: null,
                  onerror: null,
                  result: rows.get(key) ?? null,
                };
                Promise.resolve().then(() => getRequest.onsuccess?.());
                return getRequest;
              },
              put: (value: { key: string }) => {
                rows.set(value.key, value);
                if (value.key === 'idMapping') wroteMappingRow = true;
                if (!transactionCompletionScheduled) {
                  transactionCompletionScheduled = true;
                  Promise.resolve().then(() => {
                    transaction.oncomplete?.();
                    if (wroteMappingRow && !mappingCompletionReported) {
                      mappingCompletionReported = true;
                      onMappingWriteComplete?.();
                    }
                  });
                }
                return {};
              },
            }),
          };
          return transaction;
        },
      };
      request.result = db;
      Promise.resolve().then(() => request.onsuccess?.());
      return request;
    }),
  } as unknown as IDBFactory;
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: idb });
}

function seedAuthoritativeRows(rows: Map<string, unknown>, entries: Array<{ id: number; docId: string; chunkIndex: number }> = []) {
  rows.set('version', { key: 'version', version: VECTOR_INDEX_VERSION });
  rows.set('idMapping', { key: 'idMapping', data: entries });
}

async function initializeWithRows(rows: Map<string, unknown>, onMappingWriteComplete?: () => void) {
  installMappingIdb(rows, onMappingWriteComplete);
  mockState.createdIndex = makeNativeIndex();
  mockState.edgeVecLoad.mockRejectedValue(new Error('EdgeVec index not found: initial boot'));
  const instance = VectorIndex.getInstance();
  await instance.initialize();
  return instance;
}

describe('VectorIndex mapping-authority listener isolation (round 33)', () => {
  beforeEach(() => {
    indexedDBDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    VectorIndex['instance'] = null;
    mockState.edgeVecLoad.mockReset().mockRejectedValue(new Error('EdgeVec index not found: initial boot'));
    mockState.createdIndex = null;
    mockState.postChange.mockReset();
    mappingWriteCompleteBeforeRestore = false;
    nativeSaveResolved = false;
  });

  afterEach(() => {
    try {
      VectorIndex.getInstance().dispose();
    } catch {
      // An individual test may already have disposed its instance.
    }
    consoleErrorSpy?.mockRestore();
    consoleErrorSpy = null;
    if (indexedDBDescriptor) {
      Object.defineProperty(globalThis, 'indexedDB', indexedDBDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'indexedDB');
    }
  });

  it('keeps a subscription after its false replay throws, then honors its unsubscribe', async () => {
    const instance = await initializeWithRows(new Map());
    instance.markMappingStale();
    const seen: boolean[] = [];
    const unsubscribe = instance.onMappingAuthority((authoritative) => {
      seen.push(authoritative);
      if (!authoritative) throw new Error('replay rejected');
    });

    expect(typeof unsubscribe).toBe('function');
    expect(seen).toEqual([false]);
    (instance as unknown as { transitionMappingOutcome: (outcome: 'loaded') => void })
      .transitionMappingOutcome('loaded');
    expect(seen).toEqual([false, true]);

    unsubscribe();
    instance.markMappingStale();
    (instance as unknown as { transitionMappingOutcome: (outcome: 'loaded') => void })
      .transitionMappingOutcome('loaded');
    expect(seen).toEqual([false, true]);
    instance.dispose();
  });

  it('does not free a loaded refresh graph when a true listener throws; it notifies later listeners', async () => {
    const rows = new Map<string, unknown>();
    const instance = await initializeWithRows(rows);
    seedAuthoritativeRows(rows, [{ id: 41, docId: 'refreshed-doc', chunkIndex: 2 }]);
    instance.markMappingStale();

    const loadedIndex = makeNativeIndex({
      liveCount: 1,
      searchResults: [{ id: 41, score: 0.91 }],
    });
    mockState.edgeVecLoad.mockResolvedValue(loadedIndex);
    const throwingCalls: boolean[] = [];
    const remainingCalls: boolean[] = [];
    instance.onMappingAuthority((authoritative) => {
      throwingCalls.push(authoritative);
      if (authoritative) throw new Error('listener failed after refresh publication');
    });
    instance.onMappingAuthority((authoritative) => remainingCalls.push(authoritative));

    await expect(instance.load()).resolves.toBe(true);

    expect(throwingCalls).toEqual([false, true]);
    expect(remainingCalls).toEqual([false, true]);
    expect(instance.isMappingAuthoritative()).toBe(true);
    expect(loadedIndex.free).not.toHaveBeenCalled();
    expect(loadedIndex[Symbol.dispose]).not.toHaveBeenCalled();
    await expect(instance.search(new Float32Array(768), { k: 1 })).resolves.toEqual([
      expect.objectContaining({ docId: 'refreshed-doc', chunkIndex: 2, score: 0.91 }),
    ]);
    instance.dispose();
    expect(loadedIndex[Symbol.dispose]).toHaveBeenCalledTimes(1);
  });

  it('does not free a published refresh graph when a later native high-water read throws', async () => {
    const rows = new Map<string, unknown>();
    const instance = await initializeWithRows(rows);
    seedAuthoritativeRows(rows, [{ id: 52, docId: 'published-doc', chunkIndex: 4 }]);
    instance.markMappingStale();

    const loadedIndex = makeNativeIndex({
      liveCount: 1,
      searchResults: [{ id: 52, score: 0.93 }],
    });
    const loadedDispose = vi.fn();
    loadedIndex[Symbol.dispose] = loadedDispose;
    loadedIndex.deletedCount = vi.fn(() => {
      expect((instance as unknown as { index: unknown }).index).toBe(loadedIndex);
      throw new Error('native high-water read failed after publication');
    });
    mockState.edgeVecLoad.mockResolvedValue(loadedIndex);
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(instance.load()).resolves.toBe(false);

    expect(consoleErrorSpy).toHaveBeenCalled();
    expect((instance as unknown as { index: unknown }).index).toBe(loadedIndex);
    expect(loadedIndex.free).not.toHaveBeenCalled();
    expect(loadedDispose).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalled();
    await expect(instance.search(new Float32Array(768), { k: 1 })).resolves.toEqual([
      expect.objectContaining({ docId: 'published-doc', chunkIndex: 4, score: 0.93 }),
    ]);
    instance.dispose();
    expect(loadedDispose).toHaveBeenCalledTimes(1);
  });

  it('stops the pending true notification when an earlier listener revokes authority', async () => {
    const rows = new Map<string, unknown>();
    const instance = await initializeWithRows(rows);
    seedAuthoritativeRows(rows, [{ id: 7, docId: 'loaded-doc', chunkIndex: 0 }]);
    instance.markMappingStale();
    mockState.edgeVecLoad.mockResolvedValue(makeNativeIndex({ liveCount: 1 }));

    const firstCalls: boolean[] = [];
    const laterCalls: boolean[] = [];
    instance.onMappingAuthority((authoritative) => {
      firstCalls.push(authoritative);
      if (authoritative) instance.markMappingStale();
    });
    instance.onMappingAuthority((authoritative) => laterCalls.push(authoritative));

    await instance.load();

    expect(firstCalls).toEqual([false, true]);
    expect(laterCalls).toEqual([false]);
    expect(instance.isMappingAuthoritative()).toBe(false);
    instance.dispose();
  });

  it('delivers only the nested restored true when a listener revokes and restores authority', async () => {
    const rows = new Map<string, unknown>();
    const instance = await initializeWithRows(rows);
    seedAuthoritativeRows(rows, [{ id: 8, docId: 'loaded-doc', chunkIndex: 0 }]);
    instance.markMappingStale();
    mockState.edgeVecLoad.mockResolvedValue(makeNativeIndex({ liveCount: 1 }));

    const firstCalls: boolean[] = [];
    const laterCalls: boolean[] = [];
    let reentered = false;
    instance.onMappingAuthority((authoritative) => {
      firstCalls.push(authoritative);
      if (authoritative && !reentered) {
        reentered = true;
        instance.markMappingStale();
        (instance as unknown as { transitionMappingOutcome: (outcome: 'loaded') => void })
          .transitionMappingOutcome('loaded');
      }
    });
    instance.onMappingAuthority((authoritative) => laterCalls.push(authoritative));

    await instance.load();

    expect(firstCalls).toEqual([false, true, true]);
    expect(laterCalls).toEqual([false, true]);
    expect(instance.isMappingAuthoritative()).toBe(true);
    instance.dispose();
  });

  it('finishes save cleanup and broadcasts after a true listener throws postcommit', async () => {
    const rows = new Map<string, unknown>();
    const mappingWritesCompleted: boolean[] = [];
    seedAuthoritativeRows(rows, [{ id: 1, docId: 'baseline-doc', chunkIndex: 0 }]);
    const instance = await initializeWithRows(rows, () => {
      mappingWritesCompleted.push(true);
      mappingWriteCompleteBeforeRestore = true;
    });
    instance.markMappingStale();
    const oldIndex = mockState.createdIndex as ReturnType<typeof makeNativeIndex>;
    await instance.addVector(new Float32Array(768).fill(0.25), 'local-doc', 3);

    const nativeSave = deferred<void>();
    const mappingCompleteAtNativeSave: boolean[] = [];
    const mergedIndex = makeNativeIndex({
      liveCount: 2,
      insertId: 9,
      searchResults: [{ id: 9, score: 0.88 }],
    });
    mergedIndex.save.mockImplementation(() => {
      mappingCompleteAtNativeSave.push(mappingWritesCompleted.length > 0);
      return nativeSave.promise;
    });
    mockState.createdIndex = mergedIndex;
    mockState.edgeVecLoad.mockRejectedValue(new Error('EdgeVec index not found: baseline'));
    const throwingCalls: boolean[] = [];
    const remainingCalls: boolean[] = [];
    let savedBeforeRestore = false;
    let listenerSawNativeSaveResolved = false;
    let listenerSawMappingWriteComplete = false;
    const originalTransition = (instance as unknown as {
      transitionMappingOutcome: (outcome: 'loaded') => void;
    }).transitionMappingOutcome.bind(instance);
    vi.spyOn(instance as unknown as { transitionMappingOutcome: (outcome: 'loaded') => void }, 'transitionMappingOutcome')
      .mockImplementation((outcome) => {
        if (outcome === 'loaded' && mergedIndex.save.mock.calls.length > 0) {
          savedBeforeRestore = true;
        }
        originalTransition(outcome);
      });
    instance.onMappingAuthority((authoritative) => {
      throwingCalls.push(authoritative);
      if (authoritative) {
        listenerSawNativeSaveResolved = mergedIndex.save.mock.results.some(
          (result) => result.type === 'return' && result.value === nativeSave.promise && nativeSaveResolved,
        );
        listenerSawMappingWriteComplete = mappingWritesCompleted.length > 0 && mappingWriteCompleteBeforeRestore;
        throw new Error('listener failed after committed save');
      }
    });
    instance.onMappingAuthority((authoritative) => remainingCalls.push(authoritative));

    nativeSaveResolved = false;
    const savePromise = instance.save();
    const observedSavePromise = savePromise.then(
      () => ({ status: 'resolved' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    try {
      await vi.waitFor(() => expect(mergedIndex.save).toHaveBeenCalledTimes(1));
      expect(throwingCalls).toEqual([false]);
      expect(remainingCalls).toEqual([false]);
      expect(mappingWritesCompleted).toHaveLength(1);
      expect(mockState.postChange).not.toHaveBeenCalled();
      expect((instance as unknown as { pendingOps: Map<string, string> }).pendingOps.has('local-doc')).toBe(true);

      nativeSaveResolved = true;
      nativeSave.resolve();
      await expect(savePromise).resolves.toBeUndefined();
      expect(await observedSavePromise).toEqual({ status: 'resolved' });
    } finally {
      nativeSaveResolved = true;
      nativeSave.resolve();
      await observedSavePromise;
    }

    expect(mergedIndex.save).toHaveBeenCalledWith(expect.stringMatching(/-doc-qa-index$/));
    expect(savedBeforeRestore).toBe(true);
    expect(mappingWritesCompleted).toHaveLength(1);
    expect(mappingCompleteAtNativeSave).toEqual([true]);
    expect(mappingWriteCompleteBeforeRestore).toBe(true);
    expect(listenerSawNativeSaveResolved).toBe(true);
    expect(listenerSawMappingWriteComplete).toBe(true);
    expect(throwingCalls).toEqual([false, true]);
    expect(remainingCalls).toEqual([false, true]);
    expect(oldIndex.free).toHaveBeenCalledTimes(1);
    expect(mergedIndex.free).not.toHaveBeenCalled();
    expect((instance as unknown as { pendingOps: Map<string, string> }).pendingOps.size).toBe(0);
    expect((instance as unknown as { pendingOpsSeq: Map<string, number> }).pendingOpsSeq.size).toBe(0);
    expect((instance as unknown as { vectorsById: Map<number, Float32Array> }).vectorsById.size).toBe(0);
    expect(mockState.postChange).toHaveBeenCalledTimes(1);
    await expect(instance.search(new Float32Array(768), { k: 1 })).resolves.toEqual([
      expect.objectContaining({ docId: 'local-doc', chunkIndex: 3, score: 0.88 }),
    ]);
    instance.dispose();
  });
});
