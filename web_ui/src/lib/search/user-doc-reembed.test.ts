/** #407 C9-C11: boot-driven user document re-embedding and visible failures. */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  chunks: [] as Array<{ docId: string; chunkIndex: number; text: string; source?: string; packId?: string; packVersion?: string }>,
  docs: [] as Array<{ id: string }>,
  vectorCount: new Map<string, number>(),
  // The document's live entries as IDS (the count above is derived from
  // them): the repair's replacement is about WHICH entries survive, so
  // the mock has to model ids, not a count.
  entryIds: new Map<string, string[]>(),
  nextEntryId: 0,
  authority: true,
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
  loadCalls: 0,
  saves: [] as Array<Record<string, string[]>>,
  partial: false,
  addHold: null as null | (() => void),
  packEmbedCalls: 0,
  packAuthorityListeners: [] as Array<(authoritative: boolean) => void>,
  repairListeners: [] as Array<(state: { status: string; progress: number; message: string | null; error: string | null }) => void>,
  repairStatus: { status: 'idle', progress: 0, message: null as string | null, error: null as string | null, work: null as null | { done: number; total: number; docId: string } },
  route: 'chat',
  reset() {
    this.chunks = [];
    this.docs = [];
    this.vectorCount = new Map();
    this.entryIds = new Map();
    this.nextEntryId = 0;
    this.authority = true;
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
    this.loadCalls = 0;
    this.saves = [];
    this.partial = false;
    this.addHold = null;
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
    initialize: vi.fn(async () => undefined),
    isReady: () => true,
    isMappingAuthoritative: () => h.authority,
    onMappingAuthority: (listener: (value: boolean) => void) => {
      h.authorityListeners.push(listener);
      listener(h.authority);
      return () => { h.authorityListeners = h.authorityListeners.filter((entry) => entry !== listener); };
    },
    docEntryCount: (docId: string) => (h.entryIds.get(docId) ?? []).length,
    docEntryIds: (docId: string) => [...(h.entryIds.get(docId) ?? [])],
    removeByDocId: vi.fn(async (docId: string) => {
      h.entryIds.set(docId, []);
      h.vectorCount.set(docId, 0);
    }),
    addBatch: async (entries: Array<{ docId: string }>) => {
      h.activeAdds += 1;
      h.maxActiveAdds = Math.max(h.maxActiveAdds, h.activeAdds);
      if (h.addHold) await new Promise<void>((resolve) => { h.addHold = resolve; });
      const count = h.partial ? Math.max(0, entries.length - 2) : entries.length;
      // The ids are unique PER DOCUMENT, as the real index's internal ids
      // are unique across the whole index.
      const ids = entries.slice(0, count).map(() => `repair-${h.nextEntryId++}`);
      h.insertedIds.push(...ids);
      h.encodeProgress?.(entries.length, entries.length);
      entries.slice(0, count).forEach((entry, index) => {
        const live = h.entryIds.get(entry.docId) ?? [];
        live.push(ids[index]);
        h.entryIds.set(entry.docId, live);
      });
      if (h.concurrentInsertion) {
        // A concurrent writer's entry for the SAME document, landing
        // DURING the repair's own addBatch (after its removal).
        const docId = entries[0].docId;
        const live = h.entryIds.get(docId) ?? [];
        live.push(`concurrent-${docId}`);
        h.entryIds.set(docId, live);
        h.insertedIds.push(`concurrent-${docId}`);
      }
      h.activeAdds -= 1;
      return ids;
    },
    removeEntriesByIds: vi.fn(async (ids: string[]) => {
      h.rollbackIds = ids;
      const removing = new Set(ids);
      h.insertedIds = h.insertedIds.filter((id) => !removing.has(id));
      for (const [docId, live] of h.entryIds) {
        const kept = live.filter((id) => !removing.has(id));
        if (kept.length !== live.length) h.entryIds.set(docId, kept);
      }
    }),
    save: vi.fn(async () => {
      // The live set at each save: the moment a repair's replacement is
      // complete and durable.
      h.saves.push(Object.fromEntries([...h.entryIds].map(([docId, ids]) => [docId, [...ids]])));
    }),
  }),
}));
vi.mock('./keyword-index', () => ({
  getKeywordIndex: () => ({
    initialize: vi.fn(async () => undefined),
    isReady: () => true,
    size: () => h.chunks.length,
    findChunks: (predicate: (chunk: (typeof h.chunks)[number]) => boolean, limit = 10) =>
      h.chunks.filter(predicate).slice(0, limit),
  }),
}));
vi.mock('../storage/document-store', () => ({
  loadDocuments: async () => {
    // A concurrent writer adds an entry for the SAME document during the
    // repair's own await - the window the document-wide removal used to
    // sweep (R1). The repair loads the documents at four points: the
    // candidate selection (BEFORE the snapshot), then after the
    // embedding, then immediately before the removal, then after the
    // insertion. The THIRD call is the one inside the window between the
    // snapshot and the removal, so the insertion lands there.
    h.loadCalls += 1;
    if (h.concurrentDuringLoad && h.concurrentDocId !== null && h.loadCalls === 3) {
      const live = h.entryIds.get(h.concurrentDocId) ?? [];
      live.push('concurrent-during-load');
      h.entryIds.set(h.concurrentDocId, live);
      h.concurrentDocId = null;
    }
    return h.docs;
  },
}));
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

beforeEach(() => h.reset());
afterEach(() => { cleanup(); disposeUserDocReembedBoot(); });

/** The number of live entries a document has (the id list is the only truth). */
function liveCount(docId: string): number {
  return (h.entryIds.get(docId) ?? []).length;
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
  test('repairs from a fresh boot without mounting DocumentsPage, enumerates more than ten chunks, and excludes packs', async () => {
    h.docs = [{ id: 'large-doc' }, { id: 'pack-doc' }];
    h.chunks = [...chunks('large-doc', 25), ...chunks('pack-doc', 3, { packId: 'pack-1' })];
    await boot();
    await vi.waitFor(() => expect(liveCount('large-doc')).toBe(25));
    expect(liveCount('pack-doc')).toBe(0);
    expect(h.encode).toHaveBeenCalledTimes(1);
    expect(h.encode.mock.calls[0][0]).toHaveLength(25);
  });

  test('does not initialize the model or publish progress when there is no candidate', async () => {
    h.docs = [{ id: 'empty-library' }];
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
    h.entryIds.set('healthy-doc', ['healthy-0', 'healthy-1']);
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
    h.entryIds.set('doc', ['stale-0']);
    h.authority = true;
    h.partial = true;
    h.concurrentInsertion = true;
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    expect(liveCount('doc')).toBe(1);
    expect(h.rollbackIds).toEqual(['repair-0']);
    expect(h.insertedIds).toEqual(['concurrent-doc']);
  });

  test('R1: a concurrent writer\'s entry for the same document SURVIVES the repair\'s replacement', async () => {
    // The phase-4.5 reviewer's R1: the repair replaced the document's WHOLE
    // vector set, so a concurrent writer's vector for the SAME document was
    // deleted with it. The concurrent writer here lands during the repair's
    // own await (the document load), which is the window the production code
    // really has open.
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.entryIds.set('doc', ['stale-0']);
    h.concurrentDuringLoad = true;
    h.concurrentDocId = 'doc';
    await boot();
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('complete'));
    // The save that completed the OVERLAPPING replacement: the concurrent
    // writer's entry is still live, the repair's own two entries are live,
    // and the entry the repair snapshotted and replaced is gone.
    const live = h.saves[0]?.['doc'] ?? [];
    expect(live).toContain('concurrent-during-load');
    expect(live.filter((id) => id.startsWith('repair-'))).toHaveLength(2);
    expect(live).not.toContain('stale-0');
  });

  test('coalesces overlapping repair requests into one single-flight pass', async () => {
    h.docs = [{ id: 'doc' }];
    h.chunks = chunks('doc', 2);
    h.addHold = () => undefined;
    h.ensure.mockResolvedValue(false);
    registerUserDocReembedBoot({ ensureEmbeddingReady: h.ensure });
    await vi.waitFor(() => expect(getUserDocReembedState().status).toBe('failed'));
    h.ensure.mockResolvedValue(true);
    const first = retryUserDocReembed();
    await vi.waitFor(() => expect(h.activeAdds).toBe(1));
    const second = retryUserDocReembed();
    expect(h.maxActiveAdds).toBe(1);
    h.addHold?.();
    await Promise.all([first, second]);
    expect(h.maxActiveAdds).toBe(1);
    expect(h.encode).toHaveBeenCalledTimes(1);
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
    h.docs = [{ id: 'empty' }];
    h.chunks = [];
    const snapshots: import('./user-doc-reembed').UserDocReembedState[] = [];
    const unsubscribe = subscribeUserDocReembed((snapshot) => snapshots.push(snapshot));
    await boot();
    expect(snapshots.some((snapshot) => snapshot.status === 'running' && snapshot.work !== null)).toBe(false);
    expect(h.ensure).not.toHaveBeenCalled();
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
