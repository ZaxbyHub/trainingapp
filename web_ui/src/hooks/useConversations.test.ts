/**
 * Tests for useConversations hook
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { CONVERSATION_SEARCH_DEBOUNCE_MS, useConversations } from './useConversations';
import type { ChatMessage } from '../types/chat';

// Mock the conversations database module
vi.mock('../db/conversations', () => ({
  listConversations: vi.fn(),
  getConversation: vi.fn(),
  createConversation: vi.fn(),
  updateConversation: vi.fn(),
  deleteConversation: vi.fn(),
  countConversations: vi.fn(),
  searchConversations: vi.fn(),
}));

import * as conversationsDb from '../db/conversations';
import * as conversationProtocol from '../db/conv-protocol';

const mockListConversations = conversationsDb.listConversations as ReturnType<typeof vi.fn>;
const mockGetConversation = conversationsDb.getConversation as ReturnType<typeof vi.fn>;
const mockCreateConversation = conversationsDb.createConversation as ReturnType<typeof vi.fn>;
const mockUpdateConversation = conversationsDb.updateConversation as ReturnType<typeof vi.fn>;
const mockDeleteConversation = conversationsDb.deleteConversation as ReturnType<typeof vi.fn>;
const mockCountConversations = conversationsDb.countConversations as ReturnType<typeof vi.fn>;
const mockSearchConversations = conversationsDb.searchConversations as ReturnType<typeof vi.fn>;

// Helper to create mock conversation
const createMockConversation = (overrides: Partial<{
  id: string;
  title: string;
  messages: ChatMessage[];
  updatedAt: number;
}> = {}) => ({
  id: 'conv-1',
  title: 'Test Conversation',
  messages: [] as ChatMessage[],
  createdAt: Date.now() - 86400000,
  updatedAt: Date.now(),
  mode: 'server' as const,
  modelUsed: 'test-model',
  ...overrides,
});

describe('useConversations', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default mock implementations
    mockListConversations.mockResolvedValue([]);
    mockGetConversation.mockResolvedValue(undefined);
    // Epoch-gated mutations (issue #34 item 6p) resolve true = "applied".
    mockCreateConversation.mockResolvedValue(true);
    mockUpdateConversation.mockResolvedValue(true);
    mockDeleteConversation.mockResolvedValue(true);
    mockCountConversations.mockResolvedValue(0);
    mockSearchConversations.mockResolvedValue({ matches: [], truncated: false });
  });

  afterEach(() => {
    // Clean up any pending timers or state
  });

  describe('Initial Load', () => {
    it('calls listConversations on mount', async () => {
      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(mockListConversations).toHaveBeenCalled();
      });
    });

    it('populates conversations list from listConversations', async () => {
      const mockConvs = [
        createMockConversation({ id: 'conv-1', title: 'First', updatedAt: Date.now() - 1000 }),
        createMockConversation({ id: 'conv-2', title: 'Second', updatedAt: Date.now() - 2000 }),
      ];

      // Hook calls listConversations twice on mount:
      // 1. refreshConversations -> listConversations(0, 50)
      // 2. listConversations(0, 1) for restoring last conversation
      mockListConversations
        .mockResolvedValueOnce(mockConvs)  // first call for refreshConversations
        .mockResolvedValueOnce(mockConvs); // second call for getting last conversation
      mockCountConversations.mockResolvedValueOnce(2);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(2);
      });

      expect(result.current.conversations[0].title).toBe('First');
      expect(result.current.conversations[1].title).toBe('Second');
    });

    it('sets hasMore based on count when more conversations exist', async () => {
      const mockConvs = [createMockConversation({ id: 'conv-1' })];
      mockListConversations
        .mockResolvedValueOnce(mockConvs)
        .mockResolvedValueOnce(mockConvs);
      mockCountConversations.mockResolvedValueOnce(50); // More than page size of 50

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.hasMore).toBe(true);
      });
    });

    it('sets hasMore to false when all conversations loaded', async () => {
      const mockConvs = [createMockConversation({ id: 'conv-1' })];
      mockListConversations
        .mockResolvedValueOnce(mockConvs)
        .mockResolvedValueOnce(mockConvs);
      mockCountConversations.mockResolvedValueOnce(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.hasMore).toBe(false);
      });
    });

    it('restores last conversation on initial load', async () => {
      const mockConvs = [
        createMockConversation({
          id: 'conv-1',
          messages: [{ id: 'msg-1', role: 'user' as const, content: 'Hello', timestamp: Date.now() }]
        }),
      ];
      mockListConversations
        .mockResolvedValueOnce(mockConvs)  // refreshConversations
        .mockResolvedValueOnce(mockConvs); // get last conversation
      mockCountConversations.mockResolvedValueOnce(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.currentConversationId).toBe('conv-1');
      });
    });
  });

  describe('Pagination', () => {
    it('loadMore fetches next page', async () => {
      const initialConvs = [createMockConversation({ id: 'conv-1' })];
      const moreConvs = [createMockConversation({ id: 'conv-2' })];

      mockListConversations
        .mockResolvedValueOnce(initialConvs) // initial refreshConversations
        .mockResolvedValueOnce(initialConvs)  // get last conversation
        .mockResolvedValueOnce(moreConvs);    // loadMore
      mockCountConversations.mockResolvedValue(2);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      await act(async () => {
        await result.current.loadMore();
      });

      expect(mockListConversations).toHaveBeenCalledWith(1, 50); // offset 1, pageSize 50
    });

    it('loadMore appends to existing list', async () => {
      const initialConvs = [createMockConversation({ id: 'conv-1', title: 'First' })];
      const moreConvs = [createMockConversation({ id: 'conv-2', title: 'Second' })];

      mockListConversations
        .mockResolvedValueOnce(initialConvs)
        .mockResolvedValueOnce(initialConvs)
        .mockResolvedValueOnce(moreConvs);
      mockCountConversations.mockResolvedValue(2);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      await act(async () => {
        await result.current.loadMore();
      });

      expect(result.current.conversations.length).toBe(2);
      expect(result.current.conversations[0].title).toBe('First');
      expect(result.current.conversations[1].title).toBe('Second');
    });

    it('sets isLoadingMore during loadMore fetch', async () => {
      const initialConvs = [createMockConversation({ id: 'conv-1' })];
      let resolveLoadMore: () => void;
      const loadMorePromise = new Promise<void>((resolve) => { resolveLoadMore = resolve; });

      mockListConversations
        .mockResolvedValueOnce(initialConvs)
        .mockResolvedValueOnce(initialConvs)
        .mockImplementation(() => loadMorePromise);
      mockCountConversations.mockResolvedValue(2);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      act(() => {
        result.current.loadMore();
      });

      expect(result.current.isLoadingMore).toBe(true);

      await act(async () => {
        resolveLoadMore!();
      });

      expect(result.current.isLoadingMore).toBe(false);
    });

    it('sets hasMore to false when no more items returned', async () => {
      const initialConvs = [createMockConversation({ id: 'conv-1' })];
      mockListConversations
        .mockResolvedValueOnce(initialConvs)
        .mockResolvedValueOnce(initialConvs)
        .mockResolvedValueOnce([]);
      mockCountConversations.mockResolvedValue(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      await act(async () => {
        await result.current.loadMore();
      });

      expect(result.current.hasMore).toBe(false);
    });
  });

  describe('CRUD Operations', () => {
    it('reopens a recently interrupted conversation after its admitted terminal write commits', async () => {
      const { result } = renderHook(() => useConversations());
      await waitFor(() => expect(result.current.historyReady).toBe(true));
      const owner = createMockConversation({ id: 'recent-owner' });
      const partial: ChatMessage[] = [
        { id: 'partial', role: 'assistant', content: 'accepted tail', timestamp: 1, interrupted: true },
      ];
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
      mockGetConversation.mockImplementation(async () => ({ ...owner }));
      mockUpdateConversation.mockImplementationOnce(async () => {
        await writeGate;
        owner.messages = partial;
        return true;
      });
      const scope = result.current.captureConversationSaveScope();
      let write: void | Promise<void> = undefined;
      let reopen = Promise.resolve();

      try {
        act(() => { write = scope.save(owner.id, partial, 'server', 'test-model'); });
        await waitFor(() => expect(mockUpdateConversation).toHaveBeenCalledOnce());
        act(() => { reopen = result.current.selectConversation(owner.id); });
        expect(result.current.isSelectingConversation).toBe(true);
        expect(mockGetConversation).toHaveBeenCalledTimes(1);
        await act(async () => {
          releaseWrite();
          await Promise.all([write, reopen]);
        });
        expect(result.current.currentMessages).toEqual(partial);
      } finally {
        releaseWrite();
      }
    });

    it('keeps the displayed owner until a held selection resolves and rejects new admissions while it waits', async () => {
      const { result } = renderHook(() => useConversations());
      await waitFor(() => expect(result.current.historyReady).toBe(true));
      const displayed = result.current.captureConversationSaveScope();
      const incoming = createMockConversation({ id: 'incoming' });
      let finishSelection!: () => void;
      const held = new Promise<typeof incoming>((resolve) => { finishSelection = () => resolve(incoming); });
      mockGetConversation.mockReturnValueOnce(held);
      let selection!: Promise<void>;
      act(() => { selection = result.current.selectConversation('incoming'); });

      expect(result.current.isSelectingConversation).toBe(true);
      expect(displayed.isCurrentView()).toBe(true);
      expect(result.current.captureConversationSaveScope().isCurrentView()).toBe(false);

      await act(async () => {
        finishSelection();
        await selection;
      });
      expect(result.current.isSelectingConversation).toBe(false);
      expect(result.current.currentConversationId).toBe('incoming');
      expect(displayed.isCurrentView()).toBe(false);
    });

    it('selectConversation loads messages for given id', async () => {
      const mockConv = createMockConversation({
        id: 'conv-1',
        messages: [{ id: 'msg-1', role: 'user' as const, content: 'Hello', timestamp: Date.now() }]
      });
      mockGetConversation.mockResolvedValueOnce(mockConv);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.isInitialized).toBe(true);
      });
      await act(async () => {
        await result.current.selectConversation('conv-1');
      });

      expect(result.current.currentConversationId).toBe('conv-1');
      expect(result.current.currentMessages).toHaveLength(1);
    });

    it('newChat clears current state', async () => {
      const mockConvs = [createMockConversation({ id: 'conv-1' })];
      mockListConversations
        .mockResolvedValueOnce(mockConvs)
        .mockResolvedValueOnce(mockConvs);
      mockGetConversation.mockResolvedValueOnce(mockConvs[0]);
      mockCountConversations.mockResolvedValueOnce(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.currentConversationId).toBeTruthy();
      });

      await act(async () => {
        result.current.newChat();
      });

      expect(result.current.currentConversationId).toBeUndefined();
      expect(result.current.currentMessages).toEqual([]);
    });

    it('renameConversation updates title via updateConversation', async () => {
      const mockConvs = [createMockConversation({ id: 'conv-1', title: 'Old Title' })];
      mockListConversations
        .mockResolvedValueOnce(mockConvs)
        .mockResolvedValueOnce(mockConvs);
      mockCountConversations.mockResolvedValueOnce(1);

      // Mock refreshConversations after rename
      mockListConversations.mockResolvedValueOnce([
        createMockConversation({ id: 'conv-1', title: 'New Title' })
      ]);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      await act(async () => {
        await result.current.renameConversation('conv-1', 'New Title');
      });

      expect(mockUpdateConversation).toHaveBeenCalledWith('conv-1', expect.objectContaining({
        title: 'New Title',
      }), expect.anything());
    });

    it('removeConversation removes conversation from list', async () => {
      const mockConvs = [
        createMockConversation({ id: 'conv-1', title: 'To Delete' }),
        createMockConversation({ id: 'conv-2', title: 'To Keep' }),
      ];
      mockListConversations
        .mockResolvedValueOnce(mockConvs)
        .mockResolvedValueOnce(mockConvs);
      mockCountConversations.mockResolvedValueOnce(2);

      // After delete, refresh returns only conv-2
      mockListConversations.mockResolvedValueOnce([
        createMockConversation({ id: 'conv-2', title: 'To Keep' })
      ]);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(2);
      });

      await act(async () => {
        await result.current.removeConversation('conv-1');
      });

      expect(mockDeleteConversation).toHaveBeenCalledWith('conv-1', expect.anything());
      expect(result.current.conversations.length).toBe(1);
      expect(result.current.conversations[0].id).toBe('conv-2');
    });

    it('removeConversation clears current state if deleted conversation was selected', async () => {
      const mockConv = createMockConversation({ id: 'conv-1' });
      mockListConversations
        .mockResolvedValueOnce([mockConv])
        .mockResolvedValueOnce([mockConv]);
      mockGetConversation.mockResolvedValue(mockConv);
      mockCountConversations.mockResolvedValue(1);

      // After delete, refresh returns empty
      mockListConversations.mockResolvedValue([]);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.currentConversationId).toBe('conv-1');
      });

      await act(async () => {
        await result.current.removeConversation('conv-1');
      });

      expect(result.current.currentConversationId).toBeUndefined();
      expect(result.current.currentMessages).toEqual([]);
    });
  });

  describe('Error Handling', () => {
    it('listConversations failure sets persistenceError', async () => {
      mockListConversations.mockRejectedValueOnce(new Error('Database error'));

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.persistenceError).toBeTruthy();
      });

      expect(result.current.persistenceError).toBe('Failed to load conversations');
    });

    it('deleteConversation failure sets persistenceError', async () => {
      const mockConvs = [createMockConversation({ id: 'conv-1' })];
      mockListConversations.mockResolvedValue(mockConvs);
      mockCountConversations.mockResolvedValue(1);
      mockDeleteConversation.mockRejectedValueOnce(new Error('Delete failed'));

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      await act(async () => {
        await result.current.removeConversation('conv-1');
      });

      expect(result.current.persistenceError).toBe('Failed to delete conversation');
    });

    it('removeConversation resolves true on success and false when the delete throws', async () => {
      const mockConvs = [createMockConversation({ id: 'conv-1' }), createMockConversation({ id: 'conv-2' })];
      mockListConversations.mockResolvedValue(mockConvs);
      mockCountConversations.mockResolvedValue(2);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(2);
      });

      let ok: boolean | undefined;
      await act(async () => {
        ok = await result.current.removeConversation('conv-1');
      });
      expect(ok).toBe(true);

      mockDeleteConversation.mockRejectedValueOnce(new Error('Delete failed'));
      await act(async () => {
        ok = await result.current.removeConversation('conv-2');
      });
      expect(ok).toBe(false);
      expect(result.current.persistenceError).toBe('Failed to delete conversation');
    });

    it('reviewer round 2 F-a: an epoch-gate-aborted delete is a SILENT no-op (false, no banner, state kept)', async () => {
      const conv = createMockConversation({ id: 'conv-1' });
      mockListConversations
        .mockResolvedValueOnce([conv])
        .mockResolvedValueOnce([conv]);
      mockGetConversation.mockResolvedValueOnce(conv);
      mockCountConversations.mockResolvedValueOnce(1);
      // The gate aborted the write (a cross-tab clear moved the db epoch) —
      // the documented benign case, not a failure.
      mockDeleteConversation.mockResolvedValueOnce(false);

      const { result } = renderHook(() => useConversations());
      await waitFor(() => {
        expect(result.current.currentConversationId).toBe('conv-1');
      });

      let ok: boolean | undefined;
      await act(async () => {
        ok = await result.current.removeConversation('conv-1');
      });
      // Honored boolean with the split: false + NO error banner (a genuine
      // failure still banners — see the throwing tests) + the current state
      // is NOT cleared (clearing would pretend the delete landed).
      expect(ok).toBe(false);
      expect(result.current.persistenceError).toBeNull();
      expect(result.current.currentConversationId).toBe('conv-1');
      expect(result.current.conversations.length).toBe(1);
    });

    it('reviewer round 2 F-a: an epoch-gate-aborted rename is a SILENT no-op (false, no banner)', async () => {
      const conv = createMockConversation({ id: 'conv-1', title: 'Old' });
      mockListConversations.mockResolvedValue([conv]);
      mockCountConversations.mockResolvedValue(1);
      mockUpdateConversation.mockResolvedValueOnce(false);

      const { result } = renderHook(() => useConversations());
      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      let ok: boolean | undefined;
      await act(async () => {
        ok = await result.current.renameConversation('conv-1', 'New');
      });
      expect(ok).toBe(false);
      expect(result.current.persistenceError).toBeNull();
      // The list was not refreshed over the aborted rename.
      expect(result.current.conversations[0].title).toBe('Old');
    });

    it('PRR-105: a rejected (async) save surfaces the base error banner', async () => {
      const messages: ChatMessage[] = [
        { id: 'msg-1', role: 'user', content: 'Hello', timestamp: Date.now() },
      ];
      mockListConversations.mockResolvedValue([]);
      mockCreateConversation.mockRejectedValueOnce(new Error('quota exceeded'));

      const { result } = renderHook(() => useConversations());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => {
        await result.current.saveMessages(undefined, messages, 'server', 'test-model');
      });
      expect(result.current.persistenceError).toBe('Failed to save conversation');
    });

    it('clearPersistenceError clears the error', async () => {
      mockListConversations.mockRejectedValueOnce(new Error('Database error'));

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.persistenceError).toBeTruthy();
      });

      await act(() => {
        result.current.clearPersistenceError();
      });

      expect(result.current.persistenceError).toBeNull();
    });
  });

  describe('Edge Cases', () => {
    it('handles empty conversation list', async () => {
      mockListConversations.mockResolvedValue([]);
      mockCountConversations.mockResolvedValue(0);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(mockListConversations).toHaveBeenCalled();
      });

      expect(result.current.conversations).toEqual([]);
      expect(result.current.hasMore).toBe(false);
    });

    it('handles single conversation', async () => {
      const mockConvs = [createMockConversation({ id: 'conv-1' })];
      mockListConversations
        .mockResolvedValueOnce(mockConvs)
        .mockResolvedValueOnce(mockConvs);
      mockCountConversations.mockResolvedValue(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      expect(result.current.conversations[0].id).toBe('conv-1');
    });

    it('converts updatedAt to ISO string format', async () => {
      const timestamp = Date.now();
      const mockConvs = [createMockConversation({ id: 'conv-1', updatedAt: timestamp })];
      mockListConversations
        .mockResolvedValueOnce(mockConvs)
        .mockResolvedValueOnce(mockConvs);
      mockCountConversations.mockResolvedValue(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.conversations.length).toBe(1);
      });

      // The updatedAt should be an ISO string
      expect(result.current.conversations[0].updatedAt).toBe(new Date(timestamp).toISOString());
    });
  });

  describe('saveMessages', () => {
    it.each(['after', 'during'])('keeps the old owner’s proven delete epoch when navigation occurs %s the delete', async (timing) => {
      let epoch = 0;
      const readEpoch = vi.spyOn(conversationProtocol, 'readConversationEpoch').mockImplementation(async () => epoch);
      const { result } = renderHook(() => useConversations());
      await waitFor(() => expect(result.current.historyReady).toBe(true));
      const scope = result.current.captureConversationSaveScope();
      const owner = createMockConversation({ id: 'interrupted-owner' });
      const partial: ChatMessage[] = [
        { id: 'partial', role: 'assistant', content: 'accepted prefix', timestamp: 1, interrupted: true },
      ];
      mockGetConversation.mockResolvedValue(owner);
      let signalDeleteStarted!: () => void;
      const deleteStarted = new Promise<void>((resolve) => { signalDeleteStarted = resolve; });
      let commitDelete!: () => void;
      const commitGate = new Promise<void>((resolve) => { commitDelete = resolve; });
      mockDeleteConversation.mockImplementationOnce(async (_id, options) => {
        expect(options.stateEpoch).toBe(epoch);
        signalDeleteStarted();
        await commitGate;
        epoch += 1;
        options.onCommittedEpoch(epoch);
        return true;
      });

      try {
        await act(async () => {
          const deletion = result.current.removeConversation('different-conversation');
          await deleteStarted;
          let queuedSave: void | Promise<void> = undefined;
          if (timing === 'during') {
            result.current.newChat();
            queuedSave = scope.save(owner.id, partial, 'server', 'test-model');
          }
          commitDelete();
          expect(await deletion).toBe(true);
          if (timing === 'after') result.current.newChat();
          await (timing === 'during' ? queuedSave : scope.save(owner.id, partial, 'server', 'test-model'));
        });

        expect(scope.isCurrentView()).toBe(false);
        expect(mockUpdateConversation).toHaveBeenCalledWith(owner.id,
          expect.objectContaining({ messages: partial }),
          expect.objectContaining({ stateEpoch: 1 }));
      } finally {
        readEpoch.mockRestore();
      }
    });

    it('does not rebind another save from the same draft after an unknown epoch advance', async () => {
      let epoch = 0;
      const readEpoch = vi.spyOn(conversationProtocol, 'readConversationEpoch').mockImplementation(async () => epoch);
      try {
        const { result } = renderHook(() => useConversations());
        await waitFor(() => expect(result.current.historyReady).toBe(true));
        const messages: ChatMessage[] = [{ id: 'old', role: 'user', content: 'old draft', timestamp: 1 }];
        const first = result.current.captureConversationSaveScope();
        epoch = 1;

        await act(async () => {
          expect(await result.current.renameConversation('pre-clear-sidebar-entry', 'renamed')).toBe(false);
          await first.save(undefined, messages, 'server', 'test-model');
          await result.current.captureConversationSaveScope().save(undefined, messages, 'server', 'test-model');
        });

        expect(mockCreateConversation).not.toHaveBeenCalled();
        expect(mockUpdateConversation).not.toHaveBeenCalled();
        expect(result.current.persistenceError).toContain('Conversation history changed');
      } finally {
        readEpoch.mockRestore();
      }
    });

    it('returns early when messages array is empty', async () => {
      const { result } = renderHook(() => useConversations());

      await act(async () => {
        await result.current.saveMessages('conv-1', [], 'server', 'test-model');
      });

      expect(mockCreateConversation).not.toHaveBeenCalled();
      expect(mockUpdateConversation).not.toHaveBeenCalled();
    });

    it('creates a new conversation when none is selected', async () => {
      const messages: ChatMessage[] = [
        { id: 'msg-1', role: 'user', content: 'Hello world', timestamp: Date.now() },
        { id: 'msg-2', role: 'assistant', content: 'Hi there!', timestamp: Date.now() },
      ];

      // Mock refreshConversations (called after save)
      mockListConversations.mockResolvedValue([]);

      const { result } = renderHook(() => useConversations());

      await act(async () => {
        await result.current.saveMessages(undefined, messages, 'server', 'gpt-4');
      });

      expect(mockCreateConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Hello world',
          messages,
          mode: 'server',
          modelUsed: 'gpt-4',
        }),
        expect.anything()
      );
      expect(result.current.currentConversationId).toBeTruthy();
    });

    it('updates existing conversation when one is selected', async () => {
      const existingConv = createMockConversation({
        id: 'existing-conv',
        title: 'Existing',
        messages: [{ id: 'msg-1', role: 'user', content: 'Old message', timestamp: Date.now() }],
      });

      mockListConversations
        .mockResolvedValueOnce([existingConv])
        .mockResolvedValueOnce([existingConv]);
      mockGetConversation.mockResolvedValueOnce(existingConv);
      mockCountConversations.mockResolvedValueOnce(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.currentConversationId).toBe('existing-conv');
      });

      const newMessages: ChatMessage[] = [
        { id: 'msg-2', role: 'user', content: 'New message', timestamp: Date.now() },
      ];

      // Mock refresh after update
      mockListConversations.mockResolvedValue([existingConv]);

      await act(async () => {
        await result.current.saveMessages('existing-conv', newMessages, 'wllama', 'llama2');
      });

      expect(mockUpdateConversation).toHaveBeenCalledWith(
        'existing-conv',
        expect.objectContaining({
          messages: newMessages,
        }),
        expect.anything()
      );
      expect(mockCreateConversation).not.toHaveBeenCalled();
    });

    it('truncates long first user message for title', async () => {
      // 55-char string: 50 chars of 'A' followed by 'BCDE' and 'XXXXX' for clear truncation point
      // "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" = 50 A's
      // "BCDEXXXXX" = 9 chars, total = 59 chars
      const longMessage = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBBBBBBBBBBBBB';
      const messages: ChatMessage[] = [
        { id: 'msg-1', role: 'user', content: longMessage, timestamp: Date.now() },
      ];

      mockListConversations.mockResolvedValue([]);

      const { result } = renderHook(() => useConversations());

      await act(async () => {
        await result.current.saveMessages(undefined, messages, 'server', 'test-model');
      });

      // Title should be first 50 chars + '...'
      // First 50 chars are all 'A', so title = 50*A + '...'
      expect(mockCreateConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA...',
        }),
        expect.anything()
      );
    });

    it('uses fallback title when no user message', async () => {
      const messages: ChatMessage[] = [
        { id: 'msg-1', role: 'assistant', content: 'Hello, I am an assistant', timestamp: Date.now() },
      ];

      mockListConversations.mockResolvedValue([]);

      const { result } = renderHook(() => useConversations());

      await act(async () => {
        await result.current.saveMessages(undefined, messages, 'server', 'test-model');
      });

      expect(mockCreateConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'New conversation',
        }),
        expect.anything()
      );
    });

    it('sets persistenceError when save fails', async () => {
      const messages: ChatMessage[] = [
        { id: 'msg-1', role: 'user', content: 'Hello', timestamp: Date.now() },
      ];

      // Create a mock that throws synchronously when called
      mockCreateConversation.mockImplementation(() => {
        throw new Error('Database error');
      });

      const { result } = renderHook(() => useConversations());

      // Let the mount init settle first: the boot path now runs the
      // legacy-adoption/pending-clear protocol before its initial refresh
      // (issue #34 item 6p), and that refresh's success path clears
      // persistenceError — the failing save below must be the LAST word.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // Call saveMessages - it should throw and be caught. saveMessages now
      // awaits the state epoch before the write (issue #34 item 6p), so the
      // failure surfaces asynchronously.
      await act(async () => {
        await result.current.saveMessages(undefined, messages, 'server', 'test-model');
      });

      // The error should be caught and persistenceError should be set
      expect(mockCreateConversation).toHaveBeenCalled();
      expect(result.current.persistenceError).toBe('Failed to save conversation');
    });

    it('strips isStreaming before persisting (S3 regression)', async () => {
      // The transient render-only isStreaming flag must NEVER be written to
      // IndexedDB — it would leave a permanent blinking cursor after reload.
      const messages: ChatMessage[] = [
        { id: 'msg-1', role: 'user', content: 'Hello', timestamp: Date.now() },
        { id: 'msg-2', role: 'assistant', content: 'Hi!', timestamp: Date.now(), isStreaming: true },
      ];

      mockListConversations.mockResolvedValue([]);

      const { result } = renderHook(() => useConversations());

      await act(async () => {
        await result.current.saveMessages(undefined, messages, 'server', 'gpt-4');
      });

      expect(mockCreateConversation).toHaveBeenCalledTimes(1);
      const persisted = mockCreateConversation.mock.calls[0][0];
      // No persisted message may carry isStreaming.
      expect(persisted.messages.every((m: ChatMessage) => m.isStreaming === undefined)).toBe(true);
      // And the streaming assistant content is still preserved.
      expect(persisted.messages).toHaveLength(2);
      expect(persisted.messages[1].content).toBe('Hi!');
    });

    it('strips isStreaming when updating an existing conversation (S3 regression)', async () => {
      const existingConv = createMockConversation({
        id: 'existing-conv',
        title: 'Existing',
        messages: [{ id: 'msg-1', role: 'user', content: 'Old', timestamp: Date.now() }],
      });

      mockListConversations
        .mockResolvedValueOnce([existingConv])
        .mockResolvedValueOnce([existingConv]);
      mockGetConversation.mockResolvedValueOnce(existingConv);
      mockCountConversations.mockResolvedValueOnce(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.currentConversationId).toBe('existing-conv');
      });

      const newMessages: ChatMessage[] = [
        { id: 'msg-2', role: 'assistant', content: 'Streaming reply', timestamp: Date.now(), isStreaming: true },
      ];

      mockListConversations.mockResolvedValue([existingConv]);

      await act(async () => {
        await result.current.saveMessages('existing-conv', newMessages, 'server', 'gpt-4');
      });

      expect(mockUpdateConversation).toHaveBeenCalledWith(
        'existing-conv',
        expect.objectContaining({
          messages: expect.any(Array),
        }),
        expect.anything()
      );
      const persisted = mockUpdateConversation.mock.calls[0][1].messages;
      expect(persisted.every((m: ChatMessage) => m.isStreaming === undefined)).toBe(true);
    });

    it('passes the new conversation id to onCreate when creating', async () => {
      const messages: ChatMessage[] = [
        { id: 'msg-1', role: 'user', content: 'Hello', timestamp: Date.now() },
      ];

      mockListConversations.mockResolvedValue([]);

      const { result } = renderHook(() => useConversations());

      const onCreate = vi.fn();
      await act(async () => {
        await result.current.saveMessages(undefined, messages, 'server', 'gpt-4', onCreate);
      });

      expect(mockCreateConversation).toHaveBeenCalledTimes(1);
      const newId = mockCreateConversation.mock.calls[0][0].id;
      expect(onCreate).toHaveBeenCalledTimes(1);
      expect(onCreate).toHaveBeenCalledWith(newId);
    });

    it('does not call onCreate when updating an existing conversation', async () => {
      const existingConv = createMockConversation({
        id: 'existing-conv',
        title: 'Existing',
        messages: [{ id: 'msg-1', role: 'user', content: 'Old', timestamp: Date.now() }],
      });

      mockListConversations
        .mockResolvedValueOnce([existingConv])
        .mockResolvedValueOnce([existingConv]);
      mockGetConversation.mockResolvedValueOnce(existingConv);
      mockCountConversations.mockResolvedValueOnce(1);

      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(result.current.currentConversationId).toBe('existing-conv');
      });

      const newMessages: ChatMessage[] = [
        { id: 'msg-2', role: 'user', content: 'Follow up', timestamp: Date.now() },
      ];
      mockListConversations.mockResolvedValue([existingConv]);

      const onCreate = vi.fn();
      await act(async () => {
        await result.current.saveMessages('existing-conv', newMessages, 'server', 'gpt-4', onCreate);
      });

      expect(onCreate).not.toHaveBeenCalled();
      expect(mockUpdateConversation).toHaveBeenCalled();
    });

    it('saveMessages with a deleted owning id does not resurrect the conversation (C2)', async () => {
      // Issue #269 AC3 (claim 4): a stream's owning conversation was deleted
      // mid-stream, then its finalize path saves under that (now missing) id.
      // Base takes the create branch for `!conversationId || !existing` and
      // mints a fresh uuid — the deleted conversation reappears.
      const messages: ChatMessage[] = [
        { id: 'msg-1', role: 'user', content: 'Hello', timestamp: Date.now() },
        { id: 'msg-2', role: 'assistant', content: 'Partial answer', timestamp: Date.now() },
      ];
      mockListConversations.mockResolvedValue([]);
      // The owning record no longer exists. AMENDED: mockReset first —
      // vi.clearAllMocks() in beforeEach does NOT purge leaked
      // mockResolvedValueOnce queue entries from earlier tests in this file
      // (measured: getConversation('deleted-conv') resolved a stale
      // 'existing-conv' fixture), which made this save silently take the
      // UPDATE branch instead of exercising "record missing".
      mockGetConversation.mockReset();
      mockGetConversation.mockResolvedValue(undefined);

      const { result } = renderHook(() => useConversations());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      await act(async () => {
        await result.current.saveMessages('deleted-conv', messages, 'server', 'test-model');
      });

      // A defined-but-missing id must NOT create (no resurrection under a new
      // id) and has nothing to update.
      expect(
        mockCreateConversation,
        'a save under a deleted owning id must not create a conversation'
      ).not.toHaveBeenCalled();
      expect(mockUpdateConversation).not.toHaveBeenCalled();
      // AMENDED (critic required revision 4): the dropped save is surfaced, so
      // a follow-up send into a deleted conversation is not silently lost.
      expect(
        result.current.persistenceError,
        'a save under a deleted owning id must set persistenceError'
      ).not.toBeNull();

      // Sibling contract (first turn): conversationId === undefined still creates.
      await act(async () => {
        await result.current.saveMessages(undefined, messages, 'server', 'test-model');
      });
      expect(mockCreateConversation).toHaveBeenCalledTimes(1);
      expect(
        result.current.persistenceError,
        'the undefined-id (first-turn) create path must leave persistenceError null'
      ).toBeNull();
    });
  });

  describe('setCurrentConversationId', () => {
    it('exposes setCurrentConversationId as a function', async () => {
      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(mockListConversations).toHaveBeenCalled();
      });

      expect(typeof result.current.setCurrentConversationId).toBe('function');
    });

    it('sets the current conversation id (string | undefined)', async () => {
      const { result } = renderHook(() => useConversations());

      await waitFor(() => {
        expect(mockListConversations).toHaveBeenCalled();
      });

      await act(async () => {
        result.current.setCurrentConversationId('conv-42');
      });
      expect(result.current.currentConversationId).toBe('conv-42');

      await act(async () => {
        result.current.setCurrentConversationId(undefined);
      });
      expect(result.current.currentConversationId).toBeUndefined();
    });
  });

  describe('Search (Lumen phase 3: all conversations, debounced)', () => {
    const page = Array.from({ length: 50 }, (_, i) =>
      createMockConversation({ id: `conv-${i}`, title: `Recent ${i}`, updatedAt: 10_000 - i })
    );
    const old = createMockConversation({ id: 'conv-110', title: 'Quarterly budget review', updatedAt: 1 });

    async function mountWithPage() {
      mockListConversations.mockImplementation(async (offset: number, size: number) =>
        page.slice(offset, offset + size)
      );
      mockCountConversations.mockResolvedValue(120);
      const hook = renderHook(() => useConversations());
      await waitFor(() => expect(hook.result.current.conversations).toHaveLength(50));
      return hook;
    }

    it('queries the whole store, so a match beyond the loaded page is found', async () => {
      mockSearchConversations.mockResolvedValue({ matches: [old], truncated: false });
      const { result } = await mountWithPage();
      expect(result.current.conversations.some((c) => c.id === 'conv-110')).toBe(false);
      expect(result.current.searchResults).toBeNull();

      act(() => result.current.setSearchQuery('budget'));
      await waitFor(() => expect(result.current.searchResults).not.toBeNull());
      expect(mockSearchConversations).toHaveBeenCalledWith('budget', expect.objectContaining({ isCancelled: expect.any(Function) }));
      expect(result.current.searchResults?.map((c) => c.id)).toEqual(['conv-110']);
      // The paginated list is untouched: no client-side filtering of the loaded page.
      expect(result.current.conversations).toHaveLength(50);
    });

    it('removeConversation resolves true while an active search still lists the id; the re-run then drops it', async () => {
      const { result } = await mountWithPage();
      mockSearchConversations.mockResolvedValueOnce({ matches: [page[3], page[4]], truncated: false });
      act(() => result.current.setSearchQuery('recent'));
      await waitFor(() => expect(result.current.searchResults?.map((c) => c.id)).toEqual(['conv-3', 'conv-4']));

      // The delete's refresh starts a search re-run that we hold open.
      let landRerun: (v: unknown) => void = () => {};
      mockSearchConversations.mockImplementationOnce(() => new Promise((r) => { landRerun = r; }));
      mockListConversations.mockImplementation(async (offset: number, size: number) =>
        page.filter((c) => c.id !== 'conv-3').slice(offset, offset + size)
      );
      let ok: boolean | undefined;
      await act(async () => {
        ok = await result.current.removeConversation('conv-3');
      });
      expect(ok).toBe(true);
      expect(mockSearchConversations).toHaveBeenCalledTimes(2);
      expect(result.current.searchResults?.map((c) => c.id)).toContain('conv-3');

      await act(async () => landRerun({ matches: [page[4]], truncated: false }));
      expect(result.current.searchResults?.map((c) => c.id)).toEqual(['conv-4']);
    });

    it('removeConversation resolves true when a newer refresh supersedes its own; the row leaves via the newer refresh', async () => {
      const { result } = await mountWithPage();
      const without = page.filter((c) => c.id !== 'conv-3');
      // The delete's own refresh reads a stale list and is held open.
      let landStale: (v: unknown) => void = () => {};
      mockListConversations.mockImplementationOnce(() => new Promise((r) => { landStale = r; }));
      mockListConversations.mockImplementation(async (offset: number, size: number) =>
        without.slice(offset, offset + size)
      );
      let removal: Promise<boolean> = Promise.resolve(false);
      await act(async () => {
        removal = result.current.removeConversation('conv-3');
        await waitFor(() => expect(mockListConversations).toHaveBeenCalledTimes(2));
      });
      // A newer refresh bumps the generation while the delete's refresh is pending.
      await act(async () => {
        await result.current.refreshConversations();
      });
      expect(result.current.conversations.some((c) => c.id === 'conv-3')).toBe(false);
      // The stale read lands afterwards and is discarded; the delete still reports success.
      let ok: boolean | undefined;
      await act(async () => {
        landStale(page.slice(0, 50));
        ok = await removal;
      });
      expect(ok).toBe(true);
      expect(result.current.conversations.some((c) => c.id === 'conv-3')).toBe(false);
    });

    it('is debounced: rapid typing issues one query, for the final text', async () => {
      const { result } = await mountWithPage();
      act(() => result.current.setSearchQuery('b'));
      act(() => result.current.setSearchQuery('bu'));
      act(() => result.current.setSearchQuery('bud'));
      expect(mockSearchConversations).not.toHaveBeenCalled();
      await waitFor(() => expect(mockSearchConversations).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, CONVERSATION_SEARCH_DEBOUNCE_MS + 50));
      expect(mockSearchConversations).toHaveBeenCalledTimes(1);
      expect(mockSearchConversations).toHaveBeenCalledWith('bud', expect.objectContaining({ isCancelled: expect.any(Function) }));
    });

    it('no match yields an empty result list (the "No conversations match" state)', async () => {
      const { result } = await mountWithPage();
      act(() => result.current.setSearchQuery('zzz'));
      await waitFor(() => expect(result.current.searchResults).toEqual([]));
      expect(result.current.isSearching).toBe(false);
    });

    it('clearing the query drops the results immediately and stops searching', async () => {
      mockSearchConversations.mockResolvedValue({ matches: [old], truncated: true });
      const { result } = await mountWithPage();
      act(() => result.current.setSearchQuery('budget'));
      await waitFor(() => expect(result.current.searchResults).toHaveLength(1));
      expect(result.current.searchTruncated).toBe(true);
      act(() => result.current.setSearchQuery(''));
      expect(result.current.searchResults).toBeNull();
      expect(result.current.searchTruncated).toBe(false);
      await new Promise((r) => setTimeout(r, CONVERSATION_SEARCH_DEBOUNCE_MS + 50));
      expect(mockSearchConversations).toHaveBeenCalledTimes(1);
    });

    it('a slower, older query never overwrites a newer one', async () => {
      let resolveOld: (v: unknown) => void = () => {};
      mockSearchConversations
        .mockImplementationOnce(() => new Promise((r) => { resolveOld = r; }))
        .mockResolvedValueOnce({ matches: [page[3]], truncated: false });
      const { result } = await mountWithPage();
      act(() => result.current.setSearchQuery('first'));
      await waitFor(() => expect(mockSearchConversations).toHaveBeenCalledTimes(1));
      act(() => result.current.setSearchQuery('second'));
      await waitFor(() => expect(result.current.searchResults?.map((c) => c.id)).toEqual(['conv-3']));
      await act(async () => resolveOld({ matches: [old], truncated: false }));
      expect(result.current.searchResults?.map((c) => c.id)).toEqual(['conv-3']);
    });

    it('a superseded search is told to stop: its isCancelled() flips once a newer query starts', async () => {
      const tokens: Array<() => boolean> = [];
      mockSearchConversations.mockImplementation(
        (_q: string, opts?: { isCancelled?: () => boolean }) => {
          if (opts?.isCancelled) tokens.push(opts.isCancelled);
          return new Promise(() => {}); // never settles: the walk is "still running"
        }
      );
      const { result } = await mountWithPage();
      act(() => result.current.setSearchQuery('first'));
      await waitFor(() => expect(tokens).toHaveLength(1));
      expect(tokens[0]()).toBe(false);
      act(() => result.current.setSearchQuery('second'));
      await waitFor(() => expect(tokens).toHaveLength(2));
      expect(tokens[0]()).toBe(true); // the stale walk stops
      expect(tokens[1]()).toBe(false);
      act(() => result.current.setSearchQuery(''));
      expect(tokens[1]()).toBe(true); // clearing cancels the in-flight walk too
    });

    it('isSearching is true from the first keystroke (results are stale) until the query settles', async () => {
      let settle: (v: unknown) => void = () => {};
      mockSearchConversations.mockImplementation(() => new Promise((r) => { settle = r; }));
      const { result } = await mountWithPage();
      expect(result.current.isSearching).toBe(false);
      act(() => result.current.setSearchQuery('bud'));
      expect(result.current.isSearching).toBe(true); // before the debounce fires
      await waitFor(() => expect(mockSearchConversations).toHaveBeenCalledTimes(1));
      expect(result.current.isSearching).toBe(true);
      await act(async () => settle({ matches: [], truncated: false }));
      expect(result.current.isSearching).toBe(false);
    });

    it('desktop (Electron) path: same renderer store query, no backend call', async () => {
      // Chat history lives in the renderer's IndexedDB in the desktop app too;
      // the desktop backend has no conversation API. Search must not reach for one.
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      (window as unknown as { desktopApi?: unknown }).desktopApi = {};
      try {
        mockSearchConversations.mockResolvedValue({ matches: [old], truncated: false });
        const { result } = await mountWithPage();
        act(() => result.current.setSearchQuery('budget'));
        await waitFor(() => expect(result.current.searchResults?.map((c) => c.id)).toEqual(['conv-110']));
        expect(mockSearchConversations).toHaveBeenCalledWith('budget', expect.objectContaining({ isCancelled: expect.any(Function) }));
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        delete (window as unknown as { desktopApi?: unknown }).desktopApi;
        fetchSpy.mockRestore();
      }
    });

    it('a rename re-runs an active search and the NEW title appears in the results (PRR-017)', async () => {
      // A tiny live "store" the search mock reads, so the rename really changes what it finds.
      const live = new Map([[old.id, { ...old }]]);
      mockSearchConversations.mockImplementation(async (q: string) => ({
        matches: [...live.values()].filter((c) => c.title.toLowerCase().includes(q.toLowerCase())),
        truncated: false,
      }));
      mockUpdateConversation.mockImplementation(async (id: string, changes: { title?: string }) => {
        const row = live.get(id);
        if (row && changes.title) live.set(id, { ...row, title: changes.title });
        return true; // PRR-105: the rename's applied-boolean is honored
      });
      const { result } = await mountWithPage();
      act(() => result.current.setSearchQuery('budget'));
      await waitFor(() => expect(result.current.searchResults?.map((c) => c.title)).toEqual(['Quarterly budget review']));
      await act(async () => {
        await result.current.renameConversation('conv-110', 'Budget v2 (final)');
      });
      await waitFor(() => expect(result.current.searchResults?.map((c) => c.title)).toEqual(['Budget v2 (final)']));
      expect(result.current.isSearching).toBe(false);
    });

    it('a mutation during an in-flight walk does not restart it; the walk is re-run once when it finishes (PRR-011)', async () => {
      const pending: Array<(v: unknown) => void> = [];
      mockSearchConversations.mockImplementation(() => new Promise((r) => { pending.push(r); }));
      const { result } = await mountWithPage();
      act(() => result.current.setSearchQuery('budget'));
      await waitFor(() => expect(mockSearchConversations).toHaveBeenCalledTimes(1));
      await act(async () => {
        await result.current.renameConversation('conv-1', 'Renamed');
      });
      // The identical in-flight walk was neither cancelled nor restarted.
      expect(mockSearchConversations).toHaveBeenCalledTimes(1);
      const token = mockSearchConversations.mock.calls[0][1] as { isCancelled: () => boolean };
      expect(token.isCancelled()).toBe(false);
      await act(async () => pending[0]({ matches: [old], truncated: false }));
      // ...and re-run exactly once afterwards, so results reflect the rename.
      await waitFor(() => expect(mockSearchConversations).toHaveBeenCalledTimes(2));
      expect(result.current.isSearching).toBe(true);
      await act(async () => pending[1]({ matches: [], truncated: false }));
      expect(result.current.searchResults).toEqual([]);
      expect(result.current.isSearching).toBe(false);
    });

    it('a mutation while the debounce is pending runs the search now and clears the timer (no second run) (PRR-011)', async () => {
      mockSearchConversations.mockResolvedValue({ matches: [old], truncated: false });
      const { result } = await mountWithPage();
      act(() => result.current.setSearchQuery('budget'));
      expect(mockSearchConversations).not.toHaveBeenCalled(); // still debouncing
      await act(async () => {
        await result.current.renameConversation('conv-1', 'Renamed');
      });
      await waitFor(() => expect(mockSearchConversations).toHaveBeenCalledTimes(1));
      await new Promise((r) => setTimeout(r, CONVERSATION_SEARCH_DEBOUNCE_MS + 80));
      expect(mockSearchConversations).toHaveBeenCalledTimes(1);
      expect(result.current.searchResults?.map((c) => c.id)).toEqual(['conv-110']);
    });
  });

  describe('Busy cue does not flicker off between queries (review appendix, rejected-candidate 7 side note)', () => {
    it('a walk finishing while a newer query is still debouncing leaves isSearching on', async () => {
      const pending: Array<(v: unknown) => void> = [];
      mockSearchConversations.mockImplementation(() => new Promise((r) => { pending.push(r); }));
      mockListConversations.mockResolvedValue([]);
      const { result } = renderHook(() => useConversations());
      await waitFor(() => expect(mockListConversations).toHaveBeenCalled());
      act(() => result.current.setSearchQuery('bud'));
      await waitFor(() => expect(mockSearchConversations).toHaveBeenCalledTimes(1));
      act(() => result.current.setSearchQuery('budget')); // debounce pending, walk 1 still reading
      await act(async () => pending[0]({ matches: [], truncated: false }));
      expect(result.current.isSearching).toBe(true);
      await waitFor(() => expect(mockSearchConversations).toHaveBeenCalledTimes(2));
      await act(async () => pending[1]({ matches: [], truncated: false }));
      expect(result.current.isSearching).toBe(false);
    });
  });

  describe('hasMore after a de-duplicated "Load more" (round 4 LOW-3)', () => {
    it('counts only the rows actually added', async () => {
      const first = Array.from({ length: 50 }, (_, i) => createMockConversation({ id: `conv-${i}`, updatedAt: 10_000 - i }));
      // Page 2 overlaps the loaded page by 10 ids: only 40 rows are new, so 90 of 100 are loaded.
      const second = Array.from({ length: 50 }, (_, i) => createMockConversation({ id: `conv-${40 + i}`, updatedAt: 9_000 - i }));
      mockCountConversations.mockResolvedValue(100);
      mockListConversations.mockImplementation(async (offset: number) => (offset === 0 ? first : second));
      const { result } = renderHook(() => useConversations());
      await waitFor(() => expect(result.current.conversations).toHaveLength(50));
      await act(async () => {
        await result.current.loadMore();
      });
      expect(result.current.conversations).toHaveLength(90);
      expect(result.current.hasMore).toBe(true); // 90 < 100 (the raw count, 100, would say false)
    });
  });

  describe('Load more vs refresh race (PRR-005)', () => {
    it('a refresh during a pending "Load more" discards the stale page (no duplicates, no stale tail)', async () => {
      const first = Array.from({ length: 50 }, (_, i) =>
        createMockConversation({ id: `conv-${i}`, title: `Recent ${i}`, updatedAt: 10_000 - i })
      );
      const second = Array.from({ length: 50 }, (_, i) =>
        createMockConversation({ id: `conv-${50 + i}`, title: `Older ${i}`, updatedAt: 5_000 - i })
      );
      let resolveMore: (v: unknown) => void = () => {};
      let refreshedFirst = first;
      mockCountConversations.mockResolvedValue(120);
      mockListConversations.mockImplementation((offset: number) => {
        if (offset === 0) return Promise.resolve(refreshedFirst);
        return new Promise((r) => { resolveMore = r; });
      });
      const { result } = renderHook(() => useConversations());
      await waitFor(() => expect(result.current.conversations).toHaveLength(50));

      let loading: Promise<void> = Promise.resolve();
      act(() => { loading = result.current.loadMore(); });
      // While page 2 loads, a rename moves conv-60 (a page-2 row) to the top.
      refreshedFirst = [createMockConversation({ id: 'conv-60', title: 'Renamed', updatedAt: 20_000 }), ...first.slice(0, 49)];
      await act(async () => {
        await result.current.renameConversation('conv-60', 'Renamed');
      });
      await act(async () => {
        resolveMore(second);
        await loading;
      });
      const ids = result.current.conversations.map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length); // no duplicate conv-60
      expect(ids).toEqual(refreshedFirst.map((c) => c.id)); // stale tail dropped
    });
  });
});
