import { afterEach, describe, expect, it, vi } from 'vitest';

describe('readiness-gate preferred-engine import races', () => {
  afterEach(() => {
    vi.doUnmock('./llm-factory');
    vi.doUnmock('./model-readiness');
    vi.resetModules();
  });

  it('ignores a preferred-engine import that resolves after reset', async () => {
    let releaseImport!: () => void;
    const importGate = new Promise<void>((resolve) => { releaseImport = resolve; });
    let markFactoryStarted!: () => void;
    const factoryStarted = new Promise<void>((resolve) => { markFactoryStarted = resolve; });
    const check = vi.fn();

    vi.doMock('./llm-factory', async () => {
      markFactoryStarted();
      await importGate;
      return { getPreferredBrowserEngine: () => 'wllama' };
    });
    vi.doMock('./model-readiness', () => ({
      ModelReadinessGate: vi.fn(function () { return { checkReadiness: check }; }),
    }));

    const fresh = await import('./readiness-gate');
    const checking = fresh.ensureReadinessGateChecked();
    await factoryStarted;
    fresh.resetReadinessCache();
    releaseImport();
    await expect(checking).resolves.toBeNull();
    expect(check).not.toHaveBeenCalled();
  });
});
