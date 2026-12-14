// pack-manager-upgrade-remove-integrity.test.ts — AC2 acceptance check (issue #411).
//
// The pack lifecycle must be VERSION-AWARE and must never mix embedding
// spaces. Four defect families are frozen here:
//
//   1. SHARED CONTENT. Two versions of one pack id share a byte-identical
//      document (one docs row, one claim per claimant). Removing the INACTIVE
//      version releases the VERSIONLESS claim 'pack:<id>' and deletes the
//      document, its chunks, embeddings, FTS rows and claims — while the
//      ACTIVE version still ships that document.
//   2. LINKS. The upgrade imports the new version's shipped links and then
//      calls removeLinksForPack(pack id) — a pack-id-wide delete that also
//      kills the links the same call just wrote. Removing an inactive
//      version deletes the ACTIVE version's distinct links the same way.
//   3. INGEST MODEL GATE. The ingest pipeline never compares the ACTUAL
//      embedder model with the model's already recorded in the store, so a
//      second model writes vectors into a foreign embedding space.
//   4. INSTALL MODEL GATES. The classic path validates the CONFIGURED model
//      instead of the actual/existing store model; the prebuilt path compares
//      the index's model with EXACT strings, never binds the index's model to
//      the manifest's declared model, and accepts an index with NO model stamp
//      at all.
//
// RED AT BASE, GREEN AFTER THE FIX (frozen acceptance contract).
//
// The packs are REAL packs built by the packtool CLI (hash embedder: no model
// weights, no network), unpacked to a folder the PackManager installs from.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { afterEach, describe, expect } from 'vitest';
import JSZip from 'jszip';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(dir: string): string {
  let current = dir;
  for (let i = 0; i < 32; i += 1) {
    if (fs.existsSync(path.join(current, 'contracts', 'api.openapi.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('could not locate the repo root (marker contracts/api.openapi.yaml not found)');
}

const REPO_ROOT = findRepoRoot(THIS_DIR);
const PACKTOOL_CLI = path.join(REPO_ROOT, 'packtool', 'dist', 'cli.js');
const desktopRequire = createRequire(path.join(REPO_ROOT, 'desktop', 'package.json'));
const itReal = nativeDepsIt('pack-manager-upgrade-remove-integrity');

const DIMS = 384;
const PIPELINE_CONFIG = { maxConcurrentFiles: 2, chunkWordCount: 256, chunkOverlapWords: 100 };

const tempDirs: string[] = [];
const openStores: Array<{ close(): void }> = [];
const TASK_TMP_ROOT = path.join(os.tmpdir(), `trainingapp-issue-411-${process.pid}`);

afterEach(() => {
  const cleanupErrors: unknown[] = [];
  while (openStores.length > 0) {
    const store = openStores.pop();
    try {
      store?.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }
  try {
    fs.rmSync(TASK_TMP_ROOT, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, 'failed to clean up AC2 lifecycle test resources');
  }
});

function makeTempDir(prefix: string): string {
  fs.mkdirSync(TASK_TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TASK_TMP_ROOT, prefix));
  tempDirs.push(dir);
  return dir;
}

interface SqlDb {
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

async function loadModules() {
  const storeMod = await import('../../main/backend/store/sqlite-store.js');
  const managerMod = await import('../../main/backend/store/pack-manager.js');
  const embedderMod = await import('../../main/backend/ingest/embedder.js');
  const pipelineMod = await import('../../main/backend/ingest/pipeline.js');
  return {
    openStore: storeMod.openStore,
    PackManager: managerMod.PackManager,
    PackManagerError: managerMod.PackManagerError,
    HashEmbedder: embedderMod.HashEmbedder,
    IngestPipeline: pipelineMod.IngestPipeline,
  };
}

/**
 * An embedder that is the REAL hash embedder under a different model id.
 * The vectors are genuine; only the identity the store records differs —
 * exactly the "a second model wrote into this store" shape.
 */
class RenamedEmbedder {
  readonly modelId: string;
  private readonly inner: { embed(texts: string[]): Promise<number[][]> };
  constructor(inner: { embed(texts: string[]): Promise<number[][]> }, modelId: string) {
    this.inner = inner;
    this.modelId = modelId;
  }
  async embed(texts: string[]): Promise<number[][]> {
    return this.inner.embed(texts);
  }
}

interface ManagerLike {
  install(source: string): Promise<unknown>;
  rollback(packId: string, toVersion: string): Promise<void>;
  supersede(packId: string, fromVersion: string, toVersion: string): Promise<void>;
  remove(packId: string, version?: string): Promise<number>;
}

async function openWorkspace(dims = DIMS): Promise<{
  root: string;
  store: unknown;
  db: SqlDb;
}> {
  const { openStore } = await loadModules();
  const root = makeTempDir('ac2-ws-');
  const store = openStore({ dbPath: path.join(root, 'store.db'), dims, repoRoot: REPO_ROOT });
  openStores.push(store);
  return { root, store, db: store.db as unknown as SqlDb };
}

async function makeManager(
  store: unknown,
  root: string,
  kind: 'hash' | 'other',
  embeddingModelId = 'hash',
): Promise<ManagerLike> {
  const { PackManager, HashEmbedder } = await loadModules();
  const embedder =
    kind === 'other'
      ? new RenamedEmbedder(new HashEmbedder({ dims: DIMS }), 'other-model')
      : new HashEmbedder({ dims: DIMS });
  const manager = new PackManager({
    store: store as never,
    embedder,
    packsRoot: path.join(root, 'packs'),
    repoRoot: REPO_ROOT,
    packsSecurity: { embeddingModelId },
  });
  return manager as unknown as ManagerLike;
}

/** Build a real doc pack with the packtool CLI and unpack it to a folder. */
async function buildAndUnpackPack(id: string, version: string, marker: string): Promise<string> {
  const src = makeTempDir('ac2-src-');
  fs.writeFileSync(path.join(src, 'alpha.md'), `# Alpha\n\nAlpha body for ${marker}.\n`, 'utf8');
  fs.writeFileSync(
    path.join(src, 'beta.json'),
    JSON.stringify({ title: 'Beta', text: `Beta body for ${marker}.` }),
    'utf8',
  );
  const zipPath = path.join(makeTempDir('ac2-zip-'), 'pack.zip');
  const run = spawnSync(
    process.execPath,
    [
      PACKTOOL_CLI, 'build-docs', src,
      '--id', id,
      '--version', version,
      '--embedder', 'hash',
      '--published-at', '2026-12-13T00:00:00.000Z',
      '-o', zipPath,
    ],
    { encoding: 'utf8' },
  );
  if (run.status !== 0) {
    throw new Error(`packtool build-docs failed (status ${String(run.status)}): ${run.stderr}`);
  }
  const packDir = makeTempDir('ac2-pack-');
  const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));
  for (const entry of Object.values(zip.files)) {
    const target = path.join(packDir, ...entry.name.split('/'));
    if (entry.dir) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, await entry.async('nodebuffer'));
  }
  return packDir;
}

/** Drop the prebuilt index so the install takes the classic (re-embed) path. */
function stripIndex(packDir: string): void {
  fs.rmSync(path.join(packDir, 'index.sqlite'), { force: true });
  const manifestPath = path.join(packDir, 'pack.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  delete manifest['index'];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}

interface IndexDb {
  prepare(sql: string): { run(...p: unknown[]): unknown; get(...p: unknown[]): unknown };
  exec(sql: string): void;
  close(): void;
}

function withIndexDb<T>(packDir: string, body: (db: IndexDb) => T): T {
  const Database = desktopRequire('better-sqlite3') as new (p: string) => IndexDb;
  const db = new Database(path.join(packDir, 'index.sqlite'));
  try {
    return body(db);
  } finally {
    db.close();
  }
}

/** Ship one link row inside the pack's prebuilt index. */
function injectShippedLink(packDir: string, slideId: string): void {
  withIndexDb(packDir, (db) => {
    const chunk = db.prepare('SELECT id FROM chunks LIMIT 1').get() as { id: string } | undefined;
    if (chunk === undefined) throw new Error('pack index has no chunks to link from');
    const pack = db.prepare('SELECT id FROM packs LIMIT 1').get() as { id: string } | undefined;
    db.prepare(
      'INSERT INTO links (chunk_id, slide_id, pack_id, score, rank, computed_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(chunk.id, slideId, pack?.id ?? null, 0.9, 1, '2026-12-13T00:00:00.000Z');
  });
}

/** Rewrite the model stamp inside the pack's prebuilt index. */
function tamperIndexModel(packDir: string, modelId: string): void {
  withIndexDb(packDir, (db) => {
    db.prepare("UPDATE meta SET value = ? WHERE key = 'embedding_model_id'").run(modelId);
  });
}

function tamperManifestModel(packDir: string, modelId: string): void {
  const manifestPath = path.join(packDir, 'pack.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    embedding: { model_id: string };
  };
  manifest.embedding.model_id = modelId;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}

function tamperShippedLink(
  packDir: string,
  change: { chunkId?: string; packId?: string; slideId?: string },
): void {
  withIndexDb(packDir, (db) => {
    db.exec('PRAGMA foreign_keys = OFF');
    const row = db.prepare('SELECT chunk_id, slide_id, pack_id FROM links LIMIT 1').get() as
      | { chunk_id: string; slide_id: string; pack_id: string | null }
      | undefined;
    if (row === undefined) throw new Error('pack index has no links to tamper');
    db.prepare('UPDATE links SET chunk_id = ?, slide_id = ?, pack_id = ? WHERE chunk_id = ? AND slide_id = ?').run(
      change.chunkId ?? row.chunk_id,
      change.slideId ?? row.slide_id,
      change.packId === undefined ? row.pack_id : change.packId,
      row.chunk_id,
      row.slide_id,
    );
  });
}

/** Remove the model stamp from the pack's prebuilt index entirely. */
function removeIndexModel(packDir: string): void {
  withIndexDb(packDir, (db) => {
    db.prepare("DELETE FROM meta WHERE key = 'embedding_model_id'").run();
  });
}

function count(db: SqlDb, sql: string, ...params: unknown[]): number {
  return Number((db.prepare(sql).get(...params) as { n: number }).n);
}

describe('AC2 pack lifecycle keeps the active version intact (issue #411)', () => {
  itReal(
    '[AC2] removing an inactive version keeps the active version shared document',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const marker = 'ac2 shared content survival';
      await manager.install(await buildAndUnpackPack('ac2-shared', '1.0.0', marker));
      await manager.install(await buildAndUnpackPack('ac2-shared', '1.0.1', marker));
      const doc = db.prepare('SELECT id FROM docs LIMIT 1').get() as { id: string };
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?', doc.id)).toBeGreaterThan(0);
      const inactiveManagedPath = (
        db.prepare('SELECT install_path FROM packs WHERE id = ? AND version = ?').get('ac2-shared', '1.0.0') as
          | { install_path: string }
          | undefined
      )?.install_path;
      expect(inactiveManagedPath).toBeTruthy();
      expect(fs.existsSync(inactiveManagedPath as string)).toBe(true);

      // Remove the INACTIVE version only.
      expect(await manager.remove('ac2-shared', '1.0.0')).toBe(1);

      // The ACTIVE version still ships that document: it must survive.
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs WHERE id = ?', doc.id)).toBe(1);
      const chunks = count(db, 'SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?', doc.id);
      expect(chunks).toBeGreaterThan(0);
      expect(
        count(db, 'SELECT COUNT(*) AS n FROM embeddings WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = ?)', doc.id),
      ).toBe(chunks);
      expect(
        count(db, 'SELECT COUNT(*) AS n FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = ?)', doc.id),
      ).toBe(chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM doc_claims WHERE doc_id = ?', doc.id)).toBeGreaterThan(0);
      // The removed row is gone; the active row is still active.
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ? AND version = ?', 'ac2-shared', '1.0.0')).toBe(0);
      const active = db
        .prepare('SELECT active FROM packs WHERE id = ? AND version = ?')
        .get('ac2-shared', '1.0.1') as { active: number };
      expect(active.active).toBe(1);
      expect(fs.existsSync(inactiveManagedPath as string)).toBe(false);
    },
  );

  itReal(
    '[AC2] an upgrade keeps the incoming version shipped link',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const v1 = await buildAndUnpackPack('ac2-links', '1.0.0', 'ac2 links marker one');
      injectShippedLink(v1, 'slide-V1');
      const v2 = await buildAndUnpackPack('ac2-links', '1.0.1', 'ac2 links marker two');
      injectShippedLink(v2, 'slide-V2');
      await manager.install(v1);
      await manager.install(v2);
      // The upgrade must not delete the link rows it just imported.
      expect(count(db, "SELECT COUNT(*) AS n FROM links WHERE slide_id = 'slide-V2'")).toBe(1);
      // It must also retire the outgoing version's shipped link.
      expect(count(db, "SELECT COUNT(*) AS n FROM links WHERE slide_id = 'slide-V1'")).toBe(0);
    },
  );

  itReal(
    '[AC2] removing an inactive version keeps the active version distinct link',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const v1 = await buildAndUnpackPack('ac2-links2', '1.0.0', 'ac2 links marker three');
      injectShippedLink(v1, 'slide-V1');
      const v2 = await buildAndUnpackPack('ac2-links2', '1.0.1', 'ac2 links marker four');
      injectShippedLink(v2, 'slide-V2');
      await manager.install(v1);
      await manager.install(v2);
      await manager.remove('ac2-links2', '1.0.0');
      // The ACTIVE version's own link row is not the inactive version's.
      expect(count(db, "SELECT COUNT(*) AS n FROM links WHERE slide_id = 'slide-V2'")).toBe(1);
    },
  );

  itReal(
    '[AC2] inactive-version removal deletes exclusive docs while preserving active docs',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const v1 = await buildAndUnpackPack('ac2-exclusive', '1.0.0', 'inactive-only content');
      const v2 = await buildAndUnpackPack('ac2-exclusive', '1.0.1', 'active-only content');
      await manager.install(v1);
      const v1DocIds = (
        db.prepare("SELECT id FROM docs WHERE pack_id = 'ac2-exclusive'").all() as Array<{ id: string }>
      ).map((row) => row.id);
      // Upgrading normally retires changed inactive content. Preserve a
      // bounded snapshot so it can be restored as a live inactive-row fixture
      // before exercising remove().
      db.exec(
        "CREATE TEMP TABLE ac2_inactive_docs AS SELECT * FROM docs WHERE pack_id = 'ac2-exclusive'",
      );
      db.exec(
        'CREATE TEMP TABLE ac2_inactive_chunks AS SELECT * FROM chunks WHERE doc_id IN (SELECT id FROM ac2_inactive_docs)',
      );
      db.exec(
        "CREATE TEMP TABLE ac2_inactive_claims AS SELECT * FROM doc_claims WHERE doc_id IN (SELECT id FROM ac2_inactive_docs) AND claimant = 'pack:ac2-exclusive'",
      );
      await manager.install(v2);
      const v2DocIds = (db.prepare('SELECT id FROM docs').all() as Array<{ id: string }>).map((row) => row.id);
      expect(v1DocIds.length).toBeGreaterThan(0);
      expect(v2DocIds.length).toBeGreaterThan(0);
      expect(v1DocIds.some((id) => v2DocIds.includes(id))).toBe(false);

      const inactiveManagedPath = (
        db.prepare('SELECT install_path FROM packs WHERE id = ? AND version = ?').get('ac2-exclusive', '1.0.0') as
          | { install_path: string }
          | undefined
      )?.install_path;
      expect(inactiveManagedPath).toBeTruthy();
      expect(fs.existsSync(inactiveManagedPath as string)).toBe(true);

      for (const id of v1DocIds) {
        expect(count(db, 'SELECT COUNT(*) AS n FROM docs WHERE id = ?', id)).toBe(0);
        expect(count(db, 'SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?', id)).toBe(0);
        expect(count(db, 'SELECT COUNT(*) AS n FROM doc_claims WHERE doc_id = ?', id)).toBe(0);
      }
      db.exec('INSERT OR IGNORE INTO docs SELECT * FROM ac2_inactive_docs');
      db.exec('INSERT OR IGNORE INTO chunks SELECT * FROM ac2_inactive_chunks');
      db.exec('INSERT OR IGNORE INTO doc_claims SELECT * FROM ac2_inactive_claims');
      for (const id of v1DocIds) {
        expect(count(db, 'SELECT COUNT(*) AS n FROM docs WHERE id = ?', id)).toBe(1);
        expect(count(db, 'SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?', id)).toBeGreaterThan(0);
        expect(count(db, "SELECT COUNT(*) AS n FROM doc_claims WHERE doc_id = ? AND claimant = 'pack:ac2-exclusive'", id)).toBe(1);
      }

      expect(await manager.remove('ac2-exclusive', '1.0.0')).toBe(1);

      for (const id of v1DocIds) {
        expect(count(db, 'SELECT COUNT(*) AS n FROM docs WHERE id = ?', id)).toBe(0);
        expect(count(db, 'SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?', id)).toBe(0);
        expect(count(db, 'SELECT COUNT(*) AS n FROM doc_claims WHERE doc_id = ?', id)).toBe(0);
      }
      for (const id of v2DocIds) {
        expect(count(db, 'SELECT COUNT(*) AS n FROM docs WHERE id = ?', id)).toBe(1);
        expect(count(db, 'SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?', id)).toBeGreaterThan(0);
      }
      expect(fs.existsSync(inactiveManagedPath as string)).toBe(false);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ? AND version = ?', 'ac2-exclusive', '1.0.0')).toBe(0);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ? AND version = ? AND active = 1', 'ac2-exclusive', '1.0.1')).toBe(1);
    },
  );

  itReal(
    '[AC2] removing the active version deletes its exclusive docs while the inactive row remains',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      await manager.install(await buildAndUnpackPack('ac2-active-remove', '1.0.0', 'inactive preserved content'));
      await manager.install(await buildAndUnpackPack('ac2-active-remove', '1.0.1', 'active removed content'));
      const activeDocIds = (db.prepare('SELECT id FROM docs').all() as Array<{ id: string }>).map((row) => row.id);
      expect(activeDocIds.length).toBeGreaterThan(0);

      await manager.remove('ac2-active-remove', '1.0.1');

      for (const id of activeDocIds) {
        expect(count(db, 'SELECT COUNT(*) AS n FROM docs WHERE id = ?', id)).toBe(0);
        expect(count(db, 'SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?', id)).toBe(0);
      }
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ? AND version = ?', 'ac2-active-remove', '1.0.1')).toBe(0);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ? AND version = ?', 'ac2-active-remove', '1.0.0')).toBe(1);
    },
  );

  itReal(
    '[AC2] a refused upgrade rolls back deactivation, docs, chunks, and links',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const originalManager = await makeManager(store, root, 'hash');
      const v1 = await buildAndUnpackPack('ac2-rollback', '1.0.0', 'rollback active version');
      injectShippedLink(v1, 'rollback-V1');
      await originalManager.install(v1);
      const before = {
        docs: count(db, 'SELECT COUNT(*) AS n FROM docs'),
        chunks: count(db, 'SELECT COUNT(*) AS n FROM chunks'),
        embeddings: count(db, 'SELECT COUNT(*) AS n FROM embeddings'),
        links: count(db, 'SELECT COUNT(*) AS n FROM links'),
      };
      const v2 = await buildAndUnpackPack('ac2-rollback', '1.0.1', 'rollback rejected version');
      stripIndex(v2);
      const mismatchedManager = await makeManager(store, root, 'other');

      await expect(mismatchedManager.install(v2)).rejects.toThrow(/embedding model/i);

      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ? AND version = ? AND active = 1', 'ac2-rollback', '1.0.0')).toBe(1);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ? AND version = ?', 'ac2-rollback', '1.0.1')).toBe(0);
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(before.docs);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before.chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM embeddings')).toBe(before.embeddings);
      expect(count(db, 'SELECT COUNT(*) AS n FROM links')).toBe(before.links);
      expect(count(db, "SELECT COUNT(*) AS n FROM links WHERE slide_id = 'rollback-V1'")).toBe(1);
    },
  );

  itReal(
    '[AC2] rollback and supersede refuse a foreign embedder without changing the live store',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const v1 = await buildAndUnpackPack('ac2-reactivate-model', '1.0.0', 'reactivate model v1');
      const v2 = await buildAndUnpackPack('ac2-reactivate-model', '1.0.1', 'reactivate model v2');
      stripIndex(v1);
      stripIndex(v2);
      await manager.install(v1);
      await manager.install(v2);
      const snapshot = () => ({
        docs: count(db, 'SELECT COUNT(*) AS n FROM docs'),
        chunks: count(db, 'SELECT COUNT(*) AS n FROM chunks'),
        embeddings: count(db, 'SELECT COUNT(*) AS n FROM embeddings'),
        fts: count(db, 'SELECT COUNT(*) AS n FROM chunks_fts'),
        links: count(db, 'SELECT COUNT(*) AS n FROM links'),
        active: (db.prepare('SELECT id, version FROM packs WHERE active = 1 ORDER BY id, version').all() as
          Array<{ id: string; version: string }>).map((row) => `${row.id}@${row.version}`),
        model: (db.prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as { value: string }).value,
      });
      const before = snapshot();
      expect(before.chunks).toBeGreaterThan(0);
      expect(before.active).toEqual(['ac2-reactivate-model@1.0.1']);

      const foreignManager = await makeManager(store, root, 'other');
      await expect(foreignManager.rollback('ac2-reactivate-model', '1.0.0')).rejects.toThrow(/embedding/i);
      expect(snapshot()).toEqual(before);
      await expect(foreignManager.supersede('ac2-reactivate-model', '1.0.1', '1.0.0')).rejects.toThrow(/embedding/i);
      expect(snapshot()).toEqual(before);

      // A later store-model change must also be rejected by the in-transaction
      // gate, even when the pack manifest and current embedder agree.
      db.prepare("UPDATE meta SET value = ? WHERE key = 'embedding_model_id'").run('other-model');
      const foreignStore = snapshot();
      await expect(manager.rollback('ac2-reactivate-model', '1.0.0')).rejects.toThrow(/embedding model/i);
      expect(snapshot()).toEqual(foreignStore);
      await expect(manager.supersede('ac2-reactivate-model', '1.0.1', '1.0.0')).rejects.toThrow(/embedding model/i);
      expect(snapshot()).toEqual(foreignStore);

      // Same-model transitions remain available after the refused attempts.
      db.prepare("UPDATE meta SET value = ? WHERE key = 'embedding_model_id'").run(before.model);
      await manager.rollback('ac2-reactivate-model', '1.0.0');
      expect(snapshot().active).toEqual(['ac2-reactivate-model@1.0.0']);
      await manager.supersede('ac2-reactivate-model', '1.0.0', '1.0.1');
      expect(snapshot().active).toEqual(['ac2-reactivate-model@1.0.1']);
    },
  );

  itReal(
    '[AC2] removing the whole pack removes its links and documents (intact control)',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const v1 = await buildAndUnpackPack('ac2-whole', '1.0.0', 'ac2 whole marker one');
      injectShippedLink(v1, 'slide-V1');
      await manager.install(v1);
      expect(count(db, 'SELECT COUNT(*) AS n FROM links')).toBe(1);
      await manager.remove('ac2-whole');
      expect(count(db, 'SELECT COUNT(*) AS n FROM links')).toBe(0);
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(0);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(0);
    },
  );
});

describe('AC2 embedding-model gates (issue #411)', () => {
  itReal(
    '[AC2] the ingest pipeline refuses a second model with zero writes',
    { timeout: 60_000 },
    async () => {
      const { HashEmbedder, IngestPipeline } = await loadModules();
      const { store, db } = await openWorkspace(8);
      const first = new IngestPipeline({
        store: store as never,
        embedder: new HashEmbedder({ dims: 8 }),
        config: PIPELINE_CONFIG,
      });
      const ok = await first.ingestFile({ name: 'first.txt', data: Buffer.from('alpha body text', 'utf8') });
      expect(ok.success).toBe(true);
      const sameModel = new IngestPipeline({
        store: store as never,
        embedder: new HashEmbedder({ dims: 8 }),
        config: PIPELINE_CONFIG,
      });
      const sameModelOk = await sameModel.ingestFile({
        name: 'same-model.txt',
        data: Buffer.from('another body in the existing embedding space', 'utf8'),
      });
      expect(sameModelOk.success).toBe(true);
      const before = {
        docs: count(db, 'SELECT COUNT(*) AS n FROM docs'),
        chunks: count(db, 'SELECT COUNT(*) AS n FROM chunks'),
        embeddings: count(db, 'SELECT COUNT(*) AS n FROM embeddings'),
      };
      const other = new IngestPipeline({
        store: store as never,
        embedder: new RenamedEmbedder(new HashEmbedder({ dims: 8 }), 'other-model'),
        config: PIPELINE_CONFIG,
      });
      const refused = await other.ingestFile({ name: 'second.txt', data: Buffer.from('beta body text', 'utf8') });
      expect(refused.success).toBe(false);
      // Zero writes: the store must not hold a second model's vectors.
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(before.docs);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before.chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM embeddings')).toBe(before.embeddings);
    },
  );

  itReal(
    '[AC2] ingest rejects distinct qualified model identities with the same basename',
    { timeout: 60_000 },
    async () => {
      const { HashEmbedder, IngestPipeline } = await loadModules();
      const { store, db } = await openWorkspace(8);
      const first = new IngestPipeline({
        store: store as never,
        embedder: new RenamedEmbedder(new HashEmbedder({ dims: 8 }), 'org-a/embed-v1'),
        config: PIPELINE_CONFIG,
      });
      expect((await first.ingestFile({ name: 'a.txt', data: Buffer.from('first namespace', 'utf8') })).success).toBe(true);
      const before = count(db, 'SELECT COUNT(*) AS n FROM chunks');
      const second = new IngestPipeline({
        store: store as never,
        embedder: new RenamedEmbedder(new HashEmbedder({ dims: 8 }), 'org-b/embed-v1'),
        config: PIPELINE_CONFIG,
      });
      const refused = await second.ingestFile({ name: 'b.txt', data: Buffer.from('second namespace', 'utf8') });
      expect(refused.success).toBe(false);
      expect(refused.message).toMatch(/embedding model/i);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before);
      expect((db.prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as { value: string }).value)
        .toBe('org-a/embed-v1');
    },
  );

  itReal(
    '[AC2] a populated unstamped store fails closed with rebuild guidance and zero writes',
    { timeout: 120_000 },
    async () => {
      const { HashEmbedder, IngestPipeline } = await loadModules();
      const { root, store, db } = await openWorkspace(DIMS);
      const pipeline = new IngestPipeline({
        store: store as never,
        embedder: new HashEmbedder({ dims: DIMS }),
        config: PIPELINE_CONFIG,
      });
      expect((await pipeline.ingestFile({ name: 'seed.txt', data: Buffer.from('seeded store content', 'utf8') })).success).toBe(true);
      db.prepare("DELETE FROM meta WHERE key = 'embedding_model_id'").run();
      const before = {
        docs: count(db, 'SELECT COUNT(*) AS n FROM docs'),
        chunks: count(db, 'SELECT COUNT(*) AS n FROM chunks'),
        embeddings: count(db, 'SELECT COUNT(*) AS n FROM embeddings'),
      };

      const ingestResult = await pipeline.ingestFile({
        name: 'blocked.txt',
        data: Buffer.from('must not be added without a model stamp', 'utf8'),
      });
      expect(ingestResult.success).toBe(false);
      expect(ingestResult.message).toContain('clear and rebuild the library');
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(before.docs);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before.chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM embeddings')).toBe(before.embeddings);

      const manager = await makeManager(store, root, 'hash');
      const pack = await buildAndUnpackPack('ac2-unstamped', '1.0.0', 'must not install without model stamp');
      stripIndex(pack);
      await expect(manager.install(pack)).rejects.toThrow(/clear and rebuild the library/);
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(before.docs);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before.chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM embeddings')).toBe(before.embeddings);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ?', 'ac2-unstamped')).toBe(0);
    },
  );

  itReal(
    '[AC2] a classic install refuses an actual-embedder model mismatch with zero writes',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const first = await buildAndUnpackPack('ac2-classic', '1.0.0', 'ac2 classic marker one');
      stripIndex(first);
      await manager.install(first);
      const sameModelPack = await buildAndUnpackPack('ac2-classic-same', '1.0.0', 'same model classic positive');
      stripIndex(sameModelPack);
      await manager.install(sameModelPack);
      const before = count(db, 'SELECT COUNT(*) AS n FROM chunks');

      // A second classic pack installed through an embedder in ANOTHER model.
      const otherManager = await makeManager(store, root, 'other');
      const second = await buildAndUnpackPack('ac2-classic2', '1.0.0', 'ac2 classic marker two');
      stripIndex(second);
      await expect(otherManager.install(second)).rejects.toThrow(/embedding model/i);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before);
    },
  );

  itReal(
    '[AC2] a prebuilt install refuses an index model that contradicts the manifest',
    { timeout: 120_000 },
    async () => {
      const { PackManagerError } = await loadModules();
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const pack = await buildAndUnpackPack('ac2-mismatch', '1.0.0', 'ac2 mismatch marker');
      // The manifest still declares 'hash'; the shipped index claims another
      // model — the vectors are then in a foreign embedding space.
      tamperIndexModel(pack, 'other-model');
      await expect(manager.install(pack)).rejects.toThrow(PackManagerError);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(0);
    },
  );

  itReal(
    '[PR455/#411] a bare index alias cannot hide a different qualified manifest model from a populated store',
    { timeout: 120_000 },
    async () => {
      const { PackManagerError } = await loadModules();
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const owner = await buildAndUnpackPack('ac2-org-a-owner', '1.0.0', 'qualified store owner');
      tamperManifestModel(owner, 'org-a/hash');
      tamperIndexModel(owner, 'org-a/hash');
      await manager.install(owner);

      const beforeWrites = count(db, 'SELECT total_changes() AS n');
      const conflicting = await buildAndUnpackPack('ac2-org-b-conflict', '1.0.0', 'qualified namespace conflict');
      tamperManifestModel(conflicting, 'org-b/hash');
      tamperIndexModel(conflicting, 'hash');
      await expect(manager.install(conflicting)).rejects.toThrow(PackManagerError);

      expect(count(db, 'SELECT total_changes() AS n')).toBe(beforeWrites);
      const model = db
        .prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'")
        .get() as { value: string };
      expect(model.value).toBe('org-a/hash');
    },
  );

  itReal(
    '[PR455/#411] a bare install replaces a stale qualified stamp after removing the last pack',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const qualified = await buildAndUnpackPack('ac2-qualified-last-pack', '1.0.0', 'qualified last pack');
      tamperManifestModel(qualified, 'org-a/hash');
      tamperIndexModel(qualified, 'org-a/hash');
      await manager.install(qualified);

      await manager.remove('ac2-qualified-last-pack');
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(0);

      const bare = await buildAndUnpackPack('ac2-bare-after-remove', '1.0.0', 'bare model after removal');
      await manager.install(bare);
      const model = db
        .prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'")
        .get() as { value: string };
      expect(model.value).toBe('hash');
    },
  );

  itReal(
    '[PR455/#411] ingest restamps an empty store after removing a qualified prebuilt pack',
    { timeout: 120_000 },
    async () => {
      const { HashEmbedder, IngestPipeline, PackManagerError } = await loadModules();
      const { root, store, db } = await openWorkspace(DIMS);
      const pipeline = new IngestPipeline({
        store: store as never,
        embedder: new RenamedEmbedder(new HashEmbedder({ dims: DIMS }), 'org-a/hash'),
        config: PIPELINE_CONFIG,
      });
      const first = await pipeline.ingestFile({
        name: 'first-model-a.txt',
        data: Buffer.from('initial model a content', 'utf8'),
      });
      expect(first.success).toBe(true);

      // Clear only fixture content, leaving the durable model metadata in place.
      db.prepare('DELETE FROM embeddings').run();
      db.prepare('DELETE FROM chunks_fts').run();
      db.prepare('DELETE FROM links').run();
      db.prepare('DELETE FROM chunks').run();
      db.prepare('DELETE FROM doc_claims').run();
      db.prepare('DELETE FROM docs').run();

      const manager = await makeManager(store, root, 'hash');
      const packId = 'ac2-org-b-empty-store';
      const packB = await buildAndUnpackPack(packId, '1.0.0', 'qualified model b on empty store');
      tamperManifestModel(packB, 'org-b/hash');
      tamperIndexModel(packB, 'org-b/hash');
      await manager.install(packB);
      await manager.remove(packId);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(0);

      const second = await pipeline.ingestFile({
        name: 'second-model-a.txt',
        data: Buffer.from('model a content after pack removal', 'utf8'),
      });
      expect(second.success).toBe(true);
      const model = db
        .prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'")
        .get() as { value: string };
      expect(model.value).toBe('org-a/hash');

      const conflicting = await buildAndUnpackPack(
        'ac2-org-b-after-reingest',
        '1.0.0',
        'qualified model b after model a reingest',
      );
      tamperManifestModel(conflicting, 'org-b/hash');
      tamperIndexModel(conflicting, 'org-b/hash');
      const beforeWrites = count(db, 'SELECT total_changes() AS n');
      await expect(manager.install(conflicting)).rejects.toThrow(PackManagerError);
      expect(count(db, 'SELECT total_changes() AS n')).toBe(beforeWrites);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBeGreaterThan(0);
      expect(
        (db.prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as { value: string }).value,
      ).toBe('org-a/hash');
    },
  );

  itReal(
    '[PR455-SEC-02] classic install uses the qualified manifest ID for the populated-store gate',
    { timeout: 120_000 },
    async () => {
      const { PackManagerError } = await loadModules();
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const owner = await buildAndUnpackPack('ac2-classic-org-a-owner', '1.0.0', 'classic qualified store owner');
      tamperManifestModel(owner, 'org-a/hash');
      stripIndex(owner);
      await manager.install(owner);

      const beforeWrites = count(db, 'SELECT total_changes() AS n');
      const conflicting = await buildAndUnpackPack('ac2-classic-org-b-conflict', '1.0.0', 'classic qualified namespace conflict');
      tamperManifestModel(conflicting, 'org-b/hash');
      stripIndex(conflicting);
      await expect(manager.install(conflicting)).rejects.toThrow(PackManagerError);
      expect(count(db, 'SELECT total_changes() AS n')).toBe(beforeWrites);
      const model = db
        .prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'")
        .get() as { value: string };
      expect(model.value).toBe('org-a/hash');
    },
  );

  itReal(
    '[PR455-SEC-02] rollback gates a classic activation against its qualified manifest ID',
    { timeout: 120_000 },
    async () => {
      const { PackManagerError } = await loadModules();
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const packId = 'ac2-classic-activation-model';
      const first = await buildAndUnpackPack(packId, '1.0.0', 'classic activation version one');
      tamperManifestModel(first, 'org-a/hash');
      stripIndex(first);
      await manager.install(first);

      const second = await buildAndUnpackPack(packId, '2.0.0', 'classic activation version two');
      stripIndex(second);
      await manager.install(second);
      tamperManifestModel(path.join(root, 'packs', packId, '1.0.0'), 'org-b/hash');

      const beforeWrites = count(db, 'SELECT total_changes() AS n');
      await expect(manager.rollback(packId, '1.0.0')).rejects.toThrow(PackManagerError);
      expect(count(db, 'SELECT total_changes() AS n')).toBe(beforeWrites);
      const active = db.prepare('SELECT version FROM packs WHERE id = ? AND active = 1').get(packId) as
        | { version: string }
        | undefined;
      expect(active?.version).toBe('2.0.0');
    },
  );

  itReal(
    '[AC2] a prebuilt install refuses an index without a model stamp',
    { timeout: 120_000 },
    async () => {
      const { PackManagerError } = await loadModules();
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const pack = await buildAndUnpackPack('ac2-nomodel', '1.0.0', 'ac2 no-model marker');
      removeIndexModel(pack);
      await expect(manager.install(pack)).rejects.toThrow(PackManagerError);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(0);
    },
  );

  itReal(
    '[AC2] a prebuilt install accepts a canonically equal model id (intact control)',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const pack = await buildAndUnpackPack('ac2-canon', '1.0.0', 'ac2 canonical marker');
      // 'HASH' and 'hash' are the same model under the canonical comparison.
      tamperIndexModel(pack, 'HASH');
      await expect(manager.install(pack)).resolves.toBeDefined();
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBeGreaterThan(0);
    },
  );

  itReal(
    '[AC2] a prebuilt install accepts a canonically equal model id over a populated store',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      await manager.install(await buildAndUnpackPack('ac2-canon-base', '1.0.0', 'ac2 canonical base'));
      const before = count(db, 'SELECT COUNT(*) AS n FROM chunks');
      const pack = await buildAndUnpackPack('ac2-canon-over', '1.0.0', 'ac2 canonical over');
      // The store holds 'hash'; the index declares the same model in its
      // canonical basename form — an EXACT string comparison would refuse it.
      tamperIndexModel(pack, 'BAAI/hash');
      await expect(manager.install(pack)).resolves.toBeDefined();
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBeGreaterThan(before);
    },
  );

  itReal(
    '[AC2] a prebuilt install refuses a different qualified model with the same basename',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      await manager.install(await buildAndUnpackPack('ac2-provenance-base', '1.0.0', 'qualified base'));
      db.prepare("UPDATE meta SET value = ? WHERE key = 'embedding_model_id'").run('org-a/hash');
      const before = {
        docs: count(db, 'SELECT COUNT(*) AS n FROM docs'),
        chunks: count(db, 'SELECT COUNT(*) AS n FROM chunks'),
        packs: count(db, 'SELECT COUNT(*) AS n FROM packs'),
      };
      const foreign = await buildAndUnpackPack('ac2-provenance-foreign', '1.0.0', 'qualified foreign');
      tamperIndexModel(foreign, 'org-b/hash');
      tamperManifestModel(foreign, 'org-b/hash');
      await expect(manager.install(foreign)).rejects.toThrow(/embedding model/i);
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(before.docs);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before.chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs')).toBe(before.packs);
      expect((db.prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as { value: string }).value)
        .toBe('org-a/hash');
    },
  );

  itReal(
    '[AC2] bare rebuild and prebuilt aliases retain qualified store provenance',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const stamp = () => (db.prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as
        { value: string }).value;
      const first = await buildAndUnpackPack('ac2-namespace-a', '1.0.0', 'qualified first pack');
      tamperIndexModel(first, 'org-a/hash');
      tamperManifestModel(first, 'org-a/hash');
      await manager.install(first);
      expect(stamp()).toBe('org-a/hash');

      const rebuildAlias = await buildAndUnpackPack('ac2-bare-rebuild', '1.0.0', 'bare rebuild alias');
      stripIndex(rebuildAlias);
      await manager.install(rebuildAlias);
      expect(stamp()).toBe('org-a/hash');

      const prebuiltAlias = await buildAndUnpackPack('ac2-bare-prebuilt', '1.0.0', 'bare prebuilt alias');
      await manager.install(prebuiltAlias);
      expect(stamp()).toBe('org-a/hash');
      const before = {
        docs: count(db, 'SELECT COUNT(*) AS n FROM docs'),
        chunks: count(db, 'SELECT COUNT(*) AS n FROM chunks'),
        packs: count(db, 'SELECT COUNT(*) AS n FROM packs'),
      };

      const foreign = await buildAndUnpackPack('ac2-namespace-b', '1.0.0', 'foreign qualified pack');
      tamperIndexModel(foreign, 'org-b/hash');
      tamperManifestModel(foreign, 'org-b/hash');
      await expect(manager.install(foreign)).rejects.toThrow(/embedding model/i);
      expect(stamp()).toBe('org-a/hash');
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(before.docs);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before.chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs')).toBe(before.packs);
    },
  );

  itReal(
    '[AC2] an empty store adopts the model declared by the first prebuilt index',
    { timeout: 120_000 },
    async () => {
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'other');
      const pack = await buildAndUnpackPack('ac2-empty-adopt', '1.0.0', 'empty-store prebuilt adoption');
      await expect(manager.install(pack)).resolves.toBeDefined();
      const model = db.prepare("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as { value: string };
      expect(model.value).toBe('hash');
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBeGreaterThan(0);
    },
  );

  itReal(
    '[AC2] a prebuilt model mismatch over a populated store refuses with zero writes',
    { timeout: 120_000 },
    async () => {
      const { PackManagerError } = await loadModules();
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      await manager.install(await buildAndUnpackPack('ac2-populated-model', '1.0.0', 'existing hash model'));
      const before = {
        docs: count(db, 'SELECT COUNT(*) AS n FROM docs'),
        chunks: count(db, 'SELECT COUNT(*) AS n FROM chunks'),
        embeddings: count(db, 'SELECT COUNT(*) AS n FROM embeddings'),
        links: count(db, 'SELECT COUNT(*) AS n FROM links'),
      };
      const pack = await buildAndUnpackPack('ac2-other-model', '1.0.0', 'other consistent prebuilt model');
      tamperManifestModel(pack, 'other-model');
      tamperIndexModel(pack, 'other-model');

      await expect(manager.install(pack)).rejects.toThrow(/embedding model/i);
      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(before.docs);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before.chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM embeddings')).toBe(before.embeddings);
      expect(count(db, 'SELECT COUNT(*) AS n FROM links')).toBe(before.links);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ?', 'ac2-other-model')).toBe(0);
    },
  );

  itReal(
    '[AC2] a prebuilt index cannot overwrite another pack link through foreign chunk or pack identities',
    { timeout: 120_000 },
    async () => {
      const { PackManagerError } = await loadModules();
      const { root, store, db } = await openWorkspace();
      const manager = await makeManager(store, root, 'hash');
      const owner = await buildAndUnpackPack('ac2-link-owner', '1.0.0', 'protected link owner');
      injectShippedLink(owner, 'protected-slide');
      await manager.install(owner);
      const protectedLink = db
        .prepare("SELECT chunk_id, slide_id, pack_id FROM links WHERE slide_id = 'protected-slide'")
        .get() as { chunk_id: string; slide_id: string; pack_id: string };
      expect(protectedLink.pack_id).toBe('ac2-link-owner');
      const before = {
        docs: count(db, 'SELECT COUNT(*) AS n FROM docs'),
        chunks: count(db, 'SELECT COUNT(*) AS n FROM chunks'),
        links: count(db, 'SELECT COUNT(*) AS n FROM links'),
      };

      const foreignChunk = await buildAndUnpackPack('ac2-link-foreign-chunk', '1.0.0', 'foreign chunk link payload');
      injectShippedLink(foreignChunk, 'protected-slide');
      tamperShippedLink(foreignChunk, { chunkId: protectedLink.chunk_id });
      await expect(manager.install(foreignChunk)).rejects.toThrow(PackManagerError);

      const foreignPack = await buildAndUnpackPack('ac2-link-foreign-pack', '1.0.0', 'foreign pack link payload');
      injectShippedLink(foreignPack, 'protected-slide');
      tamperShippedLink(foreignPack, { packId: 'ac2-link-owner' });
      await expect(manager.install(foreignPack)).rejects.toThrow(PackManagerError);

      expect(count(db, 'SELECT COUNT(*) AS n FROM docs')).toBe(before.docs);
      expect(count(db, 'SELECT COUNT(*) AS n FROM chunks')).toBe(before.chunks);
      expect(count(db, 'SELECT COUNT(*) AS n FROM links')).toBe(before.links);
      expect(
        db.prepare("SELECT chunk_id, slide_id, pack_id FROM links WHERE slide_id = 'protected-slide'").get(),
      ).toEqual(protectedLink);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ?', 'ac2-link-foreign-chunk')).toBe(0);
      expect(count(db, 'SELECT COUNT(*) AS n FROM packs WHERE id = ?', 'ac2-link-foreign-pack')).toBe(0);
    },
  );
});
