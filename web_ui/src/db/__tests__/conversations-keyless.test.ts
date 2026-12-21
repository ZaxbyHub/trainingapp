import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROFILE_KEY, PROFILE_SECRET_KEY } from '../../lib/storage/persisted-keys';
import type { Conversation } from '../conversations';

let sequence = 0;

/** Prefixes satisfy the profile constraint ^[a-z0-9]{3,8}$. */
function nextPrefix(): string {
  sequence += 1;
  return `k${String(sequence).padStart(6, '0')}`;
}

const VALID_PROFILE_SECRET = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

function conversation(id: string, marker = 'keyless test'): Conversation {
  return {
    id,
    title: `Conversation ${id}`,
    messages: [{ id: `${id}-message`, role: 'user', content: marker, timestamp: 1 }],
    createdAt: 1,
    updatedAt: 2,
    mode: 'wllama',
    modelUsed: 'test-model',
  } as Conversation;
}

async function freshApi(prefix: string, withSecret = true) {
  localStorage.clear();
  localStorage.setItem(PROFILE_KEY, prefix);
  if (withSecret) {
    localStorage.setItem(PROFILE_SECRET_KEY, JSON.stringify({ [prefix]: VALID_PROFILE_SECRET }));
  }
  vi.resetModules();
  return import('../conversations');
}

async function rawRows(prefix: string): Promise<Array<Record<string, unknown>>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`${prefix}-doc-qa-conversations`);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('conversations')) {
        request.result.createObjectStore('conversations', { keyPath: 'id' });
      }
      if (!request.result.objectStoreNames.contains('meta')) {
        request.result.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const rows = await new Promise<unknown[]>((resolve, reject) => {
    const request = db.transaction('conversations', 'readonly').objectStore('conversations').getAll();
    request.onsuccess = () => resolve(request.result ?? []);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return rows as Array<Record<string, unknown>>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('conversation key-state preservation', () => {
  it('fails closed for a populated encrypted store after secret loss without minting or deleting', async () => {
    const prefix = nextPrefix();
    const conversations = await freshApi(prefix);
    await expect(conversations.createConversation(conversation('encrypted-target', 'TARGET-MARKER'))).resolves.toBe(true);
    await expect(conversations.createConversation(conversation('encrypted-neighbor', 'NEIGHBOR-MARKER'))).resolves.toBe(true);

    // Close the first module's singleton before resetting modules. The raw
    // IndexedDB rows remain available for the post-failure verification.
    const firstIndex = await import('../index');
    firstIndex.db.close();
    const withoutKey = await freshApi(prefix, false);
    const { ConversationDecryptError } = await import('../../lib/storage/db-crypto');

    await expect(withoutKey.countConversations()).rejects.toBeInstanceOf(ConversationDecryptError);
    await expect(withoutKey.deleteConversation('encrypted-target')).rejects.toBeInstanceOf(ConversationDecryptError);
    expect(localStorage.getItem(PROFILE_KEY)).toBe(prefix);
    expect(localStorage.getItem(PROFILE_SECRET_KEY)).toBeNull();

    const rows = await rawRows(prefix);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => typeof row.e === 'object' && row.e !== null)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('TARGET-MARKER');
    expect(JSON.stringify(rows)).not.toContain('NEIGHBOR-MARKER');
  });

  it('allows count and a missing-row delete on an empty keyless store without minting', async () => {
    const prefix = nextPrefix();
    const conversations = await freshApi(prefix, false);

    await expect(conversations.countConversations()).resolves.toBe(0);
    await expect(conversations.deleteConversation('missing-row')).resolves.toBe(true);
    expect(localStorage.getItem(PROFILE_KEY)).toBe(prefix);
    expect(localStorage.getItem(PROFILE_SECRET_KEY)).toBeNull();
    expect(await rawRows(prefix)).toEqual([]);
  });
});
