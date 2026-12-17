import { afterEach, describe, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBackendServer, listenOnRandomPort } from '../../main/backend/server.js';
import { StubEngine } from '../../main/backend/engine.js';
import { createLoopbackGuard } from '../../main/security/loopback-guard.js';
import { openStore } from '../../main/backend/store/sqlite-store.js';
import { StoreDocumentSurface } from '../../main/backend/store/document-surface.js';
import { HashEmbedder } from '../../main/backend/ingest/embedder.js';
import { IngestPipeline } from '../../main/backend/ingest/pipeline.js';
import { DEFAULT_INGEST_CONFIG } from '../../main/backend/ingest/config.js';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';

const itReal = nativeDepsIt('generation-bound-document-delete');
const token = 'generation-bound-document-delete-test';
const dirs: string[] = [];
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('generation-bound document deletion', () => {
  itReal('requires the selected generation and fences path replacement and reference reuse', { timeout: 60_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-generation-'));
    dirs.push(dir);
    const store = openStore({ dbPath: path.join(dir, 'store.db'), dims: 8 });
    const embedder = new HashEmbedder({ dims: 8 });
    const pipeline = new IngestPipeline({ store, embedder, config: DEFAULT_INGEST_CONFIG });
    const engine = new StubEngine();
    engine.attachDocumentSurface(new StoreDocumentSurface({
      getStore: () => store,
      setStore: () => {},
      embedder,
      config: DEFAULT_INGEST_CONFIG,
    }));
    let activeStore: typeof store | null = store;
    const server = createBackendServer({
      guard: createLoopbackGuard({ token }),
      tokenHeaderName: 'X-Desktop-Token',
      engine,
      getDocumentStore: () => activeStore,
    });
    let listening = false;
    try {
      expect(store.schemaVersion).toBe(7);
      const port = await listenOnRandomPort(server);
      listening = true;
      const request = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${route}`, {
        ...init,
        headers: { 'x-desktop-token': token, 'content-type': 'application/json' },
      });
      const list = async () => (await (await request('/documents')).json()) as {
        documents: Array<{ id: string; doc_id: string; generation: string; can_delete: boolean }>;
      };
      const deleteRoute = (docId: string, generation: string) =>
        `/documents/${encodeURIComponent(docId)}?generation=${encodeURIComponent(generation)}`;
      const bytesA = Buffer.from('first ordinary document revision');
      const bytesB = Buffer.from('replacement ordinary document revision');

      expect((await pipeline.ingestFile({ name: 'notes.txt', data: bytesA })).success).toBe(true);
      const first = (await list()).documents.find((doc) => doc.id === 'notes.txt');
      expect(first).toBeDefined();
      expect(first?.can_delete).toBe(true);
      expect(first?.generation).toMatch(UUID_V4);

      const missing = await request(`/documents/${encodeURIComponent(first!.doc_id)}`, { method: 'DELETE' });
      expect(missing.status).toBe(428);
      expect(await missing.json()).toEqual({ detail: 'Document generation is required' });
      const malformed = await request(`${deleteRoute(first!.doc_id, 'not-a-uuid')}`, { method: 'DELETE' });
      expect(malformed.status).toBe(422);
      expect(await malformed.json()).toEqual({ detail: 'Invalid document generation' });
      const duplicate = await request(
        `/documents/${encodeURIComponent(first!.doc_id)}?generation=${first!.generation}&generation=${first!.generation}`,
        { method: 'DELETE' },
      );
      expect(duplicate.status).toBe(422);
      expect(await duplicate.json()).toEqual({ detail: 'Invalid document generation' });

      // The existing content-dedupe path is a no-op and retains the row token.
      expect((await pipeline.ingestFile({ name: 'notes.txt', data: bytesA })).documents).toBe(0);
      expect((await list()).documents[0]?.generation).toBe(first?.generation);

      // Pack ownership alone is stable; actual user claim transitions rotate
      // the token even while the pack keeps the docs row alive.
      store.db.prepare("INSERT INTO packs (id, name, version, published_at, source_class, active) VALUES ('generation-holder', 'Generation holder', '1.0.0', '2026-01-01', 'bundled', 1)").run();
      store.db.prepare("INSERT INTO doc_claims (doc_id, claimant) VALUES (?, 'pack:generation-holder')").run(first!.doc_id);
      expect((await list()).documents.find((doc) => doc.doc_id === first!.doc_id)?.generation).toBe(first?.generation);
      store.db.prepare("DELETE FROM doc_claims WHERE doc_id = ? AND claimant = 'user'").run(first!.doc_id);
      const afterRelease = (await list()).documents.find((doc) => doc.doc_id === first!.doc_id);
      expect(afterRelease?.generation).toMatch(UUID_V4);
      expect(afterRelease?.generation).not.toBe(first?.generation);
      store.db.prepare("INSERT OR IGNORE INTO doc_claims (doc_id, claimant) VALUES (?, 'user')").run(first!.doc_id);
      const afterReacquire = (await list()).documents.find((doc) => doc.doc_id === first!.doc_id);
      expect(afterReacquire?.generation).toMatch(UUID_V4);
      expect(afterReacquire?.generation).not.toBe(afterRelease?.generation);
      store.db.prepare("INSERT OR IGNORE INTO doc_claims (doc_id, claimant) VALUES (?, 'user')").run(first!.doc_id);
      expect((await list()).documents.find((doc) => doc.doc_id === first!.doc_id)?.generation).toBe(afterReacquire?.generation);
      store.db.prepare("DELETE FROM doc_claims WHERE doc_id = ? AND claimant = 'pack:generation-holder'").run(first!.doc_id);

      // A changed file at the same path creates a new row incarnation.
      expect((await pipeline.ingestFile({ name: 'notes.txt', data: bytesB })).success).toBe(true);
      const replacement = (await list()).documents.find((doc) => doc.id === 'notes.txt');
      expect(replacement?.generation).toMatch(UUID_V4);
      expect(replacement?.generation).not.toBe(afterReacquire?.generation);
      const staleAfterReplacement = await request(deleteRoute(replacement!.doc_id, afterReacquire!.generation), { method: 'DELETE' });
      expect(staleAfterReplacement.status).toBe(409);
      expect(await staleAfterReplacement.json()).toEqual({
        code: 'stale_generation',
        detail: 'The selected document generation no longer matches',
      });
      expect(store.db.prepare('SELECT id FROM docs WHERE id = ?').get(replacement?.doc_id)).toBeDefined();
      expect((await request(deleteRoute(replacement!.doc_id, replacement!.generation), { method: 'DELETE' })).status).toBe(200);

      // Recreating identical bytes reuses the stable document id but receives a new generation.
      expect((await pipeline.ingestFile({ name: 'notes.txt', data: bytesB })).success).toBe(true);
      const recreated = (await list()).documents.find((doc) => doc.id === 'notes.txt');
      expect(recreated?.doc_id).toBe(replacement?.doc_id);
      expect(recreated?.generation).toMatch(UUID_V4);
      expect(recreated?.generation).not.toBe(replacement?.generation);
      const staleAfterRecreate = await request(deleteRoute(recreated!.doc_id, replacement!.generation), { method: 'DELETE' });
      expect(staleAfterRecreate.status).toBe(409);
      expect((await request(deleteRoute(recreated!.doc_id, recreated!.generation), { method: 'DELETE' })).status).toBe(200);

      // Existing route validation and availability responses keep precedence over token parsing.
      activeStore = null;
      expect((await request(`/documents/${encodeURIComponent(recreated!.doc_id)}`, { method: 'DELETE' })).status).toBe(503);
      activeStore = store;
      expect((await request('/documents/%ZZ', { method: 'DELETE' })).status).toBe(422);
    } finally {
      engine.attachDocumentSurface(null);
      if (listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  itReal('rolls back a failed delete and retries with the same generation', { timeout: 60_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-generation-rollback-'));
    dirs.push(dir);
    const store = openStore({ dbPath: path.join(dir, 'store.db'), dims: 8 });
    const embedder = new HashEmbedder({ dims: 8 });
    const pipeline = new IngestPipeline({ store, embedder, config: DEFAULT_INGEST_CONFIG });
    const engine = new StubEngine();
    engine.attachDocumentSurface(new StoreDocumentSurface({
      getStore: () => store,
      setStore: () => {},
      embedder,
      config: DEFAULT_INGEST_CONFIG,
    }));
    const server = createBackendServer({
      guard: createLoopbackGuard({ token }),
      tokenHeaderName: 'X-Desktop-Token',
      engine,
      getDocumentStore: () => store,
    });
    let listening = false;
    try {
      expect((await pipeline.ingestFile({ name: 'rollback.txt', data: Buffer.from('rollback lifecycle document') })).success).toBe(true);
      const row = store.db.prepare("SELECT d.id, dg.generation FROM docs d JOIN document_generations dg ON dg.doc_id = d.id WHERE d.path = 'rollback.txt'").get() as {
        id: string;
        generation: string;
      };
      expect(row.generation).toMatch(UUID_V4);
      const chunkIds = store.db.prepare('SELECT id FROM chunks WHERE doc_id = ? ORDER BY id').all(row.id) as Array<{ id: string }>;

      const port = await listenOnRandomPort(server);
      listening = true;
      const request = (route: string) => fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'DELETE',
        headers: { 'x-desktop-token': token },
      });
      const route = `/documents/${encodeURIComponent(row.id)}?generation=${encodeURIComponent(row.generation)}`;

      store.db.exec("CREATE TRIGGER refuse_document_delete BEFORE DELETE ON docs BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END");
      expect((await request(route)).status).toBe(500);
      expect(store.db.prepare('SELECT d.id, dg.generation FROM docs d JOIN document_generations dg ON dg.doc_id = d.id WHERE d.id = ?').get(row.id)).toEqual(row);
      expect(store.db.prepare('SELECT id FROM chunks WHERE doc_id = ? ORDER BY id').all(row.id)).toEqual(chunkIds);
      for (const chunk of chunkIds) {
        expect(store.db.prepare('SELECT chunk_id FROM embeddings WHERE chunk_id = ?').get(chunk.id)).toBeDefined();
        expect(store.db.prepare('SELECT chunk_id FROM chunks_fts WHERE chunk_id = ?').get(chunk.id)).toBeDefined();
      }

      store.db.exec('DROP TRIGGER refuse_document_delete');
      expect((await request(route)).status).toBe(200);
      expect(store.db.prepare('SELECT id FROM docs WHERE id = ?').get(row.id)).toBeUndefined();
      expect(store.db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(row.id)).toHaveLength(0);
      for (const chunk of chunkIds) {
        expect(store.db.prepare('SELECT chunk_id FROM embeddings WHERE chunk_id = ?').get(chunk.id)).toBeUndefined();
        expect(store.db.prepare('SELECT chunk_id FROM chunks_fts WHERE chunk_id = ?').get(chunk.id)).toBeUndefined();
      }
    } finally {
      engine.attachDocumentSurface(null);
      if (listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});
