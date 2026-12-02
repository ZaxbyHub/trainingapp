import { Readable } from 'node:stream';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackendServer } from '../../main/backend/server.js';
import { StubEngine } from '../../main/backend/engine.js';

describe('PUT /settings does not fall through to gpu-test', () => {
  let server: Server | undefined;

  afterEach(async () => {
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
});
