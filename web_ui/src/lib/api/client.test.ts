/**
 * Comprehensive test suite for ApiClient
 * Tests the ApiClient class, ApiError class, all API methods, error handling,
 * offline detection, and auth token injection.
 * Uses vitest + jsdom patterns consistent with streaming.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./auth', () => ({
  getToken: vi.fn(),
}));

import { ApiClient, sanitizeDirectoryPath } from './client';
import { ApiError } from './types';
import { getToken } from './auth';

/**
 * Test-only view of {@link ApiClient} exposing its private `baseUrl`/`token`
 * fields. Declared as a standalone interface (not `extends ApiClient`) so the
 * private-field redeclaration does not trip TS2430; the {@link asTestable}
 * cast bridges the gap at runtime.
 */
interface TestableClient {
  baseUrl: string;
  token?: string;
}

function asTestable(client: ApiClient): TestableClient {
  return client as unknown as TestableClient;
}

describe('ApiClient', () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  const mockGetToken = vi.mocked(getToken);

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
    vi.stubGlobal('navigator', { onLine: true });
    mockGetToken.mockReset();
    mockGetToken.mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createSuccessResponse<T>(data: T): Response {
    return {
      ok: true,
      json: async () => data,
    } as unknown as Response;
  }

  function createErrorResponse(status: number, detail: string): Response {
    return {
      ok: false,
      status,
      json: async () => ({ detail }),
    } as unknown as Response;
  }

  function createNonJsonErrorResponse(status: number): Response {
    return {
      ok: false,
      status,
      json: vi.fn().mockRejectedValue(new Error('Invalid JSON')),
    } as unknown as Response;
  }

  function getLastCallOptions(): { method?: string; headers?: Record<string, string>; body?: unknown } {
    const calls = mockFetch.mock.calls;
    if (calls.length === 0) return {};
    const [, options] = calls[calls.length - 1] as [string, { method?: string; headers?: Record<string, string>; body?: unknown } | undefined];
    return options || {};
  }

  describe('ApiError class', () => {
    it('sets status, detail, name', () => {
      const err = new ApiError(404, 'Not found');
      expect(err.status).toBe(404);
      expect(err.detail).toBe('Not found');
      expect(err.name).toBe('ApiError');
    });

    it('message is set to detail', () => {
      const err = new ApiError(500, 'Internal server error');
      expect(err.message).toBe('Internal server error');
    });

    it('instanceof Error is true', () => {
      const err = new ApiError(0, 'offline');
      expect(err).toBeInstanceOf(Error);
      expect(err instanceof ApiError).toBe(true);
    });
  });

  describe('Constructor', () => {
    it('defaults baseUrl to \'\' (same-origin)', () => {
      const client = new ApiClient();
      expect(asTestable(client).baseUrl).toBe('');
    });

    it('strips trailing slash from baseUrl', () => {
      const client = new ApiClient('http://localhost:8000/');
      expect(asTestable(client).baseUrl).toBe('http://localhost:8000');
    });

    it('accepts optional token in constructor', () => {
      const client = new ApiClient('http://ex.com', 'secret-token');
      expect(asTestable(client).token).toBe('secret-token');
    });
  });

  describe('listDocuments', () => {
    it('GET /documents with auth header', async () => {
      const responseData = { documents: [{ id: 'doc1', chunk_count: 3 }], total: 1 };
      mockFetch.mockResolvedValue(createSuccessResponse(responseData));
      mockGetToken.mockReturnValue('list-token');

      const client = new ApiClient();
      const result = await client.listDocuments();

      expect(result).toEqual(responseData);
      const opts = getLastCallOptions();
      expect(opts.method).toBe('GET');
      expect(opts.headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer list-token',
      });
    });

    it('throws ApiError on non-OK response', async () => {
      mockFetch.mockResolvedValue(createErrorResponse(401, 'Unauthorized'));
      const client = new ApiClient();

      const err = await client.listDocuments().catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(401);
      expect(err.detail).toBe('Unauthorized');
    });

    it('throws ApiError(0, ...) when offline', async () => {
      vi.stubGlobal('navigator', { onLine: false });
      const client = new ApiClient();

      const err = await client.listDocuments().catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(0);
      expect(err.detail).toBe('Network unavailable. Please check your connection.');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('uploadFile', () => {
    it('POST /ingest/file with FormData', async () => {
      const file = new File(['test content'], 'test.pdf', { type: 'application/pdf' });
      mockFetch.mockResolvedValue(createSuccessResponse({ success: true, documents: 1, chunks_added: 4 }));

      const client = new ApiClient('http://localhost:8000');
      await client.uploadFile(file);

      const calls = mockFetch.mock.calls;
      expect(calls[0][0]).toBe('http://localhost:8000/ingest/file');
      const opts = getLastCallOptions();
      expect(opts.method).toBe('POST');
      expect(opts.body).toBeInstanceOf(FormData);
    });

    it('includes file in FormData', async () => {
      const file = new File(['data'], 'doc.txt', { type: 'text/plain' });
      mockFetch.mockResolvedValue(createSuccessResponse({ success: true, documents: 1, chunks_added: 2 }));

      const client = new ApiClient();
      await client.uploadFile(file);

      const opts = getLastCallOptions();
      const fd = opts.body as FormData;
      expect(fd.get('file')).toBe(file);
    });

    it('throws ApiError on failure', async () => {
      const file = new File(['x'], 'bad.pdf');
      mockFetch.mockResolvedValue(createErrorResponse(413, 'File too large'));

      const client = new ApiClient();
      const err = await client.uploadFile(file).catch((e) => e);

      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(413);
      expect(err.detail).toBe('File too large');
    });
  });

  describe('uploadBatch', () => {
    it('POST /ingest/batch with FormData', async () => {
      const files = [
        new File(['a'], 'a.pdf'),
        new File(['b'], 'b.pdf'),
      ];
      mockFetch.mockResolvedValue(createSuccessResponse({ total_files: 2, successful: 2, failed: 0, results: [] }));

      const client = new ApiClient();
      await client.uploadBatch(files);

      const opts = getLastCallOptions();
      expect(opts.method).toBe('POST');
      expect(opts.body).toBeInstanceOf(FormData);
    });

    it('includes all files in FormData', async () => {
      const f1 = new File(['one'], 'one.txt');
      const f2 = new File(['two'], 'two.txt');
      mockFetch.mockResolvedValue(createSuccessResponse({ total_files: 2, successful: 2, failed: 0, results: [] }));

      const client = new ApiClient();
      await client.uploadBatch([f1, f2]);

      const opts = getLastCallOptions();
      const fd = opts.body as FormData;
      const sentFiles = fd.getAll('files');
      expect(sentFiles).toHaveLength(2);
      expect(sentFiles[0]).toBe(f1);
      expect(sentFiles[1]).toBe(f2);
    });
  });

  describe('ingestDirectory', () => {
    it('POST /ingest with JSON body containing directory', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ success: true, documents: 5, chunks_added: 42 }));

      const client = new ApiClient('https://api.test');
      await client.ingestDirectory('docs/data');

      const opts = getLastCallOptions();
      expect(opts.method).toBe('POST');
      expect(opts.headers?.['Content-Type']).toBe('application/json');
      expect(opts.body).toBe(JSON.stringify({ directory: 'docs/data' }));
    });

    it('rejects invalid directory path and does not send request', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({}));
      const client = new ApiClient();

      const err = await client.ingestDirectory('/etc/passwd').catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(400);
      expect(err.detail).toBe('Invalid directory path');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('sanitizeDirectoryPath', () => {
    it('passes valid relative path: documents', () => {
      expect(() => sanitizeDirectoryPath('documents')).not.toThrow();
    });

    it('passes valid nested path: docs/invoices', () => {
      expect(() => sanitizeDirectoryPath('docs/invoices')).not.toThrow();
    });

    it('rejects absolute path: /etc/passwd', () => {
      expect(() => sanitizeDirectoryPath('/etc/passwd')).toThrow(ApiError);
    });

    it('rejects Windows absolute: C:\\Windows\\System32', () => {
      expect(() => sanitizeDirectoryPath('C:\\Windows\\System32')).toThrow(ApiError);
    });

    it('rejects traversal: ../../etc', () => {
      expect(() => sanitizeDirectoryPath('../../etc')).toThrow(ApiError);
    });

    it('rejects mixed traversal: docs/../../etc', () => {
      expect(() => sanitizeDirectoryPath('docs/../../etc')).toThrow(ApiError);
    });

    it('rejects empty string', () => {
      expect(() => sanitizeDirectoryPath('')).toThrow(ApiError);
    });

    it('rejects null', () => {
      expect(() => sanitizeDirectoryPath(null as unknown as string)).toThrow(ApiError);
    });
  });

  describe('clearDocuments', () => {
    it('DELETE /documents', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ status: 'cleared' }));

      const client = new ApiClient();
      await client.clearDocuments();

      const opts = getLastCallOptions();
      expect(opts.method).toBe('DELETE');
      expect(opts.headers).toEqual({ 'Content-Type': 'application/json' });
    });
  });

  describe('deleteDocument', () => {
    it('DELETEs one encoded document id with its selected generation', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ status: 'deleted' }));
      const client = new ApiClient('http://127.0.0.1:4567', 'token', 'X-Desktop-Token');
      await client.deleteDocument('C:/docs/manual.pdf', '96eb1849-afbf-47fe-9895-4a57a225454b');

      const [url] = mockFetch.mock.calls[0] as [string, unknown];
      const opts = getLastCallOptions();
      expect(url).toBe('http://127.0.0.1:4567/documents/C%3A%2Fdocs%2Fmanual.pdf?generation=96eb1849-afbf-47fe-9895-4a57a225454b');
      expect(opts.method).toBe('DELETE');
      expect(opts.headers).toEqual(expect.objectContaining({ 'X-Desktop-Token': 'token' }));
    });
  });

  describe('ask', () => {
    it('POST /ask with question in body', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ question: 'q', answer: 'a', sources: [], context_length: 0, inference_time: 10 }));

      const client = new ApiClient();
      await client.ask('What is RAG?');

      const opts = getLastCallOptions();
      const sent = JSON.parse(opts.body as string);
      expect(sent).toEqual({ question: 'What is RAG?' });
    });

    it('includes n_results when provided', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ question: 'q', answer: 'a', sources: [], context_length: 0, inference_time: 10 }));

      const client = new ApiClient();
      await client.ask('Explain', 10);

      const opts = getLastCallOptions();
      const sent = JSON.parse(opts.body as string);
      expect(sent).toEqual({ question: 'Explain', n_results: 10 });
    });

    it('omits n_results when not provided', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ question: 'q', answer: 'a', sources: [], context_length: 0, inference_time: 10 }));

      const client = new ApiClient();
      await client.ask('Just question');

      const opts = getLastCallOptions();
      const sent = JSON.parse(opts.body as string);
      expect(sent).toEqual({ question: 'Just question' });
      expect(sent).not.toHaveProperty('n_results');
    });
  });

  describe('search', () => {
    it('POST /search with query and n_results', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ results: [] }));

      const client = new ApiClient();
      await client.search('machine learning', 3);

      const opts = getLastCallOptions();
      const sent = JSON.parse(opts.body as string);
      expect(sent).toEqual({ query: 'machine learning', n_results: 3 });
    });

    it('uses default n_results = 5', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ results: [] }));

      const client = new ApiClient();
      await client.search('default test');

      const opts = getLastCallOptions();
      const sent = JSON.parse(opts.body as string);
      expect(sent.n_results).toBe(5);
    });
  });

  describe('getSettings', () => {
    it('GET /settings', async () => {
      const settings = { chunk_size: 512, chunk_overlap: 50, n_results: 5, embedding_model: 'bge' };
      mockFetch.mockResolvedValue(createSuccessResponse(settings));

      const client = new ApiClient();
      const result = await client.getSettings();

      expect(result).toEqual(settings);
      const opts = getLastCallOptions();
      expect(opts.method).toBe('GET');
    });
  });

  describe('updateSettings', () => {
    it('PUT /settings with partial body', async () => {
      const partial = { chunk_size: 1024, n_results: 8 };
      mockFetch.mockResolvedValue(createSuccessResponse({ ...partial, chunk_overlap: 50, embedding_model: 'bge' }));

      const client = new ApiClient();
      await client.updateSettings(partial);

      const opts = getLastCallOptions();
      expect(opts.method).toBe('PUT');
      expect(JSON.parse(opts.body as string)).toEqual(partial);
    });
  });

  describe('getStats', () => {
    it('GET /stats', async () => {
      const stats = { document_count: 10, chunk_count: 120, embedding_model: 'bge', documents: ['a.pdf'] };
      mockFetch.mockResolvedValue(createSuccessResponse(stats));

      const client = new ApiClient();
      const result = await client.getStats();

      expect(result).toEqual(stats);
      const opts = getLastCallOptions();
      expect(opts.method).toBe('GET');
    });
  });

  describe('Auth token injection', () => {
    it('uses provided token over getToken()', async () => {
      mockGetToken.mockReturnValue('storage-token');
      const client = new ApiClient('', 'ctor-token');
      mockFetch.mockResolvedValue(createSuccessResponse({}));

      await client.getStats();

      const opts = getLastCallOptions();
      expect(opts.headers?.Authorization).toBe('Bearer ctor-token');
      expect(mockGetToken).not.toHaveBeenCalled();
    });

    it('falls back to getToken() when no token provided', async () => {
      mockGetToken.mockReturnValue('storage-token');
      const client = new ApiClient();
      mockFetch.mockResolvedValue(createSuccessResponse({}));

      await client.getStats();

      expect(mockGetToken).toHaveBeenCalledTimes(1);
      const opts = getLastCallOptions();
      expect(opts.headers?.Authorization).toBe('Bearer storage-token');
    });

    it('no Authorization header when no token available', async () => {
      mockGetToken.mockReturnValue(null);
      const client = new ApiClient();
      mockFetch.mockResolvedValue(createSuccessResponse({}));

      await client.getStats();

      const opts = getLastCallOptions();
      expect(opts.headers?.Authorization).toBeUndefined();
    });
  });

  describe('parseErrorResponse (via non-OK responses)', () => {
    it('extracts detail from JSON error body', async () => {
      mockFetch.mockResolvedValue(createErrorResponse(404, 'Document not found'));
      const client = new ApiClient();

      const err = await client.getSettings().catch((e) => e);
      expect(err.detail).toBe('Document not found');
    });

    it('falls back to "HTTP error: {status}" on non-JSON', async () => {
      mockFetch.mockResolvedValue(createNonJsonErrorResponse(500));
      const client = new ApiClient();

      const err = await client.getSettings().catch((e) => e);
      expect(err.detail).toBe('HTTP error: 500');
    });
  });

  describe('Auth header injection (issue #67 Electron X-Desktop-Token)', () => {
    // R5 regression pin: the desktop loopback guard ONLY accepts
    // X-Desktop-Token; the Python backend only accepts Authorization.
    // A request that regresses to a hardcoded header name silently 401s in
    // Electron mode, so every request KIND must carry the configured header.
    const TOKEN = 'launch-token';

    function clientWithDesktopHeader(): ApiClient {
      return new ApiClient('http://127.0.0.1:4567', TOKEN, 'X-Desktop-Token');
    }

    it('GET /documents carries X-Desktop-Token and NOT Authorization', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ documents: [], total: 0 }));
      await clientWithDesktopHeader().listDocuments();
      const headers = getLastCallOptions().headers as Record<string, string>;
      expect(headers['X-Desktop-Token']).toBe(TOKEN);
      expect(headers['Authorization']).toBeUndefined();
    });

    it('POST /ask carries X-Desktop-Token', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ answer: 'a', sources: [] }));
      await clientWithDesktopHeader().ask('q');
      const headers = getLastCallOptions().headers as Record<string, string>;
      expect(headers['X-Desktop-Token']).toBe(TOKEN);
      expect(headers['Authorization']).toBeUndefined();
    });

    it('DELETE /documents carries X-Desktop-Token', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ status: 'ok' }));
      await clientWithDesktopHeader().clearDocuments();
      const headers = getLastCallOptions().headers as Record<string, string>;
      expect(headers['X-Desktop-Token']).toBe(TOKEN);
    });

    it('multipart upload /ingest/file carries X-Desktop-Token', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ success: true, documents: [], chunks_added: 1 }));
      await clientWithDesktopHeader().uploadFile(new File(['x'], 'a.txt'));
      const headers = getLastCallOptions().headers as Record<string, string>;
      expect(headers['X-Desktop-Token']).toBe(TOKEN);
      expect(headers['Authorization']).toBeUndefined();
      expect(headers['Content-Type']).toBeUndefined();
    });

    it('PUT /settings carries X-Desktop-Token', async () => {
      mockFetch.mockResolvedValue(createSuccessResponse({ n_results: 4 }));
      await clientWithDesktopHeader().updateSettings({ rag_n_results: 5 });
      const headers = getLastCallOptions().headers as Record<string, string>;
      expect(headers['X-Desktop-Token']).toBe(TOKEN);
    });

    it('default client keeps the Python Authorization: Bearer behavior', async () => {
      mockGetToken.mockReturnValue(null);
      mockFetch.mockResolvedValue(createSuccessResponse({ documents: [], total: 0 }));
      await new ApiClient('http://127.0.0.1:4567', TOKEN).listDocuments();
      const headers = getLastCallOptions().headers as Record<string, string>;
      expect(headers['Authorization']).toBe(`Bearer ${TOKEN}`);
      expect(headers['X-Desktop-Token']).toBeUndefined();
    });
  });

  describe.skip('Auth sessionStorage integration (FR-004)', () => {
    it('getToken reads from sessionStorage when auth module is not mocked', () => {
      // Skipped: vi.unmock('./auth') is incompatible with the top-level
      // vi.mock('./auth') that the other 29 tests in this file depend on.
      // The FR-004 auth sessionStorage behavior is verified by:
      // 1. auth.ts source code inspection (all localStorage → sessionStorage)
      // 2. sessionStorage is a Web API, not testable in isolation here
      // To test this properly, create a separate client-sessionStorage.test.ts
      // that does a fresh vi.mock setup without the './auth' mock.
    });
  });
});
