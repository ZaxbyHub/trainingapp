import { afterEach, describe, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBackendServer, listenOnRandomPort } from '../../main/backend/server.js';
import { StubEngine } from '../../main/backend/engine.js';
import { createLoopbackGuard } from '../../main/security/loopback-guard.js';
import { openStore } from '../../main/backend/store/sqlite-store.js';
import { HashEmbedder } from '../../main/backend/ingest/embedder.js';
import { IngestPipeline } from '../../main/backend/ingest/pipeline.js';
import { DEFAULT_INGEST_CONFIG } from '../../main/backend/ingest/config.js';
import { createRetrievalSurface } from '../../main/backend/retrieval/hybrid.js';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';
import { dropV7DocumentGenerations } from './fixtures/drop-v7-document-generations.js';

const itReal = nativeDepsIt('documents-delete-and-citation-provenance');
const token = 'document-provenance-test';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

// A real two-page PDF with a conventional cross-reference table. ASCII keeps
// byte offsets identical to string offsets and avoids a fixture generator dependency.
function pdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    stream('Ordinary introductory material about apples and pears.'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
    stream('Quasarotter reconciliation ledger contains the distinctive answer.'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let data = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(data)); data += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(data);
  data += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) data += `${String(offset).padStart(10, '0')} 00000 n \n`;
  data += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(data, 'ascii');
}
function stream(text: string): string {
  const body = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  return `<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}\nendstream`;
}

describe('document provenance and deletion', () => {
  itReal('cites the winning PDF page and deletes only an unclaimed document', { timeout: 60_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-provenance-'));
    dirs.push(dir);
    const store = openStore({ dbPath: path.join(dir, 'store.db'), dims: 8 });
    const embedder = new HashEmbedder({ dims: 8 });
    const pipeline = new IngestPipeline({ store, embedder, config: DEFAULT_INGEST_CONFIG });
    let server: ReturnType<typeof createBackendServer> | undefined;
    try {
      expect(store.schemaVersion).toBe(7);
      expect(await pipeline.ingestFile({ name: 'two-pages.pdf', data: pdf() })).toMatchObject({ success: true });
      expect((await pipeline.ingestFile({ name: 'other.txt', data: Buffer.from('Unrelated surviving notes about badgers.') })).success).toBe(true);
      const db = store.db;
      const doc = db.prepare("SELECT id FROM docs WHERE path = 'two-pages.pdf'").get() as { id: string };
      const generation = (db.prepare('SELECT generation FROM document_generations WHERE doc_id = ?').get(doc.id) as { generation: string }).generation;
      const other = db.prepare("SELECT id FROM docs WHERE path = 'other.txt'").get() as { id: string };
      const otherChunks = db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(other.id);
      const chunks = db.prepare('SELECT id, text, page_number FROM chunks WHERE doc_id = ? ORDER BY chunk_index').all(doc.id) as Array<{ id: string; text: string; page_number: number }>;
      expect(chunks.some((chunk) => chunk.page_number === 1)).toBe(true);
      const second = chunks.find((chunk) => chunk.text.includes('Quasarotter'));
      expect(second?.page_number).toBe(2);
      const surface = createRetrievalSurface({ store, embedder, reranker: { score: async (_q: string, texts: string[]) => texts.map((text) => text.includes('Quasarotter') ? 0.99 : 0.01) }, config: { relevanceFloor: 0.1 } });
      const engine = new StubEngine();
      engine.attachRetrievalSurface(surface);
      server = createBackendServer({ guard: createLoopbackGuard({ token }), tokenHeaderName: 'X-Desktop-Token', engine, getDocumentStore: () => store });
      const port = await listenOnRandomPort(server);
      const request = (route: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { 'x-desktop-token': token, 'content-type': 'application/json' } });
      const ask = await request('/ask', { method: 'POST', body: JSON.stringify({ question: 'Quasarotter reconciliation ledger' }) });
      expect(ask.status).toBe(200);
      const answer = await ask.json() as { citations: Array<{ page: number; excerpt: string }> };
      const citation = answer.citations.find((item) => item.page === 2);
      expect(citation).toBeDefined();
      expect(citation?.excerpt.length).toBeGreaterThan(0);
      expect(citation?.excerpt.length).toBeLessThanOrEqual(600);
      expect(second?.text).toContain(citation?.excerpt);

      // A separate pack claim protects the whole document and all its rows.
      db.prepare("INSERT INTO packs (id, name, version, published_at, source_class, active) VALUES ('protected', 'Protected', '1', '2026-01-01', 'bundled', 1)").run();
      db.prepare("INSERT INTO doc_claims (doc_id, claimant) VALUES (?, 'pack:protected')").run(doc.id);
      const deleteRoute = `/documents/${encodeURIComponent(doc.id)}?generation=${encodeURIComponent(generation)}`;
      expect((await request(deleteRoute, { method: 'DELETE' })).status).toBe(409);
      expect(db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(doc.id)).toHaveLength(chunks.length);
      db.prepare("DELETE FROM doc_claims WHERE doc_id = ? AND claimant = 'pack:protected'").run(doc.id);
      // A failure after child-row deletion must roll the entire operation back.
      db.exec("CREATE TRIGGER refuse_document_delete BEFORE DELETE ON docs BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
      const failed = await request(deleteRoute, { method: 'DELETE' });
      expect(failed.status).toBeGreaterThanOrEqual(500);
      expect(db.prepare('SELECT id FROM docs WHERE id = ?').get(doc.id)).toBeDefined();
      for (const chunk of chunks) {
        expect(db.prepare('SELECT id FROM chunks WHERE id = ?').get(chunk.id)).toBeDefined();
        expect(db.prepare('SELECT chunk_id FROM embeddings WHERE chunk_id = ?').get(chunk.id)).toBeDefined();
        expect(db.prepare('SELECT chunk_id FROM chunks_fts WHERE chunk_id = ?').get(chunk.id)).toBeDefined();
      }
      db.exec('DROP TRIGGER refuse_document_delete');
      const deleted = await request(deleteRoute, { method: 'DELETE' });
      expect([200, 204]).toContain(deleted.status);
      expect(db.prepare('SELECT id FROM docs WHERE id = ?').get(doc.id)).toBeUndefined();
      for (const chunk of chunks) {
        expect(db.prepare('SELECT id FROM chunks WHERE id = ?').get(chunk.id)).toBeUndefined();
        expect(db.prepare('SELECT chunk_id FROM embeddings WHERE chunk_id = ?').get(chunk.id)).toBeUndefined();
        expect(db.prepare('SELECT chunk_id FROM chunks_fts WHERE chunk_id = ?').get(chunk.id)).toBeUndefined();
      }
      const listing = await (await request('/documents')).json() as { documents: Array<{ id: string }> };
      expect(listing.documents.some((item) => item.id === 'two-pages.pdf')).toBe(false);
      expect(db.prepare('SELECT id FROM docs WHERE id = ?').get(other.id)).toBeDefined();
      expect(db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(other.id)).toEqual(otherChunks);
      expect(db.prepare("SELECT claimant FROM doc_claims WHERE doc_id = ? AND claimant = 'user'").get(other.id)).toBeDefined();
    } finally {
      if (server) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
      store.close();
    }
  });

  itReal('upgrades an existing v5 store without losing documents or search rows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-v5-migration-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'store.db');
    let store = openStore({ dbPath, dims: 8 });
    let docId: string;
    let chunkIds: Array<{ id: string }>;
    try {
      const pipeline = new IngestPipeline({ store, embedder: new HashEmbedder({ dims: 8 }), config: DEFAULT_INGEST_CONFIG });
      expect((await pipeline.ingestFile({ name: 'legacy.txt', data: Buffer.from('Legacy migration searchable octopus.') })).success).toBe(true);
      docId = (store.db.prepare("SELECT id FROM docs WHERE path = 'legacy.txt'").get() as { id: string }).id;
      chunkIds = store.db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(docId) as Array<{ id: string }>;
      expect(chunkIds.length).toBeGreaterThan(0);
      // Reconstruct the v5 shape from the current schema, retaining real data.
      dropV7DocumentGenerations(store.db);
      const columns = store.db.prepare('PRAGMA table_info(chunks)').all() as Array<{ name: string }>;
      if (columns.some((column) => column.name === 'page_number')) store.db.exec('ALTER TABLE chunks DROP COLUMN page_number');
      store.db.prepare("UPDATE meta SET value = '5' WHERE key = 'schema_version'").run();
    } finally { store.close(); }
    store = openStore({ dbPath, dims: 8 });
    try {
      expect(store.schemaVersion).toBe(7);
      expect(store.db.prepare('SELECT id FROM docs WHERE id = ?').get(docId!)).toBeDefined();
      expect(store.db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(docId!)).toEqual(chunkIds!);
      for (const chunk of chunkIds!) {
        expect(store.db.prepare('SELECT page_number FROM chunks WHERE id = ?').get(chunk.id)).toEqual({ page_number: null });
        expect(store.db.prepare('SELECT chunk_id FROM embeddings WHERE chunk_id = ?').get(chunk.id)).toBeDefined();
        expect(store.db.prepare('SELECT chunk_id FROM chunks_fts WHERE chunk_id = ?').get(chunk.id)).toBeDefined();
      }
      expect(store.db.prepare("SELECT claimant FROM doc_claims WHERE doc_id = ? AND claimant = 'user'").get(docId!)).toBeDefined();
    } finally { store.close(); }
  });

  itReal('same-path replacement preserves a pack-claimed old revision and its search rows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-replacement-'));
    dirs.push(dir);
    const store = openStore({ dbPath: path.join(dir, 'store.db'), dims: 8 });
    try {
      const pipeline = new IngestPipeline({ store, embedder: new HashEmbedder({ dims: 8 }), config: DEFAULT_INGEST_CONFIG });
      expect((await pipeline.ingestFile({ name: 'revision.txt', data: Buffer.from('Old revision protected by pack.') })).success).toBe(true);
      const db = store.db;
      const old = db.prepare("SELECT id FROM docs WHERE path = 'revision.txt'").get() as { id: string };
      const chunks = db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(old.id) as Array<{ id: string }>;
      db.prepare("INSERT INTO packs (id, name, version, published_at, source_class, active) VALUES ('protected', 'Protected', '1', '2026-01-01', 'bundled', 1)").run();
      db.prepare("INSERT INTO doc_claims (doc_id, claimant) VALUES (?, 'pack:protected')").run(old.id);
      expect((await pipeline.ingestFile({ name: 'revision.txt', data: Buffer.from('New revision user owned.') })).success).toBe(true);
      expect(db.prepare('SELECT id FROM docs WHERE id = ?').get(old.id)).toBeDefined();
      expect(db.prepare('SELECT claimant FROM doc_claims WHERE doc_id = ?').all(old.id)).toEqual([{ claimant: 'pack:protected' }]);
      expect(db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(old.id)).toEqual(chunks);
      for (const chunk of chunks) expect(db.prepare('SELECT chunk_id FROM chunks_fts WHERE chunk_id = ?').get(chunk.id)).toBeDefined();
      const revisions = db.prepare("SELECT id FROM docs WHERE path = 'revision.txt'").all() as Array<{ id: string }>;
      const replacement = revisions.find((row) => row.id !== old.id);
      expect(replacement).toBeDefined();
      expect(db.prepare("SELECT claimant FROM doc_claims WHERE doc_id = ? AND claimant = 'user'").get(replacement?.id)).toBeDefined();
    } finally { store.close(); }
  });
});
