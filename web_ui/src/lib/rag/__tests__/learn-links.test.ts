import { describe, expect, it } from 'vitest';
import type { SearchResult } from '../../../types/search';
import { computeLinkedSlides } from '../learn-links';

function slideHit(slideId: string, score: number, docId: string): SearchResult {
  return {
    docId,
    chunkIndex: 0,
    score,
    text: `slide ${slideId}`,
    source: `slide-01-${slideId}.json`,
    packId: 'pack-1',
  };
}

describe('browser linked-slide ranking (issue #411)', () => {
  it('deduplicates slide IDs before top-K, keeps the highest score, and breaks ties by slide ID', async () => {
    const hits = [
      slideHit('S3', 0.8, 's3'),
      // Both S1 hits rank inside the raw top-K window. A slice-before-dedup
      // implementation would return S1 twice and push S3 out of the result.
      slideHit('S1', 0.85, 's1-low'),
      slideHit('S2', 0.8, 's2'),
      slideHit('S1', 0.9, 's1-high'),
    ];
    const rows = await computeLinkedSlides(
      [{ docId: 'source-doc', chunkIndex: 0, score: 1, text: 'source text', source: 'notes.md' }],
      {
        encodeBatch: async () => [[1, 0]],
        search: async () => hits,
      },
    );

    expect(rows.map((row) => row.slide_id)).toEqual(['S1', 'S2', 'S3']);
    expect(rows.find((row) => row.slide_id === 'S1')?.score).toBe(0.9);
  });
});
