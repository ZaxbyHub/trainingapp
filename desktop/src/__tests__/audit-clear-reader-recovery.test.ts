import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { NodeBackendHost } from '../../main/backend/index.js';
import { StubEngine } from '../../main/backend/engine.js';
import { HashEmbedder } from '../../main/backend/ingest/embedder.js';
import * as sqlite from '../../main/backend/store/sqlite-store.js';

const token = 'reader-recovery-fixture';
const fastModels = process.env.TRAININGAPP_TEST_FAST_MODELS;
const oldCode = 'IVR-151';
const newCode = 'SLV-007';
const documentName = 'warehouse-code.txt';
const question = 'What is the exact warehouse release validation code? Return only the code.';

async function withHost(real: boolean, run: (request: (route: string, init?: RequestInit) => Promise<Response>) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trainingapp-reader-recovery-'));
  const host = new NodeBackendHost({
    token,
    storePath: path.join(root, 'store.sqlite'),
    storeBackupsDir: path.join(root, 'backups'),
    packsRoot: path.join(root, 'packs'),
    storeEmbeddingDims: real ? 384 : 8,
    ...(real ? {
      env: {
        TRAININGAPP_DESKTOP_INFERENCE_PROFILE: 'fast',
        TRAININGAPP_RETRIEVAL_RERANK: 'false',
        TRAININGAPP_DESKTOP_INFERENCE_THREADS: '4',
        TRAININGAPP_DESKTOP_EMBED_THREADS: '2',
        TRAININGAPP_INFERENCE_MODEL_DIR: fastModels,
        TRAININGAPP_EMBEDDING_MODEL_DIR: path.join(fastModels!, 'bge-small-en-v1.5'),
        TRAININGAPP_RERANKER_MODEL_DIR: path.join(fastModels!, 'ettin-reranker-32m-v1'),
      },
    } : {
      engine: new StubEngine(),
      env: { TRAININGAPP_DESKTOP_EMBEDDER: 'hash' },
    }),
  });
  try {
    const handle = await host.start();
    await run((route, init) => fetch('http://127.0.0.1:' + handle.port + route, {
      ...init,
      headers: { 'x-desktop-token': token, ...init?.headers },
      signal: AbortSignal.timeout(route === '/ask' ? 85_000 : 15_000),
    }));
  } finally {
    await host.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
}

type Request = Parameters<Parameters<typeof withHost>[1]>[0];

async function json(request: Request, route: string, body: object, method = 'POST') {
  return request(route, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function ingest(request: Request, code: string) {
  const text = Array.from({ length: 12 }, () =>
    'Warehouse operations manual: the exact warehouse release validation code is ' + code + '.',
  ).join(' ');
  const data = new FormData();
  data.append('file', new File([text], documentName));
  const response = await request('/ingest/file', { method: 'POST', body: data });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body, JSON.stringify(body)).toMatchObject({ success: true, documents: 1 });
}

async function search(request: Request, code: string) {
  return json(request, '/search', { query: code, n_results: 4 });
}

test('a real SQLite read suspended at embedding completes or cancels across clear', { timeout: 45_000 }, async () => {
  await withHost(false, async (request) => {
    await ingest(request, oldCode);
    const positive = await search(request, oldCode);
    expect(positive.status).toBe(200);
    expect(await positive.text()).toContain(oldCode);
    const originalEmbed = HashEmbedder.prototype.embed;
    let releaseRead!: () => void;
    let enteredEmbed!: () => void;
    const pause = new Promise<void>(resolve => { releaseRead = resolve; });
    const entered = new Promise<void>(resolve => { enteredEmbed = resolve; });
    const spy = vi.spyOn(HashEmbedder.prototype, 'embed').mockImplementationOnce(async function (this: HashEmbedder, texts) {
      enteredEmbed();
      await pause;
      return originalEmbed.call(this, texts);
    });
    const read = search(request, oldCode);
    try {
      await Promise.race([
        entered, read.then(() => { throw new Error('The controlled read did not suspend in embedding'); }),
      ]);
      expect((await request('/documents', { method: 'DELETE' })).status).toBe(200);
    } finally {
      releaseRead();
      spy.mockRestore();
      const response = await read;
      expect([200, 503]).toContain(response.status);
      if (response.status === 200) expect(await response.text()).toContain(oldCode);
    }

    const empty = await search(request, oldCode);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual([]);
    await ingest(request, newCode);
    const fresh = await search(request, newCode);
    expect(fresh.status).toBe(200);
    const body = await fresh.text();
    expect(body).toContain(newCode);
    expect(body).not.toContain(oldCode);
  });
});

test('a failed fresh-store probe withholds retrieval readiness', { timeout: 25_000 }, async () => {
  await withHost(false, async (request) => {
    await ingest(request, oldCode);
    const openStore = sqlite.openStore;
    const replacement = vi.spyOn(sqlite, 'openStore').mockImplementationOnce((options) => {
      const fresh = openStore(options);
      vi.spyOn(fresh.db, 'prepare').mockImplementation(() => { throw new Error('exercise failed search-readiness probe'); });
      return fresh;
    });
    try {
      const clear = await request('/documents', { method: 'DELETE' });
      expect(clear.status, await clear.text()).toBeGreaterThanOrEqual(500);
      expect(replacement).toHaveBeenCalledTimes(1);
      const unavailable = await search(request, oldCode);
      expect(unavailable.status, await unavailable.text()).toBe(503);
      const health = await request('/health');
      expect(health.status, await health.text()).toBe(200);
    } finally {
      vi.restoreAllMocks();
    }
    const recovered = await request('/documents', { method: 'DELETE' });
    expect(recovered.status, await recovered.text()).toBe(200);
    const empty = await search(request, oldCode);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual([]);
    await ingest(request, newCode);
    const fresh = await search(request, newCode);
    expect(fresh.status).toBe(200);
    expect(await fresh.text()).toContain(newCode);
  });
});

test.skipIf(fastModels === undefined)('verified real Fast weights answer only from the replacement document', { timeout: 135_000 }, async () => {
  await fs.access(path.join(fastModels!, 'lfm2-1.2b-rag', 'model.gguf'));
  await fs.access(path.join(fastModels!, 'bge-small-en-v1.5', 'onnx', 'model.onnx'));
  await withHost(true, async (request) => {
    const mode = await request('/status/models');
    expect(mode.status).toBe(200);
    expect(await mode.json()).toMatchObject({ engine: 'llama.cpp', profile: 'fast' });
    expect((await json(request, '/settings', { rag_reranking_enabled: false }, 'PUT')).status).toBe(200);
    await ingest(request, oldCode);
    const control = await search(request, oldCode);
    expect(control.status).toBe(200);
    expect(await control.text()).toContain(oldCode);
    expect((await request('/documents', { method: 'DELETE' })).status).toBe(200);
    await ingest(request, newCode);
    const response = await json(request, '/ask', { question, n_results: 3 });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.answer).toContain(newCode);
    expect(body.answer).not.toContain(oldCode);
    expect(JSON.stringify(body.sources)).toContain(documentName);
  });
});
