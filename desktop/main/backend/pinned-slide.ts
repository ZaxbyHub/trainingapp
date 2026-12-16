import fs from 'node:fs';
import path from 'node:path';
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
const sha256Hex = /^[a-f0-9]{64}$/i;
const MAX_PACK_CANDIDATES = 32;
// Pack admission permits 512 MiB compressed / 2 GiB expanded by default and
// has no per-manifest byte cap. Pinned lookup uses a tighter bound; oversized
// or over-budget managed manifests fail closed because docs.path is first-writer metadata.
const MAX_MANIFEST_BYTES_PER_PACK = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES_TOTAL = 16 * 1024 * 1024;
const MAX_MANIFEST_DOCS = 20_000;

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

interface PackCandidate {
  pack_id: string;
  version: string;
  published_at: string | null;
  install_path: string | null;
}

interface RetainedSlideDoc {
  path: string;
  sha256: string;
}

interface RetainedManifestRead {
  docs: RetainedSlideDoc[];
  bytesRead: number;
}

interface ManagedSlideResult {
  candidates: SlideRow[];
  bytesRead: number;
}

/** Read only a small, bounded retained manifest from the app-owned pack dir. */
function readRetainedSlideDocs(
  pack: PackCandidate,
  slideId: string,
  maxBytes: number,
): RetainedManifestRead | { limit: true } | null {
  const installPath = pack.install_path;
  if (installPath === null || !path.isAbsolute(installPath)) return null;
  if (maxBytes < 1) return { limit: true };
  let fd: number | undefined;
  try {
    const directoryStat = fs.lstatSync(installPath);
    if (!directoryStat.isDirectory()) return null;
    const manifestPath = path.join(installPath, 'pack.json');
    const manifestLstat = fs.lstatSync(manifestPath);
    if (!manifestLstat.isFile()) return null;
    fd = fs.openSync(manifestPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== manifestLstat.dev || stat.ino !== manifestLstat.ino) return null;
    const size = stat.size;
    if (!Number.isSafeInteger(size) || size < 2) {
      return null;
    }
    if (size > MAX_MANIFEST_BYTES_PER_PACK || size > maxBytes) return { limit: true };

    const raw = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = fs.readSync(fd, raw, offset, size - offset, offset);
      if (count === 0) return null;
      offset += count;
    }
    if (fs.fstatSync(fd).size !== size) return null;

    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const { id, version, docs } = parsed as { id?: unknown; version?: unknown; docs?: unknown };
    if (id !== pack.pack_id || version !== pack.version) return null;
    if (!Array.isArray(docs)) return null;
    if (docs.length > MAX_MANIFEST_DOCS) return { limit: true };

    const matchingDocs: RetainedSlideDoc[] = [];
    for (const doc of docs) {
      if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return null;
      const { path: docPath, sha256 } = doc as { path?: unknown; sha256?: unknown };
      if (typeof docPath !== 'string' || typeof sha256 !== 'string' || !sha256Hex.test(sha256)) return null;
      if (slideIdFromDocPath(docPath) === slideId) {
        matchingDocs.push({ path: docPath, sha256: sha256.toLowerCase() });
      }
    }
    return { docs: matchingDocs, bytesRead: size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The read result is already bounded; closing a descriptor is best effort.
      }
    }
  }
}

function activeManagedPacks(store: StoreHandle, packScope: string | null): PackCandidate[] | null {
  const rows = store.db.prepare(
    `SELECT id AS pack_id, version, published_at, install_path
     FROM packs WHERE active = 1 AND source_class = 'training' AND install_path IS NOT NULL
       AND (? IS NULL OR id = ?)
     ORDER BY id, version LIMIT ?`,
  ).all(packScope, packScope, MAX_PACK_CANDIDATES + 1) as PackCandidate[];
  return rows.length > MAX_PACK_CANDIDATES ? null : rows;
}

/** Legacy wholesale/prebuilt rows have no retained manifest; bound actual matches, not unrelated packs. */
function prebuiltSlideCandidates(
  store: StoreHandle,
  packScope: string | null,
  slideId: string,
  suffix: string,
  limit: number,
): SlideRow[] | null {
  const rows = store.db.prepare(
    `SELECT d.id, d.path, p.id AS pack_id, p.version, p.published_at
     FROM docs d JOIN packs p ON p.active = 1 AND p.source_class = 'training' AND p.install_path IS NULL
     WHERE d.source_class = 'training' AND substr(d.path, -length(?)) = ?
       AND (? IS NULL OR p.id = ?)
       AND (EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id AND claimant = 'pack:' || p.id)
            OR (p.id = d.pack_id AND NOT EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id)))
     ORDER BY d.id, p.id, p.version LIMIT ?`,
  ).all(suffix, suffix, packScope, packScope, limit + 1) as SlideRow[];
  return rows.length > limit ? null : rows.filter((row) => slideIdFromDocPath(row.path) === slideId);
}

function managedSlideCandidates(
  store: StoreHandle,
  packs: PackCandidate[],
  slideId: string,
  maxManifestBytes: number,
): ManagedSlideResult | null {
  const findClaimedDoc = store.db.prepare(
    `SELECT id FROM docs d
     WHERE d.sha256 = ? AND EXISTS (
       SELECT 1 FROM doc_claims WHERE doc_id = d.id AND claimant = ?
     )
     ORDER BY d.id LIMIT 2`,
  );
  const candidates: SlideRow[] = [];
  let bytesRead = 0;
  for (const pack of packs) {
    const manifest = readRetainedSlideDocs(
      pack,
      slideId,
      maxManifestBytes - bytesRead,
    );
    if (manifest === null) return null;
    if ('limit' in manifest) {
      console.warn(`[pinned-slide] ${pack.pack_id}@${pack.version}: retained manifest exceeds bounded lookup limits`);
      return null;
    }
    bytesRead += manifest.bytesRead;
    if (manifest.docs.length === 0) continue;
    if (manifest.docs.length !== 1) return null;

    const manifestDoc = manifest.docs[0];
    if (manifestDoc === undefined) return null;
    const storedDocs = findClaimedDoc.all(manifestDoc.sha256, `pack:${pack.pack_id}`) as Array<{ id: string }>;
    if (storedDocs.length !== 1) return null;
    const storedDoc = storedDocs[0];
    if (storedDoc === undefined) return null;
    candidates.push({
      id: storedDoc.id,
      path: manifestDoc.path,
      pack_id: pack.pack_id,
      version: pack.version,
      published_at: pack.published_at,
    });
  }
  return { candidates, bytesRead };
}

function collectSlideCandidates(
  store: StoreHandle,
  packScope: string | null,
  slideId: string,
  suffix: string,
  maxManifestBytes: number,
): ManagedSlideResult | null {
  const packs = activeManagedPacks(store, packScope);
  if (packs === null) return null;
  const managed = managedSlideCandidates(store, packs, slideId, maxManifestBytes);
  if (managed === null) return null;
  const prebuilt = prebuiltSlideCandidates(store, packScope, slideId, suffix, MAX_PACK_CANDIDATES);
  if (prebuilt === null) return null;
  return { candidates: [...managed.candidates, ...prebuilt], bytesRead: managed.bytesRead };
}

export function resolvePinnedSlide(store: StoreHandle, pin: PinnedSlideRequest): PinnedSlideEvidence | undefined {
  const suffix = `-${pin.slide_id}.json`;
  const packScope = pin.pack_id ?? null;
  const scopedCandidates = collectSlideCandidates(
    store,
    packScope,
    pin.slide_id,
    suffix,
    MAX_MANIFEST_BYTES_TOTAL,
  );
  if (scopedCandidates === null) return undefined;
  const slide = scopedCandidates.candidates[0];
  if (scopedCandidates.candidates.length !== 1 || slide === undefined) return undefined;
  const slideChunks = store.db.prepare(
    `SELECT c.id, substr(c.text, 1, 2000) AS text, ? AS path, c.page_number,
       ? AS pack_id, ? AS version, ? AS published_at, 1 AS score
     FROM chunks c WHERE c.doc_id = ? ORDER BY c.chunk_index LIMIT 2`,
  ).all(slide.path, slide.pack_id, slide.version, slide.published_at, slide.id) as EvidenceRow[];
  if (slideChunks.length === 0) return undefined;

  // Link rows identify the slide ID, while their pack_id identifies the SOP.
  // Ambiguous slide IDs cannot safely attribute those links to either course.
  const globalCandidates = packScope === null
    ? scopedCandidates
    : collectSlideCandidates(
        store,
        null,
        pin.slide_id,
        suffix,
        MAX_MANIFEST_BYTES_TOTAL - scopedCandidates.bytesRead,
      );
  const linksAreUnambiguous = globalCandidates !== null && globalCandidates.candidates.length === 1;
  const links = linksAreUnambiguous ? store.db.prepare(
    `SELECT c.id, substr(c.text, 1, 1000) AS text, d.path, c.page_number,
       p.id AS pack_id, p.version, p.published_at, l.score
     FROM links l JOIN chunks c ON c.id = l.chunk_id JOIN docs d ON d.id = c.doc_id
     LEFT JOIN packs p ON p.id = l.pack_id AND p.active = 1
     WHERE l.slide_id = ? AND d.id <> ? AND d.source_class <> 'training'
       AND ((l.pack_id IS NULL AND d.pack_id IS NULL
             AND (EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id AND claimant = 'user')
                  OR NOT EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id)))
            OR (p.id IS NOT NULL AND (
                  EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id AND claimant = 'pack:' || p.id)
                  OR (p.id = d.pack_id AND NOT EXISTS (SELECT 1 FROM doc_claims WHERE doc_id = d.id)))))
     ORDER BY l.score DESC, l.rank, c.id LIMIT 3`,
  ).all(pin.slide_id, slide.id) as EvidenceRow[] : [];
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
