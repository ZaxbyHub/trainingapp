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

type TestVectorIndex = import('./vector-index').VectorIndex;

let modules: LoadedModules | null = null;
let activeIndex: TestVectorIndex | null = null;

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

function entry(
  docId: string,
  axis: number,
  text: string,
): import('../../types/embedding').EmbeddingEntry & { docId: string; text: string } {
  return { docId, chunkIndex: axis, vector: unitVector(axis), text };
}

type NativeProbe = { liveCount(): number; deletedCount(): number };

/** Runtime read of the live native instance for immediate-state assertions
 * (the round-34 falsifiers demand the post-fault state BEFORE any save -
 * the old save-merge rebuild masks leaks in persisted counts). */
function nativeOf(index: TestVectorIndex): NativeProbe {
  return (index as unknown as { index: NativeProbe }).index;
}

async function expectSearchHit(
  index: TestVectorIndex,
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

    // Immediate post-fault native state (PC-88 falsifier, read BEFORE any
    // save - the save-merge rebuild would discard the leak and mask it):
    // the fault's allocated id 1 was rolled back (1 tombstone, live 0). The
    // 0-based cursor assumption attempts softDelete(0) - rejected by the
    // 1-based native - so the leak stays live (liveCount 1, deleted 0).
    expect(nativeOf(index).liveCount()).toBe(0);
    expect(nativeOf(index).deletedCount()).toBe(1);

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

    // Durable coverage only - NOT the pre-fix discriminator: the old
    // save-merge rebuild also produced this four-vector, zero-tombstone
    // corpus from the leaked state (it discards unmapped ids and rebuilds
    // without tombstones), so the saved counts cannot distinguish the
    // 0-based cursor assumption on their own. The IMMEDIATE native-state
    // assertions above (live 0 / one rollback tombstone, read before any
    // save) are what expose the pre-fix leak. The swap-in (live=0 guard)
    // legitimately replaces the emptied instance with a fresh one.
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

    // Immediate post-fault native state (PC-88 falsifier, read BEFORE any
    // save): fault 2 ran on the FRESH instance the live=0 swap-in installed
    // after fault 1 emptied the index, so its rollback tombstone is the
    // only one (live 0, deleted 1). The 0-based assumption leaves fault
    // ids live and unmapped instead (live >= 1 here).
    expect(nativeOf(index).liveCount()).toBe(0);
    expect(nativeOf(index).deletedCount()).toBe(1);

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

    // Durable coverage only - NOT the pre-fix discriminator: the old
    // save-merge rebuild likewise produced this two-vector,
    // zero-tombstone corpus from the leaked state. The IMMEDIATE
    // native-state assertions above are the pre-fix discriminators. The
    // swap-in (live=0 guard) legitimately clears the rollback tombstones
    // with the emptied instance.
    const twin = await modules!.edgevec.EdgeVec.load(modules!.indexName);
    try {
      expect(twin.liveCount()).toBe(2);
      expect(twin.deletedCount()).toBe(0);
    } finally {
      twin.free();
    }
  });

  it('R7: concurrent empty-graph writers both survive the swap-in (no lost batch, no double install)', async () => {
    const { vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    const first = [entry('docE1', 0, 'e1 chunk'), entry('docE1', 1, 'e1 second')];
    const firstIds = await index.addBatch(first);
    await index.removeEntriesByIds(firstIds);
    expect(nativeOf(index).liveCount()).toBe(0);

    // Stall createEdgeVec so BOTH concurrent addBatch calls pass the
    // empty-state check before either publishes its fresh graph - the
    // round-14 R7 interleaving.
    const originalCreate = (index as unknown as { createEdgeVec(): Promise<unknown> }).createEdgeVec.bind(index);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const createSpy = vi.spyOn(index as unknown as { createEdgeVec(): Promise<unknown> }, 'createEdgeVec')
      .mockImplementation(async () => { await barrier; return originalCreate(); });

    const batchA = [entry('docE2', 0, 'a chunk'), entry('docE2', 1, 'a second')];
    const batchB = [entry('docE3', 0, 'b chunk')];
    const promiseA = index.addBatch(batchA);
    const promiseB = index.addBatch(batchB);
    release();
    const [idsA, idsB] = await Promise.all([promiseA, promiseB]);
    vi.restoreAllMocks();
    expect(idsA).toHaveLength(2);
    expect(idsB).toHaveLength(1);

    // BOTH batches' vectors are searchable in the SAME live graph - the
    // unguarded publication would overwrite the first batch's graph (and
    // free the captured instance twice).
    for (const chunk of [...batchA, ...batchB]) {
      await expectSearchHit(index, chunk.vector, chunk.docId, chunk.text);
    }
    expect(nativeOf(index).liveCount()).toBe(3);
  });

  it('R7: disposal during the empty-graph rebuild voids the operation and never resurrects the index', async () => {
    const { vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    const docs = [entry('docF', 0, 'f chunk')];
    const docIds = await index.addBatch(docs);
    await index.removeEntriesByIds(docIds);

    const originalCreate = (index as unknown as { createEdgeVec(): Promise<unknown> }).createEdgeVec.bind(index);
    let reached!: () => void;
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(index as unknown as { createEdgeVec(): Promise<unknown> }, 'createEdgeVec')
      .mockImplementation(async () => { reached(); await barrier; return originalCreate(); });

    const rebuilding = index.addBatch([entry('docF', 0, 'f chunk')]);
    await reachedPromise;
    index.dispose();
    release();
    // Post-fix the replacement revalidates the lifecycle generation after
    // the await and aborts; the unguarded version publishes a fresh graph
    // AFTER disposal and the batch resolves against the resurrected
    // instance.
    await expect(rebuilding).rejects.toThrow(/lifecycle changed/);
    vi.restoreAllMocks();

    // The lifecycle is sane: a fresh instance initializes and serves.
    modules!.vectorIndex.VectorIndex['instance'] = null;
    const fresh = vectorIndex.VectorIndex.getInstance();
    activeIndex = fresh;
    await fresh.initialize();
    const again = [entry('docG', 0, 'g chunk')];
    const againIds = await fresh.addBatch(again);
    expect(againIds).toHaveLength(1);
    await expectSearchHit(fresh, again[0].vector, 'docG', 'g chunk');
  });

  it('R8: the single-vector addVector path runs the same zero-live recovery', async () => {
    const { vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    const original = [entry('docH', 0, 'h chunk')];
    const originalIds = await index.addBatch(original);
    await index.removeEntriesByIds(originalIds);
    expect(nativeOf(index).liveCount()).toBe(0);

    const single = entry('docH2', 0, 'single chunk');
    await index.addVector(single.vector, single.docId, single.chunkIndex, { text: single.text, source: single.source });

    // The unpatched addVector inserted straight into the emptied graph -
    // the strand left it unsearchable.
    await expectSearchHit(index, single.vector, 'docH2', 'single chunk');
  });

  it('R7b: dispose-and-reinitialize during the rebuild voids the old operation without mutating the new lifecycle', async () => {
    const { vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    const docs = [entry('docI', 0, 'i chunk')];
    const docIds = await index.addBatch(docs);
    await index.removeEntriesByIds(docIds);

    const originalCreate = (index as unknown as { createEdgeVec(): Promise<unknown> }).createEdgeVec.bind(index);
    let reached!: () => void;
    const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    // Stall ONLY the first construction (the held rebuild): the
    // reinitialize's own createEdgeVec must pass through or the test
    // deadlocks on its own barrier.
    let constructions = 0;
    vi.spyOn(index as unknown as { createEdgeVec(): Promise<unknown> }, 'createEdgeVec')
      .mockImplementation(async () => {
        constructions += 1;
        if (constructions === 1) { reached(); await barrier; }
        return originalCreate();
      });

    const rebuilding = index.addBatch([entry('docI', 0, 'i chunk'), entry('docI', 1, 'i chunk 2')]);
    await reachedPromise;
    // The round-15 R7 sequence: dispose AND reinitialize THE SAME instance
    // while the rebuild is held - the disposed flag alone resets to false,
    // so a flag-only check admits the old operation into the new lifecycle.
    index.dispose();
    await index.initialize();
    // The NEW lifecycle then successfully re-adds docI: its pending state
    // flips from the setup's 'remove' to 'put' and its vectors are live.
    // This makes the old batch's stale snapshot restore OBSERVABLE: the
    // unguarded catch would overwrite 'put' with the pre-disposal 'remove'
    // while docI's vectors sit live in the new graph - the next save would
    // treat docI as removed and drop them (round-16 R7).
    const newLifecycle = [entry('docI', 0, 'new i0'), entry('docI', 1, 'new i1')];
    const newIds = await index.addBatch(newLifecycle);
    expect(newIds).toHaveLength(2);
    release();
    // The old operation must reject and must NOT have touched the new
    // lifecycle's pending state.
    await expect(rebuilding).rejects.toThrow(/lifecycle changed/);
    vi.restoreAllMocks();
    const pendingOps = (index as unknown as { pendingOps: Map<string, string> }).pendingOps;
    expect(pendingOps.get('docI'), 'the rejected old-lifecycle batch must not overwrite the new lifecycle pending state').toBe('put');
    expect(nativeOf(index).liveCount()).toBe(2);
    for (const chunk of newLifecycle) {
      await expectSearchHit(index, chunk.vector, 'docI', chunk.text);
    }
    // Durability: the next save persists the NEW lifecycle's corpus.
    await index.save();
    activeIndex?.dispose();
    activeIndex = null;
    modules!.vectorIndex.VectorIndex['instance'] = null;
    const reloaded = vectorIndex.VectorIndex.getInstance();
    activeIndex = reloaded;
    await reloaded.initialize();
    expect(reloaded.docEntries('docI')).toHaveLength(2);
    for (const chunk of newLifecycle) {
      await expectSearchHit(reloaded, chunk.vector, 'docI', chunk.text);
    }
  });

  it('R9: two concurrent batches that individually fit but jointly exceed maxElements cannot both insert', async () => {
    const { vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    // Fixed low capacity for the discrimination: each batch of 5 fits the
    // bound of 8, the pair (10) does not.
    (index as unknown as { config: { maxElements: number } }).config.maxElements = 8;
    const pre = [entry('docJ', 0, 'j0'), entry('docJ', 1, 'j1'), entry('docJ', 2, 'j2')];
    const preIds = await index.addBatch(pre);
    await index.removeEntriesByIds(preIds);
    (index as unknown as { config: { maxElements: number } }).config.maxElements = 8;

    const batchA = Array.from({ length: 5 }, (_, i) => entry('docK', i, `k${i}`));
    const batchB = Array.from({ length: 5 }, (_, i) => entry('docL', i, `l${i}`));
    // The helper await yields the microtask queue for BOTH calls even when
    // no rebuild runs, so both preflights read the same count first.
    const [resA, resB] = await Promise.allSettled([
      index.addBatch(batchA),
      index.addBatch(batchB),
    ]);
    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    const live = nativeOf(index).liveCount();
    expect(live).toBeLessThanOrEqual(8);
    // The fulfilled batch's vectors are exactly what the native holds.
    const winner = fulfilled[0] === resA ? batchA : batchB;
    for (const chunk of winner) {
      await expectSearchHit(index, chunk.vector, chunk.docId, chunk.text);
    }
  });

  it('R10: a capacity-rejected same-document batch must not erase the winner\'s pending state through a save', async () => {
    const { vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    (index as unknown as { config: { maxElements: number } }).config.maxElements = 8;

    // Same document for BOTH batches: the loser's rollback snapshot names
    // exactly the document whose pending state the winner just wrote - the
    // precise R10 collision.
    const batchA = Array.from({ length: 5 }, (_, i) => entry('docM', i, `m${i}`));
    const batchB = Array.from({ length: 5 }, (_, i) => entry('docM', i + 5, `m${i + 5}`));
    const [resA, resB] = await Promise.allSettled([
      index.addBatch(batchA),
      index.addBatch(batchB),
    ]);
    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect(nativeOf(index).liveCount()).toBe(5);

    // The winner's pending 'put' SURVIVES the loser's rejection - the
    // unguarded snapshot restore deleted it, and the next save would then
    // omit the winner's vectors.
    const pendingOps = (index as unknown as { pendingOps: Map<string, string> }).pendingOps;
    expect(pendingOps.get('docM')).toBe('put');

    // And the durability consequence: the save carries the winner's corpus
    // through a fresh reload - all five chunks, exactly once each.
    await index.save();
    activeIndex?.dispose();
    activeIndex = null;
    modules!.vectorIndex.VectorIndex['instance'] = null;
    const reloaded = vectorIndex.VectorIndex.getInstance();
    activeIndex = reloaded;
    await reloaded.initialize();
    expect(reloaded.docEntries('docM')).toHaveLength(5);
    for (const chunk of batchA) {
      await expectSearchHit(reloaded, chunk.vector, 'docM', chunk.text);
    }
  });

  it('PC-90: search scores are cosine similarities for NON-self pairs, before and after persistence', async () => {
    const { vectorIndex } = modules!;
    const index = vectorIndex.VectorIndex.getInstance();
    activeIndex = index;
    await index.initialize();
    // 24 vectors: beyond the size where the broken cosine kernel still
    // accidentally answers, so this also rejects the pre-fix boundary.
    const docs = Array.from({ length: 24 }, (_, i) => entry(`docD${i}`, i, `chunk ${i}`));
    const ids = await index.addBatch(docs);
    expect(ids).toHaveLength(24);

    const dot = (a: Float32Array, b: Float32Array): number => {
      let sum = 0;
      for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
      return sum;
    };

    // Query with docD0's vector; docD1's hit must carry the independently
    // computed cosine similarity (dot product of the two unit vectors) -
    // the native reports squared L2 distances, so a double-squared
    // conversion (or none) fails this assertion even though an exact
    // self-match (~1) cannot distinguish the units.
    const query = docs[0].vector;
    const results = await index.search(query, { k: 16 });
    const own = results.find((r) => r.docId === 'docD0');
    expect(own).toBeDefined();
    expect(own!.score).toBeCloseTo(1, 5);
    // Verify BY RECONSTRUCTION (no membership assertion on a specific
    // non-self doc - which of the 23 other vectors lands in the top-16 is
    // ranking-dependent): every returned non-self hit must carry exactly
    // its own cosine similarity to the query. The broken cosine kernel's
    // degenerate scores (and any double-squared conversion) fail this.
    const byDoc = new Map(docs.map((d) => [d.docId, d.vector]));
    const others = results.filter((r) => r.docId !== 'docD0');
    expect(others.length).toBeGreaterThan(0);
    for (const hit of others) {
      const expected = dot(query, byDoc.get(hit.docId)!);
      expect(hit.score).toBeCloseTo(expected, 4);
    }

    // And after persistence + fresh reload the same non-self semantics.
    await index.save();
    activeIndex?.dispose();
    activeIndex = null;
    modules!.vectorIndex.VectorIndex['instance'] = null;
    const reloaded = vectorIndex.VectorIndex.getInstance();
    activeIndex = reloaded;
    await reloaded.initialize();
    const reloadedResults = await reloaded.search(query, { k: 16 });
    const reloadedOwn = reloadedResults.find((r) => r.docId === 'docD0');
    expect(reloadedOwn).toBeDefined();
    expect(reloadedOwn!.score).toBeCloseTo(1, 5);
    const reloadedByDoc = new Map(docs.map((d) => [d.docId, d.vector]));
    const reloadedOthers = reloadedResults.filter((r) => r.docId !== 'docD0');
    expect(reloadedOthers.length).toBeGreaterThan(0);
    for (const hit of reloadedOthers) {
      const expected = dot(query, reloadedByDoc.get(hit.docId)!);
      expect(hit.score).toBeCloseTo(expected, 4);
    }
  });
});
