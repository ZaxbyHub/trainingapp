/**
 * Issue #402: duplicate-upload guard tests.
 *
 * Covers the classification of an upload against the existing documents and
 * the entries already accepted in the same batch:
 * 1. no match            → 'accept'  (ingest it)
 * 2. match, index data   → 'skip'    (duplicate — the pre-#402 behaviour)
 * 3. match, no index data→ 'replace' (the upload supersedes the old rows)
 * 4. same-batch match    → 'skip'    (never replaceable)
 *
 * #402 removed the old `chunkCount === 0` bypass: it was unreachable in the
 * re-index-after-a-version-bump scenario it documented (no browser-local
 * writer sets chunkCount to 0, and the bump never touches the document store),
 * and it was unsafe on the desktop path (chunkCount there comes from
 * `result.chunks_added`, which is 0 for content the backend already holds).
 * The replacement test is now the CALLER's predicate over durable state.
 */

import { describe, it, expect } from 'vitest';
import { classifyDuplicateUpload, type DuplicateGuardEntry } from './duplicate-guard';

const docA: DuplicateGuardEntry = { id: 'a', fileName: 'report.pdf', fileSize: 1024, chunkCount: 5 };
const docB: DuplicateGuardEntry = { id: 'b', fileName: 'invoice.xlsx', fileSize: 2048, chunkCount: 3 };
const docZero: DuplicateGuardEntry = { id: 'z', fileName: 'report.pdf', fileSize: 1024, chunkCount: 0 };
const docNoChunk: DuplicateGuardEntry = { id: 'n', fileName: 'notes.txt', fileSize: 512 };

/** A row the caller considers replaceable (its index data is gone). */
const replaceable = () => true;
/** A row that still holds index data — never replaceable. */
const notReplaceable = () => false;

describe('classifyDuplicateUpload', () => {
  describe('no match', () => {
    it('accepts when fileName differs', () => {
      const outcome = classifyDuplicateUpload('other.pdf', 1024, [docA]);
      expect(outcome.kind).toBe('accept');
    });

    it('accepts when fileSize differs', () => {
      const outcome = classifyDuplicateUpload('report.pdf', 9999, [docA]);
      expect(outcome.kind).toBe('accept');
    });

    it('accepts when both differ', () => {
      const outcome = classifyDuplicateUpload('other.pdf', 9999, [docA]);
      expect(outcome.kind).toBe('accept');
    });

    it('accepts for empty existing and accepted lists', () => {
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [], []);
      expect(outcome.kind).toBe('accept');
    });

    it('accepts when the existing list has items but no match', () => {
      const outcome = classifyDuplicateUpload('new.doc', 4096, [docA, docB]);
      expect(outcome.kind).toBe('accept');
    });
  });

  describe('match with index data (skip — the pre-#402 behaviour)', () => {
    it('skips when the matching entry still holds index data', () => {
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [docA], [], notReplaceable);
      expect(outcome.kind).toBe('skip');
    });

    it('skips when only SOME matching entries are replaceable', () => {
      // docZero is replaceable but docA still holds vectors — the healthy row
      // must win, or a superseding upload would destroy a live document.
      const outcome = classifyDuplicateUpload(
        'report.pdf',
        1024,
        [docZero, docA],
        [],
        (entry) => entry.id === 'z'
      );
      expect(outcome.kind).toBe('skip');
    });

    it('skips when the caller declares nothing replaceable (the default)', () => {
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [docA]);
      expect(outcome.kind).toBe('skip');
    });
  });

  describe('match without index data (replace)', () => {
    it('replaces the matching entry and reports it as superseded', () => {
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [docA], [], replaceable);
      expect(outcome.kind).toBe('replace');
      if (outcome.kind === 'replace') {
        expect(outcome.superseded).toEqual([docA]);
      }
    });

    it('replaces even when the surviving row keeps a POSITIVE chunk count', () => {
      // The regression this issue exists for: after a version bump the row
      // keeps chunkCount > 0, and the old chunkCount === 0 bypass never fired.
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [docA], [], replaceable);
      expect(outcome.kind).toBe('replace');
    });

    it('replaces a zero-chunk row', () => {
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [docZero], [], replaceable);
      expect(outcome.kind).toBe('replace');
    });

    it('replaces a row with no chunkCount field', () => {
      const outcome = classifyDuplicateUpload('notes.txt', 512, [docNoChunk], [], replaceable);
      expect(outcome.kind).toBe('replace');
    });

    it('reports EVERY matching row as superseded', () => {
      const outcome = classifyDuplicateUpload(
        'report.pdf',
        1024,
        [docA, docZero],
        [],
        replaceable
      );
      expect(outcome.kind).toBe('replace');
      if (outcome.kind === 'replace') {
        expect(outcome.superseded).toEqual([docA, docZero]);
      }
    });
  });

  describe('accepted list (same batch)', () => {
    it('skips when the match is in the accepted list', () => {
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [], [docA]);
      expect(outcome.kind).toBe('skip');
    });

    it('never replaces a same-batch match, even when the caller allows it', () => {
      // An accepted entry is in flight: superseding it would tear down the
      // upload that is already running.
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [], [docA], replaceable);
      expect(outcome.kind).toBe('skip');
    });

    it('skips a same-batch match even when an existing row is replaceable', () => {
      const outcome = classifyDuplicateUpload('report.pdf', 1024, [docA], [docZero], replaceable);
      expect(outcome.kind).toBe('skip');
    });
  });
});
