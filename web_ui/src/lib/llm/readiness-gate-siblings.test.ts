// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { ReadinessResult } from './model-readiness';

function makeReadinessResult(): ReadinessResult {
  return {
    ready: true,
    checks: {
      webgpu: false,
      modelCached: true,
      memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' },
    },
    failures: [],
    recommendations: [],
  };
}

describe('readiness-gate preferred-engine siblings', () => {
  it('shares one check after the first sibling allocates a generation', async () => {
    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((resolve) => { releaseFactory = resolve; });
    let markFactoryStarted!: () => void;
    const factoryStarted = new Promise<void>((resolve) => { markFactoryStarted = resolve; });
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((resolve) => { releaseCheck = resolve; });
    let markCheckStarted!: () => void;
    const checkStarted = new Promise<void>((resolve) => { markCheckStarted = resolve; });
    const result = makeReadinessResult();
    const check = vi.fn(() => {
      markCheckStarted();
      return checkGate.then(() => result);
    });
    const Gate = vi.fn(function () { return { checkReadiness: check }; });
    vi.resetModules();
    vi.doMock('./llm-factory', async () => {
      markFactoryStarted();
      await factoryGate;
      return { getPreferredBrowserEngine: () => 'wllama' };
    });
    vi.doMock('./model-readiness', () => ({ ModelReadinessGate: Gate }));
    try {
      const fresh = await import('./readiness-gate');
      const first = fresh.ensureReadinessGateChecked();
      await factoryStarted;
      releaseFactory();
      await checkStarted;
      // The first explicit check has allocated its generation. The next
      // sibling must join that check rather than returning null as stale.
      const second = fresh.ensureReadinessGateChecked();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(check).toHaveBeenCalledTimes(1);
      releaseCheck();
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toBe(result);
      expect(secondResult).toBe(result);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      releaseFactory();
      releaseCheck();
      vi.doUnmock('./llm-factory');
      vi.doUnmock('./model-readiness');
      vi.resetModules();
    }
  });
});
