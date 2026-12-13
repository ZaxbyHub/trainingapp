/**
 * Vector index CONTENT version against the embedding runtime and native
 * metric kernel (issue #400 and the follow-up L2 migration).
 *
 * PR #399 moved web_ui's embedding runtime from `@huggingface/transformers`
 * 3.8.1 to 4.3.2, which also moves the bundled `onnxruntime-web` WASM build.
 * An executed probe (eval/embedding-parity-result.md) measured that the two
 * runtimes do NOT produce the same vector for the same text: across the
 * versions no vector is bit-identical and the same text lands at cosine
 * 0.9854-0.9928, while each version is internally bit-deterministic. The
 * embedding space therefore moved. The subsequent EdgeVec metric change from
 * cosine to L2 also invalidated persisted version-4 graphs, whose links were
 * created by the broken cosine kernel.
 *
 * The repo's policy (web_ui/src/lib/embeddings/embedding.worker.ts) is that an
 * embedding-space change bumps VECTOR_INDEX_VERSION so a corpus persisted by
 * the previous runtime is discarded and re-indexed. This spec pins both halves
 * of that contract:
 *
 *  - the content version is 5, and
 *  - corpora persisted with versions 3 and 4 are discarded - the native EdgeVec blob
 *    is never read - and the re-index flag is set so the UI can tell the user
 *    to re-add their documents.
 *
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { VectorIndex, VECTOR_INDEX_VERSION } from './vector-index';
import { REINDEX_FLAG_KEY } from '../storage/persisted-keys';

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
  const mockLoadStaticFn = vi.fn().mockResolvedValue(null);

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

/**
 * A fake IndexedDB whose mappings store returns a configurable 'version' row
 * plus any extra seeded rows - the shape a real persisted corpus has (saveMapping
 * writes the version row and the idMapping row together).
 */
function makeVersionedIdb(versionRow: unknown, extraRows: Record<string, unknown> = {}) {
  const versionStore: Record<string, unknown> = {
    ...(versionRow === undefined ? {} : { version: versionRow }),
    ...extraRows,
  };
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
                  result: versionStore[key] ?? null,
                };
                Promise.resolve().then(() => r.onsuccess && r.onsuccess());
                return r;
              },
            }),
            oncomplete: null,
            onerror: null,
          }),
        },
      };
      Promise.resolve().then(() => req.onsuccess && req.onsuccess());
      return req;
    }),
  } as unknown as typeof indexedDB;
}

describe('vector index content version (issue #400)', () => {
  beforeEach(() => {
    try {
      (globalThis as { localStorage?: Storage }).localStorage?.removeItem(REINDEX_FLAG_KEY);
    } catch {
      /* private mode */
    }
  });

  afterEach(() => {
    VectorIndex.getInstance().dispose();
    vi.clearAllMocks();
  });

  it('is version 5: the prior cosine-kernel graph is incompatible', () => {
    // Version 4 already accounts for the embedding runtime migration. The L2
    // kernel migration discards version-4 graphs built with the broken cosine
    // kernel, even though the embedding vectors themselves are unchanged.
    expect(VECTOR_INDEX_VERSION).toBe(5);
  });

  it.each([3, 4])('discards a version-%i corpus without reading the native blob, and flags a re-index', async (version) => {
    (globalThis as { indexedDB?: unknown }).indexedDB = makeVersionedIdb({ key: 'version', version }, {
      idMapping: { key: 'idMapping', data: [{ id: 1, docId: `v${version}-doc`, chunkIndex: 0 }] },
    });

    const instance = VectorIndex.getInstance();
    await instance.initialize();
    const edgevec = await import('edgevec');
    const loadMock = (edgevec as unknown as { load: ReturnType<typeof vi.fn> }).load;
    loadMock.mockClear();

    const loaded = await instance.load();

    expect(loaded, `a version-${version} corpus is not loaded`).toBe(false);
    expect(loadMock, 'the native EdgeVec blob is never read for an incompatible corpus').not.toHaveBeenCalled();
    expect(
      (globalThis as { localStorage?: Storage }).localStorage?.getItem(REINDEX_FLAG_KEY),
      'the user is told to re-add their documents'
    ).toBe('1');
  });
});
