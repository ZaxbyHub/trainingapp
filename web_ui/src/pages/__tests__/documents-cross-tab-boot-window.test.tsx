/**
 * Issue #409 C7: drive the real page against a real VectorIndex during the
 * first-load race. The remote announcement must be reconciled before the page
 * treats the foreign document as replaceable.
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VectorIndex, VECTOR_INDEX_VERSION } from '../../lib/search/vector-index';
import { getUserDocReembedState, subscribeUserDocReembed, type UserDocReembedState } from '../../lib/search/user-doc-reembed';

const h = vi.hoisted(() => ({
  filesSelected: vi.fn(),
  toast: vi.fn(),
  subscribers: [] as Array<() => void>,
  mappingData: [] as Array<{ id: number; docId: string; chunkIndex: number }>,
  loadQueue: [] as Array<Promise<unknown>>,
  loadCalls: 0,
  mappingReads: 0,
  pageRenders: 0,
  storedDocs: [] as Array<Record<string, unknown>>,
  uploadPromise: null as Promise<void> | null,
  vectorRemovals: [] as string[],
  keywordRemovals: [] as string[],
  repairState: { status: 'idle', progress: 0, message: null, error: null, work: null } as UserDocReembedState,
  repairListeners: [] as Array<(state: UserDocReembedState) => void>,
  reset() {
    this.subscribers = [];
    this.mappingData = [];
    this.loadQueue = [];
    this.loadCalls = 0;
    this.mappingReads = 0;
    this.pageRenders = 0;
    this.storedDocs = [];
    this.uploadPromise = null;
    this.filesSelected = vi.fn();
    this.toast = vi.fn();
    this.vectorRemovals = [];
    this.keywordRemovals = [];
    this.repairState = { status: 'idle', progress: 0, message: null, error: null, work: null };
    this.repairListeners = [];
  },
}));

vi.mock('../../lib/storage/cross-tab-channel', () => ({
  createStoreChannel: () => ({
    postChange: vi.fn(),
    onRemoteChange: (callback: () => void) => {
      h.subscribers.push(callback);
      return () => { h.subscribers = h.subscribers.filter((entry) => entry !== callback); };
    },
  }),
}));

const edgeVecInstances: Array<{ free: ReturnType<typeof vi.fn>; liveCount: () => number; softDelete: ReturnType<typeof vi.fn> }> = [];
vi.mock('edgevec', () => {
  const init = vi.fn(async () => undefined);
  const load = vi.fn(async () => {
    h.loadCalls += 1;
    return h.loadQueue.shift() ?? new EdgeVec({});
  });
  const EdgeVec = vi.fn(function () {
    const instance = {
      insert: vi.fn(() => 100),
      insertBatchWithProgress: vi.fn((vectors: Float32Array[]) => ({
        inserted: vectors.length,
        ids: BigUint64Array.from(vectors.map((_, i) => BigInt(100 + i))),
        free: vi.fn(),
      })),
      search: vi.fn(() => []),
      softDelete: vi.fn(),
      save: vi.fn(),
      liveCount: () => h.mappingData.length,
      canInsert: vi.fn(() => true),
      free: vi.fn(),
    };
    edgeVecInstances.push(instance);
    return instance;
  }) as unknown as {
    new (config: unknown): (typeof edgeVecInstances)[number];
    load: typeof load;
  };
  EdgeVec.load = load;
  const EdgeVecConfig = vi.fn(function (this: Record<string, unknown>) {
    this.free = vi.fn();
  });
  return { default: init, EdgeVec, EdgeVecConfig, __esModule: true };
});

vi.mock('../../lib/search/keyword-index', () => ({
  getKeywordIndex: () => ({
    initialize: async () => undefined,
    isReady: () => true,
    removeByDocId: (id: string) => { h.keywordRemovals.push(id); },
    addDocuments: vi.fn(),
    save: async () => undefined,
    findChunks: () => [],
  }),
}));
vi.mock('../../lib/storage/document-store', () => ({
  loadDocuments: async () => h.storedDocs,
  saveDocuments: async () => undefined,
  upsertDocument: async () => undefined,
  deleteDocument: async (id: string) => { h.storedDocs = h.storedDocs.filter((doc) => doc.id !== id); },
  onDocumentsRemoteChange: () => () => undefined,
}));
vi.mock('../../lib/storage/profile', () => ({
  getStorageDbNames: () => ({
    documents: 'documents', vectorMapping: 'vector-mapping', vector: 'vector',
    keyword: 'keyword', conversations: 'conversations', audit: 'audit',
  }),
}));
vi.mock('../../hooks/useServiceInitialization', () => ({ ensureEmbeddingServiceReady: async () => true }));
vi.mock('../../lib/search/user-doc-reembed', () => ({
  getUserDocReembedState: () => h.repairState,
  retryUserDocReembed: vi.fn(async () => undefined),
  subscribeUserDocReembed: (listener: (value: UserDocReembedState) => void) => {
    h.repairListeners.push(listener);
    listener(h.repairState);
    return () => { h.repairListeners = h.repairListeners.filter((entry) => entry !== listener); };
  },
}));
vi.mock('../../lib/processing/text-chunker', () => ({
  TextChunker: class { chunkText() { return [{ docId: '', chunkIndex: 0, text: 'replacement chunk', source: 'shared.pdf' }]; } },
}));
vi.mock('../../lib/processing/extractor-factory', () => ({
  extractDocument: async () => ({ fullText: 'replacement chunk', pages: [], metadata: {} }),
  SUPPORTED_EXTENSIONS: ['.pdf', '.txt'],
}));
vi.mock('../../lib/embeddings/embedding-service', () => ({
  getEmbeddingService: () => ({
    isReady: () => true,
    encodeBatch: async (texts: string[]) => texts.map(() => new Float32Array(768)),
  }),
}));
vi.mock('../../lib/desktop-session', () => ({ isElectron: () => false, useDesktopSession: () => ({ session: null }) }));
vi.mock('../../lib/packs/pack-client', () => ({ usePackClient: () => null }));
vi.mock('../../components/ToastProvider', () => ({
  useToast: () => ({ showToast: h.toast }),
}));
vi.mock('../../components/PacksPanel', () => ({ PacksPanel: () => null }));
vi.mock('../../components/DropZone', () => ({
  DropZone: ({ onFilesSelected }: { onFilesSelected: (files: File[]) => void | Promise<void> }) => {
    h.filesSelected = vi.fn(onFilesSelected);
    return <button type="button" onClick={() => {
      h.uploadPromise = Promise.resolve(
        onFilesSelected([new File(['x'.repeat(1024)], 'shared.pdf', { type: 'application/pdf' })])
      ).then(() => undefined);
    }}>Upload fixture</button>;
  },
}));
vi.mock('../../ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ui')>();
  return { ...actual, Tabs: ({ items }: { items: Array<{ panel: React.ReactNode }> }) => <div>{items[0]?.panel}</div> };
});

function installIndexedDb(): void {
  const idb = {
    open: vi.fn(() => {
      const request: Record<string, unknown> = {
        result: {
          objectStoreNames: { contains: () => true },
          close: vi.fn(),
          transaction: () => {
            const tx: Record<string, unknown> = {};
            const store = {
              get: (key: string) => {
                if (key === 'idMapping') h.mappingReads += 1;
                const getRequest: Record<string, unknown> = { result: key === 'version'
                  ? { version: VECTOR_INDEX_VERSION }
                  : { data: h.mappingData } };
                queueMicrotask(() => (getRequest.onsuccess as (() => void) | null)?.());
                return getRequest;
              },
              put: vi.fn(() => {
                queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.());
              }),
            };
            tx.objectStore = () => store;
            return tx;
          },
        },
      };
      queueMicrotask(() => (request.onsuccess as (() => void) | null)?.());
      return request;
    }),
  };
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: idb });
}

beforeEach(() => {
  h.reset();
  vi.clearAllMocks();
  installIndexedDb();
  for (const instance of edgeVecInstances) {
    instance.softDelete.mockImplementation((id: number) => { h.vectorRemovals.push(String(id)); });
  }
});
afterEach(() => {
  cleanup();
  VectorIndex.getInstance().dispose();
  delete (globalThis as { indexedDB?: unknown }).indexedDB;
});

async function openPageAndDrop(): Promise<void> {
  const { DocumentsPage } = await import('../DocumentsPage');
  render(<DocumentsPage />);
  await waitFor(() => expect(screen.getByText(/shared\.pdf/)).toBeTruthy());
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Upload fixture' }));
    await h.uploadPromise;
  });
}

describe('#409 C7: real DocumentsPage respects cross-tab authority', () => {
  test("a foreign row is not purged after a remote save during the first vector load", async () => {
    let finishFirstLoad!: (value: null) => void;
    let finishReconciliation!: (value: { free: ReturnType<typeof vi.fn>; liveCount: () => number }) => void;
    const firstLoad = new Promise<null>((resolve) => { finishFirstLoad = resolve; });
    const reconciliation = new Promise<{ free: ReturnType<typeof vi.fn>; liveCount: () => number }>((resolve) => { finishReconciliation = resolve; });
    h.loadQueue = [firstLoad, reconciliation];
    h.storedDocs = [{ id: 'foreign-doc', fileName: 'shared.pdf', fileSize: 1024, status: 'ready', progress: 100, uploadedAt: 1, chunkCount: 1 }];

    const vector = VectorIndex.getInstance();
    vi.spyOn(vector, 'save').mockResolvedValue(undefined);
    const removeVector = vi.spyOn(vector, 'removeByDocId').mockImplementation(async (id) => {
      h.vectorRemovals.push(id);
    });
    const initializing = vector.initialize().catch(() => undefined);
    await waitFor(() => expect(h.loadCalls).toBe(1));
    const subscribedDuringBoot = h.subscribers.length > 0;
    // At base, no subscription exists yet and this announcement is dropped.
    // The fixed boot machine observes it and keeps the mapping non-authoritative.
    h.mappingData = [{ id: 42, docId: 'foreign-doc', chunkIndex: 0 }];
    h.subscribers.forEach((notify) => notify());
    finishFirstLoad(null);
    await initializing;
    if (subscribedDuringBoot) {
      await waitFor(() => expect(h.loadCalls).toBe(2));
      expect(vector.isMappingAuthoritative()).toBe(false);
      finishReconciliation({ free: vi.fn(), liveCount: () => h.mappingData.length });
      await waitFor(() => expect(vector.isMappingAuthoritative()).toBe(true));
    }

    // The page's real replacement decision must never purge the foreign row.
    await openPageAndDrop();
    expect(removeVector).not.toHaveBeenCalledWith('foreign-doc');
    expect(h.vectorRemovals).not.toContain('foreign-doc');
    expect(h.keywordRemovals).not.toContain('foreign-doc');
  });

  test('the repair status surface renders progress and failure on DocumentsPage', async () => {
    h.storedDocs = [{ id: 'doc-1', fileName: 'shared.pdf', fileSize: 1024, status: 'ready', progress: 100, uploadedAt: 1, chunkCount: 1 }];
    h.repairState = { status: 'running', progress: 25, message: null, error: null, work: { done: 1, total: 4, docId: 'doc-1' } };
    const { DocumentsPage } = await import('../DocumentsPage');
    render(<DocumentsPage />);
    await waitFor(() => expect(screen.getByText(/Restoring search for doc-1: 1\/4 chunks/)).toBeInTheDocument());
    act(() => {
      h.repairState = { status: 'failed', progress: 0, message: null, error: 'model load failed', work: null };
      h.repairListeners.forEach((listener) => listener(h.repairState));
    });
    expect(screen.queryByText(/Restoring search for/)).toBeNull();
    expect(screen.getByText(/User document search repair failed: model load failed/)).toBeInTheDocument();
  });

  test('the #402 recovery control still replaces an absent doc on an authoritative fresh-empty mapping', async () => {
    h.loadQueue = [Promise.resolve(null)];
    h.storedDocs = [{ id: 'survivor-doc', fileName: 'shared.pdf', fileSize: 1024, status: 'ready', progress: 100, uploadedAt: 1, chunkCount: 0 }];
    const vector = VectorIndex.getInstance();
    const removeVector = vi.spyOn(vector, 'removeByDocId').mockImplementation(async (id) => { h.vectorRemovals.push(id); });
    await vector.initialize();
    expect(vector.isMappingAuthoritative()).toBe(true);
    await openPageAndDrop();
    expect(removeVector).toHaveBeenCalledWith('survivor-doc');
    expect(h.keywordRemovals).toContain('survivor-doc');
  });
});
