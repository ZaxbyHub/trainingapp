import { Readable } from 'node:stream';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackendServer, listenOnRandomPort } from '../../main/backend/server.js';
import { StubEngine } from '../../main/backend/engine.js';
import { createLoopbackGuard } from '../../main/security/loopback-guard.js';

describe('PUT /settings does not fall through to gpu-test', () => {
  let server: Server | undefined;
  let keepAliveAgent: http.Agent | undefined;

  afterEach(async () => {
    keepAliveAgent?.destroy();
    keepAliveAgent = undefined;
    if (server !== undefined) await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  });

  async function putSettings(patch: Record<string, unknown>): Promise<{
    statusCodes: number[];
    socketDestroyed: boolean;
    responseDestroyed: boolean;
    gpuTest: ReturnType<typeof vi.fn>;
  }> {
    const socket = { destroyed: false };
    const req = new Readable({ read() {} }) as IncomingMessage;
    Object.assign(req, {
      method: 'PUT',
      url: '/settings',
      headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-desktop-token': 'settings-test-token' },
      complete: false,
    });
    Object.defineProperty(req, 'socket', { value: socket });
    const statusCodes: number[] = [];
    const responseDestroyed = vi.fn();
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead: vi.fn((status: number) => {
        statusCodes.push(status);
        return res;
      }),
      end: vi.fn(() => undefined),
      destroy: responseDestroyed,
    } as unknown as ServerResponse;
    const gpuTest = vi.fn(async () => ({ backend: 'cpu' as const, ok: false, reason: 'test' }));
    const liveServer = createBackendServer({
      guard: () => null,
      engine: new StubEngine(),
      gpuTest,
    });
    server = liveServer;
    const requestHandler = liveServer.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
    requestHandler(req, res);
    setImmediate(() => {
      req.push(JSON.stringify(patch));
      req.push(null);
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    return {
      statusCodes,
      socketDestroyed: socket.destroyed,
      responseDestroyed: responseDestroyed.mock.calls.length > 0,
      gpuTest,
    };
  }

  it.each([
    ['success', { rag_n_results: 5 }, 200],
    ['validation failure', { rag_n_results: 99 }, 422],
    ['reset', { reset: ['rag_n_results'] }, 200],
  ])('%s returns without invoking gpu-test or closing its keep-alive socket', async (_name, patch, status) => {
    const result = await putSettings(patch as Record<string, unknown>);
    expect(result.gpuTest).toHaveBeenCalledTimes(0);
    expect(result.statusCodes).toEqual([status]);
    expect(result.socketDestroyed).toBe(false);
    expect(result.responseDestroyed).toBe(false);
  });

  it('saves a preference, serves the immediate ask on the same connection, and probes GPU only on explicit action', async () => {
    const token = 'settings-ask-test-token';
    const engine = new StubEngine();
    const gpuTest = vi.fn(async () => ({ backend: 'vulkan' as const, ok: true, reason: 'explicit test', device: 'test-gpu' }));
    const liveServer = createBackendServer({
      guard: createLoopbackGuard({ token }),
      tokenHeaderName: 'X-Desktop-Token',
      engine,
      gpuTest,
    });
    server = liveServer;

    const requestSockets = new Set<Socket>();
    liveServer.on('request', (request) => requestSockets.add(request.socket));
    const port = await listenOnRandomPort(liveServer);
    keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    async function requestJson(method: string, path: string, payload?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
      const body = payload === undefined ? undefined : JSON.stringify(payload);
      return await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method,
            agent: keepAliveAgent,
            headers: {
              'X-Desktop-Token': token,
              ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            let bytes = 0;
            res.on('error', reject);
            res.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              if (bytes > 64 * 1024) {
                res.destroy(new Error('Test response exceeded 64 KiB'));
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              try {
                resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> });
              } catch (error) {
                reject(error);
              }
            });
          },
        );
        req.on('error', reject);
        req.setTimeout(2000, () => req.destroy(new Error('Loopback test request timed out')));
        if (body !== undefined) req.write(body);
        req.end();
      });
    }

    const saved = await requestJson('PUT', '/settings', { rag_temperature: 0.4 });
    expect(saved.status).toBe(200);
    expect(saved.body.temperature).toBe(0.4);
    expect(gpuTest).toHaveBeenCalledTimes(0);

    const asked = await requestJson('POST', '/ask', { question: 'immediate follow-up' });
    expect(asked.status).toBe(200);
    expect(asked.body.answer).toContain('This desktop backend');
    expect(gpuTest).toHaveBeenCalledTimes(0);
    expect(requestSockets.size, 'the preference save and immediate ask reuse one keep-alive socket').toBe(1);

    const explicitGpuTest = await requestJson('POST', '/settings/inference/gpu-test');
    expect(explicitGpuTest.status).toBe(200);
    expect(explicitGpuTest.body).toEqual({ backend: 'vulkan', ok: true, reason: 'explicit test', device: 'test-gpu' });
    expect(gpuTest).toHaveBeenCalledTimes(1);
    expect(requestSockets.size, 'the explicit GPU action also leaves the same connection usable').toBe(1);
  });
});
