/**
 * Issue #37 P5 (+ PR-A seam): shared duplicate-upload guard.
 *
 * Extracted from DocumentsPage.tsx so both the ingestion path and any future
 * Replace-affordance (PR-A) share one definition of "is this upload a
 * duplicate." A file is a duplicate when an existing or already-accepted entry
 * has the same fileName + fileSize.
 *
 * #402: the guard also answers "may this upload REPLACE the matching
 * entry?" — because after a VECTOR_INDEX_VERSION bump the document RECORD
 * survives while its vectors are wiped, and the app's own re-index notice
 * tells the user to re-add their documents. The legacy guard carried a bypass
 * keyed on `chunkCount === 0`, but that predicate was UNREACHABLE in that
 * scenario: no browser-local writer ever sets chunkCount to 0, and the
 * version-mismatch path clears only the VECTOR store — never the document
 * store — so the surviving row keeps its original (positive) chunk count. The
 * bypass was also unsafe to reuse: on the desktop path chunkCount comes from
 * `result.chunks_added`, and the ingest pipeline returns 0 for content it
 * already holds, so a zero-chunk row is a normal desktop outcome.
 *
 * The replacement decision is therefore delegated to the CALLER, which knows
 * the state of its own indexes: `isReplaceable` returns true when the
 * matching entry holds no index data and the upload should supersede it
 * instead of being skipped.
 */

import type { DocumentEntry } from '../../types/document';

/** A minimal entry shape the guard needs (works with DocumentEntry or an
 *  in-progress accepted entry that hasn't been promoted yet). */
export interface DuplicateGuardEntry {
  fileName: string;
  fileSize: number;
  /** The entry's document id, when it has one — the key the search indexes
   *  map their chunk rows to. */
  id?: string;
  /** Processing status of the row. */
  status?: string;
  /** Optional chunk count. Carried for parity with DocumentEntry; it is NOT
   *  a replacement signal (see the file header). */
  chunkCount?: number;
}

/** How a candidate upload resolves against the existing documents. */
export type DuplicateUploadOutcome =
  /** No matching entry — the upload is new and should be ingested. */
  | { kind: 'accept' }
  /** A matching entry that must be preserved — skip the upload as a
   *  duplicate (the pre-#402 behaviour). */
  | { kind: 'skip' }
  /** Every matching entry holds no index data — the upload SUPERSEDES them:
   *  their chunks and rows are purged and the file is ingested in their
   *  place, leaving exactly one row and one chunk set for the file. */
  | { kind: 'replace'; superseded: Array<DuplicateGuardEntry | DocumentEntry> };

/** Decides whether a matching entry may be superseded by the upload. The
 *  caller owns this because only the caller knows its indexes' state:
 *  - browser: the vector index is ready AND it holds no mapping for the
 *    entry's document id (its vectors were wiped) — the same signal the
 *    pack index-health pass uses (pack-index-health.ts).
 *  - Electron: never. The desktop backend owns its own corpus and re-uploading
 *    the same bytes is a content-hash no-op there, and the browser-local
 *    vector index never even boots (App.tsx passes `skip: isElectron()`).
 */
export type IsReplaceable = (entry: DuplicateGuardEntry | DocumentEntry) => boolean;

/**
 * Classify an upload of `fileName` + `fileSize` against the existing
 * documents and the entries already accepted in THIS batch.
 *
 * An already-accepted entry is always a duplicate (two identical files
 * dropped together must not both create independent chunk sets) and is never
 * a replacement candidate — it has no persisted row to supersede, and
 * superseding it would tear down the upload that is already running.
 *
 * When several existing rows match the same file (a name+size collision
 * across separate ingests), the upload replaces them ONLY if EVERY one of
 * them is replaceable: a matching row that still holds index data is a real
 * document, and superseding it would destroy a healthy corpus entry.
 */
export function classifyDuplicateUpload(
  fileName: string,
  fileSize: number,
  existing: ReadonlyArray<DuplicateGuardEntry | DocumentEntry>,
  accepted: ReadonlyArray<DuplicateGuardEntry | DocumentEntry> = [],
  isReplaceable: IsReplaceable = () => false
): DuplicateUploadOutcome {
  const matches = (e: DuplicateGuardEntry | DocumentEntry): boolean =>
    e.fileName === fileName && e.fileSize === fileSize;

  // Same-batch duplicates: always a skip.
  if (accepted.some(matches)) {
    return { kind: 'skip' };
  }

  const matching = existing.filter(matches);
  if (matching.length === 0) {
    return { kind: 'accept' };
  }
  if (matching.every(isReplaceable)) {
    return { kind: 'replace', superseded: matching };
  }
  return { kind: 'skip' };
}
