/** Desktop API sends only trusted pinned-slide identifiers, never renderer slide text. */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

// Import mocked modules to get typed mocks
import * as ragModule from '../lib/rag/rag-orchestrator';
import * as inferenceModule from '../lib/inference';
import * as streamingModule from '../lib/streaming';
import * as historyModule from '../lib/chat/history-snapshot';

// Shared mock instance to track calls (assigned fresh in beforeEach)
let mockStreamManagerInstance: {
  onToken: ReturnType<typeof vi.fn>;
  onDone: ReturnType<typeof vi.fn>;
  onError: ReturnType<typeof vi.fn>;
  pushToken: ReturnType<typeof vi.fn>;
  complete: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  cancel: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  startSSEStream: ReturnType<typeof vi.fn>;
};

// Mock modules BEFORE importing the component under test
vi.mock('../lib/rag/rag-orchestrator', () => ({
  RAGOrchestrator: vi.fn().mockImplementation(function () {
    return {
      query: vi.fn(),
    };
  }),
}));

vi.mock('../lib/inference', () => ({
  InferenceModeProvider: ({ children }: { children: React.ReactNode }) => children,
  useInferenceMode: vi.fn(),
}));

vi.mock('../lib/streaming', () => ({
  TokenStreamManager: vi.fn().mockImplementation(function () {
    return mockStreamManagerInstance;
  }),
}));

// api mode deltas: no LLM factory calls are expected, but the module is
// mocked so nothing real can load; and the auth boundary returns no token.
vi.mock('../lib/llm/llm-factory', () => ({
  DEFAULT_BROWSER_ENGINE: 'wllama',
  getLLMService: vi.fn(),
  disposeBrowserEngine: vi.fn(),
  getPreferredBrowserEngine: vi.fn(() => 'wllama'),
}));

vi.mock('../lib/api/auth', () => ({
  getToken: vi.fn(() => null),
  storeToken: vi.fn(),
  clearToken: vi.fn(),
}));

// settings-wiring-honesty (AC4): 'api' mode is the desktop app's built-in
// backend only — the send path needs a desktop session (the browser-only
// user-entered server URL branch was removed), so this suite drives the
// Electron api path through a stub session.
vi.mock('../lib/desktop-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/desktop-session')>()),
  useDesktopSession: () => ({
    session: {
      baseUrl: 'http://127.0.0.1:4567',
      token: 'test-desktop-token',
      mode: 'node',
      apiClient: {},
      sseUrl: () => 'http://127.0.0.1:4567/ask/stream',
    },
    models: null,
    loading: false,
    error: null,
  }),
  fetchModelStatus: vi.fn(async () => ({
    engine: 'stub',
    profile: 'auto',
    models: { quality: { present: false }, fast: { present: false } },
  })),
}));

import { ChatPage } from './ChatPage';

describe('api-mode pinned-slide identifiers (issue #412)', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockStreamManagerInstance = {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
      pushToken: vi.fn(),
      complete: vi.fn(),
      error: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
      startSSEStream: vi.fn(),
    };

    vi.mocked(streamingModule.TokenStreamManager).mockImplementation(function () {
      return mockStreamManagerInstance as unknown as streamingModule.TokenStreamManager;
    });

    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () { return ({ query: vi.fn() }) as unknown as ragModule.RAGOrchestrator; });

    // API-mode inference context (real timers; the api send path calls
    // startSSEStream synchronously after the awaited send-time save).
    vi.mocked(inferenceModule.useInferenceMode).mockReturnValue({
      mode: 'api',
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
      checkServerConnectivity: vi.fn(() => Promise.resolve(true)),
      setModelReady: vi.fn(),
      setModelLoadingProgress: vi.fn(),
    } as unknown as ReturnType<typeof inferenceModule.useInferenceMode>);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  /** Render ChatPage with a LIVE pin, exactly as App will. */
  const pageWithPin = (stale = false) => (
      <ChatPage
        messages={[]}
        onMessagesChange={() => {}}
        onSaveConversation={vi.fn(async () => undefined)}
        onNewChat={() => {}}
        currentConversationId={undefined}
        setCurrentConversationId={() => {}}
        onOpenSettings={() => {}}
        pinnedSlide={
          {
            slideId: '5rN4PvXJM5d',
            packId: 'pack-123',
            stale,
            slideTitle: 'Welcome',
            section: 'Intro Module',
          } as never
        }
        onDismissPinnedSlide={() => {}}
      />
    );
  const renderWithLivePin = (stale = false) => render(pageWithPin(stale));

  it('keeps the pin the user clicked while desktop settings are loading', async () => {
    let release!: (history: Awaited<ReturnType<typeof historyModule.buildDesktopHistorySnapshot>>) => void;
    const history = new Promise<Awaited<ReturnType<typeof historyModule.buildDesktopHistorySnapshot>>>(
      (resolve) => { release = resolve; },
    );
    const snapshot = vi.spyOn(historyModule, 'buildDesktopHistorySnapshot').mockReturnValueOnce(history);
    const { rerender } = renderWithLivePin();
    await act(async () => {
      fireEvent.click(screen.getByTestId('pinned-slide-explain'));
    });
    expect(snapshot).toHaveBeenCalledTimes(1);
    rerender(pageWithPin(true));
    await act(async () => { release([]); });
    expect(mockStreamManagerInstance.startSSEStream.mock.calls[0]?.[1]).toMatchObject({
      pinned_slide: { slide_id: '5rN4PvXJM5d', pack_id: 'pack-123' },
    });
  });

  it('[AC10-RED] the pinned-slide banner renders in api mode with a live pin', () => {
    renderWithLivePin();
    expect(
      screen.queryByTestId('pinned-slide-context'),
      '[AC10-RED] expected the pinned-slide banner to render in api mode while a pin is active — the banner must not be browser-local-only'
    ).not.toBeNull();
  });

  it('[AC10-RED] "Explain this step" in api mode: SSE payload carries only identifiers and no orchestrator is constructed', async () => {
    renderWithLivePin();

    const banner = screen.queryByTestId('pinned-slide-context');
    expect(
      banner,
      '[AC10-RED] expected the pinned-slide banner to render so the Explain control exists'
    ).not.toBeNull();
    const explain = banner!.querySelector('[data-testid="pinned-slide-explain"]');
    expect(
      explain,
      '[AC10-RED] expected an "Explain this step" control [data-testid="pinned-slide-explain"] on the banner'
    ).not.toBeNull();

    await act(async () => {
      fireEvent.click(explain as HTMLElement);
    });
    // Flush the awaited send-time persistence + runGeneration microtasks.
    await act(async () => {
      for (let i = 0; i < 30; i++) {
        await Promise.resolve();
      }
    });

    // The api send path reached the SSE boundary.
    expect(
      mockStreamManagerInstance.startSSEStream,
      '[AC10-RED] expected the api-mode send to reach TokenStreamManager.startSSEStream'
    ).toHaveBeenCalledTimes(1);

    // Only identifiers cross the API boundary; slide text stays in the renderer.
    const payload = mockStreamManagerInstance.startSSEStream.mock.calls[0][1] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['history', 'pinned_slide', 'question']);
    expect(payload.pinned_slide).toEqual({ slide_id: '5rN4PvXJM5d', pack_id: 'pack-123' });
    expect(JSON.stringify(payload)).not.toContain('Welcome');
    expect(JSON.stringify(payload)).not.toContain('Intro Module');

    // (3) No RAG orchestrator is ever constructed in api mode.
    expect(
      ragModule.RAGOrchestrator,
      '[AC10-RED] no RAGOrchestrator may be constructed in api mode — API mode uses the server'
    ).not.toHaveBeenCalled();
  });

  it('does not send a stale pin', async () => {
    renderWithLivePin(true);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'What happened?' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /send message/i }));
      for (let i = 0; i < 30; i++) await Promise.resolve();
    });
    expect(mockStreamManagerInstance.startSSEStream).toHaveBeenCalledTimes(1);
    const payload = mockStreamManagerInstance.startSSEStream.mock.calls[0][1] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['history', 'question']);
    expect(ragModule.RAGOrchestrator).not.toHaveBeenCalled();
  });
});
