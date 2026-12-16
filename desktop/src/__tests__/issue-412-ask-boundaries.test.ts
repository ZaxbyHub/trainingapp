import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubEngine } from '../../main/backend/engine.js';
import { resolvePinnedSlide } from '../../main/backend/pinned-slide.js';
import { classifyTopic } from '../../main/backend/safety-classifier.js';
import { createBackendServer, listenOnRandomPort } from '../../main/backend/server.js';
import { openStore } from '../../main/backend/store/sqlite-store.js';
import { createLoopbackGuard } from '../../main/security/loopback-guard.js';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';

const token = '5'.repeat(64);
const itReal = nativeDepsIt('issue-412-ask-boundaries');
let server: ReturnType<typeof createBackendServer> | undefined;

async function api(options: Parameters<typeof createBackendServer>[0]) {
  server = createBackendServer(options);
  const port = await listenOnRandomPort(server);
  return (route: string, body: Record<string, unknown>) => fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-desktop-token': token },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (server !== undefined) {
    const owned = server;
    server = undefined;
    await new Promise<void>((resolve, reject) => {
      owned.close((error) => error ? reject(error) : resolve());
      owned.closeAllConnections();
    });
  }
});

describe('desktop ask request boundaries', () => {
  it('uses the shared classifier whitespace contract', () => {
    const fixture = new URL('../../../contracts/tests/clinical-classifier-whitespace.json', import.meta.url);
    const cases = JSON.parse(fs.readFileSync(fixture, 'utf8')) as Array<{ question: string; outOfScope: boolean }>;
    for (const { question, outOfScope } of cases) {
      expect(classifyTopic(question).outOfScope, JSON.stringify(question)).toBe(outOfScope);
    }
  });

  it('keeps a pinned slide out of the direct external query and never reads its store', async () => {
    const engine = Object.assign(new StubEngine(), {
      externalSnapshot: () => ({ 'external.enabled': true, 'external.grounded': false }),
    });
    const query = vi.spyOn(engine, 'query');
    const getDocumentStore = vi.fn(() => null);
    const post = await api({ guard: createLoopbackGuard({ token }), engine, getDocumentStore });
    const response = await post('/ask', {
      question: 'Explain the training step.',
      pinned_slide: { slide_id: 'active-handoff', pack_id: 'course' },
    });
    expect(response.status).toBe(200);
    await response.json();
    expect(getDocumentStore).not.toHaveBeenCalled();
    expect(query.mock.calls[0]?.[1]).not.toHaveProperty('pinnedSlide');
  });

  it('rejects unavailable pinned context without entering model generation', async () => {
    const engine = new StubEngine();
    const query = vi.spyOn(engine, 'query');
    const preflight = vi.spyOn(engine, 'preflight');
    const post = await api({ guard: createLoopbackGuard({ token }), engine, getDocumentStore: () => null });
    const response = await post('/ask/stream', {
      question: 'Explain the training step.',
      pinned_slide: { slide_id: 'missing-slide' },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ detail: expect.stringContaining('unavailable') });
    expect(preflight).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  itReal('requires a pack identity when a slide ID is active in multiple packs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-412-slide-collision-'));
    let store: ReturnType<typeof openStore> | undefined;
    try {
      store = openStore({ dbPath: path.join(dir, 'store.sqlite'), dims: 8 });
      const addPack = store.db.prepare('INSERT INTO packs (id, name, version, source_class, active) VALUES (?, ?, ?, ?, 1)');
      const addDocument = store.db.prepare('INSERT INTO docs (id, source_class, path, sha256, title, pack_id) VALUES (?, ?, ?, ?, ?, ?)');
      const addChunk = store.db.prepare('INSERT INTO chunks (id, doc_id, chunk_index, text, content_hash) VALUES (?, ?, 0, ?, ?)');
      for (const pack of ['course-a', 'course-b']) {
        addPack.run(pack, pack, '1.0.0', 'training');
        addDocument.run(pack, 'training', 'docs/slide-12-handoff.json', pack, 'Handoff', pack);
        addChunk.run(`chunk-${pack}`, pack, `Training evidence from ${pack}.`, pack);
      }

      expect(resolvePinnedSlide(store, { slide_id: 'handoff' })).toBeUndefined();
      const resolved = resolvePinnedSlide(store, { slide_id: 'handoff', pack_id: 'course-b' });
      expect(resolved?.chunks.map((chunk) => chunk.text)).toEqual(['Training evidence from course-b.']);
    } finally {
      store?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prioritizes the pinned slide without admitting an over-budget linked chunk', async () => {
    const engine = new StubEngine();
    const text = 'Handoff requires a closed-loop readback.';
    const result = await engine.retrieveContext('Explain this step.', 4, 200, {
      slideId: 'handoff',
      packId: 'course-a',
      chunks: [
        { chunkId: 'slide', text, source: 'slide.json', score: 1 },
        { chunkId: 'procedure', text: 'Procedure context. '.repeat(100), source: 'procedure.pdf', score: 0.9 },
      ],
    });
    expect(result?.contextLength).toBe(text.length);
    expect(result?.cited.map((chunk) => chunk.chunkId)).toEqual(['slide']);
  });

  it('audits refusals using rule identifiers and without logging the request', async () => {
    const question = 'Should I take 500 mg of a fictional medication with breakfast?';
    const sensor = vi.spyOn(console, 'info').mockImplementation(() => {});
    const engine = new StubEngine();
    const query = vi.spyOn(engine, 'query');
    const post = await api({ guard: createLoopbackGuard({ token }), engine });
    const response = await post('/ask', { question });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.safety).toMatchObject({ category: 'clinical', matchedRules: expect.any(Array) });
    const audit = sensor.mock.calls.find(([event]) => event === '[trainingapp-audit]');
    expect(audit?.[1]).toEqual({ event: 'clinical_refusal', ...body.safety });
    expect(JSON.stringify(audit)).not.toContain(question);
    expect(query).not.toHaveBeenCalled();
  });
});
