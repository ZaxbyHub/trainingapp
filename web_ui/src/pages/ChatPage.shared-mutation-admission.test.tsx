/**
 * ChatPage shared mutation admission regression for issue #439.
 *
 * A checkpoint save for A is held in the real profile-wide mutation sequencer.
 * After another accepted token, switching to C must admit A's terminal partial
 * into that same queue before an unrelated C-side delete. A second per-owner
 * queue delays admission until after the delete and lets epoch-changing work
 * overtake the already accepted terminal save.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ChatMessage } from '../types/chat';
import type { RAGEvent } from '../lib/rag/rag-orchestrator';

vi.mock('../lib/rag/rag-orchestrator', () => ({
  RAGOrchestrator: vi.fn().mockImplementation(function () {
    return { query: vi.fn() };
  }),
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

vi.mock('../lib/api/auth', () => ({
  getToken: vi.fn().mockReturnValue(null),
}));

import { ChatPage, CHECKPOINT_INTERVAL_MS } from './ChatPage';
import * as ragModule from '../lib/rag/rag-orchestrator';
import * as inferenceModule from '../lib/inference';
import * as llmFactoryModule from '../lib/llm/llm-factory';
import {
  __resetSaveSequencerForTests,
  sequenceConversationMutation,
} from '../lib/chat/save-sequencer';
import type { ConversationSaveScope, SaveConversation } from '../hooks/useConversations';

function makeMessage(role: 'user' | 'assistant', content: string): ChatMessage {
  return {
    id: `${role}-${content.replace(/\s+/g, '-').slice(0, 16)}`,
    role,
    content,
    timestamp: Date.now(),
  };
}

function makeDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushTokenFrames(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(40);
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  });
}

describe('ChatPage profile-wide mutation admission', () => {
  beforeEach(() => {
    __resetSaveSequencerForTests();
    vi.clearAllMocks();
    vi.mocked(llmFactoryModule.getLLMService).mockImplementation(() => ({
      initialize: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn(),
    }) as unknown as ReturnType<typeof llmFactoryModule.getLLMService>);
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
    __resetSaveSequencerForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('admits A switch terminal before a queued C-side delete while its checkpoint is held', async () => {
    vi.useFakeTimers();

    const tokenTwoGate = makeDeferred();
    const tokenThreeGate = makeDeferred();
    const finishGate = makeDeferred();
    const checkpointGate = makeDeferred();
    const producerFinished = makeDeferred();

    const FIRST = 'accepted-one-';
    const SECOND = 'accepted-two-';
    const TAIL = 'accepted-tail-';
    const checkpointText = `${FIRST}${SECOND}`;
    const terminalText = `${checkpointText}${TAIL}`;
    const events: string[] = [];
    const rows = new Map<string, ChatMessage[]>([
      ['A', [makeMessage('user', 'Question A')]],
      ['C', [makeMessage('user', 'Question C')]],
    ]);
    const destinationBefore = rows.get('C')!.map((message) => ({ ...message }));
    const deletedRows = new Set<string>(['unrelated-c-row']);
    let checkpointMutation: Promise<void> | undefined;
    let terminalMutation: Promise<void> | undefined;
    let deleteMutation: Promise<void> | undefined;
    let checkpointEntered = false;
    let sendTimeSaveFinished = false;
    let terminalFinished = false;
    let deleteFinished = false;
    let producerStarted = false;
    let activeId = 'A';
    const visibleByOwner = new Map<string, ChatMessage[]>([
      ['A', [makeMessage('user', 'Question A')]],
      ['C', [makeMessage('user', 'Question C')]],
    ]);

    const save: SaveConversation = (id, messages) => {
      const assistant = messages.find((message) => message.role === 'assistant');
      const assistantText = assistant?.content ?? '';
      const isCheckpoint = assistantText === checkpointText && (assistant as (ChatMessage & { interrupted?: boolean }) | undefined)?.interrupted === true;
      const isTerminal = id === 'A' && assistantText === terminalText && (assistant as (ChatMessage & { interrupted?: boolean }) | undefined)?.interrupted === true;

      const mutation = sequenceConversationMutation(async () => {
        if (isCheckpoint) {
          events.push('checkpoint-start:A');
          checkpointEntered = true;
          await checkpointGate.promise;
        }

        const label = isTerminal ? 'terminal:A' : `save:${id ?? '(create)'}`;
        events.push(label);
        if (id) rows.set(id, messages.map((message) => ({ ...message })));
        if (assistantText === '') sendTimeSaveFinished = true;
        if (isTerminal) {
          terminalFinished = true;
        }
      });

      if (isCheckpoint) checkpointMutation = mutation;
      if (isTerminal) terminalMutation = mutation;
      return mutation;
    };

    const scope: ConversationSaveScope = {
      save,
      isCurrentView: () => true,
      mutationsAreSequenced: true,
    };

    const orchestrator = { query: vi.fn() };
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () {
      return orchestrator as unknown as ragModule.RAGOrchestrator;
    });
    orchestrator.query.mockImplementation(async function* (): AsyncGenerator<RAGEvent> {
      producerStarted = true;
      try {
        yield { type: 'token', data: FIRST };
        await tokenTwoGate.promise;
        yield { type: 'token', data: SECOND };
        await tokenThreeGate.promise;
        yield { type: 'token', data: TAIL };
        await finishGate.promise;
        yield { type: 'complete', data: { answer: terminalText, sources: [], chunks: [], grounding: 'grounded' } };
      } finally {
        producerFinished.resolve();
      }
    });

    const fallbackSave = vi.fn();
    const setCurrentConversationId = vi.fn();
    let rendered: ReturnType<typeof render> | undefined;

    function Harness() {
      return (
        <ChatPage
          messages={visibleByOwner.get(activeId)!}
          onMessagesChange={(update) => {
            const current = visibleByOwner.get(activeId) ?? [];
            visibleByOwner.set(activeId, typeof update === 'function' ? update(current) : update);
          }}
          onSaveConversation={fallbackSave}
          captureConversationSaveScope={() => scope}
          currentConversationId={activeId}
          setCurrentConversationId={setCurrentConversationId}
          onNewChat={() => undefined}
          onOpenSettings={() => undefined}
        />
      );
    }

    try {
      rendered = render(<Harness />);
      await act(async () => {
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Question A' } });
        fireEvent.click(screen.getByRole('button', { name: /send message/i }));
        for (let i = 0; i < 40 && !sendTimeSaveFinished; i += 1) await Promise.resolve();
      });
      expect(sendTimeSaveFinished, 'the send-time save must settle before token admission').toBe(true);
      await flushTokenFrames();
      expect(
        visibleByOwner.get('A')?.some((message) => message.role === 'assistant' && message.content === FIRST),
        'the first browser token must be accepted before advancing to the checkpoint boundary',
      ).toBe(true);

      // The producer is parked. Advancing wall-clock time alone does not save;
      // the next accepted token triggers a checkpoint inside the real ChatPage.
      await act(async () => {
        vi.advanceTimersByTime(CHECKPOINT_INTERVAL_MS + 100);
        tokenTwoGate.resolve();
        for (let i = 0; i < 12; i += 1) await Promise.resolve();
      });
      await flushTokenFrames();
      for (let i = 0; i < 40 && !checkpointEntered; i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(10);
          for (let j = 0; j < 8; j += 1) await Promise.resolve();
        });
      }
      expect(checkpointEntered, 'the streamed partial must enter the shared mutation queue as a checkpoint').toBe(true);

      // This accepted byte arrives after the checkpoint has occupied the global
      // queue. Switching now terminalizes A with the longer partial.
      await act(async () => {
        tokenThreeGate.resolve();
        for (let i = 0; i < 12; i += 1) await Promise.resolve();
      });
      await flushTokenFrames();
      expect(
        visibleByOwner.get('A')?.some((message) => message.role === 'assistant' && message.content === terminalText),
        'the tail token must be accepted before switching owners',
      ).toBe(true);

      await act(async () => {
        activeId = 'C';
        rendered!.rerender(<Harness />);
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });

      deleteMutation = sequenceConversationMutation(async () => {
        events.push('delete:C/unrelated-row');
        deletedRows.delete('unrelated-c-row');
        deleteFinished = true;
      });

      // Release the parked checkpoint. Under the shared admission contract,
      // A's terminal is already ahead of the delete in the queue. With a second
      // per-owner renderer queue, the delete overtakes terminal admission.
      checkpointGate.resolve();
      for (let i = 0; i < 100 && (!deleteFinished || !terminalFinished); i += 1) {
        await act(async () => {
          vi.advanceTimersByTime(10);
          for (let j = 0; j < 8; j += 1) await Promise.resolve();
        });
      }
      expect(terminalFinished, 'A terminal save must eventually settle after the checkpoint is released').toBe(true);
      expect(deleteFinished, 'the queued C-side delete must eventually settle').toBe(true);

      const terminalIndex = events.indexOf('terminal:A');
      const deleteIndex = events.indexOf('delete:C/unrelated-row');
      expect(terminalIndex, `missing A terminal save; events: ${events.join(', ')}`).toBeGreaterThanOrEqual(0);
      expect(deleteIndex, `missing C-side delete; events: ${events.join(', ')}`).toBeGreaterThanOrEqual(0);
      expect(terminalIndex, `A terminal must be admitted before the C-side delete; events: ${events.join(', ')}`).toBeLessThan(deleteIndex);
      expect(rows.get('A')?.find((message) => message.role === 'assistant')?.content).toBe(terminalText);
      expect(rows.get('C')).toEqual(destinationBefore);
      expect(visibleByOwner.get('C')).toEqual(destinationBefore);
      expect(deletedRows.has('unrelated-c-row')).toBe(false);
    } finally {
      tokenTwoGate.resolve();
      tokenThreeGate.resolve();
      finishGate.resolve();
      checkpointGate.resolve();
      rendered?.unmount();

      // Let the browser producer and any terminal save finish before resetting
      // the module-scope queue, even when an assertion above fails.
      await act(async () => {
        vi.advanceTimersByTime(100);
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      });
      await Promise.allSettled([checkpointMutation, terminalMutation, deleteMutation].filter(Boolean) as Promise<void>[]);
      await sequenceConversationMutation(() => undefined);
      if (producerStarted) await producerFinished.promise;
    }
  }, 15_000);
});
