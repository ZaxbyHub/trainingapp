import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { KeywordIndex } from './keyword-index';

const h = vi.hoisted(() => ({
  subscribers: [] as Array<() => void>,
  read: null as null | (() => void),
  reads: 0,
  holdFirstRead: false,
  savedData: null as null | { entries: Array<Record<string, unknown>>; documentChunks: Record<string, string[]> },
  reset() { this.subscribers = []; this.read = null; this.reads = 0; this.holdFirstRead = false; this.savedData = null; },
}));
vi.mock('../storage/cross-tab-channel', () => ({
  createStoreChannel: () => ({
    postChange: vi.fn(),
    onRemoteChange: (callback: () => void) => {
      h.subscribers.push(callback);
      return () => { h.subscribers = h.subscribers.filter((entry) => entry !== callback); };
    },
  }),
}));
const indexFactory = vi.hoisted(() => ({
  add: vi.fn(), remove: vi.fn(), search: vi.fn(() => []),
}));
vi.mock('flexsearch', () => ({ Index: vi.fn(function () { return indexFactory; }) }));
vi.mock('../storage/profile', () => ({ getStorageDbNames: () => ({ keyword: 'keyword' }) }));
vi.mock('../storage/cross-tab', () => ({ withStoreLock: async (_key: string, run: () => Promise<void>) => run() }));

beforeEach(() => {
  h.reset();
  vi.clearAllMocks();
  (globalThis as { indexedDB?: unknown }).indexedDB = {
    open: vi.fn(() => {
      const request: Record<string, unknown> = {
        result: {
          objectStoreNames: { contains: () => true }, close: vi.fn(),
          transaction: () => ({ objectStore: () => ({
            get: () => {
              const getRequest: Record<string, unknown> = { result: h.savedData ? { entries: h.savedData.entries, documentChunks: h.savedData.documentChunks } : null };
              h.reads += 1;
              const finish = () => (getRequest.onsuccess as (() => void) | null)?.();
              if (h.holdFirstRead && h.reads === 1) h.read = finish;
              else queueMicrotask(finish);
              return getRequest;
            },
            put: vi.fn((data: { entries: Array<Record<string, unknown>>; documentChunks: Record<string, string[]> }) => {
              h.savedData = data;
              queueMicrotask(() => (request.transactionComplete as (() => void) | null)?.());
            }),
          }) }),
        },
      };
      queueMicrotask(() => (request.onsuccess as (() => void) | null)?.());
      return request;
    }),
  };
});
afterEach(() => { KeywordIndex.getInstance().dispose(); delete (globalThis as { indexedDB?: unknown }).indexedDB; });

describe('keyword boot-window reconciliation', () => {
  test('subscribes before first read and reconciles once after a boot-time remote change', async () => {
    h.holdFirstRead = true;
    const index = KeywordIndex.getInstance();
    const initializing = index.initialize();
    await vi.waitFor(() => expect(h.reads).toBe(1));
    expect(h.subscribers).toHaveLength(1);
    h.subscribers[0]();
    expect(h.reads).toBe(1);
    h.read?.();
    await initializing;
    await vi.waitFor(() => expect(h.reads).toBe(2));
    expect(h.subscribers).toHaveLength(1);
  });
});
