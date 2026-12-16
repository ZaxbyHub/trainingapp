// store/document-surface.ts — the B6 document surface the engine delegates to
// (issue #64).
//
// Bridges the frozen EngineSurface document methods (listDocuments /
// clearDocuments / ingestDirectory / ingestFile / ingestBatch) onto the B5
// store through IngestPipeline. The host owns the store handle and passes
// getStore/setStore accessors so this surface can also perform Clear Cache:
// close the handle, delete the .sqlite/.sqlite-wal/.sqlite-shm files, and
// re-initialize an empty schema at the SAME path (DELETE /documents keeps
// serving without a restart). Clear Cache targets the ACTIVE profile's store
// only — sibling profiles in named mode are untouched.
//
// With no store attached (getStore() === null — the B3 conformance mode), the
// surface preserves the pre-B6 stub semantics verbatim: honest failure with
// the owning-issue message, empty document lists.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { journalDestructiveTransition } from '../audit-outbox.js';
import type { StoreHandle } from './sqlite-store.js';
import { openStore, StoreUnavailableError } from './sqlite-store.js';
import {
  IngestPipeline,
  type BatchIngestResult,
  type IngestFileInput,
  type IngestProgress,
  type IngestResult,
} from '../ingest/pipeline.js';
import type { EmbeddingSurface } from '../ingest/embedder.js';
import type { IngestConfig, IngestLimits } from '../ingest/config.js';

const DOCUMENT_GENERATION_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isCanonicalDocumentGeneration(value: unknown): value is string {
  return typeof value === 'string' && DOCUMENT_GENERATION_V4.test(value);
}

export function deleteDocument(
  store: StoreHandle,
  identifier: string,
  expectedGeneration: string,
): 'deleted' | 'not_found' | 'conflict' | 'stale_generation' {
  const db = store.db;
  db.exec('BEGIN IMMEDIATE');
  try {
    const marker = db.prepare("SELECT value FROM meta WHERE key = 'doc_claims_reconciled'").get() as { value: string } | undefined;
    if (marker?.value !== 'done') { db.exec('COMMIT'); return 'conflict'; }
    const byId = db.prepare('SELECT d.id, d.pack_id, dg.generation FROM docs d LEFT JOIN document_generations dg ON dg.doc_id = d.id WHERE d.id = ?').get(identifier) as { id: string; pack_id: string | null; generation: string | null } | undefined;
    const matches = byId ? [byId] : db.prepare('SELECT d.id, d.pack_id, dg.generation FROM docs d LEFT JOIN document_generations dg ON dg.doc_id = d.id WHERE d.path = ?').all(identifier) as Array<{ id: string; pack_id: string | null; generation: string | null }>;
    if (matches.length === 0) { db.exec('COMMIT'); return 'not_found'; }
    if (matches.length !== 1) { db.exec('COMMIT'); return 'conflict'; }
    const doc = matches[0]!;
    const claims = db.prepare('SELECT claimant FROM doc_claims WHERE doc_id = ?').all(doc.id) as Array<{ claimant: string }>;
    if (claims.some((claim) => claim.claimant !== 'user') || (claims.length === 0 && doc.pack_id !== null)) { db.exec('COMMIT'); return 'conflict'; }
    if (!isCanonicalDocumentGeneration(doc.generation) || doc.generation !== expectedGeneration) {
      db.exec('COMMIT');
      return 'stale_generation';
    }
    const chunks = db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(doc.id) as Array<{ id: string }>;
    // FTS5 does not index chunk_id. Scan the FTS table once per document.
    db.prepare('DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = ?)').run(doc.id);
    for (const chunk of chunks) {
      db.prepare('DELETE FROM links WHERE chunk_id = ?').run(chunk.id);
      db.prepare('DELETE FROM embeddings WHERE chunk_id = ?').run(chunk.id);
    }
    db.prepare('DELETE FROM doc_claims WHERE doc_id = ?').run(doc.id);
    db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(doc.id);
    db.prepare('DELETE FROM docs WHERE id = ?').run(doc.id);
    db.exec('COMMIT');
    return 'deleted';
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export interface DocumentSurface {
  listDocuments(): Promise<{ documents: Array<{ id: string; chunk_count: number; doc_id?: string; can_delete?: boolean; generation?: string }>; total: number }>;
  clearDocuments(): Promise<void>;
  ingestDirectory(directory: string): Promise<IngestResult>;
  ingestFile(input?: IngestFileInput): Promise<IngestResult>;
  ingestBatch(inputs?: IngestFileInput[]): Promise<BatchIngestResult>;
  /**
   * The CONFIGURED embedder's id — what this process would use to embed text
   * right now. NOT necessarily what built the stored vectors; see
   * `vectorsEmbeddingModelId` (issue #198).
   */
  readonly embedderModelId: string;
  /**
   * The model that actually BUILT THE STORED VECTORS, read from
   * meta.embedding_model_id. Empty string when no vector has ever been written
   * (the schema seeds the key to ''), so callers must fall back to
   * `embedderModelId` rather than report an empty id.
   *
   * The two diverge exactly when a prebuilt-index pack is installed into an
   * EMPTY store: `importPrebuiltIndex` stamps the SHIPPED index's model into
   * meta, and `readPrebuiltIndex` only refuses a model mix once the store has
   * chunks. Reporting only `embedderModelId` there attributes an eval result
   * to an embedding space that did not produce the vectors.
   *
   * Required rather than optional so no implementation can silently omit it
   * and keep reporting the configured id forever.
   */
  readonly vectorsEmbeddingModelId: string;
}

export interface StoreDocumentSurfaceOptions {
  getStore: () => StoreHandle | null;
  /** Install a replacement handle (Clear Cache re-initialization). */
  setStore: (handle: StoreHandle | null) => void;
  embedder: EmbeddingSurface;
  config: IngestConfig;
  /** Extraction resource caps; omitted limits disable the caps. */
  limits?: IngestLimits;
  /** Schema root for re-initialization; discovered when omitted. */
  repoRoot?: string;
  onProgress?: (event: IngestProgress) => void;
  /** B8 (issue #66, S3): forwarded to the pipeline — the embed phase awaits
   *  this before embed-heavy work while a generation runs (ConcurrencyScheduler
   *  satisfies it structurally). */
  coordination?: {
    waitForGenerationEnd(): Promise<void>;
  };
}

export class StoreDocumentSurface implements DocumentSurface {
  private pipeline: IngestPipeline | null = null;
  private clearInFlight: Promise<void> | null = null;
  private acceptsClears = true;
  private resetTarget: Pick<StoreHandle, 'dbPath' | 'dims'> | null = null;

  constructor(private readonly opts: StoreDocumentSurfaceOptions) {}

  get embedderModelId(): string {
    return this.opts.embedder.modelId;
  }

  /**
   * Read meta.embedding_model_id — the model the stored vectors were actually
   * built with (issue #198). Deliberately NOT `this.opts.embedder.modelId`:
   * those diverge after a prebuilt-index pack lands in an empty store, and the
   * whole point is to report the one that produced the vectors.
   *
   * Returns '' when there is no store or no row, matching the schema's seeded
   * empty value; callers fall back to `embedderModelId`.
   */
  get vectorsEmbeddingModelId(): string {
    const store = this.opts.getStore();
    if (store === null) return '';
    try {
      const row = store.db
        .prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'")
        .get() as { value: string } | undefined;
      return row?.value ?? '';
    } catch {
      // A store without a meta table (pre-schema file mid-migration) reports
      // "unknown" rather than throwing: this is a reporting field, and the
      // caller has a correct fallback.
      return '';
    }
  }

  private getPipeline(store: StoreHandle): IngestPipeline {
    if (this.pipeline === null) {
      this.pipeline = new IngestPipeline({
        store,
        isStoreActive: () => this.opts.getStore() === store,
        embedder: this.opts.embedder,
        config: this.opts.config,
        ...(this.opts.limits ? { limits: this.opts.limits } : {}),
        onProgress: this.opts.onProgress,
        ...(this.opts.coordination ? { coordination: this.opts.coordination } : {}),
      });
    }
    return this.pipeline;
  }

  async listDocuments(): Promise<{ documents: Array<{ id: string; chunk_count: number; doc_id?: string; can_delete?: boolean; generation?: string }>; total: number }> {
    const store = this.opts.getStore();
    if (store === null) {
      if (this.clearInFlight !== null || this.resetTarget !== null) throw new StoreUnavailableError();
      return { documents: [], total: 0 };
    }
    const rows = store.db
      .prepare(
        "SELECT d.path AS path, d.id AS doc_id, dg.generation AS generation, COUNT(c.id) AS chunk_count, CASE WHEN (SELECT value FROM meta WHERE key = 'doc_claims_reconciled') = 'done' AND NOT EXISTS (SELECT 1 FROM doc_claims dc WHERE dc.doc_id = d.id AND dc.claimant <> 'user') AND (d.pack_id IS NULL OR EXISTS (SELECT 1 FROM doc_claims dc WHERE dc.doc_id = d.id)) THEN 1 ELSE 0 END AS can_delete FROM docs d LEFT JOIN document_generations dg ON dg.doc_id = d.id LEFT JOIN chunks c ON c.doc_id = d.id " +
          'GROUP BY d.id ORDER BY d.path',
      )
      .all() as Array<{ path: string; doc_id: string; generation: string | null; chunk_count: number; can_delete: number }>;
    return {
      // The frozen contract documents DocumentInfo.id as the source path;
      // Expose the stable store id separately for unambiguous deletion.
      documents: rows.map((row) => ({
        id: row.path,
        doc_id: row.doc_id,
        ...(isCanonicalDocumentGeneration(row.generation) ? { generation: row.generation } : {}),
        can_delete: row.can_delete === 1 && isCanonicalDocumentGeneration(row.generation),
        chunk_count: row.chunk_count,
      })),
      total: rows.length,
    };
  }

  /**
   * Clear Cache: close the handle, delete the store file AND its -wal/-shm
   * sidecars, re-initialize an empty schema at the same path, and install the
   * fresh handle. The host keeps serving from the same path immediately.
   */
  stopClears(): Promise<void> | null {
    this.acceptsClears = false;
    return this.clearInFlight;
  }

  async clearDocuments(): Promise<void> {
    if (!this.acceptsClears) throw new StoreUnavailableError();
    if (this.clearInFlight !== null) return this.clearInFlight;
    const clear = this.replaceStore();
    this.clearInFlight = clear;
    try {
      await clear;
    } finally {
      this.clearInFlight = null;
    }
  }

  private async replaceStore(): Promise<void> {
    const store = this.opts.getStore();
    if (store !== null) {
      this.opts.setStore(null);
      try {
        // Persist pending governance events before any database bytes disappear.
        await journalDestructiveTransition(store, store.dbPath, {
          eventId: randomUUID(),
          event: 'clear_cache',
          subject: 'documents',
          occurredAt: Date.now(),
        });
      } catch (err) {
        this.opts.setStore(store);
        throw err;
      }
      this.pipeline = null;
      this.resetTarget = { dbPath: store.dbPath, dims: store.dims };
      store.close();
    }
    const target = this.resetTarget;
    if (target === null) return;

    // If removal, opening or probing fails, retain the target for a later
    // explicit clear. Do not reopen stale bytes or publish an unprobed handle.
    for (const suffix of ['', '-wal', '-shm']) {
      const targetPath = target.dbPath + suffix;
      try {
        fs.rmSync(targetPath, { force: true });
      } catch (err) {
        console.error(
          `[trainingapp-store] clear-cache: failed to remove ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
        // A failed main database removal cannot be ignored. For sidecars,
        // continue only when a fresh metadata lookup confirms the path is gone.
        if (suffix === '') throw err;
        try {
          fs.lstatSync(targetPath);
        } catch (statError) {
          if (typeof statError === 'object' && statError !== null && 'code' in statError && statError.code === 'ENOENT') continue;
        }
        throw err;
      }
    }
    const fresh = openStore({
      ...target,
      ...(this.opts.repoRoot ? { repoRoot: this.opts.repoRoot } : {}),
    });
    try {
      fresh.db.prepare('SELECT chunk_id FROM chunks_fts LIMIT 1').get();
      fresh.db.prepare('SELECT chunk_id FROM embeddings WHERE embedding MATCH ? AND k = 1 ORDER BY distance')
        .get(JSON.stringify(Array.from({ length: fresh.dims }, () => 0)));
    } catch (err) {
      fresh.close();
      throw err;
    }
    this.opts.setStore(fresh);
    this.resetTarget = null;
  }

  async ingestDirectory(directory: string): Promise<IngestResult> {
    const store = this.opts.getStore();
    if (store === null) return noStoreResult();
    if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
      return { success: false, documents: 0, chunks_added: 0, message: `not a directory: ${directory}` };
    }
    return this.getPipeline(store).ingestDirectory(directory);
  }

  async ingestFile(input?: IngestFileInput): Promise<IngestResult> {
    const store = this.opts.getStore();
    if (store === null) return noStoreResult();
    if (
      input === undefined ||
      typeof input.name !== 'string' ||
      input.name.length === 0 ||
      !(input.data instanceof Uint8Array) ||
      input.data.length === 0
    ) {
      return { success: false, documents: 0, chunks_added: 0, message: 'no file provided' };
    }
    return this.getPipeline(store).ingestFile(input);
  }

  async ingestBatch(inputs?: IngestFileInput[]): Promise<BatchIngestResult> {
    const store = this.opts.getStore();
    if (store === null) {
      return {
        total_files: inputs?.length ?? 0,
        successful: 0,
        failed: inputs?.length ?? 0,
        results: (inputs ?? []).map((input) => ({
          filename: input.name, success: false, chunks_added: 0, error: new StoreUnavailableError().message,
        })),
      };
    }
    return this.getPipeline(store).ingestBatch(inputs ?? []);
  }
}

/** Pre-B6 stub semantics, preserved verbatim for the no-store mode. */
function noStoreResult(): IngestResult {
  return {
    success: false,
    documents: 0,
    chunks_added: 0,
    message:
      'Ingestion requires a configured store; no store is attached to this backend host (B6, issue #64).',
  };
}
