/**
 * browser-storage-sw-hooks-fixes.test.tsx — issue #414 AC4 (frozen acceptance
 * check; RED at base, GREEN after the fix).
 *
 * One typed row covering the AC4 lifecycle contracts:
 *   1. orphan namespace delete removes THIS profile's EdgeVec blob key from
 *      the shared edgevec-db without touching another profile's key;
 *   2. useServiceInitialization({ skip: true }) removes the same three window
 *      listeners on unmount that it registered;
 *   3. conv-protocol legacy adoption: a same-target PRE-EPOCH claim resumes,
 *      the legacy claim transaction never awaits a foreign DB, and the legacy
 *      connection is closed on every exit path;
 *   4. /sw.js evaluates subpath exclusions (models/training/api/auth +
 *      player/bootstrap files) against SCOPE_ROOT_PATH;
 *   5. PacksPanel orders versions semver-DESCENDING within a pack;
 *   6. Ctrl+Shift+L while a stream is loading neither clears nor stops it;
 *   7. the static import graph has no cycle back to readiness-gate;
 *   8. PRESERVING: #452's scoped save/delete sequencing markers stay in place.
 *
 * ChatPage/RAG/llm-factory/inference mocks are lifted from
 * ChatPage.clear-handler-busy.test.tsx (the proven mount harness); db/index is
 * re-routed to the in-memory Dexie stand-in as in profile-integration.test.tsx.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** src root, resolved from THIS file (never a hardcoded absolute path). */
const SRC = path.resolve(HERE, '..', '..');
const WEB_UI = path.resolve(SRC, '..');
const SW_PATH = path.join(WEB_UI, 'public', 'sw.js');

// ---------------------------------------------------------------------------
// File-wide mocks (paths resolve from THIS file: src/lib/__tests__/).
// ---------------------------------------------------------------------------
vi.mock('../../db/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/index')>();
  const fake = await import('../../test/fake-dexie');
  const { fakeDbIndexModule } = await import('../../test/fake-db-gates');
  return fakeDbIndexModule(actual, new fake.FakeDocQADatabase());
});
vi.mock('../rag/rag-orchestrator', () => ({
  RAGOrchestrator: vi.fn().mockImplementation(() => ({ query: vi.fn() })),
}));
vi.mock('../llm/llm-factory', () => ({
  getLLMService: vi.fn().mockImplementation(() => ({
    initialize: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn(),
  })),
  DEFAULT_BROWSER_ENGINE: 'wllama',
  disposeBrowserEngine: vi.fn(),
  getPreferredBrowserEngine: vi.fn().mockReturnValue('wllama'),
}));
const useInferenceModeMock = vi.fn();
vi.mock('../inference', () => ({
  InferenceModeProvider: ({ children }: { children: React.ReactNode }) => children,
  useInferenceMode: (...args: unknown[]) => useInferenceModeMock(...args),
}));
vi.mock('../llm/readiness-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../llm/readiness-gate')>();
  return {
    ...actual,
    ensureReadinessGateChecked: vi.fn().mockResolvedValue(null),
    getReadinessResultSnapshot: vi.fn().mockReturnValue(null),
    resetReadinessCache: vi.fn(),
  };
});
vi.mock('../api/auth', () => ({ getToken: vi.fn().mockReturnValue(null) }));

import { deleteNamespace } from '../storage/profile';
import { useServiceInitialization } from '../../hooks/useServiceInitialization';
import { adoptLegacyConversations } from '../../db/conv-protocol';
import { DocQADatabase, LEGACY_CONVERSATIONS_DB_NAME } from '../../db/index';
import { conversationsOf, resetFakeDexie } from '../../test/fake-dexie';
import { PROFILE_KEY } from '../storage/persisted-keys';
import { anyHandlerBusy, resetSessionClearBusForTests } from '../session/session-clear';
import * as ragModule from '../rag/rag-orchestrator';
import * as inferenceModule from '../inference';
import { ChatPage } from '../../pages/ChatPage';
import { PacksPanel } from '../../components/PacksPanel';
import { ToastProvider } from '../../components/ToastProvider';
import type { ApiClient, PackInfo } from '../api';

const THREE_LISTENERS = ['embedding-service-ready', 'embedding-service-error', 'readiness-gate-checked'];
const TARGET = 'edgev1';

beforeEach(() => {
  vi.clearAllMocks();
  resetFakeDexie();
  resetSessionClearBusForTests();
  localStorage.clear();
  localStorage.setItem(PROFILE_KEY, TARGET);
  useInferenceModeMock.mockReturnValue({
    mode: 'api',
    browserEngine: 'wllama',
    ragPreset: 'balanced',
    isServerConnected: true,
    isModelReady: false,
    modelLoadingProgress: 0,
    modeError: null,
    serverUrl: 'http://127.0.0.1:54321',
    setMode: vi.fn(),
    setBrowserEngine: vi.fn(),
    setRagPreset: vi.fn(),
    setServerUrl: vi.fn(),
    checkServerConnectivity: vi.fn(() => Promise.resolve(false)),
    setModelReady: vi.fn(),
    setModelLoadingProgress: vi.fn(),
  } as unknown as ReturnType<typeof useInferenceModeMock>);
});

afterEach(() => {
  cleanup();
  resetSessionClearBusForTests();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// 1. Orphan EdgeVec blob key (shared edgevec-db, store "data").
// ---------------------------------------------------------------------------
const ORPHAN_KEY = 'orph-doc-qa-index';
const OTHER_KEY = 'othr-doc-qa-index';

function reqAsPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function seedEdgeVecKeys(keys: string[]): Promise<void> {
  const open = indexedDB.open('edgevec-db', 1);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    open.onupgradeneeded = () => {
      open.result.createObjectStore('data');
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const tx = db.transaction('data', 'readwrite');
  for (const key of keys) tx.objectStore('data').put('blob-bytes', key);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function readEdgeVecKeys(): Promise<string[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('edgevec-db', 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('data');
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const tx = db.transaction('data', 'readonly');
  const keys = await reqAsPromise(tx.objectStore('data').getAllKeys());
  db.close();
  return keys as string[];
}

describe('AC4: orphan namespace delete clears only its own EdgeVec blob', () => {
  test('deletes the orphan profile edgevec key, keeps the other profile, keeps edgevec-db alive', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    await seedEdgeVecKeys([ORPHAN_KEY, OTHER_KEY]);

    await deleteNamespace('orph', { includeConversations: true });

    // The fix may delete the key fire-and-forget; poll briefly before failing.
    await waitFor(
      async () => {
        expect(
          await readEdgeVecKeys(),
          'AC4: the orphan profile EdgeVec blob key must be deleted from edgevec-db',
        ).not.toContain(ORPHAN_KEY);
      },
      { timeout: 3000, interval: 50 },
    );
    const surviving = await readEdgeVecKeys();
    expect(
      surviving,
      'AC4: another profile EdgeVec blob key must survive an orphan delete (no wholesale edgevec-db delete)',
    ).toContain(OTHER_KEY);
  }, 15_000);
});

// ---------------------------------------------------------------------------
// 2. skip:true listener cleanup.
// ---------------------------------------------------------------------------
describe('AC4: useServiceInitialization skip cleanup', () => {
  test('unmount with skip:true removes the three window listeners it registered', () => {
    const added: string[] = [];
    const removed: string[] = [];
    const addSpy = vi
      .spyOn(window, 'addEventListener')
      .mockImplementation(((type: string) => {
        added.push(type);
      }) as typeof window.addEventListener);
    const removeSpy = vi
      .spyOn(window, 'removeEventListener')
      .mockImplementation(((type: string) => {
        removed.push(type);
      }) as typeof window.removeEventListener);
    try {
      const { unmount } = renderHook(() =>
        useServiceInitialization({
          setModelReady: vi.fn(),
          setModelLoadingProgress: vi.fn(),
          browserEngine: 'wllama',
          skip: true,
        }),
      );
      for (const name of THREE_LISTENERS) {
        expect(added, `AC4: skip mount must register the ${name} listener`).toContain(name);
      }
      unmount();
      for (const name of THREE_LISTENERS) {
        expect(
          removed,
          `AC4: skip:true unmount must remove the ${name} listener (registered on the same mount)`,
        ).toContain(name);
      }
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Legacy adoption: pre-epoch resume, no foreign-DB await in the claim tx,
//    legacy connection closed on every exit.
// ---------------------------------------------------------------------------
function convRow(i: number): Record<string, unknown> {
  return {
    id: `conv-${i}`,
    title: `Conversation ${i}`,
    messages: [],
    createdAt: i,
    updatedAt: i,
    mode: 'wllama',
    modelUsed: 'test',
  };
}

describe('AC4: legacy adoption contract', () => {
  test('a same-target PRE-EPOCH claim resumes the copy (preserved behavior)', async () => {
    const legacy = new DocQADatabase(LEGACY_CONVERSATIONS_DB_NAME);
    await legacy.conversations.add(convRow(1) as never);
    await legacy.conversations.add(convRow(2) as never);
    await legacy.meta.put({ key: 'legacy-adopt-claim', value: { target: TARGET, phase: 'copying' } });

    const result = await adoptLegacyConversations(TARGET);
    expect(result, 'AC4: a same-target pre-epoch claim must resume, not refuse').toEqual({
      outcome: 'adopted',
      count: 2,
    });
    expect(conversationsOf(LEGACY_CONVERSATIONS_DB_NAME), 'AC4: legacy rows must be gone after adoption').toHaveLength(0);
    expect(conversationsOf(`${TARGET}-doc-qa-conversations`), 'AC4: the target profile must hold the rows').toHaveLength(2);
  }, 15_000);

  test('the legacy claim transaction never awaits a foreign (profile) DB inside its scope', () => {
    const source = readFileSync(path.join(SRC, 'db', 'conv-protocol.ts'), 'utf8');
    const start = source.indexOf('export async function adoptLegacyConversations');
    expect(start, 'AC4: adoptLegacyConversations must exist in conv-protocol.ts').toBeGreaterThanOrEqual(0);
    const body = source.slice(start, source.indexOf('class AdoptRefusal', start));
    const txStart = body.indexOf('await legacy.transaction(');
    expect(txStart, 'AC4: the adoption claim must run in a legacy-scoped transaction').toBeGreaterThanOrEqual(0);
    const txEnd = body.indexOf('\n    );', txStart);
    const txBody = body.slice(txStart, txEnd === -1 ? body.length : txEnd);
    expect(
      txBody,
      'AC4: the legacy claim transaction must not await a foreign profile DB (pre-epoch resume reads the epoch outside)',
    ).not.toContain('readEpochOf(profileDb)');
  });

  test('adoptLegacyConversations closes the legacy connection on every exit path', () => {
    const source = readFileSync(path.join(SRC, 'db', 'conv-protocol.ts'), 'utf8');
    const start = source.indexOf('export async function adoptLegacyConversations');
    const body = source.slice(start, source.indexOf('class AdoptRefusal', start));
    expect(
      body,
      'AC4: adoptLegacyConversations must close the legacy connection in its finally (success, refusal and failure)',
    ).toContain('legacy.close()');
  });
});

// ---------------------------------------------------------------------------
// 4. Service worker subpath exclusions (SCOPE_ROOT_PATH).
// ---------------------------------------------------------------------------
const SW_ORIGIN = 'http://127.0.0.1:4174';

class SwFakeResponse {
  body: string;
  status: number;
  ok: boolean;
  headers: Headers;
  constructor(body: unknown, init?: { status?: number; headers?: HeadersInit }) {
    this.body = body === undefined || body === null ? '' : String(body);
    this.status = init?.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Headers(init?.headers);
  }
  async text(): Promise<string> {
    return this.body;
  }
  clone(): SwFakeResponse {
    return new SwFakeResponse(this.body, { status: this.status, headers: new Headers(this.headers) });
  }
}

interface SwFetchOpts {
  mode?: string;
  destination?: string;
  method?: string;
}

class SwFakeRequest {
  url: string;
  method: string;
  mode: string;
  destination: string;
  headers: { get(): null; has(name: string): boolean };
  constructor(input: string, init?: SwFetchOpts) {
    this.url = input;
    this.method = init?.method ?? 'GET';
    this.mode = init?.mode ?? 'navigate';
    this.destination = init?.destination ?? '';
    this.headers = { get: () => null, has: () => false };
  }
}

/** Boot public/sw.js under stubs; run install + activate; expose fetchPath. */
async function makeSwHarness(swLocation?: string): Promise<{
  fetchPath: (pathname: string, opts?: SwFetchOpts) => Promise<{ handled: boolean; body?: string }>;
  netUrls: string[];
}> {
  const cachesStore = new Map<string, Map<string, SwFakeResponse>>();
  const listeners: Record<string, Array<(event: Record<string, unknown>) => void>> = {};
  const netUrls: string[] = [];
  const pathOf = (a: SwFakeRequest | string): string => {
    const raw = typeof a === 'string' ? a : a.url;
    try {
      return new URL(raw, SW_ORIGIN).pathname;
    } catch {
      return raw;
    }
  };
  const netFetch = async (input: SwFakeRequest | string): Promise<SwFakeResponse> => {
    const url = typeof input === 'string' ? input : input.url;
    netUrls.push(url);
    return new SwFakeResponse(`NET:${url}`);
  };
  const cachesApi = {
    async open(name: string) {
      if (!cachesStore.has(name)) cachesStore.set(name, new Map());
      const entries = cachesStore.get(name) as Map<string, SwFakeResponse>;
      return {
        async put(a: SwFakeRequest | string, response: SwFakeResponse) {
          entries.set(pathOf(a), response);
        },
        async match(a: SwFakeRequest | string) {
          return entries.get(pathOf(a));
        },
        async keys() {
          return [...entries.keys()];
        },
      };
    },
    async keys() {
      return [...cachesStore.keys()];
    },
    async delete(name: string) {
      return cachesStore.delete(name);
    },
    async has(name: string) {
      return cachesStore.has(name);
    },
  };
  const swSelf: Record<string, unknown> = {
    __PRECACHE_MANIFEST: ['index.html'],
    addEventListener(type: string, handler: (event: Record<string, unknown>) => void) {
      (listeners[type] ?? (listeners[type] = [])).push(handler);
    },
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve() },
    location: new URL(swLocation ?? `${SW_ORIGIN}/`),
  };
  swSelf.self = swSelf;
  const sandbox: Record<string, unknown> = {
    self: swSelf,
    caches: cachesApi,
    fetch: netFetch,
    Response: SwFakeResponse,
    Request: SwFakeRequest,
    Headers,
    URL,
    Promise,
    Map,
    Set,
    Object,
    Array,
    String,
    Number,
    Boolean,
    JSON,
    Math,
    Date,
    console: { log() {}, warn() {}, error() {}, info() {} },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(Number(ms) || 0, 5000)),
    clearTimeout,
    importScripts() {},
  };
  sandbox.globalThis = sandbox;
  const source = readFileSync(SW_PATH, 'utf8');
  new vm.Script(source, { filename: SW_PATH }).runInContext(vm.createContext(sandbox));

  const fireLifecycle = (type: string): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      const settle = (): void => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      for (const handler of listeners[type] ?? []) {
        handler({
          waitUntil(p: unknown) {
            void Promise.resolve(p).then(settle, settle);
          },
        });
      }
      if (!(listeners[type] && listeners[type].length > 0)) settle();
      setTimeout(settle, 500);
    });
  await fireLifecycle('install');
  await fireLifecycle('activate');

  return {
    netUrls,
    fetchPath(pathname, opts = {}) {
      const request = new SwFakeRequest(SW_ORIGIN + pathname, opts);
      let settled: ((r: SwFakeResponse) => void) | undefined;
      const result = new Promise<SwFakeResponse>((res) => {
        settled = res;
      });
      let handled = false;
      for (const handler of listeners.fetch ?? []) {
        handler({
          request,
          respondWith(r: unknown) {
            handled = true;
            void Promise.resolve(r).then(
              (v) => settled?.(v as SwFakeResponse),
              () => settled?.(new SwFakeResponse('', { status: 503 })),
            );
          },
          waitUntil() {},
        });
      }
      if (!handled) return Promise.resolve({ handled: false });
      return result.then((response) => ({ handled, body: response.body }));
    },
  };
}

const EXCLUDED_PATHS = [
  'models/weights.bin',
  'training/course/index.html',
  'api/status',
  'auth/session',
  'player-origin.json',
  'training-boot.html',
  'training-boot.js',
];

describe('AC4: service worker exclusion paths honor the scope root', () => {
  test('root-scope worker still passes every excluded path through untouched (preserved)', async () => {
    const h = await makeSwHarness();
    for (const rel of EXCLUDED_PATHS) {
      const r = await h.fetchPath(`/${rel}`, { mode: 'navigate', destination: 'document' });
      expect(r.handled, `AC4: root-scope /${rel} must stay excluded (untouched)`).toBe(false);
    }
  }, 15_000);

  test('a subpath-scope worker evaluates the SAME exclusions under SCOPE_ROOT_PATH (base RED)', async () => {
    const h = await makeSwHarness(`${SW_ORIGIN}/training-app/sw.js`);
    // Anti-vacuity: the unmanifested-assets arm still engages under the subpath.
    const asset = await h.fetchPath('/training-app/assets/late-9931.js', { mode: 'no-cors', destination: 'script' });
    expect(asset.handled, 'AC4: subpath control — the assets arm must still handle a chunk').toBe(true);
    for (const rel of EXCLUDED_PATHS) {
      const r = await h.fetchPath(`/training-app/${rel}`, { mode: 'navigate', destination: 'document' });
      expect(
        r.handled,
        `AC4: subpath /training-app/${rel} must be excluded by SCOPE_ROOT_PATH, not root-absolute matching`,
      ).toBe(false);
    }
  }, 15_000);
});

// ---------------------------------------------------------------------------
// 5. PacksPanel semver ordering.
// ---------------------------------------------------------------------------
describe('AC4: PacksPanel version ordering', () => {
  test('versions of one pack render newest-first (semver descending)', async () => {
    const versions = ['1.0.0', '10.0.0', '2.0.0'];
    const packs: PackInfo[] = versions.map((version) => ({
      packId: 'samepack',
      version,
      name: `Same Pack ${version}`,
      sourceClass: 'user',
      publishedAt: null,
      active: true,
      supersedes: [],
    }));
    const apiClient = { listPacks: vi.fn(async () => packs) } as unknown as ApiClient;
    const { container } = render(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(PacksPanel, { apiClient }),
      ),
    );
    await waitFor(() => {
      expect(container.querySelectorAll('[data-testid^="pack-row-samepack-"]').length, 'AC4: all three versions must render').toBe(3);
    }, { timeout: 3000 });
    const rows = [...container.querySelectorAll('[data-testid^="pack-row-samepack-"]')];
    const rendered = rows.map((row) => /v(\d+\.\d+\.\d+)/.exec(row.textContent ?? '')?.[1] ?? '?');
    expect(
      rendered,
      'AC4: pack versions must render newest-first (semver descending), not lexically ascending',
    ).toEqual(['10.0.0', '2.0.0', '1.0.0']);
  }, 15_000);
});

// ---------------------------------------------------------------------------
// 6. Ctrl+Shift+L while a stream is loading.
// ---------------------------------------------------------------------------
function makeDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('AC4: clear shortcut loading guard', () => {
  test('Ctrl+Shift+L during an in-flight stream neither clears the chat nor stops the stream (base RED)', async () => {
    const gate = makeDeferred();
    const orchestrator = { query: vi.fn() };
    vi.mocked(ragModule.RAGOrchestrator).mockImplementation(function () {
      return orchestrator as unknown as ragModule.RAGOrchestrator;
    });
    orchestrator.query.mockImplementation(async function* () {
      yield { type: 'token', data: 'tok-' };
      await gate.promise;
      yield {
        type: 'complete',
        data: { answer: 'done', sources: ['doc-a'], chunks: [], grounding: 'grounded' },
      };
    });
    useInferenceModeMock.mockReturnValue({
      mode: 'browser-local',
      browserEngine: 'wllama',
      ragPreset: 'balanced',
      isServerConnected: true,
      isModelReady: true,
      modelLoadingProgress: 0,
      modeError: null,
      serverUrl: '',
      setMode: vi.fn(),
      setBrowserEngine: vi.fn(),
      setRagPreset: vi.fn(),
      setServerUrl: vi.fn(),
      checkServerConnectivity: vi.fn(() => Promise.resolve(false)),
      setModelReady: vi.fn(),
      setModelLoadingProgress: vi.fn(),
    } as unknown as ReturnType<typeof useInferenceModeMock>);
    const onNewChat = vi.fn();
    render(
      React.createElement(ChatPage, {
        messages: [],
        onMessagesChange: () => undefined,
        onSaveConversation: vi.fn(),
        currentConversationId: undefined,
        setCurrentConversationId: vi.fn(),
        onNewChat,
        onOpenSettings: () => undefined,
      }),
    );
    const textarea = screen.getByRole('textbox');
    const sendButton = screen.getByRole('button', { name: /send message/i });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'busy-check' } });
      fireEvent.click(sendButton);
    });
    await act(async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    expect(anyHandlerBusy(), 'AC4: the stream must be live before the shortcut probe').toBe(true);

    try {
      await act(async () => {
        fireEvent.keyDown(document.body, { key: 'L', ctrlKey: true, shiftKey: true });
      });
      await act(async () => {
        fireEvent.keyDown(document.body, { key: 'L', ctrlKey: true, shiftKey: true });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(
        onNewChat,
        'AC4: Ctrl+Shift+L while loading must not clear the conversation (onNewChat must not fire)',
      ).not.toHaveBeenCalled();
      expect(
        anyHandlerBusy(),
        'AC4: Ctrl+Shift+L while loading must not stop the in-flight stream',
      ).toBe(true);
    } finally {
      await act(async () => {
        gate.resolve();
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
    }
  }, 20_000);
});

// ---------------------------------------------------------------------------
// 7. Static import graph: no cycle back to readiness-gate.
// ---------------------------------------------------------------------------
const READINESS_GATE = path.join(SRC, 'lib', 'llm', 'readiness-gate.ts');

function resolveRelative(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')];
  if (base.endsWith('.js')) candidates.push(base.replace(/\.js$/, '.ts'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function staticImportsOf(file: string): string[] {
  let source = fs.readFileSync(file, 'utf8');
  // Type-only imports create no runtime edge (and no runtime cycle).
  source = source.replace(/^\s*(?:import|export)\s+type[\s\S]*?from\s*['"][^'"]+['"];?[ \t]*$/gm, '');
  const specs: string[] = [];
  const fromRe = /(?:^|\n)\s*(?:import|export)\b[^;]*?from\s*['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = fromRe.exec(source)) !== null) specs.push(match[1] as string);
  const bareRe = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  while ((match = bareRe.exec(source)) !== null) specs.push(match[1] as string);
  return specs;
}

describe('AC4: readiness-gate import graph', () => {
  test('no static import path leads back into readiness-gate (base RED: cycle exists)', () => {
    expect(fs.existsSync(READINESS_GATE), 'AC4: readiness-gate.ts must exist').toBe(true);
    const queue: string[][] = [[READINESS_GATE]];
    const seen = new Set<string>([READINESS_GATE]);
    let cycle: string[] | null = null;
    while (queue.length > 0) {
      const currentPath = queue.shift() as string[];
      const current = currentPath[currentPath.length - 1] as string;
      for (const spec of staticImportsOf(current)) {
        const next = resolveRelative(current, spec);
        if (next === null) continue;
        if (next === READINESS_GATE) {
          cycle = [...currentPath, next];
          break;
        }
        if (seen.has(next)) continue;
        seen.add(next);
        if (seen.size > 1500) throw new Error('AC4: import-graph walk exceeded the visit bound');
        queue.push([...currentPath, next]);
      }
      if (cycle !== null) break;
    }
    expect(
      cycle,
      'AC4: the static import graph must not reach readiness-gate again (no cycle back to readiness-gate)',
    ).toBeNull();
    expect(seen.size, 'AC4: the walk must actually traverse the module graph (anti-vacuity)').toBeGreaterThan(3);
  });
});

// ---------------------------------------------------------------------------
// 8. PRESERVING: #452 scoped save/delete sequencing.
// ---------------------------------------------------------------------------
describe('AC4: #452 scoped save/delete behavior is preserved', () => {
  test('useConversations keeps the captured-binding, store-match and scoped delete-contract markers', () => {
    const source = readFileSync(path.join(SRC, 'hooks', 'useConversations.ts'), 'utf8');
    expect(
      source,
      'AC4(#452): removeConversation must capture the save binding before the mutation sequence',
    ).toContain('const binding = captureSaveBinding();');
    expect(
      source,
      'AC4(#452): removeConversation must re-check the captured store inside the sequence',
    ).toContain('if (!matchesCurrentStore(binding)) return false;');
    expect(
      source,
      'AC4(#452): deleteConversation must keep the stateEpoch + profilePrefix + databaseName scoped options',
    ).toMatch(
      /deleteConversation\(\s*id,\s*\{\s*stateEpoch,\s*profilePrefix:\s*binding\.profilePrefix,\s*databaseName:\s*binding\.databaseName,/,
    );
  });
});
