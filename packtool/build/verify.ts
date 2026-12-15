// build/verify.ts — packtool verify (issue #79).
//
// Validates a pack (zip or unpacked directory) the way #73's verify verb
// specifies: manifest conformance against the #68 draft shape, a per-doc
// sha256 re-hash of every bundled docs[] member (tamper detection), index
// stamp conformance (schema_version, embedding dims/model id, row-count
// equality, docs-table hash parity, packs-row id), and the player-assets
// anchor. Resolves to ok=true with "verify: OK" semantics on a good pack;
// one problem line per failure otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import { assertArchiveSafety } from './zip-safety.js';
import {
  assertSafeDocPath,
  validatePackManifest,
  SQLITE_VEC_PIN,
  STORE_SCHEMA_VERSION,
  modelIdMatches,
  verifyPackSignature,
  type TrustedKey,
} from './pack-json.js';

const require = createRequire(import.meta.url);
type ReadonlyDatabase = {
  prepare(sql: string): { get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
  close(): void;
};
const Database = require('better-sqlite3') as new (
  path: string,
  options?: { readonly?: boolean },
) => ReadonlyDatabase;
const sqliteVec = require('sqlite-vec') as { load(db: ReadonlyDatabase): void };

export interface VerifyResult {
  ok: boolean;
  problems: string[];
  /** Issue #73 AC5: non-fatal observations (wrong expected embedding model).
   * Warnings never flip the exit code — the hard refusal is C8's job. */
  warnings: string[];
  docs: number;
}

export interface VerifyOptions {
  /** AC5 / issue #75 C5: the model id the installing runtime is configured
   * for. A pack built with a different model FAILS verification with the
   * packtool remedy (fail-closed semantics; without this flag the model is
   * not gated — the advisory path). */
  expectedModelId?: string;
  /** Issue #75 C7/C11: require a valid trusted signature on the pack. */
  requireSignature?: boolean;
  /** Issue #75 C7/C11: the trusted keyset for --trusted-keys-file. */
  trustedKeys?: TrustedKey[];
}

interface PackSource {
  /** Entry bytes, or undefined when absent (pack.json, docs/*). */
  readEntry(relPath: string): Promise<Buffer | undefined>;
  entryExists(relPath: string): boolean;
  /** True when the entry OR ANY entry beneath it exists (directory probe). */
  hasEntryUnder(prefix: string): boolean;
  /** Materialize an entry as a real file (needed to open sqlite). */
  materialize(relPath: string): Promise<string | undefined>;
  dispose(): void;
}

function dirSource(root: string): PackSource {
  const resolve = (relPath: string): string => path.join(root, ...relPath.split('/'));
  return {
    async readEntry(relPath) {
      try {
        return fs.readFileSync(resolve(relPath));
      } catch {
        return undefined;
      }
    },
    entryExists(relPath) {
      return fs.existsSync(resolve(relPath));
    },
    hasEntryUnder(prefix) {
      return fs.existsSync(resolve(prefix));
    },
    async materialize(relPath) {
      return resolve(relPath);
    },
    dispose() {},
  };
}

async function zipSource(zipPath: string, scratchDir: string): Promise<PackSource> {
  const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
  let extraction = 0;
  return {
    async readEntry(relPath) {
      const entry = zip.file(relPath);
      if (entry === null) return undefined;
      return Buffer.from(await entry.async('nodebuffer'));
    },
    entryExists(relPath) {
      return zip.file(relPath) !== null;
    },
    hasEntryUnder(prefix) {
      const withSlash = `${prefix}/`;
      return Object.keys(zip.files).some((name) => name === prefix || name.startsWith(withSlash));
    },
    async materialize(relPath) {
      // Only ever called for index.sqlite: extract to a scratch file so
      // better-sqlite3 can open it (no full-pack extraction).
      const entry = zip.file(relPath);
      if (entry === null) return undefined;
      extraction += 1;
      const target = path.join(scratchDir, `entry-${extraction}.sqlite`);
      fs.writeFileSync(target, Buffer.from(await entry.async('nodebuffer')));
      return target;
    },
    dispose() {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    },
  };
}

export async function verifyPack(packPath: string, options?: VerifyOptions): Promise<VerifyResult> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const resolved = path.resolve(packPath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, problems: [`pack not found: ${packPath}`], warnings, docs: 0 };
  }
  const isZip = fs.statSync(resolved).isFile();
  // C8 (issue #75): enforce the install gate matrix on the raw archive
  // BEFORE any manifest-addressed validation — entry-name safety (incl.
  // drive-relative variants), symlink entries, entry count, and declared
  // size/ratio limits, mirroring the desktop extractor and pack_extract.py.
  if (isZip) {
    try {
      assertArchiveSafety(resolved);
    } catch (error) {
      problems.push(
        `archive safety: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: false, problems, warnings, docs: 0 };
    }
  }
  // dir-form packs never touch the scratch dir, and zipSource can throw
  // before the try/finally below — allocate lazily and dispose whatever was
  // created so neither path leaks a temp dir (PRR-021).
  let scratchDir: string | null = isZip ? fs.mkdtempSync(path.join(os.tmpdir(), 'packtool-verify-')) : null;
  let source: PackSource | null = null;
  try {
    source = isZip ? await zipSource(resolved, scratchDir as string) : dirSource(resolved);
    // 1. Manifest present, parses, conforms to the #68 draft shape.
    const packJsonBytes = await source.readEntry('pack.json');
    if (packJsonBytes === undefined) {
      return { ok: false, problems: ['pack.json is missing from the pack'], warnings, docs: 0 };
    }
    let manifest: unknown;
    try {
      manifest = JSON.parse(packJsonBytes.toString('utf8'));
    } catch (error) {
      return {
        ok: false,
        problems: [`pack.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`],
        warnings,
        docs: 0,
      };
    }
    const shape = validatePackManifest(manifest);
    problems.push(...shape.problems);
    if (!shape.ok) {
      return { ok: false, problems, warnings, docs: 0 };
    }
    const pack = manifest as {
      id: string;
      name: string;
      version: string;
      source_class: string;
      embedding: { model_id: string; dims: number; normalize: boolean };
      chunking: { strategy: string; size: number; overlap: number };
      docs: Array<{ path: string; sha256: string; title: string; mime: string }>;
      index?: { path: string; schema_version: number; sqlite_vec_version: string; sha256?: string };
    };

    // Issue #75 C5 (was #73 AC5's advisory warning): when the installing
    // runtime's model is supplied (--embedding-model), a pack built with a
    // DIFFERENT model fails verification with the packtool remedy — the
    // install-side gates refuse the same pack, so verify must not call it
    // healthy. Without the flag the model is not gated (advisory path kept).
    if (
      options?.expectedModelId !== undefined &&
      !modelIdMatches(pack.embedding.model_id, options.expectedModelId)
    ) {
      problems.push(
        `embedding model mismatch: pack built with '${pack.embedding.model_id}' but expected '${options.expectedModelId}'; rebuild via packtool build-docs --embedding-model`,
      );
    }

    // Issue #75 C6: the manifest's declared index schema stamp must equal the
    // pinned store schema when an index block is present (packs without an
    // index block are the rebuild path and are not stamp-gated).
    if (pack.index !== undefined && pack.index.schema_version !== STORE_SCHEMA_VERSION) {
      problems.push(
        `index.schema_version ${pack.index.schema_version} != pinned ${STORE_SCHEMA_VERSION}`,
      );
    }

    // Issue #73 AC6: the manifest's declared sqlite-vec version must equal
    // the currently pinned value (pack-json.ts SQLITE_VEC_PIN) — a pack built
    // against a different vec0 must not pass verify silently.
    if (pack.index !== undefined && pack.index.sqlite_vec_version !== SQLITE_VEC_PIN) {
      problems.push(
        `index.sqlite_vec_version ${pack.index.sqlite_vec_version} != pinned ${SQLITE_VEC_PIN}`,
      );
    }

    // Issue #75 C7/C11: optional signature gate mirroring the install-side
    // config semantics — with --require-signature, a pack without a valid
    // trusted signature fails verification.
    if (options?.requireSignature === true) {
      const trustedKeys: readonly TrustedKey[] = options.trustedKeys ?? [];
      const rawSignature = (manifest as { signature?: unknown }).signature;
      const verification = verifyPackSignature(packJsonBytes, rawSignature, trustedKeys);
      if (!verification.ok) {
        problems.push(
          `signature verification failed (${verification.detail ?? 'unknown reason'}); a trusted ed25519 signature is required`,
        );
      }
    }

    // 2. Per-doc re-hash (the tamper detector).
    for (const doc of pack.docs) {
      try {
        assertSafeDocPath(doc.path);
      } catch (error) {
        problems.push(`${doc.path}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const bytes = await source.readEntry(doc.path);
      if (bytes === undefined) {
        problems.push(`${doc.path}: bundled doc is missing from the pack`);
        continue;
      }
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== doc.sha256) {
        problems.push(`${doc.path}: sha256 mismatch (manifest ${doc.sha256}, actual ${actual})`);
      }
    }

    // 3. Prebuilt index stamps + row parity.
    const indexPath = pack.index?.path ?? 'index.sqlite';
    // Final-critic round 1 (defense in depth): the manifest guard rejects the
    // pack above, but verify's own read must not trust that alone.
    try {
      assertSafeDocPath(indexPath);
    } catch (error) {
      problems.push(`${indexPath}: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, problems, warnings, docs: pack.docs.length };
    }
    if (!source.entryExists(indexPath)) {
      problems.push(`${indexPath}: prebuilt index is missing from the pack`);
    } else {
      const indexFile = await source.materialize(indexPath);
      let db: ReadonlyDatabase | null = null;
      try {
        if (indexFile === undefined) throw new Error('entry could not be materialized');
        if (options?.requireSignature === true && pack.index?.sha256 === undefined) {
          problems.push(`${indexPath}: a signed prebuilt index requires index.sha256`);
          return { ok: false, problems, warnings, docs: pack.docs.length };
        }
        if (pack.index?.sha256 !== undefined) {
          const hash = createHash('sha256');
          for await (const bytes of fs.createReadStream(indexFile)) hash.update(bytes);
          if (hash.digest('hex') !== pack.index.sha256) {
            problems.push(`${indexPath}: sha256 mismatch (prebuilt index was modified)`);
            return { ok: false, problems, warnings, docs: pack.docs.length };
          }
        }
        db = new Database(indexFile, { readonly: true });
        sqliteVec.load(db);
        const meta = (key: string): string | undefined => {
          const row = db?.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
            | { value: string }
            | undefined;
          return row?.value;
        };
        if (meta('schema_version') !== String(STORE_SCHEMA_VERSION)) {
          problems.push(
            `index meta.schema_version is ${String(meta('schema_version'))}, want ${String(STORE_SCHEMA_VERSION)}`,
          );
        }
        // Cross-check the manifest's OWN declared schema version against the
        // index (PR review WD-2): a manifest claiming v2 over a v1 index must
        // not verify.
        if (
          pack.index !== undefined &&
          String(pack.index.schema_version) !== meta('schema_version')
        ) {
          problems.push(
            `index meta.schema_version ${String(meta('schema_version'))} != manifest index.schema_version ${String(pack.index.schema_version)}`,
          );
        }
        if (meta('embedding_dims') !== String(pack.embedding.dims)) {
          problems.push(
            `index meta.embedding_dims ${String(meta('embedding_dims'))} != manifest dims ${String(pack.embedding.dims)}`,
          );
        }
        if (meta('embedding_model_id') !== pack.embedding.model_id) {
          problems.push(
            `index meta.embedding_model_id ${String(meta('embedding_model_id'))} != manifest model_id ${pack.embedding.model_id}`,
          );
        }
        const count = (table: string): number => {
          const row = db?.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined;
          return row?.n ?? -1;
        };
        const chunks = count('chunks');
        const embeddings = count('embeddings');
        const fts = count('chunks_fts');
        if (chunks !== embeddings || chunks !== fts) {
          problems.push(`index row counts differ (chunks=${chunks}, embeddings=${embeddings}, chunks_fts=${fts})`);
        }
        const indexDocRows = db.prepare('SELECT sha256 FROM docs ORDER BY sha256').all() as Array<{
          sha256: string;
        }>;
        const indexHashes = indexDocRows.map((row) => row.sha256).sort().join(',');
        const manifestHashes = pack.docs.map((doc) => doc.sha256).sort().join(',');
        if (indexHashes !== manifestHashes) {
          problems.push('index docs table sha256 set does not match the manifest docs[] set');
        }
        const packRow = db
          .prepare('SELECT id, name, version, published_at, source_class FROM packs')
          .get() as
          | { id: string; name: string; version: string; published_at: string | null; source_class: string }
          | undefined;
        if (packRow === undefined || packRow.id !== pack.id) {
          problems.push(`index packs row id ${String(packRow?.id)} != manifest id ${pack.id}`);
        } else if (
          packRow.name !== pack.name ||
          packRow.version !== pack.version ||
          packRow.source_class !== pack.source_class
        ) {
          // PR review WD-3: full packs-row parity, not just the id.
          problems.push(
            `index packs row does not match the manifest (name/version/source_class differ)`,
          );
        }
        // 5. Links integrity (D4/#80): the links table carries derived
        // doc-chunk -> training-slide rows. Any pack may legitimately ship
        // zero rows (training packs; sub-threshold doc packs), but shipped
        // rows must be internally consistent — this is the defect-class
        // guardrail against derived rows outliving their referents.
        const linkRows = db
          .prepare('SELECT chunk_id, slide_id, pack_id, score, rank, computed_at FROM links ORDER BY chunk_id, rank')
          .all() as Array<{
          chunk_id: unknown;
          slide_id: unknown;
          pack_id: unknown;
          score: unknown;
          rank: unknown;
          computed_at: unknown;
        }>;
        if (linkRows.length > 0) {
          const chunkIds = new Set(
            (db.prepare('SELECT id FROM chunks').all() as Array<{ id: string }>).map((row) => row.id),
          );
          const packIds = new Set(
            (db.prepare('SELECT id FROM packs').all() as Array<{ id: string }>).map((row) => row.id),
          );
          const perChunk = new Map<string, Array<{ rank: number; score: number }>>();
          for (const row of linkRows) {
            const chunkId = String(row.chunk_id);
            if (!chunkIds.has(chunkId)) {
              problems.push(`links row references missing chunk id ${chunkId}`);
            }
            if (row.pack_id !== null && row.pack_id !== undefined && !packIds.has(String(row.pack_id))) {
              problems.push(`links row references missing pack id ${String(row.pack_id)}`);
            }
            const score = Number(row.score);
            if (!Number.isFinite(score) || score < -1 || score > 1) {
              problems.push(`links row (${chunkId} -> ${String(row.slide_id)}): score ${String(row.score)} is not a cosine in [-1, 1]`);
            }
            const rank = Number(row.rank);
            if (!Number.isInteger(rank) || rank < 1) {
              problems.push(`links row (${chunkId} -> ${String(row.slide_id)}): rank ${String(row.rank)} is not a positive integer`);
            }
            if (typeof row.computed_at !== 'string' || Number.isNaN(Date.parse(row.computed_at))) {
              problems.push(`links row (${chunkId} -> ${String(row.slide_id)}): computed_at ${String(row.computed_at)} is not a parseable timestamp`);
            }
            const list = perChunk.get(chunkId) ?? [];
            list.push({ rank, score });
            perChunk.set(chunkId, list);
          }
          for (const [chunkId, list] of perChunk) {
            if (list.length > 3) {
              problems.push(`links rows for chunk ${chunkId}: ${list.length} rows exceed the top-3 cap`);
            }
            const sortedByRank = [...list].sort((a, b) => a.rank - b.rank);
            for (let i = 0; i < sortedByRank.length; i += 1) {
              const entry = sortedByRank[i];
              if (entry === undefined) continue;
              if (entry.rank !== i + 1) {
                problems.push(`links rows for chunk ${chunkId}: ranks are not contiguous from 1`);
                break;
              }
              const previous = sortedByRank[i - 1];
              if (previous !== undefined && entry.score > previous.score) {
                problems.push(`links rows for chunk ${chunkId}: rank order does not follow descending score`);
                break;
              }
            }
          }
        }
      } catch (error) {
        problems.push(`index could not be opened: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        try {
          db?.close();
        } catch {
          // PR review RB-9: a close() failure must not mask the problems
          // already collected (or the original open error).
        }
      }
    }

    // 4. Player-assets anchor — training packs only (issue #73): the
    // Storyline player bundle is what the anchor exists for; bundled/user
    // packs built by build-docs carry no player and must verify without it.
    // Review PRR-226: anchor every REQUIRED player entry, not just
    // story.html — a pack missing html5/ or story_content/ must fail verify
    // exactly like a missing story.html. mobile/ stays OPTIONAL and is
    // NOT enumerated or hashed by verify (the pack schema reserves docs[]
    // for ingested documents and the zip source cannot count a prefix's
    // entries) — its integrity is pinned at BUILD time by the ac5
    // byte-compare spot-check, not at verify time.
    if (pack.source_class === 'training') {
      for (const requiredEntry of ['assets/player/story.html', 'assets/player/html5', 'assets/player/story_content']) {
        if (!source.hasEntryUnder(requiredEntry)) {
          problems.push(`${requiredEntry} is missing from the pack`);
        }
      }
    }

    return { ok: problems.length === 0, problems, warnings, docs: pack.docs.length };
  } finally {
    source?.dispose();
    if (scratchDir !== null) {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  }
}
