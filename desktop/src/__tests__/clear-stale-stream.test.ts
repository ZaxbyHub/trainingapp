import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { NodeBackendHost } from '../../main/backend/index.js';
import { StubEngine } from '../../main/backend/engine.js';
import { HashEmbedder } from '../../main/backend/ingest/embedder.js';

test('an ask stream interrupted by clear emits exactly one store error and no answer', { timeout: 25_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trainingapp-clear-stream-'));
  const token = 'clear-stream-fixture';
  const host = new NodeBackendHost({
    token, engine: new StubEngine(), storePath: path.join(root, 'store.sqlite'),
    storeBackupsDir: path.join(root, 'backups'), packsRoot: path.join(root, 'packs'),
    storeEmbeddingDims: 8,
    env: { TRAININGAPP_DESKTOP_EMBEDDER: 'hash', TRAININGAPP_RETRIEVAL_RERANK: 'false' },
  });
  let release!: () => void;
  try {
    const { port } = await host.start();
    const request = (route: string, init: RequestInit) => fetch('http://127.0.0.1:' + port + route, {
      ...init, headers: { 'x-desktop-token': token, ...init.headers }, signal: AbortSignal.timeout(12_000),
    });
    let entered!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const embed = HashEmbedder.prototype.embed;
    vi.spyOn(HashEmbedder.prototype, 'embed').mockImplementationOnce(async function (this: HashEmbedder, texts) {
      entered();
      await paused;
      return embed.call(this, texts);
    });
    const asked = request('/ask/stream', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'What was the warehouse code?', n_results: 3 }),
    });
    try {
      await Promise.race([started, asked.then(() => { throw new Error('The stream did not reach the controlled embedding boundary'); })]);
      expect((await request('/documents', { method: 'DELETE' })).status).toBe(200);
    } finally {
      release();
    }
    const response = await asked;
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const frames = (await response.text()).split(/\r?\n/).filter((line) => line.startsWith('data: '));
    expect(frames.map((line) => JSON.parse(line.slice(6)))).toEqual([
      { error: 'The document store is unavailable. Retry when it is ready.' },
    ]);
  } finally {
    release?.();
    vi.restoreAllMocks();
    await host.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});
