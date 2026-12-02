/**
 * #402 (ST-002): the vector index must say whether its MAPPING is
 * AUTHORITATIVE before a consumer may read "no vector entries" as "the
 * vectors were wiped".
 *
 * The page-level spec (pages/__tests__/documents-reupload-after-invalidation)
 * proves the PAGE refuses to replace a document when the mapping is not
 * authoritative, but it stubs the index out - so it cannot catch an index that
 * wrongly vouches for a mapping it never read. This spec drives the REAL
 * VectorIndex:
 *
 *  - a mapping read that FAILS leaves the index ready with an empty mapping.
 *    That emptiness is UNKNOWN (the snapshot may still hold vectors), so the
 *    index must report NOT authoritative.
 *  - a clean load, an intentional version discard and a corpus that does not
 *    exist at all ARE authoritative: in each of those the index really knows
 *    that no document has vector entries.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VectorIndex, VECTOR_INDEX_VERSION } from './vector-index';

// The cross-tab channel is captured so a test can deliver a REMOTE change -
// the signal that another tab changed the corpus.
const h = vi.hoisted(() => ({ remoteChanges: [] as Array<() => void> }));

vi.mock('../storage/cross-tab-channel', () => {
  const subscribe = (callback: () => void) => {
    h.remoteChanges.push(callback);
    return () => {
      h.remoteChanges = h.remoteChanges.filter((entry) => entry !== callback);
    };
  };
  return {
    changeChannel: { postChange: vi.fn(), onRemoteChange: subscribe },
    createStoreChannel: (_name: string) => ({
      postChange: vi.fn(),
      onRemoteChange: subscribe,
    }),
  };
});

/** Deliver a remote change to every subscriber. */
function deliverRemoteChange(): void {
  for (const callback of [...h.remoteChanges]) callback();
}

const mockEdgeVecInstance = {
  insert: vi.fn<(_vector: Float32Array) => number>(),
  insertBatchWithProgress: vi.fn(),
  search: vi.fn(),
  softDelete: vi.fn(),
  save: vi.fn(),
  liveCount: vi.fn(() => 0),
  canInsert: vi.fn(() => true),
  free: vi.fn(),
};

vi.mock('edgevec', () => {
  const mockInitFn = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  // A corpus EXISTS in every case here: the point is what the MAPPING read
  // did, not whether a snapshot is there. The implementation is lazy so the
  // hoisted factory does not touch the module-scope instance before it exists.
  const mockLoadStaticFn = vi.fn().mockImplementation(async () => mockEdgeVecInstance);

  const MockEdgeVecConstructor = vi.fn().mockImplementation(function (this: typeof mockEdgeVecInstance) {
    return mockEdgeVecInstance;
  });
  (MockEdgeVecConstructor as unknown as { load: typeof mockLoadStaticFn }).load = mockLoadStaticFn;

  const MockEdgeVecConfig = vi.fn().mockImplementation(function (
    this: { dimensions: number; metric: string; ef_search: number; ef_construction: number; m: number; m0: number; free: ReturnType<typeof vi.fn> },
    dimensions: number
  ) {
    this.dimensions = dimensions;
    this.metric = '';
    this.ef_search = 50;
    this.ef_construction = 200;
    this.m = 16;
    this.m0 = 32;
    this.free = vi.fn();
  });

  return {
    default: mockInitFn,
    EdgeVec: MockEdgeVecConstructor,
    EdgeVecConfig: MockEdgeVecConfig,
    load: mockLoadStaticFn,
    __esModule: true,
  };
});

interface FakeIdbOptions {
  /** The persisted content version row, or undefined for "no version stored". */
  version?: number;
  /** The idMapping row's data (the mapping the corpus was saved with). */
  idMappingData?: unknown[];
  /** Make the idMapping READ fail (the transient IndexedDB error). */
  failMappingRead?: boolean;
  /** The idMapping ROW is missing entirely (a snapshot with no mapping). */
  mappingRow?: false;
  /** Hold the mapping read open, so a local operation can arrive meanwhile. */
  holdMappingRead?: Promise<void>;
}

/**
 * A fake IndexedDB whose 'mappings' store holds the version row and the
 * idMapping row, with the idMapping read configurable to FAIL.
 */
function makeIdb(options: FakeIdbOptions) {
  const rows: Record<string, unknown> = {};
  if (options.version !== undefined) rows['version'] = { key: 'version', version: options.version };
  if (!options.failMappingRead && options.mappingRow !== false) {
    rows['idMapping'] = { key: 'idMapping', data: options.idMappingData ?? [] };
  }
  return {
    open: vi.fn().mockImplementation(() => {
      const req = {
        onsuccess: null as null | (() => void),
        onerror: null as null | (() => void),
        onupgradeneeded: null as null | (() => void),
        result: {
          objectStoreNames: { contains: () => true },
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: (key: string) => {
                const r = {
                  onsuccess: null as null | (() => void),
                  onerror: null as null | (() => void),
                  result: rows[key] ?? null,
                };
                const deliver = () => {
                  if (options.failMappingRead && key === 'idMapping') {
                    r.onerror?.();
                    return;
                  }
                  r.onsuccess?.();
                };
                // The read can be held open, so a local operation can arrive
                // while it is in flight.
                if (options.holdMappingRead) {
                  options.holdMappingRead.then(deliver);
                } else {
                  Promise.resolve().then(deliver);
                }
                return r;
              },
            }),
            oncomplete: null,
            onerror: null,
          }),
        },
      };
      Promise.resolve().then(() => req.onsuccess?.());
      return req;
    }),
  } as unknown as typeof indexedDB;
}

describe('vector index mapping authority (#402)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.remoteChanges = [];
  });

  afterEach(() => {
    VectorIndex.getInstance().dispose();
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  });

  it('is NOT authoritative when the mapping read failed, even though the index is ready', async () => {
    // The transient IndexedDB error: the snapshot may still hold vectors, but
    // the mapping is empty because the READ failed.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
      failMappingRead: true,
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();

    expect(instance.isReady(), 'the index still initializes').toBe(true);
    expect(
      instance.isMappingAuthoritative(),
      'an unreadable mapping says NOTHING about which documents have vectors'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
    // The failed read must NOT look like "this document has no vectors" to a
    // destructive consumer.
    expect(instance.hasDocEntries('doc-1')).toBe(false);
  });

  it('IS authoritative after a clean load', async () => {
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();

    expect(instance.isReady()).toBe(true);
    expect(instance.isMappingAuthoritative()).toBe(true);
    expect(instance.getLoadOutcome()).toBe('loaded');
    // The mapping was really applied: the document's vector entries resolve.
    expect(instance.hasDocEntries('doc-1')).toBe(true);
  });

  it('IS authoritative after an intentional version discard', async () => {
    // The corpus was discarded ON PURPOSE (the embedding space moved), so the
    // empty mapping is the truthful answer: those vectors really are gone.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION - 1,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();

    expect(instance.isReady()).toBe(true);
    expect(instance.isMappingAuthoritative()).toBe(true);
    expect(instance.getLoadOutcome()).toBe('version-discarded');
  });

  it('preserves the live mapping when a local operation is pending during a version-mismatched refresh', async () => {
    // The refresh path (scheduleRefresh) re-runs load(). A local operation
    // that arrives during the version read owns metadata that lives ONLY in
    // the live mapping: clearing it would wipe that metadata AND leave an
    // empty mapping that claims authority while the live index still holds
    // vectors - a "no vector entries" answer would then be a failed read, not
    // a wiped corpus.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION - 1,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();
    expect(instance.getLoadOutcome()).toBe('version-discarded');

    // A local vector lands (an unsaved local op).
    await instance.addVector(new Array(768).fill(0) as unknown as Float32Array, 'doc-local', 0);

    // The refresh hits the same mismatched version with that op pending.
    await instance.load();

    expect(
      instance.hasDocEntries('doc-local'),
      'the pending local operation mapping survived the refresh'
    ).toBe(true);
    expect(instance.getLoadOutcome()).not.toBe('version-discarded');
    expect(instance.isMappingAuthoritative()).toBe(true);
  });

  it('does NOT promote an incomplete mapping to authoritative', async () => {
    // A mapping read that FAILED leaves the mapping incomplete. A later
    // version-mismatched refresh with a pending local operation must not
    // promote that incomplete mapping to authoritative: the other documents
    // would then look vector-less and a replacement could destroy one.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
      failMappingRead: true,
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();
    expect(instance.getLoadOutcome()).toBe('failed');
    expect(instance.isMappingAuthoritative()).toBe(false);

    // A local vector lands, and the stored version turns out to be
    // incompatible. The live index holds vectors - which must NOT promote
    // the incomplete mapping to authoritative.
    await instance.addVector(new Array(768).fill(0) as unknown as Float32Array, 'doc-local', 0);
    mockEdgeVecInstance.liveCount.mockReturnValue(2);
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION - 1,
      idMappingData: [],
    });
    await instance.load();

    expect(
      instance.isMappingAuthoritative(),
      'an incomplete mapping is never promoted to authoritative'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
    mockEdgeVecInstance.liveCount.mockReturnValue(0);
  });

  it('does NOT promote an incomplete mapping when the live index is empty', async () => {
    // The other branch of the version-mismatch handling: the live index holds
    // no vectors, a local operation is pending, and the stored version is
    // incompatible. The pending operation's metadata lives in the live
    // mapping, so the mapping is preserved - but it is INCOMPLETE (the
    // mapping read failed), so it must not claim authority.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
      failMappingRead: true,
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();
    expect(instance.getLoadOutcome()).toBe('failed');

    // A local vector lands, and the stored version turns out to be
    // incompatible.
    await instance.addVector(new Array(768).fill(0) as unknown as Float32Array, 'doc-local', 0);
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION - 1,
      idMappingData: [],
    });
    await instance.load();

    expect(
      instance.isMappingAuthoritative(),
      'an incomplete mapping is never promoted to authoritative'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
    // The pending operation's metadata survived.
    expect(instance.hasDocEntries('doc-local')).toBe(true);
  });

  it('revokes the authority when a refresh is skipped because local work is pending', async () => {
    // Another tab changed the corpus while this tab had unsaved local work, so
    // the refresh is skipped and this tab's mapping is STALE: "no vector
    // entries" could then mean "this tab has not seen the document yet" -
    // and a replacement on that signal would delete the other tab's healthy
    // document.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();
    expect(instance.isMappingAuthoritative()).toBe(true);

    instance.markMappingStale();

    expect(
      instance.isMappingAuthoritative(),
      'a stale mapping must not authorise a replacement'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
  });

  it('is NOT authoritative when the version read throws', async () => {
    // A transient error reading the stored version leaves the index ready,
    // empty and - if it were authoritative - replaceable: every document
    // would look vector-less.
    (globalThis as { indexedDB?: unknown }).indexedDB = {
      open: vi.fn().mockImplementation(() => {
        const req = {
          onsuccess: null as null | (() => void),
          onerror: null as null | (() => void),
          onupgradeneeded: null as null | (() => void),
          error: new Error('disk on fire'),
        };
        Promise.resolve().then(() => req.onerror && req.onerror());
        return req;
      }),
    } as unknown as typeof indexedDB;

    const instance = VectorIndex.getInstance();
    await instance.initialize();

    expect(instance.isReady()).toBe(true);
    expect(
      instance.isMappingAuthoritative(),
      'a failed version read must not authorise a replacement'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
  });

  it('is NOT authoritative when the snapshot loads without a mapping row', async () => {
    // A snapshot whose mapping row is missing leaves vectors that no mapping
    // entry resolves - the same state load() already refuses to trust.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      mappingRow: false,
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();

    expect(
      instance.isMappingAuthoritative(),
      'a snapshot without a mapping row is not an authoritative empty corpus'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
  });

  it('is NOT authoritative when the snapshot load fails with a real error', async () => {
    // A corrupt snapshot (an error that is NOT "not found") leaves the live
    // state unknown - it must not be read as an empty corpus.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
    });
    const edgevec = await import('edgevec');
    (edgevec as unknown as { load: ReturnType<typeof vi.fn> }).load.mockRejectedValueOnce(
      new Error('ERR_CORRUPTION: corrupted data')
    );

    const instance = VectorIndex.getInstance();
    await expect(instance.initialize()).rejects.toThrow('boot snapshot load failed');

    expect(instance.isReady()).toBe(false);
    expect(
      instance.isMappingAuthoritative(),
      'a corrupt snapshot leaves the corpus unknown'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
  });

  it('is NOT authoritative when the mapping is not applied during a refresh', async () => {
    // A local operation arrives while the mapping is being read: the mapping
    // application aborts (the unsaved metadata would be wiped), so the live
    // mapping stays UNKNOWN - and unknown must not be authoritative.
    let releaseRead: (() => void) | undefined;
    const holdMappingRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
      holdMappingRead,
    });

    const instance = VectorIndex.getInstance();
    // The first load's mapping read is held too, so release it.
    await Promise.resolve();
    releaseRead?.();
    await instance.initialize();
    expect(instance.isMappingAuthoritative()).toBe(true);

    // A refresh whose mapping read is held open...
    const refreshed = instance.load();
    await Promise.resolve();
    // ...while a local operation arrives.
    await instance.addVector(new Array(768).fill(0) as unknown as Float32Array, 'doc-local', 0);
    releaseRead?.();
    await refreshed;

    expect(
      instance.isMappingAuthoritative(),
      'an aborted mapping application leaves the corpus unknown'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
  });

  it('revokes the authority as soon as a remote change is noticed', async () => {
    // Another tab changed the corpus: this tab's mapping is about to be
    // STALE - a document that tab just added is not in it yet. Until the
    // refresh completes, an absent mapping must not authorise replacing that
    // healthy document.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();
    expect(instance.isMappingAuthoritative()).toBe(true);

    // A remote change arrives.
    expect(h.remoteChanges.length).toBeGreaterThan(0);
    deliverRemoteChange();

    expect(
      instance.isMappingAuthoritative(),
      'a stale mapping must not authorise a replacement'
    ).toBe(false);
  });

  it('does not restore the authority from a baseline that predates a remote change', async () => {
    // A refresh is in flight (its mapping read is held) when a remote change
    // arrives. The refresh's baseline PREDATES that change, so it must not
    // restore the authority - otherwise a document the other tab has just
    // added is missing from the mapping and could be classified as
    // replaceable.
    let releaseRead: (() => void) | undefined;
    const holdMappingRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
      holdMappingRead,
    });

    const instance = VectorIndex.getInstance();
    await Promise.resolve();
    releaseRead?.();
    await instance.initialize();
    expect(instance.isMappingAuthoritative()).toBe(true);

    // A refresh whose mapping read is held open...
    const refreshed = instance.load();
    await Promise.resolve();
    // ...and a remote change arrives while it is in flight.
    expect(h.remoteChanges.length).toBeGreaterThan(0);
    deliverRemoteChange();
    releaseRead?.();
    await refreshed;

    expect(
      instance.isMappingAuthoritative(),
      'a refresh whose baseline predates a remote change must not restore the authority'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
  });

  it('does not discard the corpus from a version read that predates a remote change', async () => {
    // The stored version is read while a remote change arrives. The read's
    // result PREDATES that change, so it must not discard the live corpus
    // and claim an authoritative absence on the strength of a stale result.
    let releaseRead: (() => void) | undefined;
    const holdMappingRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION - 1,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
      holdMappingRead,
    });

    const instance = VectorIndex.getInstance();
    // The first load's version read is held; release it so the instance is
    // ready (and the channel is subscribed).
    releaseRead?.();
    await instance.initialize();
    expect(h.remoteChanges.length).toBeGreaterThan(0);

    // A local operation, so the remote change skips the queued refresh and
    // the outcome under test is the one this read produces.
    await instance.addVector(new Array(768).fill(0) as unknown as Float32Array, 'doc-local', 0);

    // A refresh, and a remote change that arrives before its version read
    // has resolved.
    const loading = instance.load();
    deliverRemoteChange();
    await loading;

    expect(
      instance.getLoadOutcome(),
      'a version read that predates a remote change must not discard the corpus'
    ).not.toBe('version-discarded');
    expect(instance.isMappingAuthoritative()).toBe(false);
  });

  it('does NOT promote an incomplete live mapping when the stored snapshot is missing', async () => {
    // The mapping read failed, so the live mapping is incomplete. A refresh
    // that finds NO stored snapshot says nothing about the RETAINED live
    // mapping - promoting it to 'fresh-empty' (authoritative) would make every
    // document look vector-less, and a replacement could destroy one.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
      failMappingRead: true,
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();
    expect(instance.getLoadOutcome()).toBe('failed');

    // The stored snapshot is gone (another tab cleared it).
    const edgevec = await import('edgevec');
    (edgevec as unknown as { load: ReturnType<typeof vi.fn> }).load.mockResolvedValueOnce(null);
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [],
    });
    await instance.load();

    expect(
      instance.isMappingAuthoritative(),
      'the incomplete live mapping is not promoted'
    ).toBe(false);
    expect(instance.getLoadOutcome()).toBe('failed');
  });

  it('keeps the live mapping and its index in sync when a refresh finds an incompatible stored version', async () => {
    // Another tab replaced the stored corpus with an incompatible one. This
    // tab's LIVE corpus (index + mapping) is intact, so the mapping must not
    // be cleared: clearing it while the live index keeps its vectors would
    // make every document look vector-less.
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION,
      idMappingData: [{ id: 1, docId: 'doc-1', chunkIndex: 0 }],
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();
    expect(instance.getLoadOutcome()).toBe('loaded');
    expect(instance.hasDocEntries('doc-1')).toBe(true);

    // The live index holds vectors.
    mockEdgeVecInstance.liveCount.mockReturnValue(3);
    (globalThis as { indexedDB?: unknown }).indexedDB = makeIdb({
      version: VECTOR_INDEX_VERSION - 1,
      idMappingData: [],
    });
    await instance.load();

    expect(
      instance.hasDocEntries('doc-1'),
      'the live mapping still describes the live index'
    ).toBe(true);
    expect(instance.isMappingAuthoritative()).toBe(true);
    mockEdgeVecInstance.liveCount.mockReturnValue(0);
  });
});
