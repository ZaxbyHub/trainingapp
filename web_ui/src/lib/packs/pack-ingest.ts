// pack-ingest.ts — retrieval parity for installed packs in the browser app
// (trace browser-training-parity AC6, plan step 8).
//
// On install the pack's documents are ingested into the browser search
// indexes with their pack identity, so chat retrieval, the Learn panel's
// "where to learn this" links (LearnResult.pack_id) and the pinned-slide
// resolver (slide-doc-resolver.ts) work exactly as on desktop:
//   * keyword index FIRST and immediately — it needs no embedding model, so
//     section resolution and keyword retrieval work before any weights load;
//   * embeddings when the model is ready: in the background right after
//     install if it already is, otherwise on the app's
//     'embedding-service-ready' event; the per-version `embedded` flag in the
//     pack registry makes this resumable across reloads;
//   * every chunk carries `packId` (desktop docs.pack_id) and the doc path as
//     its source, so slide chunks resolve by `docs/slide-<n>-<slideId>.json`.
// The prebuilt index.sqlite a pack may carry is NOT used: the browser embeds
// with its own model (ADR-0009's 768- vs 384-dim mismatch), and doc text is
// derived with the document_processor.py rules (slide docs get the
// `[training-slide] section=… | title=… | slide_id=…` marker line).
import type { DocumentChunk } from '../../types/document';
import { TextChunker, splitTextToTokenBudget } from '../processing/text-chunker';
import { getKeywordIndex } from '../search/keyword-index';
import { getVectorIndex } from '../search/vector-index';
import { getEmbeddingService } from '../embeddings/embedding-service';
import type { PackManifest } from './pack-manifest';
import type { PackVersionRecord } from './pack-store-opfs';
import { PackManagerError } from './pack-extract-browser';

/** The stable search-index document id of one pack document (version-independent). */
export function packDocId(packId: string, docPath: string): string {
  return `pack:${packId}:${docPath}`;
}

const sanitizeMarkerValue = (value: unknown): string => String(value).replace(/\|/g, '/').replace(/\n/g, ' ').trim();

function packErrorDetail(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'error' in error) {
    const detail = (error as { error?: unknown }).error;
    if (typeof detail === 'string') return detail;
  }
  return String(error);
}

async function extractBinaryPackDoc(bytes: Uint8Array, mime: string, path: string): Promise<string> {
  const fileName = path.split('/').pop() ?? path;
  try {
    const { extractDocument } = await import('../processing/extractor-factory');
    const data = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(data).set(bytes);
    const file = new File([data], fileName, { type: mime });
    const result = await extractDocument(file);
    if (result.fullText.trim() === '') {
      throw new Error('no text could be extracted from the binary document');
    }
    return result.fullText;
  } catch (error) {
    throw new PackManagerError(`${path}: ${packErrorDetail(error)}`);
  }
}

/**
 * The searchable text of one pack document. JSON, text and Storyline slide
 * behavior is preserved; PDF/DOCX/XLSX use the browser's existing extractor
 * factory. Unsupported or corrupt binary documents fail with their path.
 */
export async function packDocText(bytes: Uint8Array, mime: string, path = 'pack document'): Promise<string | null> {
  const extension = path.toLowerCase().match(/\.[^.]+$/)?.[0];
  if (extension === '.pdf' || extension === '.docx' || extension === '.xlsx') {
    return extractBinaryPackDoc(bytes, mime, path);
  }
  if (mime === 'application/json') {
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder('utf-8').decode(bytes));
    } catch {
      return null;
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
    const doc = payload as Record<string, unknown>;
    if (doc.slide_id && doc.slide_title && typeof doc.on_screen_text === 'string') {
      const parts = [
        `[training-slide] section=${sanitizeMarkerValue(doc.section_title || '')} | title=${sanitizeMarkerValue(doc.slide_title)} | slide_id=${sanitizeMarkerValue(doc.slide_id)}`,
      ];
      if (doc.on_screen_text.trim()) parts.push(doc.on_screen_text.trim());
      if (typeof doc.transcript_text === 'string' && doc.transcript_text.trim()) parts.push(doc.transcript_text.trim());
      return parts.join('\n\n');
    }
    return typeof doc.text === 'string' ? doc.text : null;
  }
  if (mime.startsWith('text/')) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }
  throw new PackManagerError(`${path}: unsupported pack document type ${JSON.stringify(mime)}`);
}

const isSlideDocPath = (path: string): boolean => /^docs\/slide-\d+-.+\.json$/.test(path);

/** Build the search chunks of a pack version (every chunk stamped with packId). */
export async function buildPackChunks(manifest: PackManifest, docs: ReadonlyMap<string, Uint8Array>): Promise<DocumentChunk[]> {
  const chunks: DocumentChunk[] = [];
  const chunker = new TextChunker();
  for (const entry of manifest.docs) {
    const bytes = docs.get(entry.path);
    if (bytes === undefined) continue;
    const text = await packDocText(bytes, entry.mime, entry.path);
    if (text === null || text.trim() === '') continue;
    const docId = packDocId(manifest.id, entry.path);
    if (isSlideDocPath(entry.path)) {
      // A short slide is one chunk; #35-B3: a long transcript would blow the
      // embedder window on this direct emission path, so the slide text is
      // split to the token budget — piece 0 keeps the `[training-slide]`
      // marker line first (the Learn kernel prefers the marker row and the
      // pinned-slide resolver matches the marker text), while marker-less
      // continuation pieces degrade gracefully (learn-kernel falls back to
      // title=slide_id; the resolver falls back to raw chunk text).
      const pieces = splitTextToTokenBudget(text);
      pieces.forEach((piece, pieceIndex) => {
        chunks.push({ text: piece, source: entry.path, chunkIndex: pieceIndex, docId, packId: manifest.id, packVersion: manifest.version });
      });
      continue;
    }
    for (const piece of chunker.chunkText(text, entry.path)) {
      chunks.push({ ...piece, docId, source: entry.path, packId: manifest.id, packVersion: manifest.version });
    }
  }
  return chunks;
}

export interface PackIndexTargets {
  keyword: {
    initialize(): Promise<void>;
    isReady(): boolean;
    addDocuments(chunks: DocumentChunk[]): void;
    removeByDocId(docId: string): void;
    save(): Promise<void>;
  };
  vector: {
    initialize(): Promise<void>;
    isReady(): boolean;
    addBatch(entries: Array<{ docId: string; chunkIndex: number; vector: Float32Array | number[]; text?: string; source?: string; packId?: string; packVersion?: string }>): Promise<void>;
    removeByDocId(docId: string): Promise<void>;
    save(): Promise<void>;
  };
  embedder: {
    isReady(): boolean;
    encodeBatch(texts: string[]): Promise<Array<Float32Array | number[]>>;
  };
}

function defaultTargets(): PackIndexTargets {
  return {
    keyword: getKeywordIndex(),
    vector: getVectorIndex() as unknown as PackIndexTargets['vector'],
    embedder: getEmbeddingService() as unknown as PackIndexTargets['embedder'],
  };
}

export interface PackIndexWriteControl {
  /** Serialize only the index mutation, not model inference or file reads. */
  writeLock?: <T>(work: () => Promise<T>) => Promise<T>;
  /** Recheck the registry immediately before mutating index rows. */
  isCurrent?: () => Promise<boolean>;
}

async function withPackIndexWriteLock<T>(
  control: PackIndexWriteControl,
  work: () => Promise<T>,
): Promise<T> {
  return control.writeLock === undefined ? work() : control.writeLock(work);
}

async function packIndexIsCurrent(control: PackIndexWriteControl): Promise<boolean> {
  return control.isCurrent === undefined ? true : control.isCurrent();
}

/** Keyword-index ingestion (no embedding model needed).
 *
 * The third parameter is narrowed to the one member this function actually
 * dereferences (`targets.keyword.*`, PRR-001): callers that inject only the
 * keyword target (the boot pack-health repair) are now type-checked instead
 * of erased behind a cast, while the default remains the full
 * PackIndexTargets bundle.
 */
export async function indexPackKeywords(
  manifest: PackManifest,
  docs: ReadonlyMap<string, Uint8Array>,
  targets: { keyword: PackIndexTargets['keyword'] } = defaultTargets(),
  control: PackIndexWriteControl = {},
): Promise<DocumentChunk[]> {
  const chunks = await buildPackChunks(manifest, docs);
  await targets.keyword.initialize();
  return withPackIndexWriteLock(control, async () => {
    if (!(await packIndexIsCurrent(control))) return chunks;
    for (const entry of manifest.docs) targets.keyword.removeByDocId(packDocId(manifest.id, entry.path));
    if (chunks.length > 0) targets.keyword.addDocuments(chunks);
    await targets.keyword.save();
    return chunks;
  });
}

/** Vector-index ingestion; returns false (pending) when the model is not ready. */
export async function embedPackChunks(
  chunks: DocumentChunk[],
  targets: PackIndexTargets = defaultTargets(),
  control: PackIndexWriteControl = {},
): Promise<boolean> {
  if (!targets.embedder.isReady()) return false;
  await targets.vector.initialize();
  if (!targets.vector.isReady()) return false;
  // Model inference can be long. Keep it outside the registry lock; the
  // current-row check and all index mutations happen in one short write section.
  const vectors = chunks.length === 0
    ? []
    : await targets.embedder.encodeBatch(chunks.map((c) => c.text));
  const docIds = [...new Set(chunks.map((c) => c.docId).filter((id): id is string => typeof id === 'string'))];
  return withPackIndexWriteLock(control, async () => {
    if (!(await packIndexIsCurrent(control))) return false;
    for (const docId of docIds) await targets.vector.removeByDocId(docId);
    if (chunks.length === 0) return true;
    await targets.vector.addBatch(
      chunks.map((chunk, i) => ({
        docId: chunk.docId ?? '',
        chunkIndex: chunk.chunkIndex,
        vector: vectors[i]!,
        text: chunk.text,
        source: chunk.source,
        ...(chunk.packId !== undefined ? { packId: chunk.packId } : {}),
        ...(chunk.packVersion !== undefined ? { packVersion: chunk.packVersion } : {}),
      })),
    );
    await targets.vector.save();
    return true;
  });
}

/** Remove every indexed chunk of the given pack versions' documents. */
export async function unindexPackDocs(records: ReadonlyArray<Pick<PackVersionRecord, 'packId' | 'docPaths'>>, targets: PackIndexTargets = defaultTargets()): Promise<void> {
  await targets.keyword.initialize();
  await targets.vector.initialize();
  for (const record of records) {
    for (const path of record.docPaths) {
      const docId = packDocId(record.packId, path);
      targets.keyword.removeByDocId(docId);
      await targets.vector.removeByDocId(docId);
    }
  }
  await targets.keyword.save();
  await targets.vector.save();
}
