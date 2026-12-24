import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebLLMService } from './web-llm-service';

describe('createRecoveryHandler mandatory teardown ordering', () => {
  afterEach(() => {
    vi.doUnmock('./model-readiness');
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('disposes and emits not-ready before a recovery import failure', async () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal('window', { dispatchEvent });
    const service = {
      getModelInfo: () => ({ modelId: 'm1' }),
      dispose: vi.fn(),
      initialize: vi.fn(),
    } as unknown as WebLLMService;

    vi.resetModules();
    vi.doMock('./model-readiness', () => {
      throw new Error('recovery import failed');
    });
    const { createRecoveryHandler } = await import('./webgpu-watchdog');
    const handler = createRecoveryHandler(service);
    await expect(handler('lost')).rejects.toThrow('WebGPU recovery failed');

    expect(service.dispose).toHaveBeenCalledTimes(1);
    const readinessEvent = dispatchEvent.mock.calls
      .map(([event]) => event)
      .find((event) => event.type === 'readiness-gate-checked');
    expect(readinessEvent?.detail.modelReady).toBe(false);
    expect(dispatchEvent.mock.calls.some(([event]) => event.type === 'webgpu-recovery-failed')).toBe(true);
  });
});
