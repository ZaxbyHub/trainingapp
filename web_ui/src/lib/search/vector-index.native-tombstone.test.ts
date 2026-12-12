/**
 * Real-WASM regressions for the edgevec 0.6 tombstone poisoning and the
 * 1-based native allocator (PC-85 / PC-88, trace collated-410-409-407).
 *
 * Executed facts these tests pin (receipts in the trace):
 *  - edgevec 0.6's native search degrades to unreachable results once
 *    tombstoneRatio() reaches the compaction threshold (default 0.3):
 *    newly inserted vectors stay live and mapped but exact-vector searches
 *    return no hits. compact() — the API's own reclaim path — panics with a
 *    WASM 'unreachable' RuntimeError on this build, and save/load PRESERVES
 *    the poisoned state.
 *  - The real allocator is monotonic from 1 (first insert returns 1;
 *    softDelete(0) throws 'invalid vector id'), while the repository's test
 *    mock allocates 0-based ids from liveCount().
 *
 * The production hardening (hardenNative: compaction threshold 1.0 +
 * allocatesFromOne cursor base) must keep every repaired vector searchable
 * through replacement, rollback/retry, save and fresh reload.
 */
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PROFILE_KEY } from '../storage/persisted-keys';

const require = createRequire(import.meta.url);
const DIMENSIONS = 768;

type LoadedModules = {
  edgevec: typeof import('edgevec');
  vectorIndex: typeof import('./vector-index');
  indexName: string;
};

let modules: LoadedModules | null = null;
let activeIndex: InstanceType<typeof import('./vector-index').VectorIndex> | null = null;

function unitVector(axis: number): Float32Array {
  // Production-like vectors: deterministic pseudo-random L2-normalized
  // embeddings (the real corpus is dense normalized embeddings; orthogonal
  // unit axes are pathological for HNSW under any metric - every distinct
  // pair ties at the same distance, collapsing graph navigation
  // independently of the defects under test).
  let seed = (axis + 1) * 2654435761 % 4294967296;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296 - 0.5;
  };
  const vector = new Float32Array(DIMENSIONS);
  for (let i = 0; i < DIMENSIONS; i += 1) vector[i] = next();
  let norm = 0;
  for (let i = 0; i < DIMENSIONS; i += 1) norm += vector[i] * vector[i];
  norm = Math.sqrt(norm);
  for (let i = 0; i < DIMENSIONS; i += 1) vector[i] /= norm;
  return vector;
}

function entry(docId: string, axis: number, text: string) {
  return { docId, chunkIndex: axis, vector: unitVector(axis), text };
}

async function expectSearchHit(
  index: InstanceType<typeof import('./vector-index').VectorIndex>,
  vector: Float32Array,
  docId: string,
  text: string,
): Promise<void> {
  const results = await index.search(vector, { k: 16 });
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ docId, text }),
  ]));
}

beforeEach(async () => {
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
  localStorage.clear();
  localStorage.setItem(PROFILE_KEY, 'nativetombstone1');
  vi.resetModules();

  const edgevec = await import('edgevec');
  await edgevec.default(readFileSync(require.resolve('edgevec/edgevec_bg.wasm')));
  const { getStorageDbNames } = await import('../storage/profile');
  const vectorIndex = await import('./vector-index');
  modules = { edgevec, vectorIndex, indexName: getStorageDbNames().vector };
});

afterEach(() => {
  activeIndex?.dispose();
  activeIndex = null;
  if (modules) modules.vectorIndex.VectorIndex['instance'] = null;
  modules = null;
  vi.restoreAllMocks();
});

describe('VectorIndex real-WASM tombstone hardening (PC-85/PC-88)', () => {
  it('PC-85: keeps replacement vectors searchable before save and after fresh reload (tombstone ratio >= 0.3)', async () => {
    const { vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    const original = Array.from({ length: 12 }, (_, i) => entry('docA', i, `chunk ${i}`));
    const originalIds = await index.addBatch(original);
    expect(originalIds).toHaveLength(12);

    // Replacement = full removal then re-add: this crosses the native's
    // compaction-threshold ratio (12 tombstones vs 12 re-adds = 0.5), the
    // exact state where the unhardened native stops returning new inserts.
    await index.removeEntriesByIds(originalIds);
    const replacement = Array.from({ length: 12 }, (_, i) => entry('docA', i, `chunk ${i}`));
    const replacementIds = await index.addBatch(replacement);
    expect(replacementIds).toHaveLength(12);

    // Before save: every own chunk is returned by its exact vector.
    for (const chunk of replacement) {
      await expectSearchHit(index, chunk.vector, 'docA', `chunk ${chunk.chunkIndex}`);
    }

    // After save + fresh reload: same falsifier, remapped persisted state.
    await index.save();
    activeIndex?.dispose();
    activeIndex = null;
    modules!.vectorIndex.VectorIndex['instance'] = null;
    const reloaded = vectorIndex.VectorIndex.getInstance();
    activeIndex = reloaded;
    await reloaded.initialize();
    for (const chunk of replacement) {
      await expectSearchHit(reloaded, chunk.vector, 'docA', `chunk ${chunk.chunkIndex}`);
    }
  });

  it('PC-85: keeps retry vectors searchable after a partial-failure rollback', async () => {
    const { edgevec, vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    const originalInsert = edgevec.EdgeVec.prototype.insert;
    const failingInsert = vi.spyOn(edgevec.EdgeVec.prototype, 'insert').mockImplementationOnce(function (this: unknown, vector: Float32Array) {
      const id = originalInsert.call(this, vector);
      // Model the native's allocate-then-throw fault shape.
      throw new Error('synthetic insert fault after allocation');
    });
    const attempt = Array.from({ length: 4 }, (_, i) => entry('docB', i, `chunk ${i}`));
    await expect(index.addBatch(attempt)).rejects.toThrow();
    expect(failingInsert).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();

    // Retry on the tombstone left by the rollback: the unhardened native's
    // ratio gate (1 tombstone vs 0 live = Infinity) would poison these.
    const retry = Array.from({ length: 4 }, (_, i) => entry('docB', i, `chunk ${i}`));
    const retryIds = await index.addBatch(retry);
    expect(retryIds).toHaveLength(4);
    for (const chunk of retry) {
      await expectSearchHit(index, chunk.vector, 'docB', `chunk ${chunk.chunkIndex}`);
    }

    // And after a save + fresh reload the retry's vectors are still exact.
    await index.save();
    activeIndex?.dispose();
    activeIndex = null;
    modules!.vectorIndex.VectorIndex['instance'] = null;
    const reloaded = vectorIndex.VectorIndex.getInstance();
    activeIndex = reloaded;
    await reloaded.initialize();
    for (const chunk of retry) {
      await expectSearchHit(reloaded, chunk.vector, 'docB', `chunk ${chunk.chunkIndex}`);
    }

    // The persisted native carries EXACTLY the retried corpus and no
    // leftover: a 0-based cursor assumption fails the rollback
    // (softDelete(0) is rejected by the 1-based native), so the fault's
    // allocated id stays LIVE and the saved counts expose the leak
    // (5 live instead of 4). The swap-in (live=0 guard) legitimately
    // replaces the emptied instance with a fresh one, so the rollback's
    // tombstone no longer persists either.
    const twin = await modules!.edgevec.EdgeVec.load(modules!.indexName);
    try {
      expect(twin.liveCount()).toBe(4);
      expect(twin.deletedCount()).toBe(0);
    } finally {
      twin.free();
    }
  });

  it('PC-88: a first-allocation fault leaves no live leak and the cursor stays aligned with the native', async () => {
    const { edgevec, vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();

    // Fault 1: the native's very first insert allocates id 1 and throws.
    const originalInsert = edgevec.EdgeVec.prototype.insert;
    vi.spyOn(edgevec.EdgeVec.prototype, 'insert').mockImplementationOnce(function (this: unknown, vector: Float32Array) {
      const id = originalInsert.call(this, vector);
      throw new Error('synthetic first-allocation fault');
    });
    await expect(index.addBatch([entry('docC', 0, 'chunk 0')])).rejects.toThrow();

    // Fault 2: the retry's first insert faults again.
    vi.spyOn(edgevec.EdgeVec.prototype, 'insert').mockImplementationOnce(function (this: unknown, vector: Float32Array) {
      const id = originalInsert.call(this, vector);
      throw new Error('synthetic first-allocation fault (attempt 2)');
    });
    await expect(index.addBatch([entry('docC', 0, 'chunk 0')])).rejects.toThrow();

    // The third attempt succeeds. With an aligned cursor the two faults
    // leaked nothing: every fault's allocated id was rolled back, so the
    // native's population is exactly the successful batch and the mapping
    // covers it. A 0-based cursor assumption would attempt softDelete(0)
    // (rejected by the native) and leave each fault's id live and unmapped,
    // so liveCount would exceed the mapping and the k-window would carry
    // unreachable vectors.
    const final = Array.from({ length: 2 }, (_, i) => entry('docC', i, `chunk ${i}`));
    const finalIds = await index.addBatch(final);
    expect(finalIds).toHaveLength(2);
    for (const chunk of final) {
      await expectSearchHit(index, chunk.vector, 'docC', `chunk ${chunk.chunkIndex}`);
    }

    // Save + fresh reload: exactly the mapped corpus returns, no ghosts.
    await index.save();
    activeIndex?.dispose();
    activeIndex = null;
    modules!.vectorIndex.VectorIndex['instance'] = null;
    const reloaded = vectorIndex.VectorIndex.getInstance();
    activeIndex = reloaded;
    await reloaded.initialize();
    const docC = reloaded.docEntries('docC');
    expect(docC).toHaveLength(2);
    for (const chunk of final) {
      await expectSearchHit(reloaded, chunk.vector, 'docC', `chunk ${chunk.chunkIndex}`);
    }

    // Two faults, two rolled-back allocations: the persisted native holds
    // EXACTLY the two mapped vectors and nothing else. The 0-based
    // assumption leaves each fault's id live and unmapped instead (4 live).
    // The swap-in (live=0 guard) legitimately clears the rollback
    // tombstones with the emptied instance.
    const twin = await modules!.edgevec.EdgeVec.load(modules!.indexName);
    try {
      expect(twin.liveCount()).toBe(2);
      expect(twin.deletedCount()).toBe(0);
    } finally {
      twin.free();
    }
  });
});
