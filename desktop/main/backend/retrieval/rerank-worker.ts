// retrieval/rerank-worker.ts — the PRODUCTION retrieval worker entry (B7/#65).
//
// Runs in a dedicated node:worker_threads thread. This worker owns ALL
// onnxruntime work for retrieval: cross-encoder reranking AND query
// embedding. Single-thread ORT ownership is REQUIRED: onnxruntime-node 1.21
// aborts the whole process (fatal, exit 134) when the same module is used
// from TWO threads of one process — empirically probed 2026-09-09 (main
// embed -> worker rerank -> main embed = abort; trace repro/mix-probe.mjs).
// The host therefore never calls ORT on the main thread when this worker
// exists (WorkerEmbedder proxies query/ingest embeddings here).
//
// Message protocol (rerank half pinned by C4; memory half pinned by C9):
//   main  -> worker: { kind: 'rerank', jobId, query, candidates }
//                  | { kind: 'embed',  jobId, texts }
//                  | { kind: 'memory', jobId }
//   worker -> main:  { kind: 'rerank:result', jobId, scores }
//                or  { kind: 'rerank:error',   jobId, message }
//                or  { kind: 'embed:result',   jobId, vectors }
//                or  { kind: 'embed:error',    jobId, message }
//                or  { kind: 'memory:result',  jobId,
//                      memory: { rss, external, arrayBuffers } }
//
// Models: ettin-reranker-32m-v1 (the web_ui baseline reranker,
// web_ui/src/lib/models/model-manifest.ts:72-76) and bge-small-en-v1.5
// (ADR-0006 pin) via transformers.js over the native onnxruntime backend
// (fp32 for bge, matching ingest/embedder.ts; q8 for ettin, matching the
// browser baseline reranker.ts:179-208). Scoring bypasses the
// text-classification pipeline's softmax (a single logit collapses to 1.0)
// and applies sigmoid(logit) per (query, candidate) pair — the baseline
// semantics (reranker.ts:7-13, 312-320). ADR-0001 (#55) may re-pin the
// models; that is a modelDir/config change, not a protocol change.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { assertRerankerDigest } from './reranker-artifact.js';
import { parentPort, workerData } from 'node:worker_threads';
import {
  embedSessionOptions,
  seamEnvRecord,
  type EmbedSessionThreadOptions,
} from '../ingest/embed-threads.js';

type WorkerJob =
  | { kind: 'rerank'; jobId: number; query: string; candidates: string[] }
  | { kind: 'embed'; jobId: number; texts: string[] };

interface TokenizeOutput {
  tensors: Record<string, { data: unknown; dims: number[] }>;
}

interface RerankModel {
  (inputs: unknown): Promise<{ logits: { data: Float32Array | BigInt64Array | number[]; dims: number[] } }>;
}

interface Tokenizer {
  (
    text: string | string[],
    opts?: { text_pair?: string | string[]; padding?: boolean; truncation?: boolean },
  ): Promise<TokenizeOutput>;
}

interface EmbedOutput {
  tolist(): number[][];
}

interface EmbedPipeline {
  (texts: string[], opts: { pooling: 'cls'; normalize: boolean }): Promise<EmbedOutput>;
}

let rerankPromise: Promise<{ tokenizer: Tokenizer; model: RerankModel }> | null = null;
let embedPromise: Promise<EmbedPipeline> | null = null;

// Determinism seam (issue #204 AC7): the worker merges the injected host
// record (WorkerReranker forwards it via workerData) over ambient process.env
// per key — an injected string wins, keys the injection omits keep their
// ambient values (review PRR-011: whole-record substitution dropped the
// ambient thread pin whenever the host injected a partial record).
const seamEnv: Record<string, string | undefined> = seamEnvRecord(
  ((workerData ?? {}) as { env?: Record<string, string | undefined> | null }).env,
);

function sigmoid(logit: number): number {
  return 1 / (1 + Math.exp(-logit));
}

async function loadRerank(modelDir: string): Promise<{ tokenizer: Tokenizer; model: RerankModel }> {
  if (rerankPromise === null) {
    rerankPromise = (async () => {
      // Check once per scoring session, off the main thread. On failure the
      // host latches fused search. The same worker can still serve embed jobs.
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path.join(modelDir, 'onnx', 'model_quantized.onnx'))) {
        hash.update(chunk);
      }
      assertRerankerDigest(hash.digest('hex'));
      const transformers = await import('@huggingface/transformers');
      // Determinism seam (issue #170 D1): TRAININGAPP_DESKTOP_EMBED_THREADS
      // pins this session too — read from the injected workerData env record
      // (issue #204 AC7); unset keeps the options object byte-identical to
      // the pre-seam call.
      const sessionOptions = embedSessionOptions(seamEnv);
      const modelOptions: { dtype: 'q8'; session_options?: EmbedSessionThreadOptions } =
        sessionOptions === undefined
          ? { dtype: 'q8' }
          : { dtype: 'q8', session_options: sessionOptions };
      const tokenizer = (await transformers.AutoTokenizer.from_pretrained(modelDir)) as unknown as Tokenizer;
      const model = (await transformers.AutoModelForSequenceClassification.from_pretrained(
        modelDir,
        modelOptions,
      )) as unknown as RerankModel;
      return { tokenizer, model };
    })();
    rerankPromise.catch(() => {
      // Allow a retry after a transient load failure (weights swapped in).
      rerankPromise = null;
    });
  }
  return rerankPromise;
}

async function loadEmbed(modelDir: string): Promise<EmbedPipeline> {
  if (embedPromise === null) {
    embedPromise = (async () => {
      const transformers = await import('@huggingface/transformers');
      const createPipeline = transformers.pipeline as unknown as (
        task: 'feature-extraction',
        modelPath: string,
        options: { dtype: string; session_options?: EmbedSessionThreadOptions },
      ) => Promise<EmbedPipeline>;
      // Determinism seam (issue #170 D1): same shared pin as embedder.ts —
      // see ingest/embed-threads.ts (unset env = no session_options key);
      // env read from the injected workerData record (issue #204 AC7).
      const sessionOptions = embedSessionOptions(seamEnv);
      const pipelineOptions =
        sessionOptions === undefined
          ? { dtype: 'fp32' }
          : { dtype: 'fp32', session_options: sessionOptions };
      return createPipeline('feature-extraction', modelDir, pipelineOptions);
    })();
    embedPromise.catch(() => {
      embedPromise = null;
    });
  }
  return embedPromise;
}

async function scoreBatch(
  rerankModelDir: string,
  query: string,
  candidates: string[],
): Promise<number[]> {
  if (candidates.length === 0) return [];
  const { tokenizer, model } = await loadRerank(rerankModelDir);
  // True pair encoding ([CLS] query [SEP] candidate [SEP]) with token_type_ids.
  // transformers.js requires text and text_pair to be the SAME shape: pass the
  // query repeated per candidate as the text array and the candidates as the
  // text_pair array, keeping the (query, candidate) order of every pair.
  const inputs = await tokenizer(candidates.map(() => query), {
    text_pair: candidates,
    padding: true,
    truncation: true,
  });
  const output = await model(inputs);
  const logits = output.logits;
  const width = logits.dims.length >= 2 ? Number(logits.dims[1] ?? 1) : 1;
  const scores: number[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const value = logits.data[index * width];
    scores.push(sigmoid(typeof value === 'number' ? value : Number(value)));
  }
  return scores;
}

type WorkerMessage =
  | WorkerJob
  | { kind: 'memory'; jobId: number };

const port = parentPort;
if (port !== null) {
  port.on('message', (raw: unknown) => {
    void (async () => {
      const message = raw as WorkerMessage;
      if (!message || typeof message.jobId !== 'number') return;
      // B8 (issue #66): memory probe — thread-local counters for the
      // telemetry snapshot (the ONNX sessions live on THIS thread).
      if (message.kind === 'memory') {
        const memory = process.memoryUsage();
        port.postMessage({
          kind: 'memory:result',
          jobId: message.jobId,
          memory: { rss: memory.rss, external: memory.external, arrayBuffers: memory.arrayBuffers },
        });
        return;
      }
      if (message.kind !== 'rerank' && message.kind !== 'embed') return;
      const dirs = ((workerData ?? {}) as { modelDir?: string | null; embedModelDir?: string | null });
      try {
        if (message.kind === 'rerank') {
          if (!dirs.modelDir) throw new Error('retrieval worker started without modelDir');
          const scores = await scoreBatch(dirs.modelDir, message.query, message.candidates);
          port.postMessage({ kind: 'rerank:result', jobId: message.jobId, scores });
        } else {
          if (!dirs.embedModelDir) throw new Error('retrieval worker started without embedModelDir');
          const pipeline = await loadEmbed(dirs.embedModelDir);
          const output = await pipeline(message.texts, { pooling: 'cls', normalize: true });
          port.postMessage({ kind: 'embed:result', jobId: message.jobId, vectors: output.tolist() });
        }
      } catch (err) {
        port.postMessage({
          kind: message.kind === 'rerank' ? 'rerank:error' : 'embed:error',
          jobId: message.jobId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  });
}
