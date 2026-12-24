// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserPackManager, embedPendingPackChunks } from '../browser-pack-manager';
import { MemoryPackFileStore, MemoryPackRegistry } from '../pack-store-opfs';
import {
  disposePackIndexHealth,
  ensurePackIndexHealth,
  type PackHealthKeywordTarget,
  type PackHealthVectorTarget,
} from '../pack-index-health';
import { buildRawZip } from './zip-fixture';

const race = vi.hoisted(() => ({
  gate: null as Promise<void> | null,
  release: null as (() => void) | null,
  started: null as (() => void) | null,
  events: [] as string[],
  longRead: false,
}));

vi.mock('../pack-ingest', () => ({
  buildPackChunks: () => [{
    docId: 'course-a:docs/a.md',
    chunkIndex: 0,
    text: 'chunk',
    source: 'docs/a.md',
    packId: 'course-a',
  }],
  indexPackKeywords: async (
    _manifest: unknown,
    _docs: unknown,
    _targets: unknown,
    control?: {
      writeLock?: <T>(work: () => Promise<T>) => Promise<T>;
      isCurrent?: () => Promise<boolean>;
    },
  ) => {
    if (race.longRead) {
      race.started?.();
      if (race.gate !== null) await race.gate;
      if (control?.isCurrent !== undefined && !(await control.isCurrent())) {
        race.events.push('stale-skip');
        return;
      }
    }
    const write = async () => {
      race.events.push('health-index');
      race.started?.();
      if (race.gate !== null) await race.gate;
    };
    if (control?.writeLock !== undefined) await control.writeLock(write);
    else await write();
  },
  embedPackChunks: async (
    _chunks: unknown,
    _targets: unknown,
    control?: {
      writeLock?: <T>(work: () => Promise<T>) => Promise<T>;
      isCurrent?: () => Promise<boolean>;
    },
  ) => {
    if (race.longRead) {
      race.started?.();
      if (race.gate !== null) await race.gate;
      if (control?.isCurrent !== undefined && !(await control.isCurrent())) {
        race.events.push('stale-skip');
        return false;
      }
    }
    const write = async () => {
      race.events.push('embed-write');
      return true;
    };
    return control?.writeLock !== undefined ? control.writeLock(write) : write();
  },
  packDocId: (packId: string, docPath: string) => `${packId}:${docPath}`,
}));

const enc = new TextEncoder();
const DOC = enc.encode(JSON.stringify({ slide_id: 'AAAAAAAAAAA', slide_title: 'Welcome', section_title: 'Intro', on_screen_text: 'Hello' }));
const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function packZip(): File {
  const manifest = {
    id: 'course-a',
    name: 'Course A',
    version: '1.0.0',
    published_at: '2026-10-01T00:00:00Z',
    source_class: 'training',
    embedding: { model_id: 'bge-small-en-v1.5', dims: 384, normalize: true },
    chunking: { strategy: 'slide-aware', size: 256, overlap: 0 },
    docs: [{ path: 'docs/a.md', sha256: sha(DOC), title: 'Welcome', mime: 'text/plain' }],
  };
  const zip = buildRawZip([
    { name: 'pack.json', data: JSON.stringify(manifest) },
    { name: 'docs/a.md', data: DOC, method: 8 },
  ]);
  return new File([zip], 'course-a-1.0.0.zip', { type: 'application/zip' });
}

function makeManager(): {
  manager: BrowserPackManager;
  registry: MemoryPackRegistry;
  files: MemoryPackFileStore;
} {
  const registry = new MemoryPackRegistry();
  const files = new MemoryPackFileStore();
  const manager = new BrowserPackManager({
    registry,
    files,
    hooks: {
      onInstalled: vi.fn(async () => undefined),
      onRemoved: vi.fn(async () => { race.events.push('clear-unindex'); }),
      onActivated: vi.fn(async () => undefined),
    },
    storage: {
      estimate: async () => ({ quota: 1024 * 1024 * 1024, usage: 0 }),
      persist: async () => true,
      persisted: async () => true,
    },
    gateConfig: () => ({ requireSignature: false, trustedKeys: [], embeddingModelId: 'bge-small-en-v1.5' }),
    capabilities: () => [],
  });
  return { manager, registry, files };
}

const keyword: PackHealthKeywordTarget = {
  initialize: async () => undefined,
  isReady: () => true,
  findChunks: () => [],
  addDocuments: () => undefined,
  removeByDocId: () => undefined,
  save: async () => undefined,
};
const vector: PackHealthVectorTarget = {
  initialize: async () => undefined,
  isReady: () => true,
  isMappingAuthoritative: () => true,
  hasDocEntries: () => true,
};

afterEach(() => {
  race.gate = null;
  race.release = null;
  race.started = null;
  race.events.length = 0;
  race.longRead = false;
  disposePackIndexHealth();
});

describe('pack index health clear exclusion', () => {
  it('serializes keyword repair with clearAll', async () => {
    const { manager, registry, files } = makeManager();
    await manager.installPack(packZip());
    let release!: () => void;
    race.gate = new Promise<void>((resolve) => { release = resolve; });
    race.release = release;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    race.started = markStarted;

    const health = ensurePackIndexHealth(manager, { keyword, vector });
    await started;
    let cleared = false;
    const clearing = manager.clearAll().finally(() => { cleared = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cleared).toBe(false);
    release();
    await health;
    await clearing;

    expect(race.events).toEqual(['health-index', 'clear-unindex']);
    expect(await registry.list()).toEqual([]);
    expect(files.files.size).toBe(0);
  });

  it('does not hold the registry lock during a long health read', async () => {
    const { manager, registry, files } = makeManager();
    await manager.installPack(packZip());
    race.longRead = true;
    let release!: () => void;
    race.gate = new Promise<void>((resolve) => { release = resolve; });
    race.release = release;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    race.started = markStarted;

    const health = ensurePackIndexHealth(manager, { keyword, vector });
    await started;
    await manager.clearAll();
    expect(await registry.list()).toEqual([]);
    expect(files.files.size).toBe(0);
    expect(race.events).toEqual(['clear-unindex']);

    release();
    await health;
    expect(race.events).toEqual(['clear-unindex', 'stale-skip']);
  });

  it('does not hold the registry lock during long embedding', async () => {
    const { manager, registry, files } = makeManager();
    await manager.installPack(packZip());
    race.longRead = true;
    let release!: () => void;
    race.gate = new Promise<void>((resolve) => { release = resolve; });
    race.release = release;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    race.started = markStarted;

    const embedding = embedPendingPackChunks(manager);
    await started;
    await manager.clearAll();
    expect(await registry.list()).toEqual([]);
    expect(files.files.size).toBe(0);
    expect(race.events).toEqual(['clear-unindex']);

    release();
    await embedding;
    expect(race.events).toEqual(['clear-unindex', 'stale-skip']);
  });
});
