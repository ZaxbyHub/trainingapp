import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ChatMessage } from '../types/chat';
import type { RAGEvent } from '../lib/rag/rag-orchestrator';
import { exportAsJSON, exportAsMarkdown } from '../lib/export/conversation-export';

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

import { ChatPage } from '../pages/ChatPage';
import * as ragModule from '../lib/rag/rag-orchestrator';
import * as inferenceModule from '../lib/inference';
import * as llmFactoryModule from '../lib/llm/llm-factory';

type ChatView = {
  conversationId: string | undefined;
  messages: ChatMessage[];
};

type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
};

function makeDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeMessage(role: 'user' | 'assistant', content: string): ChatMessage {
  return {
    id: `${role}-${content.replace(/\s+/g, '-').slice(0, 24)}`,
    role,
    content,
    timestamp: Date.now(),
  };
}

function mountChat(
  initialView: ChatView,
  onSaveConversation: React.ComponentProps<typeof ChatPage>['onSaveConversation'],
  setCurrentConversationId: React.ComponentProps<typeof ChatPage>['setCurrentConversationId']
) {
  let view = initialView;

  function Harness() {
    return React.createElement(ChatPage, {
      messages: view.messages,
      onMessagesChange: (next) => {
        view = {
          ...view,
          messages: typeof next === 'function' ? next(view.messages) : next,
        };
      },
      onSaveConversation,
      currentConversationId: view.conversationId,
      setCurrentConversationId,
      onNewChat: () => undefined,
      onOpenSettings: () => undefined,
    });
  }

  const rendered = render(React.createElement(Harness));
  return {
    view: () => view,
    switchTo(next: ChatView) {
      view = next;
      rendered.rerender(React.createElement(Harness));
    },
  };
}

function configureBrowserMode(): void {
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
}

async function sendQuestion(question: string): Promise<void> {
  await act(async () => {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: question } });
    fireEvent.click(screen.getByRole('button', { name: /send message/i }));
  });
}

function savedThread(
  onSaveConversation: ReturnType<typeof vi.fn>,
  conversationId: string | undefined,
  predicate: (messages: ChatMessage[]) => boolean
): ChatMessage[] | undefined {
  const calls = onSaveConversation.mock.calls;
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const [savedConversationId, messages] = calls[index] as [string | undefined, ChatMessage[]];
    if (savedConversationId === conversationId && predicate(messages)) return messages;
  }
  return undefined;
}

function makeComplete(answer: string): RAGEvent {
  return {
    type: 'complete',
    data: { answer, sources: [], chunks: [], grounding: 'grounded' },
  };
}

describe('conversation turn ownership and terminal evidence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configureBrowserMode();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('100 delayed response pairs retain one answer per request across same-chat and New Chat paths', async () => {
    const streams: Array<{
      question: string;
      answer: string;
      prefix: string;
      gate: Deferred;
    }> = [];
    const savedCalls: Array<{ conversationId: string | undefined; messages: ChatMessage[] }> = [];
    const latestByConversation = new Map<string, ChatMessage[]>();
    const records: Array<{
      conversationId: string | undefined;
      question: string;
      answer: string;
    }> = [];
    const orchestrator = { query: vi.fn() };
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () {
      return orchestrator as unknown as ragModule.RAGOrchestrator;
    });
    orchestrator.query.mockImplementation(async function* (question: string): AsyncGenerator<RAGEvent> {
      const answer = `  ⟦${question}⟧ accepted:end\t `;
      const prefix = `  ⟦${question}⟧ accepted`;
      const gate = makeDeferred();
      streams.push({ question, answer, prefix, gate });
      yield { type: 'token', data: prefix };
      await gate.promise;
      yield { type: 'token', data: answer.slice(prefix.length) };
      yield makeComplete(answer);
    });

    const onSaveConversation = vi.fn((conversationId: string | undefined, messages: ChatMessage[]) => {
      savedCalls.push({ conversationId, messages });
      latestByConversation.set(conversationId ?? '<new-chat>', messages);
    });
    const chat = mountChat({ conversationId: 'paired-chat', messages: [] }, onSaveConversation, vi.fn());

    for (let pair = 0; pair < 100; pair += 1) {
      const pairId = String(pair).padStart(3, '0');
      const sameChatPair = pair % 2 === 0;
      const ownerId = sameChatPair ? 'paired-chat' : `owner-${pairId}`;
      const ownerMessages = latestByConversation.get(ownerId) ?? [];

      await act(async () => {
        chat.switchTo({ conversationId: ownerId, messages: ownerMessages });
      });

      for (const side of ['A', 'B'] as const) {
        const question = `PAIR-${pairId}-${side}`;
        const streamIndex = streams.length;
        if (!sameChatPair && side === 'B') {
          // A completed in its existing owner. B now starts from an empty
          // New Chat draft with the same undefined id the app uses on first
          // turn creation.
          await act(async () => {
            chat.switchTo({ conversationId: undefined, messages: [] });
          });
        }

        await sendQuestion(question);
        await waitFor(() => expect(streams).toHaveLength(streamIndex + 1));

        const stream = streams[streamIndex];
        await waitFor(() => {
          expect(chat.view().messages[chat.view().messages.length - 1]?.content).toBe(stream.prefix);
        });

        await act(async () => {
          stream.gate.resolve();
        });

        await waitFor(() => {
          const messages = chat.view().messages;
          const assistant = messages[messages.length - 1];
          expect(assistant).toMatchObject({ role: 'assistant', content: stream.answer });
          expect(assistant.isStreaming).toBeUndefined();
        });

        const targetConversationId = !sameChatPair && side === 'B' ? undefined : ownerId;
        await waitFor(() => {
          const hasOwnedAnswer = savedCalls.some((call) => {
            if (call.conversationId !== targetConversationId) return false;
            return call.messages.some(
              (message, index) =>
                message.role === 'user' &&
                message.content === question &&
                call.messages[index + 1]?.role === 'assistant' &&
                call.messages[index + 1]?.content === stream.answer
            );
          });
          expect(hasOwnedAnswer).toBe(true);
        });
        records.push({ conversationId: targetConversationId, question, answer: stream.answer });
      }
    }

    expect(records).toHaveLength(200);
    for (let pair = 0; pair < 100; pair += 1) {
      const pairId = String(pair).padStart(3, '0');
      for (const [offset, side] of ['A', 'B'].entries()) {
        const question = `PAIR-${pairId}-${side}`;
        const record = records[pair * 2 + offset];
        expect(record.question).toBe(question);
        expect(record.answer).toBe(`  ⟦${question}⟧ accepted:end\t `);
        expect(record.answer.match(/PAIR-\d{3}-[AB]/g)).toEqual([question]);
      }
    }

    const finalAnswer = records[records.length - 1].answer;
    const finalThread = latestByConversation.get('<new-chat>')!;
    expect(finalThread).toHaveLength(2);
    const markdown = exportAsMarkdown(finalThread);
    expect(markdown).toContain(finalAnswer);
  }, 90_000);

  test('100 overlapping replacement turns keep late tails out of both conversation owners', async () => {
    const query = vi.fn();
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () {
      return { query } as unknown as ragModule.RAGOrchestrator;
    });
    const saved: Array<{ owner: string | undefined; messages: ChatMessage[] }> = [];
    const adopted: Array<string | undefined> = [];
    let nextOwner: string | undefined;
    const save = vi.fn((
      owner: string | undefined,
      messages: ChatMessage[],
      _mode: unknown,
      _engine: unknown,
      onCreate?: (id: string) => unknown,
    ) => {
      saved.push({ owner: owner ?? nextOwner, messages });
      if (owner === undefined && nextOwner !== undefined) onCreate?.(nextOwner);
    });
    const chat = mountChat({ conversationId: 'pair-owner-0', messages: [] }, save, (id) => {
      adopted.push(id);
      chat.switchTo({ conversationId: id, messages: chat.view().messages });
    });

    for (let pair = 0; pair < 100; pair += 1) {
      saved.length = 0;
      adopted.length = 0;
      const oldOwner = `pair-owner-${pair}`;
      const replacementOwner = pair % 2 === 0 ? oldOwner : `replacement-owner-${pair}`;
      nextOwner = replacementOwner === oldOwner ? undefined : replacementOwner;
      const oldGate = makeDeferred();
      const replacementGate = makeDeferred();
      const oldPrefix = `OLD-${pair}-accepted-prefix`;
      const oldTail = `FOREIGN-${pair}-late-tail`;
      const replacementPrefix = `NEW-${pair}-accepted-prefix`;
      const replacementMarker = `MARKER-${pair}-complete`;
      const oldQuestion = `old question ${pair}`;
      const replacementQuestion = `replacement question ${pair}`;
      let lateTailProduced = false;

      query.mockImplementationOnce(async function* (): AsyncGenerator<RAGEvent> {
        yield { type: 'token', data: oldPrefix };
        await oldGate.promise;
        lateTailProduced = true;
        yield { type: 'token', data: oldTail };
        yield makeComplete(oldPrefix + oldTail);
      }).mockImplementationOnce(async function* (): AsyncGenerator<RAGEvent> {
        yield { type: 'token', data: replacementPrefix };
        await replacementGate.promise;
        yield { type: 'token', data: replacementMarker };
        yield makeComplete(replacementPrefix + replacementMarker);
      });

      await act(async () => {
        chat.switchTo({ conversationId: oldOwner, messages: [] });
      });
      await sendQuestion(oldQuestion);
      await waitFor(() => {
        expect(chat.view().messages[chat.view().messages.length - 1]).toMatchObject({
          role: 'assistant',
          content: oldPrefix,
          isStreaming: true,
        });
      });
      const oldAssistantId = chat.view().messages[chat.view().messages.length - 1].id;

      if (replacementOwner === oldOwner) {
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'Stop generation' }));
        });
      } else {
        await act(async () => {
          chat.switchTo({ conversationId: undefined, messages: [] });
        });
        expect(chat.view().messages).toEqual([]);
      }

      const terminalStatus = replacementOwner === oldOwner ? 'stopped' : 'interrupted';
      await waitFor(() => {
        const terminal = savedThread(save, oldOwner, (thread) =>
          thread.some((message) => message.id === oldAssistantId && message[terminalStatus] === true)
        );
        expect(terminal).toBeDefined();
        expect(terminal!.find((message) => message.id === oldAssistantId)).toMatchObject({
          content: oldPrefix,
          [terminalStatus]: true,
        });
        expect(terminal!.find((message) => message.id === oldAssistantId)?.[terminalStatus === 'stopped' ? 'interrupted' : 'stopped'])
          .toBeUndefined();
      });
      const oldTerminalWrites = saved.filter((entry) =>
        entry.owner === oldOwner &&
        entry.messages.some((message) => message.id === oldAssistantId && message[terminalStatus] === true)
      );
      expect(oldTerminalWrites).toHaveLength(1);
      if (terminalStatus === 'stopped') {
        expect(chat.view().messages.find((message) => message.id === oldAssistantId)).toMatchObject({
          content: oldPrefix,
          stopped: true,
        });
        expect(chat.view().messages.find((message) => message.id === oldAssistantId)?.interrupted).toBeUndefined();
      }

      await sendQuestion(replacementQuestion);
      await waitFor(() => {
        expect(chat.view().messages[chat.view().messages.length - 1]).toMatchObject({
          role: 'assistant',
          content: replacementPrefix,
          isStreaming: true,
        });
      });
      const replacementAssistantId = chat.view().messages[chat.view().messages.length - 1].id;
      expect(chat.view().conversationId).toBe(replacementOwner);
      expect(adopted).toEqual(terminalStatus === 'stopped' ? [] : [replacementOwner]);
      if (terminalStatus === 'interrupted') {
        const firstSavedTurn = saved.find((entry) => entry.owner === replacementOwner);
        expect(firstSavedTurn?.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
        expect(firstSavedTurn?.messages[0].content).toBe(replacementQuestion);
        expect(firstSavedTurn?.messages[1].id).toBe(replacementAssistantId);
      }

      await act(async () => {
        oldGate.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => expect(lateTailProduced).toBe(true));
      expect(chat.view().messages.some((message) => message.content.includes(oldTail))).toBe(false);
      expect(saved.flatMap((entry) => entry.messages).some((message) => message.content.includes(oldTail))).toBe(false);

      await act(async () => {
        replacementGate.resolve();
      });
      await waitFor(() => {
        const replacement = chat.view().messages.find((message) => message.id === replacementAssistantId);
        expect(replacement?.content).toBe(replacementPrefix + replacementMarker);
        expect(replacement?.isStreaming).toBeUndefined();
      });

      const markerMessages = saved.flatMap((entry) =>
        entry.messages
          .filter((message) => message.role === 'assistant' && message.content.includes(replacementMarker))
          .map((message) => ({ owner: entry.owner, message }))
      );
      expect(markerMessages).toHaveLength(1);
      expect(markerMessages[0].owner).toBe(replacementOwner);
      expect(markerMessages[0].message).toMatchObject({
        id: replacementAssistantId,
        content: replacementPrefix + replacementMarker,
      });
      expect(saved.flatMap((entry) => entry.messages).some((message) => message.content.includes(oldTail))).toBe(false);
      if (replacementOwner !== oldOwner) {
        expect(saved.filter((entry) => entry.owner === oldOwner)
          .flatMap((entry) => entry.messages)
          .some((message) => message.content.includes(replacementMarker))).toBe(false);
      }
    }
    expect(query).toHaveBeenCalledTimes(200);
  }, 90_000);

  test('Stop preserves its accepted prefix, status, and export marker after a late final chunk', async () => {
    const gate = makeDeferred();
    const partial = '⟦STOP-OWNED-PREFIX⟧';
    const answer = `${partial}⟦STOP-LATE-TAIL⟧`;
    let lateTailProduced = false;
    const orchestrator = { query: vi.fn() };
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () {
      return orchestrator as unknown as ragModule.RAGOrchestrator;
    });
    orchestrator.query.mockImplementation(async function* (): AsyncGenerator<RAGEvent> {
      yield { type: 'token', data: partial };
      await gate.promise;
      lateTailProduced = true;
      yield { type: 'token', data: '⟦STOP-LATE-TAIL⟧' };
      yield makeComplete(answer);
    });

    const onSaveConversation = vi.fn();
    const chat = mountChat(
      { conversationId: 'stop-chat', messages: [makeMessage('user', 'stop-question')] },
      onSaveConversation,
      vi.fn()
    );

    await sendQuestion('stop-question');
    await waitFor(() =>
      expect(chat.view().messages.some((message) => message.content === partial)).toBe(true)
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /stop/i }));
    });

    await waitFor(() =>
      expect(
        savedThread(onSaveConversation, 'stop-chat', (thread) =>
          thread.some((message) => message.stopped === true && message.content === partial)
        )
      ).toBeDefined()
    );
    const stopped = savedThread(onSaveConversation, 'stop-chat', (thread) =>
      thread.some((message) => message.stopped === true && message.content === partial)
    )!;
    const stoppedMessage = stopped[stopped.length - 1];
    expect(stoppedMessage).toMatchObject({ content: partial, stopped: true });

    const markdown = exportAsMarkdown(stopped);
    expect(markdown).toContain(partial);
    expect(markdown).toMatch(/response stopped/i);
    const jsonMessages = JSON.parse(exportAsJSON(stopped)).messages as Array<Record<string, unknown>>;
    expect(jsonMessages[jsonMessages.length - 1]).toMatchObject({
      content: partial,
      stopped: true,
    });

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(lateTailProduced).toBe(true));
    expect(chat.view().messages[chat.view().messages.length - 1].content).toBe(partial);
    expect(stoppedMessage.content).not.toContain('STOP-LATE-TAIL');
  });

  test('switching to New Chat keeps the interrupted partial in its owner and labels its export', async () => {
    const gate = makeDeferred();
    const partial = '⟦INTERRUPTED-OWNED-PREFIX⟧';
    let lateTailProduced = false;
    const orchestrator = { query: vi.fn() };
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () {
      return orchestrator as unknown as ragModule.RAGOrchestrator;
    });
    orchestrator.query.mockImplementation(async function* (): AsyncGenerator<RAGEvent> {
      yield { type: 'token', data: partial };
      await gate.promise;
      lateTailProduced = true;
      yield { type: 'token', data: '⟦INTERRUPTED-LATE-TAIL⟧' };
      yield makeComplete(`${partial}⟦INTERRUPTED-LATE-TAIL⟧`);
    });

    const onSaveConversation = vi.fn();
    const chat = mountChat(
      { conversationId: 'interrupted-owner', messages: [makeMessage('user', 'interrupted-question')] },
      onSaveConversation,
      vi.fn()
    );

    await sendQuestion('interrupted-question');
    await waitFor(() =>
      expect(chat.view().messages.some((message) => message.content === partial)).toBe(true)
    );

    await act(async () => {
      chat.switchTo({ conversationId: undefined, messages: [] });
    });
    await waitFor(() => {
      const saved = savedThread(onSaveConversation, 'interrupted-owner', (thread) =>
        thread.some((message) => message.interrupted === true && message.content === partial)
      );
      expect(saved).toBeDefined();
    });

    const interrupted = savedThread(onSaveConversation, 'interrupted-owner', (thread) =>
      thread.some((message) => message.interrupted === true && message.content === partial)
    )!;
    const interruptedMessage = interrupted[interrupted.length - 1];
    expect(interruptedMessage).toMatchObject({ content: partial, interrupted: true });
    const markdown = exportAsMarkdown(interrupted);
    expect(markdown).toContain(partial);
    expect(markdown).toMatch(/response was interrupted/i);
    const jsonMessages = JSON.parse(exportAsJSON(interrupted)).messages as Array<Record<string, unknown>>;
    expect(jsonMessages[jsonMessages.length - 1]).toMatchObject({
      content: partial,
      interrupted: true,
    });

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(lateTailProduced).toBe(true));
    expect(chat.view().messages).toEqual([]);
    expect(interruptedMessage.content).not.toContain('INTERRUPTED-LATE-TAIL');
  });

  test('a Stop and New Chat during first-save wait cannot start the old generation afterward', async () => {
    const saveGate = makeDeferred();
    let finishCreate: (() => void) | undefined;
    const onSaveConversation = vi.fn(
      (
        conversationId: string | undefined,
        _messages: ChatMessage[],
        _storageTag: unknown,
        _browserEngine: unknown,
        onCreate?: (newId: string) => void
      ) => {
        if (conversationId === undefined) {
          finishCreate = () => onCreate?.('created-before-cancel');
          return saveGate.promise;
        }
      }
    );
    const orchestrator = { query: vi.fn(async function* (): AsyncGenerator<RAGEvent> {
      yield makeComplete('must-not-start');
    }) };
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () {
      return orchestrator as unknown as ragModule.RAGOrchestrator;
    });

    const chat = mountChat(
      { conversationId: undefined, messages: [] },
      onSaveConversation,
      vi.fn()
    );

    await sendQuestion('cancel-during-create');
    await waitFor(() => expect(onSaveConversation).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /stop/i }));
      chat.switchTo({ conversationId: undefined, messages: [] });
    });

    await act(async () => {
      finishCreate?.();
      saveGate.resolve();
    });
    await waitFor(() => expect(saveGate.promise).resolves.toBeUndefined());
    expect(orchestrator.query).not.toHaveBeenCalled();
    expect(chat.view().messages).toEqual([]);
  });

  test('same-ID New Chat during an uncreated first save invalidates that pending turn', async () => {
    const saveGate = makeDeferred();
    const onSaveConversation = vi.fn();
    onSaveConversation
      .mockImplementationOnce(() => saveGate.promise)
      .mockImplementation(() => undefined);
    const orchestrator = { query: vi.fn(async function* (): AsyncGenerator<RAGEvent> {
      yield { type: 'token', data: '⟦STALE-CREATE-ANSWER⟧' };
      yield makeComplete('⟦STALE-CREATE-ANSWER⟧');
    }) };
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () {
      return orchestrator as unknown as ragModule.RAGOrchestrator;
    });
    const setCurrentConversationId = vi.fn();
    const chat = mountChat(
      { conversationId: undefined, messages: [] },
      onSaveConversation,
      setCurrentConversationId
    );

    await sendQuestion('pending-create-question');
    await waitFor(() => expect(onSaveConversation).toHaveBeenCalledTimes(1));

    // The parent clears its draft before a commit can expose the transient
    // user/placeholder messages. Both the old and New Chat ids are undefined,
    // so an id-only change guard cannot distinguish these views.
    await act(async () => {
      chat.switchTo({ conversationId: undefined, messages: [] });
    });
    await act(async () => {
      saveGate.resolve();
      await saveGate.promise;
      for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
    });

    expect(orchestrator.query).not.toHaveBeenCalled();
    expect(setCurrentConversationId).not.toHaveBeenCalled();
    expect(onSaveConversation).toHaveBeenCalledTimes(1);
    expect(chat.view().messages).toEqual([]);
  });
});
