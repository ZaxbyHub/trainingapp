// Electron main-process bootstrap for the TrainingApp desktop shell (issue #59).
//
// Scope guard (Workstream B1): this module is ONLY the window shell — single
// instance, secure defaults, app:// renderer hosting. Backend hosting arrives
// with Workstream B3 (#61) and MUST live in its own module (ADR-0003, issue
// #57, decided: the Node main-process backend; the module abstraction stays so
// the sidecar mode remains reachable without touching this bootstrap). Baseline transport hardening beyond the flags
// below is Workstream B2 / issue #60.

// Diagnostics logging (issue #248) FIRST: its import-time console wrapper must
// be installed before any other module evaluates, so dependency-evaluation
// console output is captured from the very first line.
import { activateDiagnosticsLogging, attachRendererCapture } from './logging.js';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, safeStorage, session, shell, utilityProcess } from 'electron';
import { createSafeStorageSecretStore } from './security/secret-store.js';
import { registerPermissionHandlers } from './security/permissions.js';
import { appRouteSegments, registerAppProtocol, registerAppSchemePrivileges } from './protocol.js';
import { startStorageFlush } from './storage-flush.js';
import { createAuditCallerAssertion, assertSenderNotOwnedElsewhere } from './audit-caller.js';
import {
  createBackendHost,
  NodeBackendHost,
  resolveBackendMode,
  resolveNodeEngine,
  type BackendHandle,
  type BackendHost,
} from './backend/index.js';
import { CONTEXT_SIZE } from './backend/inference/llama-engine.js';
import { autoSelectProfile, resolveFreeRamBytes } from './first-run/ram-gate.js';
import {
  activeGpuVerdict,
  GPU_PROBE_SMOKE_ENV,
  gpuVerdictGate,
  readGpuProbeVerdict,
  runGpuProbeSmokeLeg,
  setGpuProbeForkFn,
  type GpuProbeChildProcess,
} from './backend/inference/gpu-probe.js';
import {
  setXlsxWorkerForkFn,
  type XlsxWorkerChild,
} from './backend/ingest/xlsx-worker.js';
import { setPackWorkerForkFn, type PackWorkerChild } from './backend/packs/pack-worker.js';
import {
  setDocWorkerForkFn,
  type DocWorkerChild,
} from './backend/ingest/doc-worker.js';
import {
  containedJoin,
  manifestGroupBytes,
  type ManifestFailure,
} from './first-run/manifest-verifier.js';
import { createWizardManifest } from './first-run/wizard-manifest.js';
import {
  EMPTY_FIRST_RUN_STATE,
  evaluateStatus,
  loadFirstRunState,
  saveFirstRunState,
} from './first-run/first-run-store.js';
import { assertCanComplete, manifestCompletionState, WizardBlockError } from './first-run/wizard.js';
import { ensureBundledPacksAtBoot, isBundledPackSatisfied } from './first-run/bundled-packs.js';
import { registerFirstRunCompleteIpc } from './first-run/complete-handler.js';
import { buildProductionStartup } from './backend-config.js';
import { getCurrentStore } from './backend/store/sqlite-store.js';
import {
  ackOutboxEvent,
  bindOutboxBinding,
  captureClear,
  readOutboxBindingState,
  readOutboxPending,
  removeOutboxSender,
  revokeOutboxNamespace,
} from './backend/audit-outbox.js';
import { formatFailure, runStartupIntegrityCheck } from './integrity-check.js';
import { migrateLegacyStoreLayout, resolveProfileLayout } from './backend/store/profiles.js';
import {
  applyPackUpdate,
  checkAppUpdateVerified,
  fetchSignedFeed,
  loadUpdatesState,
  loopbackPackInstallerFile,
  readPackFeedFiles,
  runUpdateCheck,
  saveUpdatesState,
  validateSignedFeedDocument,
  DEFAULT_UPDATE_FEED_URL,
  UPDATE_FEED_PUBLIC_KEY,
  type AppUpdateCandidate,
  type PackUpdateCandidate,
  verifyPackFeedSignature,
} from './update-checker.js';
import { downloadArtifactFileWithElectron } from './electron-artifact-transport.js';
import { MAX_PACK_ARCHIVE_BYTES } from './backend/packs/pack-size-limits.js';
import {
  DEFAULT_TOKEN_HEADER_NAME,
  getLoopbackGuard,
  getLaunchToken,
  initializeLaunchToken,
  initializeTransportSecurity,
  resolveSecurityConfig,
} from './security/index.js';

const DEV_URL = 'http://localhost:5173';

/** Renderer lifetime is explicit: a destroyed sender can no longer acknowledge. */
const auditSendersByWebContents = new Map<number, number>();
const namespaceRevokeWaiters = new Map<string, {
  targets: Set<number>;
  timer: ReturnType<typeof setTimeout>;
  resolve(): void;
  reject(error: Error): void;
}>();
/**
 * Feedback cluster C: a destroyed renderer can never acknowledge a namespace
 * revocation — left in a waiter's target set it can only burn the 3s deadline
 * and fail the destructive operation closed. Drop the destroyed webContents id
 * from every pending revoke waiter; a waiter whose live targets are all gone
 * settles RESOLVED, while one that still holds live renderers RETAINS them for
 * their acknowledgments.
 */
const removeDestroyedRendererFromRevokeWaiters = (webContentsId: number): void => {
  for (const [prefix, waiter] of namespaceRevokeWaiters) {
    if (!waiter.targets.delete(webContentsId)) continue;
    if (waiter.targets.size > 0) continue;
    clearTimeout(waiter.timer);
    namespaceRevokeWaiters.delete(prefix);
    waiter.resolve();
  }
};
const validAuditSender = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff;

let mainWindow: BrowserWindow | null = null;

function isDevArgv(): boolean {
  return process.argv.includes('--dev');
}

function devStartUrl(): string | undefined {
  const envUrl = process.env.ELECTRON_START_URL;
  return envUrl !== undefined && envUrl.length > 0 ? envUrl : isDevArgv() ? DEV_URL : undefined;
}

/**
 * Navigation allow-list (issue #60): the renderer may only navigate itself to
 * app:// targets; in dev mode the dev server origin is additionally allowed
 * so vite's full-page reloads keep working. Everything else — remote http(s),
 * file://, even loopback http in production — is denied.
 */
function isAllowedNavigationTarget(url: string): boolean {
  if (!url.startsWith('app://')) {
    const dev = devStartUrl();
    if (dev === undefined) return false;
    try {
      return new URL(url).origin === new URL(dev).origin;
    } catch {
      return false;
    }
  }
  const segments = appRouteSegments(url);
  if (segments === null || segments[0] === 'training') return false;
  return true;
}

/** Directory of the compiled module (dist/main), valid under ESM. */
function moduleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

/** Renderer root packaged by electron-builder extraResources (renderer -> web_ui). */
function resolveRendererRoot(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'web_ui');
  }
  // Unpackaged run (electron . without packaging): the desktop:build staging
  // dir, two levels above the compiled dist/main module.
  return path.join(moduleDir(), '..', '..', 'renderer');
}

/**
 * Packs root for the app://training/<packId>/ player route (issue #81).
 * Operator override via TRAININGAPP_DESKTOP_PACKS_DIR (mirrors
 * TRAININGAPP_DESKTOP_STORE_PATH); installs default to <userData>/packs.
 * A future pack lifecycle extracts built pack zips into exactly this layout:
 * <packsRoot>/<packId>/{pack.json,index.sqlite,docs/,assets/player/}.
 */
function resolvePacksRoot(): string {
  const override = process.env.TRAININGAPP_DESKTOP_PACKS_DIR;
  if (override !== undefined && override.length > 0) return path.resolve(override);
  return path.join(app.getPath('userData'), 'packs');
}

/**
 * Create the one and only application window.
 *
 * Secure defaults are contractual (frozen spec, AC3):
 * contextIsolation/sandbox on, nodeIntegration/webviewTag off. Production
 * loads the packaged renderer via app://; dev mode (--dev argv or
 * ELECTRON_START_URL) loads the vite dev server instead.
 */
export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      // .cjs: sandboxed renderers only load CommonJS preloads (ESM preloads
      // require sandbox:false), and the .cjs extension is unambiguous under
      // this package's "type": "module".
      preload: path.join(moduleDir(), '..', 'preload', 'index.cjs'),
    },
  });
  win.once('ready-to-show', () => win.show());
  const webContentsId = win.webContents.id;
  win.webContents.on('destroyed', () => {
    const sender = auditSendersByWebContents.get(webContentsId);
    auditSendersByWebContents.delete(webContentsId);
    // Feedback cluster C: the destroyed renderer is removed from every pending
    // namespace-revocation waiter; waiters left with no live targets settle.
    removeDestroyedRendererFromRevokeWaiters(webContentsId);
    const store = getCurrentStore();
    if (sender === undefined || store === null) return;
    try {
      if (removeOutboxSender(store, sender)) {
        for (const live of BrowserWindow.getAllWindows()) {
          live.webContents.send('audit:binding-invalidated', readOutboxBindingState(store));
        }
      }
    } catch (error) {
      console.warn('[audit] sender cleanup failed:', error instanceof Error ? error.name : String(error));
    }
  });
  // Navigation lockdown (issue #60, AC4): the only renderer-initiated
  // navigations are app:// targets (plus the dev server origin in dev mode);
  // window.open is denied outright — no popups, no new windows, ever.
  // NOTE: the window-open handler lives on webContents (the only surface that
  // exists in Electron >= 44 typings AND at runtime — verified by probe:
  // win.setWindowOpenHandler is undefined); will-navigate is webContents-native.
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigationTarget(url)) {
      event.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler((): { action: 'deny' } => ({ action: 'deny' }));
  // Surface load failures instead of leaving a silent blank/hidden window
  // (e.g. dev server down, renderer resources incomplete).
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    console.error(`[trainingapp-desktop] failed to load ${validatedURL || '(no url)'}: ${errorDescription} (${errorCode})`);
    win.show();
  });
  // Diagnostics capture (issue #248, AC6): render-process-gone and
  // preload-error are NOT console-covered elsewhere (did-fail-load above is,
  // and is captured through the logging console wrapper — no double wiring).
  attachRendererCapture(win);
  const url = devStartUrl() ?? 'app://index.html';
  win.loadURL(url).catch(() => { /* failure surfaced via did-fail-load above */ });
  mainWindow = win;
  return win;
}

/**
 * Claim the single-instance lock. Returns false when another instance owns
 * it; that other instance is already focused by its second-instance handler,
 * so this process quits immediately.
 */
export function acquireSingleInstanceLock(): boolean {
  const acquired = app.requestSingleInstanceLock();
  if (!acquired) {
    app.quit();
  }
  return acquired;
}

/** Focus/restore the existing window when a second launch is attempted. */
export function registerSecondInstanceHandler(): void {
  app.on('second-instance', () => {
    const win = mainWindow ?? BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (typeof win.isMinimized === 'function' && win.isMinimized()) {
      win.restore();
    }
    win.focus();
  });
}

/** Application entry point. Idempotent per process. */
export function bootstrap(): void {
  // Must precede the ready event.
  registerAppSchemePrivileges();
  if (!acquireSingleInstanceLock()) return;
  registerSecondInstanceHandler();

  app.whenReady().then(async () => {
    // Renderer permission policy (issue #276 AC4): deny-by-default request +
    // check handlers on the default session, registered FIRST so they are in
    // place before any BrowserWindow (and so before any renderer) exists.
    registerPermissionHandlers(session.defaultSession);
    // GPU probe launcher (issue #276 G3b): the probe child runs as an Electron
    // utilityProcess. The packaged runAsNode fuse disables the old
    // ELECTRON_RUN_AS_NODE spawn, and gpu-probe.ts stays electron-free, so the
    // electron-aware entry registers the launcher (utilityProcess.fork is only
    // callable after ready). stdout is discarded (the report rides parentPort);
    // stderr is piped for the failure detail.
    setGpuProbeForkFn((modulePath, args) =>
      utilityProcess.fork(modulePath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        serviceName: 'TrainingApp GPU probe',
      }) as unknown as GpuProbeChildProcess,
    );
    // Workbook parser launcher (issue #319 AC1): the untrusted-workbook parse
    // runs as a utilityProcess child — same seam and packaging path as the
    // GPU probe, so a poisoned workbook can only ever kill the child. Ingest
    // cannot start before ready (the backend host boots after this block), so
    // no real upload can hit the unregistered refusal. utilityProcess.kill()
    // takes no signal and is forceful.
    setXlsxWorkerForkFn((modulePath, args) =>
      utilityProcess.fork(modulePath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        serviceName: 'TrainingApp workbook parser',
      }) as unknown as XlsxWorkerChild,
    );
    // Pack-archive extractor launcher (issue #320 AC3): untrusted pack-zip
    // extraction (POST /packs/install) runs as a utilityProcess child on
    // the same seam, so a poisoned pack archive can only ever kill the child.
    setPackWorkerForkFn((modulePath, args) =>
      utilityProcess.fork(modulePath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        serviceName: 'TrainingApp pack extractor',
      }) as unknown as PackWorkerChild,
    );
    // Document parser launcher (issue #320 AC1): the untrusted .docx / .pptx /
    // .pdf parse (and the .docx/.pptx zip-bomb cap) runs as a utilityProcess
    // child beside the workbook parser — same seam, same packaging path, so a
    // poisoned or hanging document can only ever kill or wedge the child.
    setDocWorkerForkFn((modulePath, args) =>
      utilityProcess.fork(modulePath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        serviceName: 'TrainingApp document parser',
      }) as unknown as DocWorkerChild,
    );
    // Packaged-smoke evidence leg (issue #276 G3b; opt-in env, see
    // desktop/scripts/packaged-smoke.mjs step 8): one device-only probe through
    // the utilityProcess launcher, its report + exit recorded under userData.
    if (process.env[GPU_PROBE_SMOKE_ENV] === '1') {
      void runGpuProbeSmokeLeg(app.getPath('userData'));
    }
    // Transport security (issue #60, B2): resolve config, mint the per-launch
    // token (main-process memory only), serve it to the renderer ONLY through
    // this IPC handler, and construct the loopback gate that B3's backend
    // host MUST mount in front of every route (docs/security/desktop.md).
    const securityConfig = resolveSecurityConfig();
    initializeLaunchToken();
    ipcMain.handle('desktop:get-token', () => getLaunchToken());
    initializeTransportSecurity({
      token: getLaunchToken(),
      tokenHeaderName: securityConfig.tokenHeaderName,
      allowedOrigins: securityConfig.allowedOrigins,
    });
    if (getLoopbackGuard() === null) {
      // Fail fast and audibly rather than booting an unguarded transport.
      console.error('[trainingapp-desktop] transport security failed to initialize; refusing to start');
      app.quit();
      return;
    }
    // Backend host (issue #61, B3): start the guarded loopback listener behind
    // the B2 guard, selected by backend.mode (node default per ADR-0003).
    // B4-B9 import ONLY desktop/main/backend/index.js — never this wiring.
    let backendHost: BackendHost | null = null;
    let backendHandle: BackendHandle | null = null;
    // B6 (issue #64): profile-scoped store layout per ADR-0006 —
    // <userData>/profiles/default/store.sqlite by default; legacy B5 stores
    // under <userData>/store/store.db are migrated (atomic rename) on first
    // B6 launch. Backups live under <userData>/backups.
    const userDataPath = app.getPath('userData');
    let storePath: string;
    try {
      migrateLegacyStoreLayout(userDataPath);
      // TRAININGAPP_DESKTOP_STORE_PATH: the same seam the headless dev-server
      // honors (dev-server.ts) and the Playwright-under-Electron suite relies
      // on for per-test store isolation; absent, the ADR-0006 profile layout
      // applies (<userData>/profiles/default/store.sqlite).
      const explicitStorePath = process.env.TRAININGAPP_DESKTOP_STORE_PATH;
      storePath =
        explicitStorePath !== undefined && explicitStorePath.length > 0
          ? path.resolve(explicitStorePath)
          : resolveProfileLayout({ userDataPath }).storePath;
    } catch (err) {
      console.error('[trainingapp-desktop] profile resolution failed:', err instanceof Error ? err.message : err);
      app.quit();
      return;
    }
    // Diagnostics phase 2 (issue #248): the single-instance lock is owned and
    // storePath is derived, so the level sidecar can be read and the file sink
    // activated (phase-1 buffer flushed, boot entry, IPC registered) BEFORE
    // the backend starts and long before the renderer loads. A second
    // instance never reaches this point — it never touches the primary's log.
    activateDiagnosticsLogging({ userDataPath, storePath });
    const backupsDir = path.join(userDataPath, 'backups');
    // E1 (issue #84): startup integrity gate. Runs BEFORE engine construction
    // (the per-profile model overrides it derives are constructor-only seams)
    // and refuses backend start on any packaged verification failure, naming
    // the specific file with expected/actual. Dev builds without a staged
    // manifest skip by design; a dev-present manifest (e.g.
    // TRAININGAPP_DESKTOP_MANIFEST) is verified and REPORTED, never fatal.
    const integrity = runStartupIntegrityCheck({
      isPackaged: app.isPackaged,
      resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
      repoRoot: process.env.TRAININGAPP_DESKTOP_REPO_ROOT ?? path.join(moduleDir(), '..', '..', '..'),
      env: process.env,
    });
    if (integrity.decision === 'report' && integrity.failures.length > 0) {
      console.error('[trainingapp-desktop] integrity (dev, non-fatal):');
      for (const failure of integrity.failures) console.error(`  ${formatFailure(failure)}`);
    } else if (integrity.decision === 'report') {
      // Clean dev-present verification: say so AND that the bridge stayed
      // unarmed (review PRR-127 — silent no-output read as "honored").
      console.log('[trainingapp-desktop] integrity (dev): manifest verified clean; packaged bridge NOT armed (packaged-only)');
    }
    if (integrity.decision === 'block') {
      console.error('[trainingapp-desktop] installed resources failed integrity verification; refusing to start the backend:');
      for (const failure of integrity.failures) console.error(`  ${formatFailure(failure)}`);
      // console.error alone is invisible in a packaged Electron app (the
      // onGiveUp precedent below): surface the named failures audibly too.
      const lines = integrity.failures
        .slice(0, 5)
        .map((failure) => `${failure.path}\n  ${failure.reason}\n  expected: ${failure.expected}\n  actual: ${failure.actual}`)
        .join('\n\n');
      const more =
        integrity.failures.length > 5 ? `\n\n…and ${integrity.failures.length - 5} more (see logs)` : '';
      dialog.showErrorBox(
        'TrainingApp cannot start',
        `Installed resource files failed integrity verification.\n\n${lines}${more}\n\nReinstall the application.`,
      );
      app.quit();
      return;
    }
    if (integrity.decision === 'pass') {
      // Packaged→runtime bridge (fail-closed precedence: in packaged builds
      // the VERIFIED manifest locations win over any pre-set env override).
      const seamValues: [string, string | undefined][] = [
        ['TRAININGAPP_EMBEDDING_MODEL_DIR', integrity.modelDirs.embedder],
        ['TRAININGAPP_RERANKER_MODEL_DIR', integrity.modelDirs.reranker],
      ];
      for (const [name, value] of seamValues) {
        if (value === undefined) continue;
        const existing = process.env[name];
        if (existing !== undefined && existing.length > 0 && path.resolve(existing) !== path.resolve(value)) {
          console.warn(`[trainingapp-desktop] integrity: packaged manifest overrides ${name} (was ${existing})`);
        }
        process.env[name] = value;
      }
    }
    // E2 (issue #85): the engine reference is kept so the wizard can read
    // per-profile model paths (modelStatus) for the RAM-gate estimate.
    // universal-provider-settings-overhaul: the external model API key lives
    // ONLY in this safeStorage-backed store (<profileDir>/secrets.bin,
    // ciphertext only); the airgap flag comes from the installer resources
    // manifest (missing => false; TRAININGAPP_AIRGAP=1 can only tighten it).
    const externalAirgap = integrity.manifest?.airgap === true;
    const models: { quality?: string; fast?: string; medical?: string } = {};
    if (integrity.decision === 'pass') {
      if (integrity.modelDirs.engineQuality !== undefined &&
          !integrity.manifest?.models.some(m => m.group === 'llm-quality' && m.id === 'medgemma-2-e4b-it')) {
        models.quality = integrity.modelDirs.engineQuality;
      } else if (integrity.modelDirs.engineQuality) {
        // A previous pilot installer used the Quality slot for MedGemma.
        models.medical = integrity.modelDirs.engineQuality;
      }
      if (integrity.modelDirs.engineMedical !== undefined) models.medical = integrity.modelDirs.engineMedical;
      if (integrity.modelDirs.engineFast !== undefined) models.fast = integrity.modelDirs.engineFast;
    }
    const startup = buildProductionStartup({
      userDataPath,
      storePath,
      externalAirgap,
      secretStore: createSafeStorageSecretStore({
        safeStorage,
        filePath: path.join(path.dirname(storePath), 'secrets.bin'),
      }),
      token: getLaunchToken(),
      tokenHeaderName: securityConfig.tokenHeaderName,
      allowedOrigins: securityConfig.allowedOrigins,
      mode: resolveBackendMode({ env: process.env }),
      models,
      packsRoot: resolvePacksRoot(),
      storeBackupsDir: backupsDir,
      onIngestProgress: (event) => {
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send('ingest:progress', event);
      },
      onMemoryEvent: (event) => {
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send('memory:event', event);
      },
      onAuditPending: (payload) => {
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send('audit:pending', payload);
      },
      onStoreCorruption: async (info) => {
        const choice = await dialog.showMessageBox({
          type: 'error',
          title: 'TrainingApp store corrupted',
          message: 'Your local knowledge store is corrupted.',
          detail: info.message,
          buttons: ['Restore from backup', 'Start fresh'],
          defaultId: 0,
          cancelId: 1,
        });
        return choice.response === 0 ? 'restore' : 'fresh';
      },
      onGiveUp: (attempts) => {
        console.error(`[trainingapp-desktop] backend sidecar exhausted its restart budget (${attempts}); requests will fail until restart`);
        dialog.showErrorBox(
          'TrainingApp backend stopped',
          `The local answer engine exited repeatedly (${attempts} restarts) and gave up. Restart the app to try again.`,
        );
      },
    });
    const engine = resolveNodeEngine(process.env, startup.engineOverrides);
    try {
      backendHost = createBackendHost({ ...startup.hostConfig, engine });
      backendHandle = await backendHost.start();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error('[trainingapp-desktop] backend host failed to start:', detail);
      if (app.isPackaged) dialog.showErrorBox('TrainingApp could not start', detail);
      app.quit();
      return;
    }
    // Governance audit (#373): the main process owns durable sequence allocation
    // and renderer custody. Every delivery call is generation + sender scoped;
    // a foreign profile binding is never silently replaced by a stale tab.
    const requireAuditStore = () => {
      const store = getCurrentStore();
      if (store === null) throw new Error('governance store is unavailable');
      return store;
    };
    // PR #391 F-007: delivery/ack/clear must prove the calling webContents is
    // the one that bound this sender, matching subscribe/revoked-ack. The
    // claimed sender alone is enumerable through binding-state, so membership
    // in the sender set is not caller identity.
    const assertAuditCaller = createAuditCallerAssertion(auditSendersByWebContents);
    ipcMain.handle('desktop:audit:binding-state', () => readOutboxBindingState(requireAuditStore()));
    ipcMain.handle('desktop:audit:subscribe', async (event, prefix: unknown, sender: unknown, expectedEpoch: unknown) => {
      // Feedback cluster C: the SAME canonical-prefix rule desktop:audit:
      // revoke-namespace enforces gates the subscribe ingress. A prefix bound
      // outside ^[a-z0-9]{3,8}$ could never be targeted by a revocation,
      // stranding its custody rows with a renderer that never lets go.
      if (typeof prefix !== 'string' || !/^[a-z0-9]{3,8}$/.test(prefix) || !validAuditSender(sender) ||
          typeof expectedEpoch !== 'number' || !Number.isInteger(expectedEpoch) || expectedEpoch < 0) {
        throw new Error('audit subscribe requires a canonical profile prefix (^[a-z0-9]{3,8}$), sender, and observed epoch');
      }
      const store = requireAuditStore();
      const state = readOutboxBindingState(store);
      let bindEpoch: number | undefined = expectedEpoch;
      if (state.prefix !== null && state.prefix !== prefix) {
        if (/^[a-z0-9]{3,8}$/.test(state.prefix)) {
          throw new Error('audit outbox is bound to a different active profile');
        }
        // Feedback cluster F-004: the persisted lease is MALFORMED — bound
        // before this ingress enforced ^[a-z0-9]{3,8}$, no canonical subscribe
        // can ever match it and desktop:audit:revoke-namespace refuses a
        // noncanonical argument, so NO renderer path can release it (custody
        // wedged). Clear it here: revokeOutboxNamespace advances
        // generation/binding_epoch and rewrites the restart journal while
        // leaving the pending audit_outbox rows intact, then the valid profile
        // binds fresh and can still read and deliver those events.
        // F-004 closeout: the destructive revoke is a compare-and-swap on the
        // caller's OBSERVATION, so expectedEpoch must equal the epoch just
        // read in state — a caller acting on a stale observation (a concurrent
        // sender removal or revocation advanced the epoch after it) is
        // rejected BEFORE any binding or journal mutation; it re-reads and
        // retries fresh. The recovery bind then checks against the freshly
        // read post-revoke epoch (this revoke advances it) — a concurrent
        // writer that took the lease in the interim still refuses the bind
        // (or, if it bound a different canonical profile, is respected below).
        if (expectedEpoch !== state.epoch) {
          throw new Error('audit subscribe observed a stale epoch over the malformed lease');
        }
        revokeOutboxNamespace(store, state.prefix);
        const recovered = readOutboxBindingState(store);
        if (recovered.prefix !== null && recovered.prefix !== prefix && /^[a-z0-9]{3,8}$/.test(recovered.prefix)) {
          throw new Error('audit outbox is bound to a different active profile');
        }
        bindEpoch = recovered.epoch;
      }
      assertSenderNotOwnedElsewhere(auditSendersByWebContents, event.sender.id, sender);
      const bound = await bindOutboxBinding(store, prefix, sender, auditSendersByWebContents.get(event.sender.id), bindEpoch);
      auditSendersByWebContents.set(event.sender.id, sender);
      return bound;
    });
    ipcMain.handle('desktop:audit:pending', async (event, generation: unknown, sender: unknown) => {
      if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1 || !validAuditSender(sender)) {
        throw new Error('audit delivery requires a binding generation and sender');
      }
      assertAuditCaller(event, sender);
      return (await readOutboxPending(requireAuditStore(), generation, sender)).map((row) => ({
        eventId: row.event_id,
        event: row.event,
        subject: row.subject,
        occurredAt: row.occurred_at,
        seq: row.seq,
      }));
    });
    ipcMain.handle('desktop:audit:ack', async (event, eventId: unknown, generation: unknown, sender: unknown) => {
      if (typeof eventId !== 'string' || eventId.length === 0 || eventId.length > 200 ||
          typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1 || !validAuditSender(sender)) {
        throw new Error('audit acknowledgment requires an event id, generation, and sender');
      }
      assertAuditCaller(event, sender);
      await ackOutboxEvent(requireAuditStore(), generation, sender, eventId);
    });
    ipcMain.handle('desktop:audit:before-clear', async (event, generation: unknown, sender: unknown) => {
      if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1 || !validAuditSender(sender)) {
        throw new Error('audit clear requires a binding generation and sender');
      }
      assertAuditCaller(event, sender);
      const store = requireAuditStore();
      const state = readOutboxBindingState(store);
      if (state.generation !== generation || !state.senders.includes(sender)) {
        throw new Error('audit clear binding was superseded');
      }
      return captureClear(store);
    });
    ipcMain.on('audit:namespace-revoked-ack', (event, prefix: unknown) => {
      if (typeof prefix !== 'string') return;
      const waiter = namespaceRevokeWaiters.get(prefix);
      if (waiter === undefined) return;
      try {
        const store = requireAuditStore();
        const sender = auditSendersByWebContents.get(event.sender.id);
        if (sender !== undefined && readOutboxBindingState(store).prefix === prefix) {
          removeOutboxSender(store, sender);
        }
      } catch (error) {
        clearTimeout(waiter.timer);
        namespaceRevokeWaiters.delete(prefix);
        waiter.reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      waiter.targets.delete(event.sender.id);
      if (waiter.targets.size === 0) {
        clearTimeout(waiter.timer);
        namespaceRevokeWaiters.delete(prefix);
        waiter.resolve();
      }
    });
    ipcMain.handle('desktop:audit:revoke-namespace', async (_event, prefix: unknown) => {
      if (typeof prefix !== 'string' || !/^[a-z0-9]{3,8}$/.test(prefix)) {
        throw new Error('audit revoke requires a profile prefix');
      }
      const store = requireAuditStore();
      const before = readOutboxBindingState(store);
      const targets = new Set(
        [...auditSendersByWebContents.entries()]
          .filter(([, sender]) => before.prefix === prefix && before.senders.includes(sender))
          .map(([webContentsId]) => webContentsId),
      );
      const state = revokeOutboxNamespace(store, prefix);
      let acknowledged: Promise<void> | null = null;
      if (targets.size > 0) {
        acknowledged = new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            namespaceRevokeWaiters.delete(prefix);
            reject(new Error(`audit namespace revocation timed out waiting for ${targets.size} renderer(s)`));
          }, 3000);
          namespaceRevokeWaiters.set(prefix, { targets, timer, resolve, reject });
        });
      }
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('audit:namespace-revoked', { prefix, state });
      }
      // Deletion must not race a renderer that is still draining. A missing ack
      // fails the destructive operation closed; the lease is already revoked.
      await acknowledged;
      return state;
    });
    try {
      startup.hostConfig.auditSink?.emit({
        eventId: randomUUID(),
        event: 'app_start',
        subject: path.basename(path.dirname(storePath)) || 'default',
        occurredAt: Date.now(),
      });
    } catch (error) {
      console.warn('[audit] app_start capture failed:', error instanceof Error ? error.name : String(error));
    }
    app.once('before-quit', () => {
      try {
        startup.hostConfig.auditSink?.emit({
          eventId: randomUUID(),
          event: 'app_stop',
          subject: path.basename(path.dirname(storePath)) || 'default',
          occurredAt: Date.now(),
        });
      } catch (error) {
        console.warn('[audit] app_stop capture failed:', error instanceof Error ? error.name : String(error));
      }
    });
    // Port discovery for B9 (renderer integration): the ONLY channel the
    // backend address takes to the renderer — never web storage, never a URL.
    ipcMain.handle('desktop:get-backend', () => backendHandle);
    // B6 (issue #64): manual backup entry point (renderer-reachable; B9 adds
    // UI). Uses the same validated backup path as automatic recovery.
    ipcMain.handle('desktop:store-backup', async () => {
      const nodeHost = backendHost as NodeBackendHost | null;
      if (nodeHost === null || typeof nodeHost.createStoreBackup !== 'function') {
        return { ok: false as const, detail: 'backend host is not the node backend' };
      }
      return nodeHost.createStoreBackup(backupsDir);
    });
    // ---- E5 (issue #88): signed update channels (default OFF) --------------
    // Offline-first posture (.swarm/spec-snapshot.md): the opt-in gate runs
    // BEFORE anything networked. The opt-in state lives in the profile dir
    // next to first-run.json (review F-001: storePath is the store.sqlite
    // FILE — the DIRECTORY is path.dirname(storePath), matching the
    // first-run-store/settings-store convention); the checker rides the
    // loopback API for installed versions and applies pack updates through
    // POST /packs/install so the C8 guards and the supersede/rollback
    // semantics apply unchanged. App-binary updates are detect + notify only
    // (ADR-0010 manual channel: in-app notice -> operator downloads via the
    // allowlisted external-open handler and runs the installer per
    // docs/updates.md).
    const updatesProfileDir = path.dirname(storePath);
    interface UpdatesStatusPayload {
      optIn: boolean;
      feedUrl: string;
      checkedAt: string | null;
      candidates: PackUpdateCandidate[];
      refused: Array<{ packId: string; version: string; reason: string }>;
      error: string | null;
      appUpdate: AppUpdateCandidate | null;
      lastApply: {
        packId: string;
        applied: boolean;
        version?: string;
        reason?: string;
        appliedAt: string;
      } | null;
    }
    const updatesFeedUrl = (): string => {
      const state = loadUpdatesState(updatesProfileDir);
      return state.feedFile !== undefined ? 'pack-feed.json' : state.feedUrl ?? DEFAULT_UPDATE_FEED_URL;
    };
    const emptyUpdatesStatus = (): UpdatesStatusPayload => ({
      optIn: loadUpdatesState(updatesProfileDir).optIn,
      feedUrl: updatesFeedUrl(),
      checkedAt: null,
      candidates: [],
      refused: [],
      error: null,
      appUpdate: null,
      lastApply: null,
    });
    let updatesStatus: UpdatesStatusPayload = emptyUpdatesStatus();
    const pushUpdatesStatus = (): void => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('updates:available', updatesStatus);
      }
    };
    const installedPackRecords = async (): Promise<Array<{ packId: string; version: string }>> => {
      // Loopback GET /packs with the per-launch token — the same surface the
      // renderer uses; no new API contract route is introduced (E1/E5 note).
      const response = await fetch(`${backendHandle.url}/packs`, {
        headers: { [DEFAULT_TOKEN_HEADER_NAME]: getLaunchToken() },
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error(`GET /packs answered HTTP ${response.status}`);
      const body = (await response.json()) as {
        packs: Array<{ pack_id: string; version: string; active?: boolean }>;
      };
      // ACTIVE rows only (review F-004): superseded versions are retained,
      // and diffing against the lowest retained version resurrected the same
      // update forever. The update diff is defined against the ACTIVE version.
      return body.packs
        .filter((pack) => pack.active !== false)
        .map((pack) => ({ packId: pack.pack_id, version: pack.version }));
    };
    let lastOutcomeEntries: Record<string, import('./update-checker.js').FeedVersionEntry> = {};
    // Single-flight guard (review F-014): only the newest check may commit
    // results — a slower stale check (boot vs check-now vs toggle) is dropped
    // instead of clobbering newer state.
    let updateCheckGeneration = 0;
    const performUpdateCheck = async (generation: number): Promise<void> => {
      const state = loadUpdatesState(updatesProfileDir);
      if (!state.optIn) return;
      const fetchConfiguredFeed = async (url: string) => {
        if (state.feedFile === undefined) return fetchSignedFeed(url);
        return readPackFeedFiles(state.feedFile);
      };
      const outcome = await runUpdateCheck(
        state,
        await installedPackRecords(),
        { fetchFeed: fetchConfiguredFeed },
        [UPDATE_FEED_PUBLIC_KEY],
      );
      if (outcome.skipped) return;
      if (generation !== updateCheckGeneration) return; // a newer check superseded this one
      lastOutcomeEntries = outcome.entries ?? {};
      updatesStatus = {
        optIn: true,
        feedUrl: updatesFeedUrl(),
        checkedAt: new Date().toISOString(),
        candidates: outcome.candidates,
        refused: outcome.refused,
        error: outcome.error ?? null,
        appUpdate:
          outcome.feed !== undefined && outcome.error === undefined
            ? checkAppUpdateVerified(outcome.feed, app.getVersion(), [UPDATE_FEED_PUBLIC_KEY])
            : null,
        lastApply: updatesStatus.lastApply,
      };
      pushUpdatesStatus();
    };
    ipcMain.handle('desktop:updates:status', () => updatesStatus);
    ipcMain.handle('desktop:updates:set-opt-in', async (_event, enabled: unknown) => {
      if (typeof enabled !== 'boolean') {
        return { ok: false as const, detail: 'opt-in must be a boolean' };
      }
      try {
        const current = loadUpdatesState(updatesProfileDir);
        saveUpdatesState(updatesProfileDir, {
          optIn: enabled,
          ...(current.feedUrl !== undefined ? { feedUrl: current.feedUrl } : {}),
          ...(current.feedFile !== undefined ? { feedFile: current.feedFile } : {}),
        });
      } catch (err) {
        // F-016: mirror check-now's structured failure instead of rejecting
        // the IPC promise with a raw error string.
        const detail = `could not persist the updates setting: ${err instanceof Error ? err.message : String(err)}`;
        updatesStatus = { ...updatesStatus, error: detail };
        pushUpdatesStatus();
        return { ok: false as const, detail, status: updatesStatus };
      }
      // Invalidate any in-flight check: its results belong to the old state.
      updateCheckGeneration += 1;
      updatesStatus = emptyUpdatesStatus();
      if (enabled) {
        const generation = updateCheckGeneration;
        try {
          await performUpdateCheck(generation);
        } catch (err) {
          if (generation !== updateCheckGeneration) {
            return { ok: true as const, status: updatesStatus, persisted: true as const };
          }
          updatesStatus = {
            ...updatesStatus,
            error: err instanceof Error ? err.message : String(err),
            checkedAt: new Date().toISOString(),
          };
          pushUpdatesStatus();
          // Issue #366 (WI5): saveUpdatesState committed (line 611) even
          // though the follow-up check failed - the marker distinguishes the
          // two facts so the renderer's audit producer logs a committed
          // opt-in regardless of the check result (never keyed on `ok`).
          return { ok: false as const, detail: updatesStatus.error ?? 'update check failed', status: updatesStatus, persisted: true as const };
        }
      } else {
        pushUpdatesStatus();
      }
      return { ok: true as const, status: updatesStatus, persisted: true as const };
    });
    let feedSelectionGeneration = 0;
    let confirmingCustomFeed = false;
    ipcMain.handle('desktop:updates:set-feed', async (event, feedUrl: unknown) => {
      if (feedUrl !== null && typeof feedUrl !== 'string') {
        return { ok: false as const, detail: 'feed URL must be HTTPS or null' };
      }
      let normalizedFeedUrl: string | undefined;
      if (typeof feedUrl === 'string') {
        if (feedUrl.length > 2048) return { ok: false as const, detail: 'feed URL is too long' };
        let parsed: URL;
        try {
          parsed = new URL(feedUrl);
        } catch {
          return { ok: false as const, detail: 'feed URL is not valid' };
        }
        if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
          return { ok: false as const, detail: 'feed URL must use HTTPS without credentials' };
        }
        normalizedFeedUrl = parsed.href;
      }
      try {
        let current = loadUpdatesState(updatesProfileDir);
        if (normalizedFeedUrl !== undefined && normalizedFeedUrl !== DEFAULT_UPDATE_FEED_URL
            && normalizedFeedUrl !== current.feedUrl) {
          if (confirmingCustomFeed) {
            return { ok: false as const, detail: 'An update feed confirmation is already open.' };
          }
          confirmingCustomFeed = true;
          const selectionGeneration = feedSelectionGeneration;
          try {
            const options: Electron.MessageBoxOptions = {
              type: 'question',
              title: 'Confirm custom update feed',
              message: 'Use this HTTPS address to check for updates?',
              detail: normalizedFeedUrl,
              buttons: ['Cancel', 'Use this feed'],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            };
            const window = BrowserWindow.getAllWindows().find((win) => win.webContents === event?.sender);
            const choice = window === undefined
              ? await dialog.showMessageBox(options)
              : await dialog.showMessageBox(window, options);
            if (choice.response !== 1) {
              return { ok: false as const, cancelled: true as const, detail: 'Update feed selection cancelled.' };
            }
            const latest = loadUpdatesState(updatesProfileDir);
            if (selectionGeneration !== feedSelectionGeneration
                || latest.feedUrl !== current.feedUrl || latest.feedFile !== current.feedFile) {
              return { ok: false as const, detail: 'The update feed changed during confirmation.' };
            }
            current = latest;
          } finally {
            confirmingCustomFeed = false;
          }
        }
        saveUpdatesState(updatesProfileDir, {
          optIn: current.optIn,
          ...(normalizedFeedUrl === undefined ? {} : { feedUrl: normalizedFeedUrl }),
        });
      } catch {
        return { ok: false as const, detail: 'could not save the update feed setting' };
      }
      feedSelectionGeneration += 1;
      updateCheckGeneration += 1;
      lastOutcomeEntries = {};
      updatesStatus = emptyUpdatesStatus();
      pushUpdatesStatus();
      return {
        ok: true as const,
        source: feedUrl === null ? 'default' as const : 'https' as const,
      };
    });
    ipcMain.handle('desktop:updates:pick-feed', async (event) => {
      const selectionGeneration = feedSelectionGeneration;
      const selectedFrom = loadUpdatesState(updatesProfileDir);
      try {
        const window = BrowserWindow.getAllWindows().find((win) => win.webContents === event?.sender);
        const choice = window === undefined
          ? await dialog.showOpenDialog({
              title: 'Select a signed pack-feed.json',
              properties: ['openFile'],
              filters: [{ name: 'Signed pack feed', extensions: ['json'] }],
            })
          : await dialog.showOpenDialog(window, {
              title: 'Select a signed pack-feed.json',
              properties: ['openFile'],
              filters: [{ name: 'Signed pack feed', extensions: ['json'] }],
            });
        if (choice.canceled) return { ok: false as const, cancelled: true as const };
        const current = loadUpdatesState(updatesProfileDir);
        if (selectionGeneration !== feedSelectionGeneration
            || current.feedUrl !== selectedFrom.feedUrl || current.feedFile !== selectedFrom.feedFile) {
          return { ok: false as const, cancelled: true as const, detail: 'The update feed changed while the picker was open.' };
        }
        const selectedPath = choice.filePaths[0];
        if (selectedPath === undefined || path.basename(selectedPath).toLowerCase() !== 'pack-feed.json') {
          return { ok: false as const, detail: 'select a file named pack-feed.json' };
        }
        const signedFeed = readPackFeedFiles(selectedPath);
        const feedSignature = verifyPackFeedSignature(
          signedFeed.feedBytes,
          signedFeed.signatureBytes,
          [UPDATE_FEED_PUBLIC_KEY],
        );
        if (!feedSignature.ok) {
          return { ok: false as const, detail: feedSignature.detail ?? 'selected pack feed failed trust validation' };
        }
        let parsed: unknown;
        try {
          const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(signedFeed.feedBytes);
          parsed = JSON.parse(text);
        } catch {
          return { ok: false as const, detail: 'selected pack-feed.json is not valid JSON' };
        }
        const provenance = validateSignedFeedDocument(parsed, [UPDATE_FEED_PUBLIC_KEY]);
        if (!provenance.ok) return { ok: false as const, detail: provenance.detail ?? 'selected pack feed failed trust validation' };
        try {
          saveUpdatesState(updatesProfileDir, { optIn: current.optIn, feedFile: path.resolve(selectedPath) });
        } catch {
          return { ok: false as const, detail: 'could not save the selected pack feed setting' };
        }
        feedSelectionGeneration += 1;
        updateCheckGeneration += 1;
        lastOutcomeEntries = {};
        updatesStatus = emptyUpdatesStatus();
        pushUpdatesStatus();
        return { ok: true as const, source: 'local' as const, filename: 'pack-feed.json' as const };
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'could not select a trusted pack feed';
        return { ok: false as const, detail: /pack-feed\.json|signature|schema|HTTPS|feed document/i.test(detail) ? detail : 'could not select a trusted pack feed' };
      }
    });
    ipcMain.handle('desktop:packs:install-from-picker', async () => {
      try {
        const focusedWindow = BrowserWindow.getFocusedWindow();
        const choice = focusedWindow === null
          ? await dialog.showOpenDialog({
              title: 'Install a Knowledge Pack',
              properties: ['openFile'],
              filters: [{ name: 'Knowledge Pack ZIP', extensions: ['zip'] }],
            })
          : await dialog.showOpenDialog(focusedWindow, {
              title: 'Install a Knowledge Pack',
              properties: ['openFile'],
              filters: [{ name: 'Knowledge Pack ZIP', extensions: ['zip'] }],
            });
        if (choice.canceled) return { ok: false as const, cancelled: true as const };
        const archivePath = choice.filePaths[0];
        if (archivePath === undefined) return { ok: false as const, detail: 'no pack archive was selected' };
        let info: ReturnType<typeof lstatSync>;
        try {
          info = lstatSync(archivePath);
        } catch {
          return { ok: false as const, detail: 'selected pack archive is unavailable' };
        }
        if (!info.isFile() || info.isSymbolicLink()) return { ok: false as const, detail: 'selected pack archive must be a regular file' };
        if (info.size <= 0 || info.size > MAX_PACK_ARCHIVE_BYTES) {
          return { ok: false as const, detail: `pack archive must be between 1 byte and ${MAX_PACK_ARCHIVE_BYTES} bytes` };
        }
        const filename = path.basename(archivePath);
        if (!filename.toLowerCase().endsWith('.zip')) return { ok: false as const, detail: 'pack install accepts .zip archives only' };
        const installed = await loopbackPackInstallerFile(
          backendHandle.url,
          getLaunchToken(),
          DEFAULT_TOKEN_HEADER_NAME,
        )(archivePath, filename);
        return { ok: true as const, packId: installed.packId, version: installed.version };
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'pack install failed';
        return { ok: false as const, detail: /HTTP \d+|signature|zip|archive|pack install|file cap|loopback|upload|identity|JSON/i.test(detail) ? detail : 'pack install failed' };
      }
    });
    ipcMain.handle('desktop:updates:check-now', async () => {
      if (!loadUpdatesState(updatesProfileDir).optIn) {
        return { ok: false as const, detail: 'update checks are disabled (opt-in required)' };
      }
      const generation = ++updateCheckGeneration;
      try {
        await performUpdateCheck(generation);
        return { ok: true as const, status: updatesStatus };
      } catch (err) {
        if (generation !== updateCheckGeneration) return { ok: true as const, status: updatesStatus };
        updatesStatus = { ...updatesStatus, error: err instanceof Error ? err.message : String(err), checkedAt: new Date().toISOString() };
        pushUpdatesStatus();
        return { ok: false as const, detail: updatesStatus.error ?? 'update check failed' };
      }
    });
    // Per-pack in-flight lock (review F-015): a second concurrent apply for
    // the same pack is rejected instead of racing a duplicate download+install.
    const appliesInFlight = new Set<string>();
    ipcMain.handle('desktop:updates:apply', async (_event, packId: unknown) => {
      if (typeof packId !== 'string') {
        return { ok: false as const, detail: 'packId must be a string' };
      }
      if (!loadUpdatesState(updatesProfileDir).optIn) {
        return { ok: false as const, detail: 'update checks are disabled (opt-in required)' };
      }
      if (appliesInFlight.has(packId)) {
        return { ok: false as const, detail: `an update for ${packId} is already in progress` };
      }
      const entry = lastOutcomeEntries[packId];
      const candidate = updatesStatus.candidates.find((update) => update.packId === packId);
      if (entry === undefined || candidate === undefined) {
        return { ok: false as const, detail: 'no verified update candidate for this pack; run a check first' };
      }
      appliesInFlight.add(packId);
      let result;
      try {
        result = await applyPackUpdate(
          candidate,
          entry,
          {
            downloadArtifactFile: downloadArtifactFileWithElectron,
            installZipFile: loopbackPackInstallerFile(backendHandle.url, getLaunchToken(), DEFAULT_TOKEN_HEADER_NAME),
          },
          [UPDATE_FEED_PUBLIC_KEY],
        );
      } finally {
        appliesInFlight.delete(packId);
      }
      updatesStatus = {
        ...updatesStatus,
        lastApply: {
          packId,
          applied: result.applied,
          version: result.version,
          reason: result.reason,
          appliedAt: new Date().toISOString(),
        },
      };
      if (result.applied) {
        // F-024: remove only the APPLIED version's candidate — a newer
        // candidate for the same pack published by a concurrent check stays
        // offerable instead of being silently dropped.
        updatesStatus.candidates = updatesStatus.candidates.filter(
          (update) => !(update.packId === packId && update.availableVersion === result.version),
        );
        if (lastOutcomeEntries[packId]?.version === result.version) {
          delete lastOutcomeEntries[packId];
        }
      }
      pushUpdatesStatus();
      return { ok: result.applied, detail: result.reason, status: updatesStatus };
    });
    // Allowlisted external open for the app-update notice (review F-008/PRR-008):
    // the renderer's window-open and navigation are deny-all by design, so the
    // only way to act on a download URL is this handler — restricted to the
    // project's GitHub Releases host. shell is imported at the top of the file.
    ipcMain.handle('desktop:updates:open-external', async (_event, url: unknown) => {
      if (typeof url !== 'string') {
        return { ok: false as const, detail: 'url must be a string' };
      }
      const allowedPrefixes = [
        'https://github.com/ZaxbyHub/trainingapp/',
        'https://objects.githubusercontent.com/',
      ];
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { ok: false as const, detail: 'url is not a valid URL' };
      }
      if (parsed.protocol !== 'https:' || !allowedPrefixes.some((p) => parsed.href.startsWith(p))) {
        return { ok: false as const, detail: 'url is outside the allowlisted update hosts' };
      }
      await shell.openExternal(parsed.href);
      return { ok: true as const };
    });
    // Boot-time check only when opted in (the state read is local; no network
    // happens otherwise). Renderer surfaces pull desktop:updates:status on
    // mount, so a notice is never lost to a boot/window race (ADR-0010).
    if (loadUpdatesState(updatesProfileDir).optIn) {
      const generation = ++updateCheckGeneration;
      performUpdateCheck(generation).catch((err: unknown) => {
        if (generation !== updateCheckGeneration) return;
        console.error('[trainingapp-desktop] update check failed:', err instanceof Error ? err.message : err);
      });
    }
    // ---- E2 (issue #85): first-run validation wizard -----------------------
    // Same registration discipline as desktop:get-backend: the handlers exist
    // only after the backend host started; the renderer client treats a
    // missing handler as "backend not ready yet".
    const devRepoRoot = (): string =>
      process.env.TRAININGAPP_DESKTOP_REPO_ROOT ?? path.join(moduleDir(), '..', '..', '..');
    const licensesPath = (): string | null => {
      if (app.isPackaged) return path.join(process.resourcesPath, 'docs', 'licenses.md');
      const root = devRepoRoot();
      return path.join(root, 'docs', 'licenses.md');
    };
    // Load + verify the integrity manifest (E1 contract, #84). `staged:false`
    // is NOT an error — dev/CI trees and pre-E1 packaged builds have none;
    // the fail-closed decision belongs to the caller. Extracted into
    // first-run/wizard-manifest.ts (#131 item 3): the full sha256 pass is
    // cached per (manifestPath, mtime), so boot push / status polls /
    // activate-packs share one hash pass per manifest change, while callers
    // that must re-hash (the completion handler's TOCTOU re-verify) pass
    // {fresh: true}.
    const { wizardManifest } = createWizardManifest({
      isPackaged: app.isPackaged,
      resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
      repoRoot: devRepoRoot(),
      userDataPath,
    });
    // Manifest-controlled dir (PRR-001): containment-checked join; null when
    // the entry tries to escape the manifest's packs directory.
    const packEntryDir = (
      manifestDir: string,
      entry: { id: string; version?: string; dir?: string },
    ): string | null =>
      containedJoin(path.join(manifestDir, 'packs'), entry.dir ?? `${entry.id}-${entry.version ?? ''}`);
    const buildFirstRunStatus = async (opts?: { fresh?: boolean }) => {
      const freeBytes = resolveFreeRamBytes(process.env);
      const modelStatus =
        typeof engine.modelStatus === 'function' ? engine.modelStatus() : null;
      const engineName = modelStatus?.engine ?? 'unknown';
      const modelBytesFor = (profile: 'quality' | 'fast'): { path: string; bytes: number } | null => {
        const entry = modelStatus?.models?.[profile];
        if (entry === undefined || !entry.present || typeof entry.path !== 'string') return null;
        try {
          return { path: entry.path, bytes: statSync(entry.path).size };
        } catch {
          return null;
        }
      };
      const qualityBytes = modelBytesFor('quality');
      const fastBytes = modelBytesFor('fast');
      // One wizardManifest() per status invocation: results are cached per
      // (manifestPath, mtime) (#131 item 3, subsuming PRR-002's within-status
      // sharing), so repeated status calls on a CLEAN tree cost a stat, not a
      // hash pass; the completion handler passes {fresh: true} for its TOCTOU
      // re-verify. A FAILED verify is never cached (issue #175: the repair
      // must converge), so while failures persist every status call re-hashes
      // the staged tree (~2.4s, main thread) — accepted by #175 so the
      // wizard cannot wedge on a cached failure.
      const wm = wizardManifest(opts);
      // RAM-gate sizes: the staged file's real size when present, otherwise
      // the manifest's declared size for the group (a quality model that has
      // not been staged yet still gets an honest gate at first run).
      const gateSizes = {
        qualityFileBytes:
          qualityBytes?.bytes ?? (wm.manifest !== null &&
            !wm.manifest.models.some(m => m.group === 'llm-quality' && m.id === 'medgemma-2-e4b-it')
            ? manifestGroupBytes(wm.manifest, 'llm-quality') : undefined),
        fastFileBytes:
          fastBytes?.bytes ?? (wm.manifest !== null ? manifestGroupBytes(wm.manifest, 'llm-fast') : undefined),
      };
      // PRR-105: the wizard's recommendation must not contradict the
      // runtime's CPU-only rule — a probed CPU-only verdict forces fast here
      // exactly as effectiveProfile() does at query time.
      // Issue #246 (AC4, rev-3 critic R3-6): consume ONLY validated verdict
      // state. The module holder carries verdicts published THIS lifecycle —
      // the boot-admission flight's validated verdict, but ALSO the engine's
      // own automatic-load CPU downgrade (llama-engine.ts), which no flight
      // validated. While validation is still pending (holder null with an
      // armed gate) the verdict is treated as absent — the RAM rule decides,
      // never an unvalidated sidecar record (a device-less record must not
      // force the fast recommendation). The raw sidecar is read only when no
      // validation is in flight and none has published — pre-host first run,
      // or a lifecycle that settled without publishing (e.g. models never
      // staged); at this idle call shape no adapter identity is available, so
      // a device-MISMATCHED record is undetectable here — the approved plan's
      // bounded-staleness disposition (one recommendation, until the boot
      // probe rewrites the sidecar).
      const gpuVerdict =
        activeGpuVerdict() ?? (gpuVerdictGate() !== null ? null : readGpuProbeVerdict(path.dirname(storePath)));
      const recommendation = autoSelectProfile({
        freeBytes,
        nCtx: CONTEXT_SIZE,
        ...gateSizes,
        gpuVerdict,
      });
      const failures: ManifestFailure[] =
        wm.loadError !== null
          ? [
              {
                path: wm.manifestPath ?? 'resources/manifest.json',
                reason: 'manifest-unreadable',
                expected: 'a valid JSON resources manifest',
                actual: wm.loadError,
              },
            ]
          : (wm.verify?.failures ?? []);
      const packTools = (backendHost as NodeBackendHost | null | undefined)?.getFirstRunPackTools?.() ?? null;
      // #133: name WHY the pack lifecycle is down so the wizard's Complete
      // gate can say so instead of silently disabling the button.
      const packUnavailableReason =
        packTools === null
          ? ((backendHost as NodeBackendHost | null | undefined)?.getPackLifecycleStatus?.() ?? 'unavailable')
          : null;
      let installed: Array<{ id: string; version: string; active: boolean }> = [];
      if (packTools !== null) {
        try {
          installed = await packTools.listInstalled();
        } catch (err) {
          console.error(
            `[trainingapp-desktop] first-run pack snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const required = (wm.manifest?.packs ?? []).map((entry) => ({
        id: entry.id,
        ...(entry.version !== undefined ? { version: entry.version } : {}),
        ...(entry.dir !== undefined ? { dir: entry.dir } : {}),
        resolvedDir:
          wm.manifest !== null && wm.manifestPath !== null
            ? packEntryDir(path.dirname(wm.manifestPath), entry)
            : null,
        // #133 round 8: the backend is the single source of truth for pack
        // satisfaction (installed+active at this version OR NEWER — semver via
        // isBundledPackSatisfied). The renderer's Complete gate consumes this
        // instead of re-deriving with a strict-equality check that soft-locked
        // the wizard when the operator's installed pack was newer than the
        // manifest's (the Documents-page update flow the UI itself advertises).
        satisfied: isBundledPackSatisfied(entry, installed),
      }));
      const licensesFile = licensesPath();
      const licensesAvailable = licensesFile !== null && existsSync(licensesFile);
      const licensesContent = licensesAvailable
        ? (() => {
            try {
              return readFileSync(licensesFile as string, 'utf8');
            } catch {
              return null;
            }
          })()
        : null;
      const state = loadFirstRunState(storePath);
      const force = process.env.TRAININGAPP_FIRST_RUN_FORCE === '1';
      const evaluation = evaluateStatus(state, {
        forced: force,
        manifestDigests: wm.staged && wm.verify !== null ? wm.verify.digests : null,
      });
      // Stub exemption (B9 precedent, desktop-session.tsx modelsAbsentForRealEngine):
      // the CI/dev stub must boot ungated unless the test force-seam is set.
      const needed = evaluation.needed && (engineName !== 'stub' || force);
      return {
        needed,
        reason: evaluation.reason,
        rerun: evaluation.reason === 'reset' || evaluation.reason === 'drift',
        engine: engineName,
        hardware: { freeBytes },
        profile: {
          recommended: recommendation.profile,
          warning: recommendation.warning ?? null,
          stored: state.firstRun.selectedProfile,
          contextSize: CONTEXT_SIZE,
          models: { quality: qualityBytes, fast: fastBytes },
        },
        manifest: {
          staged: wm.staged,
          packaged: app.isPackaged,
          failures,
          verifiedCount: wm.verify?.verifiedCount ?? 0,
        },
        packs: { toolsAvailable: packTools !== null, unavailableReason: packUnavailableReason, required, installed },
        licenses: {
          available: licensesAvailable,
          path: licensesAvailable ? licensesFile : null,
          content: licensesContent,
        },
        state: {
          completed: state.firstRun.completed,
          selectedProfile: state.firstRun.selectedProfile,
          completedAt: state.firstRun.completedAt,
          acknowledgedLicenses: state.firstRun.acknowledgedLicenses,
        },
      };
    };
    /**
     * Install every manifest-declared bundled pack that is not already
     * installed+active at the manifest version. Idempotent, safe to run on
     * every boot. Shared by the wizard's activate step (#85) and — #133
     * round 6 — by a boot-time ensure: a store that completed the wizard
     * BEFORE a pack was bundled never re-runs the wizard, so the wizard was
     * the only path that ever installed bundled content into existing
     * installs (the operator's Training tab stayed empty on the real store).
     */
    const ensureBundledPacks = async (): Promise<{
      ok: boolean;
      detail?: string;
      results: Array<{ id: string; ok: boolean; detail: string }>;
    }> => {
      const packTools = (backendHost as NodeBackendHost | null | undefined)?.getFirstRunPackTools?.() ?? null;
      if (packTools === null) {
        return { ok: false as const, detail: 'pack lifecycle unavailable (no store or embedder)', results: [] };
      }
      const wm = wizardManifest();
      if (wm.manifest === null || wm.manifestPath === null) {
        return {
          ok: false as const,
          detail: 'no integrity manifest is staged, so no packs are required (dev tree?)',
          results: [],
        };
      }
      const manifestDir = path.dirname(wm.manifestPath);
      const results: Array<{ id: string; ok: boolean; detail: string }> = [];
      // Snapshot once and refresh only after an install (PRR-211): the
      // all-satisfied fast path — the common case on every boot — costs one
      // query instead of one per manifest pack. A THROWING snapshot (malformed
      // supersedes row, DB error — review round 10) degrades to an empty set:
      // every entry then falls into the not-satisfied → install-attempt →
      // per-entry catch path, so the wizard sees named failure rows exactly
      // as before the hoist instead of an unhandled rejection.
      let installedNow: Awaited<ReturnType<typeof packTools.listInstalled>> = [];
      try {
        installedNow = await packTools.listInstalled();
      } catch {
        // Degrade to an empty snapshot: every entry then falls into the
        // not-satisfied → install-attempt → per-entry catch path, which
        // reports the real error as named failure rows (pre-hoist behavior).
        installedNow = [];
      }
      for (const entry of wm.manifest.packs ?? []) {
        const dir = packEntryDir(manifestDir, entry);
        try {
          const satisfied = isBundledPackSatisfied(entry, installedNow);
          if (satisfied) {
            results.push({ id: entry.id, ok: true, detail: 'already installed and active' });
            continue;
          }
          if (dir === null) {
            results.push({
              id: entry.id,
              ok: false,
              detail: `pack dir for ${entry.id} escapes the manifest packs directory (traversal refused)`,
            });
            continue;
          }
          if (!existsSync(dir)) {
            results.push({ id: entry.id, ok: false, detail: `staged pack folder is missing: ${dir}` });
            continue;
          }
          const installed = await packTools.install(dir);
          // Refresh the snapshot so a later entry's satisfied check sees this
          // install (keeps the hoisted query correct).
          installedNow = await packTools.listInstalled();
          results.push({ id: installed.id, ok: true, detail: `installed ${installed.id}@${installed.version}` });
        } catch (err) {
          results.push({
            id: entry.id,
            ok: false,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { ok: results.every((r) => r.ok), results };
    };
    const pushFirstRunRequired = (): void => {
      void buildFirstRunStatus()
        .then((status) => {
          if (!status.needed) return;
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.send('first-run:required', status);
          }
        })
        .catch((err: unknown) => {
          console.error(
            `[trainingapp-desktop] first-run status push failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    };
    ipcMain.handle('desktop:first-run:status', () => buildFirstRunStatus());
    ipcMain.handle(
      'desktop:first-run:activate-packs',
      async () => ensureBundledPacks(),
    );
    registerFirstRunCompleteIpc(ipcMain, {
      completeWizard: async ({ selectedProfile, acknowledgedLicenses }) => {
        // Fresh verification (TOCTOU guard): the operator may have completed
        // the wizard long after the status they saw was rendered.
        const status = await buildFirstRunStatus({ fresh: true });
        const manifestOk = manifestCompletionState({
          packaged: status.manifest.packaged,
          staged: status.manifest.staged,
          failureCount: status.manifest.failures.length,
        });
        const inactiveRequiredPacks = status.packs.required
          .filter((entry) => !isBundledPackSatisfied(entry, status.packs.installed))
          .map((entry) => entry.id);
        assertCanComplete({
          selectedProfile,
          acknowledgedLicenses,
          manifestOk,
          inactiveRequiredPacks,
        });
        const wm = wizardManifest();
        saveFirstRunState(storePath, {
          firstRun: {
            completed: true,
            selectedProfile,
            completedAt: new Date().toISOString(),
            acknowledgedLicenses,
            manifestDigests: wm.verify?.digests ?? {},
          },
        });
      },
      backendHost: backendHost as NodeBackendHost | null,
      engine,
    });
    ipcMain.handle('desktop:first-run:reset', () => {
      saveFirstRunState(storePath, EMPTY_FIRST_RUN_STATE());
      pushFirstRunRequired();
      return { ok: true as const };
    });
    // Fire the push once so a needed first run surfaces without renderer polling.
    pushFirstRunRequired();
    // #133 round 6: a store that completed the wizard before a pack was
    // bundled never sees that pack (the wizard was the only installer) —
    // ensure the manifest's bundled packs on every completed boot. The gate
    // predicate + log routing live in first-run/bundled-packs.ts so they stay
    // unit-pinnable (review PRR-201/207).
    ensureBundledPacksAtBoot(
      loadFirstRunState(storePath).firstRun.completed,
      ensureBundledPacks,
      (line, level) => (level === 'error' ? console.error(line) : console.log(line)),
    );
    let quitting = false;
    app.on('will-quit', (event) => {
      if (quitting || backendHost === null) return;
      // HOLD the quit until backend shutdown completes: stop() runs the
      // sidecar graceful-then-kill sequence (grace windows are real time),
      // and an unawaited stop let Electron exit mid-cleanup, orphaning the
      // child. preventDefault + app.quit() after stop() resumes the quit;
      // the re-entrant will-quit passes through via `quitting`.
      quitting = true;
      event?.preventDefault();
      void backendHost.stop().finally(() => app.quit());
    });
    // NOTE: in dev mode the app:// handler is intentionally NOT registered
    // (the vite dev server serves the renderer), so an app:// target allowed
    // by the navigation policy below would fail to load in dev. Production
    // mode registers both, so policy and handler are always consistent there.
    // Dev mode loads the vite dev server and needs no packaged renderer.
    if (devStartUrl() === undefined) {
      const root = resolveRendererRoot();
      if (!existsSync(root)) {
        // Fail fast and audibly rather than booting a half-broken window.
        console.error(`[trainingapp-desktop] renderer resources missing at ${root}; reinstall the app`);
        app.quit();
        return;
      }
      // Sidecar mode has no main-process SQLite handle and retains the legacy
      // literal version directory route. Node mode uses the committed pack
      // registry; a missing row must not fall back to an old generation path.
      const lookupInstalledPackPath = backendHost?.mode === 'sidecar'
        ? undefined
        : (packId: string, version: string): string | null => {
          const store = getCurrentStore();
          if (store === null) return null;
          const row = store.db.prepare(
            'SELECT install_path FROM packs WHERE id = ? AND version = ?',
          ).get(packId, version) as { install_path?: unknown } | undefined;
          return typeof row?.install_path === 'string' && row.install_path.length > 0
            ? row.install_path
            : null;
        };
      registerAppProtocol({
        root,
        packsDir: resolvePacksRoot(),
        ...(lookupInstalledPackPath === undefined ? {} : { lookupInstalledPackPath }),
      });
    }
    startStorageFlush(session.defaultSession);
    createMainWindow();
  }).catch((err: unknown) => {
    console.error('[trainingapp-desktop] startup failure:', err);
    app.quit();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}

// Self-start only inside a real Electron main process ("browser"). Under
// vitest (node) or ELECTRON_RUN_AS_NODE, process.type is undefined and
// importing this module stays side-effect free for the specs.
if (process.type === 'browser') {
  bootstrap();
}
