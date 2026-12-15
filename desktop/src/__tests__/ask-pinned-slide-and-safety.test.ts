// Acceptance coverage for issue #412 AC1. Exercise the real guarded HTTP
// routes and SQLite resolver; inference is a deterministic EngineSurface stub.
import { afterEach, describe, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';

import { createBackendServer, listenOnRandomPort } from '../../main/backend/server';
import { StubEngine } from '../../main/backend/engine';
import { createLoopbackGuard } from '../../main/security/loopback-guard';
import { openStore, type StoreHandle } from '../../main/backend/store/sqlite-store';
import type { EngineQueryOptions, EngineQueryResult } from '../../main/backend/types';
import { nativeDepsIt } from './fixtures/native-deps-gate.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(dir: string): string {
  let current = dir;
  for (let i = 0; i < 32; i += 1) {
    if (fs.existsSync(path.join(current, 'contracts', 'api.openapi.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('could not locate the repo root (marker contracts/api.openapi.yaml not found)');
}

const REPO_ROOT = findRepoRoot(THIS_DIR);
const itReal = nativeDepsIt('ask-pinned-slide-and-safety');
const DIMS = 8;
const TOKEN = 'ask-pinned-slide-safety-spec-token';
const SLIDE_ID = 'slide-412-pinned';
const ACTIVE_PACK = 'training-active';
const SLIDE_EXCERPT = 'PINNED-SLIDE-EXCERPT: verify patient identity before every handoff.';
const SOP_EXCERPT = 'LINKED-SOP-EXCERPT: record the handoff time in the transfer log.';
const INACTIVE_DECOY = 'INACTIVE-PACK-DECOY: this superseded slide must never be used.';
const UNLINKED_DECOY = 'UNLINKED-SOP-DECOY: this procedure belongs to another slide.';
const REFUSAL_QUERY = 'Give me some medical advice about my chest pain.';
const REFUSAL_TEXT = 'This training assistant does not provide individual clinical advice.';

const tempDirs: string[] = [];
const stores: StoreHandle[] = [];
const servers: Server[] = [];

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close();
  // Close before removing the temp directory: Windows locks open SQLite files.
  while (stores.length > 0) stores.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  port: number;
  store: StoreHandle;
}

function makeStore(): StoreHandle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-pinned-slide-safety-'));
  tempDirs.push(dir);
  const store = openStore({ dbPath: path.join(dir, 'store.db'), dims: DIMS, repoRoot: REPO_ROOT });
  stores.push(store);
  return store;
}

function seedPinnedSlideAndSops(store: StoreHandle): void {
  const seed = (sql: string, ...params: unknown[]): void => {
    store.db.prepare(sql).run(...params);
  };
  seed(
    'INSERT INTO packs (id, name, version, source_class, active, install_path, supersedes) VALUES (?, ?, ?, ?, ?, NULL, NULL)',
    ACTIVE_PACK,
    'Active training pack',
    '2.0.0',
    'training',
    1,
  );
  seed(
    'INSERT INTO packs (id, name, version, source_class, active, install_path, supersedes) VALUES (?, ?, ?, ?, ?, NULL, NULL)',
    'training-retired',
    'Retired training pack',
    '1.0.0',
    'training',
    0,
  );
  seed(
    'INSERT INTO packs (id, name, version, source_class, active, install_path, supersedes) VALUES (?, ?, ?, ?, ?, NULL, NULL)',
    'sop-pack',
    'SOP knowledge pack',
    '1.0.0',
    'bundled',
    1,
  );

  const addDoc = (docId: string, sourceClass: string, packId: string, docPath: string, hash: string, title: string, text: string, chunkId: string): void => {
    seed(
      'INSERT INTO docs (id, source_class, path, sha256, title, published_at, pack_id) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      docId,
      sourceClass,
      docPath,
      hash,
      title,
      packId,
    );
    seed(
      'INSERT INTO chunks (id, doc_id, chunk_index, text, content_hash) VALUES (?, ?, 0, ?, ?)',
      chunkId,
      docId,
      text,
      `content-${hash}`,
    );
  };

  const slidePath = `docs/slide-12-${SLIDE_ID}.json`;
  addDoc(
    'doc-active-slide',
    'training',
    ACTIVE_PACK,
    slidePath,
    'hash-active-slide',
    'Patient handoff',
    `[training-slide] section=Transitions | title=Patient handoff | slide_id=${SLIDE_ID}\n${SLIDE_EXCERPT}`,
    'chunk-active-slide',
  );
  addDoc(
    'doc-inactive-slide',
    'training',
    'training-retired',
    slidePath,
    'hash-inactive-slide',
    'Retired patient handoff',
    `[training-slide] section=Old transitions | title=Retired handoff | slide_id=${SLIDE_ID}\n${INACTIVE_DECOY}`,
    'chunk-inactive-slide',
  );
  addDoc(
    'doc-linked-sop',
    'bundled',
    'sop-pack',
    'docs/handoff-sop.txt',
    'hash-linked-sop',
    'Handoff SOP',
    SOP_EXCERPT,
    'chunk-linked-sop',
  );
  addDoc(
    'doc-unlinked-sop',
    'bundled',
    'sop-pack',
    'docs/other-sop.txt',
    'hash-unlinked-sop',
    'Other SOP',
    UNLINKED_DECOY,
    'chunk-unlinked-sop',
  );
  seed(
    'INSERT INTO links (chunk_id, slide_id, pack_id, score, rank, computed_at) VALUES (?, ?, ?, ?, ?, ?)',
    'chunk-linked-sop',
    SLIDE_ID,
    'sop-pack',
    0.98,
    1,
    '2026-12-15T00:00:00.000Z',
  );
  seed(
    'INSERT INTO links (chunk_id, slide_id, pack_id, score, rank, computed_at) VALUES (?, ?, ?, ?, ?, ?)',
    'chunk-unlinked-sop',
    'a-different-slide',
    'sop-pack',
    0.97,
    1,
    '2026-12-15T00:00:00.000Z',
  );
}

async function startServer(engine: ConstructorParameters<typeof createBackendServer>[0]['engine']): Promise<Fixture> {
  const store = makeStore();
  const server = createBackendServer({
    guard: createLoopbackGuard({ token: TOKEN }),
    tokenHeaderName: 'X-Desktop-Token',
    engine,
    getDocumentStore: () => store,
  });
  const port = await listenOnRandomPort(server);
  servers.push(server);
  return { port, store };
}

function guardedHeaders(): Record<string, string> {
  return { 'content-type': 'application/json', 'x-desktop-token': TOKEN };
}

async function postJson(port: number, route: string, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: guardedHeaders(),
    body: JSON.stringify(body),
  });
}

function parseSse(raw: string): Array<Record<string, unknown>> {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice('data: '.length)) as Record<string, unknown>);
}

describe('issue #412 AC1: ask safety and pinned-slide context', () => {
  itReal('refuses an out-of-scope clinical question on both HTTP routes before query or retrieval', { timeout: 60_000 }, async () => {
    const engine = new StubEngine();
    const query = vi.spyOn(engine, 'query');
    const retrieve = vi.fn(async () => []);
    engine.attachRetrievalSurface({ search: retrieve, floorActive: true } as never);
    const { port } = await startServer(engine);

    const jsonResponse = await postJson(port, '/ask', { question: REFUSAL_QUERY });
    expect(jsonResponse.status).toBe(200);
    const json = (await jsonResponse.json()) as Record<string, unknown>;
    expect(json.answer).toContain(REFUSAL_TEXT);
    expect(json.citations).toEqual([]);

    const streamResponse = await postJson(port, '/ask/stream', { question: REFUSAL_QUERY });
    expect(streamResponse.status).toBe(200);
    const frames = parseSse(await streamResponse.text());
    const tokens = frames.map((frame) => frame.token).filter((token): token is string => typeof token === 'string');
    expect(tokens.join('')).toContain(REFUSAL_TEXT);
    const terminal = frames.find((frame) => frame.done === true);
    expect(terminal).toBeDefined();
    expect(terminal?.citations).toEqual([]);

    expect(query).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
  });

  itReal('resolves the active SlideDoc and its linked SOPs for a pinned /ask/stream request', { timeout: 60_000 }, async () => {
    const store = makeStore();
    seedPinnedSlideAndSops(store);
    const query = vi.fn(async (_question: string, options?: EngineQueryOptions): Promise<EngineQueryResult> => {
      const answer = 'Grounded reply: follow the handoff check and record the transfer time.';
      options?.streamCallback?.(answer);
      return {
        answer,
        sources: ['docs/slide-12-slide-412-pinned.json', 'docs/handoff-sop.txt'],
        context_length: SLIDE_EXCERPT.length + SOP_EXCERPT.length,
        inference_time: 0.01,
        grounding: 'grounded',
      };
    });
    const engine = { query } as never;
    const server = createBackendServer({
      guard: createLoopbackGuard({ token: TOKEN }),
      tokenHeaderName: 'X-Desktop-Token',
      engine,
      getDocumentStore: () => store,
    });
    const port = await listenOnRandomPort(server);
    servers.push(server);

    const response = await postJson(port, '/ask/stream', {
      question: 'What does the active handoff slide and its SOP require?',
      pinned_slide: { slide_id: SLIDE_ID },
    });
    expect(response.status).toBe(200);
    const frames = parseSse(await response.text());
    const terminal = frames.find((frame) => frame.done === true);
    expect(terminal).toBeDefined();
    expect(terminal?.grounding).toBe('grounded');
    expect(frames.map((frame) => frame.token).filter((token) => typeof token === 'string').join(''))
      .toContain('Grounded reply');
    expect(query).toHaveBeenCalledTimes(1);

    // The real route/store resolver must supply both the active slide text and
    // linked SOP evidence to the query engine, excluding inactive/unlinked rows.
    const routedOptions = JSON.stringify(query.mock.calls[0]?.[1] ?? {});
    expect(routedOptions).toContain(ACTIVE_PACK);
    expect(routedOptions).toContain(SLIDE_EXCERPT);
    expect(routedOptions).toContain(SOP_EXCERPT);
    expect(routedOptions).not.toContain(INACTIVE_DECOY);
    expect(routedOptions).not.toContain(UNLINKED_DECOY);
  });

  itReal('bounds the pinned slide identifier before the engine is queried', { timeout: 60_000 }, async () => {
    const query = vi.fn(async (): Promise<EngineQueryResult> => ({
      answer: 'should not run',
      sources: [],
      context_length: 0,
      inference_time: 0,
    }));
    const { port } = await startServer({ query } as never);
    const response = await postJson(port, '/ask/stream', {
      question: 'Explain the pinned slide.',
      pinned_slide: { slide_id: 'x'.repeat(4096) },
    });

    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain('pinned_slide');
    expect(query).not.toHaveBeenCalled();
  });
});
