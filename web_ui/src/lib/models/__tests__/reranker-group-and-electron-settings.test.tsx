/**
 * reranker-group-and-electron-settings.test.tsx — issue #414 AC3 (frozen
 * acceptance check; RED at base, GREEN after the fix).
 *
 * Three AC3 contracts:
 *   1. Manifest/env lockstep: public/models/manifest.json tags
 *      ettin-reranker-32m-v1 with group "reranker" AND web_ui/.env.desktop
 *      carries VITE_EXCLUDE_MODEL_GROUPS containing the reranker token (the
 *      packaged-runtime exclusion the desktop build bakes in).
 *   2. Runtime exclusion: checkPackagedModels with the reranker group
 *      excluded reports Ettin ready+excluded and NEVER probes its files —
 *      with a negative control proving the probe would fire unexcluded.
 *   3. SettingsPage does not run browser packaged-model readiness probes
 *      inside Electron (desktop session present OR null), while the browser
 *      app still runs them.
 *
 * The Settings legs observe the REAL checkPackagedModels through a stubbed
 * global fetch: only checkPackagedModels HEADs the ort/ packaged paths, so
 * an ort probe count separates the Settings call from every other Settings
 * effect (checkModelCached only ever probes the LLM weights).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** web_ui root, resolved from THIS file (never a hardcoded absolute path). */
const WEB_UI = path.resolve(HERE, '..', '..', '..', '..');
const MANIFEST_PATH = path.join(WEB_UI, 'public', 'models', 'manifest.json');
const ENV_DESKTOP_PATH = path.join(WEB_UI, '.env.desktop');
const PREPARE_MODELS_PATH = path.join(WEB_UI, 'scripts', 'prepare-models.mjs');

const ETTIN_ID = 'ettin-reranker-32m-v1';

// ---------------------------------------------------------------------------
// SettingsPage harness (mock recipe lifted from desktop-readiness-gate.test.ts,
// which mounts the same page; model-manifest and probe stay REAL so the page
// drives the production checkPackagedModels path against the stubbed fetch).
// ---------------------------------------------------------------------------
const electron = vi.hoisted(() => ({ on: false }));
const desktopSessionState = vi.hoisted(() => ({ session: null as unknown }));

vi.mock('../../desktop-session', () => ({
  isElectron: () => electron.on,
  initDesktopSession: vi.fn(async () => ({ token: 'stub-token' }) as never),
  useDesktopSession: vi.fn(() => ({
    session: desktopSessionState.session,
    models: null,
    loading: false,
    error: null,
  })),
  resetDesktopSession: vi.fn(),
  fetchModelStatus: vi.fn(async () => null),
  DesktopSessionError: class extends Error {},
}));

vi.mock('../llm/web-llm-service', () => ({
  WebLLMService: {
    getInstance: vi.fn(() => {
      throw new Error('no webllm session in this spec');
    }),
  },
  WEBLLM_DEFAULT_MODEL_ID: 'Llama-3.2-3B-Instruct-q4f16_1-MLC',
}));

const useInferenceModeMock = vi.fn();
vi.mock('../../inference', () => ({
  InferenceModeProvider: ({ children }: { children: React.ReactNode }) => children,
  useInferenceMode: (...args: unknown[]) => useInferenceModeMock(...args),
}));
vi.mock('../../theme', () => ({
  useTheme: vi.fn(() => ({ theme: 'light', themePreference: 'system', setTheme: vi.fn(), isDark: false })),
}));
vi.mock('../../storage/profile', () => ({
  getProfilePrefix: vi.fn(() => 'testprfx'),
  deleteNamespace: vi.fn(() => Promise.resolve()),
  listStalePrefixes: vi.fn(() => Promise.resolve([])),
  listRegisteredProfiles: vi.fn(() => ({ profiles: ['testprfx'], healthy: true })),
  isRegisteredProfile: vi.fn(() => false),
  registerProfile: vi.fn(() => true),
  unregisterProfile: vi.fn(() => true),
  newProfilePrefix: vi.fn(() => 'newprof'),
  resetProfileRegistry: vi.fn(() => false),
  getStorageDbNames: () => ({
    documents: 'testprfx-doc-qa-documents',
    vectorMapping: 'testprfx-doc-qa-indexes',
    vector: 'testprfx-doc-qa-index',
    keyword: 'testprfx-doc-qa-keywords',
    conversations: 'testprfx-doc-qa-conversations',
  }),
}));
vi.mock('./model-download', () => ({
  ModelDownloadManager: vi.fn().mockImplementation(function () {
    return { downloadModel: vi.fn(), cancelDownload: vi.fn() };
  }),
}));
vi.mock('../embeddings/memory-aware', () => ({
  getMemoryBudget: vi.fn(() => ({ availableMB: 8192, totalMB: 16384, browserOverheadMB: 2048 })),
  getMemoryPressureStatus: vi.fn(() => 'normal'),
}));
const detectEngineCapabilityMock = vi.fn(async () => null);
vi.mock('../../engine-capability', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  detectEngineCapability: (...args: any[]) => detectEngineCapabilityMock(...args),
}));
vi.mock('../../../components/ModelDownloadProgress', () => ({
  ModelDownloadProgress: () => null,
}));

import { checkPackagedModels, PACKAGED_MODELS, type PackagedModel } from '../model-manifest';
import { SettingsPage } from '../../../pages/SettingsPage';

// ---------------------------------------------------------------------------
// fetch observation: every request URL the page issues.
// ---------------------------------------------------------------------------
const fetchCalls: string[] = [];

function primeInferenceMode(mode: 'api' | 'browser-local'): void {
  useInferenceModeMock.mockReturnValue({
    mode,
    browserEngine: 'wllama',
    ragPreset: 'balanced',
    isServerConnected: mode === 'api',
    isModelReady: false,
    modelLoadingProgress: 0,
    modeError: null,
    serverUrl: mode === 'api' ? 'http://127.0.0.1:54321' : '',
    setMode: vi.fn(),
    setBrowserEngine: vi.fn(),
    setRagPreset: vi.fn(),
    setServerUrl: vi.fn(),
    checkServerConnectivity: vi.fn(() => Promise.resolve(false)),
    setModelReady: vi.fn(),
    setModelLoadingProgress: vi.fn(),
  } as unknown as ReturnType<typeof useInferenceModeMock>);
}

beforeEach(() => {
  vi.clearAllMocks();
  electron.on = false;
  desktopSessionState.session = null;
  fetchCalls.length = 0;
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/octet-stream' },
      } as unknown as Response;
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ortProbes = (): string[] => fetchCalls.filter((u) => u.includes('/models/ort/'));
const ettinProbes = (): string[] => fetchCalls.filter((u) => u.includes(ETTIN_ID));

describe('AC3: manifest/env lockstep for the reranker group', () => {
  test('manifest tags Ettin as group "reranker" and .env.desktop excludes the reranker group', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as {
      models: Array<{ id: string; group: string; files: Array<{ path: string; required?: boolean }> }>;
    };
    const ettin = manifest.models.find((m) => m.id === ETTIN_ID);
    expect(ettin, `AC3: ${ETTIN_ID} must exist in public/models/manifest.json`).toBeDefined();
    expect(
      ettin?.group,
      'AC3: the Ettin reranker must be tagged group "reranker" (a "core" tag defeats --no-reranker exclusion)',
    ).toBe('reranker');

    const envDesktop = fs.readFileSync(ENV_DESKTOP_PATH, 'utf8');
    const line = /^VITE_EXCLUDE_MODEL_GROUPS=(.*)$/m.exec(envDesktop)?.[1] ?? '';
    const groups = line.split(',').map((g) => g.trim()).filter(Boolean);
    expect(
      groups,
      'AC3: .env.desktop VITE_EXCLUDE_MODEL_GROUPS must contain the reranker token',
    ).toContain('reranker');
  });

  test('prepare-models maps --no-reranker onto the reranker exclusion token (stager contract)', () => {
    const source = fs.readFileSync(PREPARE_MODELS_PATH, 'utf8');
    expect(
      source,
      'AC3: prepare-models must write "reranker" into the excluded-group list when --no-reranker is set',
    ).toContain("NO_RERANKER ? ['reranker'] : []");
  });
});

describe('AC3: runtime reranker exclusion never probes Ettin files', () => {
  const ettinModel = (): PackagedModel => {
    const found = PACKAGED_MODELS.find((m) => m.id === ETTIN_ID);
    expect(found, `AC3: ${ETTIN_ID} must be present in PACKAGED_MODELS`).toBeDefined();
    return found as PackagedModel;
  };

  test('with the reranker group excluded: Ettin is ready+excluded and its files are never probed', async () => {
    const probed: string[] = [];
    const fetcher = async (p: string): Promise<{ ok: boolean; contentType?: string | null }> => {
      probed.push(p);
      return { ok: false };
    };
    const report = await checkPackagedModels(fetcher, PACKAGED_MODELS, new Set(['reranker']));
    const readiness = report.models.find((m) => m.id === ETTIN_ID);
    expect(readiness?.excluded, 'AC3: an excluded-group Ettin must be reported excluded').toBe(true);
    expect(readiness?.ready, 'AC3: an excluded-group Ettin must be reported ready (not applicable)').toBe(true);
    expect(
      probed.filter((p) => p.includes(ETTIN_ID)),
      'AC3: excluding the reranker group must skip every Ettin file probe',
    ).toEqual([]);
    expect(probed.length, 'AC3: non-excluded groups must still be probed (negative control)').toBeGreaterThan(0);
  });

  test('negative control: WITHOUT the exclusion the same fetcher DOES probe Ettin files', async () => {
    const probed: string[] = [];
    const fetcher = async (p: string): Promise<{ ok: boolean; contentType?: string | null }> => {
      probed.push(p);
      return { ok: false };
    };
    const report = await checkPackagedModels(fetcher, PACKAGED_MODELS, new Set());
    const readiness = report.models.find((m) => m.id === ETTIN_ID);
    expect(readiness?.excluded, 'AC3: with no excluded groups Ettin is not excluded').toBe(false);
    expect(
      probed.filter((p) => p.includes(ETTIN_ID)).length,
      'AC3: unexcluded Ettin files must be probed (proves the skip above is real, not vacuous)',
    ).toBeGreaterThan(0);
    expect(report.allReady, 'AC3: with every file reported absent the report is not all-ready').toBe(false);
  });
});

describe('AC3: Settings packaged-model probing is browser-only', () => {
  async function mountSettings(): Promise<void> {
    render(React.createElement(SettingsPage));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  }

  test('Electron with NO desktop session: zero packaged-model probes (base RED)', async () => {
    electron.on = true;
    desktopSessionState.session = null;
    primeInferenceMode('api');
    await mountSettings();
    expect(
      ortProbes(),
      'AC3: Settings must not HEAD packaged model files inside Electron when the desktop session is null',
    ).toEqual([]);
    expect(ettinProbes(), 'AC3: Settings must not probe Ettin inside Electron (session null)').toEqual([]);
  });

  test('Electron WITH a desktop session: zero packaged-model probes', async () => {
    electron.on = true;
    // Any apiClient method resolves to {} so the desktop settings-load effect
    // that runs on mount (getSettings) cannot throw an unhandled rejection.
    desktopSessionState.session = {
      baseUrl: 'http://127.0.0.1:54321',
      apiClient: new Proxy(
        {},
        {
          get: () => async () => ({}),
        },
      ),
    };
    primeInferenceMode('api');
    await mountSettings();
    expect(
      ortProbes(),
      'AC3: Settings must not HEAD packaged model files inside Electron when a desktop session is present',
    ).toEqual([]);
    expect(ettinProbes(), 'AC3: Settings must not probe Ettin inside Electron (session present)').toEqual([]);
  });

  test('browser app: Settings still runs the packaged-model readiness probe (preserved path)', async () => {
    electron.on = false;
    desktopSessionState.session = null;
    primeInferenceMode('api');
    await mountSettings();
    expect(
      ortProbes().length,
      'AC3: the browser app must still probe packaged model readiness from Settings',
    ).toBeGreaterThan(0);
  });
});
