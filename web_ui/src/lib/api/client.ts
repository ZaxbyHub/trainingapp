/**
 * API Client for the FastAPI backend.
 * Provides typed methods for all endpoints with automatic token injection.
 */

import { ApiError, type ApiErrorResponse } from './types';
import type {
  ListDocumentsResponse,
  UploadFileResponse,
  UploadBatchResponse,
  IngestDirectoryResponse,
  DeleteDocumentsResponse,
  PackInfo,
  PacksListResponse,
  InstallPackResult,
  InstallPackWireResponse,
  PackRollbackResponse,
  PackRemoveResponse,
  AskResponse,
  SearchResponse,
  SettingsUpdate,
  SettingsResponse,
  StatsResponse,
  ExternalProbeRequest,
  ExternalProbeResponse,
  GpuProbeResult,
} from './types';
import { getToken } from './auth';

/**
 * Default base URL for the API server
 */
const DEFAULT_BASE_URL = '';

/**
 * Validate and normalize a directory path for ingestion.
 * Allows only relative same-origin paths; rejects absolute paths and traversal.
 */
export function sanitizeDirectoryPath(directory: string): string {
  if (typeof directory !== 'string' || directory.trim() === '') {
    throw new ApiError(400, 'Invalid directory path');
  }

  let normalized = directory.replace(/\\/g, '/');

  // Reject absolute paths: Unix-style or Windows drive-style
  if (normalized.startsWith('/')) {
    throw new ApiError(400, 'Invalid directory path');
  }

  if (/^[a-zA-Z]:\//.test(normalized)) {
    throw new ApiError(400, 'Invalid directory path');
  }

  // Reject traversal sequences in any segment
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment === '..') {
      throw new ApiError(400, 'Invalid directory path');
    }
  }

  return normalized;
}

/**
 * Check if the browser is online.
 */
function isOnline(): boolean {
  return typeof navigator !== 'undefined' ? navigator.onLine : true;
}

/** True for a base URL on this computer. It needs no network connection. */
function isLoopbackUrl(baseUrl: string): boolean {
  try {
    const { hostname } = new URL(baseUrl);
    return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(hostname);
  } catch {
    return false;
  }
}

async function readApiError(response: Response): Promise<ApiError> {
  let detail = `HTTP error: ${response.status}`;
  let code: string | undefined;
  try {
    const body: Partial<ApiErrorResponse> | null = await response.json();
    if (typeof body?.detail === 'string' && body.detail) detail = body.detail;
    if (typeof body?.code === 'string') code = body.code;
  } catch {
    // Some responses provide only the HTTP status.
  }
  return new ApiError(response.status, detail, code);
}

async function parseErrorResponse(response: Response): Promise<string> {
  return (await readApiError(response)).detail;
}

/**
 * ApiClient provides typed methods for all FastAPI endpoints.
 */
export class ApiClient {
  private baseUrl: string;
  private token?: string;
  private authHeaderName: string;

  /**
   * Create a new ApiClient instance.
   * @param baseUrl - Base URL of the API server (defaults to same-origin)
   * @param token - Optional auth token to use for all requests
   * @param authHeaderName - Optional auth header name carrying the bearer
   *   token; defaults to the Python backend's 'Authorization'. Electron mode
   *   passes the desktop loopback guard's 'X-Desktop-Token' (issue #67).
   */
  constructor(baseUrl: string = DEFAULT_BASE_URL, token?: string, authHeaderName?: string) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
    this.authHeaderName = authHeaderName ?? 'Authorization';
  }

  /**
   * False when the browser is offline and the server is not on this computer.
   * The desktop backend listens on loopback, so it works offline (issue 506).
   */
  private isReachable(): boolean {
    return isLoopbackUrl(this.baseUrl) || isOnline();
  }

  /**
   * Get the effective token (provided token or stored token).
   */
  private getEffectiveToken(): string | undefined {
    return this.token ?? getToken() ?? undefined;
  }

  /**
   * Build request headers with the token carried in THIS client's configured
   * auth header (issue #67). Replaces the module-level createHeaders for all
   * instance fetches so no site can regress to a hardcoded header name.
   */
  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const token = this.getEffectiveToken();
    if (token) {
      headers[this.authHeaderName] = this.authValue(token);
    }
    return headers;
  }

  /**
   * Multipart variant: same auth header, no Content-Type (the browser sets
   * the multipart boundary).
   */
  private multipartHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    const token = this.getEffectiveToken();
    if (token) {
      headers[this.authHeaderName] = this.authValue(token);
    }
    return headers;
  }

  /**
   * Header VALUE scheme: the Python backend's Authorization header carries
   * `Bearer <token>`; the desktop guard's X-Desktop-Token is compared as the
   * RAW token (plain equality, issue #67).
   */
  private authValue(token: string): string {
    return this.authHeaderName === 'Authorization' ? `Bearer ${token}` : token;
  }

  /**
   * Document Operations
   */

  /**
   * List all documents in the system.
   * @returns Promise resolving to list of documents
   * @throws ApiError if the request fails
   */
  async listDocuments(): Promise<ListDocumentsResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const response = await fetch(`${this.baseUrl}/documents`, {
      method: 'GET',
      headers: this.requestHeaders(),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Upload a single file for ingestion.
   * @param file - The file to upload
   * @returns Promise resolving to upload result
   * @throws ApiError if the request fails
   */
  async uploadFile(file: File): Promise<UploadFileResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const formData = new FormData();
    formData.append('file', file);

    const headers = this.multipartHeaders();

    const response = await fetch(`${this.baseUrl}/ingest/file`, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Upload multiple files for batch ingestion.
   * @param files - Array of files to upload
   * @returns Promise resolving to batch upload result
   * @throws ApiError if the request fails
   */
  async uploadBatch(files: File[]): Promise<UploadBatchResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const formData = new FormData();
    for (const file of files) {
      formData.append('files', file);
    }

    const headers = this.multipartHeaders();

    const response = await fetch(`${this.baseUrl}/ingest/batch`, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Ingest all files from a directory.
   * @param directory - Path to the directory to ingest
   * @returns Promise resolving to ingest result
   * @throws ApiError if the request fails
   */
  async ingestDirectory(directory: string): Promise<IngestDirectoryResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const sanitized = sanitizeDirectoryPath(directory);

    const response = await fetch(`${this.baseUrl}/ingest`, {
      method: 'POST',
      headers: this.requestHeaders(),
      body: JSON.stringify({ directory: sanitized }),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Clear all documents from the system.
   * @returns Promise resolving to delete status
   * @throws ApiError if the request fails
   */
  async clearDocuments(): Promise<DeleteDocumentsResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const response = await fetch(`${this.baseUrl}/documents`, {
      method: 'DELETE',
      headers: this.requestHeaders(),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /** Delete the generation selected from the document listing. */
  async deleteDocument(id: string, generation: string): Promise<DeleteDocumentsResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const query = new URLSearchParams({ generation });
    const response = await fetch(`${this.baseUrl}/documents/${encodeURIComponent(id)}?${query}`, {
      method: 'DELETE',
      headers: this.requestHeaders(),
    });

    if (!response.ok) {
      throw await readApiError(response);
    }

    return response.json();
  }

  /**
   * C7 (issue #74): list installed knowledge pack versions.
   * @returns Promise resolving to every installed (pack, version) row
   * @throws ApiError if the request fails (503 when packs are unwired)
   */
  async listPacks(): Promise<PackInfo[]> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const response = await fetch(`${this.baseUrl}/packs`, {
      headers: this.requestHeaders(),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    // Map the wire rows to the UI's camelCase PackInfo at this boundary —
    // everything above the ApiClient consumes PackInfo, never wire shapes.
    const body = (await response.json()) as PacksListResponse;
    return body.packs.map((p) => ({
      packId: p.pack_id,
      version: p.version,
      name: p.name,
      sourceClass: p.source_class,
      publishedAt: p.published_at,
      active: p.active,
      supersedes: p.supersedes,
    }));
  }

  /**
   * C7 (issue #74): install a knowledge pack from a .zip file.
   * @param file - The .zip pack archive (validated server-side)
   * @returns Promise resolving to the install outcome
   * @throws ApiError if the request fails (409 on manager refusal)
   */
  async installPack(file: File): Promise<InstallPackResult> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const formData = new FormData();
    formData.append('file', file);

    const response = await fetch(`${this.baseUrl}/packs/install`, {
      method: 'POST',
      headers: this.multipartHeaders(),
      body: formData,
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    const body = (await response.json()) as InstallPackWireResponse;
    return { packId: body.pack_id, version: body.version };
  }

  /**
   * C7 (issue #74): roll a pack back to an installed older version.
   * @param packId - The pack manifest id
   * @param toVersion - The installed version to reactivate
   * @throws ApiError if the request fails (409 on manager refusal)
   */
  async rollbackPack(packId: string, toVersion: string): Promise<PackRollbackResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const response = await fetch(`${this.baseUrl}/packs/rollback`, {
      method: 'POST',
      headers: this.requestHeaders(),
      body: JSON.stringify({ pack_id: packId, to_version: toVersion }),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * C7 (issue #74): remove an installed pack version (or all versions).
   * @param packId - The pack manifest id
   * @param version - Optional version; omitted removes every installed version
   * @returns Promise resolving to the number of registry rows removed
   * @throws ApiError if the request fails (409 on manager refusal)
   */
  async removePack(packId: string, version?: string): Promise<PackRemoveResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const body: { pack_id: string; version?: string } = { pack_id: packId };
    if (version !== undefined) {
      body.version = version;
    }

    const response = await fetch(`${this.baseUrl}/packs/remove`, {
      method: 'POST',
      headers: this.requestHeaders(),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Question Operations
   */

  /**
   * Ask a question and get a response.
   * @param question - The question to ask
   * @param nResults - Optional number of results to return
   * @returns Promise resolving to the answer
   * @throws ApiError if the request fails
   */
  async ask(question: string, nResults?: number): Promise<AskResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const body: { question: string; n_results?: number } = { question };
    if (nResults !== undefined) {
      body.n_results = nResults;
    }

    const response = await fetch(`${this.baseUrl}/ask`, {
      method: 'POST',
      headers: this.requestHeaders(),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Search for relevant documents.
   * @param query - The search query
   * @param nResults - Number of results to return
   * @returns Promise resolving to search results
   * @throws ApiError if the request fails
   */
  async search(query: string, nResults: number = 5): Promise<SearchResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const response = await fetch(`${this.baseUrl}/search`, {
      method: 'POST',
      headers: this.requestHeaders(),
      body: JSON.stringify({ query, n_results: nResults }),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Settings Operations
   */

  /**
   * Get current settings.
   * @returns Promise resolving to current settings
   * @throws ApiError if the request fails
   */
  async getSettings(): Promise<SettingsResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const response = await fetch(`${this.baseUrl}/settings`, {
      method: 'GET',
      headers: this.requestHeaders(),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Update settings with partial update.
   * @param partial - Partial settings object to update
   * @returns Promise resolving to updated settings
   * @throws ApiError if the request fails
   */
  async updateSettings(partial: SettingsUpdate): Promise<SettingsResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const response = await fetch(`${this.baseUrl}/settings`, {
      method: 'PUT',
      headers: this.requestHeaders(),
      body: JSON.stringify(partial),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }

  /**
   * Desktop backend only (universal-provider-settings-overhaul): test an
   * external endpoint from the main process (POST /settings/external/test).
   * The renderer never contacts the endpoint itself in the desktop app.
   */
  async testExternalEndpoint(request: ExternalProbeRequest): Promise<ExternalProbeResponse> {
    const response = await fetch(`${this.baseUrl}/settings/external/test`, {
      method: 'POST',
      headers: this.requestHeaders(),
      body: JSON.stringify(request),
    });
    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }
    return response.json();
  }

  /**
   * Desktop backend only (issue #155): re-run the out-of-process GPU
   * capability probe (POST /settings/inference/gpu-test). Takes no body. A
   * machine with no usable GPU is a 200 with ok:false, not an error.
   */
  async testGpu(): Promise<GpuProbeResult> {
    const response = await fetch(`${this.baseUrl}/settings/inference/gpu-test`, {
      method: 'POST',
      headers: this.requestHeaders(),
    });
    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }
    return response.json();
  }

  /**
   * Stats Operations
   */

  /**
   * Get system statistics.
   * @returns Promise resolving to system stats
   * @throws ApiError if the request fails
   */
  async getStats(): Promise<StatsResponse> {
    if (!this.isReachable()) {
      throw new ApiError(0, 'Network unavailable. Please check your connection.');
    }

    const response = await fetch(`${this.baseUrl}/stats`, {
      method: 'GET',
      headers: this.requestHeaders(),
    });

    if (!response.ok) {
      throw new ApiError(response.status, await parseErrorResponse(response));
    }

    return response.json();
  }
}
