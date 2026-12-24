import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { resetSessionClearBusForTests } from '../lib/session/session-clear';

vi.mock('../lib/rag/rag-orchestrator', () => ({
  RAGOrchestrator: vi.fn().mockImplementation(() => ({ query: vi.fn() })),
}));

vi.mock('../lib/llm/llm-factory', () => ({
  getLLMService: vi.fn().mockImplementation(() => ({
    initialize: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn(),
  })),
  DEFAULT_BROWSER_ENGINE: 'wllama',
  disposeBrowserEngine: vi.fn(),
  getPreferredBrowserEngine: vi.fn().mockReturnValue('wllama'),
}));

vi.mock('../lib/inference', () => ({
  InferenceModeProvider: ({ children }: { children: React.ReactNode }) => children,
  useInferenceMode: vi.fn(),
}));

vi.mock('../lib/llm/readiness-gate', () => ({
  ensureReadinessGateChecked: vi.fn().mockResolvedValue(null),
  getReadinessResultSnapshot: vi.fn().mockReturnValue(null),
  resetReadinessCache: vi.fn(),
}));

vi.mock('../lib/api/auth', () => ({ getToken: vi.fn().mockReturnValue(null) }));

import { ChatPage } from './ChatPage';
import * as inferenceModule from '../lib/inference';
import * as ragModule from '../lib/rag/rag-orchestrator';

describe('ChatPage clear guard during initial save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSessionClearBusForTests();
    vi.mocked(inferenceModule.useInferenceMode).mockReturnValue({
      mode: 'browser-local',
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
      checkServerConnectivity: vi.fn(() => Promise.resolve(false)),
      setModelReady: vi.fn(),
      setModelLoadingProgress: vi.fn(),
    } as unknown as ReturnType<typeof inferenceModule.useInferenceMode>);
  });

  afterEach(() => {
    cleanup();
    resetSessionClearBusForTests();
    vi.clearAllMocks();
  });

  test('Ctrl+Shift+L cannot clear a pending turn before its first save resolves', async () => {
    let resolveSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { resolveSave = resolve; });
    const scope = {
      save: vi.fn(() => saveGate),
      isCurrentView: () => true,
      mutationsAreSequenced: true as const,
    };
    const orchestrator = {
      query: vi.fn(async function* () {
        yield {
          type: 'complete',
          data: { answer: 'done', sources: [], chunks: [], grounding: 'grounded' },
        };
      }),
    };
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(
      () => orchestrator as unknown as ragModule.RAGOrchestrator,
    );
    const onNewChat = vi.fn();
    render(
      <ChatPage
        messages={[{ id: 'u1', role: 'user', content: 'hello', timestamp: 1 }]}
        onMessagesChange={() => undefined}
        onSaveConversation={vi.fn()}
        captureConversationSaveScope={() => scope}
        currentConversationId={undefined}
        setCurrentConversationId={vi.fn()}
        onNewChat={onNewChat}
        onOpenSettings={() => undefined}
      />,
    );
    const textarea = screen.getByRole('textbox');
    const sendButton = screen.getByRole('button', { name: /send message/i });

    try {
      await act(async () => {
        fireEvent.change(textarea, { target: { value: 'pending-clear' } });
      });
      expect(sendButton).toBeEnabled();
      await act(async () => {
        fireEvent.click(sendButton);
        // Send and one press share the pre-loading render boundary. The new
        // pendingTurnRef guard must prevent the first press arming confirmation.
        fireEvent.keyDown(document.body, { key: 'L', ctrlKey: true, shiftKey: true });
      });
      const clearButton = screen.getByRole('button', { name: /clear chat|confirm clear\?/i });
      expect(clearButton.getAttribute('data-state')).toBe('idle');
      expect(onNewChat).not.toHaveBeenCalled();
    } finally {
      resolveSave();
      await act(async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
    }
  });
});
