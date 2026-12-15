// links/link-pack.ts — pack-level doc->slide link computation (D4/#80).
//
// The build-machine operation behind `packtool links --pack <docPack>
// --training <trainingPack>`: reads both packs (zip or unpacked directory,
// mirroring build/verify.ts's dual source), verifies the two embedding
// spaces are comparable (same model_id, same dims, both L2-normalized), then
// computes each doc chunk's top-K nearest training slides and REPLACES the
// doc pack's links rows in one transaction. This module is the library
// #73's build-docs will call; cli.ts is the thin production entry point.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import {
  INDEX_FILE_NAME,
  PACK_JSON_NAME,
  SOURCE_CLASS_TRAINING,
  validatePackManifest,
  type PackManifest,
} from '../build/pack-json.js';
import {
  computeDocSlideLinks,
  slideIdFromDocPath,
  DEFAULT_LINKS_COSINE_THRESHOLD,
  LINKS_TOP_K,
  type LinkChunk,
  type LinkRow,
  type LinkSlide,
} from './compute-links.js';

const require = createRequire(import.meta.url);
type LinkDb = {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint };
  };
  exec(sql: string): void;
  close(): void;
};
const Database = require('better-sqlite3') as new (path: string, options?: { readonly?: boolean }) => LinkDb;
const sqliteVec = require('sqlite-vec') as { load(db: LinkDb): void };

export interface LinkPackOptions {
  threshold?: number;
  topK?: number;
}

export interface LinkPackResult {
  links: number;
  chunks: number;
  slides: number;
  threshold: number;
  topK: number;
  outputPath: string;
}

interface PackSource {
  readEntry(relPath: string): Promise<Buffer | undefined>;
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
    async materialize(relPath) {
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

async function sourceFor(packPath: string, scratchDir: string): Promise<PackSource> {
  const resolved = path.resolve(packPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`pack not found: ${packPath}`);
  }
  return fs.statSync(resolved).isFile() ? await zipSource(resolved, scratchDir) : dirSource(resolved);
}

async function readManifest(source: PackSource, label: string): Promise<PackManifest> {
  const bytes = await source.readEntry(PACK_JSON_NAME);
  if (bytes === undefined) {
    throw new Error(`${label}: pack.json is missing from the pack`);
  }
  const manifest = JSON.parse(bytes.toString('utf8')) as unknown;
  const shape = validatePackManifest(manifest);
  if (!shape.ok) {
    throw new Error(`${label}: invalid pack.json — ${shape.problems.join('; ')}`);
  }
  return manifest as PackManifest;
}

/**
 * Decode a stored embedding: sqlite-vec returns vec0 values as float32 LE
 * blobs while raw writers serialize JSON arrays — accept both, refuse
 * anything else (fail loud on corrupt rows, mirroring loadSchemaSql).
 */
function decodeVector(value: unknown): number[] {
  if (value instanceof Uint8Array) {
    if (value.byteLength % 4 !== 0) {
      throw new Error('stored embedding blob is not a float32 vector');
    }
    const floats = new Float32Array(value.buffer, value.byteOffset, value.byteLength / 4);
    return Array.from(floats);
  }
  if (typeof value === 'string') {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'number')) {
      throw new Error('stored embedding JSON is not a number array');
    }
    return parsed as number[];
  }
  throw new Error(`stored embedding has unsupported type ${typeof value}`);
}

function openIndex(dbPath: string, readonly: boolean, label: string): LinkDb {
  const db = new Database(dbPath, readonly ? { readonly: true } : undefined);
  try {
    sqliteVec.load(db);
    return db;
  } catch (error) {
    // Never leak the native handle on a failed open (Windows EPERM on
    // temp-dir cleanup otherwise).
    try {
      db.close();
    } catch {
      // fall through — the original error is the useful one
    }
    throw new Error(`${label}: could not open index (${error instanceof Error ? error.message : String(error)})`);
  }
}

/**
 * Compute and write doc->slide links for a doc pack against a training pack.
 * Returns the row count written. Throws (with a caller-presentable message)
 * on missing packs, invalid manifests, non-training doc packs refused in
 * either direction of misuse, and embedding-space mismatches.
 */
export async function computeAndWriteLinks(
  packPath: string,
  trainingPath: string,
  options: LinkPackOptions = {},
): Promise<LinkPackResult> {
  const threshold = options.threshold ?? DEFAULT_LINKS_COSINE_THRESHOLD;
  const topK = options.topK ?? LINKS_TOP_K;
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'packtool-links-'));
  let docIndex: LinkDb | null = null;
  let trainIndex: LinkDb | null = null;
  let docSource: PackSource | null = null;
  let trainSource: PackSource | null = null;
  let directoryLockPath: string | undefined;
  let directoryLockFd: number | null = null;
  let directoryLockIdentity: fs.Stats | undefined;
  let resolvedPackPath = path.resolve(packPath);
  let packIsZip = false;
  try {
    if (!fs.existsSync(resolvedPackPath)) {
      throw new Error(`pack not found: ${packPath}`);
    }
    packIsZip = fs.statSync(resolvedPackPath).isFile();
    if (!packIsZip) {
      resolvedPackPath = fs.realpathSync(resolvedPackPath);
      directoryLockPath = `${resolvedPackPath}.links.lock`;
      try {
        directoryLockFd = fs.openSync(directoryLockPath, 'wx');
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
          throw new Error(
            `doc pack directory is already being updated (lock ${directoryLockPath} exists); confirm no packtool links process is active, then remove the lock file before retrying`,
          );
        }
        throw error;
      }
      directoryLockIdentity = fs.fstatSync(directoryLockFd);
      fs.writeSync(directoryLockFd, `${process.pid}\n`);
    }

    // Materializing zip entries writes scratch files under these dirs —
    // they must exist before sourceFor().
    fs.mkdirSync(path.join(scratchDir, 'doc'), { recursive: true });
    fs.mkdirSync(path.join(scratchDir, 'train'), { recursive: true });
    docSource = await sourceFor(resolvedPackPath, path.join(scratchDir, 'doc'));
    trainSource = await sourceFor(trainingPath, path.join(scratchDir, 'train'));
    const docManifest = await readManifest(docSource, 'doc pack');
    const trainManifest = await readManifest(trainSource, 'training pack');
    if ('signature' in docManifest) {
      throw new Error('doc pack: cannot update links in a signed pack without its signing key');
    }
    if (docManifest.source_class === SOURCE_CLASS_TRAINING) {
      throw new Error(
        'doc pack refuses --pack with source_class "training": links relate DOC chunks to slides; rebuild the training pack instead',
      );
    }
    // Comparability guard (cosine is only meaningful within one embedding
    // space): same model, same width, both sides L2-normalized.
    const docEmb = docManifest.embedding;
    const trainEmb = trainManifest.embedding;
    if (docEmb.normalize !== true || trainEmb.normalize !== true) {
      throw new Error('embedding spaces are not comparable: both packs must carry normalize: true embeddings');
    }
    if (docEmb.model_id !== trainEmb.model_id) {
      throw new Error(
        `embedding spaces are not comparable: doc pack model "${docEmb.model_id}" != training pack model "${trainEmb.model_id}"`,
      );
    }
    if (docEmb.dims !== trainEmb.dims) {
      throw new Error(
        `embedding spaces are not comparable: doc pack dims ${String(docEmb.dims)} != training pack dims ${String(trainEmb.dims)}`,
      );
    }

    const materializedDocIndexPath = await docSource.materialize(INDEX_FILE_NAME);
    const trainIndexPath = await trainSource.materialize(INDEX_FILE_NAME);
    if (materializedDocIndexPath === undefined) throw new Error('doc pack: prebuilt index is missing from the pack');
    if (trainIndexPath === undefined) throw new Error('training pack: prebuilt index is missing from the pack');

    // ZIP indexes are already materialized under scratchDir. Directory sources
    // point at the original pack, so copy before opening the index for writes.
    const docIndexPath = packIsZip
      ? materializedDocIndexPath
      : path.join(scratchDir, 'doc', 'index-for-update.sqlite');
    if (!packIsZip) copyFileExclusive(materializedDocIndexPath, docIndexPath);

    trainIndex = openIndex(trainIndexPath, true, 'training pack');
    const slideRows = trainIndex
      .prepare(
        "SELECT d.path AS path, e.embedding AS embedding FROM chunks c JOIN docs d ON d.id = c.doc_id JOIN embeddings e ON e.chunk_id = c.id WHERE d.source_class = 'training'",
      )
      .all() as Array<{ path: string; embedding: unknown }>;
    const slides: LinkSlide[] = [];
    for (const row of slideRows) {
      const slideId = slideIdFromDocPath(row.path);
      if (slideId === null) continue; // non-slide training doc: no deep-link target
      slides.push({ slideId, vector: decodeVector(row.embedding) });
    }
    if (slides.length === 0) {
      throw new Error('training pack carries no slide embeddings — rebuild it with build-storyline');
    }

    docIndex = openIndex(docIndexPath, false, 'doc pack');
    const chunkRows = docIndex
      .prepare(
        'SELECT c.id AS chunk_id, d.pack_id AS pack_id, e.embedding AS embedding FROM chunks c JOIN docs d ON d.id = c.doc_id JOIN embeddings e ON e.chunk_id = c.id',
      )
      .all() as Array<{ chunk_id: string; pack_id: unknown; embedding: unknown }>;
    const chunks: LinkChunk[] = chunkRows.map((row) => ({
      chunkId: row.chunk_id,
      packId: row.pack_id === null || row.pack_id === undefined ? null : String(row.pack_id),
      vector: decodeVector(row.embedding),
    }));

    const rows: LinkRow[] = computeDocSlideLinks(chunks, slides, { threshold, topK });

    docIndex.exec('BEGIN IMMEDIATE');
    try {
      docIndex.exec('DELETE FROM links');
      const insert = docIndex.prepare(
        'INSERT INTO links (chunk_id, slide_id, pack_id, score, rank, computed_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const row of rows) {
        insert.run(row.chunk_id, row.slide_id, row.pack_id, row.score, row.rank, row.computed_at);
      }
      docIndex.exec('COMMIT');
    } catch (error) {
      try {
        docIndex.exec('ROLLBACK');
      } catch {
        // nothing to roll back, or rollback failed — original error wins
      }
      throw error;
    }
    docIndex.close();
    docIndex = null;

    const indexSha256 = await sha256File(docIndexPath);
    const updatedManifest = manifestWithIndexDigest(docManifest, indexSha256);

    if (packIsZip) {
      const updatedIndex = fs.readFileSync(docIndexPath);
      // Rewrite the zip entry with the updated index. JSZip preserves every
      // untouched entry's original date on regeneration; the replaced entry's
      // dates are set explicitly below. Publish is atomic (temp + rename).
      const zip = await JSZip.loadAsync(fs.readFileSync(resolvedPackPath));
      const indexEntry = zip.file(INDEX_FILE_NAME);
      if (indexEntry === null) throw new Error('doc pack: index entry vanished while rewriting');
      zip.file(INDEX_FILE_NAME, updatedIndex, {
        date: indexEntry.date,
        createFolders: false,
      });
      if (updatedManifest !== undefined) {
        const manifestEntry = zip.file(PACK_JSON_NAME);
        if (manifestEntry === null) throw new Error('doc pack: pack.json entry vanished while rewriting');
        zip.file(PACK_JSON_NAME, updatedManifest, {
          date: manifestEntry.date,
          createFolders: false,
        });
      }
      const updated = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
      });
      const tempOut = `${resolvedPackPath}.tmp-${process.pid}`;
      const tempZip = writeFileExclusive(tempOut, updated);
      let publishError: unknown;
      try {
        renameOwnedTemp(tempZip, resolvedPackPath);
      } catch (error) {
        publishError = error;
      }
      try {
        removeOwnedTemp(tempZip);
      } catch (cleanupError) {
        const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        const publishMessage = publishError instanceof Error ? publishError.message : String(publishError);
        throw new Error(publishError === undefined ? message : `${publishMessage}; ${message}`);
      }
      if (publishError !== undefined) {
        throw publishError;
      }
    } else {
      const packDirectory = resolvedPackPath;
      const stagingIndex = path.join(packDirectory, ...INDEX_FILE_NAME.split('/'));
      const stagingManifest = path.join(packDirectory, ...PACK_JSON_NAME.split('/'));
      const tempIndex = `${stagingIndex}.tmp-${process.pid}`;
      const tempManifest = `${stagingManifest}.tmp-${process.pid}`;
      const backupIndex = path.join(scratchDir, 'original-index.sqlite');
      const backupManifest = path.join(scratchDir, 'original-pack.json');
      const rollbackIndexPath = `${stagingIndex}.rollback-${process.pid}`;
      const rollbackManifestPath = `${stagingManifest}.rollback-${process.pid}`;
      const ownedTemps: OwnedTempFile[] = [];
      let publishIndex: OwnedTempFile | undefined;
      let publishManifest: OwnedTempFile | undefined;
      let restoreIndex: OwnedTempFile | undefined;
      let restoreManifest: OwnedTempFile | undefined;
      let indexPublished = false;
      let manifestPublished = false;
      let publicationFailure: string | undefined;
      try {
        const originalIndex = copyFileExclusive(stagingIndex, backupIndex);
        ownedTemps.push(originalIndex);
        const originalManifest = updatedManifest === undefined
          ? undefined
          : copyFileExclusive(stagingManifest, backupManifest);
        if (originalManifest !== undefined) ownedTemps.push(originalManifest);

        // Stage both outputs and their rollback copies before replacing either
        // original. Every predictable sibling path is created exclusively.
        publishIndex = copyFileExclusive(docIndexPath, tempIndex);
        ownedTemps.push(publishIndex);
        if (updatedManifest !== undefined) {
          publishManifest = writeFileExclusive(tempManifest, updatedManifest);
          ownedTemps.push(publishManifest);
          restoreManifest = copyFileExclusive(backupManifest, rollbackManifestPath);
          ownedTemps.push(restoreManifest);
        }
        restoreIndex = copyFileExclusive(backupIndex, rollbackIndexPath);
        ownedTemps.push(restoreIndex);

        renameOwnedTemp(publishIndex, stagingIndex);
        indexPublished = true;
        if (updatedManifest !== undefined) {
          renameOwnedTemp(publishManifest!, stagingManifest);
          manifestPublished = true;
        }
      } catch (error) {
        const rollbackErrors: string[] = [];
        // Each file replacement is atomic, but the pair is not: restore any
        // completed replacement if the later ordinary filesystem operation
        // fails. A process or machine crash between the two renames can still
        // leave the pair temporarily inconsistent.
        for (const [published, target] of [
          [manifestPublished, stagingManifest],
          [indexPublished, stagingIndex],
        ] as const) {
          if (!published) continue;
          const restoreTemp = target === stagingManifest ? restoreManifest : restoreIndex;
          if (restoreTemp === undefined) {
            rollbackErrors.push(`no staged rollback file exists for ${target}`);
            continue;
          }
          try {
            renameOwnedTemp(restoreTemp, target);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError instanceof Error ? rollbackError.message : String(rollbackError));
          }
        }
        const message = error instanceof Error ? error.message : String(error);
        publicationFailure = rollbackErrors.length > 0
          ? `publication failed (${message}); rollback failed (${rollbackErrors.join('; ')})`
          : `publication failed (${message})`;
      }
      const cleanupErrors: string[] = [];
      for (const temp of ownedTemps) {
        try {
          removeOwnedTemp(temp);
        } catch (error) {
          cleanupErrors.push(error instanceof Error ? error.message : String(error));
        }
      }
      if (publicationFailure !== undefined || cleanupErrors.length > 0) {
        const cleanupFailure = cleanupErrors.length > 0
          ? `temporary cleanup failed (${cleanupErrors.join('; ')})`
          : undefined;
        throw new Error([publicationFailure, cleanupFailure].filter((part) => part !== undefined).join('; '));
      }
    }

    return {
      links: rows.length,
      chunks: chunks.length,
      slides: slides.length,
      threshold,
      topK,
      outputPath: path.resolve(packPath),
    };
  } finally {
    if (docIndex !== null) {
      try {
        docIndex.close();
      } catch {
        // best-effort; the finally chain must not mask the original error
      }
    }
    if (trainIndex !== null) {
      try {
        trainIndex.close();
      } catch {
        // best-effort
      }
    }
    try {
      docSource?.dispose();
      trainSource?.dispose();
      // Always remove the mkdtemp root (covers dir-source packs, whose dispose
      // is a no-op, and every throw before the sources were assigned). The
      // materialized index copies live in the doc/train subdirs it contains;
      // real pack directories are never inside it.
      try {
        fs.rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    } finally {
      if (directoryLockFd !== null && directoryLockPath !== undefined) {
        const lockFd = directoryLockFd;
        directoryLockFd = null;
        const releaseErrors: string[] = [];
        try {
          fs.closeSync(lockFd);
        } catch (error) {
          releaseErrors.push(error instanceof Error ? error.message : String(error));
        }
        try {
          const currentIdentity = fs.statSync(directoryLockPath);
          if (
            directoryLockIdentity !== undefined &&
            (currentIdentity.dev !== directoryLockIdentity.dev || currentIdentity.ino !== directoryLockIdentity.ino)
          ) {
            releaseErrors.push('lock path no longer identifies the lock acquired by this operation; leaving it in place');
          } else {
            fs.unlinkSync(directoryLockPath);
          }
        } catch (error) {
          releaseErrors.push(error instanceof Error ? error.message : String(error));
        }
        if (releaseErrors.length > 0) {
          throw new Error(`doc pack: could not release links lock ${directoryLockPath}: ${releaseErrors.join('; ')}`);
        }
      }
    }
  }
}

/** Return a rewritten manifest only when it already describes an index. */
function manifestWithIndexDigest(manifest: PackManifest, sha256: string): Buffer | undefined {
  if (manifest.index === undefined) return undefined;
  return Buffer.from(
    `${JSON.stringify({ ...manifest, index: { ...manifest.index, sha256 } }, null, 2)}\n`,
    'utf8',
  );
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

interface OwnedTempFile {
  path: string;
  dev: number;
  ino: number;
  moved: boolean;
}

function writeFileExclusive(filePath: string, contents: Buffer): OwnedTempFile {
  return createExclusiveTemp(filePath, (fd) => fs.writeFileSync(fd, contents));
}

/** Copy large indexes through a fixed-size buffer into an exclusively-created file. */
function copyFileExclusive(sourcePath: string, destinationPath: string): OwnedTempFile {
  return createExclusiveTemp(destinationPath, (destinationFd) => {
    const sourceFd = fs.openSync(sourcePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let bytesRead: number;
      while ((bytesRead = fs.readSync(sourceFd, buffer, 0, buffer.length, null)) > 0) {
        let offset = 0;
        while (offset < bytesRead) {
          const bytesWritten = fs.writeSync(destinationFd, buffer, offset, bytesRead - offset);
          if (bytesWritten <= 0) throw new Error(`could not complete write to ${destinationPath}`);
          offset += bytesWritten;
        }
      }
    } finally {
      fs.closeSync(sourceFd);
    }
  });
}

function createExclusiveTemp(filePath: string, write: (fd: number) => void): OwnedTempFile {
  const fd = fs.openSync(filePath, 'wx');
  let temp: OwnedTempFile | undefined;
  try {
    const identity = fs.fstatSync(fd);
    temp = { path: filePath, dev: identity.dev, ino: identity.ino, moved: false };
    write(fd);
    fs.closeSync(fd);
    return temp;
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // preserve the staging error
    }
    if (temp !== undefined) {
      try {
        removeOwnedTemp(temp);
      } catch (cleanupError) {
        const stageMessage = error instanceof Error ? error.message : String(error);
        const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new Error(`could not stage ${filePath} (${stageMessage}); cleanup failed (${cleanupMessage})`);
      }
    }
    throw error;
  }
}

function assertOwnedTemp(temp: OwnedTempFile): void {
  const identity = fs.lstatSync(temp.path);
  if (identity.dev !== temp.dev || identity.ino !== temp.ino) {
    throw new Error(`temporary path no longer identifies the file created by this operation: ${temp.path}`);
  }
}

function renameOwnedTemp(temp: OwnedTempFile, target: string): void {
  assertOwnedTemp(temp);
  fs.renameSync(temp.path, target);
  temp.moved = true;
}

function removeOwnedTemp(temp: OwnedTempFile): void {
  if (temp.moved) return;
  try {
    assertOwnedTemp(temp);
    fs.unlinkSync(temp.path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
}
