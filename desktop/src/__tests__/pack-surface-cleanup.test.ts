import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PackSecurityLimits } from '../../main/backend/packs/pack-archive-rules.js';
import type { PackManager } from '../../main/backend/store/pack-manager.js';

vi.mock('../../main/backend/packs/zip-install.js', () => ({
  extractPackZip: vi.fn(),
  extractPackZipFile: vi.fn(),
}));

import { createPackSurface } from '../../main/backend/packs/surface.js';
import { extractPackZipFile } from '../../main/backend/packs/zip-install.js';

const EXTRACTED_DIR = 'C:/temp/pack-install-test';
const INSTALL_RESULT = {
  packId: 'training',
  version: '1.0.0',
  docsInstalled: 1,
  chunksAdded: 2,
  superseded: [],
  warnings: [],
};
const PACK_SECURITY: PackSecurityLimits = {
  maxUncompressedBytes: 1024,
  maxEntries: 10,
  maxCompressionRatio: 10,
};

function surfaceForInstall(install: ReturnType<typeof vi.fn>) {
  return createPackSurface({ install, packsSecurity: PACK_SECURITY } as unknown as PackManager);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pack surface extracted-directory cleanup', () => {
  it('preserves the install result and logs when temporary cleanup fails', async () => {
    vi.mocked(extractPackZipFile).mockResolvedValue(EXTRACTED_DIR);
    const install = vi.fn().mockResolvedValue(INSTALL_RESULT);
    const remove = vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw new Error('temporary cleanup unavailable');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(surfaceForInstall(install).installZipFile('upload.zip', 'upload.zip')).resolves.toEqual({
      pack_id: INSTALL_RESULT.packId,
      version: INSTALL_RESULT.version,
      docs_installed: INSTALL_RESULT.docsInstalled,
      chunks_added: INSTALL_RESULT.chunksAdded,
      superseded: INSTALL_RESULT.superseded,
      warnings: INSTALL_RESULT.warnings,
    });
    expect(install).toHaveBeenCalledWith(EXTRACTED_DIR);
    expect(remove).toHaveBeenCalledWith(EXTRACTED_DIR, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
    expect(warn).toHaveBeenCalledWith(
      'Could not remove the temporary pack extraction directory',
      EXTRACTED_DIR,
      expect.any(Error),
    );
  });

  it('preserves the primary install error when temporary cleanup also fails', async () => {
    vi.mocked(extractPackZipFile).mockResolvedValue(EXTRACTED_DIR);
    const installError = new Error('pack install failed');
    const install = vi.fn().mockRejectedValue(installError);
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw new Error('temporary cleanup unavailable');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(surfaceForInstall(install).installZipFile('upload.zip', 'upload.zip')).rejects.toBe(installError);
  });
});
