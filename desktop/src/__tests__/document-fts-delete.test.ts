import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { deleteDocument } from '../../main/backend/store/document-surface.js';
import { openStore } from '../../main/backend/store/sqlite-store.js';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';

const itReal = nativeDepsIt('document-fts-delete');

itReal('deletes a document’s FTS rows with one statement and preserves unrelated rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'document-fts-delete-'));
  try {
    const store = openStore({ dbPath: path.join(dir, 'store.db'), dims: 8 });
    try {
      const { db } = store;
      const insertDoc = db.prepare('INSERT INTO docs (id, path, sha256, source_class) VALUES (?, ?, ?, ?)');
      const insertClaim = db.prepare("INSERT INTO doc_claims (doc_id, claimant) VALUES (?, 'user')");
      const insertChunk = db.prepare('INSERT INTO chunks (id, doc_id, chunk_index, text, content_hash) VALUES (?, ?, ?, ?, ?)');
      const insertFts = db.prepare('INSERT INTO chunks_fts (chunk_id, text) VALUES (?, ?)');
      for (const [docId, sha] of [['target', 'a'.repeat(64)], ['keep', 'b'.repeat(64)]] as const) {
        insertDoc.run(docId, `${docId}.txt`, sha, 'general');
        insertClaim.run(docId);
        for (let index = 0; index < 3; index += 1) {
          const id = `${docId}-${index}`;
          insertChunk.run(id, docId, index, docId, sha);
          insertFts.run(id, docId);
        }
      }

      const prepare = vi.spyOn(db, 'prepare');
      try {
        const generation = db.prepare('SELECT generation FROM document_generations WHERE doc_id = ?').get('target') as { generation: string };
        expect(deleteDocument(store, 'target', generation.generation)).toBe('deleted');
        expect(prepare.mock.calls.filter(([sql]) => sql.startsWith('DELETE FROM chunks_fts'))).toHaveLength(1);
      } finally {
        prepare.mockRestore();
      }
      expect(db.prepare('SELECT chunk_id FROM chunks_fts ORDER BY chunk_id').all()).toEqual([
        { chunk_id: 'keep-0' }, { chunk_id: 'keep-1' }, { chunk_id: 'keep-2' },
      ]);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
