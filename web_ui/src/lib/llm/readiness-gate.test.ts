/**
 * Tests for readiness-gate.ts — module-level cache and event dispatch.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReadinessResult } from './model-readiness';

// ---------------------------------------------------------------------------
// Mocks — must be declared before any dynamic import of the module under test.
// ---------------------------------------------------------------------------

const mockCheckReadiness = vi.fn<(modelId: string, deviceSuffix: string) => Promise<ReadinessResult>>();

vi.mock('./model-readiness', () => ({
  ModelReadinessGate: vi.fn(function () { return ({
    checkReadiness: mockCheckReadiness,
  }); }),
}));

vi.mock('./llm-factory', () => ({
  getPreferredBrowserEngine: vi.fn(() => 'wllama'),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeReadinessResult(overrides: Partial<ReadinessResult> = {}): ReadinessResult {
  return {
    ready: true,
    checks: {
      webgpu: false,
      modelCached: true,
      memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' },
    },
    failures: [],
    recommendations: [],
    ...overrides,
  };
}

async function waitForDeferred(pending: readonly unknown[], count: number): Promise<void> {
  await vi.waitFor(() => expect(pending).toHaveLength(count));
}

// ---------------------------------------------------------------------------
// Module under test — imported after mocks are hoisted.
// ---------------------------------------------------------------------------

import { getPreferredBrowserEngine } from './llm-factory';
import {
  getReadinessSnapshot,
  getReadinessResultSnapshot,
  getReadinessGateInstance,
  applyReadinessFromEvent,
  resetReadinessCache,
  ensureReadinessGateChecked,
  isReadinessCheckInFlight,
} from './readiness-gate';
import { READINESS_IN_FLIGHT_EVENT } from './readiness-events';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('readiness-gate', () => {
  const listeners: Array<[string, EventListener]> = [];

  function onWindowEvent(type: string, handler: EventListener): void {
    window.addEventListener(type, handler);
    listeners.push([type, handler]);
  }

  beforeEach(() => {
    resetReadinessCache();
    mockCheckReadiness.mockReset();
  });

  afterEach(() => {
    for (const [type, handler] of listeners) {
      window.removeEventListener(type, handler);
    }
    listeners.length = 0;
  });

  // -------------------------------------------------------------------------
  // getReadinessSnapshot — initial state
  // -------------------------------------------------------------------------

  describe('getReadinessSnapshot()', () => {
    it('returns false for both fields before any check has run', () => {
      const snap = getReadinessSnapshot();
      expect(snap.modelCached).toBe(false);
      expect(snap.webgpuAvailable).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // applyReadinessFromEvent — updates snapshot
  // -------------------------------------------------------------------------

  describe('applyReadinessFromEvent()', () => {
    it('updates modelCached from the result argument', () => {
      const result = makeReadinessResult({ checks: { webgpu: false, modelCached: true, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } } });
      applyReadinessFromEvent(result, false);
      expect(getReadinessSnapshot().modelCached).toBe(true);
    });

    it('updates webgpuAvailable from the hasWebGPU argument', () => {
      applyReadinessFromEvent(undefined, true);
      expect(getReadinessSnapshot().webgpuAvailable).toBe(true);
    });

    it('does not overwrite lastReadinessResult when result is undefined', () => {
      const result = makeReadinessResult({ checks: { webgpu: false, modelCached: true, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } } });
      applyReadinessFromEvent(result, false);
      // Second call with undefined should keep existing cached result
      applyReadinessFromEvent(undefined, false);
      expect(getReadinessSnapshot().modelCached).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // resetReadinessCache — clears all state
  // -------------------------------------------------------------------------

  describe('resetReadinessCache()', () => {
    it('resets snapshot to initial falsy state after values have been set', () => {
      const result = makeReadinessResult();
      applyReadinessFromEvent(result, true);
      expect(getReadinessSnapshot().modelCached).toBe(true);
      expect(getReadinessSnapshot().webgpuAvailable).toBe(true);

      resetReadinessCache();

      expect(getReadinessSnapshot().modelCached).toBe(false);
      expect(getReadinessSnapshot().webgpuAvailable).toBe(false);
    });

    it('resets the gate instance to null', async () => {
      const result = makeReadinessResult();
      mockCheckReadiness.mockResolvedValue(result);
      await ensureReadinessGateChecked('wllama');
      expect(getReadinessGateInstance()).not.toBeNull();

      resetReadinessCache();
      expect(getReadinessGateInstance()).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // getReadinessGateInstance — null before check, set after
  // -------------------------------------------------------------------------

  describe('getReadinessGateInstance()', () => {
    it('returns null before any check has been triggered', () => {
      expect(getReadinessGateInstance()).toBeNull();
    });

    it('returns the ModelReadinessGate instance after ensureReadinessGateChecked resolves', async () => {
      mockCheckReadiness.mockResolvedValue(makeReadinessResult());
      await ensureReadinessGateChecked('wllama');
      expect(getReadinessGateInstance()).not.toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // ensureReadinessGateChecked — wllama engine
  // -------------------------------------------------------------------------

  describe('ensureReadinessGateChecked() with wllama engine', () => {
    it('dispatches readiness-gate-checked with correct detail on success', async () => {
      const result = makeReadinessResult({ ready: true, checks: { webgpu: false, modelCached: true, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } } });
      mockCheckReadiness.mockResolvedValue(result);

      let capturedDetail: Record<string, unknown> | null = null;
      onWindowEvent('readiness-gate-checked', (e) => {
        capturedDetail = (e as CustomEvent).detail as Record<string, unknown>;
      });

      await ensureReadinessGateChecked('wllama');

      expect(capturedDetail).not.toBeNull();
      expect(capturedDetail!.engine).toBe('wllama');
      expect(capturedDetail!.result).toBe(result);
      expect(capturedDetail!.hasWebGPU).toBe(false);
    });

    it('sets modelReady = ready && modelCached for wllama', async () => {
      // ready=true, modelCached=true → modelReady should be true
      const result = makeReadinessResult({ ready: true, checks: { webgpu: false, modelCached: true, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } } });
      mockCheckReadiness.mockResolvedValue(result);

      let modelReady: unknown;
      onWindowEvent('readiness-gate-checked', (e) => {
        modelReady = (e as CustomEvent).detail.modelReady;
      });

      await ensureReadinessGateChecked('wllama');
      expect(modelReady).toBe(true);
    });

    it('sets modelReady = false when ready=false for wllama even if modelCached=true', async () => {
      const result = makeReadinessResult({ ready: false, checks: { webgpu: false, modelCached: true, memory: { availableBytes: 1_000_000_000, requiredBytes: 2_000_000_000, sufficient: false, tier: 'LOW' } } });
      mockCheckReadiness.mockResolvedValue(result);

      let modelReady: unknown;
      onWindowEvent('readiness-gate-checked', (e) => {
        modelReady = (e as CustomEvent).detail.modelReady;
      });

      await ensureReadinessGateChecked('wllama');
      expect(modelReady).toBe(false);
    });

    it('caches the result so a second call returns the same value without re-checking', async () => {
      const result = makeReadinessResult();
      mockCheckReadiness.mockResolvedValue(result);

      const first = await ensureReadinessGateChecked('wllama');
      const second = await ensureReadinessGateChecked('wllama');

      expect(mockCheckReadiness).toHaveBeenCalledTimes(1);
      expect(second).toBe(first);
    });
  });

  // -------------------------------------------------------------------------
  // ensureReadinessGateChecked — webllm engine modelReady logic
  // -------------------------------------------------------------------------

  describe('ensureReadinessGateChecked() with webllm engine', () => {
    it('sets modelReady = ready && modelCached for webllm', async () => {
      // ready=true, modelCached=true → modelReady should be true
      const result = makeReadinessResult({ ready: true, checks: { webgpu: true, modelCached: true, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } } });
      mockCheckReadiness.mockResolvedValue(result);

      let modelReady: unknown;
      onWindowEvent('readiness-gate-checked', (e) => {
        modelReady = (e as CustomEvent).detail.modelReady;
      });

      await ensureReadinessGateChecked('webllm');
      expect(modelReady).toBe(true);
    });

    it('sets modelReady = false when ready=false for webllm even if modelCached=true', async () => {
      // A previously-downloaded (cached) model whose WebGPU support has since
      // gone away (or whose memory is now insufficient) must not report
      // modelReady=true — the hard-requirement failure must be caught by the
      // model-blocked preflight overlay, not surfaced only at generate-time
      // (issue #21 F-WEBLLM-READINESS-GAP).
      const result = makeReadinessResult({ ready: false, checks: { webgpu: false, modelCached: true, memory: { availableBytes: 1_000_000_000, requiredBytes: 2_000_000_000, sufficient: false, tier: 'LOW' } } });
      mockCheckReadiness.mockResolvedValue(result);

      let modelReady: unknown;
      onWindowEvent('readiness-gate-checked', (e) => {
        modelReady = (e as CustomEvent).detail.modelReady;
      });

      await ensureReadinessGateChecked('webllm');
      expect(modelReady).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // ensureReadinessGateChecked — engine switch invalidates cache
  // -------------------------------------------------------------------------

  describe('ensureReadinessGateChecked() engine switch', () => {
    it('re-runs checkReadiness when the engine changes', async () => {
      const wllamaResult = makeReadinessResult();
      const webllmResult = makeReadinessResult({ checks: { webgpu: true, modelCached: false, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } } });
      mockCheckReadiness
        .mockResolvedValueOnce(wllamaResult)
        .mockResolvedValueOnce(webllmResult);

      const first = await ensureReadinessGateChecked('wllama');
      const second = await ensureReadinessGateChecked('webllm');

      expect(mockCheckReadiness).toHaveBeenCalledTimes(2);
      expect(first).toBe(wllamaResult);
      expect(second).toBe(webllmResult);
    });
  });

  // -------------------------------------------------------------------------
  // ensureReadinessGateChecked — concurrent deduplication
  // -------------------------------------------------------------------------

  describe('ensureReadinessGateChecked() concurrent calls', () => {
    /**
     * The in-flight deduplication guard keys on `readinessGateInitEngine`,
     * which is set the moment the promise is created (NOT after it resolves).
     * Concurrent same-engine callers therefore share one in-flight promise and
     * only one `checkReadiness` runs — no duplicate HEAD/adapter probes.
     * (issue #21 F7/F8)
     */
    it('deduplicates concurrent same-engine calls onto a single checkReadiness (issue #21 F7/F8)', async () => {
      const result = makeReadinessResult();
      // Make checkReadiness slow enough that concurrent callers arrive while
      // it is still in-flight.
      let resolveCheck: (v: ReturnType<typeof makeReadinessResult>) => void;
      mockCheckReadiness.mockImplementation(
        () => new Promise((r) => { resolveCheck = r; })
      );

      const first = ensureReadinessGateChecked('wllama');
      const second = ensureReadinessGateChecked('wllama');
      const third = ensureReadinessGateChecked('wllama');

      await vi.waitFor(() => expect(mockCheckReadiness).toHaveBeenCalledTimes(1));
      // All three should resolve to the SAME underlying result.
      resolveCheck!(result);
      const [r1, r2, r3] = await Promise.all([first, second, third]);

      expect(mockCheckReadiness).toHaveBeenCalledTimes(1);
      expect(r1).toBe(result);
      expect(r2).toBe(result);
      expect(r3).toBe(result);
    });

    it('returns the cached result on a sequential second call without re-checking', async () => {
      const result = makeReadinessResult();
      mockCheckReadiness.mockResolvedValue(result);

      const first = await ensureReadinessGateChecked('wllama');
      // Second call after first has fully resolved — must hit the cache path
      const second = await ensureReadinessGateChecked('wllama');

      expect(mockCheckReadiness).toHaveBeenCalledTimes(1);
      expect(second).toBe(first);
    });

    it("does not let an earlier in-flight check's cleanup clobber a later-arriving different-engine check's tracking (F-DEDUP)", async () => {
      // A (wllama) starts, then B (webllm) arrives before A resolves — the
      // dedup guard only compares against the CURRENT engine, so B overwrites
      // the module-level tracking to point at itself. When A later resolves,
      // A's `finally` block must NOT null the module vars (they now belong to
      // B), or a third caller C for webllm would bypass dedup and spawn a
      // duplicate checkReadiness call instead of sharing B's in-flight promise.
      const wllamaResult = makeReadinessResult({
        checks: { webgpu: false, modelCached: true, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } },
      });
      const webllmResult = makeReadinessResult({
        checks: { webgpu: true, modelCached: true, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } },
      });

      let resolveWllama!: (v: ReadinessResult) => void;
      let resolveWebllm!: (v: ReadinessResult) => void;
      mockCheckReadiness.mockImplementation((_modelId: string, engine: string) => {
        if (engine === 'wllama') {
          return new Promise<ReadinessResult>((r) => { resolveWllama = r; });
        }
        return new Promise<ReadinessResult>((r) => { resolveWebllm = r; });
      });

      // A: wllama check starts and is left in-flight.
      const a = ensureReadinessGateChecked('wllama');
      await vi.waitFor(() => expect(mockCheckReadiness).toHaveBeenCalledTimes(1));
      // B: webllm check arrives while A is still in-flight (different engine,
      // so the dedup guard doesn't match — B spawns its own check and takes
      // over the module-level tracking).
      const b = ensureReadinessGateChecked('webllm');

      await vi.waitFor(() => expect(mockCheckReadiness).toHaveBeenCalledTimes(2));
      // A resolves first.
      resolveWllama(wllamaResult);
      await a;

      // C: a third caller for webllm, arriving while B is still in-flight.
      const c = ensureReadinessGateChecked('webllm');

      resolveWebllm(webllmResult);
      const [bResult, cResult] = await Promise.all([b, c]);

      // Only 2 checkReadiness calls total: one for wllama (A), one for webllm
      // (B). C must dedupe onto B's in-flight promise rather than spawning a
      // third call. (Promise identity isn't asserted here: `ensureReadiness-
      // GateChecked` is itself an `async function`, so every call returns a
      // fresh wrapper promise even when it internally resolves via the same
      // shared in-flight promise — the call-count and resolved-value checks
      // are what actually prove dedup happened.)
      expect(mockCheckReadiness).toHaveBeenCalledTimes(2);
      expect(bResult).toBe(webllmResult);
      expect(cResult).toBe(webllmResult);
    });
  });

  // -------------------------------------------------------------------------
  // ensureReadinessGateChecked — error path
  // -------------------------------------------------------------------------

  describe('ensureReadinessGateChecked() error path', () => {
    it('returns null on checkReadiness failure', async () => {
      mockCheckReadiness.mockRejectedValue(new Error('WebGPU exploded'));
      const result = await ensureReadinessGateChecked('wllama');
      expect(result).toBeNull();
    });

    it('returns null when preferred-engine resolution throws', async () => {
      vi.mocked(getPreferredBrowserEngine).mockImplementationOnce(() => {
        throw new Error('preferred engine failed');
      });
      let errorDetail: Record<string, unknown> | null = null;
      onWindowEvent('readiness-gate-error', (e) => {
        errorDetail = (e as CustomEvent).detail as Record<string, unknown>;
      });

      await expect(ensureReadinessGateChecked()).resolves.toBeNull();
      expect((errorDetail as { message?: unknown } | null)?.message).toBe(
        'preferred engine failed',
      );
    });

    it('stale generation after gate construction is ignored', async () => {
      const result = makeReadinessResult();
      let resolveCheck!: (value: ReadinessResult) => void;
      mockCheckReadiness.mockImplementation(() => new Promise<ReadinessResult>((resolve) => {
        resolveCheck = resolve;
      }));
      const checking = ensureReadinessGateChecked('wllama');
      await vi.waitFor(() => expect(mockCheckReadiness).toHaveBeenCalledTimes(1));
      resetReadinessCache();
      resolveCheck(result);
      await expect(checking).resolves.toBe(result);
      expect(getReadinessResultSnapshot()).toBeNull();
    });

    it('dispatches readiness-gate-error with the error message', async () => {
      mockCheckReadiness.mockRejectedValue(new Error('adapter lost'));

      let errorDetail: Record<string, unknown> | null = null;
      onWindowEvent('readiness-gate-error', (e) => {
        errorDetail = (e as CustomEvent).detail as Record<string, unknown>;
      });

      await ensureReadinessGateChecked('wllama');
      expect(errorDetail).not.toBeNull();
      expect(errorDetail!.message).toBe('adapter lost');
    });

    it('dispatches a fallback readiness-gate-checked event with modelCached=false on error', async () => {
      mockCheckReadiness.mockRejectedValue(new Error('boom'));

      const checkedEvents: CustomEvent[] = [];
      onWindowEvent('readiness-gate-checked', (e) => {
        checkedEvents.push(e as CustomEvent);
      });

      await ensureReadinessGateChecked('wllama');

      expect(checkedEvents.length).toBeGreaterThan(0);
      const fallback = checkedEvents[checkedEvents.length - 1];
      expect(fallback.detail.result.checks.modelCached).toBe(false);
    });

    it('uses a generic message when the thrown value is not an Error instance', async () => {
      mockCheckReadiness.mockRejectedValue('string error');

      let errorDetail: Record<string, unknown> | null = null;
      onWindowEvent('readiness-gate-error', (e) => {
        errorDetail = (e as CustomEvent).detail as Record<string, unknown>;
      });

      await ensureReadinessGateChecked('wllama');
      expect(errorDetail!.message).toBe('Failed to check model readiness');
    });
  });

  // -------------------------------------------------------------------------
  // PR #151 review PRR-151-015: latest-request guard (no last-writer-wins)
  // -------------------------------------------------------------------------

  describe('ensureReadinessGateChecked() latest-request guard (PRR-151-015)', () => {
    /** Each checkReadiness call returns a promise the test settles by hand. */
    function deferredChecks() {
      const pending: Array<{ engine: string; resolve: (r: ReadinessResult) => void; reject: (e: unknown) => void }> = [];
      mockCheckReadiness.mockImplementation(
        (_modelId: string, engine: string) =>
          new Promise<ReadinessResult>((resolve, reject) => {
            pending.push({ engine, resolve, reject });
          })
      );
      return pending;
    }

    function recordChecked(): CustomEvent[] {
      const events: CustomEvent[] = [];
      onWindowEvent('readiness-gate-checked', (e) => events.push(e as CustomEvent));
      return events;
    }

    it('Retry: a pre-reset check resolving AFTER the post-reset check cannot overwrite the cache or re-dispatch', async () => {
      const pending = deferredChecks();
      const events = recordChecked();
      const stale = makeReadinessResult({ ready: false, failures: ['stale: missing weights'] });
      const fresh = makeReadinessResult({ ready: true, failures: [] });

      const before = ensureReadinessGateChecked('wllama'); // e.g. the [mode, engine] effect
      await waitForDeferred(pending, 1);
      resetReadinessCache(); // the gate's Retry
      const after = ensureReadinessGateChecked('wllama');
      await waitForDeferred(pending, 2); // the reset forced a NEW probe, not a dedupe

      pending[1].resolve(fresh);
      await after;
      pending[0].resolve(stale); // the older probe lands last
      await expect(before).resolves.toBe(stale); // its own caller still gets its result

      expect(getReadinessResultSnapshot()).toBe(fresh);
      expect(events.map((e) => e.detail.result)).toEqual([fresh]);
    });

    it('engine switch: an older wllama check resolving after the newer webllm check is ignored', async () => {
      const pending = deferredChecks();
      const events = recordChecked();
      const wllamaResult = makeReadinessResult({ failures: ['wllama: missing weights'], ready: false });
      const webllmResult = makeReadinessResult({ checks: { webgpu: true, modelCached: true, memory: { availableBytes: 8_000_000_000, requiredBytes: 2_000_000_000, sufficient: true, tier: 'HIGH' } } });

      const a = ensureReadinessGateChecked('wllama');
      await waitForDeferred(pending, 1);
      const b = ensureReadinessGateChecked('webllm');
      await waitForDeferred(pending, 2);
      pending[1].resolve(webllmResult);
      await b;
      pending[0].resolve(wllamaResult);
      await a;

      expect(getReadinessResultSnapshot()).toBe(webllmResult);
      expect(events.map((e) => e.detail.engine)).toEqual(['webllm']);
      // The cache is keyed to the latest engine: a webllm call is a cache hit.
      await expect(ensureReadinessGateChecked('webllm')).resolves.toBe(webllmResult);
      expect(mockCheckReadiness).toHaveBeenCalledTimes(2);
    });

    it('a superseded check that REJECTS dispatches neither the error nor the fallback event', async () => {
      const pending = deferredChecks();
      const events = recordChecked();
      const errors: CustomEvent[] = [];
      onWindowEvent('readiness-gate-error', (e) => errors.push(e as CustomEvent));
      const fresh = makeReadinessResult();

      const before = ensureReadinessGateChecked('wllama');
      await waitForDeferred(pending, 1);
      resetReadinessCache();
      const after = ensureReadinessGateChecked('wllama');
      await waitForDeferred(pending, 2);
      pending[1].resolve(fresh);
      await after;
      pending[0].reject(new Error('stale probe failed'));
      await expect(before).resolves.toBeNull();

      expect(errors).toHaveLength(0);
      expect(events.map((e) => e.detail.result)).toEqual([fresh]);
      expect(getReadinessResultSnapshot()).toBe(fresh);
    });

    it('a check in flight across a bare reset leaves the reset state alone', async () => {
      const pending = deferredChecks();
      const events = recordChecked();
      const p = ensureReadinessGateChecked('wllama');
      await waitForDeferred(pending, 1);
      resetReadinessCache();
      pending[0].resolve(makeReadinessResult());
      await p;
      expect(getReadinessResultSnapshot()).toBeNull();
      expect(events).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // PR #151 final review LOW-3: in-flight signal for the gate's Retry busy state
  // -------------------------------------------------------------------------

  describe('isReadinessCheckInFlight() + READINESS_IN_FLIGHT_EVENT (LOW-3)', () => {
    function deferredChecks() {
      const pending: Array<{ resolve: (r: ReadinessResult) => void; reject: (e: unknown) => void }> = [];
      mockCheckReadiness.mockImplementation(
        () =>
          new Promise<ReadinessResult>((resolve, reject) => {
            pending.push({ resolve, reject });
          })
      );
      return pending;
    }

    function recordInFlight(): boolean[] {
      const seen: boolean[] = [];
      onWindowEvent(READINESS_IN_FLIGHT_EVENT, (e) => seen.push((e as CustomEvent<{ inFlight: boolean }>).detail.inFlight));
      return seen;
    }

    it('is false with no check, true while one runs, false (and announced) once it settles', async () => {
      const pending = deferredChecks();
      const seen = recordInFlight();
      expect(isReadinessCheckInFlight()).toBe(false);
      const p = ensureReadinessGateChecked('wllama');
      expect(isReadinessCheckInFlight()).toBe(true);
      expect(seen).toEqual([true]);
      await waitForDeferred(pending, 1);
      pending[0].resolve(makeReadinessResult());
      await p;
      expect(isReadinessCheckInFlight()).toBe(false);
      expect(seen).toEqual([true, false]);
    });

    it('a superseded check (Retry, then a watchdog/Settings reset + re-check) settling first does NOT announce "not in flight"', async () => {
      const pending = deferredChecks();
      const seen = recordInFlight();
      resetReadinessCache();
      const retry = ensureReadinessGateChecked('wllama'); // the gate's Retry
      await waitForDeferred(pending, 1);
      resetReadinessCache(); // e.g. the WebGPU watchdog
      const newer = ensureReadinessGateChecked('wllama');
      expect(seen).toEqual([true, true]); // the reset between them announces nothing

      await waitForDeferred(pending, 2);
      pending[0].resolve(makeReadinessResult());
      await retry; // the Retry's own check is done...
      expect(isReadinessCheckInFlight()).toBe(true); // ...but the newest is not
      expect(seen).toEqual([true, true]);

      pending[1].resolve(makeReadinessResult());
      await newer;
      expect(isReadinessCheckInFlight()).toBe(false);
      expect(seen).toEqual([true, true, false]);
    });

    it('after a BARE reset the superseded check announces "not in flight" when it settles (never stuck busy); a rejecting one too', async () => {
      const pending = deferredChecks();
      const seen = recordInFlight();
      const p = ensureReadinessGateChecked('wllama');
      await waitForDeferred(pending, 1);
      resetReadinessCache();
      expect(isReadinessCheckInFlight()).toBe(false);
      pending[0].reject(new Error('probe failed'));
      await p;
      expect(seen).toEqual([true, false]);
    });
  });
});
