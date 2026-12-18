import assert from 'node:assert/strict';
import { normalizeForSearch } from '../dist/main/backend/ingest/normalize.js';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'sqlite-vec';
import { WorkerReranker } from '../dist/main/backend/retrieval/reranker.js';
import { hybridRetrieve } from '../dist/main/backend/retrieval/hybrid.js';
import { chunkDocument } from '../dist/main/backend/ingest/text-chunker.js';

const root = new URL('../../eval/', import.meta.url);
const read = file => readFileSync(new URL(file, root), 'utf8');
const questions = read('questions.jsonl').split(/\r?\n/).filter(l => l.startsWith('{')).map(l => JSON.parse(l));
// Never overwrite the decision report with scores from a different export.
const graphs = {
  bge: [resolve(process.argv[2], 'onnx/model.onnx'), '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35'],
  ettin: [resolve(process.argv[3], 'onnx/model_quantized.onnx'), 'b50a13a19904219c073831e5d252321471d5db7399a88bb0def846f75a75d815'],
};
for (const [name, [file, expected]] of Object.entries(graphs)) {
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (digest !== expected) throw Error('Unexpected calibration graph for ' + name);
}
const worker = new WorkerReranker({
  embedModelDir: resolve(process.argv[2]), modelDir: resolve(process.argv[3]),
  env: { TRAININGAPP_DESKTOP_EMBED_THREADS: '4' },
});

async function measure(docs, queries, thresholds) {
  const db = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    load(db);
    db.enableLoadExtension(false);
    db.exec('CREATE TABLE docs(id TEXT PRIMARY KEY, path TEXT, pack_id TEXT);' +
      'CREATE TABLE chunks(id TEXT PRIMARY KEY, doc_id TEXT, text TEXT, page_number INTEGER);' +
      'CREATE TABLE packs(id TEXT, version TEXT, published_at TEXT, active INTEGER);' +
      'CREATE TABLE doc_claims(doc_id TEXT, claimant TEXT);' +
      'CREATE VIRTUAL TABLE chunks_fts USING fts5(chunk_id UNINDEXED, text);' +
      'CREATE VIRTUAL TABLE embeddings USING vec0(chunk_id TEXT PRIMARY KEY, embedding float[384]);');
    let count = 0;
    for (const [name, text] of docs) {
      db.prepare('INSERT INTO docs VALUES(?,?,NULL)').run(name, name);
      for (const chunk of chunkDocument(text, name)) {
        const id = String(++count);
        const [v] = await worker.embed([chunk.text]);
        db.prepare('INSERT INTO chunks VALUES(?,?,?,NULL)').run(id, name, chunk.text);
        db.prepare('INSERT INTO chunks_fts VALUES(?,?)').run(id, normalizeForSearch(chunk.text));
        db.prepare('INSERT INTO embeddings VALUES(?,?)').run(id, JSON.stringify(v));
      }
    }
    const results = [];
    for (const {id, question, expected_doc_id: gold} of queries) {
      const [v] = await worker.embed([question]);
      const distance = db.prepare('SELECT chunk_id, 1 - vec_distance_cosine(embedding, ?) AS cosine FROM embeddings WHERE embedding MATCH ? AND k = ? ORDER BY distance')
        .all(JSON.stringify(v), JSON.stringify(v), 30);
      const similarity = new Map(distance.map(x => [x.chunk_id, x.cosine]));
      const rows = await hybridRetrieve(question, {store: {db}, embedder: {embed: async () => [v]}, topK: 30, candidateMultiplier: 1});
      const start = performance.now();
      const scores = await worker.score(question, rows.map(r => r.text));
      const ms = performance.now() - start;
      // Replay both deployed gates on held-out data with the same measured
      // scores. Assert candidate order before reusing the worker output.
      if (thresholds) {
        const opts = { store: { db }, embedder: { embed: async () => [v] },
          topK: 10, candidateMultiplier: 3, hybridFloor: thresholds.hybrid.floor,
          relevanceFloor: thresholds.ettin.floor };
        const hybrid = await hybridRetrieve(question, opts);
        const reranked = await hybridRetrieve(question, { ...opts, reranker: {
          score: async (_, texts) => {
            assert.deepEqual(texts, rows.map(row => row.text));
            return scores;
          },
        } });
        const ids = hits => hits.map(r => r.chunkId);
        assert.deepEqual(ids(hybrid), ids(rows.filter(row =>
          similarity.get(row.chunkId) >= thresholds.hybrid.floor).slice(0, 10)));
        const byScore = rows.map((row, i) => ({ ...row, score: scores[i] }))
          .filter(row => row.score >= thresholds.ettin.floor)
          .sort((a, b) => b.score - a.score);
        assert.deepEqual(ids(reranked), ids(byScore.slice(0, 10)));
      }
      if (gold && !rows.some(r => r.source === gold)) throw Error('Missing gold document for ' + id);
      results.push({id, gold, ms, pairs: rows.map((r, i) => ({
        relevant: r.source === gold, hybrid: similarity.get(r.chunkId), ettin: scores[i],
      }))});
    }
    return results;
  } finally {
    db.close();
  }
}

function metrics(rows, key, floor) {
  let tp = 0, fp = 0, fn = 0, first = 0, top3 = 0, rejected = 0, positive = 0;
  for (const r of rows) {
    const kept = r.pairs.filter(p => p[key] >= floor);
    if (key === 'ettin') kept.sort((a,b) => b[key] - a[key]);
    for (const p of r.pairs) {
      if (p.relevant) p[key] >= floor ? tp++ : fn++;
      else if (p[key] >= floor) fp++;
    }
    if (r.gold) {
      positive++;
      if (kept[0]?.relevant) first++;
      if (kept.slice(0,3).some(p => p.relevant)) top3++;
    } else if (kept.length === 0) rejected++;
  }
  return {tp, fp, fn, f1: 2*tp/(2*tp+fp+fn || 1), positive, first, top3, absent:rows.length-positive, rejected};
}
function fit(rows,key) {
  const scores = [...new Set(rows.flatMap(r => r.pairs.map(p => p[key])))].sort((a,b) => a-b);
  const floors = scores.slice(1).map((v,i) => (v+scores[i])/2);
  return floors.map(floor => ({floor,...metrics(rows,key,floor)})).sort((a,b) => b.f1-a.f1)[0];
}
try {
  const md = readdirSync(new URL('corpus/',root)).filter(n=>n.endsWith('.md')).sort().map(n=>[n,read('corpus/'+n)]);
  const slides = readdirSync(new URL('corpus/slides/',root)).filter(n=>n.endsWith('.json')).sort().map(n=>{
    const s = JSON.parse(read('corpus/slides/'+n));
    return [n,[s.slide_title,s.on_screen_text,s.transcript_text].filter(Boolean).join('\n')];
  });
  const calibration = await measure(md, questions.filter(q=>q.expected_doc_id?.endsWith('.md')));
  const fitted = Object.fromEntries(['hybrid','ettin'].map(k=>[k, fit(calibration,k)]));
  console.log(JSON.stringify(fitted));
  const extra = JSON.parse(read('ettin-holdout.json'));
  const held = await measure([...md,...slides,...extra],[
    ...questions.filter(q=>!q.expected_doc_id?.endsWith('.md')),
    ...extra.flatMap(([name,,...qs]) => qs.map((question,i)=>({id:name+i,question,expected_doc_id:i<2?name:null}))),
  ], fitted);
  const challenge = JSON.parse(read('ettin-challenge.json'));
  const challengeRows = await measure([...md, ...slides, ...challenge],
    challenge.flatMap(([name,,...qs]) => qs.map((question,i)=>({id:name+i,question,expected_doc_id:i<2?name:null}))), fitted);
  const report = {};
  for (const [k,cal] of Object.entries(fitted)) {
    report[k] = {
      calibration: cal, calibrationWithoutFloor: metrics(calibration, k, -Infinity),
      holdout: metrics(held, k, cal.floor),
      nearMatch: metrics(challengeRows.slice(0,12), k, cal.floor),
      multilingual: metrics(challengeRows.slice(12), k, cal.floor),
      holdoutWithoutFloor:metrics(held,k,-Infinity)};
  }
  console.log(JSON.stringify(report));
  writeFileSync(new URL('ettin-calibration.json',root),JSON.stringify(report,null,2)+'\n');
  console.log('Median scoring ms',held.map(x=>x.ms).sort((a,b)=>a-b)[Math.floor(held.length/2)]);
} finally {
  await worker.dispose();
}
