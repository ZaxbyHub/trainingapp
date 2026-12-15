import { createHash } from 'node:crypto';
import fs from 'node:fs';
import JSZip from 'jszip';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writePackIndex, type PackIndexChunkRow, type PackIndexDocRow } from '../../build/index-writer.js';
import { INDEX_FILE_NAME, PACK_JSON_NAME, type PackManifest } from '../../build/pack-json.js';
import { verifyPack } from '../../build/verify.js';
import { computeAndWriteLinks } from '../link-pack.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DIMS = 8;
const PUBLISHED_AT = '2026-12-15T00:00:00.000Z';
const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function newScratchDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packtool-link-digest-'));
  scratchDirs.push(dir);
  return dir;
}

function manifestFor(id: string, sourceClass: string, docPath: string, docSha: string): PackManifest {
  return {
    id,
    name: id,
    version: '1.0.0',
    published_at: PUBLISHED_AT,
    source_class: sourceClass,
    embedding: { model_id: 'link-digest-test-model', dims: DIMS, normalize: true },
    chunking: { strategy: 'fixed-words', size: 200, overlap: 20 },
    docs: [{ path: docPath, sha256: docSha, title: id, mime: 'application/json' }],
    index: { path: INDEX_FILE_NAME, schema_version: 3, sqlite_vec_version: '0.1.9' },
  };
}

function createPack(directory: string, id: string, sourceClass: string, docPath: string, vector: number[]): string {
  fs.mkdirSync(directory, { recursive: true });
  const docBytes = Buffer.from(JSON.stringify({ id, text: 'test content' }) + '\n');
  const docSha = createHash('sha256').update(docBytes).digest('hex');
  const manifest = manifestFor(id, sourceClass, docPath, docSha);
  const docId = `${id}-doc`;
  const docRow: PackIndexDocRow = {
    docId,
    path: docPath,
    sha256: docSha,
    title: id,
    publishedAt: PUBLISHED_AT,
  };
  const chunkRow: PackIndexChunkRow = {
    chunkId: `${id}-chunk`,
    docId,
    chunkIndex: 0,
    text: 'test content',
    contentHash: `${id}-content-hash`,
    vector,
  };
  fs.mkdirSync(path.dirname(path.join(directory, docPath)), { recursive: true });
  fs.writeFileSync(path.join(directory, docPath), docBytes);
  writePackIndex({
    dbPath: path.join(directory, INDEX_FILE_NAME),
    repoRoot: REPO_ROOT,
    dims: DIMS,
    manifest,
    docs: [docRow],
    chunks: [chunkRow],
  });
  fs.writeFileSync(path.join(directory, PACK_JSON_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
  return directory;
}

async function zipPack(directory: string, zipPath: string): Promise<void> {
  const zip = new JSZip();
  const date = new Date('2024-03-04T05:06:08.000Z');
  for (const name of [PACK_JSON_NAME, INDEX_FILE_NAME]) {
    zip.file(name, fs.readFileSync(path.join(directory, name)), { date, createFolders: false });
  }
  const docsDirectory = path.join(directory, 'docs');
  for (const name of fs.readdirSync(docsDirectory)) {
    zip.file(`docs/${name}`, fs.readFileSync(path.join(docsDirectory, name)), { date, createFolders: false });
  }
  fs.writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

function indexDigest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function directoryLockPath(packDirectory: string): string {
  return `${fs.realpathSync(packDirectory)}.links.lock`;
}

describe('computeAndWriteLinks refreshes the index digest in pack.json', () => {
  it('updates directory packs and adds a digest to an unsigned legacy index manifest', async () => {
    const root = newScratchDir();
    const docPath = createPack(path.join(root, 'docs-pack'), 'docs-pack', 'user', 'docs/guide.json', [1, 0, 0, 0, 0, 0, 0, 0]);
    const trainingPath = createPack(
      path.join(root, 'training-pack'),
      'training-pack',
      'training',
      'docs/slide-001-S1.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );

    await computeAndWriteLinks(docPath, trainingPath);

    const indexBytes = fs.readFileSync(path.join(docPath, INDEX_FILE_NAME));
    const manifest = JSON.parse(fs.readFileSync(path.join(docPath, PACK_JSON_NAME), 'utf8')) as Record<string, unknown>;
    expect((manifest['index'] as { sha256?: string }).sha256).toBe(indexDigest(indexBytes));
    expect(manifest.id).toBe('docs-pack');
    expect((manifest.index as { sqlite_vec_version: string }).sqlite_vec_version).toBe('0.1.9');
    expect(manifest.docs).toHaveLength(1);
    expect(fs.existsSync(directoryLockPath(docPath))).toBe(false);
    expect((await verifyPack(docPath)).ok).toBe(true);
  });

  it('updates ZIP packs and preserves the replaced entries’ dates and manifest fields', async () => {
    const root = newScratchDir();
    const sourceDir = createPack(
      path.join(root, 'docs-source'),
      'docs-source',
      'user',
      'docs/guide.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const trainingPath = createPack(
      path.join(root, 'training-pack'),
      'training-pack',
      'training',
      'docs/slide-001-S1.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const zipPath = path.join(root, 'docs-pack.zip');
    await zipPack(sourceDir, zipPath);
    const before = await JSZip.loadAsync(fs.readFileSync(zipPath));
    const indexDate = before.file(INDEX_FILE_NAME)?.date.getTime();
    const manifestDate = before.file(PACK_JSON_NAME)?.date.getTime();

    await computeAndWriteLinks(zipPath, trainingPath);

    const after = await JSZip.loadAsync(fs.readFileSync(zipPath));
    const indexBytes = Buffer.from((await after.file(INDEX_FILE_NAME)?.async('nodebuffer')) ?? []);
    const manifestBytes = Buffer.from((await after.file(PACK_JSON_NAME)?.async('nodebuffer')) ?? []);
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as Record<string, unknown>;
    expect((manifest['index'] as { sha256?: string }).sha256).toBe(indexDigest(indexBytes));
    expect(manifest.id).toBe('docs-source');
    expect((manifest.index as { sqlite_vec_version: string }).sqlite_vec_version).toBe('0.1.9');
    expect(after.file(INDEX_FILE_NAME)?.date.getTime()).toBe(indexDate);
    expect(after.file(PACK_JSON_NAME)?.date.getTime()).toBe(manifestDate);
    expect((await verifyPack(zipPath)).ok).toBe(true);
  });

  it('refuses a signed directory pack before changing either file', async () => {
    const root = newScratchDir();
    const docPath = createPack(
      path.join(root, 'signed-docs-pack'),
      'signed-docs-pack',
      'user',
      'docs/guide.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const trainingPath = createPack(
      path.join(root, 'training-pack'),
      'training-pack',
      'training',
      'docs/slide-001-S1.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const manifestPath = path.join(docPath, PACK_JSON_NAME);
    const originalManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    originalManifest.signature = { algorithm: 'ed25519', key_id: 'test-key', value: 'signature' };
    const signedBytes = Buffer.from(`${JSON.stringify(originalManifest, null, 2)}\n`);
    fs.writeFileSync(manifestPath, signedBytes);
    const indexPath = path.join(docPath, INDEX_FILE_NAME);
    const originalIndexDigest = indexDigest(fs.readFileSync(indexPath));

    await expect(computeAndWriteLinks(docPath, trainingPath)).rejects.toThrow(/signed pack without its signing key/);

    expect(fs.readFileSync(manifestPath)).toEqual(signedBytes);
    expect(indexDigest(fs.readFileSync(indexPath))).toBe(originalIndexDigest);
    expect(fs.existsSync(directoryLockPath(docPath))).toBe(false);
  });

  it('refuses an existing directory lock without changing the pack or removing that lock', async () => {
    const root = newScratchDir();
    const docPath = createPack(
      path.join(root, 'locked-docs-pack'),
      'locked-docs-pack',
      'user',
      'docs/guide.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const trainingPath = createPack(
      path.join(root, 'training-pack'),
      'training-pack',
      'training',
      'docs/slide-001-S1.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const lockPath = directoryLockPath(docPath);
    const lockContents = Buffer.from('owned by another writer\n');
    fs.writeFileSync(lockPath, lockContents);
    const indexPath = path.join(docPath, INDEX_FILE_NAME);
    const manifestPath = path.join(docPath, PACK_JSON_NAME);
    const originalIndex = fs.readFileSync(indexPath);
    const originalManifest = fs.readFileSync(manifestPath);

    await expect(computeAndWriteLinks(docPath, trainingPath)).rejects.toThrow(
      `doc pack directory is already being updated (lock ${lockPath} exists)`,
    );

    expect(fs.readFileSync(indexPath)).toEqual(originalIndex);
    expect(fs.readFileSync(manifestPath)).toEqual(originalManifest);
    expect(fs.readFileSync(lockPath)).toEqual(lockContents);
  });

  it('releases its directory lock after failure so a retry can publish', async () => {
    const root = newScratchDir();
    const docPath = createPack(
      path.join(root, 'retry-docs-pack'),
      'retry-docs-pack',
      'user',
      'docs/guide.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const invalidTrainingPath = path.join(root, 'invalid-training');
    fs.mkdirSync(invalidTrainingPath);
    const trainingPath = createPack(
      path.join(root, 'training-pack'),
      'training-pack',
      'training',
      'docs/slide-001-S1.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const lockPath = directoryLockPath(docPath);

    await expect(computeAndWriteLinks(docPath, invalidTrainingPath)).rejects.toThrow(
      'training pack: pack.json is missing from the pack',
    );
    expect(fs.existsSync(lockPath)).toBe(false);

    await computeAndWriteLinks(docPath, trainingPath);

    const indexBytes = fs.readFileSync(path.join(docPath, INDEX_FILE_NAME));
    const manifest = JSON.parse(fs.readFileSync(path.join(docPath, PACK_JSON_NAME), 'utf8')) as Record<string, unknown>;
    expect((manifest['index'] as { sha256?: string }).sha256).toBe(indexDigest(indexBytes));
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('restores the original directory pack if manifest publication fails after index replacement', async () => {
    const root = newScratchDir();
    const docPath = createPack(
      path.join(root, 'rollback-docs-pack'),
      'rollback-docs-pack',
      'user',
      'docs/guide.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const trainingPath = createPack(
      path.join(root, 'training-pack'),
      'training-pack',
      'training',
      'docs/slide-001-S1.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const indexPath = path.join(docPath, INDEX_FILE_NAME);
    const manifestPath = path.join(docPath, PACK_JSON_NAME);
    const lockPath = directoryLockPath(docPath);
    const originalIndex = fs.readFileSync(indexPath);
    const originalManifest = fs.readFileSync(manifestPath);
    const realRenameSync = fs.renameSync.bind(fs);
    let manifestRenameRejected = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (!manifestRenameRejected && path.resolve(String(target)) === manifestPath && String(source).includes('.tmp-')) {
        manifestRenameRejected = true;
        throw Object.assign(new Error('injected manifest publication failure'), { code: 'EIO' });
      }
      return realRenameSync(source, target);
    });

    try {
      await expect(computeAndWriteLinks(docPath, trainingPath)).rejects.toThrow(
        'publication failed (injected manifest publication failure)',
      );
    } finally {
      renameSpy.mockRestore();
    }

    expect(manifestRenameRejected).toBe(true);
    expect(fs.readFileSync(indexPath)).toEqual(originalIndex);
    expect(fs.readFileSync(manifestPath)).toEqual(originalManifest);
    expect((await verifyPack(docPath)).ok).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);

    await computeAndWriteLinks(docPath, trainingPath);

    const indexBytes = fs.readFileSync(indexPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    expect((manifest['index'] as { sha256?: string }).sha256).toBe(indexDigest(indexBytes));
    expect((await verifyPack(docPath)).ok).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('does not overwrite a pre-existing directory staging path or publish partial files', async () => {
    const root = newScratchDir();
    const docPath = createPack(
      path.join(root, 'collision-docs-pack'),
      'collision-docs-pack',
      'user',
      'docs/guide.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const trainingPath = createPack(
      path.join(root, 'training-pack'),
      'training-pack',
      'training',
      'docs/slide-001-S1.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const indexPath = path.join(docPath, INDEX_FILE_NAME);
    const manifestPath = path.join(docPath, PACK_JSON_NAME);
    const tempIndexPath = `${indexPath}.tmp-${process.pid}`;
    const sentinel = Buffer.from('pre-existing staging file\n');
    const originalIndex = fs.readFileSync(indexPath);
    const originalManifest = fs.readFileSync(manifestPath);
    fs.writeFileSync(tempIndexPath, sentinel);

    await expect(computeAndWriteLinks(docPath, trainingPath)).rejects.toThrow(/EEXIST|already exists/);

    expect(fs.readFileSync(tempIndexPath)).toEqual(sentinel);
    expect(fs.readFileSync(indexPath)).toEqual(originalIndex);
    expect(fs.readFileSync(manifestPath)).toEqual(originalManifest);
    expect(fs.existsSync(directoryLockPath(docPath))).toBe(false);
  });

  it('does not overwrite a pre-existing ZIP staging path or publish the archive', async () => {
    const root = newScratchDir();
    const sourceDir = createPack(
      path.join(root, 'zip-collision-source'),
      'zip-collision-source',
      'user',
      'docs/guide.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const trainingPath = createPack(
      path.join(root, 'training-pack'),
      'training-pack',
      'training',
      'docs/slide-001-S1.json',
      [1, 0, 0, 0, 0, 0, 0, 0],
    );
    const zipPath = path.join(root, 'collision-docs-pack.zip');
    await zipPack(sourceDir, zipPath);
    const tempZipPath = `${zipPath}.tmp-${process.pid}`;
    const sentinel = Buffer.from('pre-existing ZIP staging file\n');
    const originalZip = fs.readFileSync(zipPath);
    fs.writeFileSync(tempZipPath, sentinel);

    await expect(computeAndWriteLinks(zipPath, trainingPath)).rejects.toThrow(/EEXIST|already exists/);

    expect(fs.readFileSync(tempZipPath)).toEqual(sentinel);
    expect(fs.readFileSync(zipPath)).toEqual(originalZip);
  });
});
