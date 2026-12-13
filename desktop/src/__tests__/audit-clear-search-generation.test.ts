import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { NodeBackendHost } from '../../main/backend/index.js';
import { StubEngine } from '../../main/backend/engine.js';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(THIS_DIR, '../..');
const TEST_FILE = fileURLToPath(import.meta.url);
const VITEST_CLI = path.join(DESKTOP_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const TOKEN = 'audit-clear-search-generation-token';
const CHILD_ENV = 'TRAININGAPP_AUDIT_CLEAR_SEARCH_CHILD';
const TRIAL_ENV = 'TRAININGAPP_AUDIT_CLEAR_SEARCH_TRIAL';

type JsonResponse = {
  status: number;
  text: string;
  json?: unknown;
};

function httpRequest(
  port: number,
  method: string,
  requestPath: string,
  body?: Buffer,
  extraHeaders: Record<string, string> = {},
): Promise<JsonResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      'x-desktop-token': TOKEN,
      ...extraHeaders,
    };
    if (body !== undefined) headers['content-length'] = String(body.length);

    const request = http.request(
      { host: '127.0.0.1', port, path: requestPath, method, headers, timeout: 8_000 },
      (response) => {
        const chunks: Buffer[] = [];
        let byteCount = 0;
        response.on('data', (chunk: Buffer) => {
          byteCount += chunk.length;
          if (byteCount > 64 * 1024) {
            response.destroy(new Error('HTTP response exceeded the 64 KiB test bound'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = undefined;
          }
          resolve({ status: response.statusCode ?? 0, text, json });
        });
      },
    );

    request.on('timeout', () => request.destroy(new Error(`${method} ${requestPath} timed out`)));
    request.on('error', reject);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function multipartFile(name: string, filename: string, contents: string): { body: Buffer; contentType: string } {
  const boundary = 'trainingapp-audit-clear-search-boundary';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\n` +
        'Content-Type: text/plain\r\n\r\n',
      'utf8',
    ),
    Buffer.from(contents, 'utf8'),
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function documentText(marker: string): string {
  return Array.from({ length: 40 }, () => `Confirmed document code ${marker} remains searchable.`).join(' ');
}

async function setRerankingOff(port: number): Promise<void> {
  const response = await httpRequest(
    port,
    'PUT',
    '/settings',
    Buffer.from(JSON.stringify({ rag_reranking_enabled: false }), 'utf8'),
    { 'content-type': 'application/json' },
  );
  expect(response.status, response.text).toBe(200);
  const settings = response.json as { effective?: { reranking_enabled?: boolean } } | undefined;
  expect(settings?.effective?.reranking_enabled).toBe(false);
}

async function search(port: number, query: string): Promise<JsonResponse> {
  return httpRequest(
    port,
    'POST',
    '/search',
    Buffer.from(JSON.stringify({ query, n_results: 5 }), 'utf8'),
    { 'content-type': 'application/json' },
  );
}

async function ingestFile(port: number, filename: string, marker: string): Promise<JsonResponse> {
  const upload = multipartFile('file', filename, documentText(marker));
  return httpRequest(port, 'POST', '/ingest/file', upload.body, { 'content-type': upload.contentType });
}

async function ingestFolder(port: number, folder: string): Promise<JsonResponse> {
  return httpRequest(
    port,
    'POST',
    '/ingest',
    Buffer.from(JSON.stringify({ directory: folder }), 'utf8'),
    { 'content-type': 'application/json' },
  );
}

async function withRealHost(run: (port: number, root: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trainingapp-audit-clear-generation-'));
  const host = new NodeBackendHost({
    token: TOKEN,
    engine: new StubEngine(),
    storePath: path.join(root, 'store.sqlite'),
    storeBackupsDir: path.join(root, 'backups'),
    storeEmbeddingDims: 8,
    env: { TRAININGAPP_DESKTOP_EMBEDDER: 'hash' },
  });

  try {
    const handle = await host.start();
    await run(handle.port, root);
  } finally {
    await host.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runIsolatedTrial(trial: number): Promise<void> {
  const oldMarker = 'IVR-151';
  const newMarker = `SLV-007-${trial}`;
  const oldThroughFile = trial % 2 === 0;

  await withRealHost(async (port, root) => {
    await setRerankingOff(port);
    const oldFolder = path.join(root, 'old-documents');
    const replacementFolder = path.join(root, 'replacement-documents');
    fs.mkdirSync(oldFolder);
    fs.mkdirSync(replacementFolder);
    fs.writeFileSync(path.join(oldFolder, 'original.txt'), documentText(oldMarker), 'utf8');
    fs.writeFileSync(path.join(replacementFolder, 'replacement.txt'), documentText(newMarker), 'utf8');

    const initial = oldThroughFile
      ? await ingestFile(port, 'original.txt', oldMarker)
      : await ingestFolder(port, oldFolder);
    expect(initial.status, initial.text).toBe(200);
    expect(initial.json).toMatchObject({ success: true, documents: 1 });

    const beforeClear = await search(port, oldMarker);
    expect(beforeClear.status, beforeClear.text).toBe(200);
    expect(beforeClear.text).toContain(oldMarker);

    const cleared = await httpRequest(port, 'DELETE', '/documents');
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.json).toMatchObject({ status: 'cleared' });

    const empty = await search(port, oldMarker);
    expect(empty.status, `search immediately after clear: ${empty.text}`).toBe(200);
    expect(empty.json).toEqual([]);

    const replacement = oldThroughFile
      ? await ingestFolder(port, replacementFolder)
      : await ingestFile(port, 'replacement.txt', newMarker);
    expect(replacement.status, replacement.text).toBe(200);
    expect(replacement.json).toMatchObject({ success: true, documents: 1 });

    const newResult = await search(port, newMarker);
    expect(newResult.status, newResult.text).toBe(200);
    expect(newResult.text).toContain(newMarker);

    const staleResult = await search(port, oldMarker);
    expect(staleResult.status, staleResult.text).toBe(200);
    expect(staleResult.text).not.toContain(oldMarker);
    expect(staleResult.text).not.toContain('original.txt');
  });
}

const itReal = nativeDepsIt('audit-clear-search-generation');

if (process.env[CHILD_ENV] === '1') {
  const trial = Number(process.env[TRIAL_ENV]);
  itReal('one fresh-process clear, empty-search and replacement-search trial', { timeout: 20_000 }, async () => {
    expect(Number.isInteger(trial) && trial >= 0 && trial < 5).toBe(true);
    await runIsolatedTrial(trial);
  });
} else {
  itReal('five fresh processes keep search healthy across clear and both ingest paths', { timeout: 150_000 }, () => {
    for (let trial = 0; trial < 5; trial += 1) {
      const child = spawnSync(
        process.execPath,
        [VITEST_CLI, 'run', TEST_FILE, '--maxWorkers=1'],
        {
          cwd: DESKTOP_ROOT,
          env: {
            ...process.env,
            [CHILD_ENV]: '1',
            [TRIAL_ENV]: String(trial),
            // These child trials never invoke packtool; avoid recompiling its
            // CLI in each fresh Vitest process.
            TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP: '1',
          },
          encoding: 'utf8',
          timeout: 25_000,
          maxBuffer: 128 * 1024,
          windowsHide: true,
        },
      );
      const output = `${child.stdout ?? ''}\n${child.stderr ?? ''}`;
      expect(child.error, `trial ${trial} failed to start or exceeded its 25 second limit\n${output}`).toBeUndefined();
      expect(child.status, `fresh process trial ${trial} failed\n${output}`).toBe(0);
    }
  });
}
