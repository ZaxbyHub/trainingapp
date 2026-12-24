/**
 * Settings page — inference mode (desktop backend / browser-local), External
 * model (OpenAI- or Anthropic-compatible endpoint), browser engine & model
 * cache status, response quality, appearance, storage management, and about
 * info.
 *
 * Issue #24 rebuild: the page was almost entirely useless — Clear Cache was a
 * no-op (deleted a nonexistent DB), the Model Selection dropdown was dead
 * (persisted but never read by runtime), cache status checked the wrong
 * engine, "System" theme sabotaged itself, readiness showed green while the
 * LLM was missing, memory pressure was static, and radio cards had duplicate
 * a11y semantics. All nine findings are addressed here.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useInferenceMode } from '../lib/inference';
import { fetchModelStatus, isElectron, useDesktopSession } from '../lib/desktop-session';
import { notifyDesktopModelsChanged } from '../lib/desktop-models-events';
import { getBrowserPackManager } from '../lib/packs/browser-pack-manager';
import { releaseBrowserTrainingIfEmpty } from '../lib/packs/browser-training';
import { AIRGAP_UPDATES_DETAIL, getUpdatesBridge, recordUpdateOptInAudit } from '../lib/packs/pack-update-controller';
import { IS_AIRGAP } from '../lib/llm/airgap';
import { WEBLLM_VISIBLE } from '../lib/llm/engine-visibility';
import type { RAGPreset } from '../lib/rag/rag-presets';
import { fetchFirstRunStatus, resetFirstRun, emitFirstRunReopen } from '../lib/first-run';
import type { ModelStatus, SettingsResponse } from '../lib/api/types';
import { useTheme, type ThemePreference } from '../lib/theme';
import { ModelDownloadManager, type DownloadProgress } from '../lib/llm/model-download';
import { ModelReadinessGate } from '../lib/llm/model-readiness';
import { WEBLLM_DEFAULT_MODEL_ID } from '../lib/llm/model-constants';
import {
  resetReadinessCache,
  ensureReadinessGateChecked,
  modelIdForEngine,
} from '../lib/llm/readiness-gate';
import { detectEngineCapability, type EngineCapability } from '../lib/llm/engine-capability';
import {
  checkPackagedModels,
  type PackagedModelsReport,
  type PackagedModelKind,
} from '../lib/models/model-manifest';
import {
  DESKTOP_PRESET_KEYS,
  DESKTOP_PRESET_SETTINGS,
  RAG_PRESET_LABELS,
  presetFromBackend,
  presetIsNResultsOnly,
  type DesktopPresetState,
} from '../lib/rag/rag-presets';
import { clearSessionSettings, clearUserSettings, DIAGNOSTICS_ENHANCED_KEY, INACTIVITY_TIMEOUT_KEY } from '../lib/storage/persisted-keys';
import { enhancedLoggingEnabled, setEnhancedLogging } from '../lib/logging';
import { exportDiagnostics } from '../lib/logging/export';
import {
  focusSettingsSection,
  MODEL_CONNECTION_SECTION_ID,
  SETTINGS_SECTIONS,
} from '../lib/settings-sections';
// Issue #366 (WI5): local audit log producers + the viewer section.
import { recordAuditEvent, appendAuditEvent } from '../db/audit';
import { SettingsAuditSection } from './SettingsAuditSection';
// AC8 (settings-wiring-honesty): the single version source is
// web_ui/package.json (desktop/package.json is kept in lockstep by test).
import { version as APP_VERSION } from '../../package.json';
import { ExternalModelSection } from '../components/ExternalModelSection';
import type { UpdateStatus } from '../types/desktop';
import { getMemoryBudget, getMemoryPressureStatus } from '../lib/embeddings/memory-aware';
import { ModelDownloadProgress } from '../components/ModelDownloadProgress';
import { ProgressBar, StatusBadge } from '../components/SettingsMetrics';
import {
  SettingsNav,
  SettingsRadioCards,
  SettingsSection,
  SettingsSubsection,
} from '../components/SettingsControls';
import {
  Banner,
  Button,
  Checkbox,
  Field,
  Icon,
  KeyValueList,
  PageHeader,
  SegmentedControl,
  TextInput,
  type KeyValueItem,
} from '../ui';
import {
  getProfilePrefix,
  deleteNamespace,
} from '../lib/storage/profile';
import { SettingsStorageSection } from './SettingsStorageSection';
import { SettingsProfileSection } from './SettingsProfileSection';

// ============================================================================
// First-run setup (E2, issue #85): status + manual "Re-run setup" entry.
// Reset clears the wizard state and reopens the App-owned overlay via the
// module-level reopen bus in lib/first-run.
// ============================================================================
function FirstRunSetupCard(): React.ReactElement | null {
  const [statusLine, setStatusLine] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchFirstRunStatus().then((status) => {
      if (cancelled) return;
      if (status === null) return;
      setStatusLine(
        status.state.completed
          ? `Setup completed ${status.state.completedAt || ''} (profile: ${status.state.selectedProfile})${status.rerun ? ' — re-run needed' : ''}`
          : 'Setup has not been completed yet',
      );
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleRerun = async (): Promise<void> => {
    await resetFirstRun();
    emitFirstRunReopen();
  };

  if (window.desktopApi === undefined) return null;
  return (
    <SettingsSubsection title="First-run setup" headingId="first-run-heading" data-testid="first-run-setup-section">
      <p className="settings-text">
        {statusLine ?? 'First-run status unavailable (backend starting).'}
      </p>
      <div className="settings-row">
        <Button variant="secondary" onClick={() => void handleRerun()} data-testid="first-run-rerun">
          Re-run setup
        </Button>
      </div>
    </SettingsSubsection>
  );
}

// ============================================================================
// Updates (E5, issue #88): opt-in toggle (default OFF), check-now, status.
// Offline-first: nothing is fetched until the toggle is switched on; the
// notice surfaces here AND on the packs panel. Both apps (browser-training-
// parity AC8): the update bridge is the desktop preload bridge inside
// Electron and the browser update controller otherwise — one UI.
// ============================================================================
function UpdatesSection(): React.ReactElement {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openBusy, setOpenBusy] = useState(false);
  const [feedUrlDraft, setFeedUrlDraft] = useState('');
  const [feedSelectionNotice, setFeedSelectionNotice] = useState<string | null>(null);
  const errorRef = React.useRef<HTMLParagraphElement | null>(null);

  const showError = (message: string): void => {
    setError(message);
    // Move keyboard focus to the error so AT/keyboard users land on it (PRR-012).
    queueMicrotask(() => errorRef.current?.focus());
  };

  useEffect(() => {
    const bridge = getUpdatesBridge();
    if (bridge === undefined) return undefined;
    let cancelled = false;
    // Optional calls: a bridge without the E5 methods (older main) keeps the
    // controls disabled instead of crashing the settings page.
    void bridge
      .getUpdateStatus?.()
      ?.then((initial) => {
        if (!cancelled) {
          setStatus(initial);
          setFeedUrlDraft(initial.feedUrl.startsWith('https://') ? initial.feedUrl : '');
        }
      })
      .catch(() => {
        /* update IPC not ready (older main) — controls stay disabled */
      });
    const unsubscribe = bridge.onUpdateAvailable?.((next) => {
      if (!cancelled) setStatus(next);
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  const handleToggle = async (): Promise<void> => {
    if (status === null) return;
    setBusy(true);
    setError(null);
    try {
      const result = await getUpdatesBridge()?.setUpdateOptIn?.(!status.optIn);
      if (result !== undefined && !result.ok && result.detail) showError(result.detail);
      if (result?.status !== undefined) setStatus(result.status);
      // Issue #366 (WI5): the single shared emit rule (marker-gated; a
      // committed opt-in whose follow-up check failed still persisted).
      recordUpdateOptInAudit(result);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : 'Failed to change the updates setting');
    } finally {
      setBusy(false);
    }
  };

  const handleCheckNow = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await getUpdatesBridge()?.checkForUpdates?.();
      if (result !== undefined && !result.ok && result.detail) showError(result.detail);
      if (result?.status !== undefined) setStatus(result.status);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : 'Update check failed');
    } finally {
      setBusy(false);
    }
  };

  const handleOpenDownload = async (url: string): Promise<void> => {
    if (url === '') return;
    setOpenBusy(true);
    try {
      const result = await getUpdatesBridge()?.openUpdateExternal?.(url);
      if (result !== undefined && !result.ok && result.detail) showError(result.detail);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : 'Could not open the download page');
    } finally {
      setOpenBusy(false);
    }
  };

  const handleSetFeedUrl = async (): Promise<void> => {
    const bridge = getUpdatesBridge();
    if (bridge?.setUpdateFeed === undefined) return;
    setBusy(true);
    setError(null);
    setFeedSelectionNotice(null);
    try {
      const url = feedUrlDraft.trim();
      const result = await bridge.setUpdateFeed(url === '' ? null : url);
      if (!result.ok) {
        if (result.cancelled) setFeedSelectionNotice(result.detail ?? 'Update feed selection cancelled.');
        else showError(result.detail ?? 'Could not save the signed feed selection');
        return;
      }
      const latest = await bridge.getUpdateStatus();
      setStatus(latest);
      setFeedUrlDraft(result.source === 'https' ? url : '');
      setFeedSelectionNotice(
        result.source === 'https'
          ? 'Using the selected HTTPS signed feed.'
          : 'Using the default signed feed.',
      );
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : 'Could not save the signed feed selection');
    } finally {
      setBusy(false);
    }
  };

  const handlePickLocalFeed = async (): Promise<void> => {
    const bridge = getUpdatesBridge();
    if (bridge?.pickUpdateFeed === undefined) return;
    setBusy(true);
    setError(null);
    setFeedSelectionNotice(null);
    try {
      const result = await bridge.pickUpdateFeed();
      if (result.cancelled) return;
      if (!result.ok) {
        showError(result.detail ?? 'Could not select the signed feed');
        return;
      }
      const latest = await bridge.getUpdateStatus();
      setStatus(latest);
      setFeedUrlDraft('');
      setFeedSelectionNotice(`Using the selected local signed feed (${result.filename}).`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : 'Could not select the signed feed');
    } finally {
      setBusy(false);
    }
  };

  const checkDisabled = busy || status === null || !status.optIn;
  return (
    <>
      <div className="settings-row">
        <Checkbox
          data-testid="updates-opt-in"
          checked={status?.optIn ?? false}
          disabled={busy || status === null || (IS_AIRGAP && !isElectron())}
          aria-busy={busy}
          onChange={() => void handleToggle()}
          label="Check for updates automatically (opt-in; the app works fully offline)"
        />
        <Button
          variant="secondary"
          data-testid="updates-check-now"
          loading={busy}
          disabled={checkDisabled}
          aria-disabled={checkDisabled}
          onClick={() => void handleCheckNow()}
        >
          {busy ? 'Checking…' : 'Check for updates now'}
        </Button>
      </div>
      {isElectron() && (
        <div className="settings-group" data-testid="updates-feed-selection">
          <Field
            label="HTTPS signed update feed URL"
            className="settings-field"
            help="Leave blank and choose Use URL to restore the default signed feed. Saving a feed does not enable update checks."
          >
            {(control) => (
              <TextInput
                {...control}
                type="url"
                data-testid="updates-feed-url"
                value={feedUrlDraft}
                onChange={(event) => setFeedUrlDraft(event.target.value)}
                disabled={busy}
                placeholder="https://example.invalid/pack-feed.json"
              />
            )}
          </Field>
          <div className="settings-row">
            <Button
              variant="secondary"
              data-testid="updates-feed-use-url"
              disabled={busy || status === null || getUpdatesBridge()?.setUpdateFeed === undefined}
              aria-disabled={busy || status === null || getUpdatesBridge()?.setUpdateFeed === undefined || undefined}
              onClick={() => void handleSetFeedUrl()}
            >
              Use URL
            </Button>
            <Button
              variant="secondary"
              data-testid="updates-feed-pick-local"
              disabled={busy || status === null || getUpdatesBridge()?.pickUpdateFeed === undefined}
              aria-disabled={busy || status === null || getUpdatesBridge()?.pickUpdateFeed === undefined || undefined}
              onClick={() => void handlePickLocalFeed()}
            >
              Choose local signed feed…
            </Button>
          </div>
          {feedSelectionNotice !== null && (
            <p role="status" className="settings-text" data-testid="updates-feed-selection-status">
              {feedSelectionNotice}
            </p>
          )}
        </div>
      )}
      {error !== null && (
        <p
          role="alert"
          ref={errorRef}
          tabIndex={-1}
          className="settings-text settings-tone--danger settings-focus-target"
          data-testid="updates-error"
        >
          {error}
        </p>
      )}
      {status !== null && status.optIn && status.error !== null && (
        <p role="alert" className="settings-text settings-tone--danger">
          Last check failed: {status.error}
        </p>
      )}
      {status !== null && status.optIn && status.appUpdate !== null && (
        <p className="settings-text" data-testid="updates-app-available">
          App update available: v{status.appUpdate.availableVersion} (currently v
          {status.appUpdate.currentVersion}).{' '}
          <Button
            variant="secondary"
            size="sm"
            data-testid="updates-app-open-download"
            disabled={openBusy}
            aria-disabled={openBusy}
            onClick={() => void handleOpenDownload(status.appUpdate?.downloadUrl ?? '')}
          >
            Open download page
          </Button>{' '}
          and run the installer to update; your data is kept. Download URL (copyable):{' '}
          <code className="settings-code" data-testid="updates-app-url">
            {status.appUpdate.downloadUrl}
          </code>
          . Expected sha256:{' '}
          <code className="settings-code" data-testid="updates-app-sha256">
            {status.appUpdate.sha256}
          </code>{' '}
          (verify the downloaded file against it before running).
        </p>
      )}
      {status !== null && status.optIn && status.refused.length > 0 && (
        <p className="settings-text" data-testid="updates-refused">
          {status.refused.length} update{status.refused.length === 1 ? '' : 's'} refused:{' '}
          {status.refused.map((entry) => `${entry.packId} v${entry.version} (${entry.reason})`).join(', ')}
        </p>
      )}
      {status !== null && status.optIn && status.checkedAt !== null && (
        <p role="status" aria-live="polite" className="settings-text" data-testid="updates-status-line">
          Last checked {new Date(status.checkedAt).toLocaleString()}. Pack updates, if any, are
          surfaced on the Knowledge Packs panel (Documents page).
        </p>
      )}
      {IS_AIRGAP && !isElectron() && (
        <p className="settings-text" data-testid="updates-airgap">
          {AIRGAP_UPDATES_DETAIL}
        </p>
      )}
      {!isElectron() && !IS_AIRGAP && (
        <p className="settings-text" data-testid="updates-browser-note">
          In the browser app the feed and the pack downloads are fetched by this page, so their host must allow
          cross-origin requests (a CORS-enabled mirror); if it does not, the check reports the refusal and the
          desktop app remains the way to apply updates.
        </p>
      )}
      <p className="settings-text">
        Update feeds are Ed25519-signed; anything failing signature verification is refused with no
        unsigned fallback.
      </p>
    </>
  );
}

// ============================================================================
// Legacy settings store (IndexedDB)
// ============================================================================

/**
 * Pre-settings-wiring-honesty builds kept the browser API-server URL in this
 * IndexedDB database. The browser app no longer has an API-server mode (AC4),
 * so nothing reads or writes it; Clear Cache still deletes it so data written
 * by earlier builds does not linger.
 */
const SETTINGS_DB_NAME = 'doc-qa-settings';

// ============================================================================
// EdgeVec blob deletion (Clear Cache — issue #24 F1, resolves PRR-008)
// ============================================================================

/**
 * Delete this profile's HNSW vector blob from the shared `edgevec-db`.
 *
 * The blob is stored as a VALUE keyed by `${prefix}-doc-qa-index`
 * (`getStorageDbNames().vector`) in the `'data'` object store of `edgevec-db`
 * (see vite.config.ts `IndexedDbBackend` + vector-index.ts `INDEX_NAME`).
 * Deleting only this key preserves other profiles' blobs — deleting the whole
 * `edgevec-db` would affect ALL profiles.
 *
 * F-003/PRR-002: rejects on genuine failures (open error, tx error, tx abort)
 * so the caller's catch block surfaces "Could not clear all data" instead of
 * falsely reporting success. The "DB/store doesn't exist" path resolves
 * cleanly (nothing to delete — that's not an error). A synchronous throw from
 * `db.transaction()` also rejects so no connection is leaked.
 */
function deleteEdgeVecBlob(prefix: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      // No IndexedDB at all → nothing to delete; not an error.
      resolve();
      return;
    }
    const vectorKey = `${prefix}-doc-qa-index`;
    const fail = (reason: string) => reject(new Error(reason));
    try {
      const req = indexedDB.open('edgevec-db', 1);
      req.onupgradeneeded = () => {
        // The DB may not exist yet in this session; ensure the 'data' store
        // so the subsequent transaction does not throw.
        const db = req.result;
        if (!db.objectStoreNames.contains('data')) {
          db.createObjectStore('data');
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('data')) {
          // No store → no blob to delete. Clean exit, not an error.
          db.close();
          resolve();
          return;
        }
        try {
          const tx = db.transaction('data', 'readwrite');
          const store = tx.objectStore('data');
          store.delete(vectorKey);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          // PRR-002: handle abort (quota, competing tx) so the Promise does
          // not hang. F-003: reject on error/abort so the caller knows.
          tx.onerror = () => {
            db.close();
            fail('EdgeVec transaction error');
          };
          tx.onabort = () => {
            db.close();
            fail('EdgeVec transaction aborted');
          };
        } catch (txErr) {
          db.close();
          fail(`EdgeVec transaction failed: ${txErr instanceof Error ? txErr.message : String(txErr)}`);
        }
      };
      req.onerror = () => fail('Failed to open edgevec-db');
      req.onblocked = () => fail('edgevec-db open blocked');
    } catch (openErr) {
      fail(`edgevec-db open threw: ${openErr instanceof Error ? openErr.message : String(openErr)}`);
    }
  });
}

// ============================================================================
// Diagnostics (issue #248): the Enhanced logging toggle (live info→debug,
// persisted without restart) and the Export diagnostics… button. Inside
// Electron the main process is the sole persistence authority (the profile's
// diagnostics-settings.json sidecar); the browser app persists through the
// registered persisted key. Inside Electron with an OLDER main (no
// diagnostics namespace) there is no authority: the controls stay
// unavailable and the browser key is never written there (PRR-076, pr255).
// Export writes the bundle to a user-chosen file (native save dialog in
// Electron; showSaveFilePicker/download fallback in the browser) — nothing
// leaves the device.
// ============================================================================
function DiagnosticsSection(): React.ReactElement {
  const [enhanced, setEnhancedState] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // PRR-064 (pr255): failures get their own always-mounted alert region
  // (role=alert + danger tone + focus move) instead of sharing the polite
  // status span — same affordance as the Updates failures above.
  const [failure, setFailure] = useState<string | null>(null);
  const failureRef = React.useRef<HTMLParagraphElement | null>(null);
  const electronBridge = window.desktopApi?.diagnostics ?? null;
  // PRR-076 (pr255): `window.desktopApi` presence is the electron-detect
  // seam (lib/desktop-session). Inside Electron with an OLDER main (no
  // diagnostics namespace) there is no persistence authority at all — the
  // browser localStorage path must never run there.
  const inElectron = isElectron();

  const showFailure = (message: string): void => {
    setFailure(message);
  };
  const resetFeedback = (): void => {
    setStatus(null);
    setFailure(null);
  };
  // PRR-064: move keyboard focus to the failure once its alert region has
  // MOUNTED (the updates-error precedent's intent; an effect, because the
  // region renders conditionally and a queueMicrotask at setFailure time
  // would run before the ref exists).
  React.useEffect(() => {
    if (failure !== null) failureRef.current?.focus();
  }, [failure]);

  useEffect(() => {
    let cancelled = false;
    if (electronBridge !== null) {
      // Reconcile with the main-process authority on mount; the renderer's
      // own level follows the same state.
      void electronBridge
        .getState()
        .then((state) => {
          if (cancelled) return;
          setEnhancedLogging(state.enhanced);
          setEnhancedState(state.enhanced);
        })
        .catch(() => {
          if (cancelled) return;
          setEnhancedState(enhancedLoggingEnabled());
        });
    } else if (!inElectron) {
      // Browser app: the persisted key IS the authority on mount; reconcile
      // the core's live level with it (install.ts already did this at boot,
      // but the key may have changed in another tab or before this mount).
      let stored: string | null = null;
      try {
        stored = localStorage.getItem(DIAGNOSTICS_ENHANCED_KEY);
      } catch {
        /* storage unavailable: keep the core's current level */
      }
      const on = stored === '1';
      setEnhancedLogging(on);
      setEnhancedState(on);
    }
    // Electron with an older main: no bridge and no browser authority — the
    // toggle stays unavailable (enhanced === null keeps it aria-disabled)
    // and NOTHING is read from or written to localStorage.
    return () => {
      cancelled = true;
    };
  }, [electronBridge, inElectron]);

  const handleToggle = async (): Promise<void> => {
    if (enhanced === null) return;
    const next = !enhanced;
    setBusy(true);
    resetFeedback();
    if (electronBridge !== null) {
      try {
        const result = await electronBridge.setEnhancedLevel(next);
        if (result.ok) {
          // Issue #366 (WI5): desktop diagnostics persist in MAIN; emit only
          // on the handler's explicit `persisted` marker (never on ok alone -
          // plan B3), subject = the settings key, never the value.
          if (result.persisted === true) recordAuditEvent('settings_change', 'diagnostics.enhanced');
          // Main applied + persisted; the renderer applies its own level from
          // the same call (no restart, both processes).
          setEnhancedLogging(next);
          setEnhancedState(next);
          setStatus(next ? 'Enhanced logging on (debug level, both processes)' : 'Enhanced logging off (info level, both processes)');
        } else {
          showFailure(`Could not change the setting: ${result.detail ?? 'unknown error'}`);
        }
      } catch (err: unknown) {
        showFailure(`Could not change the setting: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusy(false);
      }
      return;
    }
    // Browser app: the persisted-keys seam + the live renderer level. A
    // persistence failure reverts (the live level never diverges).
    try {
      localStorage.setItem(DIAGNOSTICS_ENHANCED_KEY, next ? '1' : '0');
    } catch (err: unknown) {
      showFailure(`Could not save the setting: ${err instanceof Error ? err.message : String(err)}`);
      setBusy(false);
      return;
    }
    // Issue #366 (WI5): browser diagnostics persist through this renderer
    // localStorage write - the commit point; emit only after it succeeded
    // (the toggle always changes the effective value).
    recordAuditEvent('settings_change', 'diagnostics.enhanced');
    setEnhancedLogging(next);
    setEnhancedState(next);
    setStatus(next ? 'Enhanced logging on (debug level)' : 'Enhanced logging off (info level)');
    setBusy(false);
  };

  const handleExport = async (): Promise<void> => {
    setBusy(true);
    resetFeedback();
    if (electronBridge !== null) {
      try {
        const reply = await electronBridge.exportDiagnostics();
        if ('cancelled' in reply) setStatus('Export cancelled');
        else if (reply.ok) setStatus('Diagnostics bundle written');
        else showFailure(`Export failed: ${reply.error}`);
      } catch (err: unknown) {
        showFailure(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setBusy(false);
      }
      return;
    }
    try {
      const outcome = await exportDiagnostics();
      if (outcome.outcome === 'saved') setStatus('Diagnostics bundle saved');
      else if (outcome.outcome === 'cancelled') setStatus('Export cancelled');
      else if (outcome.outcome === 'fallback') setStatus('Diagnostics downloaded (save picker unavailable)');
      else showFailure(`Export failed: ${outcome.detail ?? 'write failed'}`);
    } finally {
      setBusy(false);
    }
  };

  // PRR-026 (pr255): aria-disabled + activation suppression, not native
  // disabled — the control stays focusable (and keeps focus) through the
  // async toggle; the Button idiom below supplies the same for the export.
  const toggleInert = busy || enhanced === null;
  return (
    <>
      <div className="settings-row">
        {/* PRR-084: short label + the Checkbox description prop (the long
            sentence used to BE the 81-char accessible name). */}
        <Checkbox
          data-testid="diagnostics-enhanced-toggle"
          checked={enhanced ?? false}
          aria-disabled={toggleInert || undefined}
          aria-busy={busy || undefined}
          aria-describedby="diagnostics-status"
          onChange={() => {
            if (toggleInert) return;
            void handleToggle();
          }}
          label="Enhanced logging"
          description="Raises both processes to debug level; applied live, no restart"
        />
        <Button
          variant="secondary"
          data-testid="diagnostics-export"
          loading={busy}
          onClick={() => void handleExport()}
          aria-describedby="diagnostics-status"
        >
          {busy ? 'Exporting…' : 'Export diagnostics…'}
        </Button>
        {/* Always-mounted live regions (the clear-cache precedent): only the
            text changes, so the busy/success/cancelled feedback is announced.
            PRR-062: atomic + relevant so a replaced text node is announced
            wholesale, never as a partial diff; PRR-085: both controls point
            at the region via aria-describedby. */}
        <span
          id="diagnostics-status"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          aria-relevant="additions text"
          data-testid="diagnostics-status"
          className="settings-text"
        >
          {status ?? ''}
        </span>
      </div>
        {/* PRR-064: the failure twin — assertive, danger-toned, focusable
            (the focus lands here when a toggle/export fails). Mounted WITH
            its message like the updates-error precedent above, so the page
            carries no alert role while idle. */}
        {failure !== null && (
          <p
            id="diagnostics-failure"
            role="alert"
            ref={failureRef}
            tabIndex={-1}
            data-testid="diagnostics-failure"
            className="settings-text settings-tone--danger settings-focus-target"
          >
            {failure}
          </p>
        )}
      <p className="settings-text">
        Diagnostics stay on this device: the desktop app keeps a size-rotated log (three files of 5 MiB) under its
        data folder; the browser app keeps the last 5,000 entries in memory until the page reloads. Every written
        line passes the redaction gate (tokens, keys and long hashes are removed) before it reaches any file.
      </p>
    </>
  );
}

// ============================================================================
// Inactivity auto-clear threshold (issue #34 item 6p, AC6/R3-3): a
// WORKSTATION-LEVEL user setting — one key shared by every profile (the
// posture is a property of the machine; conversation data stays per-profile).
// ============================================================================

/** Product-facing disclosure copy (pinned by control-level tests). */
export const INACTIVITY_DISCLOSURE_COPY =
  'Clears conversation history on this profile after inactivity. Default 15 minutes. 0 disables. Deletion is permanent. If this limit is shorter than 60 minutes, a course that has focus can delay the clear until 60 minutes after your last input outside the course.';

export const INACTIVITY_CONTROL_DEFAULT_MIN = 15;
export const INACTIVITY_CONTROL_MAX_MIN = 120;

function readStoredThreshold(): number {
  try {
    const raw = localStorage.getItem(INACTIVITY_TIMEOUT_KEY);
    if (raw === null) return INACTIVITY_CONTROL_DEFAULT_MIN;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return INACTIVITY_CONTROL_DEFAULT_MIN;
    return Math.min(Math.max(Math.round(parsed), 0), INACTIVITY_CONTROL_MAX_MIN);
  } catch {
    return INACTIVITY_CONTROL_DEFAULT_MIN;
  }
}

function InactivityTimeoutControl(): React.ReactElement {
  const [threshold, setThreshold] = useState<number>(() => readStoredThreshold());
  const [saved, setSaved] = useState<number | null>(null);

  const handleChange = (raw: string): void => {
    // Accept an empty field while typing; persist only explicit numbers.
    if (raw.trim() === '') return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.min(Math.max(Math.round(parsed), 0), INACTIVITY_CONTROL_MAX_MIN);
    setThreshold(clamped);
    try {
      // Issue #366 (WI5): the authoritative BEFORE-snapshot is the STORED
      // value (readStoredThreshold), never the editable draft state - after a
      // FAILED write the draft advances but storage does not, and a
      // successful retry of that same value must still emit (the stored
      // value changed).
      const storedBefore = readStoredThreshold();
      localStorage.setItem(INACTIVITY_TIMEOUT_KEY, String(clamped));
      setSaved(clamped);
      // Emit only when the storage write committed AND the effective stored
      // value changed. Subject = the key name, never the value.
      if (clamped !== storedBefore) recordAuditEvent('settings_change', 'inactivity.timeout');
    } catch {
      setSaved(null);
    }
  };

  return (
    <div className="settings-group" data-testid="inactivity-control">
      <p className="settings-label">Inactivity auto-clear</p>
      <div className="settings-row">
        <Field label="Clear after (minutes)">
          {(field) => (
            <TextInput
              {...field}
              type="number"
              min={0}
              max={INACTIVITY_CONTROL_MAX_MIN}
              step={1}
              value={threshold}
              data-testid="inactivity-threshold-input"
              className="settings-input--narrow"
              onChange={(event) => handleChange(event.currentTarget.value)}
            />
          )}
        </Field>
        <span className="settings-text" data-testid="inactivity-disclosure">
          {INACTIVITY_DISCLOSURE_COPY}
        </span>
      </div>
      <p className="settings-text" role="status" data-testid="inactivity-saved-note">
        {saved !== null
          ? saved === 0
            ? 'Auto-clear disabled (0 minutes).'
            : `Auto-clear armed at ${saved} minutes of inactivity.`
          : ''}
      </p>
    </div>
  );
}

// ============================================================================
// SettingsPage (inner component — uses contexts)
// ============================================================================

/** The browser-stored user settings Clear Cache removes (persisted-keys.ts USER_SETTING_KEYS). */
const CLEARED_SETTINGS_COPY =
  'inference mode, browser engine and response-quality choices, theme, external model connection and API key, sidebar state, last-opened course, course progress, the pack update setting, the workstation inactivity auto-clear threshold, and the enhanced-logging (diagnostics) choice';

/**
 * Delay between the final Clear Cache status and the reload (PR #140 review
 * FB140-002): long enough for a screen reader to announce the polite status
 * (500 ms could tear the page down mid-announcement), and below the 3 s
 * status reset so the message is still showing when the page reloads.
 */
export const RELOAD_AFTER_CLEAR_MS = 2000;

interface SettingsPageProps {
  /**
   * settings-wiring-honesty (AC10): scroll to the element with this id and
   * focus its heading on open (e.g. 'model-connection' from the
   * model-blocked overlay). Omitted: the page opens at the top.
   */
  initialSection?: string;
  /**
   * Changes on every request for a section (App bumps a counter), so a repeated
   * request for the same `initialSection` still re-runs the scroll-and-focus.
   */
  sectionRequest?: number;
  /** Clear Cache reload seam (default: window.location.reload()). */
  reloadPage?: () => void;
}

function SettingsPageInner({ initialSection, sectionRequest, reloadPage }: SettingsPageProps): React.ReactElement {
  const {
    mode,
    browserEngine,
    setBrowserEngine,
    ragPreset,
    setRagPreset,
    setMode,
  } = useInferenceMode();

  // B9 (issue #67): inside Electron, RAG presets and the inference profile
  // persist SERVER-SIDE via PUT /settings (survives restart through the
  // backend's settings sidecar), and the Desktop backend status section
  // shows connectivity + model presence + the active profile.
  const { session: desktopSession } = useDesktopSession();
  const electronMode = isElectron() && desktopSession !== null;
  // settings-wiring-honesty (AC4): the desktop app (Electron) is the only
  // place an API-server ("api") mode exists — its built-in backend.
  const desktopApp = isElectron();
  const [desktopStatus, setDesktopStatus] = useState<ModelStatus | null>(null);
  const [desktopProfile, setDesktopProfile] = useState<'quality' | 'fast' | 'auto' | ''>('');
  // issue #155: the operator's GPU preference. 'auto' delegates to the probe;
  // 'gpu'/'cpu' pin it. Empty means "not read from the backend yet".
  const [desktopGpu, setDesktopGpu] = useState<'auto' | 'gpu' | 'cpu' | ''>('');
  const [gpuTestPending, setGpuTestPending] = useState(false);
  const [gpuTestNote, setGpuTestNote] = useState<string | null>(null);
  const [desktopSettingsError, setDesktopSettingsError] = useState<string | null>(null);

  const { themePreference, setTheme } = useTheme();

  // Download state
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isQuotaError, setIsQuotaError] = useState(false);
  const downloadManagerRef = useRef<ModelDownloadManager | null>(null);

  // Readiness state
  const [modelCached, setModelCached] = useState<boolean>(false);
  const [readinessGate] = useState(() => new ModelReadinessGate());

  // Storage state
  const [memoryPressure, setMemoryPressure] = useState<'normal' | 'moderate' | 'critical'>('normal');
  const [memoryAvailable, setMemoryAvailable] = useState<number>(0);
  const [memoryTotal, setMemoryTotal] = useState<number>(0);

  // Clear cache confirm + result state (issue #24 F1)
  const [clearCacheState, setClearCacheState] = useState<'idle' | 'confirming'>('idle');
  const [clearCacheResult, setClearCacheResult] = useState<'idle' | 'clearing' | 'cleared' | 'error'>('idle');
  // True once the clear removed the saved settings, so the page reloads (the
  // status then tells screen-reader users a reload is coming).
  const [clearCacheReloading, setClearCacheReloading] = useState(false);
  const clearTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reloadTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);


  // Hardware capability + packaged-model readiness (Phase 3)
  const [capability, setCapability] = useState<EngineCapability | null>(null);
  const [packagesReady, setPackagesReady] = useState<PackagedModelsReport | null>(null);

  // settings-wiring-honesty: the desktop Response Quality display state is
  // derived from the backend (GET/PUT /settings), never from the persisted
  // browser-local `ragPreset`. null = not read yet (no radio checked).
  const [desktopPreset, setDesktopPreset] = useState<DesktopPresetState | null>(null);
  // The last desktop settings body (reranker availability for the cards).
  const [desktopSettings, setDesktopSettings] = useState<SettingsResponse | null>(null);
  // True when the backend matched a preset on rag_n_results alone (a profile
  // saved before presets wrote the full patch): the preset's reranking and
  // answer settings are NOT applied until the user re-selects it.
  const [presetNeedsReapply, setPresetNeedsReapply] = useState(false);
  const [presetError, setPresetError] = useState<string | null>(null);
  // Latest-wins: every preset GET/PUT takes a ticket and a response whose
  // ticket is stale (a newer read or write started) is ignored, so a GET
  // issued before a PUT can never overwrite that PUT's result.
  const presetTicketRef = useRef(0);

  const applyDesktopSettings = useCallback((settings: SettingsResponse) => {
    setDesktopSettings(settings);
    setDesktopPreset(presetFromBackend(settings));
    setPresetNeedsReapply(presetIsNResultsOnly(settings));
  }, []);

  // B9 (issue #67) + settings-wiring-honesty (AC1/AC2): read the desktop
  // backend's settings when the session appears (mount) AND whenever the app
  // switches into api mode, and derive the Response Quality display state
  // from them — never a silent PUT.
  // Key the read on the session's IDENTITY STRING, not on the wrapper object's
  // identity. The wrapper is a fresh object whenever its provider returns a new
  // value, and an effect that depends on that identity re-fires on every render:
  // each pass then re-reads the backend, sets state, re-renders, and repeats -
  // an unbounded loop that starves the event loop. The baseUrl changes exactly
  // when the session does, and comparing a string makes the dependency honest.
  const desktopSessionKey = desktopSession?.baseUrl ?? null;
  const desktopReadRef = useRef<{ key: string | null; mode: string | null }>({ key: null, mode: null });
  useEffect(() => {
    const previous = desktopReadRef.current;
    desktopReadRef.current = { key: desktopSessionKey, mode };
    if (!electronMode || !desktopSession) return;
    const sessionChanged = previous.key !== desktopSessionKey;
    const enteredApi = mode === 'api' && previous.mode !== 'api';
    if (!sessionChanged && !enteredApi) return;
    const ticket = ++presetTicketRef.current;
    (async () => {
      try {
        const settings = await desktopSession.apiClient.getSettings();
        if (!isMountedRef.current) return;
        const profile = settings['inference.profile'];
        if (profile === 'quality' || profile === 'fast' || profile === 'auto') {
          setDesktopProfile(profile);
        }
        // issue #155: the backend reports the selection in its widened form.
        const gpu = settings['inference.vulkan'];
        if (gpu === 'auto' || gpu === true || gpu === false) {
          setDesktopGpu(gpu === 'auto' ? 'auto' : gpu === true ? 'gpu' : 'cpu');
        }
        if (ticket === presetTicketRef.current) applyDesktopSettings(settings);
      } catch (err) {
        if (isMountedRef.current) setDesktopSettingsError(err instanceof Error ? err.message : String(err));
      }
      if (!sessionChanged) return;
      try {
        const status = await fetchModelStatus(desktopSession);
        if (isMountedRef.current) setDesktopStatus(status);
      } catch {
        if (isMountedRef.current) setDesktopStatus(null);
      }
    })();
  }, [electronMode, desktopSessionKey, mode, applyDesktopSettings]);

  // B9: persist an inference-profile override to the backend (AC3 — survives
  // restart through the backend's settings sidecar).
  const handleDesktopProfileChange = useCallback(
    (profile: 'quality' | 'fast' | 'auto') => {
      if (!desktopSession) return;
      setDesktopProfile(profile);
      desktopSession.apiClient
        .updateSettings({ 'inference.profile': profile })
        // The profile decides which model answers, so tell App to re-read
        // /status/models: the sidebar footer chip names the model from that
        // snapshot and would otherwise keep the old profile until a reload.
        .then(() => notifyDesktopModelsChanged())
        .catch((err) => setDesktopSettingsError(err instanceof Error ? err.message : String(err)));
    },
    [desktopSession]
  );

  // issue #155: persist the GPU preference. The backend reloads the resident
  // model on an effective change, so this takes effect without a restart; the
  // status snapshot is re-read so the displayed backend follows the decision.
  const handleDesktopGpuChange = useCallback(
    (value: 'auto' | 'gpu' | 'cpu') => {
      if (!desktopSession) return;
      setDesktopGpu(value);
      setGpuTestNote(null);
      desktopSession.apiClient
        .updateSettings({
          'inference.vulkan': value === 'auto' ? 'auto' : value === 'gpu',
        })
        .then(() => notifyDesktopModelsChanged())
        .then(() => fetchModelStatus(desktopSession))
        .then((status) => setDesktopStatus(status))
        .catch((err) => setDesktopSettingsError(err instanceof Error ? err.message : String(err)));
    },
    [desktopSession]
  );

  // issue #155: re-run the out-of-process probe on demand, so a machine whose
  // driver changed can recover from a stale negative verdict without a restart.
  const handleGpuTest = useCallback(() => {
    if (!desktopSession) return;
    setGpuTestPending(true);
    setGpuTestNote(null);
    desktopSession.apiClient
      .testGpu()
      .then((result) => {
        setGpuTestNote(
          result.ok
            ? `GPU usable: ${result.device ?? result.backend}`
            : `GPU not usable, CPU inference stays on. ${result.reason}`
        );
        return fetchModelStatus(desktopSession).then((status) => setDesktopStatus(status));
      })
      .catch((err) => setGpuTestNote(`GPU test failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setGpuTestPending(false));
  }, [desktopSession]);

  // settings-wiring-honesty (AC2/AC3; user decision 2026-09-30, reversing PR
  // #138's rag_n_results-only mirror): with a desktop session, a preset change
  // PUTs the preset's full patch — result count, reranking, max tokens and
  // temperature — in EVERY mode, since the preset is a backend setting there.
  // The browser app has no backend to write; its preset applies to
  // browser-local chat only (the persisted `ragPreset`).
  const handleRagPresetChange = useCallback(
    (preset: RAGPreset) => {
      setPresetError(null);
      if (desktopApp && !desktopSession) {
        // Desktop app whose backend session is not up: nothing is applied
        // and the controlled radios keep showing the previous selection.
        setPresetError('The desktop backend is not available, so the preset was not applied. Try again once it has started.');
        return;
      }
      const previousRagPreset = ragPreset;
      setRagPreset(preset);
      if (!desktopSession) return;
      const previousDisplay = desktopPreset;
      const previousNeedsReapply = presetNeedsReapply;
      const ticket = ++presetTicketRef.current;
      setDesktopPreset({ kind: 'preset', preset });
      // The full patch is being sent, so every preset setting will be explicit.
      setPresetNeedsReapply(false);
      desktopSession.apiClient
        .updateSettings({ ...DESKTOP_PRESET_SETTINGS[preset] })
        .then((response) => {
          if (!isMountedRef.current || ticket !== presetTicketRef.current) return;
          // A backend that reports explicit_keys confirms what it stored
          // (runtime-guarded: older desktop builds omit the field).
          if (response !== null && typeof response === 'object' && Array.isArray(response.explicit_keys)) {
            applyDesktopSettings(response);
          }
        })
        .catch((err) => {
          if (!isMountedRef.current || ticket !== presetTicketRef.current) return;
          setDesktopPreset(previousDisplay);
          setPresetNeedsReapply(previousNeedsReapply);
          setRagPreset(previousRagPreset);
          setPresetError(
            `The preset could not be applied to the desktop backend: ${err instanceof Error ? err.message : String(err)}`
          );
        });
    },
    [desktopApp, desktopSession, desktopPreset, presetNeedsReapply, ragPreset, setRagPreset, applyDesktopSettings]
  );

  // settings-wiring-honesty (IC1): "Reset to defaults" clears the preset keys
  // on the desktop backend (the PUT `reset` directive), so result count,
  // reranking and generation follow the server/profile defaults again. The
  // response's explicit_keys confirm the reset.
  const handlePresetReset = useCallback(() => {
    if (!desktopSession) return;
    setPresetError(null);
    const ticket = ++presetTicketRef.current;
    desktopSession.apiClient
      .updateSettings({ reset: [...DESKTOP_PRESET_KEYS] })
      .then(async (response) => {
        const settings =
          response !== null && typeof response === 'object' && Array.isArray(response.explicit_keys)
            ? response
            : await desktopSession.apiClient.getSettings();
        if (!isMountedRef.current || ticket !== presetTicketRef.current) return;
        applyDesktopSettings(settings);
      })
      .catch((err) => {
        if (!isMountedRef.current || ticket !== presetTicketRef.current) return;
        setPresetError(
          `The desktop backend could not reset the preset: ${err instanceof Error ? err.message : String(err)}`
        );
      });
  }, [desktopSession, applyDesktopSettings]);

  // isMountedRef to guard async state updates after unmount
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (clearTimeoutRef.current) clearTimeout(clearTimeoutRef.current);
      if (reloadTimeoutRef.current) clearTimeout(reloadTimeoutRef.current);
    };
  }, []);

  // settings-wiring-honesty (AC10): open at a requested section — scroll it
  // into view and move focus to its heading (tabIndex -1) so keyboard and
  // screen-reader users land on the destination, not the page top.
  useEffect(() => {
    if (!initialSection) return;
    focusSettingsSection(initialSection);
    // sectionRequest changes on every request, so re-clicking a link to the section
    // Settings already targets scrolls and focuses again (state alone would not change).
  }, [initialSection, sectionRequest]);

  // Check model cache status — engine-aware (issue #24 F4).
  // Previously this called checkModelCached(preferredModel) which defaulted
  // engine='webllm', so a wllama user saw "Not cached" for their packaged GGUF.
  // Now resolve the model id per-engine via modelIdForEngine and pass the
  // actually-selected browserEngine.
  useEffect(() => {
    // PRR-004: cancellation token prevents an older, slower checkModelCached
    // promise from overwriting modelCached with stale data after a rapid
    // engine switch. Mirrors the cancelled-flag pattern in the detect effect.
    let cancelled = false;
    const modelId = modelIdForEngine(browserEngine);
    readinessGate.checkModelCached(modelId, browserEngine).then((cached) => {
      if (!cancelled && isMountedRef.current) setModelCached(cached);
    });
    return () => {
      cancelled = true;
    };
  }, [browserEngine, readinessGate]);

  // Detect hardware capability + packaged-model readiness once on mount.
  useEffect(() => {
    let cancelled = false;
    detectEngineCapability().then((cap) => {
      if (!cancelled) setCapability(cap);
    });
    if (!isElectron()) {
      checkPackagedModels().then((report) => {
        if (!cancelled) setPackagesReady(report);
      });
    }
    return () => {
      cancelled = true;
    };
  }, []);

  // Update memory pressure periodically (issue #24 F7).
  // Previously ran exactly once; now refreshes every 5s while Settings is open.
  useEffect(() => {
    const updateMemoryStatus = () => {
      const pressure = getMemoryPressureStatus();
      const budget = getMemoryBudget();
      setMemoryPressure(pressure);
      setMemoryAvailable(budget.availableMB);
      setMemoryTotal(budget.totalMB);
    };

    updateMemoryStatus();
    const intervalId = setInterval(updateMemoryStatus, 5000);
    return () => clearInterval(intervalId);
  }, []);

  // Handle theme preference change (issue #24 F5).
  // Delegates entirely to ThemeContext.setTheme, which persists/clears
  // localStorage['theme-preference'] and applies the theme. 'system' clears
  // the stored preference so the OS media-query listener follows changes.
  const handleThemeChange = useCallback(
    (newTheme: ThemePreference) => {
      setTheme(newTheme);
    },
    [setTheme]
  );

  // Download model (issue #24 F3).
  // webllm-only: downloads weights from the WebLLM CDN into Cache Storage.
  // wllama weights are packaged same-origin and need no download.
  const handleDownloadModel = useCallback(async () => {
    // PRR-006: engine guard — only webllm has a download step. The UI button
    // is also gated to webllm, but this prevents a future caller from
    // triggering a webllm download while wllama is selected.
    if (browserEngine !== 'webllm') return;

    if (!downloadManagerRef.current) {
      downloadManagerRef.current = new ModelDownloadManager();
    }

    setIsDownloading(true);
    setIsQuotaError(false);
    setDownloadProgress(null);

    try {
      await downloadManagerRef.current.downloadModel(WEBLLM_DEFAULT_MODEL_ID, (progress) => {
        if (!isMountedRef.current) return;
        setDownloadProgress(progress);
        if (progress.status === 'complete') {
          setModelCached(true);
          setIsDownloading(false);
          // Re-dispatch the readiness gate so the rest of the app (e.g. the chat
          // model-block overlay) flips to isModelReady=true now that the model
          // is in Cache Storage. Without this, the cached readiness result still
          // reports modelCached=false until an engine switch forces a re-check.
          // (issue #21 F3)
          resetReadinessCache();
          void ensureReadinessGateChecked('webllm');
        } else if (progress.status === 'error') {
          setIsDownloading(false);
        }
      });
    } catch (err: unknown) {
      if (!isMountedRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes('quota') ||
        message.includes('QuotaExceededError') ||
        message.includes('IndexedDB')
      ) {
        setIsQuotaError(true);
      }
      setIsDownloading(false);
    }
  }, [browserEngine]);

  // Cancel download
  const handleCancelDownload = useCallback(() => {
    downloadManagerRef.current?.cancelDownload();
    setIsDownloading(false);
  }, []);

  // Clear cache (two-click confirm) — issue #24 F1.
  // Previously deleted a nonexistent bare 'doc-qa-documents' DB (no profile
  // prefix) and an OPFS dir no engine uses — a near-total no-op. Now reuses
  // PR-4's profile-scoped namespace utilities to delete the real user-prefixed
  // document/keyword/vector-mapping DBs, the EdgeVec HNSW blob, the settings
  // DB, and the webllm Cache Storage entries. (Orphan namespaces: retired
  // from this path — see the Profile data section, R3-5.)
  // settings-wiring-honesty (AC5): it also removes every registered
  // browser-stored user setting (lib/storage/persisted-keys) and then reloads,
  // so the in-memory contexts cannot re-persist the cleared values.
  const handleClearCacheClick = useCallback(async () => {
    if (clearCacheState === 'idle') {
      setClearCacheState('confirming');
      clearTimeoutRef.current = setTimeout(() => {
        setClearCacheState('idle');
        clearTimeoutRef.current = null;
      }, 3000);
    } else if (clearCacheState === 'confirming') {
      // Second click — clear cache
      if (clearTimeoutRef.current) {
        clearTimeout(clearTimeoutRef.current);
        clearTimeoutRef.current = null;
      }
      setClearCacheState('idle');
      setClearCacheResult('clearing');
      setClearCacheReloading(false);
      // An in-flight model download is cancelled first (its cache entries are
      // about to be deleted underneath it).
      if (isDownloading) handleCancelDownload();

      // PR #140 review (FB140-011): every step runs in its own try/catch, so
      // one failure (realistically the EdgeVec delete) no longer skips the
      // rest — above all the saved-settings removal the copy promises.
      let failed = false;
      const attempt = async (step: string, run: () => Promise<void>): Promise<void> => {
        try {
          await run();
        } catch (err) {
          failed = true;
          console.error(`Error clearing cache (${step}):`, err);
        }
      };

      // getProfilePrefix never throws (storage failures fall back internally).
      const prefix = getProfilePrefix();

      // 1. Current profile's document/keyword/vector-mapping IndexedDBs.
      await attempt('profile databases', () => deleteNamespace(prefix));

      // 2. EdgeVec HNSW blob (key in shared edgevec-db, store 'data').
      //    Resolves PRR-008: deleteNamespace cannot reach this shared DB.
      await attempt('vector index', () => deleteEdgeVecBlob(prefix));

      // (3 — the old blanket orphan-namespace deletion step — is RETIRED,
      // issue #34 item 6p R3-5: unregistered namespaces are surfaced in
      // Settings → Profile data with explicit per-prefix Adopt/Delete rows,
      // and a colleague's REGISTERED profile is never touched by another
      // profile's Clear Cache.)

      // 4. Legacy settings IndexedDB (non-prefixed; written by earlier builds).
      await attempt('legacy settings database', () =>
        new Promise<void>((resolve) => {
          const settingsDeleteReq = indexedDB.deleteDatabase(SETTINGS_DB_NAME);
          settingsDeleteReq.onsuccess = () => resolve();
          settingsDeleteReq.onerror = () => resolve();
          settingsDeleteReq.onblocked = () => resolve();
        })
      );

      // 5. WebLLM Cache Storage (web-llm scopes artifacts across three
      //    named caches: model weights, model config, and the wasm runtime).
      await attempt('WebLLM model files', async () => {
        if (typeof caches !== 'undefined' && typeof caches.delete === 'function') {
          await Promise.all(
            ['webllm/model', 'webllm/config', 'webllm/wasm'].map((cacheName) =>
              caches.delete(cacheName).catch(() => {})
            )
          );
        }
      });

      // 6. ALWAYS: every registered browser-stored user setting (inference
      //    mode blob, theme, external model connection and API key —
      //    including the session-only key — sidebar, last-opened course).
      //    Internal bookkeeping keys are kept. The session-only entries are
      //    cleared after settingsCleared is set, so a sessionStorage failure
      //    still reports an error AND still reloads.
      let settingsCleared = false;
      try {
        clearUserSettings();
        settingsCleared = true;
        clearSessionSettings();
      } catch (err) {
        failed = true;
        console.error('Error clearing cache (saved settings):', err);
      }

      // 7. Browser app only (browser-training-parity): installed training and
      //    knowledge packs (origin-private files + registry) and the
      //    player-origin service worker, each its own step like the rest. The
      //    desktop app's packs live in its backend and are managed on the
      //    Documents page.
      if (!desktopApp) {
        await attempt('installed packs', () => getBrowserPackManager().clearAll());
        await attempt('course player service worker', () => releaseBrowserTrainingIfEmpty());
      }

      // Issue #366 (WI5): clear_cache audit row - the confirmed clear executed
      // (the arming click never reaches here). AWAITED before the reload is
      // scheduled (a pending IndexedDB write would race the reload); its
      // REJECTION is swallowed so the existing reload/failure behavior
      // proceeds unchanged. The audit db itself SURVIVES clear-cache (its
      // lifecycle is retention + the audit viewer's own Clear - disclosed in
      // the section copy + CONFIGURATION.md).
      try {
        await appendAuditEvent('clear_cache', null);
      } catch {
        /* swallowed: a governance-log write failure never changes clear-cache behavior */
      }

      setClearCacheResult(failed ? 'error' : 'cleared');
      setClearCacheReloading(settingsCleared);

      // Reload whenever the saved settings were removed — even after a failed
      // step — so every context starts from the cleared storage (the React
      // state still holds the old values until then).
      if (settingsCleared) {
        reloadTimeoutRef.current = setTimeout(() => {
          reloadTimeoutRef.current = null;
          if (isMountedRef.current) (reloadPage ?? (() => window.location.reload()))();
        }, RELOAD_AFTER_CLEAR_MS);
      }

      // Clear the result status after a few seconds so it doesn't linger.
      if (clearTimeoutRef.current) {
        clearTimeout(clearTimeoutRef.current);
      }
      clearTimeoutRef.current = setTimeout(() => {
        setClearCacheResult('idle');
        setClearCacheReloading(false);
        clearTimeoutRef.current = null;
      }, 3000);
    }
  }, [clearCacheState, isDownloading, handleCancelDownload, reloadPage, desktopApp]);

  // settings-wiring-honesty: in the desktop app the checked preset reflects
  // the BACKEND (none checked while unread, custom, or on defaults); in the
  // browser app it is the persisted browser-local preset.
  const presetChecked = (preset: RAGPreset): boolean =>
    electronMode
      ? desktopPreset?.kind === 'preset' && desktopPreset.preset === preset
      : ragPreset === preset;
  const rerankUnavailable = electronMode && desktopSettings?.reranking_available === false;

  // Format memory for display
  const formatMemory = (mb: number): string => {
    if (mb >= 1024) {
      return `${(mb / 1024).toFixed(1)} GB`;
    }
    return `${mb} MB`;
  };

  const hardwareItems: KeyValueItem[] = capability
    ? [
        {
          label: 'WebGPU',
          value: <StatusBadge status={capability.webgpu ? 'ready' : 'error'} label={capability.webgpu ? 'Available' : 'Not available'} />,
        },
        {
          label: 'Multi-threading',
          value: <StatusBadge status={capability.crossOriginIsolated ? 'ready' : 'not-ready'} label={capability.crossOriginIsolated ? 'Enabled' : 'Single-threaded'} />,
        },
        { label: 'Memory Tier', value: <span className="settings-strong">{capability.memoryTier}</span> },
        {
          label: 'Recommended Engine',
          value: (
            <span className="settings-strong settings-tone--accent">
              {capability.recommendedEngine === 'wllama' ? 'wllama' : 'WebLLM'}
            </span>
          ),
        },
      ]
    : [];

  // ====================================================================
  // Built-in model settings (Model & connection, generator source
  // "Built-in model"). settings-wiring-honesty (AC4): only the desktop app
  // has a second place the built-in model can run (its backend, "api"
  // mode); the browser app is standalone, so it shows no run-location
  // choice and no API-server option or copy.
  // ====================================================================
  const builtInPanel = (
    <>
      {desktopApp && (
        <SettingsSubsection title="Where the built-in model runs" headingId="inference-mode-heading">
          {/* #265 (AC7): the desktop package deliberately ships no browser-LLM
              weights, so browser-local is not a runnable target inside
              Electron — the card offers the desktop backend only (decision
              comment 6825525627: Electron browser-local hidden). */}
          <SettingsRadioCards<'api'>
            legend="Where the built-in model runs"
            name="inference-mode"
            isChecked={(value) => mode === value}
            onChange={(value) => setMode(value)}
            options={[
              {
                value: 'api',
                label: 'Desktop backend',
                description: "Runs in the desktop app's built-in backend (llama.cpp; starts automatically with the app).",
                descriptionId: 'api-desc',
              },
            ]}
          />
        </SettingsSubsection>
      )}

      {/* Desktop backend status (Electron mode only — issue #67): connectivity,
          active inference profile and per-profile model presence; the profile
          override persists via PUT /settings (backend settings sidecar). */}
      {electronMode && (
        <SettingsSubsection title="Desktop backend" headingId="desktop-backend-heading">
          <p className="settings-text">
            This app is using its built-in desktop backend
            {desktopSession ? ` at ${desktopSession.baseUrl}` : ''}. Its settings are stored by the
            backend and survive restarts.
          </p>
          {/* settings-wiring-honesty (AC7): the profile picks the desktop
              backend's local model, so it is shown only while that backend
              generates (api mode). */}
          {mode === 'api' ? (
            <div className="settings-group">
              <p className="settings-label">Inference profile</p>
              <p className="settings-text">
                Answer length and temperature follow this profile unless a Response
                Quality preset set them explicitly; an explicit preset wins until you
                reset it.
              </p>
              <SettingsRadioCards<'quality' | 'fast' | 'auto'>
                legend="Inference profile"
                name="desktop-inference-profile"
                isChecked={(profile) => desktopProfile === profile}
                onChange={(profile) => handleDesktopProfileChange(profile)}
                options={[
                  { value: 'quality', label: 'Quality' },
                  { value: 'fast', label: 'Fast' },
                  { value: 'auto', label: 'Auto (choose by free memory)' },
                ]}
              />
            </div>
          ) : (
            <p className="settings-text">
              The inference profile applies only when the built-in model runs in the desktop backend.
            </p>
          )}
          {/* issue #155: the GPU decision, its reason, and the override.
              Rendered inside the desktop-backend block because that is where
              the local engine actually runs; an external endpoint has no local
              compute backend, and mode !== 'api' already replaces the profile
              control with an explanation. */}
          {mode === 'api' && (
            <div className="settings-group" data-testid="desktop-gpu-section">
              <p className="settings-label">GPU acceleration</p>
              <p className="settings-text">
                {desktopStatus?.gpu ? (
                  <>
                    Detected backend: {desktopStatus.gpu.backend}.
                    {desktopStatus.gpu.device ? ` Device: ${desktopStatus.gpu.device}.` : ' No device name was reported.'}{' '}
                    {desktopStatus.gpu.reason}
                  </>
                ) : (
                  'The backend has not reported a GPU decision. If an external endpoint is generating, no local compute backend is involved.'
                )}
              </p>
              <SettingsRadioCards<'auto' | 'gpu' | 'cpu'>
                legend="GPU acceleration"
                name="desktop-gpu-acceleration"
                isChecked={(value) => desktopGpu === value}
                onChange={(value) => handleDesktopGpuChange(value)}
                // A checked radio fires no change event, so re-selecting the
                // current choice re-PUTs the same value instead — the same
                // pattern as the response-quality preset cards above.
                //
                // PR #159 review PRR-031: this previously claimed re-selecting
                // 'auto' would "re-run the probe decision". It does not — a
                // settings PUT only re-reads the EXISTING verdict; a re-probe is
                // the separate button below. The comment promised an affordance
                // the handler never had.
                onOptionClick={(value) => {
                  if (desktopGpu === value) handleDesktopGpuChange(value);
                }}
                options={[
                  {
                    value: 'auto',
                    label: 'Automatic',
                    description:
                      'Test this machine once and use the GPU when it works. Falls back to CPU otherwise.',
                    descriptionId: 'desktop-gpu-auto-desc',
                  },
                  {
                    value: 'gpu',
                    label: 'Always use the GPU',
                    description:
                      'Use the GPU even when the automatic test says it will not work. A GPU that cannot load then reports the error rather than quietly using the CPU.',
                    descriptionId: 'desktop-gpu-on-desc',
                  },
                  {
                    value: 'cpu',
                    label: 'Never use the GPU',
                    description: 'Run every answer on the CPU.',
                    descriptionId: 'desktop-gpu-off-desc',
                  },
                ]}
              />
              <p className="settings-text">
                {/* PR #159 review PRR-024: this was the only hand-rolled
                    <button> in web_ui/src, carrying neither `ui-focusable`
                    (the project's focus ring) nor a variant class. The Button
                    primitive supplies the ring, the busy spinner and
                    aria-busy/aria-disabled. */}
                <Button variant="secondary" onClick={handleGpuTest} loading={gpuTestPending} disabled={gpuTestPending}>
                  {gpuTestPending ? 'Testing…' : 'Test GPU acceleration again'}
                </Button>
              </p>
              {/* PR #159 review PRR-023: the result was written into a
                  role="status" region mounted together with its own text, which
                  is not reliably announced. The repo documents the opposite
                  rule (App.tsx:62-64, design-language.md:150) and mounts its
                  other regions unconditionally, so this one is always in the
                  accessibility tree and only its TEXT varies. */}
              <p className="settings-text settings-live" role="status">
                {gpuTestNote}
              </p>
            </div>
          )}
          <div className="settings-group">
            <p className="settings-label">Model availability</p>
            {desktopStatus === null ? (
              <p className="settings-text">Model status unavailable (backend reachable for chat only if a model loads).</p>
            ) : (
              <ul className="settings-list">
                <li>
                  Quality model: {desktopStatus.models.quality.present ? 'found' : 'not found'}
                </li>
                <li>
                  Fast model: {desktopStatus.models.fast.present ? 'found' : 'not found'}
                </li>
                <li>
                  Active profile right now: {desktopStatus.profile}
                  {desktopStatus.engine === 'stub' ? ' (development stub backend)' : ''}
                </li>
              </ul>
            )}
          </div>
        </SettingsSubsection>
      )}

      {/* Browser engine + model cache status (issue #24 F2/F3/F4) and the
          hardware diagnostic. settings-wiring-honesty (AC7): rendered only
          while the built-in model runs in this window; otherwise one muted
          line explains why. */}
      {mode !== 'browser-local' ? (
        <p className="settings-text" data-testid="browser-engine-hidden">
          The browser engine and the hardware check apply only when the built-in model runs in this window.
        </p>
      ) : (
        <>
          <SettingsSubsection title="Browser engine" headingId="browser-engine-heading">
            <p className="settings-text">
              Which engine runs the built-in model in this {desktopApp ? 'window' : 'browser'}.
              {capability && (
                <>
                  {' '}Recommended for this device:{' '}
                  <strong>{capability.recommendedEngine === 'wllama' ? 'wllama' : 'WebLLM'}</strong>.
                </>
              )}
            </p>
            <SettingsRadioCards<'wllama' | 'webllm'>
              legend="Select browser engine"
              name="browser-engine"
              isChecked={(engine) => browserEngine === engine}
              onChange={(engine) => setBrowserEngine(engine)}
              // #265 (AC2/AC3): the wllama option tells the truth about the
              // packaged LFM2 model (WebGPU when available, CPU otherwise;
              // text-only), and WebLLM is an option only in plain dev builds
              // (engine-visibility.ts) — its 1.9 GB Llama download contradicts
              // every packaged build's offline guarantee.
              options={([
                {
                  id: 'wllama' as const,
                  label: 'wllama (WebGPU when available, CPU otherwise)',
                  desc: 'Runs the bundled LFM2 model offline; text only.',
                },
                ...(WEBLLM_VISIBLE
                  ? [
                      {
                        id: 'webllm' as const,
                        label: 'WebLLM (WebGPU)',
                        desc: 'Downloads Llama 3.2 (~1.9 GB) from the internet; not the packaged model.',
                      },
                    ]
                  : []),
              ]).map((opt) => ({
                value: opt.id,
                label: opt.label,
                descriptionId: `${opt.id}-desc`,
                description: (
                  <>
                    {opt.desc}
                    {/* AC9: the ONE derived recommendation (same source as
                        the header and the Hardware row) — engine-capability
                        recommends among visible engines only, so WebLLM is
                        never recommended where it is hidden. */}
                    {capability?.recommendedEngine === opt.id && ' Recommended.'}
                  </>
                ),
              }))}
            />
            {capability && browserEngine === 'webllm' && !capability.webgpu && (
              <p className="settings-text settings-tone--danger">
                WebGPU was not detected — WebLLM will not run on this device. Switch to wllama, or use the desktop app or an external model server.
              </p>
            )}

            {/* Model cache status + download — engine-aware. The status
                reflects the actually-selected engine, and the Download button
                only shows for webllm (the only engine with a download step). */}
            <div className="settings-group" role="status" aria-live="polite">
              <div className="settings-row">
                <span className="settings-label settings-row">
                  Status:
                  {desktopApp && browserEngine === 'wllama' ? (
                    // Issue #247 (AC2): the desktop package deliberately ships
                    // no browser-LLM weights, so "cached or not" is not a
                    // meaningful question inside Electron — rendering the
                    // broken-install copy here would misclassify an intentional
                    // exclusion as a defect.
                    <span className="settings-text">
                      Not applicable in the desktop app — the built-in backend generates answers; the browser model is not used here.
                    </span>
                  ) : modelCached ? (
                    <StatusBadge status="ready" label="Cached" />
                  ) : (
                    <StatusBadge status="not-ready" label="Not cached" />
                  )}
                </span>
              </div>

              {isDownloading && (
                <ModelDownloadProgress
                  progress={downloadProgress}
                  onCancel={handleCancelDownload}
                  isQuotaError={isQuotaError}
                />
              )}

              {browserEngine === 'webllm' && WEBLLM_VISIBLE && !modelCached && !isDownloading && (
                <>
                  <div className="settings-row">
                    <Button variant="primary" onClick={handleDownloadModel}>
                      Download Model
                    </Button>
                  </div>
                  <p className="settings-text settings-tone--warning">
                    Requires internet access (~1.9 GB) — downloads weights from the WebLLM CDN.
                  </p>
                </>
              )}

              {browserEngine === 'webllm' && WEBLLM_VISIBLE && modelCached && !isDownloading && (
                <span className="settings-label settings-tone--accent">
                  Model ready to use
                </span>
              )}

              {browserEngine === 'wllama' && modelCached && (
                <p className="settings-text">
                  Weights are bundled with this build — no download needed. The model loads automatically on first use.
                </p>
              )}
              {/* PRR-042 (4.5 review): the not-applicable badge above already
                  tells desktop users the browser model is intentionally unused —
                  the broken-install copy must not contradict it. The desktop
                  package ships no browser-LLM weights by design. */}
              {browserEngine === 'wllama' && !modelCached && !desktopApp && (
                <p className="settings-text settings-tone--warning" data-testid="missing-model-note">
                  The packaged model is missing from this build. The wllama engine cannot download it. Contact your administrator, or set up a local server or cloud model under Model & connection below.{' '}
                  {/* #265 (AC9): developer hint — the note renders only outside
                      Electron (!desktopApp), and staging the model is a
                      from-source action, so the build:offline hint belongs
                      exactly here. */}
                  Building from source? Run npm run build:offline to stage the model.
                </p>
              )}
            </div>
          </SettingsSubsection>

          <SettingsSubsection
            title="Hardware capability"
            headingId="hardware-heading"
            description="Detected hardware features and recommended configuration"
          >
            {capability ? (
              <>
                <ProgressBar
                  value={capability.tier === 'green' ? 100 : capability.tier === 'yellow' ? 50 : 10}
                  max={100}
                  label={`Hardware Suitability: ${capability.tier === 'green' ? 'Good' : capability.tier === 'yellow' ? 'Limited' : 'Not suitable — use the desktop app or an external model'}`}
                  color={capability.tier === 'green' ? 'success' : capability.tier === 'yellow' ? 'warning' : 'danger'}
                />
                <KeyValueList items={hardwareItems} className="settings-hardware" />
                {capability.reasons.length > 0 && (
                  <p className="settings-text settings-hardware__reasons">{capability.reasons.join(' ')}</p>
                )}
              </>
            ) : (
              <p className="settings-text">Detecting hardware capability…</p>
            )}
          </SettingsSubsection>
        </>
      )}
    </>
  );

  return (
    <div className="settings-page">
      <PageHeader
        title="Settings"
        description="Choose how answers are generated, and manage appearance and storage."
      />

      {/* Single-scroller ownership (trace external-llm-provider-settings): the
          AppShell <main> is the ONLY scroller; nothing in this page sets overflow
          (the section nav is position: sticky, bounded by the page body), so the
          header, the nav and the sections move together. */}
      <div className="settings-page__body">
        <SettingsNav items={SETTINGS_SECTIONS} />

        <div className="settings-page__sections">
          {/* ================================================================ */}
          {/* 1. Model & connection: generator source, built-in model, and the */}
          {/* external endpoint (universal-provider-settings-overhaul). The id */}
          {/* is the model-blocked overlay's and the connection chip's target. */}
          {/* ================================================================ */}
          <ExternalModelSection
            id={MODEL_CONNECTION_SECTION_ID}
            builtIn={builtInPanel}
            // Shown for every generator source: a failed backend settings read must
            // stay visible even while an external model is selected.
            notice={desktopSettingsError ? <Banner tone="danger">Settings error: {desktopSettingsError}</Banner> : null}
          />

          {/* ================================================================ */}
          {/* 2. Answers (Response Quality / RAG preset) */}
          {/* ================================================================ */}
          <SettingsSection
            id="answers"
            title="Answers"
            headingId="answers-heading"
            focusableHeading
            description="How answers are retrieved and written."
          >
            <SettingsSubsection title="Response quality" headingId="rag-preset-heading">
              <p className="settings-text">
                {electronMode
                  ? "Trade speed for answer quality. Each preset sets the desktop backend's result count, reranking, answer length and temperature, and also applies to chat in this window."
                  : 'Trade speed for answer quality (an external model also uses its answer length and temperature).'}
              </p>
              <SettingsRadioCards<RAGPreset>
                legend="Select response quality preset"
                name="rag-preset"
                isChecked={presetChecked}
                onChange={(preset) => handleRagPresetChange(preset)}
                // A checked radio fires no change event, so re-selecting the
                // preset matched on rag_n_results alone (settings saved before
                // presets wrote the full patch) re-applies its full patch on
                // click instead.
                onOptionClick={(preset) => {
                  if (electronMode && presetNeedsReapply && presetChecked(preset)) handleRagPresetChange(preset);
                }}
                options={(['fast', 'balanced', 'quality'] as const).map((preset) => ({
                  value: preset,
                  label: RAG_PRESET_LABELS[preset].label,
                  descriptionId: `rag-${preset}-desc`,
                  description: (
                    <>
                      {RAG_PRESET_LABELS[preset].description}
                      {electronMode &&
                        (presetNeedsReapply && presetChecked(preset)
                          ? ' Re-select a preset to apply its reranking and answer settings.'
                          : " On the desktop backend it overrides the inference profile's answer length and temperature until reset.")}
                      {rerankUnavailable && DESKTOP_PRESET_SETTINGS[preset].rag_reranking_enabled &&
                        ' Reranking unavailable on this installation.'}
                    </>
                  ),
                }))}
              />
              {/* settings-wiring-honesty (AC1): the desktop display state comes
                  from the backend; say so when it is not one of the presets. */}
              {electronMode && desktopPreset?.kind === 'custom' && (
                <p className="settings-text" data-testid="rag-preset-state">
                  Custom server settings: the desktop backend&apos;s values match no preset.
                  Chat in this window uses the {RAG_PRESET_LABELS[ragPreset].label} preset.
                </p>
              )}
              {electronMode && desktopPreset?.kind === 'defaults' && (
                <p className="settings-text" data-testid="rag-preset-state">
                  Using server defaults: no preset is applied to the desktop backend, so answer
                  length and temperature follow the inference profile.
                </p>
              )}
              {electronMode && desktopPreset !== null && desktopPreset.kind !== 'defaults' && (
                <div className="settings-row">
                  <Button variant="secondary" onClick={handlePresetReset}>
                    Reset to defaults
                  </Button>
                  <span className="settings-text">
                    Clears the preset on the desktop backend so it uses its default result count,
                    reranking and inference-profile answer settings.
                  </span>
                </div>
              )}
              {presetError && <Banner tone="danger">{presetError}</Banner>}
            </SettingsSubsection>
          </SettingsSection>

          {/* ================================================================ */}
          {/* 3. Appearance */}
          {/* ================================================================ */}
          <SettingsSection id="appearance" title="Appearance" headingId="appearance-heading" focusableHeading>
            <div className="settings-group">
              <SegmentedControl
                legend="Theme"
                value={themePreference}
                onChange={(value) => handleThemeChange(value as ThemePreference)}
                options={(['light', 'dark', 'system'] as const).map((option) => ({
                  value: option,
                  label: option.charAt(0).toUpperCase() + option.slice(1),
                }))}
              />
              <p className="settings-text">
                System follows your OS color scheme and updates automatically when it changes.
              </p>
            </div>
          </SettingsSection>

          {/* ================================================================ */}
          {/* 4. Storage & privacy */}
          {/* ================================================================ */}
          <SettingsSection
            id="storage-privacy"
            title="Storage & privacy"
            headingId="storage-privacy-heading"
            focusableHeading
            description="What this app keeps on this device, and how to remove it."
          >
            <p className="settings-text" data-testid="privacy-note">
              Your documents, search indexes and conversations are kept on this device
              {desktopApp ? ' (by the desktop backend and in this app window)' : ', in this browser'}. Your
              documents and questions leave this device only when an external model is switched on (Model
              &amp; connection). Update checks (Updates) and WebLLM model downloads use the network only after
              you opt in or start them.
            </p>
            {/* ==============================================================
                Shared-workstation posture (issue #34 item 6p): the profile
                surface (registry, switch, create, orphan Adopt/Delete,
                corrupt-registry recovery, legacy conversation adoption).
                ============================================================== */}
            {!desktopApp && <SettingsProfileSection />}
            {/* Storage-pressure indicator (issue #34 item 7, AC4). */}
            <SettingsStorageSection />
            {/* Inactivity auto-clear threshold (issue #34 item 6p, AC6). */}
            <InactivityTimeoutControl />
            {/* Issue #366 (WI5): bounded read-only audit viewer + two-click
                Clear (local-only, non-exportable - PROPOSED policy). */}
            <SettingsAuditSection />
            {/* Per-kind packaged-model readiness (issue #24 F6): each kind is
                reported individually, scoped to the selected engine. */}
            {packagesReady && (
              <div
                className={`settings-well ${packagesReady.allReady ? 'settings-well--success' : 'settings-well--danger'}`}
                aria-live="polite"
              >
                <PackagedModelReadiness
                  report={packagesReady}
                  browserEngine={browserEngine}
                />
                {!packagesReady.allReady && packagesReady.missing.length > 0 && (
                  <p className="settings-text">
                    {packagesReady.missing.length} required model file(s) not found in this build.
                    Contact your administrator to obtain the missing model files.
                  </p>
                )}
              </div>
            )}
            {/* settings-wiring-honesty (AC7): browser memory only matters while
                the model runs in this browser. */}
            {mode === 'browser-local' ? (
              <ProgressBar
                value={memoryTotal - memoryAvailable}
                max={memoryTotal}
                label={`Memory Used (${formatMemory(memoryTotal - memoryAvailable)} of ${formatMemory(memoryTotal)})`}
                color={memoryPressure === 'normal' ? 'success' : memoryPressure === 'moderate' ? 'warning' : 'danger'}
              />
            ) : (
              <p className="settings-text">
                Browser memory usage is shown when the built-in model runs in this window.
              </p>
            )}
            {/* issue #248: Enhanced logging toggle + diagnostics export. */}
            <DiagnosticsSection />
            <div className="settings-danger-zone">
              <Button
                variant="danger"
                onClick={handleClearCacheClick}
                aria-describedby="clear-cache-desc"
              >
                {clearCacheState === 'confirming' ? 'Click Again to Confirm' : 'Clear Cache'}
              </Button>
              <span id="clear-cache-desc" className="settings-text" aria-live="polite">
                {/* settings-wiring-honesty (AC5/AC6): the copy lists exactly
                    what is removed and what is kept in each app. */}
                {clearCacheState === 'confirming'
                  ? desktopApp
                    ? `This deletes the browser-side document and keyword/vector index databases kept in this app window, any WebLLM model files downloaded in this window, and your saved settings here (${CLEARED_SETTINGS_COPY}), then reloads. Kept: your chat history (conversations), and the documents and settings stored by the desktop backend; to remove documents, use the Documents page. Other profiles' data is managed under Profile data. This cannot be undone.`
                    : `This deletes the documents and keyword/vector indexes stored in this browser, installed training and knowledge packs, downloaded WebLLM model files (the default wllama engine stores none), and your saved settings (${CLEARED_SETTINGS_COPY}), then reloads the page. Your chat history (conversations) is kept; other profiles' data is managed under Profile data. This cannot be undone.`
                  : desktopApp
                    ? "Clear this app's browser-side indexes, any WebLLM model files downloaded in this window, and saved settings. Chat history and documents in the desktop library are kept."
                    : 'Clear downloaded WebLLM model files (the default wllama engine stores none), search indexes, installed packs, and saved settings in this browser. Chat history is kept.'}
              </span>
              {/* Result feedback (issue #24 F1). PR #140 review (FB140-002): the
                  polite live region is ALWAYS mounted and only its text changes
                  (a region inserted together with its message is not reliably
                  announced). Its own text node is the status badge. After a
                  successful clear a visually-hidden suffix tells screen-reader
                  users the page is about to reload; after a partial failure the
                  explanation is VISIBLE (a child span, so the badge text stays
                  exact), since a reload right after an error would otherwise
                  surprise sighted users too (Stage B review L2). */}
              <span
                id="clear-cache-status"
                role="status"
                aria-live="polite"
                data-result={clearCacheResult}
                className={
                  clearCacheResult === 'cleared'
                    ? 'settings-text settings-tone--success settings-strong'
                    : clearCacheResult === 'error'
                      ? 'settings-text settings-tone--danger settings-strong'
                      : 'settings-text'
                }
              >
                {clearCacheResult === 'clearing' && 'Clearing…'}
                {clearCacheResult === 'cleared' && 'Cache cleared'}
                {clearCacheResult === 'error' && 'Could not clear all data'}
                {clearCacheResult === 'cleared' && clearCacheReloading && (
                  <span className="ui-visually-hidden">. Reloading the page…</span>
                )}
                {clearCacheResult === 'error' && clearCacheReloading && (
                  <span>. Your saved settings were removed; reloading the page…</span>
                )}
              </span>
            </div>
          </SettingsSection>

          {/* ================================================================ */}
          {/* 5. Updates (E5, issue #88; both apps since browser-training-parity */}
          {/*    AC8 — opt-in, default OFF)                                      */}
          {/* ================================================================ */}
          <SettingsSection
            id="updates"
            title="Updates"
            headingId="updates-heading"
            focusableHeading
            data-testid="updates-section"
          >
            {electronMode || !desktopApp ? (
              <UpdatesSection />
            ) : (
              <p className="settings-text" data-testid="updates-unavailable">
                Update settings are available once the desktop backend has started.
              </p>
            )}
          </SettingsSection>

          {/* ================================================================ */}
          {/* 6. About (+ first-run setup in the desktop app, E2 issue #85) */}
          {/* ================================================================ */}
          <SettingsSection id="about" title="About" headingId="about-heading" focusableHeading>
            <div className="settings-group">
              <p className="settings-text settings-text--body">
                <strong>TrainingApp</strong>
              </p>
              <p className="settings-text settings-text--body">Version: {APP_VERSION}</p>
              <p className="settings-text settings-text--body">Answers questions about your training material and documents.</p>
              <p className="settings-text">
                {mode === 'api'
                  ? 'Answers come from the built-in desktop backend: llama.cpp (node-llama-cpp) generation with hybrid retrieval over the desktop document library.'
                  : /* INT-3 (issue 265): the About copy advertises WebLLM only
                      where the engine is actually selectable (plain dev
                      builds). In packaged/offline builds (WEBLLM_VISIBLE
                      false) the bundled wllama engine is the whole
                      browser-local story. */
                    WEBLLM_VISIBLE
                    ? 'Runs in this browser with WebLLM (WebGPU) or wllama (WebAssembly), or with the external model you configured; documents are stored in IndexedDB.'
                    : 'Runs in this browser with wllama (WebAssembly), or with the external model you configured; documents are stored in IndexedDB.'}
              </p>
            </div>
            {electronMode && <FirstRunSetupCard />}
          </SettingsSection>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// PackagedModelReadiness — per-kind readiness display (issue #24 F6)
// ============================================================================

const KIND_LABELS: Record<PackagedModelKind, string> = {
  embedding: 'Embeddings',
  reranker: 'Reranker',
  llm: 'Browser LLM',
  runtime: 'ONNX Runtime',
};

/**
 * Render per-kind packaged-model readiness from the PackagedModelsReport.
 *
 * Issue #24 F6: the aggregate `allReady` collapsed a real distinction
 * (excluded-vs-present) into a single misleading green. This surfaces each
 * kind individually so a missing browser LLM isn't hidden by green embeddings.
 *
 * For the webllm engine, the packaged `llm` kind (the wllama GGUF) is NOT
 * what webllm uses — webllm weights live in Cache Storage — so that row is
 * suppressed with an explanatory note to avoid a contradictory "Ready" signal
 * (issue #24 critic M4).
 */
function PackagedModelReadiness({
  report,
  browserEngine,
}: {
  report: PackagedModelsReport;
  browserEngine: 'wllama' | 'webllm';
}): React.ReactElement {
  // Group models by kind, preserving a stable display order.
  const kindOrder: PackagedModelKind[] = ['embedding', 'runtime', 'reranker', 'llm'];
  const byKind = new Map<PackagedModelKind, typeof report.models>();
  for (const m of report.models) {
    const arr = byKind.get(m.kind) ?? [];
    arr.push(m);
    byKind.set(m.kind, arr);
  }

  const items: KeyValueItem[] = [
    {
      label: 'Packaged Models (overall)',
      value: (
        <span className={`settings-strong settings-inline-icon ${report.allReady ? 'settings-tone--success' : 'settings-tone--danger'}`}>
          {/* Decorative (aria-hidden) shape cue; the word carries the state. */}
          <Icon name={report.allReady ? 'circle-check' : 'circle-alert'} size={14} />
          {report.allReady ? 'Ready' : 'Missing'}
        </span>
      ),
    },
  ];
  for (const kind of kindOrder) {
    const models = byKind.get(kind);
    if (!models || models.length === 0) continue;
    // Suppress the packaged llm kind for webllm — its weights are in Cache
    // Storage, not packaged. Showing "Ready" here would contradict the
    // "Not cached" status above for a webllm user without a download.
    if (kind === 'llm' && browserEngine === 'webllm') {
      items.push({
        label: KIND_LABELS[kind],
        value: <span className="settings-text">WebLLM weights are not packaged — see cache status above</span>,
      });
      continue;
    }
    const allReady = models.every((m) => m.ready);
    const allExcluded = models.every((m) => m.excluded);
    // Check allExcluded BEFORE allReady: an excluded model reports
    // ready=true (model-manifest.ts marks excluded groups ready), so
    // allReady would otherwise win and show green for "Excluded from
    // build" — a misleading color. Map excluded to 'not-ready' (warning)
    // to match the label.
    const status: 'ready' | 'error' | 'not-ready' = allExcluded
      ? 'not-ready'
      : allReady
        ? 'ready'
        : 'error';
    const label = allExcluded
      ? 'Excluded from build'
      : allReady
        ? 'Ready'
        : 'Missing';
    items.push({ label: KIND_LABELS[kind], value: <StatusBadge status={status} label={label} /> });
  }

  return <KeyValueList items={items} />;
}

// ============================================================================
// SettingsPage (exported component — wraps with context providers)
// ============================================================================

export function SettingsPage(props: SettingsPageProps = {}): React.ReactElement {
  return <SettingsPageInner {...props} />;
}
