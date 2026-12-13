/** #407 C11: the shell keeps repair failures visible on Chat and Documents. */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../../App';

const state = vi.hoisted(() => ({
  repair: { status: 'failed', progress: 0, message: null as string | null, error: 'Could not initialize embedding service', work: null },
  currentRoute: 'chat',
}));

vi.mock('../../hooks/useConversations', () => ({
  useConversations: () => ({
    conversations: [],
    currentConversationId: undefined,
    currentMessages: [],
    setCurrentMessages: vi.fn(),
    setCurrentConversationId: vi.fn(),
    selectConversation: vi.fn(),
    newChat: vi.fn(),
    saveMessages: vi.fn(),
    removeConversation: vi.fn(),
    renameConversation: vi.fn(),
    hasMore: false,
    loadMore: vi.fn(),
    persistenceError: null,
    clearPersistenceError: vi.fn(),
    searchQuery: '',
    setSearchQuery: vi.fn(),
    searchResults: null,
    searchTruncated: false,
    isSearching: false,
    isInitialized: true,
    historyReady: true,
  }),
}));
vi.mock('./user-doc-reembed', () => ({
  getUserDocReembedState: () => state.repair,
  subscribeUserDocReembed: (listener: (repair: typeof state.repair) => void) => {
    listener(state.repair);
    return () => undefined;
  },
  retryUserDocReembed: vi.fn(),
}));
vi.mock('../../hooks/useServiceInitialization', () => ({
  useServiceInitialization: () => ({
    isInitialized: true,
    initError: null,
    currentStep: 'Ready',
    servicesReady: { embeddings: true, vectorIndex: true, keywordIndex: true, modelCached: true, webgpuAvailable: false },
  }),
}));
vi.mock('../../lib/inference/InferenceModeContext', () => ({
  InferenceModeProvider: ({ children }: { children: React.ReactNode }) => children,
  useInferenceMode: () => ({
    mode: 'browser-local',
    browserEngine: 'wllama',
    ragPreset: 'balanced',
    isModelReady: true,
    isServerConnected: true,
    modelLoadingProgress: 100,
    serverUrl: '',
    setModelLoadingProgress: vi.fn(),
    setMode: vi.fn(),
    setBrowserEngine: vi.fn(),
    setRagPreset: vi.fn(),
    setServerUrl: vi.fn(),
    checkServerConnectivity: vi.fn(),
    setModelReady: vi.fn(),
    modeError: null,
  }),
}));
vi.mock('../../lib/llm/llm-factory', () => ({
  getLLMService: () => ({
    initialize: vi.fn(async () => undefined),
    generate: async function* () { yield 'ok'; },
    generateComplete: async () => 'ok',
    isReady: () => true,
    getModelInfo: () => null,
    getInferenceMode: () => 'wasm',
    interrupt: vi.fn(),
  }),
  disposeBrowserEngine: vi.fn(),
  getPreferredBrowserEngine: () => 'wllama',
}));
vi.mock('../../lib/rag/rag-orchestrator', () => ({
  RAGOrchestrator: vi.fn().mockImplementation(function () { return ({
    query: async function* () {
      yield { type: 'complete', data: { answer: 'Assistant reply', sources: [], chunks: [] } };
    },
  }); }),
}));
vi.mock('../../components/StreamingIndicator', () => ({ StreamingIndicator: () => null }));
vi.mock('../../components/InferenceModeToggle', () => ({ InferenceModeToggle: () => null }));
vi.mock('../../lib/streaming', () => ({
  TokenStreamManager: vi.fn().mockImplementation(function () { return ({
    onToken: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    pushToken: vi.fn(),
    complete: vi.fn(),
    error: vi.fn(),
    cancel: vi.fn(),
    dispose: vi.fn(),
  }); }),
}));
vi.mock('../../pages/DocumentsPage', () => ({ DocumentsPage: () => <div data-testid="documents-page-marker">Documents Page</div> }));
vi.mock('../../layouts/AppLayout', () => ({
  AppLayout: ({ children, currentPage, onNavigate }: { children: React.ReactNode; currentPage: string; onNavigate: (page: string) => void }) => {
    state.currentRoute = currentPage;
    return <div><button onClick={() => onNavigate('documents')}>Documents</button><main>{children}</main></div>;
  },
}));
vi.mock('../../pages/SettingsPage', () => ({ SettingsPage: () => <div>Settings Page</div> }));

beforeEach(() => {
  state.repair = { status: 'failed', progress: 0, message: null, error: 'Could not initialize embedding service', work: null };
  state.currentRoute = 'chat';
});
afterEach(() => cleanup());

describe('#407 user-document repair route surface', () => {
  it('keeps repair failure visible in the shell while remaining on Chat and on Documents route', async () => {
    render(<App />);
    const failure = screen.getByText(/User document search repair failed/);
    expect(failure).toHaveTextContent('Could not initialize embedding service');
    expect(failure.closest('.ui-banner')).toHaveClass('app-notice');
    expect(failure.closest('[role="status"]')).toBeTruthy();
    expect(state.currentRoute).toBe('chat');
    const documents = await screen.findByRole('button', { name: 'Documents' });
    fireEvent.click(documents);
    await waitFor(() => expect(state.currentRoute).toBe('documents'));
    expect(await screen.findByTestId('documents-page-marker')).toBeInTheDocument();
    expect(screen.getByText(/User document search repair failed/)).toBeInTheDocument();
  });
});
