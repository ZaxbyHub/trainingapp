import { describe, expect, it, vi } from 'vitest';
import { StubEngine } from '../../main/backend/engine.js';
import { resolveRetrievalConfig } from '../../main/backend/retrieval/config.js';
import { createRetrievalSurface } from '../../main/backend/retrieval/hybrid.js';
import type { StoreHandle } from '../../main/backend/store/sqlite-store.js';

function setup(env: Record<string, string> = {}) {
  const score = vi.fn(async (_q: string, docs: string[]) => docs.map(() => 1));
  let distance = 0.2;
  const store = { db: { prepare: (sql: string) => ({
    all: () => {
      if (sql.includes('embedding MATCH')) return [{ chunk_id: 'match', cosine: 1 - distance ** 2 / 2 }];
      if (sql.includes('chunks_fts')) return [{ chunk_id: 'lexical' }, { chunk_id: 'match' }];
      return ['match','lexical'].map(id => ({
        id, text: id, path: id + '.md', packId: 'pack', packVersion: 'v1', packPublishedAt: null,
      }));
    },
  }) } } as unknown as StoreHandle;
  const surface = createRetrievalSurface({
    store, reranker: { score }, config: resolveRetrievalConfig(env),
    embedder: { modelId: 'test', embed: async () => [[1, 0]] },
  });
  const engine = new StubEngine();
  engine.attachRetrievalSurface(surface);
  engine.attachLearnAssembler((cited, grounding) => grounding === 'grounded' ? cited.map(row => ({
    slide_id: row.chunkId, title: 'Match', section: 'A', score: row.score, reason: 'direct',
  })) : []);
  return { engine, surface, score, setDistance: (d: number) => { distance = d; } };
}

describe('separate retrieval gates (#413)', () => {
  it('defaults to hybrid, retains pack attribution and Learn, and rejects distant or lexical-only hits', async () => {
    const { engine, score, setDistance } = setup();
    const good = await engine.query('example');
    expect(good.grounding).toBe('grounded');
    expect(good.cited).toMatchObject([{ chunkId: 'match', packId: 'pack', packVersion: 'v1' }]);
    expect(good.learn).toMatchObject([{ slide_id: 'match' }]);
    expect(score).not.toHaveBeenCalled();
    for (const d of [1.5, NaN, Infinity]) {
      setDistance(d);
      expect(await engine.query('irrelevant')).toMatchObject({grounding: 'general', sources: []});
    }
  });

  it('keeps the optional scorer available and applies the correct scale on opt-out and failure', async () => {
    const { surface, engine, score } = setup({ TRAININGAPP_RETRIEVAL_RERANK: 'true' });
    expect((await surface.search('q', 2, {rerank:false}))[0]?.evidenceMode).toBe('hybrid');
    expect(score).not.toHaveBeenCalled();
    expect((await surface.search('q'))[0]?.evidenceMode).toBe('ettin');
    score.mockRejectedValueOnce(new Error('offline'));
    expect((await engine.query('fallback')).grounding).toBe('grounded');
    expect((await engine.query('latched')).grounding).toBe('grounded');
    expect(score).toHaveBeenCalledTimes(2);
    expect(surface.floorActive).toBe(false);
  });

  it('keeps internal qualification data off the search response', async () => {
    const { engine } = setup();
    const rows = await engine.search('q');
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('evidenceMode');
  });

  it('honors a host-level disable even if the caller asks to rerank', async () => {
    const { surface, score } = setup({TRAININGAPP_RETRIEVAL_RERANK:'0'});
    expect(await surface.search('q', 2, {rerank:true})).toMatchObject([{evidenceMode:'hybrid'}]);
    expect(score).not.toHaveBeenCalled();
  });

  it('never lets a pin certify an unrelated row when the hybrid gate is bypassed', async () => {
    const {engine} = setup({TRAININGAPP_RETRIEVAL_HYBRID_FLOOR:'0'});
    const pinnedSlide = {slideId:'s',packId:'pack',chunks:[{chunkId:'pin',text:'pin',source:'pin',score:1}]};
    expect(await engine.query('mixed', {pinnedSlide})).toMatchObject({grounding:'general',learn:[]});
    const pinOnly = await engine.retrieveContext('mixed', 2, 7, pinnedSlide);
    expect(pinOnly).toMatchObject({floorActive:true,texts:['pin']});
  });
});
