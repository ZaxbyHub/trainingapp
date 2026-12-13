import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DocumentsPage } from '../pages/DocumentsPage';
import { ToastProvider } from '../components/ToastProvider';
import { DesktopSessionProvider, type DesktopSession } from '../lib/desktop-session';
import type { ApiClient } from '../lib/api';
import type { DesktopApiBridge, FirstRunStatus } from '../types/desktop';

vi.mock('../lib/storage/document-store', () => ({
  loadDocuments: vi.fn(async () => []),
  saveDocuments: vi.fn(),
  deleteDocument: vi.fn(),
}));
vi.mock('../lib/storage/profile', () => ({
  migrateOrphanedNamespaces: vi.fn(async () => undefined),
  getProfilePrefix: vi.fn(() => 'retry-test'),
  getStorageDbNames: () => ({
    documents: 'retry-test-documents',
    vectorMapping: 'retry-test-indexes',
    vector: 'retry-test-index',
    keyword: 'retry-test-keywords',
    conversations: 'retry-test-conversations',
    audit: 'retry-test-audit',
  }),
}));
vi.mock('../lib/search/vector-index', () => ({ getVectorIndex: vi.fn() }));
vi.mock('../lib/search/keyword-index', () => ({ getKeywordIndex: vi.fn() }));
vi.mock('../lib/embeddings/embedding-service', () => ({ getEmbeddingService: vi.fn() }));
vi.mock('../lib/processing/extractor-factory', () => ({
  extractDocument: vi.fn(),
  SUPPORTED_EXTENSIONS: ['.txt'],
}));
vi.mock('../lib/processing/text-chunker', () => ({ TextChunker: vi.fn() }));
vi.mock('../hooks/useServiceInitialization', () => ({
  ensureEmbeddingServiceReady: vi.fn(async () => true),
}));

function firstRunStatus(): FirstRunStatus {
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

function makeSession(overrides: {
  uploadFile?: ReturnType<typeof vi.fn>;
  uploadBatch?: ReturnType<typeof vi.fn>;
}): DesktopSession {
  const apiClient = {
    listDocuments: vi.fn(async () => ({ documents: [], total: 0 })),
    uploadFile: overrides.uploadFile ?? vi.fn(async () => ({ success: true, documents: 1, chunks_added: 1 })),
    uploadBatch: overrides.uploadBatch ?? vi.fn(),
    clearDocuments: vi.fn(async () => ({ status: 'cleared' })),
  } as unknown as ApiClient;
  return {
    baseUrl: 'http://127.0.0.1:4567',
    token: 'session-token',
    mode: 'node',
    apiClient,
    sseUrl: () => 'http://127.0.0.1:4567/ask/stream',
  };
}

function renderPage(session: DesktopSession) {
  return render(createElement(ToastProvider, { children: createElement(DesktopSessionProvider, {
    value: { session, models: null, loading: false, error: null },
    children: createElement(DocumentsPage),
  }) }));
}

async function selectFiles(files: File[]) {
  const input = await waitFor(() => {
    const element = document.querySelector('input[type="file"]');
    expect(element).toBeInstanceOf(HTMLInputElement);
    return element as HTMLInputElement;
  });
  fireEvent.change(input, { target: { files } });
}

beforeEach(() => {
  (window as { desktopApi?: DesktopApiBridge }).desktopApi = {
    getAuthToken: vi.fn(async () => 'token'),
    getBackendInfo: vi.fn(async () => ({ mode: 'node', port: 1, url: 'http://127.0.0.1:1' })),
    getFirstRunStatus: vi.fn(async () => firstRunStatus()),
    activateFirstRunPacks: vi.fn(async () => ({ ok: true, results: [] })),
    completeFirstRun: vi.fn(async () => ({ ok: true })),
    resetFirstRun: vi.fn(async () => ({ ok: true })),
    onFirstRunRequired: vi.fn(() => () => {}),
    getUpdateStatus: vi.fn(async () => ({
      optIn: false, feedUrl: '', checkedAt: null, candidates: [], refused: [],
      error: null, appUpdate: null, lastApply: null,
    })),
    setUpdateOptIn: vi.fn(async () => ({ ok: true })),
    checkForUpdates: vi.fn(async () => ({ ok: true })),
    applyPackUpdate: vi.fn(async () => ({ ok: true })),
    onUpdateAvailable: vi.fn(() => () => {}),
    openUpdateExternal: vi.fn(async () => ({ ok: true })),
  };
});

afterEach(() => {
  cleanup();
  delete (window as { desktopApi?: DesktopApiBridge }).desktopApi;
  vi.clearAllMocks();
});

describe('DocumentsPage Electron batch receipt and retry', () => {
  it('maps ordered per-file results onto distinct same-name selections and preserves each error', async () => {
    const uploadBatch = vi.fn(async (_files: File[]) => ({
      total_files: 2,
      successful: 1,
      failed: 1,
      results: [
        { filename: 'notes.txt', success: true, chunks_added: 4 },
        { filename: 'notes.txt', success: false, chunks_added: 0, error: 'unsupported content' },
      ],
    }));
    const session = makeSession({ uploadBatch });
    renderPage(session);

    const smaller = new File(['one'], 'notes.txt', { type: 'text/plain' });
    const larger = new File(['different'], 'notes.txt', { type: 'text/plain' });
    await selectFiles([smaller, larger]);

    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(1));
    expect(uploadBatch.mock.calls[0]?.[0]).toEqual([smaller, larger]);
    await waitFor(() => expect(screen.getByText('unsupported content')).toBeInTheDocument());
    expect(screen.getAllByText('notes.txt').length).toBeGreaterThan(1);
    expect(screen.getByText(/4 chunks/i)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'notes.txt (failed upload 2)' })).toBeInTheDocument();
  });

  it('retries only the checked failed position after an all-failed batch', async () => {
    const uploadBatch = vi.fn()
      .mockResolvedValueOnce({
        total_files: 3, successful: 0, failed: 3,
        results: [
          { filename: 'same.txt', success: false, chunks_added: 0, error: 'first failure' },
          { filename: 'same.txt', success: false, chunks_added: 0, error: 'second failure' },
          { filename: 'last.txt', success: false, chunks_added: 0, error: 'third failure' },
        ],
      })
      .mockResolvedValueOnce({
        total_files: 1, successful: 1, failed: 0,
        results: [{ filename: 'same.txt', success: true, chunks_added: 2 }],
      });
    const uploadFile = vi.fn(async () => ({ success: false, documents: 0, chunks_added: 0, message: "Legacy single-file failure" }));
    const session = makeSession({ uploadBatch, uploadFile });
    renderPage(session);
    const first = new File(['a'], 'same.txt', { type: 'text/plain' });
    const second = new File(['bb'], 'same.txt', { type: 'text/plain' });
    const third = new File(['ccc'], 'last.txt', { type: 'text/plain' });
    await selectFiles([first, second, third]);

    await waitFor(() => expect(screen.getByText('third failure')).toBeInTheDocument());
    const selectSecond = screen.getByRole('checkbox', { name: 'same.txt (failed upload 2)' });
    fireEvent.click(selectSecond);
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));

    await waitFor(() => expect(uploadBatch).toHaveBeenCalledTimes(2));
    expect(uploadBatch.mock.calls[1]?.[0]).toEqual([second]);
    expect(uploadFile).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText('second failure')).toBeNull());
    expect(screen.getByText('first failure')).toBeInTheDocument();
    expect(screen.getByText('third failure')).toBeInTheDocument();
  });

  it('preserves selected files after a definite pre-ingest batch rejection', async () => {
    const uploadBatch = vi.fn()
      .mockResolvedValueOnce({
        total_files: 2, successful: 0, failed: 2,
        results: [
          { filename: 'first.txt', success: false, chunks_added: 0, error: 'first failure' },
          { filename: 'second.txt', success: false, chunks_added: 0, error: 'second failure' },
        ],
      })
      .mockRejectedValueOnce(Object.assign(new Error('Batch rejected before ingestion'), { status: 400 }));
    const session = makeSession({ uploadBatch });
    renderPage(session);
    const first = new File(['first'], 'first.txt', { type: 'text/plain' });
    const second = new File(['second'], 'second.txt', { type: 'text/plain' });
    await selectFiles([first, second]);

    const firstCheckbox = await screen.findByRole('checkbox', { name: 'first.txt (failed upload 1)' });
    const secondCheckbox = screen.getByRole('checkbox', { name: 'second.txt (failed upload 2)' });
    fireEvent.click(firstCheckbox);
    fireEvent.click(secondCheckbox);
    fireEvent.click(screen.getByRole('button', { name: 'Retry selected files' }));

    await waitFor(() => expect(screen.getByText(/Batch upload was rejected before ingestion/i)).toBeInTheDocument());
    expect(firstCheckbox).toBeChecked();
    expect(secondCheckbox).toBeChecked();
    expect(screen.queryAllByText(/Upload outcome unknown/i)).toHaveLength(0);
    expect(uploadBatch.mock.calls[1]?.[0]).toEqual([first, second]);
  });

  it('keeps a single-upload HTTP failure distinct from an item failure in a successful batch', async () => {
    const uploadBatch = vi.fn();
    const uploadFile = vi.fn().mockRejectedValueOnce(Object.assign(new Error('413 Request too large'), { status: 413 }));
    const session = makeSession({ uploadBatch, uploadFile });
    renderPage(session);
    const file = new File(['valid'], 'valid.txt', { type: 'text/plain' });
    await selectFiles([file]);

    await waitFor(() => expect(screen.getByText('413 Request too large')).toBeInTheDocument());
    expect(screen.queryByRole('region', { name: 'Failed batch uploads' })).not.toBeInTheDocument();
    expect(screen.queryAllByText(/Upload outcome unknown/i)).toHaveLength(0);
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(uploadBatch).not.toHaveBeenCalled();
  });
});
