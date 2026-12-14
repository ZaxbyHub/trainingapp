import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useConversations } from './useConversations';
import type { ChatMessage } from '../types/chat';

const storage = vi.hoisted(() => ({
  epoch: 11,
  profile: 'first-profile',
  rows: new Map<string, string[]>(),
}));

vi.mock('../db/conv-protocol', () => ({
  readConversationEpoch: async () => storage.epoch,
  replayPendingConversationClear: async () => ({ deferred: false }),
  maybeAutoMigrateLegacyConversations: async () => undefined,
  onConversationsCleared: () => () => {},
  clearAllConversationsInDb: async () => {
    storage.epoch += 1;
    storage.rows.clear();
    return { cleared: true };
  },
}));

vi.mock('../lib/storage/profile', () => ({
  getProfilePrefix: () => storage.profile,
}));

vi.mock('../db/conversations', () => ({
  listConversations: async () => [],
  countConversations: async () => 0,
  deleteConversation: async (
    id: string,
    options: { stateEpoch: number; onCommittedEpoch?: (epoch: number) => void },
  ) => {
    if (options.stateEpoch !== storage.epoch) return false;
    const ids = storage.rows.get(storage.profile) ?? [];
    if (ids.includes(id)) {
      storage.rows.set(storage.profile, ids.filter((rowId) => rowId !== id));
      storage.epoch += 1;
    }
    options.onCommittedEpoch?.(storage.epoch);
    return true;
  },
  createConversation: async (
    conversation: { id: string },
    options: { stateEpoch: number },
  ) => {
    if (options.stateEpoch !== storage.epoch) return false;
    const ids = storage.rows.get(storage.profile) ?? [];
    storage.rows.set(storage.profile, [...ids, conversation.id]);
    return true;
  },
}));

type Hook = ReturnType<typeof useConversations>;
type SaveScope = { save: Hook['saveMessages']; isCurrentView: () => boolean };

function capture(hook: Hook): SaveScope {
  // Exercise the original, unscoped behavior on the baseline before this API
  // exists. The assertions below still run against the actual hook.
  const scopedHook = hook as Hook & { captureConversationSaveScope?: () => SaveScope };
  return scopedHook.captureConversationSaveScope?.() ?? {
    save: hook.saveMessages,
    isCurrentView: () => true,
  };
}

const firstTurn: ChatMessage[] = [
  { id: 'user-439', role: 'user', content: 'Held first turn', timestamp: 1 },
];

async function mountReady() {
  const mounted = renderHook(() => useConversations());
  await waitFor(() => expect(mounted.result.current.historyReady).toBe(true));
  return mounted;
}

describe('captured conversation save scope', () => {
  beforeEach(() => {
    storage.epoch = 11;
    storage.profile = 'first-profile';
    storage.rows.clear();
  });

  it('epoch-bound save scope rejects a queued create released after clear', async () => {
    const { result } = await mountReady();
    const old = capture(result.current);
    const adoptOld = vi.fn();

    await act(async () => {
      await result.current.clearAllConversations();
    });
    const fresh = capture(result.current);
    await act(async () => {
      await old.save(undefined, firstTurn, 'wllama', 'fast', adoptOld);
    });

    expect(storage.rows.size, 'old epoch write must not recreate a row').toBe(0);
    expect(adoptOld).not.toHaveBeenCalled();
    expect(result.current.currentConversationId).toBeUndefined();
    expect(old.isCurrentView()).toBe(false);
    expect(fresh.isCurrentView()).toBe(true);
  });

  it('epoch-bound save scope preserves an admitted write on ordinary New Chat', async () => {
    const { result } = await mountReady();
    const old = capture(result.current);

    await act(async () => {
      result.current.newChat();
      await old.save(undefined, firstTurn, 'wllama', 'fast', () => false);
    });

    expect(storage.rows.get('first-profile')).toHaveLength(1);
    expect(result.current.currentConversationId, 'an old view must not adopt a created ID').toBeUndefined();
    expect(old.isCurrentView()).toBe(false);
  });

  it('profile-bound save scope refuses a queued write into a different profile with the same epoch', async () => {
    const { result } = await mountReady();
    const old = capture(result.current);
    const adoptOld = vi.fn();
    storage.profile = 'second-profile';

    await act(async () => {
      await old.save(undefined, firstTurn, 'wllama', 'fast', adoptOld);
    });

    expect(storage.rows.has('second-profile'), 'old profile write must not reach the new profile').toBe(false);
    expect(adoptOld).not.toHaveBeenCalled();
    expect(old.isCurrentView()).toBe(false);
  });

  it('benign deletion preserves a queued write in the unchanged view', async () => {
    storage.rows.set('first-profile', ['unrelated-conversation']);
    const { result } = await mountReady();
    const old = capture(result.current);
    const adopt = vi.fn();

    await act(async () => {
      expect(await result.current.removeConversation('unrelated-conversation')).toBe(true);
      await old.save(undefined, firstTurn, 'wllama', 'fast', adopt);
    });

    expect(storage.epoch).toBe(12);
    expect(storage.rows.get('first-profile')).toHaveLength(1);
    expect(storage.rows.get('first-profile')).not.toContain('unrelated-conversation');
    expect(adopt).toHaveBeenCalledOnce();
    expect(old.isCurrentView()).toBe(true);
  });

  it('an unknown epoch gap is not forgiven by a subsequent benign deletion', async () => {
    const { result } = await mountReady();
    const beforeGap = capture(result.current);
    storage.epoch += 1;
    storage.rows.set('first-profile', ['post-clear-conversation']);

    await act(async () => {
      // Observe the storage change before the clear notification reaches
      // this view. The later local delete cannot advance the older scope.
      await result.current.saveMessages(undefined, firstTurn, 'wllama', 'fast');
      expect(await result.current.removeConversation('post-clear-conversation')).toBe(true);
      await beforeGap.save(undefined, firstTurn, 'wllama', 'fast');
    });

    expect(storage.epoch).toBe(13);
    expect(storage.rows.get('first-profile'), 'unknown epoch gap must not promote a queued write').toEqual([]);
    expect(result.current.currentConversationId).toBeUndefined();
  });
});
