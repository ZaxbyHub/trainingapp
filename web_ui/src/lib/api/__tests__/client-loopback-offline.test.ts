/** Issue 506: the desktop backend is on this computer, so it must work offline. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../client';

const OFFLINE_MESSAGE = 'Network unavailable. Please check your connection.';

describe('ApiClient while navigator.onLine is false', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('{"packs":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { onLine: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['http://127.0.0.1:51234', 'http://localhost:8000', 'http://[::1]:8000'])(
    'sends document, pack and settings requests to %s',
    async (baseUrl) => {
      const client = new ApiClient(baseUrl, 'token', 'X-Desktop-Token');
      await client.listDocuments();
      await client.uploadFile(new File(['text'], 'a.txt'));
      await client.listPacks();
      await client.getSettings();
      expect(fetchMock).toHaveBeenCalledTimes(4);
      for (const call of fetchMock.mock.calls as unknown[][]) {
        expect(String(call[0]).startsWith(baseUrl)).toBe(true);
      }
    },
  );

  it.each([
    '',
    'https://example.com',
    'http://192.168.1.20:8000',
    'http://127.0.0.1.example.com',
    'http://localhost.example.com',
  ])('still refuses requests to "%s"', async (baseUrl) => {
    await expect(new ApiClient(baseUrl, 'token').listDocuments()).rejects.toMatchObject({ detail: OFFLINE_MESSAGE });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
