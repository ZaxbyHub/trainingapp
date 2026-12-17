/** Issue #412 AC4: desktop trust and browser parity acceptance checks. */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

import * as inferenceModule from '../../lib/inference';
import * as ragModule from '../../lib/rag/rag-orchestrator';
import * as streamingModule from '../../lib/streaming';
import { DesktopSessionProvider, type DesktopSession } from '../../lib/desktop-session';
import type { ApiClient } from '../../lib/api';
import type { DesktopApiBridge } from '../../types/desktop';
import { installDesktopBridgeStub, removeDesktopBridgeStub } from '../../test/desktop-bridge-stub';
import { ChatPage } from '../ChatPage';
import { DocumentsPage } from '../DocumentsPage';
import { SettingsPage } from '../SettingsPage';
import { SourceCitation } from '../../components/SourceCitation';
import { ToastProvider } from '../../components/ToastProvider';

const controls = vi.hoisted(() => ({
  startSSEStream: vi.fn(),
  onToken: vi.fn(),
  onDone: vi.fn(),
  onError: vi.fn(),
  pushToken: vi.fn(),
  complete: vi.fn(),
  error: vi.fn(),
  cancel: vi.fn(),
  dispose: vi.fn(),
  ragQuery: vi.fn(),
}));

vi.mock('../../lib/inference', () => ({
  InferenceModeProvider: ({ children }: { children: React.ReactNode }) => children,
  useInferenceMode: vi.fn(),
}));
vi.mock('../../lib/rag/rag-orchestrator', () => ({
  RAGOrchestrator: vi.fn().mockImplementation(function () {
    return { query: controls.ragQuery };
  }),
}));
vi.mock('../../lib/streaming', () => ({
  TokenStreamManager: vi.fn().mockImplementation(function () {
    return controls;
  }),
}));
vi.mock('../../lib/llm/llm-factory', () => ({
  DEFAULT_BROWSER_ENGINE: 'wllama',
  getLLMService: vi.fn(),
  disposeBrowserEngine: vi.fn(),
  getPreferredBrowserEngine: vi.fn(() => 'wllama'),
}));
vi.mock('../../lib/api/auth', () => ({
  getToken: vi.fn(() => null),
  storeToken: vi.fn(),
  clearToken: vi.fn(),
}));
vi.mock('../../lib/desktop-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/desktop-session')>()),
  fetchModelStatus: vi.fn(async () => ({
    engine: 'stub',
    profile: 'auto',
    models: { quality: { present: false }, fast: { present: false } },
  })),
}));

const profileMocks = vi.hoisted(() => ({
  getProfilePrefix: vi.fn(() => 'active-profile'),
  listRegisteredProfiles: vi.fn(() => ({ profiles: ['active-profile', 'second-profile'], healthy: true })),
  listStalePrefixes: vi.fn(async () => [] as string[]),
  deleteNamespace: vi.fn(async () => undefined),
  registerProfile: vi.fn(() => true),
  unregisterProfile: vi.fn(() => true),
  resetProfileRegistry: vi.fn(() => false),
  newProfilePrefix: vi.fn(() => 'new-profile'),
  migrateOrphanedNamespaces: vi.fn(async () => undefined),
  getStorageDbNames: vi.fn(() => ({
    documents: 'active-profile-doc-qa-documents',
    vectorMapping: 'active-profile-doc-qa-indexes',
    vector: 'active-profile-doc-qa-index',
    keyword: 'active-profile-doc-qa-keywords',
    conversations: 'active-profile-doc-qa-conversations',
    audit: 'active-profile-doc-qa-audit',
  })),
}));
vi.mock('../../lib/storage/profile', () => profileMocks);
vi.mock('../../lib/storage/document-store', () => ({
  loadDocuments: vi.fn(async () => []),
  saveDocuments: vi.fn(),
  upsertDocument: vi.fn(),
  deleteDocument: vi.fn(),
  onDocumentsRemoteChange: vi.fn(() => () => undefined),
}));
vi.mock('../../lib/storage/document-operation-lock', () => ({
  withDocumentOperation: (_id: string, work: () => Promise<unknown>) => work(),
}));
vi.mock('../../lib/search/vector-index', () => ({
  getVectorIndex: vi.fn(() => ({ isReady: () => true, initialize: vi.fn(), removeByDocId: vi.fn(), save: vi.fn() })),
}));
vi.mock('../../lib/search/keyword-index', () => ({
  getKeywordIndex: vi.fn(() => ({ isReady: () => true, initialize: vi.fn(), removeByDocId: vi.fn(), save: vi.fn() })),
}));
vi.mock('../../lib/search/user-doc-reembed', () => ({
  getUserDocReembedState: vi.fn(() => ({ status: 'idle', progress: 0, message: null, error: null, work: null })),
  retryUserDocReembed: vi.fn(async () => undefined),
  subscribeUserDocReembed: vi.fn(() => () => undefined),
}));
vi.mock('../../lib/embeddings/embedding-service', () => ({ getEmbeddingService: vi.fn() }));
vi.mock('../../lib/processing/extractor-factory', () => ({
  extractDocument: vi.fn(),
  SUPPORTED_EXTENSIONS: ['.pdf', '.txt'],
}));
vi.mock('../../lib/processing/text-chunker', () => ({ TextChunker: vi.fn() }));
vi.mock('../../hooks/useServiceInitialization', () => ({ ensureEmbeddingServiceReady: vi.fn(async () => true) }));
vi.mock('../../components/PacksPanel', () => ({ PacksPanel: () => null }));
vi.mock('../../lib/packs/pack-client', () => ({ usePackClient: () => null }));

vi.mock('../../lib/theme', () => ({
  useTheme: () => ({ theme: 'light', themePreference: 'system', setTheme: () => undefined, isDark: false }),
}));
vi.mock('../../lib/llm/model-download', () => ({
  ModelDownloadManager: vi.fn().mockImplementation(function () { return { downloadModel: vi.fn(), cancelDownload: vi.fn() }; }),
}));
vi.mock('../../lib/llm/model-readiness', () => ({
  ModelReadinessGate: vi.fn().mockImplementation(function () { return { checkModelCached: vi.fn(async () => false) }; }),
}));
vi.mock('../../lib/embeddings/memory-aware', () => ({
  getMemoryBudget: vi.fn(() => ({ availableMB: 8192, totalMB: 16384 })),
  getMemoryPressureStatus: vi.fn(() => 'normal'),
}));
vi.mock('../../lib/models/model-manifest', () => ({
  checkPackagedModels: vi.fn(async () => null),
  LLM_MODEL_DIR: 'lfm2-1.2b-rag',
}));
vi.mock('../../lib/llm/engine-capability', () => ({ detectEngineCapability: vi.fn(async () => null) }));
vi.mock('../../components/ModelDownloadProgress', () => ({ ModelDownloadProgress: () => null }));
vi.mock('../../lib/first-run', () => ({
  fetchFirstRunStatus: vi.fn(async () => null),
  resetFirstRun: vi.fn(async () => undefined),
  emitFirstRunReopen: vi.fn(),
}));
vi.mock('../SettingsStorageSection', () => ({ SettingsStorageSection: () => null }));
vi.mock('../SettingsAuditSection', () => ({ SettingsAuditSection: () => null }));

function inferenceState(mode: 'api' | 'browser-local'): ReturnType<typeof inferenceModule.useInferenceMode> {
  return {
    mode,
    browserEngine: 'wllama',
    ragPreset: 'balanced',
    isModelReady: true,
    isServerConnected: true,
    modelLoadingProgress: 0,
    modeError: null,
    serverUrl: '',
    setMode: vi.fn(),
    setBrowserEngine: vi.fn(),
    setRagPreset: vi.fn(),
    setServerUrl: vi.fn(),
    checkServerConnectivity: vi.fn(async () => true),
    setModelReady: vi.fn(),
    setModelLoadingProgress: vi.fn(),
  } as unknown as ReturnType<typeof inferenceModule.useInferenceMode>;
}

function makeSession(overrides: Record<string, unknown> = {}): DesktopSession {
  const apiClient = {
    getSettings: vi.fn(async () => ({ n_results: 4, explicit_keys: [], requested: {}, reranking_available: true })),
    getModelStatus: vi.fn(async () => ({ engine: 'stub', profile: 'auto', models: { quality: { present: false }, fast: { present: false } } })),
    listDocuments: vi.fn(async () => ({ documents: [], total: 0 })),
    uploadFile: vi.fn(async () => ({ success: true, documents: [], chunks_added: 1 })),
    uploadBatch: vi.fn(async () => ({ total_files: 0, successful: 0, failed: 0, results: [] })),
    clearDocuments: vi.fn(async () => ({ status: 'cleared' })),
    ...overrides,
  } as unknown as ApiClient;
  return {
    baseUrl: 'http://127.0.0.1:4567',
    token: 'trust-parity-token',
    mode: 'node',
    apiClient,
    sseUrl: () => 'http://127.0.0.1:4567/ask/stream',
  };
}

function withSession(session: DesktopSession | null, children: React.ReactNode) {
  return (
    <DesktopSessionProvider value={{ session, models: null, loading: false, error: null }}>
      {children}
    </DesktopSessionProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  controls.startSSEStream.mockReset();
  vi.mocked(inferenceModule.useInferenceMode).mockReturnValue(inferenceState('api'));
  profileMocks.getProfilePrefix.mockReturnValue('active-profile');
  profileMocks.listRegisteredProfiles.mockReturnValue({ profiles: ['active-profile', 'second-profile'], healthy: true });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline test stub'); }));
});

afterEach(() => {
  cleanup();
  removeDesktopBridgeStub();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('issue #412 AC4: desktop chat and citations', () => {
  it('sends the active pinned slide identity through the desktop ask stream', async () => {
    installDesktopBridgeStub();
    const pin = { slideId: 'slide-412-current', slideTitle: 'Current slide', section: 'Handoffs', packId: 'training-alpha' };
    render(withSession(makeSession(), (
      <ChatPage
        messages={[]}
        onMessagesChange={() => undefined}
        onSaveConversation={vi.fn(async () => undefined)}
        onNewChat={() => undefined}
        currentConversationId={undefined}
        setCurrentConversationId={() => undefined}
        onOpenSettings={() => undefined}
        pinnedSlide={pin}
        onDismissPinnedSlide={() => undefined}
      />
    )));

    const explain = screen.getByTestId('pinned-slide-explain');
    await act(async () => {
      fireEvent.click(explain);
      for (let i = 0; i < 30; i += 1) await Promise.resolve();
    });

    expect(controls.startSSEStream).toHaveBeenCalledTimes(1);
    const payload = controls.startSSEStream.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload.pinned_slide).toMatchObject({ slide_id: pin.slideId, pack_id: pin.packId });
    expect(ragModule.RAGOrchestrator).not.toHaveBeenCalled();
  });

  it('opens a citation with its exact excerpt and page number', () => {
    const excerpt = 'Handoff excerpt preserved verbatim: record the transfer time before leaving.';
    render(<SourceCitation citations={[{
      docId: 'sop-412',
      chunkIndex: 3,
      source: 'docs/handoff-sop.pdf',
      page: 6,
      text: excerpt,
    } as never]} />);

    const citation = screen.getByRole('button', { name: 'Source 1: handoff-sop.pdf (p. 6)' });
    expect(citation).toHaveTextContent('(p. 6)');
    fireEvent.click(citation);
    expect(screen.getByText(excerpt)).toBeInTheDocument();
  });
});

describe('issue #412 AC4: desktop document deletion and profile visibility', () => {
  it('deletes one user document through the desktop API and refreshes the list', async () => {
    installDesktopBridgeStub();
    const docId = 'C:/Users/test/Documents/handoff.pdf';
    const generation = '11111111-1111-4111-8111-111111111111';
    let listed = true;
    const listDocuments = vi.fn(async () => ({
      documents: listed ? [{ id: docId, chunk_count: 4, generation }] : [],
      total: listed ? 1 : 0,
    }));
    const deleteDocument = vi.fn(async (id: string, selectedGeneration: string) => {
      expect(id).toBe(docId);
      expect(selectedGeneration).toBe(generation);
      listed = false;
      return { status: 'deleted' };
    });
    const session = makeSession({ listDocuments, deleteDocument });
    render(withSession(session, <ToastProvider><DocumentsPage /></ToastProvider>));

    await screen.findByText(/handoff\.pdf/i);
    fireEvent.click(screen.getByLabelText('Delete handoff.pdf'));
    fireEvent.click(screen.getByLabelText('Confirm delete handoff.pdf'));

    await waitFor(() => expect(deleteDocument).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listDocuments).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/handoff\.pdf/i)).not.toBeInTheDocument();
  });

  it('shows the profile switcher in the browser and hides it in Electron', async () => {
    vi.mocked(inferenceModule.useInferenceMode).mockReturnValue(inferenceState('browser-local'));
    const browser = render(withSession(null, <SettingsPage />));
    expect(await screen.findByTestId('profile-data-section')).toBeInTheDocument();
    expect(screen.getByTestId('profile-switch-second-profile')).toBeInTheDocument();
    browser.unmount();

    installDesktopBridgeStub();
    render(withSession(makeSession(), <SettingsPage />));
    await waitFor(() => expect(screen.getByTestId('privacy-note')).toBeInTheDocument());
    expect(screen.queryByTestId('profile-data-section')).not.toBeInTheDocument();
    expect(screen.queryByTestId('profile-switch-second-profile')).not.toBeInTheDocument();
  });
});
