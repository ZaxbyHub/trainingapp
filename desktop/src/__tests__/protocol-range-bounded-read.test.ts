import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAppFileHandler } from '../../main/protocol.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop() as string, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function fixture(bytes: Buffer): { dir: string; handler: (request: Request) => Promise<Response> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'range-bounded-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'media.bin'), bytes);
  return { dir, handler: createAppFileHandler({ root: dir }) };
}

const request = (range?: string): Request => new Request('app://media.bin', {
  headers: range === undefined ? undefined : { range },
});

describe('app protocol reads only byte-range windows', () => {
  it('a 206 response reads only the selected window from a multi-megabyte file', async () => {
    const body = Buffer.alloc(4 * 1024 * 1024, 0x61);
    const { handler } = fixture(body);
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const response = await handler(request('bytes=100-199'));
    expect(response.status).toBe(206);
    const payload = new Uint8Array(await response.arrayBuffer());
    expect(payload).toHaveLength(100);
    expect(response.headers.get('content-range')).toBe(`bytes 100-199/${body.length}`);
    expect(payload.every((byte) => byte === 0x61)).toBe(true);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('reports only the bytes actually read when the file shrinks mid-request', async () => {
    const { dir, handler } = fixture(Buffer.from('0123456789'));
    const filePath = path.join(dir, 'media.bin');
    const originalOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const originalStat = handle.stat.bind(handle);
      vi.spyOn(handle, 'stat').mockImplementation(async () => {
        const stats = await originalStat();
        // Mutate after serveUnderRoot records the original total but before its read.
        fs.truncateSync(filePath, 5);
        return stats;
      });
      return handle;
    });

    const response = await handler(request('bytes=2-7'));
    const payload = new Uint8Array(await response.arrayBuffer());

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 2-4/5');
    expect(Array.from(payload)).toEqual([0x32, 0x33, 0x34]);
    expect(payload).not.toContain(0);
  });

  it.each([
    ['suffix range', 'bytes=-5', 206, 'bytes 5-9/10', '56789'],
    ['open-ended range', 'bytes=7-', 206, 'bytes 7-9/10', '789'],
    ['invalid range', 'bytes=20-30', 416, 'bytes */10', 'Range Not Satisfiable'],
  ])('%s is handled without changing its range semantics', async (_label, range, status, contentRange, body) => {
    const { handler } = fixture(Buffer.from('0123456789'));
    const response = await handler(request(range as string));
    expect(response.status).toBe(status);
    expect(response.headers.get('content-range')).toBe(contentRange);
    expect(await response.text()).toBe(body);
  });

  it('an empty file rejects a suffix range and serves an ordinary 200', async () => {
    const empty = fixture(Buffer.alloc(0));
    const ranged = await empty.handler(request('bytes=-1'));
    expect(ranged.status).toBe(416);
    expect(ranged.headers.get('content-range')).toBe('bytes */0');
    const ordinary = await empty.handler(request());
    expect(ordinary.status).toBe(200);
    expect((await ordinary.arrayBuffer()).byteLength).toBe(0);
  });

  it('an ordinary 200 returns the complete file', async () => {
    const { handler } = fixture(Buffer.from('whole file'));
    const response = await handler(request());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('whole file');
  });

  it('closes opened file handles after partial, invalid, and whole-file reads', async () => {
    const { handler } = fixture(Buffer.from('0123456789'));
    const originalOpen = fs.promises.open.bind(fs.promises);
    const handles: Array<FileHandle & { close: { mock: { calls: unknown[][] } } }> = [];
    const trackedOpen = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      const close = vi.spyOn(handle, 'close');
      handles.push(Object.assign(handle, { close }));
      return handle;
    });
    for (const range of ['bytes=1-2', 'bytes=20-30', undefined]) {
      const response = await handler(request(range));
      await response.arrayBuffer();
    }
    expect(trackedOpen).toHaveBeenCalledTimes(3);
    expect(handles).toHaveLength(3);
    for (const handle of handles) expect(handle.close.mock.calls).toHaveLength(1);
  });
});
