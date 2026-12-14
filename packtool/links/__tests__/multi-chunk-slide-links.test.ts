// multi-chunk-slide-links.test.ts — AC3 acceptance check (issue #411).
//
// ONE slide can be carried by SEVERAL training chunks (one slide document
// split into multiple chunks, or two training documents that resolve to the
// same Storyline slide id). The link kernel therefore sees the SAME slide_id
// more than once for one doc chunk. Before the fix both twins ranked the raw
// candidate list, so the duplicate pair survived into the top-K slice:
//   - the two rows carry the same (chunk_id, slide_id) and violate the links
//     table PRIMARY KEY, and
//   - the duplicate CROWDED OUT a distinct slide that belonged in the top-K.
//
// The frozen contract this file freezes:
//   - one row per (chunk_id, slide_id): duplicates collapse BEFORE the top-K
//     slice, keeping the MAXIMUM score for the duplicated slide;
//   - distinct slides are not crowded out;
//   - ranks are contiguous 1..n over the kept rows;
//   - the rows really insert into a store whose links table has
//     PRIMARY KEY (chunk_id, slide_id) — and the INSERT OR REPLACE shortcut
//     (which would silently drop a row and keep the LOWER score) FAILS here;
//   - the packtool kernel (links/compute-links.ts) and the desktop runtime
//     twin (desktop/main/backend/store/links.ts) agree row for row.
//
// RED AT BASE, GREEN AFTER THE FIX (frozen acceptance contract).
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeDocSlideLinks,
  type LinkChunk,
  type LinkRow,
  type LinkSlide,
} from '../compute-links.js';
import { openStoreWithSchema } from '../../build/index-writer.js';
import { recomputeLinksForDocs } from '../../../desktop/main/backend/store/links.js';

const require = createRequire(import.meta.url);
interface TestDb {
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  exec(sql: string): void;
  close(): void;
}
const Database = require('better-sqlite3') as new (dbPath: string) => TestDb;

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DIMS = 8;
const COMPUTED_AT = '2026-12-13T00:00:00.000Z';

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDb(): TestDb {
  const dir = mkdtempSync(join(tmpdir(), 'ac3-links-'));
  scratchDirs.push(dir);
  return openStoreWithSchema(join(dir, 'store.db'), DIMS, REPO_ROOT);
}

// ---------------------------------------------------------------------------
// Fixture: one doc chunk, ONE slide id carried twice, one distinct slide.
//
// cos(chunk, S1-second) = 0.6   (listed first to catch first-seen-wins)
// cos(chunk, S1-first)  = 0.8   (the higher of the two S1 scores)
// cos(chunk, S2)        = 0.28
//
// topK = 2: the correct result keeps S1 (0.8) and S2 (0.28). The defect
// keeps S1 twice (0.8 and 0.6) and drops S2.
// ---------------------------------------------------------------------------
const CHUNK_VECTOR = [1, 0, 0, 0, 0, 0, 0, 0];
const S1_FIRST_VECTOR = [0.8, 0.6, 0, 0, 0, 0, 0, 0];
const S1_SECOND_VECTOR = [0.6, 0.8, 0, 0, 0, 0, 0, 0];
const S2_VECTOR = [0.28, 0.96, 0, 0, 0, 0, 0, 0];

const SLIDES: LinkSlide[] = [
  { slideId: 'S1', vector: S1_SECOND_VECTOR },
  { slideId: 'S1', vector: S1_FIRST_VECTOR },
  { slideId: 'S2', vector: S2_VECTOR },
];
const CHUNKS: LinkChunk[] = [{ chunkId: 'chunk-1', packId: 'pack-1', vector: CHUNK_VECTOR }];
const OPTIONS = { threshold: 0.1, topK: 2, now: () => COMPUTED_AT };

function computeRows(): LinkRow[] {
  return computeDocSlideLinks(CHUNKS, SLIDES, OPTIONS);
}

/** Seed the store: two training docs sharing the slide id S1, one general doc. */
function seedStore(db: TestDb): { generalDocId: string; generalChunkId: string } {
  const insertDoc = db.prepare(
    'INSERT INTO docs (id, source_class, path, sha256) VALUES (?, ?, ?, ?)',
  );
  const insertChunk = db.prepare(
    'INSERT INTO chunks (id, doc_id, chunk_index, text, content_hash) VALUES (?, ?, ?, ?, ?)',
  );
  const insertEmbedding = db.prepare('INSERT INTO embeddings (chunk_id, embedding) VALUES (?, ?)');
  const training: Array<[string, string, number[]]> = [
    ['doc-slide-1', 'docs/slide-001-S1.json', S1_FIRST_VECTOR],
    ['doc-slide-2', 'docs/slide-002-S1.json', S1_SECOND_VECTOR],
    ['doc-slide-3', 'docs/slide-003-S2.json', S2_VECTOR],
  ];
  for (const [docId, docPath, vector] of training) {
    insertDoc.run(docId, 'training', docPath, `sha-${docId}`);
    insertChunk.run(`chunk-${docId}`, docId, 0, `text ${docId}`, `hash-${docId}`);
    insertEmbedding.run(`chunk-${docId}`, JSON.stringify(vector));
  }
  insertDoc.run('doc-general', 'general', 'notes/general.txt', 'sha-doc-general');
  insertChunk.run('chunk-1', 'doc-general', 0, 'general text', 'hash-general');
  insertEmbedding.run('chunk-1', JSON.stringify(CHUNK_VECTOR));
  return { generalDocId: 'doc-general', generalChunkId: 'chunk-1' };
}

function linkRows(db: TestDb, chunkId: string): Array<{ slide_id: string; score: number; rank: number }> {
  return db
    .prepare('SELECT slide_id, score, rank FROM links WHERE chunk_id = ? ORDER BY rank')
    .all(chunkId) as Array<{ slide_id: string; score: number; rank: number }>;
}

describe('AC3 duplicate slide ids collapse before the top-K slice (issue #411)', () => {
  it('keeps one row per slide id, with the maximum score, and does not crowd out a distinct slide', () => {
    const rows = computeRows();
    // One row per slide id: no (chunk_id, slide_id) pair may repeat.
    const pairs = rows.map((row) => `${row.chunk_id}|${row.slide_id}`);
    expect(new Set(pairs).size).toBe(pairs.length);
    // The distinct slide is NOT crowded out by the duplicate.
    expect(rows.map((row) => row.slide_id).sort()).toEqual(['S1', 'S2']);
    // The duplicated slide keeps its MAXIMUM score.
    const s1 = rows.find((row) => row.slide_id === 'S1');
    expect(s1).toBeDefined();
    expect(Number(s1?.score)).toBeCloseTo(0.8, 12);
    // Ranks are contiguous 1..n over the kept rows.
    expect(rows.map((row) => row.rank).sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it('orders equal-score slides by slide id, independent of candidate order', () => {
    const rows = computeDocSlideLinks(
      CHUNKS,
      [
        { slideId: 'S3', vector: S2_VECTOR },
        { slideId: 'S2', vector: S2_VECTOR },
      ],
      { ...OPTIONS, topK: 2 },
    );
    expect(rows.map((row) => row.slide_id)).toEqual(['S2', 'S3']);
  });

  it('inserts the computed rows into a store whose links table has PRIMARY KEY (chunk_id, slide_id)', () => {
    const db = makeDb();
    try {
      const { generalChunkId } = seedStore(db);
      const rows = computeRows();
      const insert = db.prepare(
        'INSERT INTO links (chunk_id, slide_id, pack_id, score, rank, computed_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      // Must not raise a UNIQUE constraint error.
      for (const row of rows) {
        insert.run(row.chunk_id, row.slide_id, row.pack_id, row.score, row.rank, row.computed_at);
      }
      const stored = linkRows(db, generalChunkId);
      // Every computed row must be STORED: the INSERT OR REPLACE shortcut
      // would collapse the two S1 rows into one and keep the lower score.
      expect(stored).toHaveLength(rows.length);
      expect(stored.map((row) => row.slide_id)).toEqual(['S1', 'S2']);
      expect(Number(stored[0]?.score)).toBeCloseTo(0.8, 12);
      expect(stored.map((row) => row.rank)).toEqual([1, 2]);
    } finally {
      db.close();
    }
  });

  it('the desktop runtime twin agrees with the packtool kernel row for row', () => {
    const db = makeDb();
    try {
      const { generalDocId, generalChunkId } = seedStore(db);
      const written = recomputeLinksForDocs(db, [generalDocId], {
        threshold: 0.1,
        topK: 2,
        now: () => COMPUTED_AT,
      });
      // The twin must not raise a PRIMARY KEY violation either.
      const stored = linkRows(db, generalChunkId);
      const rows = computeRows();
      expect(stored).toHaveLength(rows.length);
      expect(stored.map((row) => row.slide_id)).toEqual(rows.map((row) => row.slide_id));
      expect(stored.map((row) => row.rank)).toEqual(rows.map((row) => row.rank));
      expect(Number(stored[0]?.score)).toBeCloseTo(Number(rows[0]?.score), 6);
      expect(Number(stored[1]?.score)).toBeCloseTo(Number(rows[1]?.score), 6);
      expect(written).toBe(rows.length);
    } finally {
      db.close();
    }
  });
});
