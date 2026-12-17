// Backend host selector — THE import seam for B4-B9 (issue #61).
//
// `createBackendHost(config)` returns ONE of two implementations behind the
// SAME BackendHost interface, chosen only by the resolved backend.mode:
//   - "node" (default per ADR-0003): the guarded listener
//     serves the frozen contract from the local StubEngine.
//   - "sidecar": the SAME guarded listener fronts a transparent proxy to a
//     spawned backend child managed by SidecarManager.
// ADR-0003 settled the default; flipping it remains a one-line change in types.ts.
//
// Electron-free: safe to import from the headless dev-server entry and CI.
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLoopbackGuard } from '../security/loopback-guard.js';
import { DEFAULT_ALLOWED_ORIGINS, DEV_ORIGINS_ENV } from '../security/defaults.js';
import { resolveNodeEngine } from './inference/llama-engine.js';
import { SidecarManager } from './sidecar-manager.js';
import { commitSettingsChange, createBackendServer, listenOnRandomPort, settingsCommitMutexFor } from './server.js';
import { closeStore, openStore, type StoreHandle } from './store/sqlite-store.js';
import { checkStoreIntegrity, recoverStore } from './store/recovery.js';
import { createBackup } from './store/backup.js';
import { StoreDocumentSurface } from './store/document-surface.js';
import { PackManager } from './store/pack-manager.js';
import { createPackSurface } from './packs/surface.js';
import { resolvePacksSecurity } from './packs/pack-extract.js';
import { loadSettingsSnapshot, saveSettingsSnapshot, settingsPathFor } from './settings-store.js';
import {
  readGpuProbeVerdict,
  resetGpuVerdictLifecycle,
  runGpuDeviceQuery,
  runGpuProbe,
  setActiveGpuVerdict,
  terminateProbeChild,
  writeGpuProbeVerdict,
  type GpuProbeVerdict,
  type GpuVerdictGate,
} from './inference/gpu-probe.js';
import { terminateXlsxWorkers } from './ingest/xlsx-worker.js';
import { terminatePackWorkers } from './packs/pack-worker.js';
import { terminateDocWorkers } from './ingest/doc-worker.js';
import { loadExternalSnapshot, replayExternalSnapshot, saveExternalSnapshot } from './external-store.js';
import { OnnxEmbedder, resolveEmbedder, type EmbeddingSurface } from './ingest/embedder.js';
import { resolveIngestConfig, resolveIngestLimits } from './ingest/config.js';
import { createRetrievalSurface, type RetrievalSurface } from './retrieval/hybrid.js';
import { resolveRetrievalConfig } from './retrieval/config.js';
import { assembleLearnResults } from './learn.js';
import {
  resolveRerankerModelDir,
  ResumableReranker,
  WorkerEmbedder,
  WorkerReranker,
  type RerankerSurface,
  type WorkerMemoryReport,
} from './retrieval/reranker.js';
import {
  createPressureMonitor,
  envOverrideInForce,
  resolveConcurrencyConfig,
  resolveMemoryConfig,
  resolveWorkerPoolConfig,
  type MemoryComponent,
  type PressureMonitor,
} from './memory/budget.js';
import { createMemoryTelemetry, type MemoryTelemetry } from './memory/telemetry.js';
import { ConcurrencyScheduler } from './memory/scheduler.js';
import { IdleUnloadController } from './memory/idle-unload.js';
import {
  resolveBackendMode,
  type BackendHandle,
  type BackendHost,
  type BackendHostConfig,
  type BackendMode,
  type EngineSurface,
} from './types.js';

export type { BackendHandle, BackendHost, BackendHostConfig, BackendMode };
export { resolveBackendMode, resolveNodeEngine };

/**
 * Reserve a free loopback port for a child process: bind port 0, read the
 * assigned port, close. The brief bind-close race is acceptable here because
 * the port is handed to a child we spawn immediately (documented in
 * docs/security/desktop.md).
 */
function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address !== null && typeof address !== 'string' ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('could not reserve a free loopback port'));
      });
    });
  });
}

/**
 * Node-mode host: guarded listener + the B4 real inference engine
 * (resolveNodeEngine: LlamaEngine by default; the B3 StubEngine survives only
 * as the explicit TRAININGAPP_DESKTOP_ENGINE=stub dev/CI fixture).
 */
export class NodeBackendHost implements BackendHost {
  readonly mode: BackendMode = 'node';
  private server: ReturnType<typeof createBackendServer> | null = null;
  private handle: BackendHandle | null = null;
  private store: StoreHandle | null = null;
  private surface: StoreDocumentSurface | null = null;
  private retrieval: RetrievalSurface | null = null;
  /** C3 (#70): pack lifecycle, constructed on start (instance field — the b3
   * duck-type pin reserves host prototypes for start/stop only). */
  private packManager: PackManager | null = null;
  /**
   * issue #155: the GPU probe verdict the host owns. The engine reads it
   * through a SYNC seam (resolveNodeEngine's `gpuVerdict`), because the probe
   * itself is async and runs out of process; this field is the writable holder
   * the async probe fills. Null means "never probed", which the engine resolves
   * to CPU - an unprobed host behaves exactly as it did before issue #155.
   */
  private gpuVerdict: GpuProbeVerdict | null = null;
  /** issue #155: profile dir the gpu-probe.json sidecar lives in, or null when
   *  the host runs without a store (CI stub) - then the probe still runs but
   *  nothing is persisted. */
  private gpuProbeDir: string | null = null;

  /** Issue #133: named reason the pack lifecycle is down ('ok' when live);
   *  surfaced to the wizard via getPackLifecycleStatus → packs.unavailableReason. */
  private packLifecycleStatus = 'no-store-path';
  private reranker: RerankerSurface | null = null;
  /** The embedder resolved for ingest — B7 reuses the SAME instance for query embedding. */
  private embedder: EmbeddingSurface | null = null;
  // ---- B8 memory/concurrency governance (issue #66). All new members are
  // INSTANCE FIELDS, deliberately never prototype methods: the b3 duck-type
  // pin requires both host prototypes to expose exactly start/stop.
  private scheduler: ConcurrencyScheduler | null = null;
  private telemetry: MemoryTelemetry | null = null;
  private monitor: PressureMonitor | null = null;
  private idle: IdleUnloadController | null = null;
  private resumable: ResumableReranker | null = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * issue #229 (b): the sampler's lifecycle identity. `memoryTick` captures it
   * at entry and re-validates it after its await, so a tick suspended across
   * `stop()` performs no post-teardown write. `stop()` bumps it in its
   * synchronous teardown block.
   */
  private memoryTickGeneration = 0;
  /** issue #229 (b): excludes overlapping sampler ticks (a skip, never an await). */
  private memoryTickInflight = false;
  private workerMemory: WorkerMemoryReport | null = null;
  private embedsViaWorker = false;
  private rssBaselineBytes = 0;
  private downgradeLatched = false;
  private recoveryEmitted = false;
  /** issue #232 (c): wedged-sampler staleness observability (frozen check C6/AC6). */
  private memoryTickStartedAt = 0;
  private samplerStaleEmitted = false;
  private memoryTelemetryIntervalMs = 0;

  /** Per-component RSS provider for the telemetry snapshot (bytes). */
  private rssFor = (component: MemoryComponent): number => {
    if (component === 'chromium') return process.memoryUsage().rss;
    if (component === 'llm') {
      // Baseline-relative increment: dominated by the resident llama model
      // (native heap inside the main process; attribution documented in
      // docs/adr/0008-memory-budget.md).
      return Math.max(0, process.memoryUsage().rss - this.rssBaselineBytes);
    }
    if (component === 'rerankerSession') {
      return this.workerMemory === null ? 0 : this.workerMemory.external + this.workerMemory.arrayBuffers;
    }
    if (component === 'embeddingSession') {
      // The embed session shares the SAME single ORT thread when ingest
      // embeddings are worker-proxied (B7 WorkerEmbedder); 0 otherwise
      // (hash embedder or main-thread fixture — nothing measurable to own).
      return this.embedsViaWorker && this.workerMemory !== null
        ? this.workerMemory.external + this.workerMemory.arrayBuffers
        : 0;
    }
    if (component === 'sqlite') {
      const store = this.store;
      if (store === null) return 0;
      const db = store.db as unknown as { memoryUsed?: () => number };
      return typeof db.memoryUsed === 'function' ? db.memoryUsed() : 0;
    }
    return 0;
  };

  /** One sampler tick: refresh worker memory, sample, observe, decide. */
  private memoryTick = async (): Promise<void> => {
    // Exclude overlapping ticks rather than letting them interleave (issue
    // #229 (b), AC4). This is a SKIP, not an await: no deadlock, but a
    // permanently hung reportMemory() holds the flag and the sampler stays
    // idle. That is strictly better than the base behavior (a pile of
    // overlapping hung ticks) and satisfies AC4's "excluded or ordered";
    // converting this into an await would wedge stop() on teardown.
    if (this.memoryTickInflight) {
      // issue #232 (c): the exclusion is right, but the blackout must be
      // OBSERVABLE. Once the in-flight tick is older than one full telemetry
      // interval, emit a one-latched sampler-stale event; the next tick that
      // is admitted (i.e. the wedged one finally settled, or teardown/start
      // recycled the sampler) unlatches it. Frozen check C6 pins the event.
      if (
        this.memoryTelemetryIntervalMs > 0 &&
        this.samplerStaleEmitted === false &&
        this.memoryTickStartedAt > 0 &&
        Date.now() - this.memoryTickStartedAt >= this.memoryTelemetryIntervalMs
      ) {
        this.samplerStaleEmitted = true;
        this.config.onMemoryEvent?.({
          type: 'sampler-stale',
          detail:
            'memory sampler tick has not settled for over one telemetry interval; workerMemory and pressure observation are frozen',
        });
      }
      return;
    }
    this.memoryTickInflight = true;
    this.memoryTickStartedAt = Date.now();
    this.samplerStaleEmitted = false;
    // Bumped by stop(); captured BEFORE the await below so a tick suspended
    // across teardown can see that it is no longer wanted.
    const generation = this.memoryTickGeneration;
    try {
      const monitor = this.monitor;
      const scheduler = this.scheduler;
      if (monitor === null || scheduler === null) return;
      // Await into a local FIRST, then re-validate the generation, then assign
      // — the write must not land after stop() has torn the host down
      // (issue #229 (b), AC3).
      const reported =
        this.resumable !== null ? await this.resumable.reportMemory() : null;
      if (generation !== this.memoryTickGeneration) return;
      this.workerMemory = reported;
      const snapshot = this.telemetry?.sample() ?? null;
    monitor.observe(os.freemem(), Date.now());
    const status = monitor.evaluate();
    const engineOverride = this.engine as { setProfileOverride?: (profile: 'quality' | 'fast' | null) => void };
    if (status.downgraded && !this.downgradeLatched) {
      this.downgradeLatched = true;
      engineOverride.setProfileOverride?.('fast');
      const freeMemMb = snapshot?.systemFreeMb ?? 0;
      console.error(
        `[trainingapp-backend] memory pressure: free RAM ${freeMemMb.toFixed(0)} MB sustained below threshold; downgrading inference profile to fast`,
      );
      this.config.onMemoryEvent?.({
        type: 'downgrade',
        effectiveProfile: 'fast',
        freeMemMb,
        detail: 'sustained free-RAM pressure below memory.pressureThresholdGb',
      });
    }
    if (status.recoveryEligible && !this.recoveryEmitted) {
      this.recoveryEmitted = true;
      this.config.onMemoryEvent?.({
        type: 'recovery-eligible',
        detail: 'free RAM recovered above the threshold for the sustained recovery window',
      });
    }
    // AC3 (issue #66): the ONLY upgrade path — the override clears when the
    // recovery is eligible AND no generation is running or queued (checked
    // between generations; bounded staleness = one telemetry interval).
    if (
      this.downgradeLatched &&
      status.recoveryEligible &&
      scheduler.generationInFlight === false &&
      scheduler.queueDepth === 0 &&
      scheduler.activeGenerations === 0
    ) {
      this.downgradeLatched = false;
      this.recoveryEmitted = false;
      engineOverride.setProfileOverride?.(null);
      // Acknowledge the upgrade on the monitor: without this the never-reset
      // `downgraded` latch re-latched 'fast' on the very next tick (fast/
      // quality oscillation + event spam; PR-review finding PRR-F1, pinned by
      // b8-host-loop.test.ts).
      monitor.resetAfterUpgrade();
      this.config.onMemoryEvent?.({
        type: 'telemetry',
        effectiveProfile: 'quality',
        detail: 'profile override cleared between generations (recovery sustained)',
      });
    }
    } finally {
      // Generation-bound release (issue #229 (b)): a tick superseded by a
      // stop()->start() cycle must NOT clear the exclusion a NEW generation's
      // tick holds. stop() force-clears the flag at teardown, so an
      // unconditional release here would let the stale tick re-admit a
      // concurrent tick on the live generation.
      if (generation === this.memoryTickGeneration) {
        this.memoryTickInflight = false;
        // issue #232 (c): a SETTLED tick proves the sampler recovered —
        // unlatch the staleness signal here (not only at the next
        // admission), so samplerStaleMs returns to 0 and a later wedge can
        // re-emit instead of staying silenced by the old latch.
        this.samplerStaleEmitted = false;
      }
    }
  };

  /**
   * issue #155: run the GPU probe and adopt its verdict. Own property BY DESIGN
   * (the b3 duck-type pin requires both host prototypes to expose exactly
   * start/stop - node-only capabilities must stay off the prototype).
   *
   * Never throws: runGpuProbe resolves a CPU verdict for every failure mode,
   * and this wrapper additionally swallows anything unexpected so a probe
   * problem can never take host start with it.
   */
  /**
   * issue #155: the probe child currently running, so `stop()` can guarantee
   * none outlives the backend host. `runGpuProbe` owns its own deadline, but a
   * probe can legitimately be in flight when the app quits.
   */
  private readonly probeChildren = new Set<{ kill: (signal?: NodeJS.Signals) => unknown }>();
  /**
   * PER-CHILD, not a host-global latch. A single boolean was consumed by
   * whichever probe settled first, so with two probes in flight at shutdown the
   * second one adopted and persisted a SIGTERM kill verdict anyway. Each killed
   * child is recorded here and its own probe reads only its own entry.
   */
  private readonly abandonedChildren = new Set<{ kill: (signal?: NodeJS.Signals) => unknown }>();

  /**
   * The probe runner, injectable so a test can drive the REAL startGpuProbe
   * logic (child registration, abandonment, settle pruning) with a child it
   * controls. Replacing `startGpuProbe` itself would bypass exactly the logic
   * under test - which is how the first version of the shutdown test ended up
   * unable to fail.
   */
  private probeRun: typeof runGpuProbe = runGpuProbe;

  /**
   * Issue #246 (AC4): the device-query runner, injectable for the same reason
   * `probeRun` is — replacing the boot-admission logic itself would bypass
   * exactly the fencing under test; tests drive the real flight with a
   * controlled adapter answer.
   */
  private deviceQueryRun: typeof runGpuDeviceQuery = runGpuDeviceQuery;

  /**
   * Issue #246 (rev-3 critic R3-1/R3-2): lifecycle epochs and flight state.
   * `stoppedAt` is stamped at the TOP of stop() and fences every flight side
   * effect; `verdictSeq` is the adoption latest-wins counter; the boot flight
   * and gpuTest whole-operation memos serialize the two host-side orderings.
   */
  private stoppedAt: number | null = null;
  private verdictSeq = 0;
  private bootAdmissionFlight: Promise<void> | null = null;
  private gpuTestFlight: Promise<GpuProbeVerdict> | null = null;
  /** Issue #246 (AC4): the gate object THIS lifecycle's boot flight resolves. */
  private bootGate: GpuVerdictGate | null = null;

  /**
   * Issue #246 (AC4/AC5): the SINGLE guarded verdict publisher. Every host
   * adoption flows through here — stopped-fenced (a stop during validation
   * adopts nothing) and latest-wins (a flight whose `seqAtStart` no longer
   * matches was overtaken by a newer adoption and defers to it). `adoptGpuVerdict`
   * stays as the raw adopter for direct/legacy callers; flights never call it.
   */
  private publishVerdict = (verdict: GpuProbeVerdict, seqAtStart?: number): boolean => {
    if (this.stoppedAt !== null) return false;
    if (seqAtStart !== undefined && this.verdictSeq !== seqAtStart) return false;
    this.verdictSeq += 1;
    this.adoptGpuVerdict(verdict);
    return true;
  };

  startGpuProbe = async (verdictSeqAtStart?: number): Promise<GpuProbeVerdict> => {
    // Per-probe state. `abandonedByHost` is captured INSIDE onSettled, which
    // runs before the reset - reading this flag after the await was the round-3
    // defect: onSettled reset it first, so the post-await check could never see
    // it true and the host adopted and persisted its own kill verdict.
    let child: { kill: (signal?: NodeJS.Signals) => unknown } | null = null;
    let abandonedByHost = false;
    try {
      const modelPath = this.probeModelPath();
      // A verdict produced WITHOUT running a probe is not evidence about this
      // machine. On a genuine first run the host starts before models are staged
      // (wizard/download come later), so this branch fires on exactly the
      // scenario issue #155 names - and persisting it would pin a perfectly
      // capable GPU to CPU forever, because a stored verdict skips the next
      // boot's probe.
      //
      // It is returned to the caller (the boot sequence and the /gpu-test
      // route), held in `this.gpuVerdict` for this session, and is deliberately
      // NOT written and NOT published to the shared holder the engine reads -
      // so it neither reaches the sidecar nor arms the boot-skip gate.
      const probed = modelPath !== null;
      const verdict =
        modelPath === null
          ? { backend: 'cpu' as const, ok: false, reason: 'GPU probe has not run yet: no probe model is staged.', device: null }
          : await this.probeRun({
              args: [modelPath],
              // A SET, not a single field: two probes can overlap (the boot
              // probe and a /gpu-test), and a single field was clobbered when
              // the first finished - leaving the second's live child unreapable.
              onChild: (spawned) => {
                child = spawned;
                this.probeChildren.add(spawned);
              },
              onSettled: () => {
                // Decide for THIS child, then prune. The abandonment record is
                // keyed by the child itself, so overlapping probes cannot
                // consume each other's flag.
                abandonedByHost = child !== null && this.abandonedChildren.has(child);
                if (child !== null) {
                  this.probeChildren.delete(child);
                  this.abandonedChildren.delete(child);
                }
              },
            });
      if (abandonedByHost) {
        // Our own shutdown killed this probe. The verdict describes the kill,
        // not the machine, so it is returned but never adopted or persisted.
        return verdict;
      }
      if (!probed) {
        // Session-scoped only. Deliberately NOT adoptGpuVerdict: that writes the
        // sidecar, and a written verdict suppresses the next boot's probe.
        this.gpuVerdict = verdict;
        return verdict;
      }
      this.publishVerdict(verdict, verdictSeqAtStart);
      return verdict;
    } catch (err) {
      const verdict: GpuProbeVerdict = {
        backend: 'cpu',
        ok: false,
        reason: `GPU probe failed unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
        device: null,
      };
      this.publishVerdict(verdict, verdictSeqAtStart);
      return verdict;
    }
  };

  /**
   * Issue #246 (AC4): the boot-admission flight — the single ordering
   * authority for verdict validation at start. Validates any stored verdict
   * against the CURRENT adapter (a bounded, out-of-process, no-model device
   * query) BEFORE anything is published, warmed, or constructed: the module
   * gate (armed by resetGpuVerdictLifecycle at start) holds every load until
   * this flight resolves. Unknown adapter (the native stack cannot answer)
   * fails OPEN to the stored record; a HOST-KILLED query adopts nothing
   * (stop owns the lifecycle); a device mismatch resets the holder and runs
   * the full probe. The gate captured at start resolves on EVERY terminal
   * path — no waiter ever blocks on an abandoned flight.
   */
  private runBootAdmission = async (gate: GpuVerdictGate): Promise<void> => {
    const seqAtStart = this.verdictSeq;
    const stoppedEpoch = this.stoppedAt;
    try {
      const stored = this.gpuProbeDir !== null ? readGpuProbeVerdict(this.gpuProbeDir) : null;
      if (stored === null) {
        await this.startGpuProbe(seqAtStart);
        return;
      }
      let child: { kill: (signal?: NodeJS.Signals) => unknown } | null = null;
      const current = await this.deviceQueryRun({
        abandonedChildren: this.abandonedChildren,
        onChild: (spawned) => {
          child = spawned;
          this.probeChildren.add(spawned);
        },
        onSettled: () => {
          if (child !== null) {
            this.probeChildren.delete(child);
            this.abandonedChildren.delete(child);
          }
        },
      });
      // Fence AFTER the await: a stop (or a naturally-completed result racing
      // one) must not adopt or spawn a full probe post-teardown.
      if (this.stoppedAt !== stoppedEpoch || current.status === 'cancelled') return;
      if (current.status === 'unknown') {
        // Fail-open: the comparison only rejects on positive mismatch.
        this.publishVerdict(stored, seqAtStart);
        return;
      }
      if (stored.device !== null && stored.device === current.device) {
        this.publishVerdict(stored, seqAtStart);
        return;
      }
      // Stale: the record describes a different adapter. Reset every trace and
      // let the full probe re-establish the truth.
      this.gpuVerdict = null;
      setActiveGpuVerdict(null);
      if (this.stoppedAt !== stoppedEpoch) return;
      await this.startGpuProbe(seqAtStart);
    } catch {
      // Never throws to start(): an unvalidated boot leaves the verdict null
      // (never-probed semantics) and the gate still resolves below.
    } finally {
      gate.resolve();
    }
  };

  /**
   * Issue #246 (AC5): the on-demand GPU test — a coordinated whole-operation
   * flight exposed as an OWN PROPERTY (the b3 duck-type pin idiom) so tests
   * and callers drive the host's real coordination; the server surface at
   * start() hands this same instance to the /settings/inference/gpu-test
   * route. Concurrent calls join ONE operation and receive the same verdict.
   */
  gpuTest = async (): Promise<GpuProbeVerdict> => {
    this.gpuTestFlight ??= this.coordinatedGpuTest();
    try {
      return await this.gpuTestFlight;
    } finally {
      this.gpuTestFlight = null;
    }
  };

  /**
   * Issue #246 (AC5): the gpuTest body. See the gpuTest route comment for the
   * contract. The stoppedAt epoch is captured at entry and re-checked after
   * EVERY await — a stop at any point ends the operation with no
   * unload/probe/adopt/warmup side effect beyond what already happened, and
   * the finally never lets this flight leak its pause (resume is an
   * idempotent clear; stop and the next start's resetLifecycle clear it too).
   */
  private coordinatedGpuTest = async (): Promise<GpuProbeVerdict> => {
    // One ordering authority: never swap while boot validation is in flight.
    if (this.bootAdmissionFlight !== null) {
      await this.bootAdmissionFlight.catch(() => {});
    }
    const stoppedEpoch = this.stoppedAt;
    const aborted = (): GpuProbeVerdict => ({
      backend: 'cpu',
      ok: false,
      reason: 'GPU test aborted: the backend is stopping.',
      device: null,
    });
    if (stoppedEpoch !== null) return aborted();
    // Stale-aware sidecar re-read: a device-LESS record reads as absent (the
    // fresh probe below re-establishes it). Device-MISMATCH detection is the
    // boot-admission flight's own comparison — this call passes no
    // currentDevice, so a mismatched-but-device-bearing record reads as
    // present here (the flight re-validates before anything adopts).
    if (this.gpuProbeDir !== null) {
      const stored = readGpuProbeVerdict(this.gpuProbeDir);
      if (stored !== null) this.gpuVerdict = stored;
    }
    const eng = this.engine as {
      pauseQueries?: (reason: string) => void;
      resumeQueries?: () => void;
      queriesPaused?: () => string | null;
      joinLoadAndQueue?: () => Promise<void>;
      dispose?: () => Promise<void>;
      resetLifecycle?: () => void;
    };
    const pause = eng.pauseQueries?.bind(eng);
    const resume = eng.resumeQueries?.bind(eng);
    const join = eng.joinLoadAndQueue?.bind(eng);
    const unload = eng.dispose?.bind(eng);
    if (
      typeof pause !== 'function' ||
      typeof resume !== 'function' ||
      typeof eng.queriesPaused !== 'function' ||
      typeof join !== 'function' ||
      typeof unload !== 'function' ||
      typeof eng.resetLifecycle !== 'function'
    ) {
      // Stub/legacy engines: probe-only, exactly the pre-#246 behavior — a
      // partial swap (some capability methods missing) is never attempted.
      return await this.startGpuProbe();
    }
    const seqAtStart = this.verdictSeq;
    pause('The GPU test is swapping the inference backend.');
    try {
      await join();
      if (this.stoppedAt !== stoppedEpoch) return aborted();
      await unload();
      if (this.stoppedAt !== stoppedEpoch) return aborted();
      const verdict = await this.startGpuProbe(seqAtStart);
      if (this.stoppedAt !== stoppedEpoch) return verdict;
      await this.engine.warmup?.();
      return verdict;
    } finally {
      resume();
    }
  };

  /**
   * issue #155: adopt a verdict in memory AND persist it, so a restart does not
   * re-probe. Called by the automatic probe and by the re-test endpoint. The
   * engine's load-failure downgrade writes the shared holder itself (see
   * llama-engine.ts loadBackend) and reaches this hook ONLY when a caller
   * supplies one - no production construction does today, so cross-restart
   * persistence of a downgrade is NOT wired; that is recorded, not assumed.
   */
  adoptGpuVerdict = (verdict: GpuProbeVerdict): void => {
    this.gpuVerdict = verdict;
    // Publish to the shared holder the engine reads, and persist so a restart
    // reuses this verdict.
    //
    // TWO writers, deliberately: the host writes every verdict it adopts, and
    // the engine writes the automatic-path GPU load-failure downgrade itself
    // (llama-engine.ts loadBackend). The engine cannot route it through the host
    // because it is constructed by resolveNodeEngine BEFORE any host exists, so
    // no host-supplied callback can be wired at construction - it takes the
    // probe directory directly instead (`gpuVerdictDir`). Both write whole
    // objects on one thread, so there is no torn read.
    setActiveGpuVerdict(verdict);
    if (this.gpuProbeDir !== null) writeGpuProbeVerdict(this.gpuProbeDir, verdict);
  };

  /**
   * issue #155: which model the probe loads. The FAST profile's GGUF: the probe
   * validates the BACKEND, the backend behaves identically for both profiles,
   * and loading the 1,674,455,040-byte quality GGUF (lfm2.5-2.6b, #156) to
   * answer a question the 730,894,048-byte fast GGUF (lfm2-1.2b-rag) answers
   * identically would make first boot needlessly slow.
   *
   * PR #159 review PRR-029 (figures re-based by #156): each LFM profile ships
   * exactly ONE file — the text model.gguf; no image adapter is staged because
   * node-llama-cpp has no image support — so there is no profile-total vs
   * single-file distinction any more. The probe loads the GGUF alone
   * (`process.argv[2]` is a single path), matching the sibling comment in
   * gpu-probe-child.ts.
   */
  /**
   * issue #155: OWN PROPERTY, not a prototype method. TypeScript's `private` is
   * compile-time only, so a `private` method still shows up on the prototype -
   * and the b3 duck-type pin (b3-backend-selector.test.ts) requires BOTH host
   * prototypes to expose exactly start/stop. The other node-only capabilities
   * are arrow class fields for the same reason (createStoreBackup, above).
   */
  private probeModelPath = (): string | null => {
    // Read through modelStatus(), NOT through a `models` property on the
    // engine: `BackendHostConfig.engine` is an `EngineSurface`, which has no
    // such member, so the earlier cast read `undefined` on every boot and the
    // probe silently skipped itself. `modelStatus().models.fast.path` is the
    // engine's own resolved fast-profile path - the same one it will load.
    const path = this.engine.modelStatus?.().models.fast.path;
    if (typeof path !== 'string' || path === '' || !fs.existsSync(path)) return null;
    return path;
  };

  /**
   * B6 (issue #64): snapshot the open store into <backupsDir>/<timestamp>/
   * (WAL-flushed; restore validates schema+dims). Own property BY DESIGN: the
   * b3 duck-type pin requires both host prototypes to expose exactly
   * start/stop — node-only capabilities must stay off the prototype.
   */
  createStoreBackup = async (
    backupsDir: string,
  ): Promise<{ ok: true; path: string; bytes: number } | { ok: false; detail: string }> => {
    const store = this.store;
    if (store === null) return { ok: false, detail: 'no store is open (store disabled or recovery in progress)' };
    try {
      const result = createBackup(store, backupsDir);
      return { ok: true, path: result.path, bytes: result.bytes };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  };

  /**
   * E2 (issue #85): the first-run wizard's pack-activation tools, exposed to
   * the bootstrap IPC layer the same way createStoreBackup is — an OWN
   * PROPERTY (b3 duck-type pin: prototypes stay start/stop only), null when
   * the pack lifecycle is unavailable (no embedder, no store). Idempotent at
   * the caller: install() refuses an already-active same version, so the
   * wizard treats installed+active as satisfied.
   */
  getFirstRunPackTools = (): {
    listInstalled: () => Promise<Array<{ id: string; version: string; active: boolean }>>;
    install: (packPath: string) => Promise<{ id: string; version: string }>;
  } | null => {
    const packManager = this.packManager;
    if (packManager === null) return null;
    return {
      listInstalled: async () =>
        (await packManager.listInstalled()).map((record) => ({
          id: record.packId,
          version: record.version,
          active: record.active,
        })),
      install: async (packPath: string) => {
        const result = await packManager.install(packPath);
        return { id: result.packId, version: result.version };
      },
    };
  };

  /**
   * Issue #133: WHY the pack lifecycle is unavailable, for the wizard's
   * named-gate surface (packs.unavailableReason). Updated at every
   * degradation site during start(); 'ok' once PackManager is constructed.
   * Own-property exposure mirrors getFirstRunPackTools; read-only.
   */
  getPackLifecycleStatus = (): string => this.packLifecycleStatus;

  /**
   * #133: apply an engine settings patch through the validated settings seam
   * (live apply + sidecar persistence). Assigned during start() once the
   * persistence closure exists; undefined before start / for storeless hosts.
   */
  applyEngineSettings: ((patch: Record<string, unknown>) => Promise<{ ok: true } | { ok: false; status: 400 | 422 | 500; detail: string; errors?: string[] }>) | undefined;

  constructor(
    private readonly config: BackendHostConfig,
    private readonly engine: EngineSurface = config.engine ??
      resolveNodeEngine(
        config.env ?? process.env,
        config.externalProvider !== undefined ? { externalProvider: config.externalProvider } : undefined,
      ),
  ) {}

  /**
   * issue #100 item 1: the single-flight memo. Instance field, deliberately
   * never a prototype member (the b3 duck-type pin requires both host
   * prototypes to expose exactly start/stop). Cleared on rejection so a
   * failed start can retry, and by stop() once the flight has settled.
   */
  private startInflight: Promise<BackendHandle> | null = null;
  private stopInflight: Promise<void> | null = null;

  async start(): Promise<BackendHandle> {
    if (this.stopInflight !== null) return this.stopInflight.then(() => this.start());
    if (this.handle) return this.handle;
    // issue #100 item 1: without this memo, two concurrent callers both pass
    // the handle check above (this.handle is only published after the first
    // await) and double-create the listener, scheduler, and store — the second
    // write orphans the first of each. Both callers now await ONE flight that
    // resolves to ONE handle.
    if (this.startInflight === null) {
      this.startInflight = this.runStart().catch((err: unknown) => {
        this.startInflight = null;
        throw err;
      });
    }
    return this.startInflight;
  }

  /**
   * The former start() body, verbatim (issue #100: split out so start() can
   * be the thin single-flight wrapper above). Own-property arrow — instance
   * fields stay off the prototype (b3 pin).
   */
  private runStart = async (): Promise<BackendHandle> => {
    // B8 (issue #66): resolve the memory/concurrency budget and build the
    // governance stack BEFORE the listener exists, so /telemetry/memory and
    // the generation mutex are live from the first request.
    //
    // Issue #246 (4.5 review Finding 2): the lifecycle reset is UNCONDITIONAL
    // and FIRST — stop() stamps stoppedAt and shuts the engine down on every
    // path, so a start that skipped the reset for any config shape (a host
    // without a storePath) would stay permanently fenced (publishVerdict
    // refused, gpuTest aborted, engine terminal after restart). The fresh gate
    // is likewise armed for EVERY host shape: the boot-admission flight below
    // settles it whether or not a sidecar exists (stored=null -> full probe),
    // which is exactly the base behavior where the storeless boot probe ran
    // too.
    this.stoppedAt = null;
    (this.engine as { resetLifecycle?: () => void }).resetLifecycle?.();
    this.bootGate = resetGpuVerdictLifecycle();
    this.gpuVerdict = null;
    const env = this.config.env ?? process.env;
    const memoryConfig = resolveMemoryConfig(env);
    const concurrency = resolveConcurrencyConfig(env);
    const poolConfig = resolveWorkerPoolConfig(env);
    this.scheduler = new ConcurrencyScheduler({ maxConcurrentGenerations: concurrency.maxConcurrentGenerations });
    this.rssBaselineBytes = process.memoryUsage().rss;
    this.telemetry = createMemoryTelemetry({ rssProvider: this.rssFor });
    this.monitor = createPressureMonitor({
      pressureThresholdGb: memoryConfig.pressureThresholdGb,
      pressureSustainedMs: memoryConfig.pressureSustainedMs,
      recoverySustainedMs: memoryConfig.recoverySustainedMs,
    });
    // Issue #280 (C4): the pressure threshold live-follows an accepted
    // inference.profileThresholdGb settings change (B4's inference knob and
    // B8's memory knob are the SAME threshold by construction — the budget.ts
    // cross-reference). The env override stays authoritative (b8-wiring env
    // precedence): when TRAININGAPP_MEMORY_PRESSURE_THRESHOLD_GB pins the
    // threshold, the settings knob never moves the monitor. The value has
    // already passed the engine's positive-number gate by the time this
    // runs; setThreshold re-validates regardless.
    const followThresholdSetting = (patch: Record<string, unknown>): void => {
      const value = patch['inference.profileThresholdGb'];
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      // Env precedence, judged the way the monitor judges it: a
      // defined-but-junk TRAININGAPP_MEMORY_PRESSURE_THRESHOLD_GB is treated
      // by resolveMemoryConfig as UNSET (positiveInt junk tolerance), so it
      // must not freeze the settings-follow either (#280 review PRR-003) —
      // only an override actually in force pins the boundary.
      if (envOverrideInForce(env.TRAININGAPP_MEMORY_PRESSURE_THRESHOLD_GB)) return;
      this.monitor?.setThreshold(value);
    };
    if (poolConfig.rerankerWorkerPoolSize > 1 || poolConfig.embeddingWorkerPoolSize > 1) {
      // Honest-config policy: the parser reports values as configured; the
      // CONSUMPTION site rejects >1 because onnxruntime-node aborts the whole
      // process when one ORT module instance is used from two threads (the
      // B7 single-ORT-owner probe, backend start block below).
      const detail =
        'worker pool sizes > 1 rejected (B7 single-thread ORT ownership: a second ONNX instance on another thread aborts the process); continuing with 1';
      console.error(`[trainingapp-backend] ${detail}`);
      this.config.onMemoryEvent?.({ type: 'telemetry', detail });
    }
    // B9 (issue #67): electron-free dev/CI runs (headless dev-server, the
    // Playwright-under-Electron renderer over vite preview) can widen the
    // guard's CORS allowlist via TRAININGAPP_DESKTOP_DEV_ORIGINS — the same
    // env resolveSecurityConfig() honors on the Electron side. The packaged
    // baseline (the app:// scheme wildcard origin) is never dropped; appends only.
    const allowedOrigins = [...DEFAULT_ALLOWED_ORIGINS];
    const rawDevOrigins = env[DEV_ORIGINS_ENV];
    if (typeof rawDevOrigins === 'string' && rawDevOrigins.trim().length > 0) {
      for (const part of rawDevOrigins.split(',')) {
        const origin = part.trim();
        if (origin.length > 0) allowedOrigins.push(origin);
      }
    }
    // B9 (issue #67): apply the persisted settings snapshot BEFORE the
    // listener exists, so the first GET /settings already reflects the last
    // accepted override. The sidecar stores ACCEPTED PATCHES (the same key
    // names applySettingsPatch validates) and the host accumulates every
    // accepted PUT into it, so the file round-trips through the boot-time
    // apply exactly; a snapshot from a newer/older schema that the engine
    // rejects simply fails validation and the host boots on defaults.
    // No store path (CI stub runs) => persistence disabled, engine-memory only.
    let persistSettings: ((settings: Record<string, unknown>, removeKeys?: string[]) => void) | undefined;
    let persistExternal: ((snapshot: Record<string, unknown>) => void) | undefined;
    if (this.config.storePath) {
      const storePath = this.config.storePath;
      // universal-provider-settings-overhaul: external.* never comes from
      // settings.json (a stale or hand-edited file must not apply or keep an
      // API key there); those settings replay from external.json below.
      // Issue #256: "or keep" is enforced at boot — a parsed snapshot that
      // carries external.* keys is rewritten without them before the boot
      // continues. The key check is case-insensitive (issue #256 review
      // PRR-003: the redaction gate is case-insensitive, so the file scrub
      // must agree on what an external key is). The rewrite is fail-closed:
      // a failed scrub rejects the start, so load never returns with a
      // plaintext external key still on disk. A missing or corrupt file
      // reads as null and never attempts the write (the settings-store
      // nonfatal-sidecar contract).
      const rawSnapshot = loadSettingsSnapshot(storePath);
      if (rawSnapshot !== null) {
        const externalKeys = Object.keys(rawSnapshot).filter((key) => key.toLowerCase().startsWith('external.'));
        if (externalKeys.length > 0) {
          const scrubbed = Object.fromEntries(
            Object.entries(rawSnapshot).filter(([key]) => !key.toLowerCase().startsWith('external.')),
          );
          try {
            saveSettingsSnapshot(storePath, scrubbed);
          } catch (err) {
            throw new Error(
              `settings.json (${settingsPathFor(storePath)}) carries ${externalKeys.length} external.* key(s) that could not be scrubbed (${
                err instanceof Error ? err.message : String(err)
              }); refusing to start with a plaintext external key on disk`,
            );
          }
        }
      }
      let storedPatch = Object.fromEntries(
        Object.entries(rawSnapshot ?? {}).filter(([key]) => !key.toLowerCase().startsWith('external.')),
      );
      if (Object.keys(storedPatch).length > 0) {
        const applied = this.engine.applySettingsPatch(storedPatch);
        if (!applied.ok) {
          console.error(
            `[trainingapp-backend] persisted settings snapshot rejected by the engine (${applied.detail}); booting with defaults`,
          );
          storedPatch = {};
        } else {
          // The boot replay is a settings application too: the pressure
          // monitor follows the persisted inference.profileThresholdGb the
          // same way it follows a live PUT, or the thresholds drift apart
          // until the next PUT (implementation-review IR delta).
          followThresholdSetting(storedPatch);
        }
      }
      persistSettings = (patch, removeKeys = []) => {
        // Adopt the merged patch ONLY after the disk write succeeds, so a
        // failed save leaves `storedPatch` equal to the sidecar on disk. The
        // ENGINE already holds the change at this point: every caller goes
        // through commitSettingsChange (server.ts), which captured the
        // engine's settings state first — incl. external.* and the
        // SecretStore entries (PR #142 RB-001) — and restores it when this
        // throws (PR #140 review FB140-001). external.json is written before
        // this file and is re-written from the restored engine if this
        // write fails. The one gap left: when a compensating write (the
        // SecretStore or external.json) fails too, memory and disk can
        // differ — the 500 detail then names what could not be undone
        // instead of claiming that nothing changed.
        // universal-provider-settings-overhaul: settings.json NEVER carries
        // external.* (above all external.apiKey, which lives only in the
        // SecretStore) whichever caller hands a patch in; those keys persist
        // through persistExternal (external.json, key stripped) instead.
        const merged: Record<string, unknown> = { ...storedPatch };
        for (const [key, value] of Object.entries(patch)) {
          if (!key.startsWith('external.')) merged[key] = value;
        }
        // settings-wiring-honesty: a reset directive's keys leave the
        // snapshot, so the next boot no longer replays them as explicit.
        for (const key of removeKeys) delete merged[key];
        saveSettingsSnapshot(storePath, merged);
        storedPatch = merged;
      };
      // universal-provider-settings-overhaul: the non-secret external.*
      // settings replay from their own sidecar (external.json) BEFORE the
      // listener exists and before warmup, tolerantly — a stored value the
      // engine now refuses (e.g. a public URL after airgap was turned on) is
      // dropped with a log line and the external model stays off.
      const externalSnapshot = loadExternalSnapshot(storePath);
      if (externalSnapshot !== null) {
        replayExternalSnapshot(externalSnapshot, (patch) => this.engine.applySettingsPatch(patch));
      }
      persistExternal = (snapshot) => saveExternalSnapshot(storePath, snapshot);

      // issue #155: the profile DIRECTORY is the sidecar home (index.ts:409-412
      // states the convention; dev-server.ts:119 already uses it). A missing or
      // corrupt file reads as null and simply means "not probed yet".
      //
      // Issue #246 (AC4): the stored verdict is NO LONGER adopted
      // synchronously. The boot-admission flight validates it (device-only
      // query against the current adapter) before ANY publication; until it
      // settles, this.gpuVerdict is null and the module admission gate holds
      // every load. The lifecycle reset also guarantees a fresh start: the
      // engine's lifecycle flags clear and the module holder drops the
      // previous lifecycle's verdict (a restart must revalidate, never reuse).
      this.gpuProbeDir = path.dirname(storePath);
    }
    // #133: the first-run wizard applies the operator's profile choice
    // through the SAME validated seam the settings API uses — live apply +
    // sidecar persistence — exposed to the bootstrap IPC layer as an own
    // property (getFirstRunPackTools precedent; prototypes stay start/stop).
    const settingsCommitMutex = settingsCommitMutexFor(this.engine);
    this.applyEngineSettings = async (patch: Record<string, unknown>) => {
      return settingsCommitMutex(async () => {
        // Feedback cluster C: the section-entry seam fires INSIDE the
        // serialized commit section — after this call has ACQUIRED the
        // settings-commit mutex, never before (a queued apply no longer
        // announces itself at call time).
        this.config.onSettingsSectionEntry?.({ patch });
        // Same all-or-nothing commit as PUT /settings: external.json first,
      // settings.json last; any failure restores the engine (incl. external.*
      // and the SecretStore) and re-writes an already-written external.json.
      const engine = this.engine;
      const touchesExternal = Object.keys(patch).some((key) => key.startsWith('external.'));
      const result = await commitSettingsChange(engine, 'change', (context) => engine.applySettingsPatch(patch, context), {
        ...(persistExternal !== undefined && touchesExternal && typeof engine.externalSnapshot === 'function'
          ? { external: () => persistExternal?.(engine.externalSnapshot?.() ?? {}) }
          : {}),
        ...(persistSettings !== undefined ? { settings: () => persistSettings?.(patch) } : {}),
      });
      // Issue #280 (C4): first-run wizard parity — the wizard's apply runs
      // through the same live-follow seam a PUT /settings does.
      if (result.ok) followThresholdSetting(patch);
      return result;
      });
    };
    const server = createBackendServer({
      guard: createLoopbackGuard({
        token: this.config.token,
        tokenHeaderName: this.config.tokenHeaderName,
        allowedOrigins: this.config.allowedOrigins ?? allowedOrigins,
      }),
      tokenHeaderName: this.config.tokenHeaderName,
      allowedOrigins: this.config.allowedOrigins ?? allowedOrigins,
      engine: this.engine,
      ...(this.config.storePath === undefined ? {} : { getDocumentStore: () => this.store }),
      settingsCommitMutex,
      onSettingsSectionEntry: this.config.onSettingsSectionEntry,
      scheduler: this.scheduler,
      telemetry: () => {
        // The payload's effectiveProfile reflects the ENGINE's actual profile
        // (settings + pressure override) when the engine exposes it — the
        // monitor alone cannot see an explicit inference.profile setting.
        // downgraded remains the pressure-latch state (S6/AC3).
        const status = this.monitor?.evaluate() ?? { downgraded: false };
        const engineProfile = (this.engine as { effectiveProfile?: () => 'quality' | 'fast' })
          .effectiveProfile?.();
        return {
          // issue #232 (c): additive numeric field (the snapshot schema's
          // properties are fixed but not closed) so a wedged sampler is
          // observable without opening the renderer: 0 while healthy, the
          // in-flight age once the staleness event has latched.
          snapshot: {
            ...this.telemetry?.snapshot(),
            samplerStaleMs: this.samplerStaleEmitted
              ? Math.max(0, Date.now() - this.memoryTickStartedAt)
              : 0,
          },
          downgrade: {
            effectiveProfile: engineProfile ?? 'quality',
            downgraded: status.downgraded,
          },
        };
      },
      modelStatus: typeof this.engine.modelStatus === 'function'
        ? () => this.engine.modelStatus!()
        : undefined,
      // issue #155 / #246 (AC5): the on-demand re-probe — the coordinated
      // whole-operation flight defined as an OWN PROPERTY (see gpuTest); the
      // route surface hands the same instance through.
      gpuTest: this.gpuTest,
      // C7 (issue #74): pack lifecycle surface. Provider shape — the
      // PackManager is constructed lazily with the store (see the recovery
      // path below), so resolve it per request; null -> contract-safe 503.
      packs: () => (this.packManager === null ? null : createPackSurface(this.packManager)),
      persistSettings,
      persistExternal,
      // Issue #280 (C4): PUT /settings (patch and reset alike) reports the
      // accepted patch to the live-follow seam after the commit.
      onSettingsApplied: followThresholdSetting,
    });
    try {
      const port = await listenOnRandomPort(server);
      this.server = server;
      this.handle = { mode: this.mode, port, url: `http://127.0.0.1:${port}` };
      // #133: warm the model at app start (background) so the renderer can
      // gate chat on the real load state instead of a time heuristic. The
      // warmup itself never fails host start; single-flight in the engine
      // merges it with a concurrent first query.
      // issue #155: the GPU probe runs out of process (gpu-probe.ts), so a
      // driver fault cannot take the host down.
      // issue #246 (AC4/AC6): the boot-ADMISSION flight now owns start-time
      // verdict resolution — stored-record validation (device-only query) or a
      // full probe — publishing once before the gate releases; warmup runs
      // only after it settles, so backend selection sees the validated
      // verdict, and the engine's admission gate holds any concurrent first
      // /ask on the same flight (one construction, post-verdict identity).
      const bootGate = this.bootGate;
      const warmupAfterBoot = (): void => {
        // 4.5 review nit: never warm into a stopped lifecycle — a stop during
        // boot admission must not log a misleading warmup failure afterwards.
        if (this.stoppedAt !== null) return;
        void this.engine.warmup?.().catch((err: unknown) => {
          console.error(
            `[trainingapp-backend] model warmup crashed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      };
      if (bootGate !== null) {
        this.bootAdmissionFlight = this.runBootAdmission(bootGate);
        void this.bootAdmissionFlight
          .catch(() => {})
          .finally(() => {
            warmupAfterBoot();
          });
      } else {
        warmupAfterBoot();
      }
      // B6 store (issue #64): the store is now load-bearing for ingestion.
      // Corruption is recovered BEFORE serving (integrity check + restore/
      // fresh policy via config.onStoreCorruption; auto restore-else-fresh
      // when no prompt seam is wired — the headless/CI case). Any OTHER open
      // failure keeps the B5 degradation: log-and-continue without a store.
      if (this.config.storePath) {
        try {
          this.store = openStore({
            dbPath: this.config.storePath,
            dims: this.config.storeEmbeddingDims,
          });
        } catch (err) {
          this.store = await recoverOrDegradeStore(this.config, err);
        }
        if (this.store === null) this.packLifecycleStatus = 'store-unavailable';
        if (this.store !== null) {
          const env = this.config.env ?? process.env;
          // Resolve the embedder FIRST (null when unavailable: weights not
          // staged, bad env) so the B7 wiring below can reuse it. Mirrors the
          // B5/B6 degrade contract: a missing model degrades the store surface
          // to embedder-less operation, it never fails host start (CI has no
          // staged weights; the LFS pointer must not take the host down).
          try {
            this.embedder = resolveEmbedder({
              env,
              dims: this.store.dims,
              // The effective record, not the ambient environment: a host that
              // injects config.env carrying TRAININGAPP_DESKTOP_REPO_ROOT must
              // have it honored here like every sibling key (issue #229 (c)).
              // When config.env is absent, `env` IS process.env, so ambient
              // behavior is unchanged.
              repoRoot: env.TRAININGAPP_DESKTOP_REPO_ROOT,
            });
          } catch (err) {
            console.error(
              `[trainingapp-backend] embedding model unavailable (store surface degrades to embedder-less): ${err instanceof Error ? err.message : String(err)}`,
            );
            this.embedder = null;
            this.packLifecycleStatus = `embedder-unavailable: ${err instanceof Error ? err.message : String(err)}`;
          }
          // Defensive default only: resolveEmbedder signals failure by
          // throwing, so this fires only for a future null-returning change —
          // and must not clobber the detailed catch message above.
          if (this.embedder === null && !this.packLifecycleStatus.startsWith('embedder-unavailable')) {
            this.packLifecycleStatus = 'embedder-unavailable';
          }
          // B7 (issue #65), SINGLE-THREAD ORT OWNERSHIP: onnxruntime-node
          // aborts the whole process when one module instance is used from
          // two threads of one process (empirically probed 2026-09-09; trace
          // repro/mix-probe.mjs). When real ONNX weights are staged AND
          // reranking is enabled, the retrieval worker is created FIRST and
          // owns ALL onnxruntime work — ingest and query embeddings are
          // proxied to it (WorkerEmbedder) so the main thread never loads
          // ort. The hash fixture (no ORT) stays on the main thread; with
          // rerank disabled there is no worker and the main thread keeps its
          // sole-threaded ORT use.
          const retrievalConfig = resolveRetrievalConfig(env);
          try {
            const rerankerModelDir = resolveRerankerModelDir({
              env,
              // Same effective-record read as the embedder site above
              // (issue #229 (c)).
              repoRoot: env.TRAININGAPP_DESKTOP_REPO_ROOT,
            });
            if (
              this.embedder instanceof OnnxEmbedder &&
              retrievalConfig.rerank &&
              rerankerModelDir !== null
            ) {
              // B8 (issue #66): the worker is RESUMABLE — the idle-unload
              // controller may terminate it after memory.idleUnloadMs idle;
              // the next score/embed transparently rebuilds it (reload
              // latency recorded for AC5). onUse re-arms the idle window on
              // every job start (score/embed/ingest embeds alike).
              const resumable = new ResumableReranker({
                modelDir: rerankerModelDir,
                embedModelDir: this.embedder.weightsDir,
                // Issue #204 AC7: the determinism seam reads its pin from the
                // injected host record, not ambient process.env.
                env,
                onUse: () => {
                  this.idle?.touch();
                },
                onReload: (ms) => {
                  this.idle?.recordReload(ms);
                },
              });
              this.idle = new IdleUnloadController({
                idleUnloadMs: memoryConfig.idleUnloadMs,
                unload: () => resumable.unload(),
              });
              this.resumable = resumable;
              this.reranker = resumable;
              this.embedder = new WorkerEmbedder(resumable, this.embedder.modelId);
              this.embedsViaWorker = true;
            }
          } catch (err) {
            // Reranker unavailable: degrade to fused-ordering retrieval with
            // the embedder as-is (no worker exists, so main-thread ORT stays
            // single-threaded). Never fail host start. B8: the resumable
            // wrapper and its idle controller are torn down with it.
            this.reranker = null;
            this.resumable = null;
            this.idle?.dispose();
            this.idle = null;
            this.embedsViaWorker = false;
            console.error(
              `[trainingapp-backend] reranker unavailable (retrieval degrades to fused ordering): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          // The host mirrors what the engine actually holds so stop()'s
          // detach guard is live: this.surface is assigned ONLY here, which is
          // what makes the guard at stop() meaningful (issue #199 (d)).
          this.surface = attachStoreSurface(this.config, this.engine, this.store, this.embedder, {
            get: () => this.store,
            set: (handle: StoreHandle | null) => {
              this.store = handle;
              // C3/#70 (PRR-003): clear-cache/recovery swap the connection —
              // the pack lifecycle must follow or it holds a closed handle.
              this.packManager?.rebindStore(handle);
            },
          }, this.scheduler);
          if (this.embedder !== null) {
            // C5 (issue #72): CI/dev fixture seam — TRAININGAPP_DESKTOP_RERANKER_STUB=1
            // attaches a constant-high reranker so hash-embedder hosts (no ONNX
            // reranker model) still run the calibrated-floor path. Same spirit as
            // TRAININGAPP_DESKTOP_EMBEDDER=hash / TRAININGAPP_STUB_TOKEN_DELAY_MS:
            // a deterministic test fixture, never set in production.
            if (this.config.env?.TRAININGAPP_DESKTOP_RERANKER_STUB === '1' && this.reranker === null) {
              this.reranker = {
                score: async (_query: string, texts: string[]) => texts.map(() => 1),
              };
            }
            // B7: attach the hybrid retrieval surface AFTER the document
            // surface, reusing the same (possibly worker-proxied) embedder.
            this.retrieval = createRetrievalSurface({
              store: () => this.store,
              embedder: this.embedder,
              reranker: this.reranker,
              // The deterministic hash fixture has no semantic distance.
              config: this.embedder.modelId === 'hash'
                ? { ...retrievalConfig, hybridFloor: 0, rerankDefault: retrievalConfig.rerank }
                : retrievalConfig,
            });
            if (typeof this.engine.attachRetrievalSurface === 'function') {
              this.engine.attachRetrievalSurface(this.retrieval);
            }
            // D6 (issue #82): attach the learn assembler after the store (and
            // retrieval) are live; it reads the links/docs tables ask-time.
            // packsRoot enriches titles/sections from the installed pack's
            // slide docs; without it the store-derived fallbacks are used.
            if (typeof this.engine.attachLearnAssembler === 'function') {
              this.engine.attachLearnAssembler((cited, grounding) =>
                assembleLearnResults({ db: this.store !== null ? this.store.db : null, cited, packsRoot: this.config.packsRoot, grounding }),
              );
            }
            // C3 (#70): the pack lifecycle shares the store handle and the
            // SAME embedder instance as ingest/retrieval (single ORT owner —
            // the WorkerEmbedder above already proxies when a worker exists).
            // Managed copies default to a profile-local packs/ dir; the
            // packsRoot config knob overrides. Attach to the engine via the
            // established optional-attach pattern when the seam exists.
            // Issue #75 (C8): the install gates (extraction limits,
            // embedding-model pin, opt-in signatures) resolve from
            // BackendHostConfig.packsSecurity over the TRAININGAPP_PACKS_*
            // env seam over the pinned defaults — one surface for the
            // extractor and the manager.
            try {
              this.packManager = new PackManager({
                store: this.store,
                embedder: this.embedder,
                packsRoot: this.config.packsRoot ?? path.join(path.dirname(this.config.storePath ?? this.store.dbPath), 'packs'),
                packsSecurity: resolvePacksSecurity(env, this.config.packsSecurity),
                auditSink: this.config.auditSink,
              });
              if (typeof (this.engine as { attachPackManager?: unknown }).attachPackManager === 'function') {
                (this.engine as unknown as { attachPackManager: (pm: PackManager) => void }).attachPackManager(this.packManager);
              }
              this.packLifecycleStatus = 'ok';
            } catch (err) {
              // Degrade like the other surfaces: a pack-lifecycle failure must
              // not take the host down.
              this.packManager = null;
              this.packLifecycleStatus = `pack-manager-error: ${err instanceof Error ? err.message : String(err)}`;
              console.error(
                `[trainingapp-backend] pack lifecycle unavailable: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      }
      // B8 (issue #66): the sampler loop — observe/evaluate/downgrade at
      // memory.telemetryIntervalMs. unref'd so a headless host can still exit.
      // The tick's rejection is consumed here (log + keep the sampler alive):
      // an unhandled rejection from a raced worker disposal must not take the
      // host down in plain-node entries (PRR-F2).
      this.telemetryTimer = setInterval(() => {
        void this.memoryTick().catch((err: unknown) => {
          console.error(
            `[trainingapp-backend] memory tick failed (sampler continues): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }, memoryConfig.telemetryIntervalMs);
      // issue #232 (c): the staleness threshold is one full interval.
      this.memoryTelemetryIntervalMs = memoryConfig.telemetryIntervalMs;
      this.telemetryTimer.unref?.();
      return this.handle;
    } catch (err) {
      // Partial-init cleanup: a failed bind must not leak the listener into
      // the next start() retry.
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw err;
    }
  };

  async stop(): Promise<void> {
    if (this.stopInflight === null) {
      this.stopInflight = this.runStop().finally(() => { this.stopInflight = null; });
    }
    return this.stopInflight;
  }

  private runStop = async (): Promise<void> => {
    // Issue #246 (rev-3 critic R3-1): stamp the stop epoch FIRST — every
    // flight (boot admission, gpuTest, device query) fences its side effects
    // on this value, so nothing they do after this line adopts, probes, warms,
    // or resumes into the torn-down lifecycle.
    this.stoppedAt = Date.now();
    // issue #100 item 1: never tear down under an in-flight start. Await the
    // flight first (a rejection already cleared its own memo) so teardown runs
    // only after it settled — start→stop→start can no longer run two flights
    // concurrently, and a start() issued during this await either joins the
    // flight or (once teardown has nulled the fields) begins a fresh,
    // sequential one. Known caller-ordered-out interleave: a handle resolved
    // here may be one stop() is about to close; all in-repo call sites await
    // sequentially.
    if (this.startInflight !== null) {
      try {
        await this.startInflight;
      } catch {
        /* rejected flight cleared its own memo; teardown proceeds */
      }
    }
    const dbg = (m: string): void => {
      if (process.env.TRAININGAPP_CORS_DEBUG) console.error(`[stop-debug] ${m}`);
    };
    dbg('begin');
    // issue #155: no probe child may outlive the backend host. A probe can be
    // mid-GGUF-load when the app quits; runGpuProbe's own deadline would
    // eventually reap it, but "eventually" is up to DEFAULT_PROBE_TIMEOUT_MS.
    if (this.probeChildren.size > 0) {
      dbg(`killing ${this.probeChildren.size} in-flight gpu probe child(ren)`);
      for (const child of this.probeChildren) {
        this.abandonedChildren.add(child);
        terminateProbeChild(child);
      }
      this.probeChildren.clear();
    }
    // issue #319: no workbook-parse child may outlive the backend host either.
    // terminateXlsxWorkers kills every in-flight parse child and rejects its
    // pending extraction, mirroring the probe-child rule above.
    terminateXlsxWorkers();
    // issue #320 AC3: the same rule for pack-extraction children.
    terminatePackWorkers();
    // issue #320: the same rule for the document-parse (.docx/.pptx/.pdf) child.
    terminateDocWorkers();
    // B8 (issue #66) governance teardown FIRST: no sampler fires mid-shutdown,
    // the idle controller never fires after dispose, and queued (not yet
    // started) generations fail fast instead of running after close.
    if (this.telemetryTimer !== null) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    // issue #229 (b): invalidate any tick already past its await BEFORE nulling
    // the fields it captured, so the tick cannot write host or engine state
    // after teardown. Must stay in the synchronous block — a bump after an
    // await here would be too late.
    this.memoryTickGeneration += 1;
    this.memoryTickInflight = false;
    this.idle?.dispose();
    this.idle = null;
    this.scheduler?.rejectQueued(new Error('backend host is stopping'));
    this.scheduler = null;
    this.telemetry = null;
    this.monitor = null;
    this.workerMemory = null;
    this.embedsViaWorker = false;
    this.downgradeLatched = false;
    this.recoveryEmitted = false;
    // issue #232 (a): the pressure override lives on the ENGINE (a private
    // readonly dependency that outlives host generations); stop() reset the
    // latch but never the latched effect, so a restarted host inherited
    // 'fast' until a fresh pressure episode re-latched and recovered — and
    // effectiveProfile() returns the override ahead of the user's setting,
    // masking even an explicit inference.profile change. Teardown restores
    // it silently: no memory:event during teardown. The host is the only
    // setProfileOverride caller, so the unconditional clear cannot clobber
    // a foreign override.
    (this.engine as { setProfileOverride?: (profile: 'quality' | 'fast' | null) => void }).setProfileOverride?.(null);
    // issue #232 (c): reset the staleness witness with the sampler it watched.
    this.memoryTickStartedAt = 0;
    this.samplerStaleEmitted = false;
    this.memoryTelemetryIntervalMs = 0;
    this.resumable = null;
    // A clear can temporarily hide the old handle while its journal is being
    // persisted. Capture and close the settled handle only after that clear
    // can no longer restore or replace it.
    const clear = this.surface?.stopClears();
    if (clear != null) await clear.catch(() => {});
    const server = this.server;
    this.server = null;
    this.handle = null;
    this.startInflight = null;
    if (this.surface !== null && typeof this.engine.attachDocumentSurface === 'function') {
      this.engine.attachDocumentSurface(null);
      this.surface = null;
    }
    if (this.retrieval !== null && typeof this.engine.attachRetrievalSurface === 'function') {
      this.engine.attachRetrievalSurface(null);
      this.retrieval = null;
    }
    // C3/#70 (PRR-016): detach the pack lifecycle like the other surfaces so
    // the engine never holds a stale manager across stop()->start().
    if (typeof (this.engine as unknown as { attachPackManager?: unknown }).attachPackManager === 'function') {
      (this.engine as unknown as { attachPackManager: (pm: PackManager | null) => void }).attachPackManager(null);
    }
    this.packManager = null;
    // D6 (issue #82): detach the learn assembler with the store lifecycle.
    if (typeof this.engine.attachLearnAssembler === 'function') {
      this.engine.attachLearnAssembler(null);
    }
    const reranker = this.reranker;
    this.reranker = null;
    const store = this.store;
    this.store = null;
    // 4.5-review PRR-078: the engine tail below (resume → drain → shutdown →
    // gate resolve) must run even when an earlier teardown step throws — a
    // skipped tail leaves the module gate armed forever (every later load
    // wedges) and the engine's natives undisposed.
    try {
      try {
        if (reranker !== null && typeof (reranker as WorkerReranker).dispose === 'function') {
          await (reranker as WorkerReranker).dispose();
        }
      } finally {
        try {
          if (store !== null) closeStore(store);
        } finally {
          // The listener must close even if the store close throws. The
          // renderer holds keep-alive sockets that would keep server.close()
          // pending forever (issue #67 e2e: app quit hung on them) — drop
          // idle/remaining connections explicitly before awaiting close.
          if (server !== null) {
            if (typeof (server as unknown as { closeIdleConnections?: () => void }).closeIdleConnections === 'function') {
              (server as unknown as { closeIdleConnections: () => void }).closeIdleConnections();
            }
            (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
            dbg('connections dropped; awaiting server close');
            await new Promise<void>((resolve) => server.close(() => resolve()));
            dbg('server closed');
          }
        }
      }
    } finally {
      (this.engine as { resumeQueries?: () => void }).resumeQueries?.();
      await (this.engine as { joinLoadAndQueue?: () => Promise<void> }).joinLoadAndQueue?.().catch(() => {});
      await (this.engine as { shutdown?: () => Promise<void> }).shutdown?.().catch(() => {});
      this.bootGate?.resolve();
      this.bootGate = null;
      this.bootAdmissionFlight = null;
      this.gpuTestFlight = null;
    }
  };
    // (Issue #246 AC8: the awaited engine teardown — resume → drain →
    // terminal shutdown → gate resolve → memo clear — now lives in the
    // finally above so it runs on every stop path.)


}

/** Sidecar-mode host: guarded listener + proxy fronting the spawned child. */
export class SidecarBackendHost implements BackendHost {
  readonly mode: BackendMode = 'sidecar';
  private server: ReturnType<typeof createBackendServer> | null = null;
  private manager: SidecarManager | null = null;
  private handle: BackendHandle | null = null;

  constructor(private readonly config: BackendHostConfig) {}

  /**
   * issue #100 item 1: single-flight memo for the sidecar host — same shape
   * (and same b3 instance-field rule) as NodeBackendHost.start. Without it,
   * concurrent callers double-spawn SidecarManager children and double-bind
   * front listeners; stop() awaits the flight before teardown.
   */
  private startInflight: Promise<BackendHandle> | null = null;

  async start(): Promise<BackendHandle> {
    if (this.handle) return this.handle;
    if (this.startInflight === null) {
      this.startInflight = this.runStart().catch((err: unknown) => {
        this.startInflight = null;
        throw err;
      });
    }
    return this.startInflight;
  }

  /** The former sidecar start() body, verbatim (issue #100 split). */
  private runStart = async (): Promise<BackendHandle> => {
    const sidecar = this.config.sidecar ?? {};
    const command = sidecar.command;
    if (typeof command !== 'string' || command.length === 0) {
      throw new Error('backend.mode "sidecar" requires sidecar.command (the backend executable to spawn)');
    }
    // Reserve the loopback port the child will bind, then front it.
    const upstreamPort = sidecar.port ?? (await reserveFreePort());
    const args = sidecar.args ?? [];
    const manager = new SidecarManager({
      command,
      args,
      cwd: sidecar.cwd,
      env: sidecar.env,
      port: upstreamPort,
      maxWaitMs: sidecar.healthTimeoutMs ?? 60000,
    });
    manager.on('restart', (attempt, delayMs) => {
      console.error(`[trainingapp-backend] sidecar exited; restarting (attempt ${attempt} after ${delayMs}ms backoff)`);
    });
    manager.on('gave-up', (attempts) => {
      console.error(`[trainingapp-backend] sidecar restart bound exceeded after ${attempts} restarts; giving up`);
      this.config.onGiveUp?.(attempts);
    });
    await manager.start();
    const server = createBackendServer({
      guard: createLoopbackGuard({
        token: this.config.token,
        tokenHeaderName: this.config.tokenHeaderName,
        allowedOrigins: this.config.allowedOrigins,
      }),
      tokenHeaderName: this.config.tokenHeaderName,
      allowedOrigins: this.config.allowedOrigins,
      upstreamPort,
    });
    try {
      const port = await listenOnRandomPort(server);
      this.manager = manager;
      this.server = server;
      this.handle = { mode: this.mode, port, url: `http://127.0.0.1:${port}` };
      return this.handle;
    } catch (err) {
      // Partial-init cleanup: a failed listener bind must leave NEITHER a
      // leaked server NOR an orphaned, untracked sidecar child.
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await manager.stop();
      throw err;
    }
  };

  async stop(): Promise<void> {
    // issue #100 item 1: await an in-flight start before teardown (same
    // contract as NodeBackendHost.stop).
    if (this.startInflight !== null) {
      try {
        await this.startInflight;
      } catch {
        /* rejected flight cleared its own memo; teardown proceeds */
      }
    }
    const server = this.server;
    const manager = this.manager;
    this.server = null;
    this.manager = null;
    this.handle = null;
    this.startInflight = null;
    if (manager !== null) await manager.stop();
    if (server !== null) {
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}


/**
 * Recovery-first store-open failure handling (B6): when the file is corrupt,
 * run the recovery policy (interactive prompt or auto) and reopen; the host
 * only degrades (null store) when recovery is impossible or the failure is
 * not corruption (e.g. a dims mismatch — the b5 test pins log-and-continue).
 * Module-level BY DESIGN: the b3 duck-type pin requires both host prototypes
 * to expose exactly start/stop, so node-only helpers stay off the prototype.
 */
export async function recoverOrDegradeStore(
  config: BackendHostConfig,
  openError: unknown,
): Promise<StoreHandle | null> {
  const dbPath = config.storePath as string;
  // Degradation (not recovery) applies when the file was never created or the
  // failure is not integrity corruption (dims mismatch, locked file, or a
  // native addon that could not be LOADED — PRR-001: recovery deletes the
  // store on its fresh path, so a load failure must never reach it).
  const integrity = checkStoreIntegrity(dbPath);
  if (!fs.existsSync(dbPath) || integrity.ok || integrity.loadFailure === true) {
    console.error(
      `[trainingapp-backend] store init failed (continuing without store): ${openError instanceof Error ? openError.message : String(openError)}`,
    );
    return null;
  }
  try {
    const backupsDir = config.storeBackupsDir ?? path.join(path.dirname(dbPath), 'backups');
    const outcome = await recoverStore({
      dbPath,
      backupsDir,
      dims: config.storeEmbeddingDims ?? 0,
      choose: config.onStoreCorruption
        ? (info) => config.onStoreCorruption?.(info) ?? Promise.resolve('fresh')
        : undefined,
    });
    console.error(
      `[trainingapp-backend] store recovered (action=${outcome.action}${outcome.restoredFrom ? ` from ${outcome.restoredFrom}` : ''})`,
    );
    return openStore({ dbPath, dims: config.storeEmbeddingDims });
  } catch (recoverErr) {
    console.error(
      `[trainingapp-backend] store init failed (continuing without store): recovery could not restore the corrupt store: ${recoverErr instanceof Error ? recoverErr.message : String(recoverErr)}`,
    );
    return null;
  }
}

interface StoreAccessors {
  get: () => StoreHandle | null;
  set: (handle: StoreHandle | null) => void;
}

/** Build the B6 document surface (embedder + pipeline) and hand it to the engine.
 *  The embedder is resolved (and possibly worker-proxied) by the caller so the
 *  document and retrieval surfaces share ONE embedding source.
 *
 *  Returns the surface ONLY when it was actually attached to the engine, and
 *  null otherwise, so the caller's mirror field never claims a surface the
 *  engine does not hold (issue #199 (d)). */
function attachStoreSurface(
  config: BackendHostConfig,
  engine: EngineSurface,
  store: StoreHandle,
  embedder: EmbeddingSurface | null,
  accessors: StoreAccessors,
  coordination: ConcurrencyScheduler | null,
): StoreDocumentSurface | null {
  if (embedder === null) {
    // No usable embedder (weights not staged, bad env): the document surface
    // stays detached and the engine keeps its stub document behavior; the
    // rest of the host serves.
    console.error('[trainingapp-backend] ingest surface unavailable (documents stay stubbed): no embedding model staged');
    return null;
  }
  const env = config.env ?? process.env;
  const surface = new StoreDocumentSurface({
    getStore: accessors.get,
    setStore: accessors.set,
    embedder,
    config: resolveIngestConfig(env),
    limits: resolveIngestLimits(env),
    onProgress: config.onIngestProgress,
    // B8 (issue #66, S3): the embed phase pauses while a generation runs.
    ...(coordination !== null ? { coordination } : {}),
  });
  if (typeof (engine as { attachDocumentSurface?: unknown }).attachDocumentSurface === 'function') {
    engine.attachDocumentSurface?.(surface);
    return surface;
  }
  return null;
}

/** Resolve the config and build the ONE host interface for B4-B9. */
export function createBackendHost(config: BackendHostConfig): BackendHost {
  const mode = resolveBackendMode({ mode: config.mode, env: config.env });
  if (mode === 'sidecar') return new SidecarBackendHost(config);
  return new NodeBackendHost(config);
}
