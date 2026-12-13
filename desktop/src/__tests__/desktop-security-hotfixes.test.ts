import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app, ipcMain, shell } from 'electron';
import { __resetElectronStub } from '../../test/electron-stub.js';
import * as protocol from '../../main/protocol.js';
import { createMainWindow, bootstrap } from '../../main/index.js';
import { pinnedLookupFor, resolveTarget, type DnsLookup } from '../../main/backend/net/guarded-request.js';
import { probeModelLoadOptions } from '../../main/backend/inference/gpu-probe-child.js';
import { CONTRACT_ROUTES, createBackendServer, runAskStream } from '../../main/backend/server.js';
import { StubEngine } from '../../main/backend/engine.js';
import { __resetLoggingForTests } from '../../main/logging.js';
import { __resetTransportSecurityForTests } from '../../main/security/index.js';

const source = (relative: string): string => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const originalArgv = process.argv;
let originalStartUrl: string | undefined;

beforeEach(() => {
  __resetElectronStub();
  __resetTransportSecurityForTests();
  process.argv = originalArgv.filter((arg) => arg !== '--dev');
  originalStartUrl = process.env.ELECTRON_START_URL;
  delete process.env.ELECTRON_START_URL;
});

afterEach(async () => {
  __resetLoggingForTests();
  app.emit('will-quit');
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.restoreAllMocks();
  __resetElectronStub();
  process.argv = originalArgv;
  if (originalStartUrl === undefined) delete process.env.ELECTRON_START_URL;
  else process.env.ELECTRON_START_URL = originalStartUrl;
});

describe('desktop security hotfixes', () => {
  it('checks and opens only normalized allowlisted external URLs', async () => {
    const url = 'https://github.com/ZaxbyHub/trainingapp/releases/%2e%2e/../../evil.example/path';
    bootstrap();
    const deadline = Date.now() + 5000;
    let handler: ((event: unknown, url: unknown) => Promise<unknown>) | undefined;
    while (handler === undefined && Date.now() < deadline) {
      const ipcHandle = ipcMain.handle as unknown as ReturnType<typeof vi.fn>;
      const call = ipcHandle.mock.calls.find(([channel]) => channel === 'desktop:updates:open-external');
      handler = call?.[1] as typeof handler;
      if (handler === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(handler).toBeDefined();
    const result = await handler?.(undefined, url);
    expect(result).toEqual({ ok: false, detail: 'url is outside the allowlisted update hosts' });
    expect(shell.openExternal).not.toHaveBeenCalled();

    const accepted = 'https://github.com/ZaxbyHub/trainingapp/releases/%2e%2e/2.0.0';
    const normalized = new URL(accepted).href;
    expect(normalized).toBe('https://github.com/ZaxbyHub/trainingapp/2.0.0');
    await expect(handler?.(undefined, accepted)).resolves.toEqual({ ok: true });
    expect(shell.openExternal).toHaveBeenCalledWith(normalized);
  });

  it('returns and pins every validated DNS answer, deriving family from the address', async () => {
    const answers = [
      { address: '::1', family: 4 as const },
      { address: '127.0.0.1', family: 6 as const },
    ];
    const lookup: DnsLookup = async () => answers;
    const target = await resolveTarget('localhost', lookup, { origin: 'http://localhost', model: 'm', apiKey: '' }, false);
    expect(target).toEqual({ addresses: [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }] });
    let callbackArgs: unknown[] = [];
    (pinnedLookupFor(target) as unknown as (...args: unknown[]) => void)('localhost', { all: true }, (...args: unknown[]) => {
      callbackArgs = args;
    });
    expect(callbackArgs).toEqual([null, target.addresses]);
    expect(source('../../main/backend/net/guarded-request.ts')).toContain('autoSelectFamily: true');
  });

  it('blocks decoded app://training routes in the main frame but allows app documents', () => {
    const win = createMainWindow();
    const webContentsOn = win.webContents.on as unknown as ReturnType<typeof vi.fn>;
    const listener = webContentsOn.mock.calls.find(([event]) => event === 'will-navigate')?.[1] as
      | ((event: { preventDefault: () => void }, url: string) => void)
      | undefined;
    expect(listener).toBeDefined();
    for (const url of [
      'app://training/demo-pack/index.html',
      'app://training%2fdemo-pack%2findex.html',
      'app://training%2Fdemo-pack%2Findex.html',
      'app://training%2fdemo-pack%2Findex.html',
      'app://training%ZZ/demo-pack/index.html',
    ]) {
      const event = { preventDefault: vi.fn() };
      listener?.(event, url);
      expect(event.preventDefault, url).toHaveBeenCalledTimes(1);
    }
    for (const url of ['app://index.html', 'app://assets/app.js']) {
      const event = { preventDefault: vi.fn() };
      listener?.(event, url);
      expect(event.preventDefault, url).not.toHaveBeenCalled();
    }
    expect(protocol.appRouteSegments('app://training%2fdemo-pack/index.html')).toEqual(['training', 'demo-pack', 'index.html']);
    expect(protocol.appRouteSegments('app://training%ZZ/demo-pack/index.html')).toBeNull();
  });

  it('shares route parsing between renderer and training loaders while preserving each loader validation', () => {
    const protocolSource = source('../../main/protocol.ts');
    expect(/export function appRouteSegments\(requestUrl: string\): string\[\] \| null/.test(protocolSource)).toBe(true);
    expect((protocolSource.match(/appRouteSegments\(/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(protocolSource.includes("segment.includes('\\\\') || segment.includes('\\0')")).toBe(true);
    expect(protocolSource.includes('PACK_ID_PATTERN.test(packId)')).toBe(true);
    expect(protocolSource.includes('VERSION_SEGMENT.test(versionDir)')).toBe(true);
  });

  it('keeps the four scoped minor hotfixes wired to their production paths', async () => {
    const logging = source('../../main/logging.ts');
    expect(logging).toContain('path.resolve(live).toLowerCase()');
    expect(logging).toContain('dest.toLowerCase()');

    const gpu = source('../../main/backend/inference/gpu-probe-child.ts');
    const deviceOnly = gpu.slice(gpu.indexOf('async function runDeviceOnly'), gpu.indexOf('\n}', gpu.indexOf('async function runDeviceOnly')));
    expect(deviceOnly).toMatch(/names\.join\(', '\)\.replace\(\/\[\\x00-\\x1f\\x7f\]\/g, ''\)\.slice\(0, 200\)/);
    expect(deviceOnly).toMatch(/emit\(\{\s*ok:\s*true,\s*backend:\s*'vulkan',\s*device\s*\}\)/);
    expect(probeModelLoadOptions('model.gguf').modelPath).toBe('model.gguf');

    const backend = source('../../main/backend/server.ts');
    expect(backend).toMatch(/The 20 contract operations/);
    expect(backend).toContain("'cross-origin-resource-policy': 'cross-origin'");
    const routeCount = /The (\d+) contract operations/.exec(backend);
    expect(Number(routeCount?.[1])).toBe(CONTRACT_ROUTES.size);
    const response = {
      writeHead: vi.fn(), write: vi.fn(() => true), end: vi.fn(), on: vi.fn(),
    } as unknown as import('node:http').ServerResponse;
    await runAskStream(response, {
      ...new StubEngine(),
      query: async () => ({ answer: 'ok', sources: [], context_length: 0, inference_time: 0 }),
    } as never, 'question', {});
    expect((response.writeHead as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toHaveProperty('cross-origin-resource-policy', 'cross-origin');

    const routes = createBackendServer({ guard: () => null, engine: new StubEngine() });
    expect(routes).toBeDefined();
  });
});
