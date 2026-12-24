import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, waitFor } from '@testing-library/react';
import type { DocumentChunk } from '../../../types/document';
import type { PackHealthKeywordTarget, PackHealthVectorTarget } from '../pack-index-health';
// The production entry is exercised through the actual browser-training module below.

function vectorTarget(
  presentDocIds: Set<string>,
  ready = true
): PackHealthVectorTarget {
  return {
    initialize: async () => undefined,
    isReady: () => ready,
    isMappingAuthoritative: () => true,
    onMappingAuthority: () => () => undefined,
    hasDocEntries: (docId: string) => presentDocIds.has(docId),
  };
}

const ALL_PRESENT = new Set(['wiped-pack:docs/a.md', 'wiped-pack:docs/b.md', 'good-pack:docs/a.md', 'empty-pack:x', 'gone-pack:x', 'repair-first:docs/a.md', 'vec-only-pack:docs/a.md']);
function okVector(): PackHealthVectorTarget {
  return vectorTarget(ALL_PRESENT);
}

const h = vi.hoisted(() => {
  const state = {
    resetBrowserPackManagerForTests: vi.fn(),
    indexCalls: [] as Array<{ packId: string; docs: number }>,
    healthRuns: 0,
    healthCalls: 0,
    browserManagerCalls: 0,
    holdEmbeds: false,
    useRuntimeManager: false,
    runtimeKeywordPresent: true,
    startCalls: 0,
    indexGate: null as Promise<void> | null,
    indexGateRelease: null as (() => void) | null,
    runtimeManager: null as null | { activeRecords: () => Promise<Array<{ packId: string; version: string; dir: string }>>; readVersionFile: () => Promise<Uint8Array | null>; markEmbedded: (id: string, version: string, embedded: boolean) => Promise<void> },
    chunksByPack: new Map<string, DocumentChunk[]>(),
    failPackIds: new Set<string>(),
    throwPackIds: new Set<string>(),
    runtimeListener: null as null | ((event: Event) => void),
    authorityListeners: [] as Array<(authoritative: boolean) => void>,
    vectorTargetOverride: null as unknown,
    keywordTargetOverride: null as unknown,
    authority: true,
    embedCalls: 0,
    embedGate: null as null | (() => void),
  };
  return state;
});
function releaseIndexGate(): void {
  h.indexGateRelease?.();
  h.indexGateRelease = null;
  h.indexGate = null;
}
vi.mock('../pack-ingest', () => ({
  buildPackChunks: (manifest: { id: string }) => {
    if (h.throwPackIds.has(manifest.id)) throw new Error(`undecodable pack ${manifest.id}`);
    return h.chunksByPack.get(manifest.id) ?? [];
  },
  indexPackKeywords: async (manifest: { id: string }, docs: Map<string, Uint8Array>, targets?: unknown) => {
    h.healthCalls += 1;
    const kw = (h.keywordTargetOverride ?? (targets as { keyword?: { initialize?: unknown } } | undefined)?.keyword) as { initialize?: unknown } | undefined;
    if (!kw || typeof kw.initialize !== 'function') throw new TypeError('indexPackKeywords requires a { keyword } targets bundle');
    if (h.failPackIds.has(manifest.id)) throw new Error(`simulated repair failure for ${manifest.id}`);
    if (h.indexGate) await h.indexGate;
    h.indexCalls.push({ packId: manifest.id, docs: docs.size });
    return [];
  },
  packDocId: (packId: string, docPath: string) => `${packId}:${docPath}`,
}));
vi.mock('../browser-pack-manager', () => ({
  getBrowserPackManager: () => h.useRuntimeManager ? h.runtimeManager : ({ activeRecords: async () => [], pendingEmbeddings: async () => [], resetBrowserPackManagerForTests: h.resetBrowserPackManagerForTests }),
  resetBrowserPackManagerForTests: h.resetBrowserPackManagerForTests,
  embedPendingPackChunks: async () => {
    h.embedCalls += 1;
    if (h.holdEmbeds) await new Promise<void>((resolve) => { h.embedGate = resolve; });
  },
  withRegistryLock: async <T>(work: () => Promise<T>): Promise<T> => work(),
  storedVersionDocs: async (_manager: unknown, record: { packId: string; version: string }) => {
    if (record.packId === 'gone-pack') return null;
    if (record.packId === 'runtime-pack') { h.browserManagerCalls += 1; }
    return { manifest: { id: record.packId, version: record.version, name: 'P', docs: [] }, docs: new Map([['docs/a.md', new Uint8Array([1])], ['docs/b.md', new Uint8Array([2])]]) };
  },
}));
vi.mock('../browser-training', async () => {
  const actual = await vi.importActual<typeof import('../browser-training')>('../browser-training');
  return { ...actual, startBrowserTraining: actual.startBrowserTraining };
});
function chunkFor(packId: string, docPath: string): DocumentChunk {
  return { docId: `${packId}:${docPath}`, chunkIndex: 0, text: 'chunk text', source: docPath, packId } as DocumentChunk;
}
function makeKeyword(presentDocIds: Set<string>, lazy = false): PackHealthKeywordTarget & { initializeCalls: number } {
  let ready = !lazy;
  const kw = {
    initializeCalls: 0,
    initialize: async () => { ready = true; kw.initializeCalls++; },
    isReady: () => ready,
    findChunks: (predicate: (meta: { docId: string }) => boolean, limit = 10) => {
      const hits: unknown[] = [];
      if (!ready) return hits;
      for (const docId of presentDocIds) if (predicate({ docId })) { hits.push({ docId }); if (hits.length >= limit) break; }
      return hits;
    },
    addDocuments: () => undefined,
    removeByDocId: () => undefined,
    save: async () => undefined,
  };
  return kw;
}
function makeManager(records: Array<{ packId: string; version: string; dir?: string; embedded?: boolean }>) {
  const marked: Array<{ id: string; v: string; e: boolean }> = [];
  return {
    manager: {
      activeRecords: async () => { h.healthRuns += 1; return records.map((r) => ({ ...r, dir: r.dir ?? `/${r.packId}/${r.version}` })); },
      readVersionFile: async () => null,
      markEmbedded: async (id: string, v: string, e: boolean) => { marked.push({ id, v, e }); },
    },
    marked,
  };
}

vi.mock('../../desktop-session', () => ({ isElectron: () => false }));
vi.mock('../player-origin', () => ({ isFramedContext: () => false, resolvePlayerOrigin: async () => null, getResolvedPlayerOrigin: () => null }));
vi.mock('../training-player-host', () => ({ TrainingPlayerHost: class {}, getTrainingPlayerHost: () => null }));
vi.mock('../../search/keyword-index', () => ({
  getKeywordIndex: () => h.keywordTargetOverride ?? makeKeyword(new Set()),
}));
vi.mock('../../search/vector-index', () => ({
  getVectorIndex: () => h.vectorTargetOverride ?? ({
    initialize: async () => undefined, isReady: () => true,
    isMappingAuthoritative: () => h.authority,
    onMappingAuthority: (listener: (authoritative: boolean) => void) => {
      h.authorityListeners.push(listener);
      listener(h.authority);
      return () => { h.authorityListeners = h.authorityListeners.filter((item) => item !== listener); };
    },
    hasDocEntries: (docId: string) => ALL_PRESENT.has(docId),
  }),
}));

  beforeEach(() => {
    h.indexCalls.length = 0;
    h.healthRuns = 0;
    h.healthCalls = 0;
    h.runtimeListener = null;
    h.holdEmbeds = false;
    h.failPackIds.clear();
    h.throwPackIds.clear();
    h.startCalls = 0;
    h.browserManagerCalls = 0;
    h.runtimeManager = null;
    h.useRuntimeManager = false;
    h.indexGate = null;
    h.indexGateRelease = null;
    h.chunksByPack.clear();
    h.authorityListeners = [];
    h.vectorTargetOverride = null;
    h.keywordTargetOverride = null;
    h.authority = true;
    h.useRuntimeManager = false;
    h.embedCalls = 0;
    h.embedGate = null;
    h.holdEmbeds = false;
  });
  afterEach(() => {
    cleanup();
    if (h.runtimeListener) window.removeEventListener('embedding-service-ready', h.runtimeListener);
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  });

describe('pack index health (C6)', () => {
  it('a pack with wiped keyword chunks is re-indexed and its embedded flag cleared', async () => {
    const { ensurePackIndexHealth } = await import('../pack-index-health');
    h.chunksByPack.set('wiped-pack', [chunkFor('wiped-pack', 'docs/a.md'), chunkFor('wiped-pack', 'docs/b.md')]);
    const m = makeManager([{ packId: 'wiped-pack', version: '1.0.0', embedded: true }]);
    const result = await ensurePackIndexHealth(m.manager, { keyword: makeKeyword(new Set()), vector: okVector() });
    expect(result.checked).toBe(1);
    expect(result.repaired).toEqual(['wiped-pack@1.0.0']);
    expect(h.indexCalls).toEqual([{ packId: 'wiped-pack', docs: 2 }]);
    expect(m.marked).toEqual([{ id: 'wiped-pack', v: '1.0.0', e: false }]);
  });

  it('continues repairing later packs when one pack document is undecodable', async () => {
    const { ensurePackIndexHealth } = await import('../pack-index-health');
    h.throwPackIds.add('bad-pack');
    h.chunksByPack.set('good-pack', [chunkFor('good-pack', 'docs/a.md')]);
    const m = makeManager([
      { packId: 'bad-pack', version: '1.0.0' },
      { packId: 'good-pack', version: '1.0.0' },
    ]);
    const result = await ensurePackIndexHealth(m.manager, { keyword: makeKeyword(new Set()), vector: okVector() });
    expect(result.checked).toBe(2);
    const repaired = h.indexCalls.map((call) => call.packId);
    expect(repaired).toContain('good-pack');
    expect(repaired).not.toContain('bad-pack');
  });

  it('a healthy pack is not repaired and its flag is not touched', async () => {
    const { ensurePackIndexHealth } = await import('../pack-index-health');
    h.chunksByPack.set('good-pack', [chunkFor('good-pack', 'docs/a.md')]);
    const m = makeManager([{ packId: 'good-pack', version: '2.0.0', embedded: true }]);
    const result = await ensurePackIndexHealth(m.manager, { keyword: makeKeyword(new Set(['good-pack:docs/a.md'])), vector: okVector() });
    expect(result.repaired).toEqual([]);
    expect(h.indexCalls).toEqual([]);
    expect(m.marked).toEqual([]);
  });

  it('a zero-chunk pack is healthy on the first and second run (no re-trigger)', async () => {
    const { ensurePackIndexHealth } = await import('../pack-index-health');
    h.chunksByPack.set('empty-pack', []);
    const m = makeManager([{ packId: 'empty-pack', version: '3.0.0', embedded: true }]);
    const first = await ensurePackIndexHealth(m.manager, { keyword: makeKeyword(new Set()), vector: okVector() });
    const second = await ensurePackIndexHealth(m.manager, { keyword: makeKeyword(new Set()), vector: okVector() });
    expect(first.repaired).toEqual([]);
    expect(second.repaired).toEqual([]);
    expect(h.indexCalls).toEqual([]);
    expect(m.marked).toEqual([]);
  });

  it('a pack whose stored files are gone is skipped without error', async () => {
    const { ensurePackIndexHealth } = await import('../pack-index-health');
    const m = makeManager([{ packId: 'gone-pack', version: '1.0.0', embedded: true }]);
    const result = await ensurePackIndexHealth(m.manager, { keyword: makeKeyword(new Set()), vector: okVector() });
    expect(result.checked).toBe(1);
    expect(result.repaired).toEqual([]);
    expect(h.indexCalls).toEqual([]);
  });

  it('PC-51: replays authority during registration without starting a second full composition', async () => {
    const { ensurePackIndexHealthThenEmbed, disposePackIndexHealth } = await import('../pack-index-health');
    let release!: () => void;
    h.embedGate = () => release();
    const embed = vi.fn(async () => { h.embedCalls++; await new Promise<void>((resolve) => { release = resolve; }); });
    const vector = {
      ...okVector(),
      onMappingAuthority: (listener: (value: boolean) => void) => { listener(true); return () => undefined; },
    };
    const run = ensurePackIndexHealthThenEmbed(makeManager([]).manager, embed, { keyword: makeKeyword(new Set()), vector });
    await waitFor(() => expect(h.embedCalls).toBe(1));
    expect(embed).toHaveBeenCalledTimes(1);
    release();
    await run;
    await Promise.resolve();
    expect(embed).toHaveBeenCalledTimes(1);
    disposePackIndexHealth();
  });

  it('PC-51: the browser-training production entry suppresses replay and retries the full composition only after restoration', async () => {
    const { disposePackIndexHealth } = await import('../pack-index-health');
    const { startBrowserTraining } = await import('../browser-training');
    h.chunksByPack.set('runtime-pack', [chunkFor('runtime-pack', 'docs/a.md')]);
    const m = makeManager([{ packId: 'runtime-pack', version: '1', embedded: true }]);
    h.runtimeManager = m.manager as typeof h.runtimeManager;
    h.useRuntimeManager = true;
    h.holdEmbeds = true;
    let notify!: (authority: boolean) => void;
    const subscription = vi.fn((listener: (authority: boolean) => void) => {
      notify = listener;
      listener(true); // already-authoritative registration replay
      return () => undefined;
    });
    const vector: PackHealthVectorTarget = {
      initialize: async () => undefined,
      isReady: () => true,
      isMappingAuthoritative: () => h.authority,
      onMappingAuthority: subscription,
      hasDocEntries: () => true,
    };
    h.vectorTargetOverride = vector;
    h.keywordTargetOverride = makeKeyword(new Set());
    const start = startBrowserTraining();
    await waitFor(() => expect(h.embedCalls).toBe(1));
    await Promise.resolve();
    expect(h.healthRuns).toBe(1);
    expect(h.embedCalls).toBe(1);

    h.authority = false;
    notify(false);
    h.authority = true;
    notify(true);
    h.embedGate?.();
    await waitFor(() => expect(h.embedCalls).toBe(2));
    await waitFor(() => expect(h.embedGate).toBeTypeOf('function'));
    h.embedGate?.();
    await start;
    await waitFor(() => expect(h.healthRuns).toBe(2));
    expect(h.embedCalls).toBe(2);

    disposePackIndexHealth();
    notify(true);
    await Promise.resolve();
    expect(h.embedCalls).toBe(2);
  });
});
