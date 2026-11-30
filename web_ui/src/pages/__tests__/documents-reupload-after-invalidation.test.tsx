/**
 * Issue #402: a document whose vectors were wiped by a vector-index version
 * bump can be re-added, and the re-add REPLACES the surviving document
 * instead of being skipped as a duplicate.
 *
 * The scenario this pins: after PR #401 bumped VECTOR_INDEX_VERSION, the
 * document row survived (with its original positive chunk count) while the
 * vector store was discarded. The app's re-index notice tells the user to
 * re-add their documents, but the upload path skipped the file as a
 * duplicate, so the documented recovery did not work.
 *
 * The replacement must REPLACE, not merely be permitted: the keyword index
 * carries no version gate, so the old chunk text survives the bump. A
 * permitted-but-not-replaced re-add would leave the old and the new chunk
 * sets side by side for the same file.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, waitFor, act, cleanup } from '@testing-library/react';

// The vector index: `hasDocEntries` is the signal the replacement test keys
// on — the vector index holds no mapping for a document whose vectors were
// wiped. `docIdsWithVectors` is the set of document ids the index still
// knows about.
// vi.hoisted: the vi.mock factories below are hoisted above the module body,
// so the mock objects they close over must be hoisted with them.
const h = vi.hoisted(() => {
  const docIdsWithVectors = new Set<string>();
  let removeCallCount = 0;
  // The SECOND removal is deliberately slow: the resurrection hazard is a
  // save firing BETWEEN one document's delete and the state update that
  // follows the whole purge, and only a slow second purge widens that window
  // enough for the 500ms debounced save to land in it.
  const removeByDocIdImpl = async (_docId: string) => {
    removeCallCount += 1;
    if (removeCallCount >= 2) {
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
  };
  return {
    docIdsWithVectors,
    removeByDocIdImpl,
    resetRemoveCallCount: () => {
      removeCallCount = 0;
    },
    mockVectorIndex: {
      isReady: vi.fn(() => true),
      // #402 (ST-002): the mapping must be AUTHORITATIVE before "no vector
      // entries" may be read as "the vectors were wiped". A test that makes
      // this false must see the duplicate SKIPPED and nothing purged.
      isMappingAuthoritative: vi.fn(() => true),
      initialize: vi.fn(async () => {}),
      addBatch: vi.fn(async () => {}),
      save: vi.fn(async () => {}),
      removeByDocId: vi.fn(removeByDocIdImpl),
      hasDocEntries: vi.fn((docId: string) => docIdsWithVectors.has(docId)),
    },
    mockKeywordIndex: {
      isReady: vi.fn(() => true),
      initialize: vi.fn(async () => {}),
      addDocuments: vi.fn((_chunks: Array<{ docId: string; chunkIndex: number; text: string }>) => {}),
      save: vi.fn(async () => {}),
      removeByDocId: vi.fn((_docId: string) => {}),
    },
    mockLoadDocuments: vi.fn(
      async (): Promise<
        Array<{
          id: string;
          fileName: string;
          fileSize: number;
          fileType: string;
          status: string;
          progress: number;
          uploadedAt: number;
          chunkCount?: number;
          errorMessage?: string;
        }>
      > => []
    ),
    // The ORDER of these two matters for the resurrection test: a save that
    // lands AFTER the delete re-creates the row (saveDocuments is an
    // addition-only upsert). The log records the interleaving.
    eventLog: [] as string[],
    mockSaveDocuments: vi.fn(async (docs: Array<{ id: string }>) => {
      eventLog.push(`save:${docs.map((d) => d.id).join(',')}`);
    }),
    mockDeleteDocumentFromStore: vi.fn(async (docId: string) => {
      eventLog.push(`delete:${docId}`);
    }),
    mockUpsertDocument: vi.fn(async (doc: { id: string }) => {
      // The write lands asynchronously: the log records the COMPLETED write,
      // so the order of a write and a delete is the order they really
      // happened in.
      await new Promise((resolve) => setTimeout(resolve, 50));
      eventLog.push(`upsert:${doc.id}`);
    }),
    mockOnDocumentsRemoteChange: vi.fn((_cb: () => void) => () => {}),
    mockEmbeddingService: {
      isReady: vi.fn(() => true),
      encodeBatch: vi.fn(async (texts: string[]) => texts.map(() => new Array(768).fill(0))),
    },
    mockEnsureEmbeddingServiceReady: vi.fn(async () => true),
    showToastSpy: vi.fn(),
  };
});

vi.mock('../../components/ToastProvider', () => ({
  ToastProvider: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
  useToast: () => ({ showToast: h.showToastSpy }),
}));
import { ToastProvider } from '../../components/ToastProvider';

const docIdsWithVectors = h.docIdsWithVectors;
const showToastSpy = h.showToastSpy;
const mockVectorIndex = h.mockVectorIndex;
const mockKeywordIndex = h.mockKeywordIndex;
const mockLoadDocuments = h.mockLoadDocuments;
const mockSaveDocuments = h.mockSaveDocuments;
const mockDeleteDocumentFromStore = h.mockDeleteDocumentFromStore;
const eventLog = h.eventLog;
const mockUpsertDocument = h.mockUpsertDocument;
const mockOnDocumentsRemoteChange = h.mockOnDocumentsRemoteChange;
const mockEmbeddingService = h.mockEmbeddingService;
const mockEnsureEmbeddingServiceReady = h.mockEnsureEmbeddingServiceReady;

vi.mock('../../lib/storage/document-store', () => ({
  loadDocuments: mockLoadDocuments,
  saveDocuments: mockSaveDocuments,
  upsertDocument: mockUpsertDocument,
  deleteDocument: mockDeleteDocumentFromStore,
  onDocumentsRemoteChange: mockOnDocumentsRemoteChange,
}));

vi.mock('../../lib/storage/profile', () => ({
  migrateOrphanedNamespaces: vi.fn(async () => {}),
  getProfilePrefix: () => 'testprfx',
  getStorageDbNames: () => ({
    documents: 'testprfx-doc-qa-documents',
    vectorMapping: 'testprfx-doc-qa-indexes',
    vector: 'testprfx-doc-qa-index',
    keyword: 'testprfx-doc-qa-keywords',
    conversations: 'testprfx-doc-qa-conversations',
    audit: 'testprfx-doc-qa-audit',
  }),
}));

vi.mock('../../hooks/useServiceInitialization', () => ({
  ensureEmbeddingServiceReady: () => mockEnsureEmbeddingServiceReady(),
}));

vi.mock('../../lib/processing/text-chunker', () => ({
  TextChunker: class TextChunker {
    chunkText(_fullText: string, _fileName: string, _pages?: unknown) {
      return [
        { docId: '', chunkIndex: 0, text: 'This is test document content', pageNumber: 1, startChar: 0, endChar: 35 },
        { docId: '', chunkIndex: 1, text: 'with multiple chunks.', pageNumber: 1, startChar: 36, endChar: 53 },
      ];
    }
  },
}));

vi.mock('../../lib/embeddings/embedding-service', () => ({
  getEmbeddingService: () => mockEmbeddingService,
}));

vi.mock('../../lib/search/vector-index', () => ({
  getVectorIndex: () => mockVectorIndex,
}));

vi.mock('../../lib/search/keyword-index', () => ({
  getKeywordIndex: () => mockKeywordIndex,
}));

vi.mock('../../lib/processing/extractor-factory', () => ({
  extractDocument: vi.fn(async () => ({
    fullText: 'This is test document content with multiple chunks.',
    pages: 1,
    metadata: {},
  })),
  SUPPORTED_EXTENSIONS: ['.txt', '.pdf', '.docx'],
}));

vi.mock('../../lib/desktop-session', () => ({
  isElectron: () => false,
  useDesktopSession: () => ({ session: null }),
}));

vi.mock('../../lib/packs/pack-client', () => ({
  usePackClient: () => null,
  desktopPackClient: vi.fn(),
  browserPackClient: vi.fn(),
}));

// Dynamic import: the page module must be evaluated AFTER the hoisted mocks
// are in place (the repo's pattern for DocumentsPage specs).

const DOCUMENT_FILE_INPUT = 'input[type="file"]:not([data-testid="pack-install-input"])';

/** Drop a file into the document input and wait for the page to settle. */
async function dropFile(container: HTMLElement, name: string, size: number): Promise<void> {
  const file = new File(['x'.repeat(size)], name, { type: 'text/plain' });
  const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
  await act(async () => {
    Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitFor(() => {
    expect(mockEmbeddingService.encodeBatch).toHaveBeenCalled();
  });
}

/**
 * Drop a file that must be SKIPPED as a duplicate: the page never embeds it,
 * so waiting for the embedding call would hang. Waits for the notice instead.
 */
async function dropFileExpectingSkip(container: HTMLElement, name: string, size: number): Promise<void> {
  const file = new File(['x'.repeat(size)], name, { type: 'text/plain' });
  const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
  await act(async () => {
    Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitFor(() => {
    expect(container.textContent ?? '').toMatch(/Skipped duplicate file/);
  });
}

/** The document rows the page currently renders, by file name. */
function renderedFileNames(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.app-doc__name')).map(
    (el) => el.textContent ?? ''
  );
}

describe('DocumentsPage re-add after a vector-index invalidation (#402)', () => {
  beforeEach(() => {
    docIdsWithVectors.clear();
    showToastSpy.mockClear();
    mockEmbeddingService.isReady.mockClear();
    mockEmbeddingService.encodeBatch.mockClear();
    mockVectorIndex.isReady.mockClear();
    mockVectorIndex.isReady.mockReturnValue(true);
    mockVectorIndex.isMappingAuthoritative.mockClear();
    mockVectorIndex.isMappingAuthoritative.mockReturnValue(true);
    mockVectorIndex.addBatch.mockClear();
    mockVectorIndex.save.mockClear();
    mockVectorIndex.removeByDocId.mockReset();
    mockVectorIndex.removeByDocId.mockImplementation(h.removeByDocIdImpl);
    mockVectorIndex.hasDocEntries.mockClear();
    mockKeywordIndex.addDocuments.mockClear();
    mockKeywordIndex.save.mockClear();
    mockKeywordIndex.removeByDocId.mockClear();
    mockLoadDocuments.mockReset();
    mockLoadDocuments.mockResolvedValue([]);
    mockSaveDocuments.mockClear();
    mockDeleteDocumentFromStore.mockClear();
    eventLog.length = 0;
    h.resetRemoveCallCount();    mockUpsertDocument.mockClear();
    mockEnsureEmbeddingServiceReady.mockClear();
    mockEnsureEmbeddingServiceReady.mockResolvedValue(true);
    mockEmbeddingService.isReady.mockReturnValue(true);
    mockEmbeddingService.encodeBatch.mockResolvedValue([new Array(768).fill(0)]);
    mockVectorIndex.isReady.mockReturnValue(true);
    mockKeywordIndex.isReady.mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
  });

  test('re-adds a document whose vectors were wiped and replaces the surviving row', async () => {
    // The surviving row: its record came through the invalidation with its
    // original POSITIVE chunk count, and the vector index holds no mapping
    // for it (its vectors were wiped).
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear(); // the vector index knows nothing about it

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    await dropFile(container, 'dup.txt', 100);

    // The upload was NOT skipped: the file was re-ingested.
    expect(mockEmbeddingService.encodeBatch).toHaveBeenCalled();
    expect(container.textContent ?? '').not.toMatch(/Skipped duplicate file/);

    // REPLACE, not merely permit: the survivor's chunks were purged from both
    // indexes and its persisted row was deleted, so the corpus cannot end up
    // holding the old and the new chunk sets side by side.
    expect(mockVectorIndex.removeByDocId).toHaveBeenCalledWith('survivor-1');
    expect(mockKeywordIndex.removeByDocId).toHaveBeenCalledWith('survivor-1');
    expect(mockDeleteDocumentFromStore).toHaveBeenCalledWith('survivor-1');

    unmount();
  });

  test('leaves exactly one document row for the re-added file', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    await dropFile(container, 'dup.txt', 100);

    // Exactly one row for the file: the survivor was dropped from the list
    // and the re-added one took its place.
    const names = renderedFileNames(container).filter((n) => n.includes('dup.txt'));
    expect(names).toHaveLength(1);

    unmount();
  });

  test('still skips a duplicate whose vectors survived', async () => {
    // The healthy case: the vector index holds a mapping for the document,
    // so it is a real duplicate and must be skipped (the F5 policy).
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'healthy-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.add('healthy-1');

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const file = new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' });
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await waitFor(() => {
      expect(container.textContent ?? '').toMatch(/Skipped duplicate file: dup\.txt/);
    });
    expect(mockEmbeddingService.encodeBatch).not.toHaveBeenCalled();
    expect(mockDeleteDocumentFromStore).not.toHaveBeenCalled();

    unmount();
  });

  test('a failed upload can be retried', async () => {
    // The sibling remedy: a failed upload's row keeps its fileName+fileSize
    // (its index footprint was purged at terminal state) while the message
    // tells the user to try again — and the duplicate check used to block it.
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'failed-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'error',
        progress: 0,
        uploadedAt: 1000,
        errorMessage: 'Processing was interrupted. Please delete and re-add this document.',
      },
    ]);

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    await dropFile(container, 'dup.txt', 100);

    expect(mockEmbeddingService.encodeBatch).toHaveBeenCalled();
    expect(mockDeleteDocumentFromStore).toHaveBeenCalledWith('failed-1');

    unmount();
  });

  test('does not let the debounced save resurrect the superseded row', async () => {
    // saveDocuments is an ADDITION-ONLY upsert: a save that lands AFTER the
    // purge deleted a row re-creates it, leaving two rows for one file.
    //
    // TWO files are dropped so the window opens: the first purge deletes its
    // row, then the SECOND purge runs slowly (the mock's second removal
    // waits), and the 500ms debounced save fires in between — reading the
    // documents state that still carries the first row.
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
      {
        id: 'survivor-2',
        fileName: 'other.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    // Drop both files in one batch.
    const fileA = new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' });
    const fileB = new File(['y'.repeat(100)], 'other.txt', { type: 'text/plain' });
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', {
        value: [fileA, fileB],
        writable: false,
        configurable: true,
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => {
      expect(mockEmbeddingService.encodeBatch).toHaveBeenCalled();
    });

    // Let the debounced save window (500ms) elapse so every armed save has
    // fired.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });

    // Neither superseded id may be carried by a save that lands after its
    // own delete.
    for (const id of ['survivor-1', 'survivor-2']) {
      const deleteIndex = eventLog.findIndex((entry) => entry === `delete:${id}`);
      expect(deleteIndex).toBeGreaterThanOrEqual(0);
      // TI-001: a save MUST have fired after the delete — otherwise this
      // assertion is vacuous (an empty tail proves nothing).
      const laterSaves = eventLog.slice(deleteIndex + 1).filter((entry) => entry.startsWith('save:'));
      expect(laterSaves.length).toBeGreaterThan(0);
      const laterMentions = eventLog
        .slice(deleteIndex + 1)
        .filter((entry) => entry.includes(id));
      expect(laterMentions).toEqual([]);
    }

    // TI-001 (the hazardous interleaving): a save fired WHILE the purge was
    // still running — between the first document's delete and the second
    // document's delete. That save read the state that still carried the
    // superseded rows, so it is the save that had to be filtered. A save that
    // only fires after the state update proves nothing here.
    const firstDelete = eventLog.findIndex((entry) => entry === 'delete:survivor-1');
    const secondDelete = eventLog.findIndex((entry) => entry === 'delete:survivor-2');
    expect(secondDelete).toBeGreaterThan(firstDelete);
    const inWindow = eventLog.slice(firstDelete + 1, secondDelete).filter((e) => e.startsWith('save:'));
    expect(inWindow.length, 'a save fired while the purge was still running').toBeGreaterThan(0);
    expect(
      inWindow.filter((entry) => entry.includes('survivor-1')),
      'the in-purge save did not carry the superseded row'
    ).toEqual([]);

    // Let the slow second purge finish before the test ends, so its delete
    // cannot land in the NEXT test's event log.
    await waitFor(() => {
      expect(eventLog.some((entry) => entry === 'delete:survivor-2')).toBe(true);
    });

    unmount();
  });

  // RP-001: the UNMOUNT flush carries the same filter as the debounced save.
  // Unmounting while the purge is still running flushes a save that reads the
  // state which still holds the superseded rows.
  test('the unmount flush does not resurrect the superseded row', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
      {
        id: 'survivor-2',
        fileName: 'other.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const fileA = new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' });
    const fileB = new File(['y'.repeat(100)], 'other.txt', { type: 'text/plain' });
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', {
        value: [fileA, fileB],
        writable: false,
        configurable: true,
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // Unmount while the purge is still running (the second removal waits), so
    // the flush happens against the pre-purge state.
    await waitFor(() => {
      expect(eventLog.some((entry) => entry === 'delete:survivor-1')).toBe(true);
    });
    unmount();

    // The flush wrote a save — and it carried neither superseded row.
    const flushSaves = eventLog.filter((entry) => entry.startsWith('save:'));
    expect(flushSaves.length, 'the unmount flushed a save').toBeGreaterThan(0);
    expect(flushSaves.filter((entry) => entry.includes('survivor-'))).toEqual([]);

    // Let the slow purge finish so its delete cannot land in the NEXT test's
    // event log.
    await waitFor(() => {
      expect(eventLog.some((entry) => entry === 'delete:survivor-2')).toBe(true);
    });
  });

  // #402 (ST-002): the replacement signal is "the vector index holds no
  // mapping for this document". That signal is only meaningful when the
  // mapping was AUTHORITATIVELY loaded — a failed read leaves the mapping
  // empty while the snapshot may still hold the vectors, and trusting it
  // would DESTROY a healthy document.
  test('skips the duplicate when the vector mapping is not authoritative', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    // The index is READY, but its mapping read failed: empty mapping, unknown
    // vectors.
    mockVectorIndex.isMappingAuthoritative.mockReturnValue(false);

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    await dropFileExpectingSkip(container, 'dup.txt', 100);

    // Nothing was ingested and NOTHING was purged.
    expect(mockEmbeddingService.encodeBatch).not.toHaveBeenCalled();
    expect(mockVectorIndex.removeByDocId).not.toHaveBeenCalled();
    expect(mockKeywordIndex.removeByDocId).not.toHaveBeenCalled();
    expect(mockDeleteDocumentFromStore).not.toHaveBeenCalled();

    unmount();
  });

  // TF-002: the index-not-ready guard.
  test('skips the duplicate when the vector index is not ready', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    mockVectorIndex.isReady.mockReturnValue(false);

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    await dropFileExpectingSkip(container, 'dup.txt', 100);

    expect(mockEmbeddingService.encodeBatch).not.toHaveBeenCalled();
    expect(mockVectorIndex.removeByDocId).not.toHaveBeenCalled();
    expect(mockDeleteDocumentFromStore).not.toHaveBeenCalled();

    unmount();
  });

  // TF-003: an in-flight row is not a leftover shell — superseding it would
  // pull the ground out from under the running ingest. The in-flight row is
  // created by this tab's own upload (a row restored from the store is always
  // terminal), so the ingest is HELD OPEN and the duplicate is dropped only
  // after the first row is committed and visibly in flight.
  test('skips the duplicate of an in-flight row', async () => {
    // Hold the ingest open: the row stays 'uploading' for the whole test.
    let releaseIngest: (() => void) | undefined;
    mockEnsureEmbeddingServiceReady.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          releaseIngest = () => resolve(true);
        })
    );

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    const dispatch = (file: File) => {
      Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    // The first upload: its row commits and stays in flight.
    await act(async () => {
      dispatch(new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' }));
    });
    await waitFor(() => {
      expect(renderedFileNames(container).filter((n) => n.includes('dup.txt'))).toHaveLength(1);
    });

    // The duplicate, dropped while the first row is still in flight.
    await act(async () => {
      dispatch(new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' }));
    });

    await waitFor(() => {
      expect(container.textContent ?? '').toMatch(/Skipped duplicate file: dup\.txt/);
    });
    // ONE row for the file, and the in-flight row was NOT purged.
    expect(renderedFileNames(container).filter((n) => n.includes('dup.txt'))).toHaveLength(1);
    expect(mockVectorIndex.removeByDocId).not.toHaveBeenCalled();
    expect(mockKeywordIndex.removeByDocId).not.toHaveBeenCalled();
    expect(mockDeleteDocumentFromStore).not.toHaveBeenCalled();

    // Let the held ingest finish so no work of THIS test bleeds into the next
    // one (a pending upload would call the embedding mock there).
    releaseIngest?.();
    await waitFor(() => {
      expect(mockEmbeddingService.encodeBatch).toHaveBeenCalled();
    });

    unmount();
  });

  // TF-001: the fail-closed branch — a failed purge must NOT ingest the
  // replacement (that would double the corpus) and must surface the failure.
  test('does not ingest the replacement when the purge fails', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    mockVectorIndex.removeByDocId.mockImplementation(async () => {
      throw new Error('vector index removal failed');
    });

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    // The purge fails, so the replacement is NEVER ingested: dispatch and wait
    // for the failure report instead of for an embedding call.
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', {
        value: [new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' })],
        writable: false,
        configurable: true,
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // The failure is surfaced...
    await waitFor(() => {
      expect(showToastSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not replace "dup.txt"'),
        'error'
      );
    });
    // ...and the replacement was NOT ingested, and the old row survives.
    expect(mockEmbeddingService.encodeBatch).not.toHaveBeenCalled();
    expect(mockDeleteDocumentFromStore).not.toHaveBeenCalled();
    expect(renderedFileNames(container).filter((n) => n.includes('dup.txt'))).toHaveLength(1);

    unmount();
  });

  // CS-001: a partial purge must not claim "the previous copy was kept" —
  // the copies that WERE removed are gone.
  test('names the partial outcome when the second purge fails', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
      {
        id: 'survivor-2',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    mockVectorIndex.removeByDocId.mockImplementation(async (docId: string) => {
      if (docId === 'survivor-2') {
        throw new Error('vector index removal failed');
      }
    });

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    // The second purge fails, so the replacement is never ingested.
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', {
        value: [new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' })],
        writable: false,
        configurable: true,
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await waitFor(() => {
      expect(showToastSpy).toHaveBeenCalledWith(
        expect.stringContaining('Removed 1 of 2 old copies'),
        'error'
      );
    });
    // The false reassurance is gone.
    expect(showToastSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('The previous copy was kept'),
      'error'
    );
    // And no replacement was ingested beside the surviving copy.
    expect(mockEmbeddingService.encodeBatch).not.toHaveBeenCalled();
    // The store: the copy that WAS removed is gone, the copy whose purge
    // failed is still there.
    expect(mockDeleteDocumentFromStore).toHaveBeenCalledWith('survivor-1');
    expect(mockDeleteDocumentFromStore).not.toHaveBeenCalledWith('survivor-2');
    // The state: the surviving copy is still listed.
    expect(renderedFileNames(container).filter((n) => n.includes('dup.txt'))).toHaveLength(1);
    // And no success announcement: nothing was replaced.
    expect(container.textContent ?? '').not.toMatch(/Replaced \d+ previous cop/);

    unmount();
  });

  // RP-002: EVERY accepted file is reserved before the first purge await, not
  // only the replacements. In a mixed batch the new file is not in state while
  // the replacement's purge runs, so a concurrent drop of it would be accepted
  // and ingested as a second copy.
  test('a concurrent drop of a plain file in the same batch is skipped', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    // Make the purge slow so the concurrent drop lands inside its window.
    mockVectorIndex.removeByDocId.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
    });

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    const dispatch = (file: File) => {
      Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    // The BATCH: a replacement and a brand-new file in ONE drop, so the new
    // file is accepted but not yet in state while the replacement's purge
    // runs.
    await act(async () => {
      Object.defineProperty(input, 'files', {
        value: [
          new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' }),
          new File(['y'.repeat(100)], 'plain.txt', { type: 'text/plain' }),
        ],
        writable: false,
        configurable: true,
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // The purge is under way.
    await waitFor(() => {
      expect(mockVectorIndex.removeByDocId).toHaveBeenCalled();
    });

    // The concurrent drop of the plain file, while the purge still runs.
    await act(async () => {
      dispatch(new File(['y'.repeat(100)], 'plain.txt', { type: 'text/plain' }));
    });

    await waitFor(() => {
      expect(container.textContent ?? '').toMatch(/Skipped duplicate file: plain\.txt/);
    });
    // ONE row for the plain file: the concurrent drop was not ingested.
    await waitFor(() => {
      expect(renderedFileNames(container).filter((n) => n.includes('plain.txt'))).toHaveLength(1);
    });

    // Let the slow purge finish so its delete cannot land in the NEXT test's
    // event log.
    await waitFor(() => {
      expect(mockVectorIndex.removeByDocId).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
    });

    unmount();
  });

  // RP-002: the new row is not in state until every purge finished, so a
  // second drop of the same file during the purge must be SKIPPED — not
  // ingested as a second copy.
  test('two overlapping drops of the same file produce one row', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    const dispatch = (file: File) => {
      Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    // The first drop starts its purge; the second lands while it is still
    // running (the replacement row is not in state yet).
    await act(async () => {
      dispatch(new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' }));
      dispatch(new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' }));
    });

    await waitFor(() => {
      expect(mockEmbeddingService.encodeBatch).toHaveBeenCalled();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 900));
    });

    // ONE row and ONE chunk set for the file.
    expect(renderedFileNames(container).filter((n) => n.includes('dup.txt'))).toHaveLength(1);
    const chunkSets = mockEmbeddingService.encodeBatch.mock.calls.length;
    expect(chunkSets).toBe(1);
    // The second drop was reported as a duplicate, not silently dropped.
    expect(container.textContent ?? '').toMatch(/Skipped duplicate file: dup\.txt/);

    unmount();
  });

  // The closeout critic's finding: a row another tab is STILL INDEXING is
  // rendered by this tab as an "interrupted" error row. Superseding it would
  // delete the other tab's vectors, its keyword chunks and its row while that
  // tab is still ingesting - and that tab then writes its row back: two rows
  // and two chunk sets for one file.
  test('does not replace a row another tab is still indexing', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'foreign-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'uploading',
        progress: 40,
        uploadedAt: 1000,
      },
    ]);
    docIdsWithVectors.clear();

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    await dropFileExpectingSkip(container, 'dup.txt', 100);

    // The other tab's upload was not purged.
    expect(mockVectorIndex.removeByDocId).not.toHaveBeenCalled();
    expect(mockKeywordIndex.removeByDocId).not.toHaveBeenCalled();
    expect(mockDeleteDocumentFromStore).not.toHaveBeenCalled();
    expect(mockEmbeddingService.encodeBatch).not.toHaveBeenCalled();

    unmount();
  });

  // The closeout reviewer's finding: a retry can race the failed upload's
  // OWN terminal cleanup. The failed upload persists its error row at
  // terminal state; if that write lands AFTER the retry deleted the row, the
  // old and the replacement rows both survive in the store.
  test('the retry waits for the failed upload\u2019s terminal cleanup', async () => {
    // CONTROLLED race: the failed upload's terminal purge and its terminal
    // write are HELD on deferred promises that this test resolves, so the
    // interleaving is exact rather than a wall-clock window.
    let releaseRemoval: (() => void) | undefined;
    let releaseUpsert: (() => void) | undefined;
    mockVectorIndex.removeByDocId.mockImplementation(async () => {
      if (releaseRemoval === undefined) {
        // The FIRST removal is the failed upload's terminal purge: hold it.
        await new Promise<void>((resolve) => {
          releaseRemoval = resolve;
        });
      }
    });
    mockUpsertDocument.mockImplementationOnce(async (doc: { id: string }) => {
      await new Promise<void>((resolve) => {
        releaseUpsert = resolve;
      });
      eventLog.push(`upsert:${doc.id}`);
    });
    // The first upload fails (the embedding rejects); the retry succeeds.
    mockEmbeddingService.encodeBatch.mockImplementationOnce(async () => {
      throw new Error('embedding failed');
    });

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const dispatch = async () => {
      await act(async () => {
        const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
        Object.defineProperty(input, 'files', {
          value: [new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' })],
          writable: false,
          configurable: true,
        });
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    // The failing upload. Its terminal purge starts and is HELD.
    await dispatch();
    await waitFor(() => {
      expect(mockVectorIndex.removeByDocId).toHaveBeenCalled();
    });
    expect(releaseRemoval, 'the terminal purge is held').toBeDefined();

    // The retry, while the failed upload's terminal cleanup is pending.
    await dispatch();
    await act(async () => {});
    expect(
      eventLog.some((entry) => entry.startsWith('delete:')),
      'the retry did not delete the row while the terminal cleanup was pending'
    ).toBe(false);

    // Let the terminal purge finish: the failed upload reaches its terminal
    // write, which is HELD too.
    await act(async () => {
      releaseRemoval?.();
    });
    await waitFor(() => {
      expect(releaseUpsert, 'the terminal write is held').toBeDefined();
    });
    await act(async () => {});
    expect(
      eventLog.some((entry) => entry.startsWith('delete:')),
      'the retry still waits while the terminal write is pending'
    ).toBe(false);

    // Let the terminal write finish: the failed upload's run settles and the
    // retry may proceed.
    await act(async () => {
      releaseUpsert?.();
    });
    await waitFor(
      () => {
        expect(eventLog.some((entry) => entry.startsWith('delete:'))).toBe(true);
      },
      { timeout: 10000 }
    );

    // The error row's terminal write landed BEFORE its deletion: a write
    // after the delete would put the old row back.
    const deletedId = eventLog.find((entry) => entry.startsWith('delete:'))!.replace('delete:', '');
    const upsertIndex = eventLog.indexOf(`upsert:${deletedId}`);
    const deleteIndex = eventLog.indexOf(`delete:${deletedId}`);
    expect(upsertIndex, 'the failed row was persisted at terminal state').toBeGreaterThanOrEqual(0);
    expect(deleteIndex).toBeGreaterThan(upsertIndex);

    unmount();
  });

  // The closeout reviewer's finding: the replacement was announced BEFORE the
  // re-added file was indexed, so a re-add that failed to index was announced
  // as a completed replacement.
  test('does not announce a replacement whose re-add failed to index', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    // The re-add's embedding fails, so the replacement never becomes
    // searchable.
    mockEmbeddingService.encodeBatch.mockRejectedValue(new Error('embedding failed'));

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const file = new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' });
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    // The failure is surfaced...
    await waitFor(() => {
      expect(showToastSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to process "dup.txt"'),
        'error'
      );
    });
    // ...and NO replacement was announced, because nothing was re-added.
    expect(container.textContent ?? '').not.toMatch(/Replaced \d+ previous cop/);

    unmount();
  });

  // The closeout reviewer's finding: a live region only announces a CHANGE,
  // so two successive replacements carrying the SAME text would leave the
  // second one silent. Each announcement must be its own event.
  test('re-announces a second replacement with identical text', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    // The first replacement.
    await dropFile(container, 'dup.txt', 100);
    await waitFor(() => {
      expect(container.textContent ?? '').toMatch(/Replaced 1 previous copy/);
    });
    const firstNotice = container.querySelector('[role="status"]');

    // The second replacement of the same file produces the SAME text.
    await dropFile(container, 'dup.txt', 100);
    // Wait for the SECOND replacement to land (the first notice is still on
    // screen, so the text alone cannot tell the two apart).
    await waitFor(
      () => {
        expect(eventLog.filter((entry) => entry.startsWith('delete:')).length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 15000 }
    );
    await waitFor(() => {
      expect(container.textContent ?? '').toMatch(/Replaced 1 previous copy/);
    });
    const secondNotice = container.querySelector('[role="status"]');

    // The announcement is a NEW event, not the same element left in place.
    expect(secondNotice).not.toBe(firstNotice);

    unmount();
  });

  // The closeout reviewer's finding: the replacement announcement was matched
  // by FILE NAME, and the guard distinguishes files by name AND size - so a
  // batch may hold two files with the same name and different sizes, and only
  // one of them may have replaced a row.
  test('announces only the file that replaced a row in a same-name batch', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    // The batch: two files with the SAME name and different sizes. Only the
    // 100-byte one matches the surviving row.
    await act(async () => {
      const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
      Object.defineProperty(input, 'files', {
        value: [
          new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' }),
          new File(['y'.repeat(200)], 'dup.txt', { type: 'text/plain' }),
        ],
        writable: false,
        configurable: true,
      });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await waitFor(() => {
      expect(container.textContent ?? '').toMatch(/Replaced 1 previous copy/);
    });
    // Exactly ONE announcement: the 200-byte file replaced nothing.
    const announcements = (container.textContent ?? '').match(/Replaced 1 previous copy/g) ?? [];
    expect(announcements).toHaveLength(1);

    unmount();
  });

  // CS-001: the same for the keyword stage - a removal that succeeded in
  // memory but whose SAVE failed has still removed the live keyword entries.
  test('names the completed keyword removal when the keyword save fails', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    // The keyword removal succeeds; the save that persists it fails.
    mockKeywordIndex.save.mockImplementationOnce(async () => {
      throw new Error('keyword save failed');
    });

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const file = new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' });
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await waitFor(() => {
      expect(showToastSpy).toHaveBeenCalledWith(expect.stringContaining('Could not replace'), 'error');
    });
    const message = showToastSpy.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes('Could not replace'))!;
    // The live keyword removal happened, and the report says so.
    expect(message).toMatch(/keyword entries were removed/);

    unmount();
  });

  // CS-001: a vector removal that succeeded in memory but whose SAVE failed
  // has still removed the document's live vector entries - the report must
  // not hide that.
  test('names the completed vector removal when the vector save fails', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    // The removal succeeds; the save that persists it fails.
    mockVectorIndex.save.mockImplementationOnce(async () => {
      throw new Error('vector save failed');
    });

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const file = new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' });
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await waitFor(() => {
      expect(showToastSpy).toHaveBeenCalledWith(expect.stringContaining('Could not replace'), 'error');
    });
    const message = showToastSpy.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes('Could not replace'))!;
    // The live removal happened, and the report says so.
    expect(message).toMatch(/vector entries were removed/);

    unmount();
  });

  // CS-001: a purge that fails at the KEYWORD stage has already removed the
  // copy's VECTOR entries. The report must say so - "the previous copy was
  // kept" would be false about half of it.
  test('names the completed vector stage when the keyword stage fails', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();
    // The keyword index cannot be made ready.
    mockKeywordIndex.isReady.mockReturnValue(false);
    mockKeywordIndex.initialize = vi.fn(async () => {
      throw new Error('keyword index unavailable');
    });

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    const file = new File(['x'.repeat(100)], 'dup.txt', { type: 'text/plain' });
    const input = document.querySelector(DOCUMENT_FILE_INPUT) as HTMLInputElement;
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], writable: false, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await waitFor(() => {
      expect(showToastSpy).toHaveBeenCalledWith(expect.stringContaining('Could not replace'), 'error');
    });
    const message = showToastSpy.mock.calls
      .map((call) => String(call[0]))
      .find((text) => text.includes('Could not replace'))!;
    // The vector stage completed, and the message says so.
    expect(message).toMatch(/vector entries were removed/);

    unmount();
  });

  // UUI-001: a replacement that removes the focused row must hand the focus
  // to the replacement row, and announce what happened.
  test('hands focus to the replacement row and announces the replacement', async () => {
    mockLoadDocuments.mockResolvedValueOnce([
      {
        id: 'survivor-1',
        fileName: 'dup.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
      {
        id: 'other-1',
        fileName: 'other.txt',
        fileSize: 100,
        fileType: '.txt',
        status: 'ready',
        progress: 100,
        uploadedAt: 1000,
        chunkCount: 12,
      },
    ]);
    docIdsWithVectors.clear();

    const { DocumentsPage } = await import('../DocumentsPage');
    const { container, unmount } = render(
      <ToastProvider>
        <DocumentsPage />
      </ToastProvider>
    );
    await waitFor(() => expect(mockLoadDocuments).toHaveBeenCalled());

    // Focus the row that the replacement is about to remove.
    const survivorRow = Array.from(container.querySelectorAll<HTMLElement>('[data-doc-id]')).find(
      (el) => el.dataset.docId === 'survivor-1'
    );
    const survivorControl = survivorRow?.querySelector<HTMLElement>('[data-doc-action="delete"]');
    expect(survivorControl).toBeDefined();
    survivorControl?.focus();
    expect(document.activeElement).toBe(survivorControl);

    await dropFile(container, 'dup.txt', 100);

    // The focus moved to the REPLACEMENT row — the NEW dup.txt row, not the
    // unrelated other.txt row and not <body>.
    await waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.getAttribute('data-doc-action')).toBe('delete');
      const activeRow = active?.closest('[data-doc-id]') as HTMLElement | null;
      expect(activeRow?.dataset.docId).not.toBe('survivor-1');
      expect(activeRow?.querySelector('.app-doc__name')?.textContent ?? '').toContain('dup.txt');
    });
    // And the replacement is announced in a live region.
    await waitFor(() => {
      expect(container.textContent ?? '').toMatch(/Replaced 1 previous copy/);
    });
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent ?? '').toMatch(/Replaced 1 previous copy/);

    unmount();
  });
});
