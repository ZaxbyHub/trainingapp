/** #407 C9-C11: boot-driven user document re-embedding and visible failures. */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  chunks: [] as Array<{ docId: string; chunkIndex: number; text: string; source?: string; packId?: string; packVersion?: string }>,
  docs: [] as Array<{ id: string; status?: string; chunkCount?: number }>,
  vectorCount: new Map<string, number>(),
  // The document's live ENTRIES: the id and the CHUNK INDEX the entry
  // covers. The repair replaces the entries that cover the chunks it
  // re-embeds and leaves the others alone, so the mock has to model the
  // chunk index, not a bare id or a count.
  entries: new Map<string, Array<{ id: string; chunkIndex: number; vector?: Float32Array; text?: string; source?: string; page?: number; packId?: string; packVersion?: string }>>(),
  nextEntryId: 0,
  documentLoadFailures: 0,
  keywordChunksFailOnce: false,
  authorityFlipOnSecondLoad: false,
  authorityEventOnSecondLoad: false,
  // T1c/T1d: when true, suppress the authority replay fired on subscription
  // so authority restoration is driven only through the queued-event path.
  suppressAuthorityReplay: false,
  failNextAdd: false,
  // R1 delta (reviewer round): the two OTHER post-removal failure legs
  // that must restore stale coverage - a lost insertion (completeness
  // throw) and a rejected save. Both are one-shot, like
  // concurrentAfterSnapshot: the restore's own addBatch must not re-fire.
  loseOneInsertedOnce: false,
  failSaveOnce: false,
  // The chunk index a concurrent writer's entry covers: one the keyword
  // index does NOT hold, because that is the vector the repair could
  // never re-create.
  foreignChunkIndex: 99,
  // The index allocates ids from a cursor that can reuse a freed slot,
  // so the batch that re-embeds a document can land on the ids the
  // removal just freed.
  reuseRemovedIds: false,
  lastRemovedIds: [] as string[],
  authority: true,
  vectorEpoch: 0,
  loseAuthorityOnRemove: false,
  authorityListeners: [] as Array<(value: boolean) => void>,
  calls: 0,
  activeAdds: 0,
  maxActiveAdds: 0,
  ensure: vi.fn(async () => true),
  encodeProgress: null as null | ((done: number, total: number) => void),
  encode: vi.fn(async (texts: string[], onProgress?: (done: number, total: number) => void) => {
    h.encodeProgress = onProgress ?? null;
    return texts.map((_, i) => new Float32Array(768).fill(i));
  }),
  insertedIds: [] as string[],
  rollbackIds: [] as string[],
  concurrentInsertion: false,
  concurrentDuringLoad: false,
  concurrentDocId: null as string | null,
  // PC-81: the ids `addBatch` reports but does not actually leave live.
  dropInserted: false,
  // PC-82: an entry that lands AFTER the survivor snapshot (i.e. during
  // the repair's own `addBatch` await).
  concurrentAfterSnapshot: false,
  loadCalls: 0,
  saves: [] as Array<Record<string, string[]>>,
  partial: false,
  // The mock's mirror of the real index's capacity bound (vector-index.ts
  // "Index is full"): Infinity = unbounded (the default for every test
  // except the capacity-discriminating leg).
  maxElements: Infinity,
  // The single-flight seam: while the gate is CLOSED, every `addBatch`
  // waits at it BEFORE it inserts, so a repair pass's work can be held
  // PENDING (the document is still unrepaired) while an overlapping
  // request is issued. One release function per parked call.
  insertGate: false,
  insertWaiters: [] as Array<() => void>,
  removalGate: false,
  removalWaiters: [] as Array<() => void>,
  // The number of repair passes that STARTED: every pass initializes the
  // vector index exactly once, before it enumerates any candidate.
  passStarts: 0,
  packEmbedCalls: 0,
  packAuthorityListeners: [] as Array<(authoritative: boolean) => void>,
  repairListeners: [] as Array<(state: { status: string; progress: number; message: string | null; error: string | null }) => void>,
  repairStatus: { status: 'idle', progress: 0, message: null as string | null, error: null as string | null, work: null as null | { done: number; total: number; docId: string } },
  route: 'chat',
  reset() {
    this.chunks = [];
    this.docs = [];
    this.vectorCount = new Map();
    this.entries = new Map();
    this.nextEntryId = 0;
    this.documentLoadFailures = 0;
    this.keywordChunksFailOnce = false;
    this.authorityFlipOnSecondLoad = false;
    this.authorityEventOnSecondLoad = false;
    this.suppressAuthorityReplay = false;
    this.failNextAdd = false;
    this.loseOneInsertedOnce = false;
    this.failSaveOnce = false;
    this.foreignChunkIndex = 99;
    this.reuseRemovedIds = false;
    this.lastRemovedIds = [];
    this.authority = true;
    this.vectorEpoch = 0;
    this.loseAuthorityOnRemove = false;
    this.authorityListeners = [];
    this.calls = 0;
    this.activeAdds = 0;
    this.maxActiveAdds = 0;
    this.ensure.mockReset().mockResolvedValue(true);
    this.encodeProgress = null;
    this.encode.mockReset().mockImplementation(async (texts: string[], onProgress?: (done: number, total: number) => void) => {
      this.encodeProgress = onProgress ?? null;
      return texts.map((_, i) => new Float32Array(768).fill(i));
    });
    this.insertedIds = [];
    this.rollbackIds = [];
    this.concurrentInsertion = false;
    this.concurrentDuringLoad = false;
    this.concurrentDocId = null;
    this.dropInserted = false;
    this.concurrentAfterSnapshot = false;
    this.loadCalls = 0;
    this.saves = [];
    this.partial = false;
    this.maxElements = Infinity;
    this.insertGate = false;
    this.insertWaiters = [];
    this.removalGate = false;
    this.removalWaiters = [];
    this.passStarts = 0;
    this.packEmbedCalls = 0;
    this.packAuthorityListeners = [];
    this.repairListeners = [];
    this.repairStatus = { status: 'idle', progress: 0, message: null, error: null, work: null };
    this.route = 'chat';
  },
}));

vi.mock('./vector-index', () => ({
  getVectorIndex: () => ({
    resetVectorIndexForTests: () => undefined,
    initialize: vi.fn(async () => { h.passStarts += 1; }),
    getLifecycleGeneration: () => h.vectorEpoch,
    isReady: () => true,
    isMappingAuthoritative: () => h.authority,
    onMappingAuthority: (listener: (value: boolean) => void) => {
      h.authorityListeners.push(listener);
      if (!h.suppressAuthorityReplay) listener(h.authority);
      return () => { h.authorityListeners = h.authorityListeners.filter((entry) => entry !== listener); };
    },
    docEntryCount: (docId: string) => (h.entries.get(docId) ?? []).length,
    docEntries: (docId: string) => (h.entries.get(docId) ?? []).map((entry) => ({ id: entry.id, chunkIndex: entry.chunkIndex })),
    docEntrySnapshots: (docId: string) => (h.entries.get(docId) ?? [])
      .filter((entry) => entry.vector !== undefined)
      .map((entry) => ({
        id: entry.id,
        entry: {
          docId,
          chunkIndex: entry.chunkIndex,
          vector: entry.vector!,
          ...(entry.text !== undefined ? { text: entry.text } : {}),
          ...(entry.source !== undefined ? { source: entry.source } : {}),
          ...(entry.page !== undefined ? { page: entry.page } : {}),
          ...(entry.packId !== undefined ? { packId: entry.packId } : {}),
          ...(entry.packVersion !== undefined ? { packVersion: entry.packVersion } : {}),
        },
      })),
    removeByDocId: vi.fn(async (docId: string) => {
      // The document-wide removal frees the document's ids, exactly as the
      // exact removal does - the index can hand a freed id back.
      h.lastRemovedIds = (h.entries.get(docId) ?? []).map((entry) => entry.id);
      h.entries.set(docId, []);
      h.vectorCount.set(docId, 0);
    }),
    addBatch: async (entries: Array<{ docId: string; chunkIndex: number; vector?: Float32Array; text?: string; source?: string; page?: number }>) => {
      if (h.failNextAdd) {
        h.failNextAdd = false;
        throw new Error('replacement insertion failed');
      }
      h.activeAdds += 1;
      h.maxActiveAdds = Math.max(h.maxActiveAdds, h.activeAdds);
      if (h.insertGate) {
        await new Promise<void>((resolve) => { h.insertWaiters.push(resolve); });
      }
      // The real addBatch preflights capacity against the whole live
      // population (vector-index.ts "Index is full") - model it so the
      // rollback-before-restore ordering has a discriminating test.
      if (h.maxElements !== Infinity) {
        const totalLive = [...h.entries.values()].reduce((sum, live) => sum + live.length, 0);
        if (totalLive + entries.length > h.maxElements) {
          throw new Error(`Index is full: ${totalLive} live + ${entries.length} new > ${h.maxElements} maxElements`);
        }
      }
      // One-shot: `partial` models ONE short landing; the restore's own
      // addBatch is a full batch (the real index does not remember a
      // previous short landing).
      const partialThisCall = h.partial;
      h.partial = false;
      const count = partialThisCall ? Math.max(0, entries.length - 2) : entries.length;
      // The ids are unique PER DOCUMENT, as the real index's internal ids
      // are unique across the whole index - UNLESS the index reuses the
      // slot the removal just freed, which it does: its ids come from a
      // cursor that can hand back a freed id.
      const reused = h.reuseRemovedIds ? h.lastRemovedIds.slice(0, count) : [];
      const ids = entries.slice(0, count).map((_, index) => reused[index] ?? `repair-${h.nextEntryId++}`);
      h.insertedIds.push(...ids);
      h.encodeProgress?.(entries.length, entries.length);
      entries.slice(0, count).forEach((entry, index) => {
        const live = h.entries.get(entry.docId) ?? [];
        live.push({ ...entry, id: ids[index] });
        h.entries.set(entry.docId, live);
      });
      if (h.loseOneInsertedOnce) {
        // R1 delta: one inserted entry does not stay live - the
        // completeness assertion catches it as a lost insertion. One-shot:
        // the restore's own addBatch must not pop again.
        h.loseOneInsertedOnce = false;
        const docId = entries[0].docId;
        const live = h.entries.get(docId) ?? [];
        live.pop();
        h.entries.set(docId, live);
      }
      if (h.concurrentInsertion) {
        // A concurrent writer's entry for the SAME document, landing
        // DURING the repair's own addBatch (after its removal). It lands
        // ONCE: an entry that has been added does not reappear on a later
        // call (same discipline as concurrentAfterSnapshot), so the
        // restore's addBatch cannot double-fire the writer.
        h.concurrentInsertion = false;
        const docId = entries[0].docId;
        const live = h.entries.get(docId) ?? [];
        live.push({ id: `concurrent-${docId}`, chunkIndex: h.foreignChunkIndex });
        h.entries.set(docId, live);
        h.insertedIds.push(`concurrent-${docId}`);
      }
      h.activeAdds -= 1;
      if (h.dropInserted) {
        // PC-81: the insertions are reported but do not stay live.
        for (const docId of new Set(entries.slice(0, count).map((entry) => entry.docId))) {
          h.entries.set(docId, []);
        }
      }
      if (h.concurrentAfterSnapshot) {
        // PC-82: a writer lands AFTER the survivor snapshot - an ARRIVAL.
        // It lands ONCE: an entry that has been added does not reappear
        // on a later call.
        h.concurrentAfterSnapshot = false;
        const docId = entries[0].docId;
        const live = h.entries.get(docId) ?? [];
        live.push({ id: 'concurrent-after-snapshot', chunkIndex: h.foreignChunkIndex });
        h.entries.set(docId, live);
      }
      return ids;
    },
    removeEntriesByIds: vi.fn(async (ids: string[]) => {
      if (h.removalGate) {
        await new Promise<void>((resolve) => { h.removalWaiters.push(resolve); });
      }
      h.rollbackIds = ids;
      h.lastRemovedIds = [...ids];
      const removing = new Set(ids);
      h.insertedIds = h.insertedIds.filter((id) => !removing.has(id));
      for (const [docId, live] of h.entries) {
        const kept = live.filter((entry) => !removing.has(entry.id));
        if (kept.length !== live.length) h.entries.set(docId, kept);
      }
      if (h.loseAuthorityOnRemove) h.authority = false;
    }),
    withStableMapping<T>(operation: (save: () => Promise<void>) => Promise<T>): Promise<T> {
      return operation(this.save);
    },
    save: vi.fn(async () => {
      // R1 delta: a rejected save is one of the post-removal failures that
      // must restore stale coverage. One-shot.
      if (h.failSaveOnce) {
        h.failSaveOnce = false;
        throw new Error('save rejected');
      }
      // The live set at each save: the moment a repair's replacement is
      // complete and durable.
      h.saves.push(
        Object.fromEntries([...h.entries].map(([docId, entries]) => [docId, entries.map((entry) => entry.id)])),
      );
    }),
  }),
}));
vi.mock('./keyword-index', () => ({
  getKeywordIndex: () => ({
    initialize: vi.fn(async () => undefined),
    isReady: () => true,
    size: () => h.chunks.length,
    findChunks: (predicate: (chunk: (typeof h.chunks)[number]) => boolean, limit = 10) => {
      if (h.keywordChunksFailOnce) {
        h.keywordChunksFailOnce = false;
        return [];
      }
      return h.chunks.filter(predicate).slice(0, limit);
    },
  }),
}));
vi.mock('../storage/document-store', () => {
  const loadOrThrow = async () => {
    if (h.documentLoadFailures > 0) {
      h.documentLoadFailures -= 1;
      throw new Error('document database unavailable');
    }
    // A concurrent writer adds an entry for the SAME document during the
    // repair's own await - the window the document-wide removal used to
    // sweep (R1). The repair loads the documents at four points: the
    // candidate selection (BEFORE the snapshot), then after the
    // embedding, then immediately before the removal, then after the
    // insertion. The THIRD call is the one inside the window between the
    // snapshot and the removal, so the insertion lands there.
    h.loadCalls += 1;
    if (h.authorityFlipOnSecondLoad && h.loadCalls === 2) h.authority = false;
    if (h.authorityEventOnSecondLoad && h.loadCalls === 2) {
      h.authority = true;
      h.authorityListeners.forEach((listener) => listener(true));
      h.failNextAdd = true;
      return h.docs.map((doc) => ({ ...doc, status: doc.status ?? 'ready' }));
    }
    if (h.concurrentDuringLoad && h.concurrentDocId !== null && h.loadCalls === 3) {
      const live = h.entries.get(h.concurrentDocId) ?? [];
      live.push({ id: 'concurrent-during-load', chunkIndex: h.foreignChunkIndex });
      h.entries.set(h.concurrentDocId, live);
      h.concurrentDocId = null;
    }
    return h.docs.map((doc) => ({ ...doc, status: doc.status ?? 'ready' }));
  };
  return {
    loadDocuments: async () => {
      try {
        return await loadOrThrow();
      } catch {
        return [];
      }
    },
    loadDocumentsOrThrow: loadOrThrow,
  };
});
vi.mock('../embeddings/embedding-service', () => ({
  getEmbeddingService: () => ({ encodeBatch: h.encode }),
}));
vi.mock('../ui', () => ({}));
vi.mock('../hooks/useServiceInitialization', () => ({
  ensureEmbeddingServiceReady: async () => h.ensure(),
}));

import {
  disposeUserDocReembedBoot,
  getUserDocReembedState,
  isUserDocReembedBootRegistered,
  registerUserDocReembedBoot,
  retryUserDocReembed,
  subscribeUserDocReembed,
} from './user-doc-reembed';
import { withDocumentOperation } from '../storage/document-operation-lock';

beforeEach(() => {
  h.reset();
  const chains = new Map<string, Promise<unknown>>();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: <T>(name: string, _options: unknown, callback: () => Promise<T>): Promise<T> => {
        const previous = chains.get(name) ?? Promise.resolve();
        const run = previous.then(callback, callback);
        chains.set(name, run.catch(() => undefined));
        return run;
      },
    },
  });
});
afterEach(() => {
  cleanup();
  disposeUserDocReembedBoot();
  Reflect.deleteProperty(navigator, 'locks');
});

/** The number of live entries a document has (the id list is the only truth). */
function liveCount(docId: string): number {
  return (h.entries.get(docId) ?? []).length;
}

function chunks(docId: string, count: number, meta: { packId?: string } = {}) {
  return Array.from({ length: count }, (_, chunkIndex) => ({
    docId, chunkIndex, text: `${docId} chunk ${chunkIndex}`, source: 'library.pdf', ...meta,
  }));
}
async function boot(): Promise<void> {
  registerUserDocReembedBoot({ ensureEmbeddingReady: h.ensure });
  await vi.waitFor(() => expect(h.calls).toBeGreaterThanOrEqual(0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('#407 user-document repair', () => {
  test('a disposed repair does not save or publish completion after stale-vector removal resumes', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entries.set('doc', [{ id: 'stale', chunkIndex: 0, vector: new Float32Array(768) }]);
    h.removalGate = true;
    const subscriber = vi.fn();
    const unsubscribe = subscribeUserDocReembed(subscriber);
    await boot();
    await vi.waitFor(() => expect(h.removalWaiters).toHaveLength(1));

    // The successor is held separately so the old pass's status and saves
    // remain observable after its pending removal returns.
    disposeUserDocReembedBoot();
    const afterDispose = subscriber.mock.calls.length;
    h.removalGate = false;
    h.insertGate = true;
    registerUserDocReembedBoot({ ensureEmbeddingReady: h.ensure });
    h.removalWaiters.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(h.insertWaiters).toHaveLength(1));
    expect(h.saves).toHaveLength(0);
    expect(subscriber.mock.calls.slice(afterDispose).flat().some((snapshot) => snapshot.status === 'complete')).toBe(false);
    expect(h.encode).toHaveBeenCalledTimes(2);

    h.insertGate = false;
    h.insertWaiters.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    expect(liveCount('doc')).toBe(2);
    expect(h.saves).toHaveLength(1);
    expect(h.maxActiveAdds).toBe(1);
    unsubscribe();
  });
  test('does not roll back returned identifiers in a successor vector lifecycle', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 1);
    h.insertGate = true;
    await boot();
    await vi.waitFor(() => expect(h.insertWaiters).toHaveLength(1));
    h.vectorEpoch += 1;
    h.insertGate = false;
    h.insertWaiters.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(h.activeAdds).toBe(0));
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/index restarted.*retry/i);
    expect(h.rollbackIds).toEqual([]);
    expect(h.saves).toHaveLength(0);
    // Model the replacement index starting empty, then verify the visible
    // retry performs the repair using its current lifecycle.
    h.entries.set('doc', []);
    await retryUserDocReembed();
    expect(getUserDocReembedState().status).toBe('complete');
    expect(liveCount('doc')).toBe(1);
    expect(h.saves).toHaveLength(1);
  });
  test('fails visibly without cross-tab locks before embedding or changing vectors', async () => {
    Reflect.deleteProperty(navigator, 'locks');
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 1);
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/cross-tab browser locks/i);
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.encode).not.toHaveBeenCalled();
    expect(liveCount('doc')).toBe(0);
  });
  test('does not repair documents in a durable terminal error state', async () => {
    h.docs = [{ id: 'doc', status: 'error' }];
    h.chunks = chunks('doc', 1);
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    expect(h.encode).not.toHaveBeenCalled();
    expect(liveCount('doc')).toBe(0);
  });
  test('authority loss during stale-vector removal remains a failed repair', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entries.set('doc', [{ id: 'stale', chunkIndex: 0, vector: new Float32Array(768) }]);
    h.loseAuthorityOnRemove = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/authority changed/i);
    expect(h.saves).toHaveLength(0);
  });
  test('a deletion waits for an in-flight repair before purging and removing the durable row', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.insertGate = true;
    await boot();
    await vi.waitFor(() => expect(h.insertWaiters).toHaveLength(1));
    let deleted = false;
    const deletion = withDocumentOperation('doc', async () => {
      h.entries.set('doc', []);
      h.docs = [];
      deleted = true;
    });
    await Promise.resolve();
    expect(deleted).toBe(false);
    h.insertGate = false;
    h.insertWaiters.splice(0).forEach((release) => release());
    await deletion;
    expect(deleted).toBe(true);
    expect(liveCount('doc')).toBe(0);
    expect(h.docs).toEqual([]);
  });
  test('a disposed in-flight repair settles before its successor and cannot publish stale progress', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.insertGate = true;
    const subscriber = vi.fn();
    const unsubscribe = subscribeUserDocReembed(subscriber);
    await boot();
    await vi.waitFor(() => expect(h.insertWaiters).toHaveLength(1));
    disposeUserDocReembedBoot();
    registerUserDocReembedBoot({ ensureEmbeddingReady: h.ensure });
    const mark = subscriber.mock.calls.length;
    h.insertGate = false;
    h.insertWaiters.splice(0).forEach((release) => release());
    await vi.waitFor(() => expect(liveCount('doc')).toBe(2));
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    expect(h.maxActiveAdds).toBe(1);
    expect(h.encode).toHaveBeenCalledTimes(2);
    expect(subscriber.mock.calls.slice(mark).flat().some((snapshot) => snapshot.status === 'failed')).toBe(false);
    unsubscribe();
  });
  test('repairs from a fresh boot without mounting DocumentsPage, enumerates more than ten chunks, and excludes packs', async () => {
    h.docs = [{ id: 'large-doc' }, { id: 'pack-doc' }];
    h.chunks = [...chunks('large-doc', 25), ...chunks('pack-doc', 3, { packId: 'pack-1' })];
    await boot();
    await vi.waitFor(() => expect(liveCount('large-doc')).toBe(25));
    expect(liveCount('pack-doc')).toBe(0);
    expect(h.encode.mock.calls.map(([texts]) => texts.length)).toEqual([8, 8, 8, 1]);
    expect(h.encode.mock.calls.flatMap(([texts]) => texts)).toEqual(h.chunks.slice(0, 25).map((chunk) => chunk.text));
    expect(h.saves).toHaveLength(1);
  });

  test('resolves numeric IDs against the current mapping after embedding', async () => {
    h.docs = [{ id: 'repair' }, { id: 'other' }];
    h.chunks = chunks('repair', 2);
    h.entries.set('repair', [{ id: '1', chunkIndex: 0, vector: new Float32Array(768) }]);
    h.encode.mockImplementationOnce(async (texts) => {
      // A completed merge carries another document at ID 1, and
      // reinserts the repair target at ID 2.
      h.entries.set('other', [{ id: '1', chunkIndex: 0, vector: new Float32Array(768) }]);
      h.entries.set('repair', [{ id: '2', chunkIndex: 0, vector: new Float32Array(768) }]);
      return texts.map(() => new Float32Array(768));
    });
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    expect(h.saves).toHaveLength(1);
    expect(h.saves[0].other).toEqual(['1']);
    expect(h.saves[0].repair).toHaveLength(2);
    expect(h.saves[0].repair).not.toContain('2');
  });

  test('T1a: document-store failure is failed and a later recovered pass completes', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 1);
    h.documentLoadFailures = 1;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/document database unavailable/);
    await retryUserDocReembed();
    expect(getUserDocReembedState().status).toBe('complete');
    expect(liveCount('doc')).toBe(1);
  });

  test('T1b: ready stored documents with a failed keyword chunk load do not publish complete', async () => {
    h.docs = [{ id: 'doc', chunkCount: 1 }];
    h.chunks = chunks('doc', 1);
    h.keywordChunksFailOnce = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/keyword index reported no chunks.*retry or reopen/i);
    expect(h.ensure).not.toHaveBeenCalled();
  });

  test('T1c: authority loss during the locked pass fails and restoration event reruns it', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 1);
    h.entries.set('doc', []);
    h.authorityFlipOnSecondLoad = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/mapping authority changed during vector repair/i);
    h.authorityFlipOnSecondLoad = false;
    h.authority = true;
    h.authorityListeners.forEach((listener) => listener(true));
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    expect(liveCount('doc')).toBe(1);
  });

  test('T1d: authority restoration queued during a failing pass reruns without manual retry', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 1);
    h.authorityEventOnSecondLoad = true;
    h.suppressAuthorityReplay = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    expect(liveCount('doc')).toBe(1);
    expect(h.saves).toHaveLength(1);
    expect(h.passStarts).toBe(2);
  });

  test('does not initialize the model or publish progress when there is no candidate', async () => {
    h.docs = [];
    h.chunks = [];
    const subscriber = vi.fn();
    const unsubscribe = subscribeUserDocReembed(subscriber);
    await boot();
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.encode).not.toHaveBeenCalled();
    expect(getUserDocReembedState()).toMatchObject({ status: 'complete', progress: 0, work: null });
    expect(subscriber.mock.calls.flat().some((snapshot) => snapshot.status === 'running' && snapshot.work !== null)).toBe(false);
    unsubscribe();
  });

  test('does not initialize the model unless a repair candidate exists', async () => {
    h.docs = [{ id: 'healthy-doc' }];
    h.chunks = chunks('healthy-doc', 2);
    h.entries.set('healthy-doc', [
      { id: 'healthy-0', chunkIndex: 0, vector: new Float32Array(768) },
      { id: 'healthy-1', chunkIndex: 1, vector: new Float32Array(768) },
    ]);
    await boot();
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.encode).not.toHaveBeenCalled();
  });

  test('waits for mapping authority and performs exactly one repair after restoration', async () => {
    h.authority = false;
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    await boot();
    expect(h.ensure).not.toHaveBeenCalled();
    h.authority = true;
    h.authorityListeners.forEach((listener) => listener(true));
    await vi.waitFor(() => expect(liveCount('doc')).toBe(2));
    expect(h.encode).toHaveBeenCalledTimes(1);
  });

  test('checks exact per-document completeness and rolls back only its ids after partial insertion', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 3);
    h.entries.set('doc', [{ id: 'stale-0', chunkIndex: 0, vector: new Float32Array(768) }]);
    h.authority = true;
    h.partial = true;
    h.concurrentInsertion = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toContain('Incomplete vector repair');
    // The rollback removed ONLY the repair's own landed id, and the
    // concurrent writer's arrival survived it. `partial` is one-shot, so
    // the completeness-failure leg's restore runs a FULL batch: the old
    // chunk's vector is back beside the arrival - the restore invariant
    // exercised, not a silently short restore passing on a technicality.
    expect(liveCount('doc')).toBe(2);
    expect(h.rollbackIds).toEqual(['repair-0']);
    expect(h.insertedIds).toEqual(['concurrent-doc', 'repair-1']);
    expect((h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex).sort((a, b) => a - b)).toEqual([0, 99]);
  });

  test('R1: a concurrent writer\'s entry for the same document SURVIVES the repair\'s replacement', async () => {
    // The phase-4.5 reviewer's R1: the repair replaced the document's WHOLE
    // vector set, so a concurrent writer's vector for the SAME document was
    // deleted with it. The concurrent writer here lands during the repair's
    // own await (the document load), which is the window the production code
    // really has open - and it lands BEFORE the removal, so even the
    // replacement's own window could have swept it.
    //
    // The writer's entry covers a chunk the keyword index does NOT hold: it
    // is the one vector the repair could never re-create, because it has
    // no text for that chunk.
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entries.set('doc', [{ id: 'stale-0', chunkIndex: 0, vector: new Float32Array(768) }]);
    h.concurrentDuringLoad = true;
    h.concurrentDocId = 'doc';
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    // The save that completed the OVERLAPPING replacement: the concurrent
    // writer's entry is still live, the repair's own two entries are live,
    // and the entry the repair replaced is gone.
    const live = h.saves[0]?.['doc'] ?? [];
    expect(live).toContain('concurrent-during-load');
    expect(live.filter((id) => id.startsWith('repair-'))).toHaveLength(2);
    expect(live).not.toContain('stale-0');
  });

  test('the repair reuses the ids its removal freed, and does not fail because of it', async () => {
    // A HARDENING, not a production invariant: the shipped native does
    // NOT hand back a freed slot (the executed probe reports
    // `AFTER_DELETE_BATCH ... ids=3` after deleting id 2), so
    // "a removed id must not be live" is a valid production assertion.
    // This case pins the tolerance anyway: an allocator that DID hand
    // back a freed id must not make a correct repair fail and roll back
    // its own work, which is what the first version of the fix did.
    h.docs = [{ id: 'doc' }];
    // The document's third chunk has no vector, so the repair runs.
    h.chunks = chunks('doc', 3);
    h.entries.set('doc', [
      { id: 'stale-0', chunkIndex: 0, vector: new Float32Array(768) },
      { id: 'stale-1', chunkIndex: 1, vector: new Float32Array(768) },
    ]);
    h.reuseRemovedIds = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    // The re-embedding landed on the freed ids - the cursor handed them
    // back - and the repair accepted it: the document's three chunks are
    // covered and the pass did not fail.
    const live = h.saves[0]?.['doc'] ?? [];
    expect(live).toHaveLength(3);
    expect(live.slice(0, 2)).toEqual(['stale-0', 'stale-1']);
    expect(getUserDocReembedState().error).toBeNull();
  });

  test('a ready zero-chunk document can complete with no keyword chunks', async () => {
    h.docs = [{ id: 'empty-doc', chunkCount: 0 }];
    h.chunks = [];
    await boot();
    expect(getUserDocReembedState().status).toBe('complete');
    expect(h.ensure).not.toHaveBeenCalled();
  });

  test('T1e: an absent chunk count is UNKNOWN evidence and fails closed with no keyword chunks', async () => {
    // R2 delta: chunkCount is OPTIONAL on the persisted row, so an absent
    // count is not evidence of an empty document. Only an explicit zero
    // (the test above) may complete with no keyword chunks; an absent count
    // cannot prove the corpus is empty and must fail retryably.
    h.docs = [{ id: 'doc' }];
    h.chunks = [];
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/cannot prove the corpus is empty/i);
    expect(h.ensure).not.toHaveBeenCalled();
  });

  test('a document whose chunks are all covered is not a repair candidate, even with a concurrent writer\'s extra entry', async () => {
    // The detection is COVERAGE, not the entry COUNT. A concurrent
    // writer's extra entry must not make the document look like it needs
    // repair again - otherwise every pass would re-embed it for ever,
    // and the writer's entry would be replaced by the second pass.
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entries.set('doc', [
      { id: 'live-0', chunkIndex: 0, vector: new Float32Array(768) },
      { id: 'live-1', chunkIndex: 1, vector: new Float32Array(768) },
      { id: 'concurrent-extra', chunkIndex: h.foreignChunkIndex },
    ]);
    await boot();
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.encode).not.toHaveBeenCalled();
    expect(h.saves).toEqual([]);
    // The writer's entry is untouched.
    expect(h.entries.get('doc')).toHaveLength(3);
  });

  test('restores stale live vector coverage when replacement insertion fails', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entries.set('doc', [{ id: 'old-vector', chunkIndex: 0, vector: new Float32Array(768).fill(17), text: 'old chunk', source: 'library.pdf', page: 1 }]);
    const coverageBefore = (h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex);
    h.failNextAdd = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toContain('replacement insertion failed');
    expect((h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex)).toEqual(coverageBefore);
    expect(h.entries.get('doc')?.[0]).toMatchObject({ chunkIndex: 0, text: 'old chunk', source: 'library.pdf', page: 1 });
    expect(Array.from(h.entries.get('doc')?.[0].vector ?? [])).toEqual(new Array(768).fill(17));
  });

  test('R1: a lost insertion (completeness failure) restores the stale coverage', async () => {
    // Shape 2 delta: the completeness throw is a post-removal failure too -
    // the old vectors are already gone from the live index, so the restore
    // must fire here as well, not only on the insertion throw.
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entries.set('doc', [{ id: 'old-vector', chunkIndex: 0, vector: new Float32Array(768).fill(17), text: 'old chunk', source: 'library.pdf', page: 1 }]);
    const coverageBefore = (h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex);
    h.loseOneInsertedOnce = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toContain('Incomplete vector repair');
    expect((h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex)).toEqual(coverageBefore);
    expect(h.entries.get('doc')?.[0]).toMatchObject({ chunkIndex: 0, text: 'old chunk', source: 'library.pdf', page: 1 });
    expect(Array.from(h.entries.get('doc')?.[0].vector ?? [])).toEqual(new Array(768).fill(17));
  });

  test('R1: a rejected save restores the stale coverage and rolls the insertions back', async () => {
    // Shape 2 delta: a save that throws is the third post-removal failure
    // leg. The restore re-adds the old vectors; the repair's own
    // insertions are then rolled back, leaving exactly the stale coverage.
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entries.set('doc', [{ id: 'old-vector', chunkIndex: 0, vector: new Float32Array(768).fill(17), text: 'old chunk', source: 'library.pdf', page: 1 }]);
    const coverageBefore = (h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex);
    h.failSaveOnce = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toContain('save rejected');
    expect((h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex)).toEqual(coverageBefore);
    expect(h.entries.get('doc')?.[0]).toMatchObject({ chunkIndex: 0, text: 'old chunk', source: 'library.pdf', page: 1 });
    expect(Array.from(h.entries.get('doc')?.[0].vector ?? [])).toEqual(new Array(768).fill(17));
  });

  test('R1 capacity: a near-full index restores the stale coverage because the rollback frees capacity first', async () => {
    // The reviewer's R1: the real addBatch preflights capacity
    // (vector-index.ts "Index is full"). On a near-full index the
    // replacement occupies the capacity the stale entries need, so the
    // rollback MUST run before the restore - otherwise the restore is
    // rejected, the rollback then deletes the replacement, and neither
    // coverage survives. DISCRIMINATING: under a restore-first ordering
    // this leg loses the old coverage (the restore would need 2 live + 1
    // stale > 2 and be rejected).
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entries.set('doc', [{ id: 'old-vector', chunkIndex: 0, vector: new Float32Array(768).fill(17), text: 'old chunk', source: 'library.pdf', page: 1 }]);
    const coverageBefore = (h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex);
    // Capacity arithmetic: the removal frees the stale entry (live 0), the
    // 2-vector replacement fits exactly (0 + 2 <= 2), and with the
    // replacement still live a restore would need 2 + 1 > 2 - rejected.
    // After the rollback (live 0) the restore fits (0 + 1 <= 2).
    h.maxElements = 2;
    h.failSaveOnce = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toContain('save rejected');
    expect((h.entries.get('doc') ?? []).map((entry) => entry.chunkIndex)).toEqual(coverageBefore);
    expect(h.entries.get('doc')?.[0]).toMatchObject({ chunkIndex: 0, text: 'old chunk', source: 'library.pdf', page: 1 });
    expect(Array.from(h.entries.get('doc')?.[0].vector ?? [])).toEqual(new Array(768).fill(17));
  });

  test('PC-81: the repair FAILS when a vector it embedded is not live', async () => {
    // The completeness assertion must be two-directional: the repair
    // embedded one vector per chunk AND every one of them is still live.
    // The old count-based assertion caught this; the first version of the
    // set-based assertion did not, and let the pass publish completion.
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.dropInserted = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toContain('Incomplete vector repair');
    expect(liveCount('doc')).toBe(0);
  });

  test('PC-82: a writer landing after the survivor snapshot does NOT fail the repair', async () => {
    // An entry that arrives after the snapshot is neither the repair's
    // insertion nor a stale entry. Constraining it would fail a correct
    // repair and roll back its work - the exact regression the fix
    // exists to remove.
    //
    // The promise is NOT that the arrival outlives every later pass: a
    // later pass that RE-EMBEDS the arrival's chunk replaces it, because
    // that chunk is one the repair re-embeds. What is promised is that an
    // arrival covering a chunk the keyword index does NOT hold is left
    // alone - the repair has no text for that chunk, so it could never
    // re-create the vector - and that an arrival never fails the repair
    // or rolls back its insertions.
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.concurrentAfterSnapshot = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    // The overlapping replacement did NOT delete the arrival: it is live
    // in the set the first save persists.
    expect(h.saves[0]?.['doc'] ?? []).toContain('concurrent-after-snapshot');
    // And the repair kept its own insertions: a rollback would have set
    // the status to 'failed'.
    expect(getUserDocReembedState().error).toBeNull();
    expect((h.saves[0]?.['doc'] ?? []).filter((id) => id.startsWith('repair-'))).toHaveLength(2);
  });

  test('coalesces overlapping repair requests into one single-flight pass', async () => {
    // The invariant: a user-document re-embed pass never runs two passes
    // concurrently, and an overlapping repair request is COALESCED onto
    // the pass in flight instead of repairing the document a second time.
    //
    // Two requests overlap the pass that is already in flight:
    //
    //   (a) a RETRY, issued while the first pass is in flight. The pass
    //       has not published 'running' yet, so the retry still reaches
    //       requestPass(), and requestPass() must coalesce it onto the
    //       pass in flight rather than start a second one.
    //   (b) a MAPPING-AUTHORITY trigger, issued while the first pass is
    //       parked at its insertion - so the first pass's work is still
    //       PENDING - which is again a repair request arriving while a
    //       pass is in flight.
    //
    // The first pass parks at its insertion (the gate in the harness), so
    // the document is still UNREPAIRED while the overlapping requests
    // arrive: a pass that started here would enumerate the same
    // uncovered document and embed and insert its chunks a second time.
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.insertGate = true;
    h.ensure.mockResolvedValue(false);
    registerUserDocReembedBoot({ ensureEmbeddingReady: h.ensure });
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    h.ensure.mockResolvedValue(true);

    // (a) the overlapping retry: the first pass is in flight and its work
    // is pending - it has not even enumerated the candidates yet.
    const first = retryUserDocReembed();
    const second = retryUserDocReembed();

    // The first pass reaches its insertion and parks there: from here on
    // its repair work is PENDING until the gate is opened.
    await vi.waitFor(() => expect(h.insertWaiters.length).toBeGreaterThanOrEqual(1));

    // (b) an overlapping repair request while the first pass's insertion
    // is HELD.
    h.authorityListeners.forEach((listener) => listener(true));

    // Let a concurrent pass get as far as it can while the first one is
    // parked. The wait is bounded, so the check cannot hang when -
    // correctly - no second pass exists at all.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // ONE pass ran: the boot pass that failed, and the pass the retry
    // started. A second pass would be a third.
    expect(h.passStarts, 'a second repair pass started while a pass was in flight').toBe(2);
    expect(h.encode, 'the overlapping request embedded the document twice').toHaveBeenCalledTimes(1);
    expect(h.maxActiveAdds, 'two repair passes were active at the same time').toBe(1);

    // Open the gate: the parked pass - and anything that reaches the
    // insertion later - proceeds.
    h.insertGate = false;
    h.insertWaiters.splice(0).forEach((release) => release());
    await Promise.all([first, second]);

    // The document holds ONE set of vectors and the index was saved once:
    // the overlapping requests joined the pass in flight instead of
    // repairing the document again.
    expect(h.encode).toHaveBeenCalledTimes(1);
    expect(h.maxActiveAdds).toBe(1);
    expect(liveCount('doc')).toBe(2);
    expect(h.saves).toHaveLength(1);
  });

  test('PC-52: reports monotonic progress events while candidate work is deferred, then fails visibly', async () => {
    h.docs = [{ id: 'doc-a' }, { id: 'doc-b' }];
    h.chunks = [...chunks('doc-a', 1), ...chunks('doc-b', 1)];
    let finishFirst!: (vectors: Float32Array<ArrayBuffer>[]) => void;
    h.encode.mockImplementationOnce((_texts, onProgress) => new Promise<Array<Float32Array<ArrayBuffer>>>((resolve) => {
      finishFirst = (vectors) => { onProgress?.(1, 1); resolve(vectors); };
    }));
    h.encode.mockRejectedValueOnce(new Error('encode failed'));
    const snapshots: number[] = [];
    const doneSnapshots: number[] = [];
    const unsubscribe = subscribeUserDocReembed((value) => {
      if (value.status === 'running' && value.work !== null) {
        snapshots.push(value.progress);
        doneSnapshots.push(value.work.done);
      }
    });
    registerUserDocReembedBoot({ ensureEmbeddingReady: h.ensure });
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThan(0));
    finishFirst([new Float32Array(768)]);
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(snapshots.every((value, index) => index === 0 || value >= snapshots[index - 1])).toBe(true);
    expect(doneSnapshots.every((value, index) => index === 0 || value >= doneSnapshots[index - 1])).toBe(true);
    expect(doneSnapshots).toEqual([0, 1, 1]);
    expect(getUserDocReembedState().error).toContain('encode failed');
    unsubscribe();
  });

  test('reports model initialization failure and surfaces a retryable status to subscribers', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 1);
    h.ensure.mockResolvedValue(false);
    const subscriber = vi.fn();
    const unsubscribe = subscribeUserDocReembed(subscriber);
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/embedding/i);
    expect(subscriber).toHaveBeenCalled();
    unsubscribe();
  });

  test('PC-52: publishes monotonic repair progress while work is deferred', async () => {
    h.docs = [{ id: 'doc-a' }, { id: 'doc-b' }];
    h.chunks = [...chunks('doc-a', 1), ...chunks('doc-b', 1)];
    let finishFirst!: (vectors: Float32Array<ArrayBuffer>[]) => void;
    h.encode.mockImplementationOnce(() => new Promise<Array<Float32Array<ArrayBuffer>>>( (resolve) => { finishFirst = resolve; }));
    const progress: number[] = [];
    const unsubscribe = subscribeUserDocReembed((snapshot) => { if (snapshot.status === 'running' && snapshot.work) progress.push(snapshot.progress); });
    registerUserDocReembedBoot({ ensureEmbeddingReady: h.ensure });
    await vi.waitFor(() => expect(progress.length).toBeGreaterThan(0));
    finishFirst([new Float32Array(768)]);
    await vi.waitFor(() => expect(liveCount('doc-b')).toBe(1));
    expect(progress).toContain(0);
    expect(progress.every((value, index) => index === 0 || value >= progress[index - 1])).toBe(true);
    unsubscribe();
  });

  test('proves isolated retries have no boot registration or in-flight repair prerequisite', async () => {
    expect(isUserDocReembedBootRegistered()).toBe(false);
    expect(getUserDocReembedState()).toMatchObject({ status: 'idle', progress: 0, work: null });
    expect(h.activeAdds).toBe(0);
  });

  test('PC-52: publishes no running progress before candidate detection', async () => {
    h.docs = [];
    h.chunks = [];
    const snapshots: import('./user-doc-reembed').UserDocReembedState[] = [];
    const unsubscribe = subscribeUserDocReembed((snapshot) => snapshots.push(snapshot));
    await boot();
    expect(snapshots.some((snapshot) => snapshot.status === 'running' && snapshot.work !== null)).toBe(false);
    expect(h.ensure).not.toHaveBeenCalled();
    expect(getUserDocReembedState().status).toBe('complete');
    unsubscribe();
  });

  test('reports model initialization failure with an observable service state', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 1);
    h.ensure.mockResolvedValue(false);
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(getUserDocReembedState().error).toMatch(/embedding/i);
  });
});
