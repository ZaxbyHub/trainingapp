// Issue #412 AC2: large pack artifacts stay file-backed from the updater
// through the loopback install route. This is an acceptance test for the
// streaming file contract, not a benchmark: archive/request data is generated
// and transferred in bounded chunks and the real PackManager applies its
// Ed25519 manifest gate.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { afterEach, describe, expect } from 'vitest';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const LARGE_ARCHIVE_BYTES = 292 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 256 * 1024;
const TOKEN = 'packs-streaming-large-upload-token';
const TOKEN_HEADER = 'X-Desktop-Token';
const PUBLISHED_AT = '2026-12-15T00:00:00Z';

function findRepoRoot(dir: string): string {
  let current = dir;
  for (let i = 0; i < 32; i += 1) {
    if (fs.existsSync(path.join(current, 'contracts', 'api.openapi.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('could not locate the repo root (contracts/api.openapi.yaml not found)');
}

const REPO_ROOT = findRepoRoot(THIS_DIR);
const itReal = nativeDepsIt('packs-streaming-large-upload');
const tempDirs: string[] = [];
const openStores: Array<{ close(): void }> = [];
const openServers: http.Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (openStores.length > 0) {
    const store = openStores.pop();
    if (store !== undefined) {
      try {
        store.close();
      } catch {
        // The server may already have closed this store.
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: STREAM_CHUNK_BYTES })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function crc32File(filePath: string): Promise<number> {
  let crc = 0xffffffff;
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: STREAM_CHUNK_BYTES })) {
    const bytes = chunk as Buffer;
    for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface StoredZipEntry {
  name: string;
  data?: Buffer;
  filePath?: string;
  size: number;
  crc: number;
}

function localHeader(name: Buffer, size: number, crc: number): Buffer {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(0, 8); // STORE; no compression
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(0x21, 12);
  header.writeUInt32LE(crc, 14);
  header.writeUInt32LE(size, 18);
  header.writeUInt32LE(size, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

function centralHeader(entry: StoredZipEntry, name: Buffer, offset: number): Buffer {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(0, 12);
  header.writeUInt16LE(0x21, 14);
  header.writeUInt32LE(entry.crc, 16);
  header.writeUInt32LE(entry.size, 20);
  header.writeUInt32LE(entry.size, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  header.writeUInt32LE(offset, 42);
  return header;
}

async function writeStoredZip(archivePath: string, entries: StoredZipEntry[]): Promise<void> {
  fs.writeFileSync(archivePath, Buffer.alloc(0));
  let offset = 0;
  const central: Array<{ entry: StoredZipEntry; name: Buffer; offset: number }> = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    fs.appendFileSync(archivePath, localHeader(name, entry.size, entry.crc));
    fs.appendFileSync(archivePath, name);
    if (entry.data !== undefined) {
      fs.appendFileSync(archivePath, entry.data);
    } else if (entry.filePath !== undefined) {
      await pipeline(
        fs.createReadStream(entry.filePath, { highWaterMark: STREAM_CHUNK_BYTES }),
        fs.createWriteStream(archivePath, { flags: 'a' }),
      );
    } else {
      throw new Error(`ZIP entry ${entry.name} has no data source`);
    }
    central.push({ entry, name, offset });
    offset += 30 + name.length + entry.size;
  }

  const centralOffset = offset;
  let centralSize = 0;
  for (const record of central) {
    const header = centralHeader(record.entry, record.name, record.offset);
    fs.appendFileSync(archivePath, header);
    fs.appendFileSync(archivePath, record.name);
    centralSize += header.length + record.name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(0, 20);
  fs.appendFileSync(archivePath, end);
}

interface PackArchive {
  path: string;
  packId: string;
  version: string;
  sizeBytes: number;
  sha256: string;
}

async function makePackArchive(
  root: string,
  version: string,
  signingKey: KeyObject | undefined,
  paddingBytes: number,
): Promise<PackArchive> {
  const packId = 'streaming-large-pack';
  const packDir = path.join(root, `pack-${version}`);
  fs.mkdirSync(path.join(packDir, 'docs'), { recursive: true });
  const document = Buffer.from(JSON.stringify({ title: 'Stream probe', text: 'A small document verifies the installed pack.' }));
  fs.writeFileSync(path.join(packDir, 'docs', 'a.json'), document);
  const manifest: Record<string, unknown> = {
    id: packId,
    name: 'Streaming large pack probe',
    version,
    published_at: PUBLISHED_AT,
    source_class: 'user',
    embedding: { model_id: 'hash', dims: 8, normalize: false },
    chunking: { strategy: 'fixed-words', size: 128, overlap: 0 },
    docs: [
      {
        path: 'docs/a.json',
        sha256: createHash('sha256').update(document).digest('hex'),
        title: 'Stream probe',
        mime: 'application/json',
      },
    ],
  };

  const extractMod = await import('../../main/backend/packs/pack-extract.js');
  if (signingKey !== undefined) {
    const signature = cryptoSign(
      null,
      extractMod.canonicalManifestBytes(Buffer.from(JSON.stringify(manifest))),
      signingKey,
    );
    manifest['signature'] = {
      algorithm: 'ed25519',
      key_id: 'large-upload-test-key',
      value: signature.toString('base64'),
    };
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  fs.writeFileSync(path.join(packDir, 'pack.json'), manifestBytes);

  const entries: StoredZipEntry[] = [
    { name: 'pack.json', data: manifestBytes, size: manifestBytes.length, crc: crc32(manifestBytes) },
    { name: 'docs/a.json', data: document, size: document.length, crc: crc32(document) },
  ];
  if (paddingBytes > 0) {
    const paddingPath = path.join(packDir, 'padding.bin');
    const fd = fs.openSync(paddingPath, 'w');
    try {
      // Sparse zero-filled file; the ZIP writer streams it as a
      // harmless unlisted archive entry. PackManager only ingests manifest
      // docs, so the large payload does not create a giant text document.
      fs.ftruncateSync(fd, paddingBytes);
    } finally {
      fs.closeSync(fd);
    }
    entries.push({
      name: 'padding.bin',
      filePath: paddingPath,
      size: paddingBytes,
      crc: await crc32File(paddingPath),
    });
  }

  const archivePath = path.join(root, `pack-${version}.zip`);
  await writeStoredZip(archivePath, entries);
  const sizeBytes = fs.statSync(archivePath).size;
  return { path: archivePath, packId, version, sizeBytes, sha256: await sha256File(archivePath) };
}

async function makeWorkspace(root: string, trustedKey: { key_id: string; public_key: string }) {
  const storeMod = await import('../../main/backend/store/sqlite-store.js');
  const managerMod = await import('../../main/backend/store/pack-manager.js');
  const embedderMod = await import('../../main/backend/ingest/embedder.js');
  const store = storeMod.openStore({ dbPath: path.join(root, 'store.db'), dims: 8 });
  openStores.push(store);
  const manager = new managerMod.PackManager({
    store,
    embedder: new embedderMod.HashEmbedder({ dims: 8 }),
    packsRoot: path.join(root, 'installed-packs'),
    repoRoot: REPO_ROOT,
    packsSecurity: {
      embeddingModelId: 'hash',
      requireSignature: true,
      trustedKeys: [trustedKey],
    },
  });
  return manager;
}

async function startServer(packsProvider: () => unknown): Promise<{ port: number; server: http.Server }> {
  const serverMod = await import('../../main/backend/server.js');
  const guardMod = await import('../../main/security/loopback-guard.js');
  const engineMod = await import('../../main/backend/engine.js');
  const server = serverMod.createBackendServer({
    guard: guardMod.createLoopbackGuard({ token: TOKEN }),
    tokenHeaderName: TOKEN_HEADER,
    engine: new engineMod.StubEngine(),
    packs: packsProvider as never,
  });
  const port = await serverMod.listenOnRandomPort(server);
  openServers.push(server);
  return { port, server };
}

function signedFeedEntry(archive: PackArchive, privateKey: KeyObject) {
  return {
    version: archive.version,
    published_at: PUBLISHED_AT,
    sha256: archive.sha256,
    size_bytes: archive.sizeBytes,
    download_url: `https://updates.example.invalid/${archive.packId}-${archive.version}.zip`,
    signature: {
      algorithm: 'ed25519',
      key_id: 'large-upload-test-key',
      value: cryptoSign(null, Buffer.from(archive.sha256, 'utf8'), privateKey).toString('base64'),
    },
  };
}

describe('large pack upload and auto-update streaming (issue #412 AC2)', () => {
  itReal('installs a 292 MiB-class signed artifact through the real POST route and cleans failed staging', async () => {
    const root = makeTempDir('packs-streaming-large-');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const trustedKey = {
      key_id: 'large-upload-test-key',
      public_key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    };
    const large = await makePackArchive(root, '1.0.0', privateKey, LARGE_ARCHIVE_BYTES);
    expect(large.sizeBytes).toBeGreaterThanOrEqual(LARGE_ARCHIVE_BYTES);
    expect(large.sizeBytes).toBeLessThan(MAX_ARCHIVE_BYTES);

    const manager = await makeWorkspace(root, trustedKey);
    const surfaceMod = await import('../../main/backend/packs/surface.js');
    const realSurface = surfaceMod.createPackSurface(manager as never);
    const stagedPaths: string[] = [];
    const stagedSizes: number[] = [];
    const surface = {
      ...realSurface,
      installZipFile: async (archivePath: string, filename: string) => {
        stagedPaths.push(archivePath);
        expect(path.extname(filename)).toBe('.zip');
        stagedSizes.push(fs.statSync(archivePath).size);
        return realSurface.installZipFile(archivePath, filename);
      },
    };
    const { port } = await startServer(() => surface);
    const updateMod = await import('../../main/update-checker.js');
    const installer = updateMod.loopbackPackInstallerFile(
      `http://127.0.0.1:${port}`,
      TOKEN,
      TOKEN_HEADER,
    );

    const feedEntry = signedFeedEntry(large, privateKey);
    const feed = {
      schema_version: 1,
      packs: [{ pack_id: large.packId, versions: [feedEntry] }],
    };
    const feedBytes = Buffer.from(JSON.stringify(feed), 'utf8');
    const signatureBytes = Buffer.from(JSON.stringify({
      algorithm: 'ed25519',
      key_id: trustedKey.key_id,
      value: cryptoSign(null, Buffer.concat([
        Buffer.from('TrainingApp pack feed v1\n', 'ascii'),
        feedBytes,
      ]), privateKey).toString('base64'),
    }), 'utf8');
    const checked = await updateMod.runUpdateCheck(
      { optIn: true, feedUrl: 'https://updates.example.invalid/feed.json' },
      [{ packId: large.packId, version: '0.9.0' }],
      { fetchFeed: async () => ({ feedBytes, signatureBytes }) },
      [trustedKey],
    );
    if (checked.skipped) throw new Error(`large signed update unexpectedly skipped: ${checked.reason}`);
    expect(checked.error).toBeUndefined();
    const candidate = checked.candidates[0];
    const entry = checked.entries?.[large.packId];
    if (candidate === undefined || entry === undefined) {
      throw new Error('the 292 MiB signed feed entry was not accepted as an update candidate');
    }
    const downloadedPaths: string[] = [];
    const baselineArrayBuffers = process.memoryUsage().arrayBuffers;
    let peakArrayBuffers = baselineArrayBuffers;
    const memoryProbe = setInterval(() => {
      peakArrayBuffers = Math.max(peakArrayBuffers, process.memoryUsage().arrayBuffers);
    }, 10);
    let downloaded: Awaited<ReturnType<typeof updateMod.applyPackUpdate>>;
    try {
      downloaded = await updateMod.applyPackUpdate(
        candidate,
        entry,
        {
          downloadArtifactFile: async (_url, expectedBytes, destination) => {
            downloadedPaths.push(destination);
            expect(expectedBytes).toBe(large.sizeBytes);
            // Keep the injected copy outside the JavaScript buffer budget.
            await fs.promises.copyFile(large.path, destination);
          },
          installZipFile: installer,
        },
        [trustedKey],
      );
    } finally {
      peakArrayBuffers = Math.max(peakArrayBuffers, process.memoryUsage().arrayBuffers);
      clearInterval(memoryProbe);
    }
    expect(peakArrayBuffers - baselineArrayBuffers).toBeLessThan(50 * 1024 * 1024);
    expect(downloaded).toEqual({ applied: true, version: '1.0.0' });
    expect(stagedPaths).toHaveLength(1);
    expect(fs.existsSync(stagedPaths[0])).toBe(false);
    expect(downloadedPaths).toHaveLength(1);
    expect(fs.existsSync(downloadedPaths[0])).toBe(false);
    expect((await manager.listInstalled()).some((pack) => pack.packId === large.packId && pack.version === large.version)).toBe(true);

    // The feed entry remains Ed25519-signed and size-correct, but this package
    // has no pack-manifest signature. The real install gate must reject it;
    // both the updater download and POST staging file must still be removed.
    const unsigned = await makePackArchive(root, '1.0.1', undefined, 0);
    const unsignedEntry = signedFeedEntry(unsigned, privateKey);
    const unsignedCandidate = {
      ...candidate,
      availableVersion: unsigned.version,
      publishedAt: unsignedEntry.published_at,
      downloadUrl: unsignedEntry.download_url,
      sha256: unsignedEntry.sha256,
      sizeBytes: unsignedEntry.size_bytes,
    };
    const unsignedDownloadedPaths: string[] = [];
    const rejected = await updateMod.applyPackUpdate(
      unsignedCandidate,
      unsignedEntry,
      {
        downloadArtifactFile: async (_url, _expectedBytes, destination) => {
          unsignedDownloadedPaths.push(destination);
          await pipeline(
            fs.createReadStream(unsigned.path, { highWaterMark: STREAM_CHUNK_BYTES }),
            fs.createWriteStream(destination),
          );
        },
        installZipFile: installer,
      },
      [trustedKey],
    );
    expect(rejected.applied).toBe(false);
    expect(rejected.reason).toMatch(/signature/i);
    expect(stagedSizes).toEqual([large.sizeBytes, unsigned.sizeBytes]);
    expect(stagedPaths).toHaveLength(2);
    expect(fs.existsSync(stagedPaths[1])).toBe(false);
    expect(fs.existsSync(unsignedDownloadedPaths[0])).toBe(false);

    // Preserve the metadata-size gate independently from the package gate.
    // The downloader writes the small archive while the signed feed declares
    // one extra byte; it must be refused before another POST is attempted.
    const wrongSizeEntry = signedFeedEntry(unsigned, privateKey);
    wrongSizeEntry.size_bytes += 1;
    const wrongSizeCandidate = {
      ...unsignedCandidate,
      sizeBytes: wrongSizeEntry.size_bytes,
    };
    const wrongSizePaths: string[] = [];
    const wrongSize = await updateMod.applyPackUpdate(
      wrongSizeCandidate,
      wrongSizeEntry,
      {
        downloadArtifactFile: async (_url, _expectedBytes, destination) => {
          wrongSizePaths.push(destination);
          await pipeline(
            fs.createReadStream(unsigned.path, { highWaterMark: STREAM_CHUNK_BYTES }),
            fs.createWriteStream(destination),
          );
        },
        installZipFile: installer,
      },
      [trustedKey],
    );
    expect(wrongSize.applied).toBe(false);
    expect(wrongSize.reason).toMatch(/size|length/i);
    expect(stagedPaths).toHaveLength(2);
    expect(fs.existsSync(wrongSizePaths[0])).toBe(false);

    // A digest signed by the trusted key still cannot authorize different
    // bytes. Verify that the updater drops its staging file without calling
    // the route when the file hash disagrees with the signed digest.
    const wrongDigest = '0'.repeat(64);
    const wrongDigestEntry = {
      ...signedFeedEntry(unsigned, privateKey),
      sha256: wrongDigest,
      signature: {
        algorithm: 'ed25519',
        key_id: trustedKey.key_id,
        value: cryptoSign(null, Buffer.from(wrongDigest, 'utf8'), privateKey).toString('base64'),
      },
    };
    const wrongDigestCandidate = { ...unsignedCandidate, sha256: wrongDigest };
    const wrongDigestPaths: string[] = [];
    const digestRejected = await updateMod.applyPackUpdate(
      wrongDigestCandidate,
      wrongDigestEntry,
      {
        downloadArtifactFile: async (_url, _expectedBytes, destination) => {
          wrongDigestPaths.push(destination);
          await pipeline(
            fs.createReadStream(unsigned.path, { highWaterMark: STREAM_CHUNK_BYTES }),
            fs.createWriteStream(destination),
          );
        },
        installZipFile: installer,
      },
      [trustedKey],
    );
    expect(digestRejected.applied).toBe(false);
    expect(digestRejected.reason).toMatch(/sha256|digest/i);
    expect(stagedPaths).toHaveLength(2);
    expect(fs.existsSync(wrongDigestPaths[0])).toBe(false);
  });
});
