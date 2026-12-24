// browser-pack-manager.ts — the browser app's pack lifecycle (install,
// list, rollback, remove, storage report), trace browser-training-parity
// AC1/AC2/AC7/AC9. The desktop twin is PackManager
// (desktop/main/backend/store/pack-manager.ts); semantics and refusal text
// follow it:
//   * install runs every archive guard (pack-extract-browser.ts) and every
//     manifest gate (pack-manifest.ts, incl. the opt-in signature policy)
//     BEFORE a byte is written, refuses downgrades and same-version
//     reinstalls of the active version, supersedes the previously active
//     version (kept for rollback), and honors manifest `supersedes`;
//   * rollback re-activates a retained version; remove deletes a version's
//     files and its index rows (no other version is auto-activated).
// Browser-specific: files live in the APP origin's OPFS
// (pack-store-opfs.ts), every lifecycle operation is single-flight per pack
// id across tabs (Web Locks), an install is refused BEFORE storing when the
// app page's navigator.storage.estimate() cannot hold about twice the pack's
// unpacked size (the previous version is retained for rollback), and
// persistent storage is requested on install.
import type { InstallPackResult, PackInfo } from '../api/types';
import { PackManagerError, openPackArchive, sourceFromBlob, type ArchiveFileEntry } from './pack-extract-browser';
import { recordAuditEvent } from '../../db/audit';
import { compareVersions, parseManifest, validateManifestGates, type ManifestGateConfig, type PackManifest } from './pack-manifest';
import { packGateConfig } from './pack-policy';
import {
  IndexedDbPackRegistry,
  OpfsPackFileStore,
  packRowSignature,
  withPackLock,
  type PackFileStore,
  type PackRegistry,
  type PackVersionRecord,
} from './pack-store-opfs';

/** Storage headroom factor: the new version plus the retained previous one. */
export const QUOTA_HEADROOM_FACTOR = 2;

export interface StorageReport {
  usage: number;
  quota: number;
  available: number;
  persisted: boolean | null;
}

/** Lifecycle indexing hooks. Failures are surfaced and compensated (AC6). */
export interface PackIndexHooks {
  onInstalled(record: PackVersionRecord, manifest: PackManifest, docs: Map<string, Uint8Array>): Promise<void>;
  onRemoved(records: PackVersionRecord[]): Promise<void>;
  onActivated?(record: PackVersionRecord): Promise<void>;
}

export interface BrowserPackManagerDeps {
  registry: PackRegistry;
  files: PackFileStore;
  gateConfig?: () => ManifestGateConfig;
  hooks?: PackIndexHooks;
  /** navigator.storage in the APP page (stubbable). */
  storage?: Pick<StorageManager, 'estimate'> & Partial<Pick<StorageManager, 'persist' | 'persisted'>>;
  now?: () => Date;
  nonce?: () => string;
  /** Missing browser capabilities (default: missingPackCapabilities). */
  capabilities?: () => string[];
}

export type PackChangeListener = () => void;

/** Browser features a pack install needs; returns the missing ones. */
export function missingPackCapabilities(): string[] {
  const missing: string[] = [];
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') missing.push('Origin Private File System');
  if (typeof DecompressionStream === 'undefined') missing.push('DecompressionStream');
  if (typeof crypto === 'undefined' || typeof crypto.subtle?.importKey !== 'function') missing.push('Web Crypto');
  if (typeof indexedDB === 'undefined') missing.push('IndexedDB');
  return missing;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function hookFailure(operation: string, error: unknown): PackManagerError {
  const message = error instanceof Error ? error.message : String(error);
  return new PackManagerError(`${operation} failed while updating pack documents: ${message}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rowKey(record: Pick<PackVersionRecord, 'packId' | 'version'>): string {
  return `${record.packId}@${record.version}`;
}

function clonePackRow(row: PackVersionRecord): PackVersionRecord {
  return { ...row, supersedes: [...row.supersedes], docPaths: [...row.docPaths] };
}

function packRowLifecycleSignature(row: PackVersionRecord): string {
  const copy = clonePackRow(row);
  delete copy.embedded;
  return packRowSignature(copy);
}

function packRows(
  rows: readonly PackVersionRecord[],
  packIds: readonly string[],
): PackVersionRecord[] {
  const affected = new Set(packIds);
  return rows.filter((row) => affected.has(row.packId)).map(clonePackRow);
}

function applyPackChanges(
  rows: readonly PackVersionRecord[],
  packIds: readonly string[],
  puts: readonly PackVersionRecord[],
  deletes: Array<{ packId: string; version: string }>,
): PackVersionRecord[] {
  const byKey = new Map(packRows(rows, packIds).map((row) => [rowKey(row), row]));
  for (const key of deletes) byKey.delete(rowKey(key));
  for (const row of puts) byKey.set(rowKey(row), clonePackRow(row));
  return [...byKey.values()];
}

export function withRegistryLock<T>(work: () => Promise<T>): Promise<T> {
  return withPackLock('pack-registry-global', work);
}

/** Lifecycle exclusion is separate from short registry/index write sections. */
export function withLifecycleLock<T>(work: () => Promise<T>): Promise<T> {
  return withPackLock('pack-lifecycle-global', work);
}

function withRollbackErrors(failure: PackManagerError, errors: string[]): PackManagerError {
  if (errors.length === 0) return failure;
  return new PackManagerError(`${failure.message}; rollback also failed: ${errors.join('; ')}`);
}

function docPaths(records: readonly PackVersionRecord[]): string {
  const paths = [...new Set(records.flatMap((record) => record.docPaths))];
  return paths.length > 0 ? ` (documents: ${paths.join(', ')})` : '';
}

function randomNonce(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class BrowserPackManager {
  private readonly listeners = new Set<PackChangeListener>();
  private gcDone: Promise<void> | null = null;

  constructor(private readonly deps: BrowserPackManagerDeps) {}

  /** Subscribe to registry changes (install/rollback/remove in this tab). */
  subscribe(listener: PackChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        /* a listener failure never breaks a committed operation */
      }
    }
  }

  private gate(): ManifestGateConfig {
    return (this.deps.gateConfig ?? packGateConfig)();
  }

  /**
   * Startup sweep: remove version directories no registry row references
   * (a tab that died mid-install). Runs per pack under that pack's lock, so
   * it never races an install in another tab.
   */
  collectOrphans(): Promise<void> {
    if (this.missingCapabilities().length > 0) return Promise.resolve();
    if (this.gcDone === null) {
      this.gcDone = withLifecycleLock(async () => {
        const onDisk = await this.deps.files.listVersionDirs();
        for (const [packId, dirs] of onDisk) {
          await withRegistryLock(() => withPackLock(`pack:${packId}`, async () => {
            const referenced = new Set((await this.deps.registry.list()).filter((r) => r.packId === packId).map((r) => r.dir));
            for (const dir of dirs) if (!referenced.has(dir)) await this.deps.files.removeVersionDir(packId, dir);
          }));
        }
      }).catch((error: unknown) => {
        this.gcDone = null;
        console.warn('[packs] orphan sweep failed:', error);
      });
    }
    return this.gcDone;
  }

  /** Browser features a pack install needs that this browser lacks. */
  missingCapabilities(): string[] {
    return (this.deps.capabilities ?? missingPackCapabilities)();
  }

  /** A browser without the pack runtime has no installed packs (nothing could have been stored). */
  async listPacks(): Promise<PackInfo[]> {
    if (this.missingCapabilities().length > 0) return [];
    const rows = await this.deps.registry.list();
    return rows
      .sort((a, b) => (a.packId === b.packId ? compareVersions(a.version, b.version) : a.packId.localeCompare(b.packId)))
      .map((r) => ({
        packId: r.packId,
        version: r.version,
        name: r.name,
        sourceClass: r.sourceClass,
        publishedAt: r.publishedAt,
        active: r.active,
        supersedes: [...r.supersedes],
      }));
  }

  /** The active version record of a pack, or null. */
  async activeVersion(packId: string): Promise<PackVersionRecord | null> {
    return (await this.deps.registry.list()).find((r) => r.packId === packId && r.active) ?? null;
  }

  /** Read one file of a specific installed version (index rebuild after rollback). */
  async readVersionFile(record: Pick<PackVersionRecord, 'packId' | 'dir'>, segments: readonly string[]): Promise<Uint8Array | null> {
    const blob = await this.deps.files.readFile(record.packId, record.dir, segments);
    return blob === null ? null : new Uint8Array(await blob.arrayBuffer());
  }

  private async markEmbeddedUnlocked(
    packId: string,
    version: string,
    embedded: boolean,
    expectedDir?: string,
  ): Promise<void> {
    const rows = await this.deps.registry.list();
    const packRows = rows.filter((row) => row.packId === packId);
    const row = packRows.find((r) => r.version === version);
    if (row === undefined || row.embedded === embedded) return;
    if (expectedDir !== undefined && (!row.active || row.dir !== expectedDir)) return;
    const committed = await this.deps.registry.compareAndCommit(
      [packId],
      packRows,
      [{ ...row, embedded }],
      [],
    );
    if (!committed) throw new PackManagerError(`pack registry changed during ${packId}@${version} embedding update; retry`);
  }

  /** Record that a version's chunks are in the vector index (resumable embedding). */
  async markEmbedded(packId: string, version: string, embedded: boolean, expectedDir?: string): Promise<void> {
    await withPackLock(`pack:${packId}`, () => this.markEmbeddedUnlocked(packId, version, embedded, expectedDir));
  }

  /** Active versions whose chunks still await the embedding model. */
  async pendingEmbeddings(): Promise<PackVersionRecord[]> {
    if (this.missingCapabilities().length > 0) return [];
    return (await this.deps.registry.list()).filter((r) => r.active && r.embedded !== true);
  }

  /** Whether an active registry row still identifies the same installed directory. */
  async isPackVersionCurrent(record: Pick<PackVersionRecord, 'packId' | 'version' | 'dir'>): Promise<boolean> {
    return (await this.deps.registry.list()).some((row) =>
      row.packId === record.packId && row.version === record.version && row.dir === record.dir && row.active
    );
  }

  /**
   * Every active installed version record, embedded flag included (#270
   * pack-index-health enumeration: the health check must also see records
   * whose flag is true so wiped chunks can be detected and re-embedded).
   */
  async activeRecords(): Promise<Array<{ packId: string; version: string; dir: string; embedded?: boolean }>> {
    return (await this.deps.registry.list())
      .filter((r) => r.active)
      .map((r) => ({ packId: r.packId, version: r.version, dir: r.dir, embedded: r.embedded }));
  }

  /** Read one file of a pack's ACTIVE version (the player relay's only read path). */
  async readActiveFile(packId: string, segments: readonly string[]): Promise<Blob | null> {
    const record = await this.activeVersion(packId);
    if (record === null) return null;
    return this.deps.files.readFile(packId, record.dir, ['assets', 'player', ...segments]);
  }

  async storageReport(): Promise<StorageReport> {
    const storage = this.deps.storage ?? navigator.storage;
    const estimate = await storage.estimate();
    const usage = estimate.usage ?? 0;
    const quota = estimate.quota ?? 0;
    let persisted: boolean | null = null;
    try {
      persisted = typeof storage.persisted === 'function' ? await storage.persisted() : null;
    } catch {
      persisted = null;
    }
    return { usage, quota, available: Math.max(0, quota - usage), persisted };
  }

  /** Install a pack zip picked by the user (or a verified update artifact). */
  async installPack(file: Blob & { name: string }): Promise<InstallPackResult> {
    const missing = this.missingCapabilities();
    if (missing.length > 0) {
      throw new PackManagerError(
        `this browser cannot install training packs (missing ${missing.join(', ')}); use a current Chrome or Edge, or the desktop app (Safari is not supported)`,
      );
    }
    const filename = file.name;
    // 1. Archive guards (pre-decompression) + pack.json + manifest gates.
    const archive = await openPackArchive(sourceFromBlob(file), filename);
    const raw = await archive.readEntry(archive.manifestEntry);
    const manifest = parseManifest(raw, filename);
    const byPath = new Map<string, ArchiveFileEntry>(archive.files.map((entry) => [entry.segments.join('/'), entry]));
    const docs = await validateManifestGates(
      manifest,
      raw,
      filename,
      async (docPath) => {
        const entry = byPath.get(docPath.split('/').filter((s) => s.length > 0).join('/'));
        return entry === undefined ? null : archive.readEntry(entry);
      },
      this.gate(),
    );

    // 2. Quota: refuse BEFORE storing anything (estimate read in this page).
    const declaredBytes = archive.files.reduce((n, entry) => n + entry.uncompressedSize, 0);
    const report = await this.storageReport();
    const needed = declaredBytes * QUOTA_HEADROOM_FACTOR;
    if (needed > report.available) {
      throw new PackManagerError(
        `${filename}: not enough browser storage for this pack: it needs about ${formatMb(needed)} (twice its ${formatMb(declaredBytes)} unpacked size, so the previous version can be kept for rollback) but only ${formatMb(report.available)} is available`,
      );
    }
    void this.requestPersistence();

    // Lifecycle exclusion covers extraction, commit, hooks, and compensation.
    // The registry lock is reserved for the short commit/index section.
    return withLifecycleLock(async () => {
      let result: {
        record: PackVersionRecord;
        priorRows: PackVersionRecord[];
        outgoing: PackVersionRecord[];
        replaced: PackVersionRecord | null;
      } | undefined;
      let hookStage: 'removed' | 'installed' = 'removed';
      let hookFailed = false;
      let hookError: unknown;
      try {
        const prepared = await withPackLock(`pack:${manifest.id}`, async () => {
          const rows = await this.deps.registry.list();
          const priorRows = rows.map((row) => ({ ...row, supersedes: [...row.supersedes], docPaths: [...row.docPaths] }));
          const ownActive = rows.filter((r) => r.packId === manifest.id && r.active);
          for (const active of ownActive) {
            const order = compareVersions(manifest.version, active.version);
            if (order < 0) {
              throw new PackManagerError(`refusing downgrade of ${manifest.id}: ${active.version} is installed and active; use rollback`);
            }
            if (order === 0) {
              throw new PackManagerError(`${manifest.id}@${manifest.version} is already installed and active; remove it first`);
            }
          }
          const baseDir = `${manifest.version}-${(this.deps.nonce ?? randomNonce)()}`;
          const usedDirs = new Set(rows.filter((row) => row.packId === manifest.id).map((row) => row.dir));
          let dir = baseDir;
          let collision = 1;
          while (usedDirs.has(dir)) dir = `${baseDir}-reinstall-${collision++}`;
          try {
            for (const entry of archive.files) {
              const writer = await this.deps.files.createFile(manifest.id, dir, entry.segments);
              try {
                await archive.pipeEntry(entry, (chunk) => writer.write(chunk));
                await writer.close();
              } catch (error) {
                await writer.abort().catch(() => undefined);
                throw error;
              }
            }
          } catch (error) {
            await this.deps.files.removeVersionDir(manifest.id, dir).catch(() => undefined);
            if (error instanceof PackManagerError) throw error;
            const message = error instanceof Error ? error.message : String(error);
            throw new PackManagerError(
              /quota/i.test(message)
                ? `${filename}: not enough browser storage while installing: ${message}`
                : `${filename}: extraction failed: ${message}`,
            );
          }

          const replaced = rows.find((r) => r.packId === manifest.id && r.version === manifest.version) ?? null;
          const outgoing = [...ownActive];
          for (const target of manifest.supersedes ?? []) {
            const at = target.indexOf('@');
            const row = rows.find((r) => r.packId === target.slice(0, at) && r.version === target.slice(at + 1));
            if (row !== undefined && row.active && !outgoing.includes(row)) outgoing.push(row);
          }
          const record: PackVersionRecord = {
            packId: manifest.id,
            version: manifest.version,
            name: manifest.name,
            sourceClass: manifest.source_class,
            publishedAt: manifest.published_at,
            supersedes: [...(manifest.supersedes ?? [])],
            active: true,
            dir,
            sizeBytes: archive.writtenBytes(),
            installedAt: (this.deps.now?.() ?? new Date()).toISOString(),
            docPaths: manifest.docs.map((d) => d.path),
          };
          return { rows, priorRows, record, outgoing, replaced };
        });

        await withRegistryLock(async () => {
          const { rows: preparedRows, priorRows: preparedPriorRows, record, outgoing: preparedOutgoing } = prepared;
          const affectedPackIds = [...new Set([manifest.id, ...preparedOutgoing.map((row) => row.packId)])];
          let preserveDirectory = false;
          let priorRows = preparedPriorRows;
          let outgoing: PackVersionRecord[] = [];
          let replaced: PackVersionRecord | null = null;
          let latestSnapshot = false;
          try {
            let committed = false;
            // Extraction released the per-pack lock. A background embedded-flag
            // update can invalidate the first CAS without changing lifecycle
            // state. Retry with a fresh snapshot; active/dir/content changes
            // still fail closed.
            for (let attempt = 0; attempt < 3 && !committed; attempt += 1) {
              latestSnapshot = false;
              const currentRows = await this.deps.registry.list();
              latestSnapshot = true;
              priorRows = currentRows.map(clonePackRow);
              const preparedByKey = new Map(preparedRows.map((row) => [rowKey(row), row]));
              const currentByKey = new Map(currentRows.map((row) => [rowKey(row), row]));
              const lifecycleMatches = preparedByKey.size === currentByKey.size && preparedRows.every((row) => {
                const current = currentByKey.get(rowKey(row));
                return current !== undefined && packRowLifecycleSignature(current) === packRowLifecycleSignature(row);
              });
              if (!lifecycleMatches) {
                preserveDirectory = true;
                throw new Error('registry changed during install');
              }

              const commitRows = currentRows.map(clonePackRow);
              priorRows = commitRows.map(clonePackRow);
              outgoing = preparedOutgoing.map((row) => commitRows.find((current) => rowKey(current) === rowKey(row))!);
              replaced = commitRows.find((row) => row.packId === manifest.id && row.version === manifest.version) ?? null;
              // A rejected or failed CAS is an uncertain registry outcome.
              // Preserve on every CAS outcome; successful commits skip cleanup.
              preserveDirectory = true;
              committed = await this.deps.registry.compareAndCommit(
                affectedPackIds,
                packRows(commitRows, affectedPackIds),
                [record, ...outgoing.map((r) => ({ ...r, active: false }))],
                [],
              );
            }
            if (!committed) {
              preserveDirectory = true;
              throw new Error('registry changed during install');
            }
            result = { record, priorRows, outgoing, replaced };
          } catch (error) {
            if (!latestSnapshot) preserveDirectory = true;
            if (!preserveDirectory && !priorRows.some((row) => row.packId === manifest.id && row.dir === record.dir)) {
              await this.deps.files.removeVersionDir(manifest.id, record.dir).catch(() => undefined);
            }
            throw new PackManagerError(
              `${filename}: could not record the installed pack: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          const installed = result!;
          hookStage = 'removed';
          if (installed.outgoing.length > 0) await this.deps.hooks?.onRemoved(installed.outgoing);
          hookStage = 'installed';
          await this.deps.hooks?.onInstalled(record, manifest, docs);
          recordAuditEvent('pack_install', `${record.packId}@${record.version}`);
          if (installed.replaced !== null && installed.replaced.dir !== record.dir) {
            const currentRows = await this.deps.registry.list();
            const stillReferenced = currentRows.some((row) => row.packId === installed.replaced!.packId && row.dir === installed.replaced!.dir);
            if (!stillReferenced) {
              await this.deps.files.removeVersionDir(installed.replaced.packId, installed.replaced.dir).catch(() => undefined);
            }
          }
          this.notify();
        });
      } catch (error) {
        if (result === undefined) throw error;
        hookFailed = true;
        hookError = error;
      }
      if (hookFailed) {
        const installed = result!;
        const failure = hookStage === 'removed'
          ? hookFailure(
              `could not remove previous pack documents for ${filename} (${installed.record.packId}@${installed.record.version}${docPaths([...installed.outgoing, installed.record])})`,
              hookError,
            )
          : hookFailure(`could not index ${filename} (${installed.record.packId}@${installed.record.version}${docPaths([installed.record])})`, hookError);
        const rollbackErrors = await this.restoreFailedInstall(installed.record, installed.priorRows, installed.outgoing);
        throw withRollbackErrors(failure, rollbackErrors);
      }
      return { packId: result!.record.packId, version: result!.record.version };
    });
  }

  /** Rebuild indexes only for rows that are still current and active. */
  private async restoreIndexes(records: PackVersionRecord[]): Promise<string[]> {
    const hooks = this.deps.hooks;
    if (hooks === undefined) return [];
    try {
      return await withRegistryLock(() => this.restoreIndexesUnlocked(records, hooks));
    } catch (error) {
      return [`index restore: ${errorMessage(error)}`];
    }
  }

  /** Caller holds withRegistryLock; hooks may acquire per-pack locks after it. */
  private async restoreIndexesUnlocked(records: PackVersionRecord[], hooks: PackIndexHooks): Promise<string[]> {
    const errors: string[] = [];
    const current = await this.deps.registry.list();
    const currentByKey = new Map(current.map((row) => [rowKey(row), row]));
    const currentRecords = records.filter((row) => {
      const currentRow = currentByKey.get(rowKey(row));
      if (currentRow === undefined || !currentRow.active) return false;
      return packRowSignature(currentRow) === packRowSignature({ ...row, embedded: currentRow.embedded });
    });
    for (const row of currentRecords) {
      try {
        // unindexPackDocs removes vector rows as well as keyword rows.
        await this.markEmbeddedUnlocked(row.packId, row.version, false);
        const latest = await this.deps.registry.list();
        const latestRow = latest.find((candidate) => rowKey(candidate) === rowKey(row));
        if (latestRow === undefined || !latestRow.active) continue;
        if (packRowSignature(latestRow) !== packRowSignature({ ...row, embedded: latestRow.embedded })) continue;
        const activationRow = { ...latestRow, active: true, embedded: false };
        if (hooks.onActivated !== undefined) {
          await hooks.onActivated(activationRow);
          continue;
        }
        const stored = await storedVersionDocs(this, activationRow);
        if (stored === null) continue;
        const { embedPackChunks, indexPackKeywords } = await import('./pack-ingest');
        const chunks = await indexPackKeywords(stored.manifest, stored.docs);
        await embedPackChunks(chunks);
      } catch (error) {
        errors.push(`index restore for ${rowKey(row)}: ${errorMessage(error)}`);
      }
    }
    return errors;
  }

  /**
   * Compare-and-commit for compensation. A background embedded-flag write
   * between the forward commit and the restore must not defeat the restore, so
   * the expected rows are re-based onto the latest embedded values and the CAS
   * is retried. Genuine lifecycle changes (active/dir/insert/delete) still fail
   * closed after the retries.
   */
  private async compareAndCommitToleratingEmbedded(
    affectedPackIds: string[],
    expectedRows: PackVersionRecord[],
    restoreRows: PackVersionRecord[],
    deletes: Array<{ packId: string; version: string }>,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await this.deps.registry.list();
      const currentByKey = new Map(current.map((row) => [rowKey(row), row]));
      const expected = expectedRows.map((row) => {
        const cur = currentByKey.get(rowKey(row));
        return cur ? { ...row, embedded: cur.embedded } : row;
      });
      const committed = await this.deps.registry.compareAndCommit(affectedPackIds, expected, restoreRows, deletes);
      if (committed) return true;
    }
    return false;
  }

  private async restoreFailedInstall(
    record: PackVersionRecord,
    priorRows: PackVersionRecord[],
    outgoing: PackVersionRecord[],
  ): Promise<string[]> {
    const errors: string[] = [];
    const affectedPackIds = [...new Set([record.packId, ...outgoing.map((row) => row.packId)])];
    const forwardPuts = [record, ...outgoing.map((row) => ({ ...row, active: false }))];
    const expectedRows = applyPackChanges(priorRows, affectedPackIds, forwardPuts, []);
    const affectedKeys = new Set(forwardPuts.map(rowKey));
    const priorKeys = new Set(priorRows.map(rowKey));
    const restoreRows = priorRows.filter((row) => affectedKeys.has(rowKey(row)));
    const restoredDirs = new Set(restoreRows.map((row) => `${row.packId}@${row.dir}`));
    const deletes = [record]
      .filter((row) => !priorKeys.has(rowKey(row)))
      .map((row) => ({ packId: row.packId, version: row.version }));
    let registryRestored = false;

    try {
      await withRegistryLock(async () => {
        await withPackLock(`pack:${record.packId}`, async () => {
          try {
            const committed = await this.compareAndCommitToleratingEmbedded(
              affectedPackIds,
              expectedRows,
              restoreRows,
              deletes,
            );
            if (!committed) {
              errors.push('registry changed during failed install; registry restore skipped');
              return;
            }
            registryRestored = true;
          } catch (error) {
            errors.push(`registry restore: ${errorMessage(error)}`);
          }
          // Never delete the new directory while its registry row may still be
          // live. A failed registry restore leaves both rows and files retryable.
          if (registryRestored && !restoredDirs.has(`${record.packId}@${record.dir}`)) {
            try {
              await this.deps.files.removeVersionDir(record.packId, record.dir);
            } catch (error) {
              errors.push(`file cleanup: ${errorMessage(error)}`);
            }
          }
        });
        if (!registryRestored || this.deps.hooks === undefined) return;
        // Doc IDs are version-independent. Remove the new version first, then
        // rebuild every outgoing active version while exclusion is continuous.
        try {
          await this.deps.hooks.onRemoved([record]);
        } catch (error) {
          errors.push(`index cleanup: ${errorMessage(error)}`);
        }
        errors.push(...await this.restoreIndexesUnlocked(outgoing, this.deps.hooks));
      });
    } catch (error) {
      errors.push(`lock: ${errorMessage(error)}`);
    }
    this.notify();
    return errors;
  }

  private async restoreFailedRollback(
    packId: string,
    flipped: {
      activated: PackVersionRecord;
      deactivated: PackVersionRecord[];
      priorRows: PackVersionRecord[];
    },
  ): Promise<string[]> {
    const errors: string[] = [];
    const forwardPuts = [flipped.activated, ...flipped.deactivated];
    const expectedRows = applyPackChanges(flipped.priorRows, [packId], forwardPuts, []);
    const expectedKeys = new Set(forwardPuts.map(rowKey));
    const restoreRows = flipped.priorRows.filter((row) => expectedKeys.has(rowKey(row)));
    let registryRestored = false;

    try {
      await withRegistryLock(async () => {
        await withPackLock(`pack:${packId}`, async () => {
          try {
            const committed = await this.compareAndCommitToleratingEmbedded(
              [packId],
              expectedRows,
              restoreRows,
              [],
            );
            if (!committed) {
              errors.push('registry changed during rollback; registry restore skipped');
              return;
            }
            registryRestored = true;
          } catch (error) {
            errors.push(`registry restore: ${errorMessage(error)}`);
          }
        });
        if (!registryRestored || this.deps.hooks === undefined) return;
        try {
          await this.deps.hooks.onRemoved([flipped.activated]);
        } catch (error) {
          errors.push(`index cleanup: ${errorMessage(error)}`);
        }
        const restoredRows = flipped.deactivated.map((row) =>
          flipped.priorRows.find((prior) => rowKey(prior) === rowKey(row)) ?? { ...row, active: true },
        );
        errors.push(...await this.restoreIndexesUnlocked(restoredRows, this.deps.hooks));
      });
    } catch (error) {
      errors.push(`lock: ${errorMessage(error)}`);
    }
    this.notify();
    return errors;
  }

  async rollbackPack(packId: string, toVersion: string): Promise<void> {
    return withLifecycleLock(() => this.rollbackPackUnlocked(packId, toVersion));
  }

  private async rollbackPackUnlocked(packId: string, toVersion: string): Promise<void> {
    let flipped: {
      activated: PackVersionRecord;
      deactivated: PackVersionRecord[];
      priorRows: PackVersionRecord[];
    } | undefined;
    let hookFailed = false;
    let hookError: unknown;
    try {
      await withRegistryLock(async () => {
        flipped = await withPackLock(`pack:${packId}`, async () => {
          const rows = await this.deps.registry.list();
          const priorRows = rows.map((row) => ({ ...row, supersedes: [...row.supersedes], docPaths: [...row.docPaths] }));
          const target = rows.find((r) => r.packId === packId && r.version === toVersion);
          if (target === undefined) throw new PackManagerError(`${packId}@${toVersion} is not installed`);
          if (target.active) throw new PackManagerError(`${packId}@${toVersion} is already the active version`);
          const actives = rows.filter((r) => r.packId === packId && r.active);
          const activated = { ...target, active: true, embedded: false };
          const deactivated = actives.map((row) => ({ ...row, active: false }));
          try {
            const committed = await this.deps.registry.compareAndCommit(
              [packId],
              packRows(rows, [packId]),
              [activated, ...deactivated],
              [],
            );
            if (!committed) throw new Error('registry changed during rollback');
          } catch (error) {
            throw new PackManagerError(
              `could not roll back ${packId}@${toVersion}${docPaths([target, ...actives])}: ${errorMessage(error)}`,
            );
          }
          return {
            activated,
            deactivated,
            priorRows,
          };
        });
        const current = flipped;
        if (current.deactivated.length > 0) await this.deps.hooks?.onRemoved(current.deactivated);
        await this.deps.hooks?.onActivated?.(current.activated);
        this.notify();
      });
    } catch (error) {
      if (flipped === undefined) throw error;
      hookFailed = true;
      hookError = error;
    }
    if (hookFailed) {
      const current = flipped!;
      const failure = hookFailure(`could not activate ${packId}@${toVersion}${docPaths([current.activated, ...current.deactivated])}`, hookError);
      const rollbackErrors = await this.restoreFailedRollback(packId, current);
      throw withRollbackErrors(failure, rollbackErrors);
    }
  }

  async removePack(packId: string, version?: string): Promise<number> {
    return withLifecycleLock(() => this.removePackUnlocked(packId, version));
  }

  private async removePackUnlocked(packId: string, version?: string): Promise<number> {
    let removedRows: PackVersionRecord[] = [];
    let activeRemoved: PackVersionRecord[] = [];
    let registryCommitted = false;
    try {
      const removed = await withRegistryLock(() => withPackLock(`pack:${packId}`, async () => {
        const allRows = await this.deps.registry.list();
        const rows = allRows.filter(
          (r) => r.packId === packId && (version === undefined || r.version === version),
        );
        if (rows.length === 0) {
          throw new PackManagerError(`nothing installed matches ${packId}${version === undefined ? '' : `@${version}`}`);
        }
        removedRows = rows;
        // Only the ACTIVE version's documents are in the search indexes (doc
        // ids are version-independent), so removing a superseded version must
        // not unindex the active one's slides.
        activeRemoved = rows.filter((r) => r.active);
        if (activeRemoved.length > 0) await this.deps.hooks?.onRemoved(activeRemoved);
        const committed = await this.deps.registry.compareAndCommit(
          [packId],
          packRows(allRows, [packId]),
          [],
          rows.map((r) => ({ packId: r.packId, version: r.version })),
        );
        if (!committed) throw new PackManagerError(`pack registry changed during ${packId} removal; retry`);
        registryCommitted = true;
        // File cleanup is best-effort. Any residual directory is owned by the
        // orphan sweep; registry and index state are already consistent.
        for (const row of rows) await this.deps.files.removeVersionDir(row.packId, row.dir).catch(() => undefined);
        return rows.length;
      }));
      // Issue #366 (WI5): pack_remove audit - only after the registry commit
      // resolved with rows actually deleted.
      if (removed > 0) recordAuditEvent('pack_remove', packId);
      this.notify();
      return removed;
    } catch (error) {
      if (removedRows.length === 0) throw error;
      // A hook or registry commit can fail after partial index removal. The
      // rows/files are still present, so rebuild the prior active indexes and
      // leave the operation retryable. If the registry commit did land, do
      // not resurrect indexes for rows that are already gone.
      const rollbackErrors = registryCommitted ? [] : await this.restoreIndexes(activeRemoved);
      const failure = hookFailure(`could not remove ${packId}${docPaths(removedRows)}`, error);
      this.notify();
      throw withRollbackErrors(failure, rollbackErrors);
    }
  }

  /** Ask the browser to keep pack storage (surfaced in the Packs panel). */
  async requestPersistence(): Promise<boolean | null> {
    const storage = this.deps.storage ?? (typeof navigator !== 'undefined' ? navigator.storage : undefined);
    try {
      return typeof storage?.persist === 'function' ? await storage.persist() : null;
    } catch {
      return null;
    }
  }

  /** Remove every pack and the registry (Clear Cache). */
  async clearAll(): Promise<void> {
    // A browser without the pack runtime never stored packs.
    if (this.missingCapabilities().length > 0) return;
    let rows: PackVersionRecord[] = [];
    let activeRows: PackVersionRecord[] = [];
    try {
      // Keep the initial snapshot outside the lifecycle lock. Besides providing
      // recovery context, this preserves clear's existing observation order.
      rows = await this.deps.registry.list();
      activeRows = rows.filter((row) => row.active);
    } catch (error) {
      const rollbackErrors = await this.restoreIndexes(activeRows);
      this.notify();
      throw withRollbackErrors(hookFailure(`could not clear pack documents${docPaths(rows)}`, error), rollbackErrors);
    }
    return withLifecycleLock(() => this.clearAllUnlocked(rows, activeRows));
  }

  private async clearAllUnlocked(
    rows: PackVersionRecord[],
    activeRows: PackVersionRecord[],
  ): Promise<void> {
    let registryCleared = false;
    try {
      await withRegistryLock(async () => {
        rows = await this.deps.registry.list();
        activeRows = rows.filter((row) => row.active);
        // The fresh snapshot covers packs installed while the initial snapshot
        // was read. Lifecycle exclusion prevents an install from intervening.
        if (rows.length > 0) await this.deps.hooks?.onRemoved(rows);
        const committed = await this.deps.registry.compareAndCommit(
          'all',
          rows,
          [],
          rows.map((row) => ({ packId: row.packId, version: row.version })),
        );
        if (!committed) throw new PackManagerError('pack registry changed during clearAll; retry');
        registryCleared = true;
        await this.deps.files.clear();
      });
    } catch (error) {
      // Before the registry clear, rows/files remain and the prior active
      // indexes can be rebuilt. After it, do not resurrect deleted rows.
      const rollbackErrors = registryCleared ? [] : await this.restoreIndexes(activeRows);
      const failure = registryCleared
        ? new PackManagerError(`could not clear pack files${docPaths(rows)}: ${errorMessage(error)}; the pack registry is already cleared; retry clearAll to finish file cleanup`)
        : hookFailure(`could not clear pack documents${docPaths(rows)}`, error);
      this.notify();
      throw withRollbackErrors(failure, rollbackErrors);
    }
    this.notify();
  }
}

let singleton: BrowserPackManager | null = null;

/** Parse a version's stored pack.json and read its manifest docs back from storage. */
export async function storedVersionDocs(
  manager: BrowserPackManager,
  record: PackVersionRecord,
): Promise<{ manifest: PackManifest; docs: Map<string, Uint8Array> } | null> {
  const raw = await manager.readVersionFile(record, ['pack.json']);
  if (raw === null) return null;
  const manifest = parseManifest(raw, `${record.packId}@${record.version}`);
  const docs = new Map<string, Uint8Array>();
  for (const entry of manifest.docs) {
    const bytes = await manager.readVersionFile(record, entry.path.split('/').filter((segment) => segment.length > 0));
    if (bytes !== null) docs.set(entry.path, bytes);
  }
  return { manifest, docs };
}

/**
 * Embed the chunks of every active version still marked pending (the model
 * was not ready at install time). Called after an install and on the app's
 * 'embedding-service-ready' event; each version is marked once embedded, so
 * the work resumes after a reload.
 *
 * #273 (C13): single-flight with a rerun flag. Overlapping calls JOIN the
 * in-flight run instead of re-enumerating the same pending records and
 * inserting duplicate vectors. A version that becomes pending DURING the
 * active run is picked up by an automatic follow-up pass (the rerun flag),
 * so the joined callers still observe that version embedded exactly once.
 */
let embedInFlight: Promise<void> | null = null;
let embedRerunQueued = false;

export async function embedPendingPackChunks(manager: BrowserPackManager = getBrowserPackManager()): Promise<void> {
  if (embedInFlight !== null) {
    // Join the active run; the rerun flag guarantees a follow-up pass covers
    // anything that became pending while it ran.
    embedRerunQueued = true;
    return embedInFlight;
  }
  embedInFlight = runEmbedPendingPass(manager);
  try {
    await embedInFlight;
  } finally {
    embedInFlight = null;
  }
}

async function runEmbedPendingPass(manager: BrowserPackManager): Promise<void> {
  const ingest = await import('./pack-ingest');
  embedRerunQueued = false;
  for (const record of await manager.pendingEmbeddings()) {
    const stored = await storedVersionDocs(manager, record);
    if (stored === null) continue;
    // An undecodable pack must not abort the embed pass for the remaining
    // records (PRR-001 blast radius): skip it, leave its embedded flag false so
    // a later pass retries, and keep going.
    let chunks;
    try {
      chunks = await ingest.buildPackChunks(stored.manifest, stored.docs);
    } catch (chunkError) {
      console.warn(`[packs] embedding skipped for ${record.packId}@${record.version}:`, chunkError);
      continue;
    }
    const embedded = await ingest.embedPackChunks(chunks, undefined, {
      writeLock: withRegistryLock,
      isCurrent: () => manager.isPackVersionCurrent(record),
    });
    if (embedded) await manager.markEmbedded(record.packId, record.version, true, record.dir);
  }
  // A version became pending mid-run (install/activate during the pass): run
  // exactly one follow-up pass so late joiners observe it embedded.
  if (embedRerunQueued) {
    embedRerunQueued = false;
    await runEmbedPendingPass(manager);
  }
}

/**
 * The production index hooks (pack-ingest.ts, loaded on demand so the search
 * indexes and their WASM stay out of modules that only list packs).
 */
export function searchIndexHooks(managerRef: () => BrowserPackManager): PackIndexHooks {
  return {
    onInstalled: async (_record, manifest, docs) => {
      const ingest = await import('./pack-ingest');
      await ingest.indexPackKeywords(manifest, docs);
      // Embeddings in the background: retrieval and the pinned-slide section
      // already work from the keyword index.
      void embedPendingPackChunks(managerRef()).catch((error: unknown) => console.warn('[packs] embedding failed:', error));
    },
    onRemoved: async (records) => {
      const ingest = await import('./pack-ingest');
      await ingest.unindexPackDocs(records);
    },
    onActivated: async (record) => {
      const manager = managerRef();
      const stored = await storedVersionDocs(manager, record);
      if (stored === null) return;
      const ingest = await import('./pack-ingest');
      await ingest.indexPackKeywords(stored.manifest, stored.docs);
      void embedPendingPackChunks(manager).catch((error: unknown) => console.warn('[packs] embedding failed:', error));
    },
  };
}

/** The app-wide manager over the app origin's OPFS + IndexedDB. */
export function getBrowserPackManager(): BrowserPackManager {
  if (singleton === null) {
    const manager: BrowserPackManager = new BrowserPackManager({
      registry: new IndexedDbPackRegistry(),
      files: new OpfsPackFileStore(),
      hooks: searchIndexHooks(() => manager),
    });
    singleton = manager;
  }
  return singleton;
}

/** Tests only. */
export function resetBrowserPackManagerForTests(manager: BrowserPackManager | null = null): void {
  singleton = manager;
}
