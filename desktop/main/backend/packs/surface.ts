// C7 (issue #74): the Node host's PackSurface adapter over PackManager.
// One mapping used by BOTH the Electron host wiring (backend/index.ts) and
// the /packs route tests, so the tests exercise the exact production wiring.
// Issue #75 (C8): the zip-upload extraction runs under the SAME resolved
// packs-security limits the manager gates installs with (one config surface,
// no per-caller drift).
import fs from 'node:fs';
import type { InstallPackResponse, PackInfo, PackSurface } from '../types.js';
import type { PackManager } from '../store/pack-manager.js';
import { extractPackZip, extractPackZipFile } from './zip-install.js';

export interface PackSurfaceWithFileInstall extends PackSurface {
  installZipFile(archivePath: string, filename: string): Promise<InstallPackResponse>;
}

export function createPackSurface(manager: PackManager): PackSurfaceWithFileInstall {
  const installDirectory = async (dir: string): Promise<InstallPackResponse> => {
    try {
      const result = await manager.install(dir);
      return {
        pack_id: result.packId,
        version: result.version,
        docs_installed: result.docsInstalled,
        chunks_added: result.chunksAdded,
        superseded: result.superseded,
        warnings: result.warnings,
      };
    } finally {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (error) {
        console.warn('Could not remove the temporary pack extraction directory', dir, error);
      }
    }
  };

  return {
    list: async (): Promise<PackInfo[]> =>
      (await manager.listInstalled()).map((record) => ({
        pack_id: record.packId,
        version: record.version,
        name: record.name,
        source_class: record.sourceClass,
        published_at: record.publishedAt,
        active: record.active,
        supersedes: record.supersedes,
      })),
    installZip: async (zip, filename): Promise<InstallPackResponse> => {
      const security = manager.packsSecurity;
      const dir = await extractPackZip(zip, filename, {
        maxUncompressedBytes: security.maxUncompressedBytes,
        maxEntries: security.maxEntries,
        maxCompressionRatio: security.maxCompressionRatio,
      });
      return installDirectory(dir);
    },
    installZipFile: async (archivePath, filename): Promise<InstallPackResponse> => {
      const security = manager.packsSecurity;
      const dir = await extractPackZipFile(archivePath, filename, {
        maxUncompressedBytes: security.maxUncompressedBytes,
        maxEntries: security.maxEntries,
        maxCompressionRatio: security.maxCompressionRatio,
      });
      return installDirectory(dir);
    },
    rollback: (packId, toVersion) => manager.rollback(packId, toVersion),
    remove: (packId, version) => manager.remove(packId, version),
  };
}
