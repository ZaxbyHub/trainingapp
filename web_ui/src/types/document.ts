/**
 * Document processing types for the Document Q&A application.
 */

/**
 * Entry representing a document in the document list.
 */
export interface DocumentEntry {
  id: string;
  /** Stable desktop store identity; `id` remains the display/source path. */
  serverDocId?: string;
  /** Opaque identity of the listed desktop document generation. */
  serverGeneration?: string;
  /** False when a knowledge pack owns this row. Undefined preserves old-server behavior. */
  canDelete?: boolean;
  /** True only for entries returned by the desktop document listing. */
  serverListed?: boolean;
  /** True while this renderer's upload has not matched one server-listed row. */
  pendingUpload?: boolean;
  /** Native file path used to match a completed upload to its server listing. */
  uploadSourcePath?: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  status: 'uploading' | 'processing' | 'ready' | 'error';
  progress: number;
  chunkCount?: number;
  uploadedAt: number;
  errorMessage?: string;
}

/** Stable row identity for desktop revisions; browser/legacy rows keep `id`. */
export function documentEntryIdentity(entry: Pick<DocumentEntry, 'id' | 'serverDocId'>): string {
  return entry.serverDocId ?? entry.id;
}

/**
 * Metadata about a processed document.
 */
export interface DocumentMetadata {
  fileName: string;
  pageCount: number;
  fileSize: number;
  extractedAt: number;
}

/**
 * Text extracted from a single page.
 */
export interface ExtractedPage {
  pageNumber: number;
  text: string;
}

/**
 * Complete result of PDF text extraction.
 */
export interface ExtractionResult {
  fullText: string;
  pages: ExtractedPage[];
  metadata: DocumentMetadata;
}

/**
 * Error types for document extraction.
 */
export interface ExtractionError {
  fileName: string;
  error: string;
  stage: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'txt';
}

/**
 * Represents a chunk of text from a document.
 */
export interface DocumentChunk {
  text: string;
  source: string;
  page?: number;
  chunkIndex: number;
  docId?: string;
  sourcePath?: string;
  /**
   * Character offset of the start of this chunk into the cleaned full text
   * (F8). Used for reliable PDF page attribution by mapping the offset against
   * per-page text boundaries, instead of the unreliable prefix-string matching
   * that preceded it. Consumed by RAG retrieval (issue #22) for citations.
   * Optional so older callers and stored shapes remain valid.
   */
  charOffset?: number;
  /** Owning installed pack (browser-training-parity AC6); absent for user documents. */
  packId?: string;
  /** Owning pack version (PRR-001 fix, PR #263 review); absent for user documents and pre-existing indexes. */
  packVersion?: string;
}
