import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dialog, ipcMain } from 'electron';
import { __resetElectronStub } from '../../test/electron-stub.js';
import { __resetLoggingForTests, activateDiagnosticsLogging, installLoggingConsoleWrapper } from '../../main/logging.js';
import { CONTRACT_ROUTES, runAskStream } from '../../main/backend/server.js';
import { StubEngine } from '../../main/backend/engine.js';

const tempDirs: string[] = [];
const originalConsole = { log: console.log, info: console.info, debug: console.debug, warn: console.warn, error: console.error };

afterEach(() => {
  __resetLoggingForTests();
  vi.restoreAllMocks();
  __resetElectronStub();
  console.log = originalConsole.log;
  console.info = originalConsole.info;
  console.debug = originalConsole.debug;
  console.warn = originalConsole.warn;
  console.error = originalConsole.error;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

describe('four scoped desktop hotfixes', () => {
  it('live-destination rejection compares Windows paths case-insensitively', async () => {
    const loggingSource = fs.readFileSync(fileURLToPath(new URL('../../main/logging.ts', import.meta.url)), 'utf8');
    expect(/path\.resolve\(live\)\.toLowerCase\(\)/.test(loggingSource)).toBe(true);
    expect(/dest\.toLowerCase\(\)/.test(loggingSource)).toBe(true);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minor-log-case-'));
    tempDirs.push(root);
    const profile = path.join(root, 'profile');
    fs.mkdirSync(profile);
    const storePath = path.join(profile, 'store.sqlite');
    installLoggingConsoleWrapper();
    activateDiagnosticsLogging({ userDataPath: path.join(root, 'userData'), storePath });
    const ipcHandle = ipcMain.handle as unknown as ReturnType<typeof vi.fn>;
    const call = ipcHandle.mock.calls.find(([channel]) => channel === 'desktop:diagnostics:export');
    expect(call).toBeDefined();
    const handler = call?.[1] as () => Promise<unknown>;
    const actual = path.join(root, 'userData', 'logs', 'main.log');
    const aliasCase = process.platform === 'win32'
      ? actual.replace(/\\/g, '/').replace(/[a-z]/gi, (letter) => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase())
      : actual.toUpperCase();
    (dialog.showSaveDialog as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ canceled: false, filePath: aliasCase });
    await expect(handler()).resolves.toEqual({ ok: false, error: 'live-destination' });
  });

  it('sanitizes the device-only GPU adapter name before reporting it', () => {
    const source = fs.readFileSync(fileURLToPath(new URL('../../main/backend/inference/gpu-probe-child.ts', import.meta.url)), 'utf8');
    const deviceOnly = source.slice(source.indexOf('async function runDeviceOnly'), source.indexOf('\n}', source.indexOf('async function runDeviceOnly')));
    expect(deviceOnly).toMatch(/names\.join\(', '\)\.replace\(\/\[\\x00-\\x1f\\x7f\]\/g, ''\)\.slice\(0, 200\)/);
    expect(deviceOnly).toMatch(/emit\(\{\s*ok:\s*true,\s*backend:\s*'vulkan',\s*device\s*\}\)/);
  });

  it('documents the exact number of contract routes', () => {
    const source = fs.readFileSync(fileURLToPath(new URL('../../main/backend/server.ts', import.meta.url)), 'utf8');
    const match = /The (\d+) contract operations/.exec(source);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(CONTRACT_ROUTES.size);
  });

  it('adds Cross-Origin-Resource-Policy to the SSE response', async () => {
    const res = { writeHead: vi.fn(), write: vi.fn(() => true), end: vi.fn(), on: vi.fn() };
    await runAskStream(res as unknown as import('node:http').ServerResponse, {
      ...new StubEngine(),
      query: async () => ({ answer: 'ok', sources: [], context_length: 0, inference_time: 0 }),
    } as never, 'question', {});
    const headers = res.writeHead.mock.calls[0]?.[1] as Record<string, string>;
    expect(headers['cross-origin-resource-policy']).toBe('cross-origin');
  });
});
