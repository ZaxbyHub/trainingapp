// Preload bridge for the TrainingApp desktop shell (issues #59 + #60).
//
// Two contextBridge namespaces, nothing else:
//   - `trainingapp` (issue #59): the shell's namespaced, non-privileged
//     object. Kept for compatibility (the runtime smoke and B1 spec pin it).
//   - `desktopApi` (issue #60, B2): the ONLY channel the per-launch auth token
//     takes to the renderer. The token lives in main-process memory; this
//     bridge hands it over on demand via IPC. It is never put in web storage
//     (localStorage/sessionStorage) and never in a URL — enforced by the
//     structural grep in desktop/repro/check-b2.sh (token-bridge id) and
//     documented in docs/security/desktop.md.
//
// contextIsolation keeps both namespaces non-privileged; sandbox:true keeps
// this file CommonJS (the compile chain emits dist/preload/index.cjs —
// verified by desktop/scripts/verify-preload-format.mjs).
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('trainingapp', {});

contextBridge.exposeInMainWorld('desktopApi', {
  getAuthToken: () => ipcRenderer.invoke('desktop:get-token'),
  // Backend port discovery (issue #61, B3): the renderer learns the guarded
  // loopback backend address ONLY through this IPC (never web storage, never
  // a URL). B9 consumes it; the token still travels via getAuthToken and is
  // sent under the X-Desktop-Token header, not Authorization.
  getBackendInfo: () => ipcRenderer.invoke('desktop:get-backend'),
  // E2 (issue #85): first-run validation wizard. Status/complete/reset mirror
  // the store-backup pattern (renderer-reachable main-process capability);
  // onFirstRunRequired subscribes to the push fired when a needed first run
  // (or drift re-run) is detected at boot.
  getFirstRunStatus: () => ipcRenderer.invoke('desktop:first-run:status'),
  activateFirstRunPacks: () => ipcRenderer.invoke('desktop:first-run:activate-packs'),
  completeFirstRun: (payload: { selectedProfile: string; acknowledgedLicenses: boolean }) =>
    ipcRenderer.invoke('desktop:first-run:complete', payload),
  resetFirstRun: () => ipcRenderer.invoke('desktop:first-run:reset'),
  onFirstRunRequired: (callback: (status: unknown) => void) => {
    const listener = (_event: unknown, status: unknown): void => callback(status);
    ipcRenderer.on('first-run:required', listener);
    return () => {
      ipcRenderer.removeListener('first-run:required', listener);
    };
  },
  // E5 (issue #88): signed update channels. Default-OFF in the main process;
  // these bridges only exist so the renderer can read status, flip the
  // opt-in, request a check, apply a verified pack update, and subscribe to
  // the updates:available push. The checker never executes an installer.
  getUpdateStatus: () => ipcRenderer.invoke('desktop:updates:status'),
  setUpdateOptIn: (enabled: boolean) => ipcRenderer.invoke('desktop:updates:set-opt-in', enabled),
  setUpdateFeed: (url: string | null) => ipcRenderer.invoke('desktop:updates:set-feed', url),
  pickUpdateFeed: () => ipcRenderer.invoke('desktop:updates:pick-feed'),
  checkForUpdates: () => ipcRenderer.invoke('desktop:updates:check-now'),
  applyPackUpdate: (packId: string) => ipcRenderer.invoke('desktop:updates:apply', packId),
  installPackFromPicker: () => ipcRenderer.invoke('desktop:packs:install-from-picker'),
  // F-008/PRR-008: the shell deny-alls window-open and navigation, so the app
  // update notice reaches the OS browser ONLY through this allowlisted handler.
  openUpdateExternal: (url: string) => ipcRenderer.invoke('desktop:updates:open-external', url),
  onUpdateAvailable: (callback: (status: unknown) => void) => {
    const listener = (_event: unknown, status: unknown): void => callback(status);
    ipcRenderer.on('updates:available', listener);
    return () => {
      ipcRenderer.removeListener('updates:available', listener);
    };
  },
  // Governance audit outbox (#373): all calls carry the binding generation
  // and sender; the main process rejects stale or unauthorized deliveries.
  getAuditBindingState: () => ipcRenderer.invoke('desktop:audit:binding-state'),
  subscribeAuditOutbox: (prefix: string, sender: number, expectedEpoch: number) =>
    ipcRenderer.invoke('desktop:audit:subscribe', prefix, sender, expectedEpoch),
  getAuditPending: (generation: number, sender: number) =>
    ipcRenderer.invoke('desktop:audit:pending', generation, sender),
  ackAuditEvent: (eventId: string, generation: number, sender: number) =>
    ipcRenderer.invoke('desktop:audit:ack', eventId, generation, sender),
  auditBeforeClear: (generation: number, sender: number) =>
    ipcRenderer.invoke('desktop:audit:before-clear', generation, sender),
  revokeAuditNamespace: (prefix: string) =>
    ipcRenderer.invoke('desktop:audit:revoke-namespace', prefix),
  onAuditPending: (callback: (payload: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown): void => callback(payload);
    ipcRenderer.on('audit:pending', listener);
    return () => ipcRenderer.removeListener('audit:pending', listener);
  },
  onAuditBindingInvalidated: (callback: (payload: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown): void => callback(payload);
    ipcRenderer.on('audit:binding-invalidated', listener);
    return () => ipcRenderer.removeListener('audit:binding-invalidated', listener);
  },
  onAuditNamespaceRevoked: (callback: (payload: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown): void => callback(payload);
    ipcRenderer.on('audit:namespace-revoked', listener);
    return () => ipcRenderer.removeListener('audit:namespace-revoked', listener);
  },
  ackAuditNamespaceRevoked: (prefix: string) => {
    ipcRenderer.send('audit:namespace-revoked-ack', prefix);
  },
  // Diagnostics logging (issue #248): the renderer logging core's ONLY IPC
  // surface — level state (main is the sole Electron persistence authority),
  // live level changes, stop-and-wait entry forwarding, and the export
  // bundle. Optional on the bridge (desktop.d.ts) so an older main keeps the
  // renderer on browser-default behavior.
  diagnostics: {
    getState: () => ipcRenderer.invoke('desktop:diagnostics:get-state'),
    setEnhancedLevel: (enabled: boolean) => ipcRenderer.invoke('desktop:diagnostics:set-enhanced-level', enabled),
    logEntry: (entry: unknown) => ipcRenderer.invoke('desktop:diagnostics:log-entry', entry),
    exportDiagnostics: () => ipcRenderer.invoke('desktop:diagnostics:export'),
  },
});
