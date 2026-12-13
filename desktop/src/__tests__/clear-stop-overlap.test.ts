import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { NodeBackendHost } from '../../main/backend/index.js';
import { StubEngine } from '../../main/backend/engine.js';
import * as audit from '../../main/backend/audit-outbox.js';
import * as sqlite from '../../main/backend/store/sqlite-store.js';

const token = 'clear-stop-fixture';

test.each([false, true])('stop drains a pending clear before restart (journal failure: %s)', { timeout: 30_000 }, async (failJournal) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trainingapp-clear-stop-'));
  const host = new NodeBackendHost({
    token, engine: new StubEngine(), storePath: path.join(root, 'store.sqlite'),
    storeBackupsDir: path.join(root, 'backups'), packsRoot: path.join(root, 'packs'),
    storeEmbeddingDims: 8, env: { TRAININGAPP_DESKTOP_EMBEDDER: 'hash' },
  });
  const open = sqlite.openStore;
  const stores: Array<{ handle: sqlite.StoreHandle; close: ReturnType<typeof vi.spyOn> }> = [];
  vi.spyOn(sqlite, 'openStore').mockImplementation((options) => {
    const handle = open(options);
    stores.push({ handle, close: vi.spyOn(handle, 'close') });
    return handle;
  });
  const journal = audit.journalDestructiveTransition;
  let release!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const call = (port: number, route: string, method: string, body?: FormData) =>
    fetch('http://127.0.0.1:' + port + route, {
      method, body, headers: { 'x-desktop-token': token }, signal: AbortSignal.timeout(10_000),
    });
  let clearing: Promise<number> | undefined;
  let stopping: Promise<void> | undefined;
  let restarting: ReturnType<typeof host.start> | undefined;
  try {
    const first = await host.start();
    const form = new FormData();
    form.append('file', new File(['Independent inventory code IVR-151. '.repeat(50)], 'owned.txt'));
    const ingest = await call(first.port, '/ingest/file', 'POST', form);
    expect(await ingest.json()).toMatchObject({ success: true, documents: 1 });
    vi.spyOn(audit, 'journalDestructiveTransition').mockImplementationOnce(async (...args) => {
      entered();
      await paused;
      if (failJournal) throw new Error('fixture journal failure');
      return journal(...args);
    });
    clearing = call(first.port, '/documents', 'DELETE').then(async (response) => {
      await response.text();
      return response.status;
    }, () => 0);
    await Promise.race([waiting, clearing.then(() => { throw new Error('Clear did not enter journal'); })]);
    stopping = host.stop();
    let restartedEarly = false;
    restarting = host.start().then((handle) => { restartedEarly = true; return handle; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(restartedEarly).toBe(false);
    expect(stores[0]?.close).not.toHaveBeenCalled();
    release();
    await stopping;
    const next = await restarting;
    expect(next).not.toBe(first);
    const expectedRetired = failJournal ? 1 : 2;
    expect(stores).toHaveLength(expectedRetired + 1);
    for (const old of stores.slice(0, expectedRetired)) expect(old.close).toHaveBeenCalledTimes(1);
    expect(stores.at(-1)?.close).not.toHaveBeenCalled();
    const listing = await call(next.port, '/documents', 'GET');
    expect(listing.status).toBe(200);
    expect((await listing.json()).total).toBe(failJournal ? 1 : 0);
    await clearing;
  } finally {
    release();
    await Promise.allSettled([clearing, stopping, restarting]);
    await host.stop();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('document listing reports unavailable while a failed clear is pending', { timeout: 20_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trainingapp-clear-listing-'));
  const host = new NodeBackendHost({
    token, engine: new StubEngine(), storePath: path.join(root, 'store.sqlite'),
    storeEmbeddingDims: 8, env: { TRAININGAPP_DESKTOP_EMBEDDER: 'hash' },
  });
  let release!: () => void;
  let entered!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  let clearing: Promise<number> | undefined;
  try {
    const { port } = await host.start();
    const base = 'http://127.0.0.1:' + port;
    const headers = { 'x-desktop-token': token };
    const form = new FormData();
    form.append('file', new File(['A document retained when the journal fails. '.repeat(20)], 'retained.txt'));
    const ingest = await fetch(base + '/ingest/file', { method: 'POST', headers, body: form, signal: AbortSignal.timeout(8_000) });
    expect(await ingest.json()).toMatchObject({ success: true, documents: 1 });
    vi.spyOn(audit, 'journalDestructiveTransition').mockImplementationOnce(async () => {
      entered();
      await paused;
      throw new Error('fixture journal failure');
    });
    clearing = fetch(base + '/documents', { method: 'DELETE', headers, signal: AbortSignal.timeout(8_000) })
      .then(async (response) => { await response.text(); return response.status; });
    await Promise.race([waiting, clearing.then(() => { throw new Error('clear did not enter journal'); })]);
    const during = await fetch(base + '/documents', { headers, signal: AbortSignal.timeout(8_000) });
    expect(during.status).toBe(503);
    await during.text();
    release();
    expect(await clearing).toBe(500);
    const restored = await fetch(base + '/documents', { headers, signal: AbortSignal.timeout(8_000) });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ total: 1 });
  } finally {
    release();
    await Promise.allSettled([clearing]);
    await host.stop();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('clear discards an upload admitted before its body finished', { timeout: 20_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trainingapp-clear-admission-'));
  const host = new NodeBackendHost({
    token, engine: new StubEngine(), storePath: path.join(root, 'store.sqlite'),
    storeEmbeddingDims: 8, env: { TRAININGAPP_DESKTOP_EMBEDDER: 'hash' },
  });
  let pending: http.ClientRequest | undefined;
  try {
    const { port } = await host.start();
    const body = Buffer.from(
      '--dispatch-boundary\r\nContent-Disposition: form-data; name="file"; filename="delayed.txt"\r\n' +
      'Content-Type: text/plain\r\n\r\n' +
      'The abandoned selection must not reappear after clear. '.repeat(25) +
      '\r\n--dispatch-boundary--\r\n',
    );
    const response = new Promise<number>((resolve, reject) => {
      pending = http.request({
        host: '127.0.0.1', port, path: '/ingest/file', method: 'POST',
        headers: {
          'x-desktop-token': token, 'content-type': 'multipart/form-data; boundary=dispatch-boundary',
          'content-length': body.length, expect: '100-continue',
        },
      }, (reply) => {
        reply.resume();
        reply.once('end', () => resolve(reply.statusCode ?? 0));
      });
      pending.once('error', reject);
      pending.setTimeout(10_000, () => pending?.destroy(new Error('Deferred upload timeout')));
    });
    const continued = new Promise<void>((resolve) => pending!.once('continue', resolve));
    pending!.flushHeaders();
    await Promise.race([continued, response.then(() => { throw new Error('Upload completed before clear'); })]);
    const base = 'http://127.0.0.1:' + port;
    const headers = { 'x-desktop-token': token };
    const clear = await fetch(base + '/documents', { method: 'DELETE', headers, signal: AbortSignal.timeout(8_000) });
    expect(clear.status, await clear.text()).toBe(200);
    pending!.end(body);
    expect(await response).toBe(503);
    const docs = await fetch(base + '/documents', { headers, signal: AbortSignal.timeout(8_000) });
    expect(await docs.json()).toMatchObject({ total: 0 });
  } finally {
    pending?.destroy();
    await host.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});
