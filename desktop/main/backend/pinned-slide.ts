import { slideIdFromDocPath } from './store/links.js';
import type { StoreHandle } from './store/sqlite-store.js';
import type { PinnedSlideEvidence } from './types.js';

export interface PinnedSlideRequest {
  slide_id: string;
  pack_id?: string;
}

export class PinnedSlideUnavailableError extends Error {
  constructor() {
    super('The selected training slide is unavailable. Reopen the slide and try again.');
    this.name = 'PinnedSlideUnavailableError';
  }
}

const pinId = /^[A-Za-z0-9_.:-]{1,128}$/;

export function parsePinnedSlide(value: unknown): PinnedSlideRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { slide_id, pack_id, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length > 0 || typeof slide_id !== 'string' || !pinId.test(slide_id)) return null;
  if (pack_id !== undefined && (typeof pack_id !== 'string' || !pinId.test(pack_id))) return null;
  return { slide_id, ...(typeof pack_id === 'string' ? { pack_id } : {}) };
}

interface SlideRow {
  id: string;
  path: string;
  pack_id: string;
  version: string;
  published_at: string | null;
}

interface EvidenceRow {
  id: string;
  text: string;
  path: string;
  page_number: number | null;
  pack_id: string | null;
  version: string | null;
  published_at: string | null;
  score: number;
}

export function resolvePinnedSlide(store: StoreHandle, pin: PinnedSlideRequest): PinnedSlideEvidence | undefined {
  const suffix = `-${pin.slide_id}.json`;
  const possibleSlides = store.db.prepare(
    `SELECT d.id, d.path, p.id AS pack_id, p.version, p.published_at
     FROM docs d JOIN packs p ON p.active = 1 AND p.source_class = 'training'
     WHERE d.source_class = 'training' AND substr(d.path, -length(?)) = ?
       AND (EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id AND claimant = 'pack:' || p.id)
            OR (p.id = d.pack_id AND NOT EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id)))
     ORDER BY d.id, p.id, p.version LIMIT 33`,
  ).all(suffix, suffix) as SlideRow[];
  if (possibleSlides.length === 33) return undefined;
  const matches = possibleSlides.filter((row) => slideIdFromDocPath(row.path) === pin.slide_id);
  const candidates = pin.pack_id === undefined ? matches : matches.filter((row) => row.pack_id === pin.pack_id);
  const slide = candidates[0];
  if (candidates.length !== 1 || slide === undefined) return undefined;
  const slideChunks = store.db.prepare(
    `SELECT c.id, substr(c.text, 1, 2000) AS text, ? AS path, c.page_number,
       ? AS pack_id, ? AS version, ? AS published_at, 1 AS score
     FROM chunks c WHERE c.doc_id = ? ORDER BY c.chunk_index LIMIT 2`,
  ).all(slide.path, slide.pack_id, slide.version, slide.published_at, slide.id) as EvidenceRow[];
  if (slideChunks.length === 0) return undefined;

  // Link rows identify the slide ID, while their pack_id identifies the SOP.
  // Ambiguous slide IDs cannot safely attribute those links to either course.
  const links = matches.length === 1 ? store.db.prepare(
    `SELECT c.id, substr(c.text, 1, 1000) AS text, d.path, c.page_number,
       p.id AS pack_id, p.version, p.published_at, l.score
     FROM links l JOIN chunks c ON c.id = l.chunk_id JOIN docs d ON d.id = c.doc_id
     LEFT JOIN packs p ON p.id = l.pack_id AND p.active = 1
     WHERE l.slide_id = ? AND d.source_class <> 'training'
       AND ((l.pack_id IS NULL AND d.pack_id IS NULL
             AND (EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id AND claimant = 'user')
                  OR NOT EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id)))
            OR (p.id IS NOT NULL AND (
                  EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id AND claimant = 'pack:' || p.id)
                  OR (p.id = d.pack_id AND NOT EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id)))))
     ORDER BY l.score DESC, l.rank, c.id LIMIT 3`,
  ).all(pin.slide_id) as EvidenceRow[] : [];
  return {
    slideId: pin.slide_id,
    packId: slide.pack_id,
    chunks: [...slideChunks, ...links].filter((row) => row.text.trim() !== '').map((row) => ({
      chunkId: row.id,
      text: row.text,
      source: row.path,
      score: row.score,
      packId: row.pack_id,
      packVersion: row.version,
      packPublishedAt: row.published_at,
      ...(row.page_number === null ? {} : { pageNumber: row.page_number }),
    })),
  };
}
