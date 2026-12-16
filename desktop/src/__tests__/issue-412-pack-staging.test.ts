import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import nativeFs from 'node:fs';
import fs, { open as openStagedFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { PackUploadError, stagePackUpload } from '../../main/backend/packs/upload.js';
import { listenOnRandomPort } from '../../main/backend/server.js';
import {
  applyPackUpdate,
  ARTIFACT_FILE_IDLE_TIMEOUT_MS,
  createArtifactFileWatchdog,
  downloadArtifactFile,
  getArtifactFileHardTimeoutMs,
  stageArtifactStreamToFile,
} from '../../main/update-checker.js';

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

async function withUploadServer(
  check: (port: number, scratch: string) => Promise<void>,
) {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-412-pack-staging-'));
  const temp = vi.spyOn(os, 'tmpdir').mockReturnValue(scratch);
  const server = http.createServer(async (req, res) => {
    try {
      const staged = await stagePackUpload(req, req.headers['content-type'] ?? '');
      try {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/plain');
        const saved = await fs.readFile(staged.path, 'utf8');
        await staged.cleanup();
        res.end(saved);
      } finally {
        await staged.cleanup();
      }
    } catch (error) {
      if (!res.destroyed) {
        res.statusCode = error instanceof PackUploadError ? error.status : 500;
        res.end();
      }
    }
  });
  try {
    await check(await listenOnRandomPort(server), scratch);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    temp.mockRestore();
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

async function uploadInProgress(scratch: string): Promise<boolean> {
  for (let i = 0; i < 100; i += 1) {
    if ((await fs.readdir(scratch)).length > 0) return true;
    await setTimeout(10);
  }
  return false;
}

const artifactOriginChildScript = `
const http = require('node:http');
const totalBytes = Number(process.argv[1]);
const blockBytes = Number(process.argv[2]);
const block = Buffer.alloc(blockBytes, 0x5a);
const server = http.createServer(async (request, response) => {
  if (request.url !== '/artifact.zip') {
    response.statusCode = 404;
    response.end();
    return;
  }
  response.writeHead(200, { 'content-length': String(totalBytes), 'content-type': 'application/zip' });
  try {
    let sent = 0;
    while (sent < totalBytes) {
      const length = Math.min(block.length, totalBytes - sent);
      await new Promise((resolve, reject) => {
        response.write(block.subarray(0, length), (error) => error ? reject(error) : resolve());
      });
      sent += length;
    }
    response.end();
  } catch {
    response.destroy();
  }
});
const hardLifetime = setTimeout(() => {
  server.closeAllConnections();
  process.exit(124);
}, 155000);
hardLifetime.unref();
process.on('message', (message) => {
  if (message && message.type === 'start') {
    server.listen(0, '127.0.0.1', () => {
      process.send({ type: 'ready', port: server.address().port });
    });
  } else if (message && message.type === 'stop') {
    server.closeAllConnections();
    server.close(() => {
      process.send({ type: 'closed' });
      process.disconnect();
    });
  }
});
process.on('disconnect', () => {
  server.closeAllConnections();
  server.close(() => process.exit(1));
});
`;

function waitForChildMessage(child: ChildProcess, type: string, timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (message: unknown): void => {
      if (typeof message !== 'object' || message === null || (message as { type?: unknown }).type !== type) return;
      cleanup();
      resolve(message as Record<string, unknown>);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      reject(new Error(`artifact origin exited before ${type}: ${String(code ?? signal)}`));
    };
    const timer = globalThis.setTimeout(() => {
      cleanup();
      reject(new Error(`artifact origin did not send ${type} before timeout`));
    }, timeoutMs);
    const cleanup = (): void => {
      globalThis.clearTimeout(timer);
      child.removeListener('message', onMessage);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    };
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onExit = (): void => {
      cleanup();
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      cleanup();
      reject(new Error('artifact origin did not exit before timeout'));
    }, timeoutMs);
    const cleanup = (): void => {
      globalThis.clearTimeout(timer);
      child.removeListener('exit', onExit);
    };
    child.once('exit', onExit);
  });
}

async function stopArtifactOrigin(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null && child.connected) {
    try {
      const closed = waitForChildMessage(child, 'closed', 3000);
      child.send({ type: 'stop' });
      await closed;
    } catch {
      child.kill();
    }
  }
  try {
    await waitForChildExit(child, 3000);
  } catch {
    child.kill();
    await waitForChildExit(child, 3000);
  }
}

describe('pack multipart staging ownership', () => {
  it('accepts one file and removes its staging directory after consumption', async () => {
    await withUploadServer(async (port, scratch) => {
      const body = new FormData();
      body.append('file', new Blob(['zip transport fixture']), 'sample.zip');
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('zip transport fixture');
      expect(await fs.readdir(scratch)).toEqual([]);
    });
  });

  it('refuses multiple parts and clears staging', async () => {
    await withUploadServer(async (port, scratch) => {
      const body = new FormData();
      body.append('file', new Blob(['first']), 'first.zip');
      body.append('file', new Blob(['second']), 'second.zip');
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body });
      expect(res.status).toBe(400);
      await res.text();
      expect(await fs.readdir(scratch)).toEqual([]);
    });
  });

  it('returns 400 for a non-ZIP filename and clears staging', async () => {
    await withUploadServer(async (port, scratch) => {
      const body = new FormData();
      body.append('file', new Blob(['not a ZIP']), 'notes.txt');
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body });
      expect(res.status).toBe(400);
      await res.text();
      expect(await fs.readdir(scratch)).toEqual([]);
    });
  });

  it.each([
    { filename: 'sample.zip', status: 200 },
    { filename: 'notes.txt', status: 400 },
  ])('preserves the $status response when upload staging removal fails', async ({ filename, status }) => {
    await withUploadServer(async (port, scratch) => {
      const remove = fs.rm.bind(fs);
      const removeSpy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (typeof target === 'string' && path.dirname(target) === scratch) {
          throw new Error('staging cleanup failure');
        }
        await remove(target, options);
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const body = new FormData();
        body.append('file', new Blob(['upload receipt fixture']), filename);
        const res = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body });
        expect(res.status).toBe(status);
        expect(await res.text()).toBe(status === 200 ? 'upload receipt fixture' : '');
        expect(warn).toHaveBeenCalledWith('[trainingapp-backend] could not remove pack upload staging files');
      } finally {
        warn.mockRestore();
        removeSpy.mockRestore();
      }
    });
  });

  it('cleans staging when the request aborts during workspace creation', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-412-pack-aborted-'));
    const temp = vi.spyOn(os, 'tmpdir').mockReturnValue(scratch);
    const request = new PassThrough() as unknown as Parameters<typeof stagePackUpload>[0];
    let aborted = false;
    Object.defineProperty(request, 'aborted', { configurable: true, get: () => aborted });
    try {
      const pending = stagePackUpload(request, 'multipart/form-data; boundary=owned-upload');
      aborted = true;
      request.emit('aborted');
      await expect(pending).rejects.toMatchObject({ status: 400 });
      expect(await fs.readdir(scratch)).toEqual([]);
    } finally {
      request.destroy();
      temp.mockRestore();
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });

  it('stops staging after a write failure before the client finishes', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-412-pack-write-failure-'));
    const temp = vi.spyOn(os, 'tmpdir').mockReturnValue(scratch);
    const output = new Writable({
      write(_data, _encoding, done) { done(new Error('fixture: cannot write staging file')); },
    });
    const writer = vi.spyOn(nativeFs, 'createWriteStream').mockReturnValueOnce(
      output as unknown as ReturnType<typeof nativeFs.createWriteStream>,
    );
    const request = new PassThrough() as unknown as Parameters<typeof stagePackUpload>[0];
    const timer = new AbortController();
    const pending = stagePackUpload(request, 'multipart/form-data; boundary=fixture').catch((error: unknown) => error);
    try {
      request.write('--fixture\r\nContent-Disposition: form-data; name="file"; filename="sample.zip"\r\n\r\n');
      request.write(Buffer.alloc(512, 0x61));
      const outcome = await Promise.race([
        pending,
        setTimeout(1000, 'upload remained pending', { signal: timer.signal }).catch(() => undefined),
      ]);
      expect(outcome).toMatchObject({ status: 400, message: 'could not stage pack archive' });
      expect(await fs.readdir(scratch)).toEqual([]);
    } finally {
      timer.abort();
      request.emit('aborted');
      request.destroy();
      await pending;
      writer.mockRestore();
      temp.mockRestore();
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });

  it('cleans an in-progress file after the client disconnects', async () => {
    await withUploadServer(async (port, scratch) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data; boundary=owned-upload' },
      });
      req.on('error', () => {});
      try {
        req.write('--owned-upload\r\nContent-Disposition: form-data; name="file"; filename="sample.zip"\r\n\r\n');
        req.write(Buffer.alloc(16 * 1024, 1));
        expect(await uploadInProgress(scratch)).toBe(true);
      } finally {
        req.destroy();
      }
      await expect.poll(() => fs.readdir(scratch), { timeout: 3000 }).toEqual([]);
    });
  });
});

describe('pack updater staging ownership', () => {
  it('deletes the captured download on a digest mismatch without installing', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const expected = Buffer.from('expected');
    const sha256 = createHash('sha256').update(expected).digest('hex');
    const entry = {
      version: '1.0.0',
      published_at: '2026-12-01T12:00:00Z',
      sha256,
      size_bytes: expected.length,
      download_url: 'https://updates.example.invalid/training.zip',
      signature: { algorithm: 'ed25519', key_id: 'test', value: sign(null, Buffer.from(sha256), privateKey).toString('base64') },
    };
    const install = vi.fn();
    const downloadedPaths: string[] = [];
    const result = await applyPackUpdate({
      packId: 'training', currentVersion: '0.9.0', availableVersion: entry.version,
      publishedAt: entry.published_at, downloadUrl: entry.download_url, sha256, sizeBytes: expected.length,
    }, entry, {
      downloadArtifactFile: async (_url, _size, destination) => {
        downloadedPaths.push(destination);
        await fs.writeFile(destination, 'changed!');
      },
      installZipFile: install,
    }, [{ key_id: 'test', public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }]);

    expect(result.applied).toBe(false);
    expect(result.reason).toMatch(/digest|sha256/i);
    expect(install).not.toHaveBeenCalled();
    expect(downloadedPaths).toHaveLength(1);
    const [destination] = downloadedPaths;
    if (destination === undefined) throw new Error('the downloader was never called');
    await expect(fs.stat(path.dirname(destination))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('streams an artifact larger than the legacy byte cap through the Node file transport', { timeout: 180_000 }, async () => {
    const totalBytes = 64 * 1024 * 1024;
    const blockBytes = 32 * 1024;
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-412-download-stream-'));
    const destination = path.join(scratch, 'artifact.zip');
    const origin = spawn(
      process.execPath,
      ['-e', artifactOriginChildScript, String(totalBytes), String(blockBytes)],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true },
    );
    const originHardLifetime = globalThis.setTimeout(() => origin.kill(), 155_000);
    const realHttpsGet = https.get;
    let restoreHttpsGet = (): void => {};
    try {
      const readyMessage = waitForChildMessage(origin, 'ready', 8000);
      origin.send({ type: 'start' });
      const ready = await readyMessage;
      const port = ready.port;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('artifact origin child returned an invalid port');
      }
      const upstreamUrl = 'https://updates.example.invalid/artifact.zip';
      // Rewrite only the validated HTTPS destination at the request seam. A
      // separately owned child serves the real local HTTP stream so its source
      // buffers are outside this process's production-downloader memory probe.
      const routeHttpsGet = (
        input: string | URL,
        options: http.RequestOptions,
        callback?: (response: http.IncomingMessage) => void,
      ): http.ClientRequest => {
        const requested = new URL(input.toString());
        if (requested.origin === 'https://updates.example.invalid') {
          return http.get(`http://127.0.0.1:${port}${requested.pathname}`, options, callback);
        }
        return realHttpsGet(input, options, callback);
      };
      const httpsSpy = vi.spyOn(https, 'get').mockImplementation(routeHttpsGet as unknown as typeof https.get);
      restoreHttpsGet = () => httpsSpy.mockRestore();
      await downloadArtifactFile(upstreamUrl, totalBytes, destination);
      expect(httpsSpy).toHaveBeenCalledWith(upstreamUrl, expect.objectContaining({ signal: expect.any(AbortSignal) }), expect.any(Function));
      expect((await fs.stat(destination)).size).toBe(totalBytes);
      const handle = await fs.open(destination, 'r');
      try {
        const sample = Buffer.alloc(16);
        const { bytesRead } = await handle.read(sample, 0, sample.length, totalBytes - sample.length);
        expect(bytesRead).toBe(sample.length);
        expect(sample).toEqual(Buffer.alloc(16, 0x5a));
      } finally {
        await handle.close();
      }
    } finally {
      restoreHttpsGet();
      try {
        await stopArtifactOrigin(origin);
      } finally {
        globalThis.clearTimeout(originHardLifetime);
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
    expect(await fs.stat(scratch).catch((error: NodeJS.ErrnoException) => error.code)).toBe('ENOENT');
  });

  it('refuses an HTTP redirect in the file-backed HTTPS downloader before opening output', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-412-redirect-'));
    const destination = path.join(scratch, 'artifact.zip');
    const fakeRequest = new EventEmitter();
    const fakeResponse = new PassThrough() as PassThrough & {
      statusCode: number;
      headers: Record<string, string>;
    };
    fakeResponse.statusCode = 302;
    fakeResponse.headers = { location: 'http://127.0.0.1:9/artifact.zip' };
    const getRedirect = (
      _input: string | URL,
      _options: http.RequestOptions,
      callback?: (response: http.IncomingMessage) => void,
    ): http.ClientRequest => {
      queueMicrotask(() => callback?.(fakeResponse as unknown as http.IncomingMessage));
      return fakeRequest as unknown as http.ClientRequest;
    };
    const httpsSpy = vi.spyOn(https, 'get').mockImplementation(getRedirect as unknown as typeof https.get);
    try {
      await expect(downloadArtifactFile('https://updates.example.invalid/artifact.zip', 10, destination))
        .rejects.toThrow(/non-https/);
      expect(httpsSpy).toHaveBeenCalledTimes(1);
      await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      httpsSpy.mockRestore();
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });
});

describe('file artifact download deadlines', () => {
  it('keeps a progressing large transfer alive past two minutes and aborts after inactivity', () => {
    vi.useFakeTimers();
    const watchdog = createArtifactFileWatchdog(292 * 1024 * 1024);
    try {
      for (let i = 0; i < 3; i += 1) {
        vi.advanceTimersByTime(45_000);
        expect(watchdog.signal.aborted).toBe(false);
        watchdog.progress();
      }
      vi.advanceTimersByTime(ARTIFACT_FILE_IDLE_TIMEOUT_MS - 1);
      expect(watchdog.signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(watchdog.signal.aborted).toBe(true);
    } finally {
      watchdog.dispose();
      vi.useRealTimers();
    }
  });

  it('ends a large transfer at the size-based hard deadline despite progress', () => {
    vi.useFakeTimers();
    const bytes = 292 * 1024 * 1024;
    const watchdog = createArtifactFileWatchdog(bytes);
    try {
      const limit = getArtifactFileHardTimeoutMs(bytes);
      const interval = ARTIFACT_FILE_IDLE_TIMEOUT_MS / 2;
      let elapsed = 0;
      while (elapsed + interval < limit) {
        vi.advanceTimersByTime(interval);
        watchdog.progress();
        elapsed += interval;
      }
      vi.advanceTimersByTime(limit - elapsed - 1);
      expect(watchdog.signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(watchdog.signal.aborted).toBe(true);
    } finally {
      watchdog.dispose();
      vi.useRealTimers();
    }
  });

  it('rejects and removes a complete artifact if the deadline expires during close', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-412-artifact-close-'));
    const destination = path.join(scratch, 'artifact.zip');
    const deadline = new AbortController();
    const open = fs.open.bind(fs);
    const openSpy = vi.mocked(openStagedFile).mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        deadline.abort();
        await close();
      };
      return handle;
    });
    const bytes = Buffer.from('artifact close fixture');
    try {
      await expect(stageArtifactStreamToFile(
        Readable.from([bytes]), bytes.length, destination, deadline.signal, undefined, () => {},
      )).rejects.toThrow('artifact download timed out');
      await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      openSpy.mockReset().mockImplementation(open);
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });

  it('removes a partially written artifact when its body ends early', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'issue-412-short-artifact-'));
    const destination = path.join(scratch, 'artifact.zip');
    const watchdog = createArtifactFileWatchdog(8);
    const source = new PassThrough();
    try {
      const staged = stageArtifactStreamToFile(source, 8, destination, watchdog.signal, '8', watchdog.progress);
      source.end(Buffer.from('abcd'));
      await expect(staged).rejects.toThrow(/size mismatch/);
      await expect(fs.stat(destination)).rejects.toHaveProperty('code', 'ENOENT');
    } finally {
      source.destroy();
      watchdog.dispose();
      await fs.rm(scratch, { recursive: true, force: true });
    }
  });
});
