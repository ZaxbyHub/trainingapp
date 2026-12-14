// ingest/pipeline.ts — extract -> chunk -> embed -> write (issue #64, B6).
//
// The production writer for the B5 store (contracts/store.schema.sql).
// Identity is CONTENT-derived, never path-derived (the stale-chunk defect
// class this pipeline eradicates — see 04-root-cause.md):
//   doc id   = sha256(source file bytes)
//   chunk id = sha256(doc sha256 + ':' + chunk_index + ':' + normalized_text)
// where normalized() byte-matches contracts/tests/store-interop/run_interop.py
// (CRLF -> LF, per-line trailing whitespace stripped) so both runtimes derive
// identical ids from identical content.
//
// Write rules (frozen by the acceptance checks):
//   - content SHA-dedupe FIRST: bytes already in docs -> no-op success
//     (the user claim is still stamped — #278);
//   - then DELETE-BEFORE-REINGEST: a different revision at the same path
//     value has its doc + chunks + embeddings + fts + links rows removed
//     inside the same transaction that inserts the new revision
//     (claimant-scoped: a pack-claimed stale doc survives — #278);
//   - per-document writes are single BEGIN IMMEDIATE..COMMIT transactions;
//   - all DB work serializes on one queue (v1: one writer per store file);
//   - doc->slide links (D4/#80) are refreshed inside the same transaction —
//     links can never outlive (or lag) the chunks they reference.
// Embeddings are sized to store.dims and validated per batch — a model whose
// output width contradicts the store fails loud instead of corrupting vec0.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StoreHandle } from '../store/sqlite-store.js';
import { recomputeLinksForDocs } from '../store/links.js';
import { modelSpaceMatches } from '../packs/pack-model-id.js';
import { isSupportedFile, extractDocumentFromFile, type ExtractionPage } from './extractors.js';
import type { EmbeddingSurface } from './embedder.js';
import type { IngestConfig, IngestLimits } from './config.js';
import { TextChunker } from './text-chunker.js';
import { normalizeForSearch } from './normalize.js';

export interface IngestFileInput {
  name: string;
  data: Uint8Array;
}

export interface IngestResult {
  success: boolean;
  documents: number;
  chunks_added: number;
  message: string | null;
}

export interface BatchIngestResult {
  total_files: number;
  successful: number;
  failed: number;
  results: Array<{ filename: string; success: boolean; chunks_added?: number; error?: string }>;
}

export type IngestPhase = 'extract' | 'chunk' | 'embed' | 'write' | 'done';

export interface IngestProgress {
  docId: string;
  phase: IngestPhase;
  percent: number;
}

export interface IngestPipelineOptions {
  store: StoreHandle;
  isStoreActive?: () => boolean;
  embedder: EmbeddingSurface;
  config: IngestConfig;
  /** Extraction resource caps; omit for none (direct test constructions). */
  limits?: IngestLimits;
  onProgress?: (event: IngestProgress) => void;
  /**
   * B8 (issue #66, S3): the generation/ingestion coordination seam. When
   * present, the embed phase awaits coordination.waitForGenerationEnd()
   * before EVERY embed call — ingestion pauses while a generation runs
   * (ConcurrencyScheduler satisfies this structurally; AC4).
   */
  coordination?: {
    waitForGenerationEnd(): Promise<void>;
  };
}

/** Byte-matches run_interop.py's normalized(): CRLF->LF, trailing space strip. */
export function normalizedText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '');
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Structural subset of better-sqlite3's statement the pipeline uses. */
interface Statement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

function stmt(db: StoreHandle['db'], sql: string): Statement {
  return db.prepare(sql) as Statement;
}

export class IngestPipeline {
  private readonly chunker: TextChunker;
  private queue: Promise<unknown> = Promise.resolve();
  private modelIdRecorded = false;

  constructor(private readonly opts: IngestPipelineOptions) {
    this.chunker = new TextChunker(opts.config.chunkWordCount, opts.config.chunkOverlapWords);
  }

  private get db(): StoreHandle['db'] {
    return this.opts.store.db;
  }

  private emit(docId: string, phase: IngestPhase, percent: number): void {
    this.opts.onProgress?.({ docId, phase, percent });
  }

  /** Serialize every write behind one promise chain (single-writer invariant). */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  async ingestFile(input: IngestFileInput): Promise<IngestResult> {
    return this.enqueue(() => this.ingestOne(input));
  }

  async ingestBatch(inputs: IngestFileInput[]): Promise<BatchIngestResult> {
    const results: BatchIngestResult['results'] = [];
    let successful = 0;
    let failed = 0;
    const retainedFiles = new Map<string, Uint8Array>();
    for (const input of inputs) {
      try {
        const retained = retainedFiles.get(input.name);
        if (retained !== undefined && Buffer.compare(retained, input.data) !== 0) {
          failed += 1;
          results.push({
            filename: input.name, success: false,
            error: 'A different file with this name was already imported in this batch. Rename this file before retrying.',
          });
          continue;
        }
        const outcome = await this.enqueue(() => this.ingestOne(input));
        if (outcome.success) {
          retainedFiles.set(input.name, input.data);
          successful += 1;
          results.push({ filename: input.name, success: true, chunks_added: outcome.chunks_added });
        } else {
          failed += 1;
          results.push({ filename: input.name, success: false, error: outcome.message ?? 'ingest failed' });
        }
      } catch (err) {
        failed += 1;
        results.push({ filename: input.name, success: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { total_files: inputs.length, successful, failed, results };
  }

  async ingestDirectory(directory: string): Promise<IngestResult> {
    let entries: string[];
    try {
      // recursive readdir yields paths relative to `directory`
      entries = (await fs.promises.readdir(directory, { recursive: true })) as string[];
    } catch (err) {
      return {
        success: false,
        documents: 0,
        chunks_added: 0,
        message: `Cannot read directory: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const files = entries
      .filter((name) => isSupportedFile(name))
      .map((name) => path.join(directory, name))
      .sort();

    if (files.length === 0) {
      return { success: true, documents: 0, chunks_added: 0, message: null };
    }

    let documents = 0;
    let chunksAdded = 0;
    const failures: string[] = [];
    let cursor = 0;
    const limit = Math.max(1, this.opts.config.maxConcurrentFiles);
    const worker = async (): Promise<void> => {
      while (cursor < files.length) {
        const file = files[cursor];
        cursor += 1;
        if (file === undefined) break;
        try {
          const data = await fs.promises.readFile(file);
          const outcome = await this.enqueue(() =>
            this.ingestOne({ name: file, data: new Uint8Array(data) }),
          );
          if (outcome.success) {
            documents += outcome.documents;
            chunksAdded += outcome.chunks_added;
          } else if (outcome.message !== null) {
            failures.push(`${path.basename(file)}: ${outcome.message}`);
          }
        } catch (err) {
          // Per-file failure isolation: one unreadable file never fails the
          // directory walk — it is reported in the aggregate message.
          failures.push(`${path.basename(file)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker));

    if (failures.length > 0 && documents === 0 && chunksAdded === 0) {
      return { success: false, documents: 0, chunks_added: 0, message: failures.slice(0, 5).join('; ') };
    }
    return {
      success: true,
      documents,
      chunks_added: chunksAdded,
      message: failures.length > 0 ? failures.slice(0, 5).join('; ') : null,
    };
  }

  /**
   * Ingest one document: extract -> chunk -> embed -> write, emitting progress
   * per phase. Returns success:false (never throws) for per-file failures.
   */
  private async ingestOne(input: IngestFileInput): Promise<IngestResult> {
    if (this.opts.isStoreActive?.() === false) {
      return { success: false, documents: 0, chunks_added: 0, message: 'Document store changed during intake' };
    }
    if (input.data.length === 0) {
      return { success: false, documents: 0, chunks_added: 0, message: 'File is empty' };
    }
    const limits = this.opts.limits;
    const maxFileBytes = limits?.maxFileBytes;
    if (maxFileBytes !== undefined && input.data.length > maxFileBytes) {
      return {
        success: false,
        documents: 0,
        chunks_added: 0,
        message: `file too large (${input.data.length} bytes; per-file cap ${maxFileBytes})`,
      };
    }

    const docId = sha256Hex(Buffer.from(input.data));
    this.emit(docId, 'extract', 5);

    // Write the uploaded/modified bytes through so extraction reads the exact
    // content being identified, then extract from the temp file (extractors
    // are path-based and library-backed).
    const extension = path.extname(input.name).toLowerCase();
    let extracted: { text: string; pages?: ExtractionPage[] };
    try {
      extracted = await this.extractFromBytes(input.data, extension);
    } catch (err) {
      return {
        success: false,
        documents: 0,
        chunks_added: 0,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (extracted.text.trim().length === 0) {
      return { success: false, documents: 0, chunks_added: 0, message: 'no extractable text' };
    }
    const maxTextChars = limits?.maxTextChars;
    if (maxTextChars !== undefined && extracted.text.length > maxTextChars) {
      return {
        success: false,
        documents: 0,
        chunks_added: 0,
        message: `extracted text (${extracted.text.length} chars) exceeds the per-document cap (${maxTextChars} chars)`,
      };
    }

    this.emit(docId, 'chunk', 30);
    const chunks = this.chunker.chunkText(extracted.text, path.basename(input.name), extracted.pages);
    if (chunks.length === 0) {
      return { success: false, documents: 0, chunks_added: 0, message: 'no chunks produced' };
    }

    this.emit(docId, 'embed', 55);
    // B8 (issue #66, AC4): pause before embed-heavy work while a generation
    // is in flight — the awaited seam resolves the moment no generation runs.
    await this.opts.coordination?.waitForGenerationEnd();
    let vectors: number[][];
    try {
      vectors = await this.opts.embedder.embed(chunks.map((c) => c.text));
    } catch (err) {
      return {
        success: false,
        documents: 0,
        chunks_added: 0,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    if (vectors.length !== chunks.length) {
      return {
        success: false,
        documents: 0,
        chunks_added: 0,
        message: `embedder returned ${vectors.length} vectors for ${chunks.length} chunks`,
      };
    }
    const dims = this.opts.store.dims;
    for (const vector of vectors) {
      if (vector.length !== dims) {
        return {
          success: false,
          documents: 0,
          chunks_added: 0,
          message: `embedding width ${vector.length} does not match store dims ${dims}`,
        };
      }
    }

    this.emit(docId, 'write', 80);
    if (this.opts.isStoreActive?.() === false) {
      return { success: false, documents: 0, chunks_added: 0, message: 'Document store changed during intake' };
    }
    const inserted = this.writeDocument(docId, input.name, extracted, chunks, vectors);
    this.emit(docId, 'done', 100);
    return inserted;
  }

  /** Materialize bytes to a temp file of the right extension and extract. */
  private async extractFromBytes(data: Uint8Array, extension: string): Promise<{ text: string; pages?: ExtractionPage[] }> {
    if (extension === '.txt' || extension === '.md') {
      return { text: Buffer.from(data).toString('utf8') };
    }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'b6-ingest-'));
    let tempFile: string | null = null;
    try {
      tempFile = path.join(tempDir, `source${extension || '.bin'}`);
      fs.writeFileSync(tempFile, data);
      const maxZipBytes = this.opts.limits?.maxZipBytes;
      return await extractDocumentFromFile(tempFile, maxZipBytes === undefined ? {} : { maxZipBytes });
    } finally {
      try {
        if (tempFile !== null) fs.rmSync(tempFile, { force: true });
        fs.rmdirSync(tempDir);
      } catch {
        // best-effort cleanup; the temp dir lives under the process dir
      }
    }
  }

  /**
   * Transactional write: content dedupe -> path-collision delete -> insert.
   * Returns documents:1/chunks_added:N for a new doc, documents:0 for a
   * content-dedupe no-op.
   */
  private writeDocument(
    docId: string,
    docPath: string,
    extracted: { text: string; pages?: ExtractionPage[] },
    chunks: Array<{ text: string; chunkIndex: number; page?: number }>,
    vectors: number[][],
  ): IngestResult {
    const db = this.db;
    const existing = db
      .prepare('SELECT id FROM docs WHERE sha256 = ?')
      .get(docId) as { id: string } | undefined;
    if (existing !== undefined) {
      // Content dedupe: identical bytes are already in the corpus. First-seen
      // path provenance wins; re-ingesting identical bytes is a no-op for
      // content. #278: the USER now also claims the existing doc (keyed on
      // the store row id, not the sha) — a pack-owned doc the user re-uploads
      // survives that pack's removal. A single INSERT OR IGNORE is atomic on
      // its own; a failure degrades to the per-file failure result like any
      // other write.
      try {
        stmt(db, 'INSERT OR IGNORE INTO doc_claims (doc_id, claimant) VALUES (?, ?)').run(
          existing.id,
          'user',
        );
      } catch (err) {
        return {
          success: false,
          documents: 0,
          chunks_added: 0,
          message: err instanceof Error ? err.message : String(err),
        };
      }
      return { success: true, documents: 0, chunks_added: 0, message: null };
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const storeModel = stmt(db, "SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as
        | { value: string }
        | undefined;
      const existingChunks = stmt(db, 'SELECT COUNT(*) AS n FROM chunks').get() as { n: number };
      if (existingChunks.n > 0 && !(storeModel?.value ?? '').trim()) {
        throw new Error('populated library has no embedding model stamp; clear and rebuild the library before adding content');
      }
      if (existingChunks.n > 0 && !modelSpaceMatches(storeModel?.value ?? '', this.opts.embedder.modelId)) {
        throw new Error(`embedding model '${this.opts.embedder.modelId}' does not match the populated store model '${storeModel?.value ?? ''}'`);
      }
      // DELETE-BEFORE-REINGEST: an older revision of the same path must not
      // retain chunks. Cascades manually: SQLite never enforces foreign keys
      // on the vec0/fts5 VIRTUAL tables, and on ordinary tables foreign_keys
      // is OFF by default (ON only on a connection that ran the v2->v3
      // migration ladder - store/migrate.ts) - so the manual ordering is
      // load-bearing in both pragma states.
      // #278: the cascade is claimant-'user'-scoped — the stale doc's USER
      // claim is released first and its content is deleted only when no
      // other claimant remains, so a pack-claimed stale doc SURVIVES the
      // user's replacement (the fresh revision inserts its own new row).
      const staleDocs = stmt(db, 'SELECT id FROM docs WHERE path = ? AND id != ?').all(docPath, docId) as Array<{
        id: string;
      }>;
      for (const doc of staleDocs) {
        stmt(db, "DELETE FROM doc_claims WHERE doc_id = ? AND claimant = 'user'").run(doc.id);
        const remaining = stmt(db, 'SELECT COUNT(*) AS n FROM doc_claims WHERE doc_id = ?').get(doc.id) as
          | { n: number }
          | undefined;
        if ((remaining?.n ?? 0) > 0) continue;
        const chunkIds = stmt(db, 'SELECT id FROM chunks WHERE doc_id = ?').all(doc.id) as Array<{ id: string }>;
        for (const chunk of chunkIds) {
          stmt(db, 'DELETE FROM embeddings WHERE chunk_id = ?').run(chunk.id);
          stmt(db, 'DELETE FROM chunks_fts WHERE chunk_id = ?').run(chunk.id);
          // D4/#80: links are a third derived table keyed by chunk id - the
          // stale cascade must clear them: with foreign_keys OFF they would
          // orphan, and with foreign_keys ON (a connection that ran the
          // v2->v3 ladder) the stale row would abort the delete.
          stmt(db, 'DELETE FROM links WHERE chunk_id = ?').run(chunk.id);
        }
        stmt(db, 'DELETE FROM chunks WHERE doc_id = ?').run(doc.id);
        stmt(db, 'DELETE FROM docs WHERE id = ?').run(doc.id);
      }

      stmt(db, "INSERT INTO docs (id, source_class, path, sha256) VALUES (?, 'general', ?, ?)").run(
        docId,
        docPath,
        docId,
      );
      stmt(db, 'INSERT OR IGNORE INTO doc_claims (doc_id, claimant) VALUES (?, ?)').run(docId, 'user');

      const insertChunk = stmt(
        db,
        'INSERT INTO chunks (id, doc_id, chunk_index, text, content_hash) VALUES (?, ?, ?, ?, ?)',
      );
      const insertVector = stmt(db, 'INSERT INTO embeddings (chunk_id, embedding) VALUES (?, ?)');
      const insertFts = stmt(db, 'INSERT INTO chunks_fts (chunk_id, text) VALUES (?, ?)');
      for (const chunk of chunks) {
        const normalized = normalizedText(chunk.text);
        const chunkId = sha256Hex(`${docId}:${chunk.chunkIndex}:${normalized}`);
        insertChunk.run(chunkId, docId, chunk.chunkIndex, chunk.text, sha256Hex(normalized));
        insertVector.run(chunkId, JSON.stringify(vectors[chunk.chunkIndex] ?? []));
        insertFts.run(chunkId, normalizeForSearch(chunk.text));
      }

      // D4/#80: refresh the doc's links inside the SAME transaction so a
      // crash can never leave links lagging or orphaned relative to chunks.
      // No-op write when the store holds no active training slides.
      recomputeLinksForDocs(db, [docId]);

      if (!this.modelIdRecorded && existingChunks.n === 0) {
        stmt(db, "UPDATE meta SET value = ? WHERE key = 'embedding_model_id'").run(this.opts.embedder.modelId);
      }

      db.exec('COMMIT');
      // Only mark the meta write as durable AFTER COMMIT succeeds: a failed
      // transaction must leave the flag unset so the next write retries it
      // (PRR-004: the flag used to be set pre-COMMIT and a rollback left
      // meta.embedding_model_id empty for the pipeline's lifetime).
      this.modelIdRecorded = true;
      return { success: true, documents: 1, chunks_added: chunks.length, message: null };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The connection is unusable after some failures; surface the cause.
      }
      return {
        success: false,
        documents: 0,
        chunks_added: 0,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
