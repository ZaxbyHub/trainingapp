#!/usr/bin/env node
/**
 * Embedding-parity probe (issue #400) - does the embedding runtime change the
 * embedding space?
 *
 * PR #399 moved web_ui's embedding runtime from @huggingface/transformers
 * 3.8.1 to 4.3.2, which also moves the bundled onnxruntime-web WASM build.
 * The repo's policy (web_ui/src/lib/embeddings/embedding.worker.ts) is that an
 * embedding-space change bumps VECTOR_INDEX_VERSION so a corpus persisted by
 * the previous runtime is discarded and re-indexed. This probe measures
 * whether the space actually moved.
 *
 * Each leg runs its OWN worktree's vite dev server (so its own bundled
 * onnxruntime-web WASM) and drives it in Chromium with the app's exact
 * configuration: dtype 'q8', device 'wasm', pooling 'cls', normalize true,
 * env.allowRemoteModels=false, env.localModelPath='/models',
 * wasm.wasmPaths='/node_modules/onnxruntime-web/dist/', and the app's own thread rule
 * (1 thread unless the page is cross-origin isolated, in which case up to 4).
 * The staged weights are the SAME files in both legs.
 *
 * Usage:
 *   node eval/embedding-parity-probe.mjs \
 *     --base <worktree-with-transformers-3> --head <worktree-with-transformers-4> \
 *     --models <staged public/models dir> [--out <report.json>]
 *
 * The staged models dir must contain embeddings/snowflake-arctic-embed-m-v1.5
 * (the q8 ONNX + tokenizer). It is copied into each worktree's
 * public/models/embeddings/ for the run and removed afterwards.
 *
 * The committed transcript of the run that motivated the version bump is
 * eval/embedding-parity-result.md.
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
// playwright-core ships in the package trees' node_modules; resolve it through
// web_ui/package.json the same way eval/a8-probe.mjs resolves it through desktop.
const { createRequire } = await import('node:module');
const { pathToFileURL, fileURLToPath } = await import('node:url');
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const webUiRequire = createRequire(pathToFileURL(join(REPO_ROOT, 'web_ui', 'package.json')));
const { chromium } = webUiRequire('@playwright/test');

const args = process.argv.slice(2);
const argOf = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};
const BASE = argOf('--base');
const HEAD = argOf('--head');
const MODELS = argOf('--models');
const OUT = argOf('--out') ?? 'embedding-parity-report.json';
if (!BASE || !HEAD || !MODELS) {
  console.error('usage: node eval/embedding-parity-probe.mjs --base <wt> --head <wt> --models <staged public/models dir> [--out <json>]');
  process.exit(2);
}

const MODEL_DIR = 'embeddings/snowflake-arctic-embed-m-v1.5';
const PORTS = { base: 5191, head: 5192 };

/** The eight fixed chunks: short, unicode, punctuation, a truncation-length chunk, a trailing newline. */
const CORPUS = [
  'The quick brown fox jumps over the lazy dog.',
  'EdgeVec persists an HNSW index in IndexedDB; the vector index version guards the embedding space.',
  'A short one.',
  'Multi-paragraph chunk: the retrieval pipeline embeds document chunks with CLS pooling and normalization, then stores them in a vector index so that a query can be embedded with the same model and compared by cosine similarity against every stored chunk.',
  'Numbers 1234 5678 and symbols !@#$%^&*() plus unicode: café, naïve, 日本語, emoji 🚀.',
  'A chunk that is deliberately long so that the tokenizer truncation path is exercised rather than skipped: it keeps going with filler words about retrieval augmented generation pipelines and their evaluation, mentioning metrics such as nDCG@10, recall@k, MRR, and the way that chunk boundaries influence the score, for long enough that the sequence length limit of the encoder is definitely reached.',
  'One more short chunk.',
  'Trailing chunk with a trailing newline\n',
];

const HARNESS_HTML = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>embedding parity probe</title></head>
  <body><pre id="status">loading</pre><script type="module" src="./main.js"></script></body>
</html>
`;

const HARNESS_JS = `import { env, pipeline } from '@huggingface/transformers';

const CORPUS = ${JSON.stringify(CORPUS)};

async function main() {
  env.allowLocalModels = true;
  env.allowRemoteModels = false;
  env.localModelPath = '/models';
  env.useBrowserCache = false;
  const wasm = env.backends?.onnx?.wasm;
  if (wasm) {
    wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : undefined;
    const isolated = typeof globalThis !== 'undefined' && globalThis.crossOriginIsolated === true;
    wasm.numThreads = isolated && cores ? Math.min(cores, 4) : 1;
  }
  const pipe = await pipeline('feature-extraction', '${MODEL_DIR}', { dtype: 'q8', device: 'wasm' });
  const out = await pipe(CORPUS, { pooling: 'cls', normalize: true });
  const dim = out.dims[out.dims.length - 1];
  const vectors = [];
  for (let i = 0; i < CORPUS.length; i++) {
    vectors.push(Array.from(out.data.slice(i * dim, (i + 1) * dim)));
  }
  window.__VECTORS__ = vectors;
  window.__DIMS__ = Array.from(out.dims);
  window.__DONE__ = true;
}

main().catch((error) => {
  window.__ERROR__ = error instanceof Error ? error.name + ': ' + error.message : String(error);
  window.__DONE__ = true;
});
`;

function stageModels(worktree) {
  const dest = join(worktree, 'web_ui', 'public', 'models', 'embeddings', 'snowflake-arctic-embed-m-v1.5');
  const existed = existsSync(dest);
  if (!existed) {
    mkdirSync(join(worktree, 'web_ui', 'public', 'models', 'embeddings'), { recursive: true });
    cpSync(join(resolve(MODELS), 'embeddings', 'snowflake-arctic-embed-m-v1.5'), dest, { recursive: true });
  }
  // Hash the files that decide the embeddings, so the transcript can PROVE
  // both legs ran the same weights (the copy is skipped when the destination
  // already exists, so this is not implied by the copy itself).
  const digests = {};
  for (const rel of ['onnx/model_quantized.onnx', 'tokenizer.json', 'config.json', 'tokenizer_config.json']) {
    digests[rel] = createHash('sha256').update(readFileSync(join(dest, rel))).digest('hex');
  }
  return { dest, created: !existed, digests };
}

async function runLeg(label, worktree, port) {
  const webUi = join(resolve(worktree), 'web_ui');
  const harnessDir = join(webUi, 'embedding-parity-harness');
  rmSync(harnessDir, { recursive: true, force: true });
  mkdirSync(harnessDir, { recursive: true });
  writeFileSync(join(harnessDir, 'index.html'), HARNESS_HTML, 'utf8');
  writeFileSync(join(harnessDir, 'main.js'), HARNESS_JS, 'utf8');
  let staged = null;

  const vite = spawn(
    process.execPath,
    [join(webUi, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    { cwd: webUi, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let log = '';
  vite.stdout.on('data', (d) => { log += d.toString(); });
  vite.stderr.on('data', (d) => { log += d.toString(); });

  const waitForServer = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/embedding-parity-harness/index.html`);
        if (res.ok) return true;
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  };

  try {
    // Inside the try: if hashing the freshly copied weights throws, the finally
    // block must still remove the copy the probe made.
    staged = stageModels(resolve(worktree));
    if (!(await waitForServer(120000))) throw new Error(`vite did not start for ${label}:\n${log}`);
    const browser = await chromium.launch();
    const page = await browser.newPage();
    const consoleLines = [];
    page.on('console', (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', (e) => consoleLines.push(`[pageerror] ${e.message}`));
    await page.goto(`http://127.0.0.1:${port}/embedding-parity-harness/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__DONE__ === true, null, { timeout: 300000 });
    const error = await page.evaluate(() => window.__ERROR__ ?? null);
    if (error) throw new Error(`harness error (${label}): ${error}\n${consoleLines.join('\n')}`);
    const vectors = await page.evaluate(() => window.__VECTORS__);
    const dims = await page.evaluate(() => window.__DIMS__);
    await browser.close();
    return { label, dims, vectors, stagedWeights: staged.digests, stagedWeightsCreated: staged.created };
  } finally {
    vite.kill();
    rmSync(harnessDir, { recursive: true, force: true });
    // Remove the staged weights THIS run copied in: a leftover staged model
    // would leak into a later build (the Settings pixel baselines encode
    // whether the embedding weights are present).
    if (staged && staged.created) rmSync(staged.dest, { recursive: true, force: true });
  }
}

const cosine = (x, y) => {
  const dot = x.reduce((s, v, i) => s + v * y[i], 0);
  const nx = Math.sqrt(x.reduce((s, v) => s + v * v, 0));
  const ny = Math.sqrt(y.reduce((s, v) => s + v * v, 0));
  return dot / (nx * ny);
};

const base = await runLeg('base', BASE, PORTS.base);
const head = await runLeg('head', HEAD, PORTS.head);
const head2 = await runLeg('head (control)', HEAD, PORTS.head + 10);

const controlIdentical = head.vectors.filter((v, i) => v.join() === head2.vectors[i].join()).length;
const controlMaxDiff = Math.max(
  ...head.vectors.map((v, i) => Math.max(...v.map((x, j) => Math.abs(x - head2.vectors[i][j]))))
);
const crossIdentical = base.vectors.filter((v, i) => v.join() === head.vectors[i].join()).length;
const rows = base.vectors.map((b, i) => {
  const h = head.vectors[i];
  return {
    chunk: i,
    maxAbsDiff: Math.max(...b.map((x, j) => Math.abs(x - h[j]))),
    cosine: cosine(b, h),
  };
});

const report = {
  generated: new Date().toISOString(),
  base: { worktree: resolve(BASE), dims: base.dims },
  head: { worktree: resolve(HEAD), dims: head.dims },
  weights: {
    base: base.stagedWeights,
    head: head.stagedWeights,
    identical: JSON.stringify(base.stagedWeights) === JSON.stringify(head.stagedWeights),
    stagedByProbe: { base: base.stagedWeightsCreated, head: head.stagedWeightsCreated },
  },
  control: { identicalVectors: controlIdentical, of: base.vectors.length, maxAbsDiff: controlMaxDiff },
  crossVersion: {
    identicalVectors: crossIdentical,
    of: base.vectors.length,
    minCosine: Math.min(...rows.map((r) => r.cosine)),
    maxCosine: Math.max(...rows.map((r) => r.cosine)),
    rows,
  },
};
writeFileSync(resolve(OUT), JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
