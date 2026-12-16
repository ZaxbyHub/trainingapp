/**
 * B9 (issue #67) — AC2: under Electron, document upload/list/delete go
 * through `apiClient` (the desktop backend), NOT `document-store.ts`.
 *
 * The page consumes the session via `useDesktopSession`, so this suite wraps
 * `DocumentsPage` in a `DesktopSessionProvider` carrying a stub session whose
 * `apiClient` is a spy. `isElectron()` is forced true by exposing
 * `window.desktopApi`, and the browser-local storage/index modules are mocked
 * so any accidental call fails the test loudly (asserted explicitly below).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { DocumentsPage } from './DocumentsPage';
import { ITEM_HEIGHT } from '../components/documentRowLayout';
import { ToastProvider } from '../components/ToastProvider';
import { DesktopSessionProvider, type DesktopSession } from '../lib/desktop-session';
import type { DesktopApiBridge, FirstRunStatus } from '../types/desktop';
import type { ApiClient } from '../lib/api';
import { ApiError } from '../lib/api/types';

vi.mock('../lib/storage/document-store', () => ({
  loadDocuments: vi.fn(async () => []),
  saveDocuments: vi.fn(),
  deleteDocument: vi.fn(),
}));
vi.mock('../lib/storage/profile', () => ({
  migrateOrphanedNamespaces: vi.fn(async () => undefined),
  getProfilePrefix: vi.fn(() => 'testprfx'),
    // Issue #366: the audit import chain (browser-pack-manager -> db/audit -> profile)
    // needs the name derivations even in page-specs that never touch storage.
    getStorageDbNames: () => ({ documents: 'testprfx-doc-qa-documents', vectorMapping: 'testprfx-doc-qa-indexes', vector: 'testprfx-doc-qa-index', keyword: 'testprfx-doc-qa-keywords', conversations: 'testprfx-doc-qa-conversations', audit: 'testprfx-doc-qa-audit' }),
  }));
// AC2's whole point: the browser-local pipeline must never even LOAD in
// Electron mode. Mocking these modules enforces that structurally — any
// static side effect (edgevec WASM import, transformers.js) or runtime call
// would either fail the suite or be caught by the not-called assertions.
const seenEvents: string[] = [];
const documentsChangedListener = (e: Event): void => {
  seenEvents.push(e.type);
};
vi.mock('../lib/search/vector-index', () => ({ getVectorIndex: vi.fn() }));
vi.mock('../lib/search/keyword-index', () => ({ getKeywordIndex: vi.fn() }));
vi.mock('../lib/embeddings/embedding-service', () => ({ getEmbeddingService: vi.fn() }));
vi.mock('../lib/processing/extractor-factory', () => ({
  extractDocument: vi.fn(),
  SUPPORTED_EXTENSIONS: ['.pdf', '.txt'],
}));
vi.mock('../lib/processing/text-chunker', () => ({ TextChunker: vi.fn() }));
vi.mock('../hooks/useServiceInitialization', () => ({
  ensureEmbeddingServiceReady: vi.fn(async () => true),
}));

import { loadDocuments, saveDocuments, deleteDocument } from '../lib/storage/document-store';

/** Minimal type-honest FirstRunStatus for inert bridge stubs (PRR-004). */
function stubFirstRunStatus(): FirstRunStatus {
  return {
    needed: false,
    reason: 'complete',
    rerun: false,
    engine: 'stub',
    hardware: { freeBytes: 0 },
    profile: {
      recommended: 'fast',
      warning: null,
      stored: 'fast',
      contextSize: 8192,
      models: { quality: null, fast: null },
    },
    manifest: { staged: false, packaged: false, failures: [], verifiedCount: 0 },
    packs: { toolsAvailable: false, required: [], installed: [] },
    licenses: { available: false, path: null, content: null },
    state: { completed: false, selectedProfile: 'fast', completedAt: '', acknowledgedLicenses: false },
  };
}


const mockStore = { loadDocuments, saveDocuments, deleteDocument };
const documentGeneration = '96eb1849-afbf-47fe-9895-4a57a225454b';
const replacementGeneration = '6e43fa62-f883-44ab-874d-ad40856acefe';

function makeSession(overrides: {
  listDocuments?: ReturnType<typeof vi.fn>;
  uploadFile?: ReturnType<typeof vi.fn>;
  uploadBatch?: ReturnType<typeof vi.fn>;
  clearDocuments?: ReturnType<typeof vi.fn>;
  deleteDocument?: ReturnType<typeof vi.fn>;
}): DesktopSession {
  const apiClient = {
    listDocuments:
      overrides.listDocuments ??
      vi.fn(async () => ({
        documents: [{ id: 'C:/docs/manual.pdf', chunk_count: 12 }],
        total: 1,
      })),
    uploadFile:
      overrides.uploadFile ??
      vi.fn(async () => ({ success: true, documents: [], chunks_added: 7 })),
    uploadBatch:
      overrides.uploadBatch ??
      vi.fn(async () => ({ total_files: 0, successful: 0, failed: 0, results: [] })),
    clearDocuments: overrides.clearDocuments ?? vi.fn(async () => ({ status: 'cleared' })),
    deleteDocument: overrides.deleteDocument ?? vi.fn(async () => ({ status: 'deleted' })),
  } as unknown as ApiClient;
  return {
    baseUrl: 'http://127.0.0.1:4567',
    token: 'session-token',
    mode: 'node',
    apiClient,
    sseUrl: () => 'http://127.0.0.1:4567/ask/stream',
  };
}

function renderWithSession(session: DesktopSession) {
  return render(
    <ToastProvider>
      <DesktopSessionProvider
        value={{ session, models: null, loading: false, error: null }}
      >
        <DocumentsPage />
      </DesktopSessionProvider>
    </ToastProvider>,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  seenEvents.length = 0;
  window.addEventListener('documents-changed', documentsChangedListener);
  (window as { desktopApi?: DesktopApiBridge }).desktopApi = {
    getAuthToken: vi.fn(async () => 't'),
    getBackendInfo: vi.fn(async () => ({ mode: 'node', port: 1, url: 'http://127.0.0.1:1' })),
    // E2 (issue #85): type-complete inert first-run stubs (unused here).
    getFirstRunStatus: vi.fn(async () => stubFirstRunStatus()),
    activateFirstRunPacks: vi.fn(async () => ({ ok: true, results: [] })),
    completeFirstRun: vi.fn(async () => ({ ok: true })),
    resetFirstRun: vi.fn(async () => ({ ok: true })),
    onFirstRunRequired: vi.fn(() => () => {}),
    // F-022 accepted residual: this stub block is a verified-identical copy of
    // web_ui/src/test/desktop-bridge-stub.ts (adopted in PacksPanel.display.test);
    // these suites override methods before it, so a blind spread refactor would
    // clobber suite-specific mocks. Consolidation is tracked as cleanup.
    // E5 (issue #88) update-channel methods: default no-op stubs; suites that
    // exercise them override per-test.
    getUpdateStatus: vi.fn(async () => ({
      optIn: false,
      feedUrl: '',
      checkedAt: null,
      candidates: [],
      refused: [],
      error: null,
      appUpdate: null,
      lastApply: null,
    })),
    setUpdateOptIn: vi.fn(async () => ({ ok: true })),
    checkForUpdates: vi.fn(async () => ({ ok: true })),
    applyPackUpdate: vi.fn(async () => ({ ok: true })),
    onUpdateAvailable: vi.fn(() => () => {}),
    openUpdateExternal: vi.fn(async () => ({ ok: true })),
  };
  vi.mocked(window.fetch ?? fetch).mockRestore?.();
});

afterEach(() => {
  cleanup();
  window.removeEventListener('documents-changed', documentsChangedListener);
  delete (window as { desktopApi?: DesktopApiBridge }).desktopApi;
  vi.clearAllMocks();
});

function scrollToDocument(position: number) {
  const list = screen.getByRole('list', { name: 'Uploaded documents' });
  let scroller = list.parentElement;
  while (scroller) {
    const { overflow, overflowY } = window.getComputedStyle(scroller);
    if ([overflow, overflowY].some((value) => value === 'auto' || value === 'scroll')) break;
    scroller = scroller.parentElement;
  }
  fireEvent.scroll(scroller ?? list, { target: { scrollTop: (position - 1) * ITEM_HEIGHT } });
}

describe('DocumentsPage — Electron mode (AC2)', () => {
  it('LIST reads from the backend via apiClient, never document-store', async () => {
    const session = makeSession({});
    renderWithSession(session);
    await waitFor(() => expect(screen.getByText(/manual\.pdf/i)).toBeTruthy());
    expect(session.apiClient.listDocuments).toHaveBeenCalledTimes(1);
    expect(mockStore.loadDocuments).not.toHaveBeenCalled();
  });

  it('renders the shared PageHeader: one h1 "Documents", the clear-all action in the header (Lumen phase 3)', async () => {
    renderWithSession(makeSession({}));
    await waitFor(() => expect(screen.getByText(/manual\.pdf/i)).toBeTruthy());
    const headings = screen.getAllByRole('heading', { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent('Documents');
    const header = headings[0].closest('header');
    expect(header).toHaveClass('ui-page-header');
    // Electron-only header action stays reachable inside the PageHeader actions.
    expect(header?.contains(screen.getByLabelText('Clear all documents'))).toBe(true);
  });

  it('UPLOAD round-trips through apiClient.uploadFile (not the browser pipeline)', async () => {
    seenEvents.length = 0;
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const uploadFile = vi.fn(async () => ({ success: true, documents: [], chunks_added: 5 }));
    renderWithSession(makeSession({ listDocuments, uploadFile }));

    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(uploadFile).toHaveBeenCalled());
    // C-7: same-tab count refresh — the page signals useDocumentCount.
    await waitFor(() => expect(seenEvents).toContain('documents-changed'));
    expect((uploadFile.mock.calls[0] as unknown as [File])[0].name).toBe('notes.txt');
    // The ready row shows the server-side chunk count from the upload response.
    await waitFor(() => expect(screen.getByText(/notes\.txt/i)).toBeTruthy());
    // Browser-local ingestion modules must never be touched.
    expect(mockStore.saveDocuments).not.toHaveBeenCalled();
  });

  it('PR 456: requires an authoritative exact identity before deleting an uploaded row', async () => {
    let finishListing!: (listing: { documents: Array<{ id: string; chunk_count: number; generation: string }>; total: number }) => void;
    const uploadedListing = new Promise<{ documents: Array<{ id: string; chunk_count: number; generation: string }>; total: number }>(
      (resolve) => { finishListing = resolve; }
    );
    const listDocuments = vi.fn()
      .mockResolvedValueOnce({ documents: [], total: 0 })
      .mockImplementationOnce(() => uploadedListing)
      .mockResolvedValueOnce({ documents: [], total: 0 });
    const uploadFile = vi.fn(async () => ({ success: true, documents: 1, chunks_added: 4 }));
    const deleteDocument = vi.fn(async () => ({ status: 'deleted' }));
    renderWithSession(makeSession({ listDocuments, uploadFile, deleteDocument }));

    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const sourcePath = 'C:/docs/notes.txt';
    Object.defineProperty(file, 'path', { value: sourcePath });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('notes.txt')).toBeTruthy());
    expect(screen.queryByLabelText('Delete notes.txt')).toBeNull();
    expect(deleteDocument).not.toHaveBeenCalled();

    // A listing with only the exact source path still binds deletion to its generation.
    finishListing({ documents: [{ id: sourcePath, chunk_count: 4, generation: documentGeneration }], total: 1 });
    await waitFor(() => expect(screen.getByLabelText('Delete notes.txt')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Delete notes.txt'));
    fireEvent.click(screen.getByLabelText('Confirm delete notes.txt'));
    await waitFor(() => expect(deleteDocument).toHaveBeenCalledWith(sourcePath, documentGeneration));
    await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(3));

    cleanup();
    const ambiguousListing = vi.fn(async () => ({
      documents: [
        { id: 'C:/docs/duplicate.txt', chunk_count: 1, can_delete: true },
        { id: 'C:/docs/./duplicate.txt', chunk_count: 2, can_delete: true },
      ],
      total: 2,
    }));
    renderWithSession(makeSession({ listDocuments: ambiguousListing }));
    await waitFor(() => expect(screen.getByText('duplicate.txt')).toBeTruthy());
    expect(screen.queryByLabelText('Delete duplicate.txt')).toBeNull();
  });

  it('reports when a successful upload cannot refresh the desktop library', async () => {
    const listDocuments = vi.fn()
      .mockResolvedValueOnce({ documents: [], total: 0 })
      .mockRejectedValueOnce(new Error('listing unavailable'));
    const uploadFile = vi.fn(async () => ({ success: true, documents: 1, chunks_added: 4 }));
    renderWithSession(makeSession({ listDocuments, uploadFile }));

    const input = await waitFor(() => {
      const element = document.querySelector<HTMLInputElement>('input[type="file"]');
      if (!element) throw new Error('File picker is not ready');
      return element;
    });
    fireEvent.change(input, {
      target: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] },
    });

    expect(await screen.findByText(/The desktop document list could not be refreshed/)).toBeTruthy();
    expect(screen.queryByLabelText('Delete notes.txt')).toBeNull();
  });

  it('PR 456: preserves concurrent optimistic uploads after a confirmed delete', async () => {
    let serverRows = [
      { id: 'C:/docs/target.pdf', doc_id: 'target-id', can_delete: true, chunk_count: 1, generation: documentGeneration },
    ];
    const listDocuments = vi.fn(async () => ({ documents: serverRows, total: serverRows.length }));
    let finishUpload!: (result: {
      total_files: number;
      successful: number;
      failed: number;
      results: Array<{ filename: string; success: boolean; chunks_added: number }>;
    }) => void;
    const uploadBatch = vi.fn(() => new Promise<{
      total_files: number;
      successful: number;
      failed: number;
      results: Array<{ filename: string; success: boolean; chunks_added: number }>;
    }>((resolve) => { finishUpload = resolve; }));
    const deleteDocument = vi.fn(async (id: string) => {
      serverRows = serverRows.filter((row) => row.doc_id !== id);
      return { status: 'deleted' };
    });
    renderWithSession(makeSession({ listDocuments, uploadBatch, deleteDocument }));
    await waitFor(() => expect(screen.getByText('target.pdf')).toBeTruthy());

    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    const first = new File(['one'], 'one.txt', { type: 'text/plain' });
    const second = new File(['two'], 'two.txt', { type: 'text/plain' });
    Object.defineProperty(first, 'path', { value: 'C:/docs/one.txt' });
    Object.defineProperty(second, 'path', { value: 'C:/docs/two.txt' });
    fireEvent.change(input, { target: { files: [first, second] } });

    await waitFor(() => expect(uploadBatch).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText('one.txt')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('two.txt')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Delete target.pdf'));
    fireEvent.click(screen.getByLabelText('Confirm delete target.pdf'));
    await waitFor(() => expect(deleteDocument).toHaveBeenCalledWith('target-id', documentGeneration));
    await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('target.pdf')).toBeNull());
    expect(screen.getByText('one.txt')).toBeTruthy();
    expect(screen.getByText('two.txt')).toBeTruthy();

    // The first row has only a same-name listing from another directory. Keep
    // it pending and non-deletable; reconcile the exact second path normally.
    serverRows = [
      { id: 'C:/archive/one.txt', doc_id: 'other-one', can_delete: true, chunk_count: 1, generation: documentGeneration },
      { id: 'C:/docs/two.txt', doc_id: 'server-two', can_delete: true, chunk_count: 1, generation: replacementGeneration },
    ];
    finishUpload({
      total_files: 2,
      successful: 2,
      failed: 0,
      results: [
        { filename: 'one.txt', success: true, chunks_added: 1 },
        { filename: 'two.txt', success: true, chunks_added: 1 },
      ],
    });

    await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getAllByText('one.txt')).toHaveLength(2));
    expect(screen.getAllByLabelText('Delete one.txt')).toHaveLength(1);
    await waitFor(() => expect(screen.getByLabelText('Delete two.txt')).toBeTruthy());
    expect(deleteDocument).toHaveBeenCalledTimes(1);
  });

  it('offers a confirmed single-file failure for selected batch retry', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const uploadFile = vi.fn(async () => ({
      success: false,
      documents: 0,
      chunks_added: 0,
      message: 'unsupported content',
    }));
    const uploadBatch = vi.fn(async (files: File[]) => ({
      total_files: files.length,
      successful: files.length,
      failed: 0,
      results: files.map((file) => ({ filename: file.name, success: true, chunks_added: 4 })),
    }));
    renderWithSession(makeSession({ listDocuments, uploadFile, uploadBatch }));

    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [file] } });

    expect(await screen.findByText("unsupported content", { exact: true })).toBeTruthy();
    const checkbox = await screen.findByRole('checkbox', { name: 'notes.txt (failed upload 1)' });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));

    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(1));
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(uploadBatch.mock.calls[0][0]).toEqual([file]);
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'notes.txt (failed upload 1)' })).toBeNull());
  });

  it('does not retry a failed same-name replacement over a ready document', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const uploadBatch = vi.fn(async (files: File[]) => ({
      total_files: files.length,
      successful: files.length === 2 ? 1 : files.length,
      failed: files.length === 2 ? 1 : 0,
      results: files.length === 2
        ? [
            { filename: 'notes.txt', success: true, chunks_added: 3 },
            { filename: 'notes.txt', success: false, chunks_added: 0, error: 'unsupported content' },
          ]
        : files.map((file) => ({ filename: file.name, success: true, chunks_added: 4 })),
    }));
    renderWithSession(makeSession({ listDocuments, uploadBatch }));

    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    const first = new File(['first'], 'notes.txt', { type: 'text/plain' });
    const second = new File(['different bytes'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [first, second] } });

    const failed = await screen.findByRole('checkbox', { name: 'notes.txt (failed upload 2)' });
    fireEvent.click(failed);
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));

    await waitFor(() => expect(screen.getByText(/Rename this failed file before adding it again/i)).toBeTruthy());
    expect(uploadBatch).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('checkbox', { name: 'notes.txt (failed upload 2)' })).toBeNull();
  });

  it('preserves a prior grouped success and still sends fresh files after a same-name conflict', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const uploadBatch = vi.fn(async (files: File[]) => ({
      total_files: files.length,
      successful: files.length,
      failed: 0,
      results: files.map((file) => ({ filename: file.name, success: true, chunks_added: 2 })),
    }));
    renderWithSession(makeSession({ listDocuments, uploadBatch }));

    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    const files = Array.from({ length: 22 }, (_, index) => {
      if (index === 0) return new File(['first'], 'notes.txt', { type: 'text/plain' });
      if (index === 20) return new File(['different bytes'], 'notes.txt', { type: 'text/plain' });
      if (index === 21) return new File(['fresh'], 'fresh.txt', { type: 'text/plain' });
      return new File([`content ${index}`], `doc-${index}.txt`, { type: 'text/plain' });
    });
    fireEvent.change(input, { target: { files } });

    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(2));
    expect(uploadBatch.mock.calls[0][0]).toHaveLength(20);
    expect(uploadBatch.mock.calls[1][0].map((file) => file.name)).toEqual(['fresh.txt']);
    scrollToDocument(21);
    await waitFor(() => expect(screen.getByText(/previous upload of "notes\.txt" succeeded/i)).toBeTruthy());
  });

  it('protects a prior selected-retry success from a later same-name retry group', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    let call = 0;
    const uploadBatch = vi.fn(async (files: File[]) => {
      call += 1;
      const succeeds = call === 3;
      return {
        total_files: files.length,
        successful: succeeds ? files.length : 0,
        failed: succeeds ? 0 : files.length,
        results: files.map((file) => succeeds
          ? { filename: file.name, success: true, chunks_added: 2 }
          : { filename: file.name, success: false, chunks_added: 0, error: 'temporary failure' }),
      };
    });
    renderWithSession(makeSession({ listDocuments, uploadBatch }));

    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    const files = Array.from({ length: 21 }, (_, index) => {
      if (index === 0) return new File(['first'], 'notes.txt', { type: 'text/plain' });
      if (index === 20) return new File(['different bytes'], 'notes.txt', { type: 'text/plain' });
      return new File([`content ${index}`], `doc-${index}.txt`, { type: 'text/plain' });
    });
    fireEvent.change(input, { target: { files } });

    for (let position = 1; position <= files.length; position += 1) {
      fireEvent.click(await screen.findByRole('checkbox', { name: `${files[position - 1].name} (failed upload ${position})` }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));

    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(3));
    expect(uploadBatch.mock.calls[2][0]).toHaveLength(20);
    scrollToDocument(21);
    await waitFor(() => expect(screen.getByText(/previous retry of "notes\.txt" succeeded/i)).toBeTruthy());
    expect(uploadBatch).toHaveBeenCalledTimes(3);
  });

  it('does not retry an earlier failed row after a later same-name group has an unknown outcome', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    let call = 0;
    const uploadBatch = vi.fn(async (files: File[]) => {
      call += 1;
      if (call === 1) {
        return {
          total_files: files.length,
          successful: files.length - 1,
          failed: 1,
          results: files.map((file, index) => index === 0
            ? { filename: file.name, success: false, chunks_added: 0, error: 'temporary failure' }
            : { filename: file.name, success: true, chunks_added: 2 }),
        };
      }
      throw new Error('connection dropped');
    });
    renderWithSession(makeSession({ listDocuments, uploadBatch }));

    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    const files = Array.from({ length: 21 }, (_, index) => {
      if (index === 0) return new File(['first'], 'x.txt', { type: 'text/plain' });
      if (index === 20) return new File(['different bytes'], 'x.txt', { type: 'text/plain' });
      return new File([`content ${index}`], `doc-${index}.txt`, { type: 'text/plain' });
    });
    fireEvent.change(input, { target: { files } });

    await waitFor(() => expect(
      screen.getAllByText(/Upload outcome unknown: connection dropped/i).length
    ).toBeGreaterThan(0));
    const earlierFailure = await screen.findByRole('checkbox', { name: 'x.txt (failed upload 1)' });
    fireEvent.click(earlierFailure);
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));

    await waitFor(() => expect(screen.getByText(/previous upload of "x\.txt" may already have been saved/i)).toBeTruthy());
    expect(uploadBatch).toHaveBeenCalledTimes(2);
  });

  it('blocks a fresh same-name selection after an upload outcome becomes uncertain', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const uploadBatch = vi.fn().mockRejectedValueOnce(new Error('connection dropped'));
    renderWithSession(makeSession({ listDocuments, uploadBatch }));
    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    fireEvent.change(input, { target: { files: [
      new File(['first'], 'notes.txt', { type: 'text/plain' }),
      new File(['other'], 'other.txt', { type: 'text/plain' }),
    ] } });
    await screen.findAllByText(/Upload outcome unknown: connection dropped/i);

    fireEvent.change(input, { target: { files: [new File(['different bytes'], 'notes.txt', { type: 'text/plain' })] } });

    expect(await screen.findByText(/a previous upload may already have been saved\. Rename the file or check the desktop library/i)).toBeTruthy();
    expect(uploadBatch).toHaveBeenCalledTimes(1);
  });

  it('protects an older same-name retry when clear fails during a later in-flight upload', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const activeUpload = deferred<unknown>();
    const uploadBatch = vi.fn()
      .mockResolvedValueOnce({
        total_files: 2, successful: 1, failed: 1,
        results: [
          { filename: 'notes.txt', success: false, chunks_added: 0, error: 'first failure' },
          { filename: 'saved.txt', success: true, chunks_added: 2 },
        ],
      })
      .mockImplementationOnce(() => activeUpload.promise);
    const clearDocuments = vi.fn().mockRejectedValue(new Error('clear failed'));
    renderWithSession(makeSession({ listDocuments, uploadBatch, clearDocuments }));
    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    fireEvent.change(input, { target: { files: [
      new File(['first'], 'notes.txt', { type: 'text/plain' }),
      new File(['saved'], 'saved.txt', { type: 'text/plain' }),
    ] } });
    const olderFailure = await screen.findByRole('checkbox', { name: 'notes.txt (failed upload 1)' });

    fireEvent.change(input, { target: { files: [
      new File(['different bytes'], 'notes.txt', { type: 'text/plain' }),
      new File(['new'], 'new.txt', { type: 'text/plain' }),
    ] } });
    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByLabelText('Clear all documents'));
    fireEvent.click(screen.getByLabelText('Confirm clear all documents'));
    await screen.findByText(/Failed to clear documents: clear failed/i);
    activeUpload.reject(new Error('connection dropped'));
    await screen.findAllByText(/Upload outcome unknown: connection dropped/i);

    fireEvent.click(olderFailure);
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));

    expect(await screen.findByText(/A previous upload of "notes\.txt" may already have been saved/i)).toBeTruthy();
    expect(uploadBatch).toHaveBeenCalledTimes(2);
  });

  it('keeps queued files safe and selected when a clear fails after the active batch settles', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const activeBatch = deferred<unknown>();
    const uploadBatch = vi.fn()
      .mockImplementationOnce(() => activeBatch.promise)
      .mockImplementationOnce(async (files: File[]) => ({
        total_files: files.length,
        successful: files.length,
        failed: 0,
        results: files.map((file) => ({ filename: file.name, success: true, chunks_added: 2 })),
      }));
    const clearRequest = deferred<unknown>();
    const clearDocuments = vi.fn(() => clearRequest.promise);
    renderWithSession(makeSession({ listDocuments, uploadBatch, clearDocuments }));
    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    // Force two groups without moving the queued row outside the viewport
    // or allocating real 30 MiB payloads for an API client mock.
    const files = ['active.txt', 'queued.txt'].map((name) => {
      const file = new File([name], name, { type: 'text/plain' });
      Object.defineProperty(file, 'size', { value: 30 * 1024 * 1024 });
      return file;
    });
    fireEvent.change(input, { target: { files } });
    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByLabelText('Clear all documents'));
    fireEvent.click(screen.getByLabelText('Confirm clear all documents'));
    await waitFor(() => expect(clearDocuments).toHaveBeenCalledTimes(1));

    activeBatch.resolve({
      total_files: 1,
      successful: 1,
      failed: 0,
      results: [{ filename: 'active.txt', success: true, chunks_added: 2 }],
    });
    await screen.findAllByText(/2 chunks/i);
    clearRequest.reject(new Error('clear failed'));

    const queued = await screen.findByRole('checkbox', { name: 'queued.txt (failed upload 2)' });
    expect(queued).toBeChecked();
    expect(uploadBatch).toHaveBeenCalledExactlyOnceWith([files[0]]);
    expect(screen.getByText(/Upload was not sent because clear-all interrupted it/i)).toBeTruthy();
    expect(screen.queryAllByText(/Upload outcome unknown/i)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));
    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(2));
    expect(uploadBatch.mock.calls[1]?.[0]).toEqual([files[1]]);
  });

  it('returns focus to Upload when the last selected retry removes its panel', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const uploadBatch = vi.fn()
      .mockResolvedValueOnce({
        total_files: 2, successful: 1, failed: 1,
        results: [
          { filename: 'notes.txt', success: false, chunks_added: 0, error: 'temporary failure' },
          { filename: 'saved.txt', success: true, chunks_added: 2 },
        ],
      })
      .mockResolvedValueOnce({
        total_files: 1, successful: 1, failed: 0,
        results: [{ filename: 'notes.txt', success: true, chunks_added: 3 }],
      });
    renderWithSession(makeSession({ listDocuments, uploadBatch }));
    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    fireEvent.change(input, { target: { files: [
      new File(['notes'], 'notes.txt', { type: 'text/plain' }),
      new File(['saved'], 'saved.txt', { type: 'text/plain' }),
    ] } });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'notes.txt (failed upload 1)' }));
    const retryButton = screen.getByRole('button', { name: 'Retry selected files' });
    retryButton.focus();
    fireEvent.click(retryButton);

    await waitFor(() => expect(screen.queryByRole('region', { name: 'Failed batch uploads' })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Upload' }));
  });

  it('does not steal focus if the user moves to another control while a retry runs', async () => {
    const listDocuments = vi.fn(async () => ({ documents: [], total: 0 }));
    const retryResponse = deferred<unknown>();
    const uploadBatch = vi.fn()
      .mockResolvedValueOnce({
        total_files: 2, successful: 1, failed: 1,
        results: [
          { filename: 'notes.txt', success: false, chunks_added: 0, error: 'temporary failure' },
          { filename: 'saved.txt', success: true, chunks_added: 2 },
        ],
      })
      .mockImplementationOnce(() => retryResponse.promise);
    renderWithSession(makeSession({ listDocuments, uploadBatch }));
    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    fireEvent.change(input, { target: { files: [
      new File(['notes'], 'notes.txt', { type: 'text/plain' }),
      new File(['saved'], 'saved.txt', { type: 'text/plain' }),
    ] } });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'notes.txt (failed upload 1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));
    const clearButton = screen.getByLabelText('Clear all documents');
    clearButton.focus();
    retryResponse.resolve({
      total_files: 1,
      successful: 1,
      failed: 0,
      results: [{ filename: 'notes.txt', success: true, chunks_added: 3 }],
    });

    await waitFor(() => expect(screen.queryByRole('region', { name: 'Failed batch uploads' })).toBeNull());
    expect(document.activeElement).toBe(clearButton);
  });

  it('does not classify a confirmed clear as failed when the follow-up listing fails', async () => {
    const listAfterClear = deferred<never>();
    const listDocuments = vi.fn()
      .mockResolvedValueOnce({ documents: [], total: 0 })
      .mockImplementationOnce(() => listAfterClear.promise);
    const activeBatch = deferred<unknown>();
    const uploadBatch = vi.fn(() => activeBatch.promise);
    const clearDocuments = vi.fn(async () => ({ status: 'cleared' }));
    renderWithSession(makeSession({ listDocuments, uploadBatch, clearDocuments }));
    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    fireEvent.change(input, { target: { files: [
      new File(['one'], 'one.txt', { type: 'text/plain' }),
      new File(['two'], 'two.txt', { type: 'text/plain' }),
    ] } });
    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByLabelText('Clear all documents'));
    fireEvent.click(screen.getByLabelText('Confirm clear all documents'));
    await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(2));

    activeBatch.resolve({
      total_files: 2,
      successful: 2,
      failed: 0,
      results: [
        { filename: 'one.txt', success: true, chunks_added: 2 },
        { filename: 'two.txt', success: true, chunks_added: 2 },
      ],
    });
    listAfterClear.reject(new Error('listing unavailable'));

    await screen.findByText(/Documents were cleared, but the desktop library could not refresh: listing unavailable/i);
    expect(listDocuments).toHaveBeenCalledTimes(2);
    expect(screen.queryAllByText(/Upload outcome unknown/i)).toHaveLength(0);
    expect(screen.queryByText('one.txt')).toBeNull();
    expect(screen.queryByText('two.txt')).toBeNull();
  });

  it('keeps a pre-clear receipt stale across a later failed clear', async () => {
    const initialBatch = deferred<unknown>();
    const uploadBatch = vi.fn(() => initialBatch.promise);
    const clearDocuments = vi.fn()
      .mockResolvedValueOnce({ status: 'cleared' })
      .mockRejectedValueOnce(new Error('second clear failed'));
    const listDocuments = vi.fn()
      .mockResolvedValueOnce({ documents: [], total: 0 })
      // A document added by another writer after the confirmed clear makes a
      // second clear available while the old upload receipt is still pending.
      .mockResolvedValueOnce({ documents: [{ id: 'C:/docs/external.pdf', chunk_count: 1 }], total: 1 });
    renderWithSession(makeSession({ listDocuments, uploadBatch, clearDocuments }));
    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]');
      expect(el).toBeTruthy();
      return el as HTMLInputElement;
    });
    fireEvent.change(input, { target: { files: [
      new File(['old one'], 'old-one.txt', { type: 'text/plain' }),
      new File(['old two'], 'old-two.txt', { type: 'text/plain' }),
    ] } });
    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByLabelText('Clear all documents'));
    fireEvent.click(screen.getByLabelText('Confirm clear all documents'));
    await screen.findByText('external.pdf');
    fireEvent.click(screen.getByLabelText('Clear all documents'));
    fireEvent.click(screen.getByLabelText('Confirm clear all documents'));
    await screen.findByText(/Failed to clear documents: second clear failed/i);

    initialBatch.resolve({
      total_files: 2,
      successful: 2,
      failed: 0,
      results: [
        { filename: 'old-one.txt', success: true, chunks_added: 2 },
        { filename: 'old-two.txt', success: true, chunks_added: 2 },
      ],
    });
    await waitFor(() => expect(screen.queryByText('old-one.txt')).toBeNull());
    expect(screen.queryByRole('region', { name: 'Failed batch uploads' })).toBeNull();
    expect(screen.queryAllByText(/Upload outcome unknown/i)).toHaveLength(0);
  });

  it('deletes the selected revision by stable store id when pack and user rows share a source path', async () => {
    const sharedPath = 'C:/docs/manual.pdf';
    let rows = [
      { id: sharedPath, doc_id: 'doc-pack-412', can_delete: false, chunk_count: 4 },
      { id: sharedPath, doc_id: 'doc-user-412', can_delete: true, chunk_count: 12, generation: documentGeneration },
    ];
    const listDocuments = vi.fn(async () => ({ documents: rows, total: rows.length }));
    const deleteDocument = vi.fn(async (id: string) => {
      rows = rows.filter((row) => row.doc_id !== id);
      return { status: 'deleted' };
    });
    renderWithSession(makeSession({ listDocuments, deleteDocument }));
    await waitFor(() => expect(screen.getAllByText('manual.pdf')).toHaveLength(2));

    expect(screen.getByLabelText('Delete manual.pdf')).toBeTruthy();
    expect(screen.getAllByLabelText('Delete manual.pdf')).toHaveLength(1);
    fireEvent.click(screen.getByLabelText('Delete manual.pdf'));
    fireEvent.click(screen.getByLabelText('Confirm delete manual.pdf'));

    await waitFor(() => expect(deleteDocument).toHaveBeenCalledWith('doc-user-412', documentGeneration));
    await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText('manual.pdf')).toHaveLength(1);
    expect(screen.queryByLabelText('Delete manual.pdf')).toBeNull();
  });

  it('does not send a delete request when the server omits the selected row generation', async () => {
    const deleteDocument = vi.fn();
    renderWithSession(makeSession({ deleteDocument }));
    fireEvent.click(await screen.findByLabelText('Delete manual.pdf'));
    fireEvent.click(screen.getByLabelText('Confirm delete manual.pdf'));

    expect(await screen.findByText('Update the desktop backend before deleting this document.')).toBeTruthy();
    expect(deleteDocument).not.toHaveBeenCalled();
  });

  it.each([
    { code: 'stale_generation', expectedCalls: 2, toast: 'This document changed. Select it again before deleting.' },
    { code: undefined, expectedCalls: 1, toast: 'Failed to delete document. Please try again.' },
  ])('refreshes a conflicting selection only for the stale-generation code ($code)', async ({ code, expectedCalls, toast }) => {
    const listDocuments = vi.fn(async () => ({
      documents: [{ id: 'C:/docs/manual.pdf', doc_id: 'manual', generation: documentGeneration, chunk_count: 12 }],
      total: 1,
    }));
    const deleteDocument = vi.fn(async () => { throw new ApiError(409, 'Conflict', code); });
    renderWithSession(makeSession({ listDocuments, deleteDocument }));
    fireEvent.click(await screen.findByLabelText('Delete manual.pdf'));
    fireEvent.click(screen.getByLabelText('Confirm delete manual.pdf'));

    expect(await screen.findByText(toast)).toBeTruthy();
    expect(deleteDocument).toHaveBeenCalledExactlyOnceWith('manual', documentGeneration);
    expect(listDocuments).toHaveBeenCalledTimes(expectedCalls);
    expect(screen.getByText('manual.pdf')).toBeTruthy();
  });

  it('keeps a replacement that the listing received while the selected generation was deleting', async () => {
    const id = 'C:/docs/manual.pdf';
    const doc_id = 'manual';
    const listDocuments = vi.fn()
      .mockResolvedValueOnce({ documents: [{ id, doc_id, generation: documentGeneration, chunk_count: 1 }], total: 1 })
      .mockResolvedValueOnce({ documents: [{ id, doc_id, generation: replacementGeneration, chunk_count: 2 }], total: 1 });
    let finishDelete!: () => void;
    const deleteDocument = vi.fn(() => new Promise<{ status: string }>((resolve) => {
      finishDelete = () => resolve({ status: 'deleted' });
    }));
    // Keep the delete-triggered refresh pending while observing the local state.
    let finishRefresh!: () => void;
    listDocuments.mockImplementationOnce(() => new Promise<{ documents: unknown[]; total: number }>((resolve) => {
      finishRefresh = () => resolve({
        documents: [{ id, doc_id, generation: replacementGeneration, chunk_count: 2 }],
        total: 1,
      });
    }));
    const uploadFile = vi.fn(async () => ({ success: true, documents: 1, chunks_added: 1 }));
    renderWithSession(makeSession({ listDocuments, deleteDocument, uploadFile }));
    fireEvent.click(await screen.findByLabelText('Delete manual.pdf'));
    fireEvent.click(screen.getByLabelText('Confirm delete manual.pdf'));
    const input = document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error('File picker is not ready');

    fireEvent.change(input, { target: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] } });
    expect(await screen.findByText('2 chunks')).toBeTruthy();
    await act(async () => { finishDelete(); });

    try {
      await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(3));
      expect(deleteDocument).toHaveBeenCalledExactlyOnceWith(doc_id, documentGeneration);
      expect(screen.getByText('2 chunks')).toBeTruthy();
    } finally {
      finishRefresh?.();
    }
  });

  it('keeps clear-all available through the backend header action', async () => {
    const clearDocuments = vi.fn(async () => ({ status: 'cleared' }));
    const listDocuments = vi.fn(async () => ({
      documents: [{ id: 'C:/docs/manual.pdf', can_delete: false, chunk_count: 12 }],
      total: 1,
    }));
    renderWithSession(makeSession({ listDocuments, clearDocuments }));
    await waitFor(() => expect(screen.getByText(/manual\.pdf/i)).toBeTruthy());

    expect(screen.queryByLabelText(/delete manual\.pdf/i)).toBeNull();

    // Two-step clear-all confirm, then the backend was cleared + re-listed.
    fireEvent.click(screen.getByLabelText('Clear all documents'));
    fireEvent.click(screen.getByLabelText('Confirm clear all documents'));
    await waitFor(() => expect(clearDocuments).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(seenEvents).toContain('documents-changed'));
    expect(listDocuments).toHaveBeenCalledTimes(2);
    expect(mockStore.deleteDocument).not.toHaveBeenCalled();
  });
});
