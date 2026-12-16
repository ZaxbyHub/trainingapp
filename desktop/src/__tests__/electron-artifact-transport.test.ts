import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { downloadArtifactFileWithElectron } from '../../main/electron-artifact-transport.js';

const requestArtifact = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  net: { request: requestArtifact },
  session: { fromPartition: vi.fn() },
}));

describe('Electron artifact transport response size', () => {
  it('checks decoded bytes for an encoded response and wire length for identity', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'encoded-artifact-'));
    const actual = Buffer.from('Decoded artifact fixture');
    const useResponse = (encoding: string | string[]): void => {
      const body = Object.assign(Readable.from([actual]), {
        statusCode: 200,
        headers: { 'content-length': '10', 'content-encoding': encoding },
      });
      const request = new EventEmitter();
      requestArtifact.mockReturnValueOnce(Object.assign(request, {
        end: () => request.emit('response', body),
        abort: () => request.emit('abort'),
      }));
    };

    try {
      useResponse('gzip');
      const decoded = path.join(root, 'decoded.zip');
      await downloadArtifactFileWithElectron('https://example.invalid/pack.zip', actual.length, decoded);
      await expect(readFile(decoded)).resolves.toEqual(actual);

      useResponse(['identity']);
      const mismatched = path.join(root, 'mismatched.zip');
      await expect(downloadArtifactFileWithElectron('https://example.invalid/pack.zip', actual.length, mismatched))
        .rejects.toThrow('artifact size mismatch');
      await expect(readFile(mismatched)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      requestArtifact.mockReset();
      await rm(root, { recursive: true, force: true });
    }
  });
});
