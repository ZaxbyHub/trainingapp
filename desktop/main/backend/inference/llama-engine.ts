// B4 native inference engine (issue #62).
//
// LlamaEngine fills the node backend host's EngineSurface slot with REAL
// llama.cpp inference (previously the B3 StubEngine), replacing the stub as
// the node-mode default. Design contract (approved plan, issue #62 trace):
//   - Quality/Fast profiles auto-selected from free RAM (profile-select.ts);
//   - resident model: one backend per effective profile, loaded lazily on the
//     first query and reused across requests; a profile switch disposes and
//     reconstructs exactly once, deferred until any in-flight generation ends;
//   - cancellation: the EngineSurface CancellationFlag is bridged to the
//     library's abort signal by a 20ms poll (stopOnAbortSignal), so a client
//     disconnect stops emission well inside the 200ms budget;
//   - rag_* settings and the retrieval/document surfaces stay owned by an
//     inner StubEngine (B5/B6/B7 land those); inference.* settings are
//     validated and committed here;
//   - when no model file is staged, queries throw ModelNotConfiguredError,
//     which the server maps to the contract's 503 "engine not initialized"
//     response with a load diagnostic.
//
// The library (node-llama-cpp, npm-shipped prebuilt llama.cpp binaries) is
// imported DYNAMICALLY so that merely constructing the engine — or running
// the CI suite without touching real inference — never loads native code.
// Model ids are recorded as assumption A2 pending ADR-0002 (#56).
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ChatHistoryItem,
  LlamaChatSession,
  Llama as NlcLlama,
  LlamaModel as NlcModel,
  LlamaContext as NlcContext,
  LlamaContextSequence as NlcSequence,
} from 'node-llama-cpp';
import { StubEngine, type StubSettingsState } from '../engine.js';
import type { PackManager } from '../store/pack-manager.js';
import { ModelNotConfiguredError } from '../types.js';
import type {
  BatchIngestResult,
  CancellationFlag,
  DocumentSurface,
  EngineQueryOptions,
  EngineQueryResult,
  EngineSurface,
  IngestFileInput,
  IngestResult,
  LearnAssembler,
  ModelStatus,
  RetrievalSurface,
  StatsShape,
} from '../types.js';
import { filterDeclineSentences } from './decline-filter.js';
import {
  activeGpuVerdict,
  setActiveGpuVerdict,
  writeGpuProbeVerdict,
  gpuVerdictGate,
  type GpuProbeVerdict,
} from './gpu-probe.js';
import {
  EXTERNAL_SETTING_KEYS,
  ExternalProviderState,
  isHeaderSafeValue,
  UNSENDABLE_KEY_MESSAGE,
  type ExternalProviderOptions,
  type ExternalProviderSettingsState,
} from './external-provider.js';
import { generateExternal, listExternalModels, originOf } from './external-generator.js';
import { RequestCancelledError } from '../net/guarded-request.js';
import { ExternalProviderError, scrubSecrets } from '../net/provider-error.js';
import { validateEndpointUrl } from '../../security/endpoint-policy.js';
import {
  defaultThreadCount,
  selectProfile,
  type InferenceProfileName,
  type ProfileSetting,
} from './profile-select.js';

import {
  PILOT_PROFILES, pilotAt, identifyPilot, pilotSampler, letterQuiz, isShortLookup, SHORT_SUFFIX,
  checkedLookup, visibleAnswer, type PilotTier,
} from './pilot-profiles.js';

/** Quality-profile GGUF, relative to the model dir (ADR-0002 as amended by #156). */
export const QUALITY_MODEL_SUBPATH = 'lfm2.5-2.6b/model.gguf';
/** Fast-profile GGUF, relative to the model dir (ADR-0002 as amended by #156). */
export const FAST_MODEL_SUBPATH = 'lfm2-1.2b-rag/model.gguf';

// The error class itself lives in ../types.js (the EngineSurface contract
// module) so the transport never depends on a concrete engine; re-exported
// here for the established import path.
export { ModelNotConfiguredError };

/** The loaded-model surface LlamaEngine drives; the injectable test seam. */
export interface LlamaEngineBackend {
  readonly pilot?: PilotTier;
  generate(
    question: string,
    opts: {
      history?: unknown[];
      /** Return a smaller prompt, keeping the citation snapshot in sync. */
      medical?: boolean;
      letterOnly?: boolean;
      trimEvidence?: (keepOne: boolean) => string | undefined;
      streamCallback?: (token: string) => void;
      cancellationEvent?: CancellationFlag;
      /** settings-wiring-honesty: explicit rag_max_tokens (else the profile's). */
      maxTokens?: number;
      /** settings-wiring-honesty: explicit rag_temperature (else the profile's). */
      temperature?: number;
    },
  ): Promise<{ answer: string; cancelled: boolean }>;
  /**
   * Issue #364 (E10): the REAL number of prompt tokens evaluated by the LAST
   * generate() call (chat-template control tokens included — the sequence's
   * tokenMeter delta), or null when the backend exposes no meter / none has
   * completed. Diagnostics only: the chars-class estimate remains the sole
   * budget input (adoption of real counts is gated on issue #362's hardware
   * A/B). Optional so every existing test double compiles unchanged.
   */
  realPromptTokenCount?(): number | null;
  dispose(): Promise<void>;
}

export interface LlamaEngineFactoryOptions {
  modelPath: string;
  threads: number;
  /** issue #155: the RESOLVED compute backend, not the operator's preference. */
  backend: GpuBackendName;
  /** issue #155 (llama.cpp #29277): explicit offload size, never auto-fit. */
  gpuLayers: 'max' | number;
  /** Effective profile the factory call serves (drives generation params). */
  profile: InferenceProfileName;
  /**
   * Issue #246 (AC1): set ONLY on the estimate-class bypass retry (and in the
   * probe child) — the real allocation decides admission instead of the
   * default-context VRAM estimate. Never on a first attempt, never forced.
   */
  ignoreMemorySafetyChecks?: boolean;
  /**
   * Issue #246 (AC3/AC4): the adapter identity resolved once `getLlama`
   * succeeds (`getGpuDeviceNames()`, null when unavailable). The engine stores
   * it so an incapacity persist can carry the device a later boot compares.
   */
  onGpuDevice?: (device: string | null) => void;
}

/** issue #155: the two compute backends the desktop backend can run. CUDA is
 *  deliberately absent - the installer does not ship it, so an NVIDIA host
 *  falls back to Vulkan-or-CPU rather than half-working. */
export type GpuBackendName = 'vulkan' | 'cpu';

/** issue #155: 'auto' lets the persisted probe verdict decide; true forces the
 *  GPU even if the probe disagreed; false forces CPU. An ABSENT setting is
 *  'auto', so an unprobed host behaves exactly as it did before this feature. */
export type GpuSelection = 'auto' | boolean;

/** Explicit offload for Chat and high-headroom Medical Training. 'auto' is NOT used - llama.cpp
 *  #29277 reports a device whose free-memory figure is wrong, and auto-fit
 *  would silently size the offload from it. */
const EXPLICIT_GPU_LAYERS = 'max' as const;

export interface LlamaEngineOptions {
  /** Model root directory. Precedence over userDataPath and the headless default. */
  modelDir?: string;
  /** Electron injects app.getPath('userData'); models live under <userData>/models. */
  userDataPath?: string;
  /** issue #155 review PRR-003: the directory holding `gpu-probe.json`
   *  (`path.dirname(storePath)`). Supplied so the engine can PERSIST its own
   *  automatic-path GPU load-failure downgrade. It cannot route that write
   *  through the backend host, which is constructed after it; without this the
   *  downgrade existed only in memory and was lost on restart, so an affected
   *  machine re-paid a failing GPU load on every boot. */
  gpuVerdictDir?: string;
  profile?: ProfileSetting;
  profileThresholdGb?: number;
  threads?: number;
  /**
   * issue #155: 'auto' (default) follows the GPU probe verdict, `true` forces
   * Vulkan even when the probe disagreed, `false` forces CPU. Widened from the
   * old bare boolean, which could not express "let the app decide".
   */
  vulkan?: GpuSelection;
  /**
   * issue #155: the probe verdict oracle. A SYNC seam, matching the other
   * injection points (freeMemBytes/cpuCount/llamaFactory): the host runs the
   * out-of-process probe at start and hands the engine a reader. Returning null
   * means "never probed", which resolves to CPU.
   */
  gpuVerdict?: () => GpuProbeVerdict | null;
  /**
   * Issue #246 (AC6): the boot admission gate oracle. Defaults to the
   * module-shared `gpuVerdictGate()` (gpu-probe.ts), which the host's
   * boot-admission flight arms and resolves — the engine is constructed
   * BEFORE any host exists, so the gate cannot be host-injected constructor
   * state. While the gate is armed (a non-null promise), an automatic,
   * non-forced local load awaits it BEFORE selecting profile, model path, or
   * backend, so an early /ask and the warmup resolve one post-validation
   * identity and land in the same single-flight load. Injectable for tests.
   */
  gpuVerdictAwaiter?: () => Promise<void> | null;
  /**
   * issue #155: called when an automatic ('auto') GPU load fails, so the host
   * can downgrade its in-memory verdict and rewrite the sidecar instead of
   * re-attempting a failing GPU on every subsequent request.
   */
  onGpuLoadFailure?: (verdict: GpuProbeVerdict) => void;
  /** Explicit absolute model file overrides, keyed by profile. */
  models?: { quality?: string; fast?: string; medical?: string };
  /** Injectable seams for tests. */
  freeMemBytes?: () => number;
  cpuCount?: () => number;
  llamaFactory?: (opts: LlamaEngineFactoryOptions) => Promise<LlamaEngineBackend>;
  /**
   * universal-provider-settings-overhaul: external model endpoint wiring —
   * the main-process SecretStore for the API key, the DNS lookup seam for the
   * guarded outbound client, and the airgap flag (TRAININGAPP_AIRGAP=1 read at
   * call time can only tighten it).
   */
  externalProvider?: ExternalProviderOptions;
}

/** Generation params per profile, mirroring the browser RAG presets
 *  (web_ui/src/lib/rag/rag-presets.ts:16-28: quality/fast rows). */
const GIB = 1024 ** 3;
/** #133: quality->fast auto-downgrade margin below the threshold (GiB). */
const AUTO_PROFILE_HYSTERESIS_GB = 2;

/**
 * #156: the per-tier generation policy — the single record a profile switch
 * carries so the model AND its chat settings change together (issue #156
 * integration note 1). Chunk counts are deliberately NOT here: they live in
 * the user-visible "Response quality" presets (rag-presets.ts), and duplicating
 * them would create two fighting sources (D1 keeps fast at 5 chunks there).
 */
export interface ReasoningPolicy {
  /**
   * Closes the open <think> block node-llama-cpp renders for reasoning-capable
   * LFM templates, and the zero thought budget stops thinking from starting.
   * BOTH halves are required: prefix-only still thinks inside the answer, and
   * budget-only degenerates (measured on the shipped engine, 2026-10-11).
   */
  responsePrefix: string;
  budgets: { thoughtTokens: number };
}

export interface TierPolicy {
  modelSubpath: string;
  generation: { maxTokens: number; temperature: number };
  reasoningPolicy: ReasoningPolicy | null;
}

export const INFERENCE_TIER_POLICY: Record<InferenceProfileName, TierPolicy> = {
  quality: {
    modelSubpath: 'lfm2.5-2.6b/model.gguf',
    generation: { maxTokens: 1024, temperature: 0.2 },
    reasoningPolicy: { responsePrefix: '\n</think>\n\n', budgets: { thoughtTokens: 0 } },
  },
  fast: {
    modelSubpath: 'lfm2-1.2b-rag/model.gguf',
    generation: { maxTokens: 384, temperature: 0.3 },
    reasoningPolicy: null,
  },
};

const PROFILE_GENERATION: Record<InferenceProfileName, { maxTokens: number; temperature: number }> = {
  quality: INFERENCE_TIER_POLICY.quality.generation,
  fast: INFERENCE_TIER_POLICY.fast.generation,
};
const SAMPLER_TOP_P = 0.9;
// #156: repeat penalty RETIRED. The benchmark that selected both LFM tiers ran
// with repeat penalty off, and #158's bounded window existed to stop gemma-4
// repeating itself; no gemma tier remains, and penalising the LFM tiers would
// diverge from the measured configuration the ADR now records.
// Issue #157: the context-window constant moved to prompt-budget.ts (single
// source of truth — the budget math must derive from the same window the
// context is created with). Re-exported so existing importers (index.ts, the
// E2 wizard's RAM gate, tests) are unchanged.
export { CONTEXT_SIZE } from './prompt-budget.js';
import { CONTEXT_SIZE } from './prompt-budget.js';
// Issue #157: the desktop port of the browser F11 budget + the PR #48
// token-capped history (see prompt-budget.ts for the contract).
import {
  MAX_HISTORY_BUDGET_TOKENS,
  capHistoryByEstimatedTokens,
  estimateTokens,
  groundedContextBudgetChars,
} from './prompt-budget.js';
const CANCEL_POLL_MS = 20;
// Bounds shared by the PUT /settings gate and the env-var ingress so neither
// path can reach createContext() with an unvalidated thread count.
export const INFERENCE_THREADS_MIN = 1;
export const INFERENCE_THREADS_MAX = 64;
// Carry at most this many history turns: the browser client caps at 6
// (buildHistorySnapshot), but the contract accepts unbounded arrays. Issue
// #157 closes the overflow the old comment here warned about: on top of the
// turn cap, capHistoryByEstimatedTokens bounds the seeded history to
// MAX_HISTORY_BUDGET_TOKENS estimated tokens, so an oversized history can no
// longer overflow CONTEXT_SIZE on the resident model. Issue #280 (C1): the
// estimate is now CJK-aware (a CJK code point is charged a full token, not
// the 4-chars/token Latin average), so a legal CJK conversation cannot
// overflow the window reservation its own budget promised.
const MAX_HISTORY_TURNS = 12;

// Issue #154 AC3: this is the same groundedness rule the external path already
// ships (external-prompts.ts EXTERNAL_SYSTEM_PROMPT). It is duplicated rather
// than imported because that file is drift-locked to a byte-identical browser
// twin by external-prompts.drift.test.ts; folding this prompt into it would add
// a second property to maintain under that lock for no benefit.
// #364: exported (visibility-only) so the frozen dual-report spec pins the
// estimate against the EXACT channel string the budget charges.
const MEDICAL_PROMPT = 'You are a medical training tutor. Use fictional educational examples only. Never diagnose or treat a real person, provide patient-specific treatment instructions, or request identifiable patient data. For real cases refer the learner to a qualified clinician. Explain uncertainty and distinguish study material from clinical guidance. ';
export const SYSTEM_PROMPT =
  "You are TrainingApp's local assistant. Answer the user's question directly and concisely. " +
  'When retrieved context is provided, answer only from that context and say when it does not contain the answer.';

// Issue #157: one constant shared by the grounded-prompt assembly and the
// context budget's reserved-token estimate (the estimate must charge exactly
// the instruction the assembly places in the window).
export const GROUNDED_INSTRUCTION = 'Answer the question using the retrieved context when relevant.';

// Issue #154 investigated bounding the repeat-penalty lookback, on the premise
// that node-llama-cpp applies it to prompt+generated tokens and was therefore
// discounting the retrieved evidence the model was asked to quote. That premise
// is FALSE. In 3.20.0, LlamaChat.res (LlamaChat.js:811) is written only by
// pushAll(this.res, this.pendingTokens) (:2283) from popFreeChunkTokens() -
// model-generated tokens. The prompt path, injectTokens (:1348-1356), routes
// into prefixTriggerTokens and never into res, and getPenaltyTokens (:1077)
// slices only that generated array. The penalty has therefore never covered
// prompt or retrieved text, and a smaller window cannot protect it. Narrowing
// lastTokens would only shrink anti-repetition coverage of the model's OWN
// output: the base window of 8192 exceeds both shipped generation caps
// (1024/384), so it penalised every generated token. The change is reverted.
//
// Protecting retrieved evidence from repetition penalty would need a mechanism
// this API does not have: the sampler channel carries only punishTokens
// (LlamaChat.js:1971-1976), so there is no way to include or exclude prompt
// tokens. punishTokensFilter and penalizeNewLine operate on that same
// generated-only array.

/** Role-filter a raw contract history into {role, content} turns (the shared
 *  first step of historyToChatHistory and the query-side reservation — one
 *  filter, so the reservation can never diverge from what seeding filters). */
function contractHistoryTurns(history?: unknown[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  if (!Array.isArray(history)) return [];
  const turns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const turn of history) {
    if (typeof turn !== 'object' || turn === null) continue;
    const role = (turn as { role?: unknown }).role;
    const content = (turn as { content?: unknown }).content;
    if (typeof content !== 'string') continue;
    if (role === 'user' || role === 'assistant') turns.push({ role, content });
  }
  return turns;
}

/**
 * Issue #157 one-cap rule: filter + token-cap a raw contract history ONCE.
 * historyToChatHistory applies exactly these two steps before its turn-cap
 * slice (running them again on the output is an identity), and query() passes
 * the result both to the context-budget reservation (its joined text is what
 * the window will actually hold) and onward as the history generate() seeds.
 *
 * Issue #280 (C1): the cap is measured by capHistoryByEstimatedTokens — CJK
 * code points are charged a full estimated token each (Latin-only histories
 * delegate to the unchanged character cap internally). Exported so the spec
 * binds the PRODUCTION wiring (the exact cap the reservation charges and
 * generate() seeds), not a reimplementation.
 */
export function capContractHistory(history?: unknown[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  return capHistoryByEstimatedTokens(contractHistoryTurns(history), MAX_HISTORY_BUDGET_TOKENS);
}

/** Map contract history turns ({role, content}) to library chat history.
 *
 * Issue #157: on top of the MAX_HISTORY_TURNS turn cap, the history is
 * token-capped (capHistoryByEstimatedTokens — drop oldest whole turns, keep
 * >= 1, re-anchor user-first after the drop, tail-truncate a lone oversized
 * survivor; no-op passthrough when it already fits). The cap runs BEFORE the
 * turn-cap slice; that order is load-bearing for the user-first re-anchor
 * (see prompt-budget.ts). Within-budget histories map byte-identically to
 * the pre-#157 behavior. */
export function historyToChatHistory(history?: unknown[]): ChatHistoryItem[] {
  const capped = capContractHistory(history);
  const items: ChatHistoryItem[] = [];
  for (const turn of capped.slice(-MAX_HISTORY_TURNS)) {
    if (turn.role === 'user') items.push({ type: 'user', text: turn.content });
    else items.push({ type: 'model', response: [turn.content] });
  }
  return items;
}

/** The profile's generation defaults (what GET /settings reports when not explicitly set). */
export function profileGeneration(profile: InferenceProfileName): { maxTokens: number; temperature: number } {
  return PROFILE_GENERATION[profile];
}

/**
 * Prompt sampler options for a profile (PRR-011): the single place the
 * PROFILE_GENERATION/topP mapping is derived, exported so tests can
 * pin the shape that reaches session.prompt(). settings-wiring-honesty: an
 * explicitly set rag_max_tokens/rag_temperature (overrides) wins over the
 * profile value; an omitted override keeps the profile default. Repeat
 * penalty is retired (#156) — see INFERENCE_TIER_POLICY.
 */
export function buildGenerationParams(
  profile: InferenceProfileName,
  overrides: { maxTokens?: number; temperature?: number } = {},
): Record<string, unknown> {
  const generation = PROFILE_GENERATION[profile];
  return {
    maxTokens: overrides.maxTokens ?? generation.maxTokens,
    temperature: overrides.temperature ?? generation.temperature,
    topP: SAMPLER_TOP_P,
  };
}

class PilotConfigurationError extends Error {}

/**
 * Issue #154: resolve the chat wrapper to pin from the LOADED MODEL's identity,
 * not from the profile name.
 *
 * The shipped quality model is gemma-4, whose auto-resolved Gemma4ChatWrapper
 * defaults reasoning=true - so every answer spent maxTokens budget on thought
 * segments that never reach responseText. Pinning reasoning off fixes that.
 *
 * But a profile is only a label: modelPathFor() honours inference.model /
 * TRAININGAPP_INFERENCE_MODEL_DIR / --model-dir, so a non-Gemma GGUF can sit at
 * the quality path. Forcing Gemma-4 markup onto such a model would be a silent
 * regression (base auto-resolved correctly), so the pin is applied ONLY when the
 * file really is gemma-4. Anything else returns undefined and the library's own
 * "auto" resolution applies, exactly as at base.
 *
 * Returns undefined - meaning "omit the chatWrapper key entirely" - for every
 * non-gemma-4 model, for an unreadable header, and on any inspection error.
 * Omitting is safe: LlamaChatSession defaults the key to "auto" only when it is
 * absent/undefined, and an explicit null would crash on chatWrapper.settings.
 */
async function resolveReasoningSuppressedWrapper(
  nlc: typeof import('node-llama-cpp'),
  modelPath: string,
  model: NlcModel,
  profile: InferenceProfileName,
): Promise<import('node-llama-cpp').ChatWrapper | undefined> {
  const metadata = model.fileInfo?.metadata;
  const pilot = identifyPilot(metadata?.general ?? {});
  const expected = pilotAt(modelPath);
  if ((expected && expected !== pilot) || (pilot && pilot !== profile)) {
    throw new PilotConfigurationError('GGUF identity does not match the requested desktop profile.');
  }
  if (pilot) {
    const template = metadata?.tokenizer?.chat_template;
    if (typeof template !== 'string' || !template.trim()) throw new PilotConfigurationError('Missing pilot GGUF chat template.');
    try {
      return new nlc.JinjaTemplateChatWrapper({
        template, reasoning: false,
        // The native wrapper supplies the closed thought block for past
        // assistant turns. Avoid Voltron adding a second closing marker.
        ...(pilot === 'fast' ? { additionalRenderParameters: { preserve_thinking: true } } : {}),
      });
    } catch {
      throw new PilotConfigurationError('Unable to render the pilot chat template.');
    }
  }
  try {
    const info = await nlc.readGgufFileInfo(modelPath, { sourceType: 'filesystem' });
    const isGemma4 =
      info.metadata?.general?.architecture === 'gemma4' ||
      /gemma[ _-]?4/i.test(String(info.metadata?.general?.name ?? ''));
    if (!isGemma4) return undefined;
    return new nlc.Gemma4ChatWrapper({ reasoning: false });
  } catch {
    // An unreadable header means we cannot prove the model is gemma-4, so we
    // must not pin a wrapper for it. Fall back to the library default.
    return undefined;
  }
}


/**
 * The production backend: node-llama-cpp over one resident loaded model.
 * Exported (issue #246) so specs drive the PRODUCTION construction path —
 * stage-precise cleanup and the admission-estimate marker are only provable
 * through this function, not through an injected replacement factory.
 */
export async function defaultLlamaFactory(opts: LlamaEngineFactoryOptions): Promise<LlamaEngineBackend> {
  // Dynamic import: native code loads only when a model is actually needed.
  const nlc = await import('node-llama-cpp');
  // issue #155: the GPU is no longer hard-disabled. The backend was resolved by
  // the probe (or pinned by the operator) BEFORE this call, so this site only
  // has to state the request, not decide it. CUDA is excluded because the
  // installer does not ship it - an NVIDIA host falls back rather than
  // half-working (AC12).
  //
  // PR #159 review PRR-026: `build: 'never'` is passed for the same reason the
  // probe child passes it. node-llama-cpp defaults to `'never'` under Electron
  // but `'auto'` under plain Node, and `backend/dev-server.ts` reaches this same
  // factory on the vulkan branch - where `'auto'` would attempt a FROM-SOURCE
  // cmake build if no prebuilt matched. The probe child was already pinned; the
  // engine that actually loads the model was not.
  const llama = await nlc.getLlama(
    opts.backend === 'vulkan'
      ? { gpu: { type: 'auto', exclude: ['cuda'] }, build: 'never' }
      : { gpu: false, build: 'never' },
  );
  try {
    // Issue #246 (AC3/AC4): resolve the adapter identity once the native stack
    // is up. Nonfatal by design — a device-name lookup failure must never turn
    // a usable model load into a construction failure.
    if (opts.onGpuDevice !== undefined) {
      let device: string | null = null;
      try {
        const names = await llama.getGpuDeviceNames();
        device = Array.isArray(names) && names.length > 0 ? names.join(', ') : null;
      } catch {
        device = null;
      }
      opts.onGpuDevice(device);
    }
    // Explicit gpuLayers (llama.cpp #29277: a device whose free-memory figure is
    // wrong must not silently size the offload from it). Issue #246 (AC1): the
    // bypass flag rides ONLY the estimate-class retry attempt (the engine never
    // sets it on a first attempt) so the real allocation decides admission.
    let model: NlcModel;
    try {
      model = await llama.loadModel({
        modelPath: opts.modelPath,
        gpuLayers: opts.gpuLayers,
        ...(opts.ignoreMemorySafetyChecks === true ? { ignoreMemorySafetyChecks: true } : {}),
      });
    } catch (err) {
      markAdmissionEstimate(err, nlc);
      await llama.dispose().catch(() => {});
      throw err;
    }
    let chatWrapper: Awaited<ReturnType<typeof resolveReasoningSuppressedWrapper>>;
    let context: NlcContext;
    try {
      // resolveReasoningSuppressedWrapper is internally fully-tolerant, but it
      // sits between two acquisitions — a throw here must dispose them too.
      chatWrapper = await resolveReasoningSuppressedWrapper(nlc, opts.modelPath, model, opts.profile);
      if (identifyPilot(model.fileInfo?.metadata.general ?? {})) {
        const gpu = llama.gpu || 'cpu';
        if (gpu !== opts.backend || (gpu === 'vulkan' && !(model.gpuLayers > 0))) {
          throw new Error('Pilot backend did not match the requested device.');
        }
        console.info('[RAG] pilot device', { gpu, gpuLayers: model.gpuLayers });
      }
      context = await model.createContext({
        threads: opts.threads,
        contextSize: CONTEXT_SIZE,
        // Bound Vulkan scratch buffers without shortening the prompt window.
        ...(typeof opts.gpuLayers === 'number' && opts.backend === 'vulkan' ? { batchSize: 64 } : {}),
        ...(opts.ignoreMemorySafetyChecks === true ? { ignoreMemorySafetyChecks: true } : {}),
      });
    } catch (err) {
      markAdmissionEstimate(err, nlc);
      // Issue #246 (AC7): a throw after the model loaded must not leak it —
      // dispose every ACQUIRED native before propagating, awaited, and never
      // let a cleanup failure mask the original error.
      await model.dispose().catch(() => {});
      await llama.dispose().catch(() => {});
      throw err;
    }
    // ONE resident sequence for the lifetime of the backend: v3 allocates
    // sequences at context creation and `getSequence()` throws once the pool is
    // exhausted — disposed sequences do NOT return to it. Requests stay
    // stateless via resetChatHistory() (see generate), and the engine's
    // per-profile queue guarantees only one generate touches the sequence.
    let sequence: NlcSequence;
    try {
      sequence = context.getSequence();
    } catch (err) {
      markAdmissionEstimate(err, nlc);
      await context.dispose().catch(() => {});
      await model.dispose().catch(() => {});
      await llama.dispose().catch(() => {});
      throw err;
    }
    return makeBackend(llama, model, context, sequence, chatWrapper, opts, nlc);
  } catch (err) {
    // Reaching here means an error escaped a stage guard's rethrow path —
    // re-mark (idempotent) and propagate the ORIGINAL object unchanged.
    markAdmissionEstimate(err, nlc);
    throw err;
  }
}

/**
 * Issue #246 (AC1): classify a construction failure as the library's VRAM
 * ADMISSION ESTIMATE. The installed InsufficientMemoryError never assigns
 * `this.name` (the property reads "Error"), so name matching cannot work —
 * this factory boundary is the one place the dynamically-imported binding is
 * in hand for an instanceof test. The marker is engine-owned; `loadBackend`
 * reads it, never a name string.
 */
function markAdmissionEstimate(err: unknown, nlc: typeof import('node-llama-cpp')): void {
  if (err instanceof nlc.InsufficientMemoryError) {
    (err as Error & { gpuAdmissionEstimate?: boolean }).gpuAdmissionEstimate = true;
  }
}

/** Issue #246 (AC1): was this failure the library's VRAM admission estimate?
 *  Reads the engine-owned marker set at the factory boundary — never a name
 *  string (the installed class's `err.name` is just "Error"). */
function isAdmissionEstimate(err: unknown): boolean {
  return (err as { gpuAdmissionEstimate?: boolean } | null | undefined)?.gpuAdmissionEstimate === true;
}

/** Issue #246 (AC7/AC8): the resident backend over acquired natives. */
function makeBackend(
  llama: NlcLlama,
  model: NlcModel,
  context: NlcContext,
  sequence: NlcSequence,
  chatWrapper: Awaited<ReturnType<typeof resolveReasoningSuppressedWrapper>>,
  opts: LlamaEngineFactoryOptions,
  nlc: typeof import('node-llama-cpp'),
): LlamaEngineBackend {
  let disposed = false;
  // #364 (E10): input-token delta of the LAST completed generate() prompt,
  // measured on the sequence's tokenMeter (the same meter LlamaChat
  // snapshots for its per-evaluation tokenUsage). Reset per request so a
  // cancelled/failed call can never reuse the previous request's count.
  let lastPromptDelta: number | null = null;
  const general = model.fileInfo?.metadata?.general;
  const pilot = identifyPilot(general ?? {});
  let quizGrammar: Awaited<ReturnType<typeof llama.createGrammar>> | undefined;
  return {
    pilot,
    async generate(question, genOpts) {
      lastPromptDelta = null;
      // #154 AC2: exactly one metrics line per request, including the two
      // pre-flight exits below and any throw, so the emission is opened here
      // and closed in a single place rather than only inside the try/finally.
      const startedAt = Date.now();
      let generatedTokens = 0;
      const logMetrics = (outcome: 'ok' | 'cancelled' | 'error'): void => {
        // profile / threads / elapsed_ms / answer_tokens. `answer_tokens`
        // counts only tokens that reach responseText: onToken does not fire for
        // thought segments, and reasoning is disabled for the quality profile.
        console.info(
          `[trainingapp-backend] inference profile=${opts.profile} threads=${opts.threads} ` +
            `elapsed_ms=${Date.now() - startedAt} answer_tokens=${generatedTokens} outcome=${outcome}`,
        );
      };
      if (disposed) {
        logMetrics('error');
        throw new Error('the inference backend has been disposed');
      }
      if (genOpts.cancellationEvent?.isSet()) {
        logMetrics('cancelled');
        return { answer: '', cancelled: true };
      }
      const abort = new AbortController();
      // #156: reasoning policy for this tier. The responsePrefix is echoed
      // back as the first response chunk(s) — a mechanical prefill artefact,
      // NOT generated output — so the same length is counted down and sliced
      // out of the stream and off the returned answer (the benchmark harness
      // did this at run.mjs:238-251; the app must do it itself).
      const tierPolicy = INFERENCE_TIER_POLICY[opts.profile];
      const reasoning = !pilot && (!general || (general.architecture === 'lfm2' && /(?:lfm2[.]5.*2[.]6b|^ab00687315bc1298e9d54e9c4b611dde9867ccc2$)/i.test(general.name ?? '')))
        ? tierPolicy.reasoningPolicy : null;
      const params = pilot ? pilotSampler(pilot, genOpts) : buildGenerationParams(opts.profile, genOpts);
      if (pilot) console.info('[RAG] generator', { revision: PILOT_PROFILES[pilot].revision, ...params });
      let echoLeft = reasoning ? reasoning.responsePrefix.length : 0;
      // #156 decline filter: the 1.2B models append trained-in "did you forget
      // to include the document?" sentences when declining. The filter is
      // scoped to decline-shaped answers (a marker sentence must already be
      // present), so answerable answers pass through byte-identical.
      //
      // Emission discipline (4.5 review finding): node-llama-cpp flushes
      // onTextChunk per TOKEN, not per sentence, so an artefact sentence's
      // pre-terminator words stream through before the filter can decide, and
      // slicing a re-filtered string at the previous length splices words
      // mid-token. Emission therefore happens only through the last DECIDED
      // sentence terminator (removal decisions are sentence-local and stable
      // once a sentence completes), and the remainder is flushed after
      // generation ends. Invariant: the joined emissions equal
      // filterDeclineSentences(full raw answer) whenever the decline marker
      // precedes the artefact (the only ordering observed in captured
      // output). PRR-102: when the ordering inverts, the filtered candidate
      // SHRINKS below what was already streamed — a length check would splice
      // mid-answer — so emission is guarded by CONTENT (candidate must be a
      // prefix-extension of what was emitted). On divergence the stream stops
      // emitting and the terminal flush emits the full filtered answer after
      // a separator, so the user always ends with the complete correct text.
      let accumulated = '';
      let emitted = '';
      let diverged = false;
      const emitThrough = (candidate: string): void => {
        if (diverged) return;
        if (!candidate.startsWith(emitted)) {
          diverged = true;
          return;
        }
        if (candidate.length > emitted.length) {
          genOpts.streamCallback?.(candidate.slice(emitted.length));
          emitted = candidate;
        }
      };
      const surface = (chunk: string): void => {
        let text = chunk;
        if (echoLeft > 0) {
          const take = Math.min(echoLeft, text.length);
          echoLeft -= take;
          text = text.slice(take);
          if (text.length === 0) return;
        }
        accumulated += text;
        if (pilot) {
          const visible = visibleAnswer(accumulated);
          const boundary = visible.search(/[.!?](?=[^.!?]*$)/);
          if (boundary >= 0) emitThrough(visible.slice(0, boundary + 1));
          return;
        }
        const settled = /[.!?](?=[^.!?\n]*$)/.exec(accumulated);
        if (settled === null) return;
        emitThrough(filterDeclineSentences(accumulated.slice(0, settled.index + 1)));
      };
      const flushSurface = (): void => {
        const finalText = pilot ? visibleAnswer(accumulated) : filterDeclineSentences(accumulated);
        // The content guard applies at the flush too (review round 2): if
        // divergence is only detectable HERE — e.g. the stream ended with the
        // marker sentence unterminated, so no in-loop candidate ever revealed
        // it — the already-emitted prefix is stale and must not be extended by
        // length. Deliver the complete filtered answer after a separator
        // (plainly when nothing was emitted yet); corrections cannot retract.
        const divergedNow = diverged || !finalText.startsWith(emitted);
        if (divergedNow) {
          if (finalText.length > 0) {
            genOpts.streamCallback?.((emitted.length > 0 ? '\n\n' : '') + finalText);
          }
          diverged = true;
          emitted = finalText;
          return;
        }
        emitThrough(finalText);
      };
      // Cancel bridge: the CancellationFlag polls at 20ms and aborts the
      // library prompt (stopOnAbortSignal) — emission stops far inside 200ms.
      const poll = setInterval(() => {
        if (genOpts.cancellationEvent?.isSet()) abort.abort();
      }, CANCEL_POLL_MS);
      // AC2 exactly-one: the session construction and history seeding are
      // INSIDE the try so a throw on either path still reaches the finally's
      // logMetrics. `session` stays nullable because the finally must not
      // touch it when construction itself failed.
      let session: LlamaChatSession | null = null;
      let outcome: 'ok' | 'cancelled' | 'error' = 'ok';
      try {
        session = new nlc.LlamaChatSession({
          contextSequence: sequence,
          systemPrompt: (genOpts.medical ? MEDICAL_PROMPT : '') + SYSTEM_PROMPT,
          autoDisposeSequence: false,
        // #154 AC1: pin reasoning off, but only for a model actually
        // verified to be gemma-4. The key is OMITTED (never null/undefined)
        // for every other model so LlamaChatSession applies its own "auto".
        ...(chatWrapper ? { chatWrapper } : {}),
        });
        const seededHistory = historyToChatHistory(genOpts.history);
        if (pilot) {
          for (const item of seededHistory) {
            if (item.type === 'model') {
              item.response = item.response.map(part => typeof part === 'string' ? visibleAnswer(part) : part);
            }
          }
        }
        // setChatHistory replaces the complete history, including the wrapper's
        // initial system message. Preserve it on follow-ups and every refit.
        const initialHistory = session.getChatHistory?.() ?? [];
        if (seededHistory.length > 0) session.setChatHistory([...initialHistory, ...seededHistory]);
        // Estimates reserve room before the model loads. Check the rendered
        // prompt with the loaded tokenizer before contextShift can eat the
        // question. Injected test sessions may not implement the wrapper.
        if (session.chatWrapper?.generateContextState && model.tokenizer && session.getChatHistory) {
          const reserve = genOpts.maxTokens ?? tierPolicy.generation.maxTokens;
          for (;;) {
            const { contextText } = session.chatWrapper.generateContextState({
              chatHistory: [...nlc.appendUserMessageToChatHistory(session.getChatHistory(), question),
                { type: 'model', response: reasoning ? [reasoning.responsePrefix] : [] }],
            });
            if (contextText.tokenize(model.tokenizer).length + reserve < CONTEXT_SIZE) break;
            // Keep the strongest passage while older conversation can be evicted.
            const shorter = genOpts.trimEvidence?.(seededHistory.length > 0);
            if (shorter !== undefined) {
              question = shorter;
            } else if (seededHistory.length > 0) {
              seededHistory.shift();
              while (seededHistory[0]?.type === 'model') seededHistory.shift();
              session.setChatHistory([...initialHistory, ...seededHistory]);
            } else {
              throw new Error('Question and answer exceed the model context. Shorten the question.');
            }
          }
        }
        // #364: meter snapshots around the evaluation; the delta is the REAL
        // prompt-token count (template control tokens included). Optional
        // chaining keeps injected doubles without a meter working (null).
        const meterPre = sequence.tokenMeter?.getState?.().usedInputTokens ?? null;
        if (genOpts.letterOnly) quizGrammar ??= await llama.createGrammar({ grammar: 'root ::= [ABCD]' });
        const rawAnswer = await session.prompt(question, {
          ...(genOpts.letterOnly ? { grammar: quizGrammar } : {}),
          onTextChunk(chunk: string) {
            surface(chunk);
          },
          // The library delivers batched arrays; accept a scalar too so the
          // count stays a token count under either calling convention.
          onToken(tokens: unknown) {
            generatedTokens += Array.isArray(tokens) ? tokens.length : 1;
          },
          signal: abort.signal,
          stopOnAbortSignal: true,
          ...(reasoning
            ? { responsePrefix: reasoning.responsePrefix, budgets: reasoning.budgets }
            : {}),
          ...(pilot ? { budgets: { thoughtTokens: 0 } } : {}),
          ...params,
        });
        const meterPost = sequence.tokenMeter?.getState?.().usedInputTokens ?? null;
        lastPromptDelta =
          meterPre !== null && meterPost !== null && meterPost >= meterPre ? meterPost - meterPre : null;
        outcome = genOpts.cancellationEvent?.isSet() ? 'cancelled' : 'ok';
        // #364 review F1: a cancelled query never reports a real prompt-token
        // count — the delta of an interrupted evaluation is not a trustworthy
        // "prompt as evaluated" figure and must not be cached for reuse.
        if (outcome === 'cancelled') lastPromptDelta = null;
        let answer = rawAnswer;
        if (reasoning && answer.startsWith(reasoning.responsePrefix)) {
          answer = answer.slice(reasoning.responsePrefix.length);
        }
        answer = pilot ? visibleAnswer(answer) : filterDeclineSentences(answer);
        // Complete the stream invariant: everything decided-but-unsettled at
        // generation end (the final sentence, typically without a trailing
        // terminator) is emitted now, so joined emissions == the filtered
        // answer's stream projection.
        flushSurface();
        return { answer, cancelled: genOpts.cancellationEvent?.isSet() ?? false };
      } catch (err) {
        // The library THROWS rather than returning when an abort lands
        // before any token (LlamaChat.js:2245-2247), so a user cancellation
        // during prefill arrives here. Issue #249 (AC1): when the abort is
        // THIS call's own — the cancellation flag is set, this call's signal
        // has fired, and the thrown value is exactly this signal's reason —
        // the query resolves the cancelled contract instead of rejecting, so
        // the cancelled terminal (not an error) is what callers see. The
        // `signal.aborted` conjunct closes the undefined-equals-undefined
        // trap: a non-abort rejection of `undefined` before the controller
        // fires must not map to cancelled. Any other error — including a
        // foreign AbortError-shaped value while the flag happens to be set —
        // still propagates.
        if (
          genOpts.cancellationEvent?.isSet() === true &&
          abort.signal.aborted &&
          err === abort.signal.reason
        ) {
          outcome = 'cancelled';
          // PRR-108: deliver whatever settled before the abort, filtered the
          // same way the success path filters (the reasoning echo was already
          // stripped from `accumulated` as it streamed).
          flushSurface();
          return { answer: pilot ? visibleAnswer(accumulated) : filterDeclineSentences(accumulated), cancelled: true };
        }
        outcome = genOpts.cancellationEvent?.isSet() ? 'cancelled' : 'error';
        // PRR-108: a mid-generation error must still deliver whatever the
        // engine generated after the last settled sentence — pre-#156 every
        // token streamed through, so dropping the tail here would be a
        // streaming regression.
        flushSurface();
        throw err;
      } finally {
        clearInterval(poll);
        // Emit BEFORE resetChatHistory: reset can throw DisposedError, which
        // would otherwise swallow this request's only metrics line.
        logMetrics(outcome);
        // Statelessness: drop the session history so the next request starts
        // clean (the sequence KV is re-evaluated from the fresh history).
        session?.resetChatHistory();
      }
    },
    realPromptTokenCount() {
      return lastPromptDelta;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      // Issue #246 (AC8): native teardown is ASYNCHRONOUS — not awaiting it
      // lets this promise resolve while device memory is still mapped (the
      // field-observed stranded modified-pool VRAM). Await every native
      // disposal; the llama instance itself was never disposed before.
      await context.dispose().catch(() => {});
      await model.dispose().catch(() => {});
      await llama.dispose().catch(() => {});
    },
  };
}

/**
 * Env ingress for the thread count — the SAME 1..64 gate the PUT /settings
 * path enforces, so an operator env var cannot bypass settings validation
 * (PRR-001: "0", "999999", "0x8", "8.9" all resolve to the default).
 */
export function parseEnvThreads(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '' || !/^\d+$/.test(raw)) return undefined;
  const value = Number.parseInt(raw, 10);
  return value >= INFERENCE_THREADS_MIN && value <= INFERENCE_THREADS_MAX ? value : undefined;
}

/** Engine selection for the node backend host (B4). */
export function resolveNodeEngine(
  env: Record<string, string | undefined> = process.env,
  overrides?: {
    userDataPath?: string;
    /** E1 (issue #84): packaged per-profile model file overrides, derived by
     *  the startup integrity gate from the VERIFIED installer manifest. */
    models?: { quality?: string; fast?: string; medical?: string };
    /** universal-provider-settings-overhaul: SecretStore + airgap flag. */
    externalProvider?: ExternalProviderOptions;
    /** issue #155: the probe verdict reader the host owns (see LlamaEngineOptions). */
    gpuVerdict?: () => GpuProbeVerdict | null;
    /** issue #155: notified when an automatic GPU load fails. */
    onGpuLoadFailure?: (verdict: GpuProbeVerdict) => void;
    /** issue #155 review PRR-003: where the engine persists that downgrade. */
    gpuVerdictDir?: string;
  },
): EngineSurface {
  if (env.TRAININGAPP_DESKTOP_ENGINE === 'stub') {
    // Explicit dev/CI fixture: transport/conformance testing without weights.
    return new StubEngine();
  }
  const threads = parseEnvThreads(env.TRAININGAPP_DESKTOP_INFERENCE_THREADS);
  const profileEnv = env.TRAININGAPP_DESKTOP_INFERENCE_PROFILE;
  const profile =
    profileEnv === 'quality' || profileEnv === 'fast' || profileEnv === 'auto'
      ? (profileEnv as ProfileSetting)
      : undefined;
  return new LlamaEngine({
    modelDir: env.TRAININGAPP_INFERENCE_MODEL_DIR,
    userDataPath: overrides?.userDataPath,
    ...(overrides?.models !== undefined ? { models: overrides.models } : {}),
    ...(overrides?.externalProvider !== undefined ? { externalProvider: overrides.externalProvider } : {}),
    ...(overrides?.gpuVerdict !== undefined ? { gpuVerdict: overrides.gpuVerdict } : {}),
    ...(overrides?.onGpuLoadFailure !== undefined ? { onGpuLoadFailure: overrides.onGpuLoadFailure } : {}),
    ...(overrides?.gpuVerdictDir !== undefined ? { gpuVerdictDir: overrides.gpuVerdictDir } : {}),
    profile,
    ...(threads !== undefined ? { threads } : {}),
  });
}

interface ResidentEntry {
  medical?: boolean;
  backend: LlamaEngineBackend;
  profile: InferenceProfileName;
  inFlight: number;
  /**
   * issue #155: the identity the resident was BUILT with. Before this field
   * existed, reuse keyed on `profile` alone, so a settings change to the backend
   * selection (or to threads) updated the field and was reported back by
   * responseSettings() while the model kept running on the old backend - the
   * switch moved and nothing changed. The effective backend is part of the key.
   */
  backendIdentity: string;
}

/** LlamaEngine.captureSettingsState() snapshot (PR #140 review FB140-001). */
export interface LlamaSettingsState {
  readonly stub: StubSettingsState;
  readonly profileSetting: ProfileSetting;
  readonly thresholdGb: number;
  readonly threadsSetting: number | undefined;
  readonly vulkanSetting: GpuSelection | undefined;
  readonly stickyAuto: InferenceProfileName | null;
  /** PR #142 rebase RB-001: external.* values, the session key and the SecretStore entries. */
  readonly external: ExternalProviderSettingsState;
}

export class LlamaEngine implements EngineSurface {
  /** rag_* settings + retrieval/document surfaces stay stub-owned (B5/B6/B7). */
  private readonly stub = new StubEngine();
  private readonly freeMemBytes: () => number;
  private readonly cpuCount: () => number;
  private readonly llamaFactoryFn: (opts: LlamaEngineFactoryOptions) => Promise<LlamaEngineBackend>;
  private profileSetting: ProfileSetting;
  private thresholdGb: number;
  private vulkanSetting: GpuSelection | undefined;
  private threadsSetting: number | undefined;
  /** issue #155: the probe verdict reader seam (null = never probed). */
  private readonly gpuVerdictFn: () => GpuProbeVerdict | null;
  /** issue #155: notified when an automatic GPU load fails, so the host can
   *  downgrade its in-memory verdict AND rewrite the sidecar. */
  private readonly onGpuLoadFailure: ((verdict: GpuProbeVerdict) => void) | undefined;
  private readonly modelDirOption: string | undefined;
  private readonly userDataPath: string | undefined;
  private readonly pilotBudget = new Set<InferenceProfileName>();
  private readonly modelOverrides: { quality?: string; fast?: string; medical?: string };
  private resident: ResidentEntry | null = null;
  private medicalSession: string | null = null;
  /** issue #155 review PRR-009: set when a GPU load failed after the probe
   *  reported a working device, cleared when a load succeeds. Distinct from the
   *  verdict on purpose: the probe's finding is still true (the device works,
   *  this load did not fit), so the persisted verdict is left alone and only the
   *  reported status changes. */
  private gpuLoadFailure: string | null = null;
  /** issue #155 review PRR-003: where this engine persists its own downgrade. */
  private readonly gpuVerdictDir: string | undefined;
  private loads = 0;
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * B8 (issue #66) downgrade actuator: when latched ('fast' under sustained
   * memory pressure), it shadows the user's inference.profile setting until
   * the host clears it. The SETTING is never mutated, so the user's choice
   * resumes automatically once the host clears the override (AC3: the only
   * profile upgrade path is explicit host policy between generations).
   */
  private profileOverride: InferenceProfileName | null = null;
  /**
   * #133: sticky resolution of the AUTO profile band. selectProfile() flips
   * at a single 6 GiB boundary; on a loaded machine free RAM oscillates
   * around it per query, and each flip swaps + fully reloads the resident
   * model (the operator saw multi-minute EVERY request). The sticky value
   * only crosses the band when the regime is decisive: fast -> quality at
   * the full threshold, quality -> fast one hysteresis band below it.
   */
  private stickyAuto: InferenceProfileName | null = null;
  /** #133: resident-model load state surfaced to the renderer (chat gating). */
  private loadState: 'idle' | 'loading' | 'ready' = 'idle';
  private loadStartedAt: number | null = null;
  /**
   * The profile a load in flight is loading. `resident` is null from the
   * moment a switch decision disposes the old backend until the new one is
   * ready, so without this the status payload would report profile null for
   * the whole 'loading' window and the chat banner could not say WHICH model
   * is loading (round-5 review finding).
   */
  private loadingProfile: InferenceProfileName | null = null;
  /** Single-flight load: concurrent warmup + first query load ONE backend. */
  private loadInFlight: Promise<ResidentEntry> | null = null;
  /** universal-provider-settings-overhaul: external endpoint state (off by default). */
  private readonly external: ExternalProviderState;
  /** Issue #246 (AC5): why queries are currently refused (null = allowed). */
  private pauseReason: string | null = null;
  /**
   * Issue #246 (AC5/AC8): set by terminal shutdown() only — after it, every
   * LOCAL load attempt fails fast (post-stop construction is impossible).
   * Cleared by resetLifecycle() at the next host start. The reusable
   * dispose() never sets it (the query-after-dispose recreation contract,
   * b4-engine-edge-cases.test.ts, must keep holding).
   */
  private lifecycleStopped = false;
  /**
   * Issue #246 (rev-4 critic): lifecycle generation token. Captured by
   * query()/preflight() at entry and re-checked after every await, so work
   * suspended mid-operation from an OLD lifecycle cannot revive after a
   * stop→start cycle cleared the flags.
   */
  private operationGeneration = 0;
  /** Issue #246 (AC3): adapter identity reported by the last factory call. */
  private lastGpuDevice: string | null = null;
  /** Issue #246 (AC6): the boot admission gate oracle (module-shared default). */
  private readonly gpuVerdictAwaiterFn: () => Promise<void> | null;

  constructor(options: LlamaEngineOptions = {}) {
    this.freeMemBytes = options.freeMemBytes ?? (() => os.freemem());
    this.cpuCount = options.cpuCount ?? (() => os.cpus().length);
    this.llamaFactoryFn = options.llamaFactory ?? defaultLlamaFactory;
    this.profileSetting = options.profile ?? 'auto';

    this.vulkanSetting = options.vulkan;
    this.threadsSetting = options.threads;
    this.gpuVerdictFn = options.gpuVerdict ?? activeGpuVerdict;
    this.gpuVerdictAwaiterFn = options.gpuVerdictAwaiter ?? gpuVerdictGate;
    this.onGpuLoadFailure = options.onGpuLoadFailure;
    this.modelDirOption = options.modelDir;
    this.userDataPath = options.userDataPath;
    this.gpuVerdictDir = options.gpuVerdictDir;
    this.modelOverrides = { ...options.models };
    for (const tier of ['quality', 'fast'] as const) {
      // Neither experimental model is discovered as a standard chat tier.
      // A renamed copy still needs the pilot's headroom before native load.
      // File size is only an admission hint. The loaded header selects the
      // actual sampler and wrapper, never the path or byte count alone.
      const file = this.modelPathFor(tier);
      if (pilotAt(file) === tier) this.pilotBudget.add(tier);
      else if (this.modelOverrides[tier]) {
        try {
          if (statSync(file).size === PILOT_PROFILES[tier].bytes) this.pilotBudget.add(tier);
        } catch { /* Preflight reports missing or inaccessible files. */ }
      }
    }
    // The live memory monitor follows this pressure setting. Charge the extra
    // model headroom only on cold admission, never again after allocation.
    this.thresholdGb = options.profileThresholdGb ?? 6;
    this.external = new ExternalProviderState(options.externalProvider);
  }

  /** Headless-safe model dir: option -> <userData>/models -> ~/.trainingapp/models. */
  private resolveModelDir(): string {
    if (this.modelDirOption !== undefined && this.modelDirOption.length > 0) return this.modelDirOption;
    if (this.userDataPath !== undefined && this.userDataPath.length > 0) {
      return path.join(this.userDataPath, 'models');
    }
    return path.join(os.homedir(), '.trainingapp', 'models');
  }

  /**
   * The effective inference profile for the NEXT query: the B8 pressure
   * override wins when latched, else B4's selectProfile semantics
   * (explicit setting beats auto-by-free-RAM; inclusive 6 GiB boundary).
   * Public so the host (backend/index.ts) can observe it for telemetry.
   */
  effectiveProfile(): InferenceProfileName {
    if (this.profileOverride !== null) return this.profileOverride;
    if (this.profileSetting !== 'auto') return this.profileSetting;
    // #156: quality is a GPU tier (it takes ~2x the 1.2B models' time on CPU,
    // per the benchmark recorded in ADR-0002). When the out-of-process GPU
    // probe has RUN and concluded the only usable backend is CPU, auto never
    // selects quality. A null verdict means "never probed" — the RAM rule
    // applies unchanged, so an unprobed host behaves exactly as before. An
    // explicit `quality` setting is unaffected: the operator decides.
    const verdict = this.gpuVerdictFn();
    if (verdict !== null && verdict.backend === 'cpu') {
      this.stickyAuto = 'fast';
      return 'fast';
    }
    const free = this.freeMemBytes();
    const coldPilot = this.pilotBudget.has('quality') && this.resident?.profile !== 'quality' &&
      this.loadingProfile !== 'quality';
    const hi = (coldPilot ? Math.max(10, this.thresholdGb) : this.thresholdGb) * GIB;
    if (coldPilot && free < hi) this.stickyAuto = 'fast';
    const lo = Math.max(0, this.thresholdGb - AUTO_PROFILE_HYSTERESIS_GB) * GIB;
    if (this.stickyAuto === null) {
      this.stickyAuto = free >= hi ? 'quality' : 'fast';
    } else if (this.stickyAuto === 'quality' && free < lo) {
      this.stickyAuto = 'fast';
    } else if (this.stickyAuto === 'fast' && free >= hi) {
      this.stickyAuto = 'quality';
    }
    return this.stickyAuto;
  }

  /** #133: resident-model load state for the renderer's chat gating. */
  residentLoadStatus(): { state: 'idle' | 'loading' | 'ready'; profile: InferenceProfileName | null; loadStartedAt: number | null } {
    return {
      state: this.loadState,
      profile: this.loadState === 'loading' ? this.loadingProfile : (this.resident?.profile ?? null),
      loadStartedAt: this.loadStartedAt,
    };
  }

  /**
   * Issue #246 (AC5): the gpu-test swap's query gate. While a reason is set,
   * local queries fail fast with the contract's 503 class (retryable), and
   * the /ask + /ask/stream preflights refuse before any SSE byte.
   */
  pauseQueries(reason: string): void {
    this.pauseReason = reason;
  }

  /** Issue #246 (AC5): idempotent clear — stop() and start() both call it, so
   * a leaked pause from a stop-interrupted swap cannot outlive the lifecycle. */
  resumeQueries(): void {
    this.pauseReason = null;
  }

  /** Issue #246 (AC5): the route preflights' pause oracle (null = allowed). */
  queriesPaused(): string | null {
    return this.pauseReason;
  }

  /**
   * Issue #246 (AC8): await in-flight work (the generation queue tail AND a
   * load in flight) without disposing anything. The gpu-test swap drains
   * through this before unloading the resident backend.
   */
  async joinLoadAndQueue(): Promise<void> {
    if (this.loadInFlight !== null) {
      await this.loadInFlight.catch(() => {});
    }
    await this.queue.catch(() => {});
  }

  /**
   * Issue #246 (AC8): REUSABLE unload — dispose the resident backend after
   * deferring behind in-flight generation. Deliberately does NOT set the
   * terminal flag: the next query recreates the backend (the
   * b4-engine-edge-cases recreation contract). The queue tail is captured at
   * ENTRY, before any caller reassigns `this.queue` to include this call —
   * that capture order is what keeps a chained disposal from awaiting itself.
   */
  async dispose(): Promise<void> {
    const tail = this.queue;
    await tail.catch(() => {});
    if (this.loadInFlight !== null) {
      await this.loadInFlight.catch(() => {});
    }
    const resident = this.resident;
    this.resident = null;
    if (resident !== null) {
      await resident.backend.dispose().catch(() => {});
    }
  }

  /**
   * Issue #246 (AC8): TERMINAL teardown for host stop. Sets the flag that
   * makes every later LOCAL load attempt fail fast (with the retryable 503
   * class), bumps the operation generation so suspended old-lifecycle work
   * cannot revive, then performs the awaited drain-and-dispose.
   */
  async shutdown(): Promise<void> {
    this.medicalSession = null;
    this.lifecycleStopped = true;
    this.operationGeneration += 1;
    await this.dispose();
  }

  /**
   * Issue #246 (rev-4 critic): lifecycle reset at host start — clears the
   * terminal flag and any leaked pause, and bumps the operation generation so
   * pre-reset work fails its post-suspension re-checks rather than reviving.
   */
  resetLifecycle(): void {
    this.lifecycleStopped = false;
    this.pauseReason = null;
    this.operationGeneration += 1;
  }

  /** Issue #246 (AC6): hold admission until the boot verdict validates. Only
   * the automatic local path waits; forced selections and the external
   * provider path (checked by callers BEFORE this) never do. Returns the
   * armed gate's promise or null — callers await ONLY when armed, so an
   * unprobed lifecycle adds no suspension point and a settings patch racing
   * query start keeps landing after profile capture (the b4 deferral
   * contract). */
  private armedGate(): Promise<void> | null {
    if (this.gpuIsForced()) return null;
    return this.gpuVerdictAwaiterFn();
  }

  /** Issue #246 (AC5): the retryable refusal for paused or stopped engines. */
  private assertQueriesAllowed(): void {
    if (this.pauseReason !== null) {
      throw new ModelNotConfiguredError(`${this.pauseReason} Retry in a moment.`);
    }
    if (this.lifecycleStopped) {
      throw new ModelNotConfiguredError('The inference backend is shutting down; retry once it restarts.');
    }
  }

  /**
   * Issue #246 (4.5 review Finding 1): the STOPPED-only half of the refusal.
   * warmup() and loadBackend() use this, NOT assertQueriesAllowed: the gpu-test
   * swap holds its pause across the post-probe warmup BY DESIGN (the C5
   * ordering pin), so a pause check there made every successful swap's warmup
   * throw its own pause reason. The pause refusal belongs to the /ask surface
   * only (query entry, the queued section, both route preflights); no local
   * LOAD may ever start on a stopped engine.
   */
  private assertEngineActive(): void {
    if (this.lifecycleStopped) {
      throw new ModelNotConfiguredError('The inference backend is shutting down; retry once it restarts.');
    }
  }

  /** Issue #246 (rev-4 critic): an operation from another lifecycle generation
   * must not resume into this one — fail retryable instead. */
  private assertGenerationAlive(generation: number): void {
    if (generation !== this.operationGeneration) {
      throw new ModelNotConfiguredError('The inference backend restarted while this request waited; retry.');
    }
  }

  /**
   * #133: load the effective-profile model at APP START (background) so the
   * renderer can show "loading, chat disabled" with an honest ETA instead of
   * the old lazy behavior where the first question ate the load. Never
   * throws: a failed warmup leaves state idle and the first /ask retries.
   */
  async warmup(): Promise<void> {
    // An external endpoint generates: no local model is loaded or warmed.
    // (External early return FIRST — issue #246 rev-4 critic: external
    // inference never waits on local GPU admission.)
    if (this.external.active()) return;
    try {
      // Issue #246 (AC6): hold admission until boot validation settles, BEFORE
      // profile/model selection, so warmup and any early /ask resolve ONE
      // post-verdict identity into the same single-flight load.
      const generation = this.operationGeneration;
      const warmGate = this.armedGate();
      if (warmGate !== null) {
        await warmGate.catch(() => {});
        this.assertGenerationAlive(generation);
      }
      this.assertEngineActive();
      const profile = this.effectiveProfile();
      const modelPath = this.assertModelAvailable(profile);
      // Issue #280 (C2): chain the load onto the per-engine generation queue
      // EXACTLY as query does. A warmup that loaded directly could dispose
      // the resident backend (loadBackend disposes the old identity before
      // constructing the new one) while a queued generation was still parked
      // on it — the same mid-generation disposal the query queue exists to
      // prevent. The single-flight loadInFlight branch inside ensureResident
      // still merges a concurrent query load into ONE construction.
      const load = this.queue.then(() => this.medicalSession ? undefined : this.ensureResident(profile, modelPath));
      this.queue = load.catch(() => {});
      await load;
    } catch (err) {
      this.loadState = 'idle';
      this.loadStartedAt = null;
      console.error(
        `[trainingapp-backend] model warmup failed (the first /ask will retry the load): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * B8 (issue #66): the host latches 'fast' under sustained memory pressure
   * and clears with null on recovery (between generations only). Passing the
   * same value twice is a no-op; an unknown value is ignored.
   */
  setProfileOverride(profile: InferenceProfileName | null): void {
    if (profile !== null && profile !== 'quality' && profile !== 'fast') return;
    this.profileOverride = profile;
    if (profile === 'fast' && this.medicalSession !== null) {
      void this.endMedical(this.medicalSession).catch(() => {});
    }
  }

  private effectiveThreads(): number {
    return this.threadsSetting ?? defaultThreadCount(this.cpuCount());
  }

  /**
   * issue #155: resolve the operator's PREFERENCE against the probe verdict
   * into the backend that will actually run.
   *
   *   true  -> force Vulkan, even when the probe disagreed. A forced GPU that
   *            cannot load surfaces the error; it never silently degrades.
   *   false -> force CPU.
   *   auto  -> follow a GPU-ok verdict; otherwise CPU. An ABSENT verdict
   *            (never probed) resolves to CPU, so an unprobed host behaves
   *            exactly as it did before this feature existed.
   */
  private effectiveGpuBackend(): GpuBackendName {
    const selection = this.vulkanSetting ?? 'auto';
    if (selection === false) return 'cpu';
    if (selection === true) return 'vulkan';
    const verdict = this.gpuVerdictFn();
    return verdict !== null && verdict.ok && verdict.backend === 'vulkan' ? 'vulkan' : 'cpu';
  }

  /** issue #155: whether the operator pinned the choice rather than delegating
   *  it. Load-time auto-downgrade is allowed only when they did not. */
  private gpuIsForced(): boolean {
    return this.vulkanSetting === true || this.vulkanSetting === false;
  }

  /** issue #155 review PRR-002 + PRR-009: the backend as the API reports it.
   *
   *  The contract (contracts/api.openapi.yaml) documents `backend` as "the
   *  resolved compute backend ... `backend` is what runs". Reporting the raw
   *  probe verdict instead made the field contradict the running backend in
   *  BOTH pin directions: with `inference.vulkan:false` and a GPU-ok verdict
   *  the app ran CPU while claiming Vulkan, and with `inference.vulkan:true`
   *  and a CPU verdict it ran Vulkan while claiming failure. `ok` now means
   *  "a GPU is actually in use AND working", which is what the renderer's copy
   *  assumes.
   *
   *  One deliberate edge, flagged by the PR #159 reviewer: a FORCED GPU whose
   *  probe verdict was negative reports `ok:false` with "the probe did not find
   *  a usable GPU device" even after a forced load succeeds and is generating.
   *  That matches the contract's own wording ("True only when a GPU backend
   *  loaded AND produced a sane generation" - the probe never produced one), and
   *  it is the honest answer to "is a verified GPU in use", but it does mean
   *  `ok` is not a pure "is a GPU resident" flag. A future field, if that
   *  distinction is ever needed, should carry the residency separately.
   *
   *  Absent verdict still reads as a CPU decision with a stated reason rather
   *  than an absent field, so the renderer never has to guess. */
  private gpuStatus(): { backend: GpuBackendName; ok: boolean; reason: string; device: string | null } {
    const resolved = this.effectiveGpuBackend();
    const verdict = this.gpuVerdictFn();

    // PRR-009: a GPU load that failed AFTER the probe said the device works.
    // The probe's finding is still true - the device works, this load did not
    // fit - so the verdict is deliberately left alone and the failure is
    // reported here instead. Without this, a forced-GPU machine showed
    // "GPU usable" in Settings while every request 503'd.
    if (this.gpuLoadFailure !== null && resolved === 'vulkan') {
      return {
        backend: 'vulkan',
        ok: false,
        reason: this.gpuLoadFailure,
        device: verdict === null ? null : verdict.device ?? null,
      };
    }

    if (resolved === 'cpu') {
      if (verdict === null) {
        return {
          backend: 'cpu',
          ok: false,
          reason: 'GPU acceleration has not been tested on this machine yet; CPU inference is in use.',
          device: null,
        };
      }
      if (verdict.ok && verdict.backend === 'vulkan') {
        // Only reachable via `inference.vulkan: false`: the probe found a
        // working GPU and the operator pinned CPU anyway.
        return {
          backend: 'cpu',
          ok: false,
          reason: 'A working GPU was detected, but CPU inference is pinned in Settings.',
          device: verdict.device ?? null,
        };
      }
      return { backend: 'cpu', ok: false, reason: verdict.reason, device: verdict.device ?? null };
    }

    // resolved === 'vulkan'. Either the probe said yes, or the operator forced
    // it against a non-positive verdict.
    if (verdict === null || !verdict.ok || verdict.backend !== 'vulkan') {
      return {
        backend: 'vulkan',
        ok: false,
        reason: 'GPU inference is pinned in Settings, but the probe did not find a usable GPU device on this machine.',
        device: null,
      };
    }
    return { backend: 'vulkan', ok: true, reason: verdict.reason, device: verdict.device ?? null };
  }

  /** The resident reuse key for the NEXT load: everything a backend is built
   *  from that a settings change can alter. Model path included so a profile
   *  file swap reloads too. */
  private backendIdentityFor(profile: InferenceProfileName, modelPath: string): string {
    return this.identityFrom(profile, modelPath, this.effectiveThreads(), this.effectiveGpuBackend());
  }

  /** The key built from an EXPLICIT set of construction values, so a load can
   *  record what it really used rather than what live state says now. */
  private identityFrom(
    profile: InferenceProfileName,
    modelPath: string,
    threads: number,
    backend: GpuBackendName,
  ): string {
    return [profile, modelPath, threads, backend].join('|');
  }

  get recoveryReserveGb(): number {
    // A pressure downgrade can free enough RAM to appear recovered solely
    // because the large model was unloaded. Reserve its rounded-up weights
    // throughout the recovery window before retrying a cold MedGemma load.
    return this.pilotBudget.has('quality') && this.profileSetting !== 'fast' &&
      this.resident?.profile !== 'quality' ? Math.ceil(PILOT_PROFILES.quality.bytes / GIB) : 0;
  }

  get profileThresholdGb(): number {
    return this.thresholdGb;
  }

  private activeGeneration() {
    const tier = this.effectiveProfile();
    const pilot = this.resident?.profile === tier && !this.resident.medical ? this.resident.backend.pilot : pilotAt(this.modelPathFor(tier));
    return pilot ? PILOT_PROFILES[pilot].generation : profileGeneration(tier);
  }

  private modelPathFor(profile: InferenceProfileName): string {
    const override = profile === 'quality' ? this.modelOverrides.quality : this.modelOverrides.fast;
    if (override !== undefined && override.length > 0) return override;
    return path.join(this.resolveModelDir(), profile === 'quality' ? QUALITY_MODEL_SUBPATH : FAST_MODEL_SUBPATH);
  }

  private assertModelAvailable(profile: InferenceProfileName): string {
    const modelPath = this.modelPathFor(profile);
    if (!existsSync(modelPath)) {
      const subpath = profile === 'quality' ? QUALITY_MODEL_SUBPATH : FAST_MODEL_SUBPATH;
      throw new ModelNotConfiguredError(
        `No ${profile} model found at ${modelPath}. Stage the GGUF there, or set TRAININGAPP_INFERENCE_MODEL_DIR ` +
          `(dev-server --model-dir) to the directory containing ${subpath}.`,
      );
    }
    return modelPath;
  }

  /**
   * Readiness check the server runs BEFORE writing any response byte, so a
   * missing model surfaces as the contract's 503 rather than a mid-stream
   * error. Throws ModelNotConfiguredError when the model is unavailable.
   *
   * Issue #246 (AC6, rev-3 critic): admission runs BEFORE the profile/model
   * checks — an early /ask/stream must not 503 on the quality model while
   * the boot verdict would have selected fast. The external early return
   * stays FIRST (external inference never waits on local admission).
   */
  async preflight(): Promise<void> {
    // AC8: an external endpoint needs no local model file.
    if (this.external.active()) return;
    const generation = this.operationGeneration;
    const preGate = this.armedGate();
    if (preGate !== null) {
      await preGate.catch(() => {});
      this.assertGenerationAlive(generation);
    }
    this.assertQueriesAllowed();
    this.assertModelAvailable(this.effectiveProfile());
  }

  /**
   * B9 (issue #67): launch-time per-profile GGUF presence for
   * GET /status/models. Disk presence at the SAME resolved paths
   * assertModelAvailable() enforces — presence here means a later /ask for
   * that profile will not 503 — and never whether a model is resident.
   * NOTE (review PRR-240): this is NOT side-effect-free — the `profile`
   * field comes from effectiveProfile(), which can advance the sticky AUTO
   * hysteresis latch. The band bounds any poll-induced flip to a real
   * threshold crossing, so telemetry cannot cause a reload by itself.
   */
  modelStatus(): ModelStatus {
    const statusFor = (profile: InferenceProfileName) => {
      const modelPath = this.modelPathFor(profile);
      const loaded = !external && !this.resident?.medical && this.resident?.profile === profile ? this.resident.backend.pilot : undefined;
      return existsSync(modelPath)
        ? { present: true, path: modelPath, ...(loaded ? { loadedModel: PILOT_PROFILES[loaded].label } : {}) }
        : { present: false };
    };
    const external = this.external.active();
    return {
      // AC8: 'external' tells the renderer that absent GGUFs never gate chat.
      engine: external ? 'external' : 'llama.cpp',
      profile: this.effectiveProfile(),
      models: { quality: statusFor('quality'), fast: statusFor('fast') },
      resident: external ? { state: 'idle', profile: null, loadStartedAt: null } : this.residentLoadStatus(),
      // issue #155: the detected backend, whether it works, and WHY - so the
      // Settings surface can show a reason instead of a silent CPU. Absent on
      // an external endpoint, where no local backend is involved at all.
      ...(external ? {} : { gpu: this.gpuStatus() }),
    };
  }

  private async ensureResident(profile: InferenceProfileName, modelPath: string, medical = false): Promise<ResidentEntry> {
    // issue #155: reuse requires the whole backend identity to match, not just
    // the profile - so changing the GPU selection (or threads) actually reloads.
    const identity = this.backendIdentityFor(profile, modelPath);
    if (this.resident !== null && !!this.resident.medical === medical && this.resident.backendIdentity === identity) return this.resident;
    if (this.loadInFlight !== null) {
      // Single-flight: a warmup (or a concurrent query) already loading a
      // backend — await it, then re-evaluate (it may even be the identity we
      // want). The in-flight promise never re-enters this branch.
      const loaded = await this.loadInFlight;
      if (!!loaded.medical === medical && loaded.backendIdentity === identity) return loaded;
    }
    const load = this.loadBackend(profile, modelPath, medical);
    this.loadInFlight = load;
    try {
      return await load;
    } finally {
      this.loadInFlight = null;
    }
  }

  private async loadBackend(profile: InferenceProfileName, modelPath: string, medical: boolean): Promise<ResidentEntry> {
    // Issue #246 (AC6 belt): any future caller that reaches a load without the
    // query/warmup gate still holds admission here; and a paused/stopped
    // engine never starts a construction.
    const beltGate = this.armedGate();
    if (beltGate !== null) await beltGate.catch(() => {});
    this.assertEngineActive();
    const old = this.resident;
    if (old !== null) {
      this.resident = null;
      // A backend switch defers to post-request: the per-engine queue means the
      // caller only reaches this point after prior generations completed, so
      // the old backend is idle and safe to dispose synchronously. Disposing
      // BEFORE constructing the next one is what keeps exactly one context
      // alive (issue #155 change 2).
      await old.backend.dispose().catch(() => {});
    }
    const threads = this.effectiveThreads();
    let backendName = this.effectiveGpuBackend();
    let backend: LlamaEngineBackend | undefined;
    this.loadState = 'loading';
    this.loadStartedAt = Date.now();
    this.loadingProfile = profile;
    const validateMode = async (candidate: LlamaEngineBackend) => {
      if (medical === (candidate.pilot === 'quality')) return;
      this.markLoadFailed();
      await candidate.dispose().catch(() => {});
      throw new ModelNotConfiguredError(medical
        ? 'Medical training requires MedGemma 2 E4B.'
        : 'MedGemma requires a Medical Training session. Configure an LFM model for Chat.');
    };
    const checkModelFailure = (error: unknown) => {
      // A bad template or wrong GGUF cannot be repaired by changing devices.
      if (error instanceof PilotConfigurationError) {
        this.markLoadFailed();
        throw new ModelNotConfiguredError(error.message);
      }
    };
    try {
      backend = await this.constructBackend(profile, modelPath, threads, backendName, { medical });
    } catch (err) {
      checkModelFailure(err);
      // Optional MedGemma allocation failure says nothing about LFM GPU
      // support. Do not change the shared device verdict or auto-retry.
      if (medical) {
        this.markLoadFailed();
        throw new ModelNotConfiguredError('Unable to load the local medical model.');
      }
      // issue #155: load-time CPU retry, AUTOMATIC PATH ONLY. The probe
      // validated the DEVICE with the fast model; nothing else proves the
      // quality GGUF fits on it, so a GPU load failure here is real evidence
      // and must not leave the user without an answer. An operator-pinned
      // selection is never retried: "force the GPU" that silently degrades to
      // CPU is not force, so that failure surfaces.
      if (backendName === 'vulkan' && !this.gpuIsForced()) {
        // Issue #246 (AC1): classify the failure. An ADMISSION-ESTIMATE
        // rejection (node-llama-cpp's free-VRAM pre-check, marked by the
        // production factory via instanceof) is a claim about free VRAM, not
        // about the device — retry ONCE with the safety estimate bypassed so
        // the REAL allocation decides. A bypassed success means the GPU works:
        // no verdict is published or persisted for an estimate rejection.
        let failure: unknown = err;
        let entirelyEstimate = isAdmissionEstimate(err);
        if (entirelyEstimate) {
          let bypassed: LlamaEngineBackend | null = null;
          try {
            bypassed = await this.constructBackend(profile, modelPath, threads, 'vulkan', {
              ignoreMemorySafetyChecks: true,
            });
          } catch (retryErr) {
            checkModelFailure(retryErr);
            failure = retryErr;
            entirelyEstimate = isAdmissionEstimate(retryErr);
          }
          if (bypassed !== null) {
            await validateMode(bypassed);
            this.loads += 1;
            this.gpuLoadFailure = null;
            this.markLoadReady();
            const okEntry: ResidentEntry = {
              backend: bypassed,
              profile,
              inFlight: 0,
              backendIdentity: this.identityFrom(profile, modelPath, threads, backendName),
            };
            this.resident = okEntry;
            return okEntry;
          }
        }
        const reason = `GPU load failed, so this machine is now using CPU inference: ${failure instanceof Error ? failure.message : String(failure)}`;
        console.warn(`[trainingapp-backend] ${reason}`);
        // Publish the downgrade to the SHARED holder the default `gpuVerdict`
        // seam reads. This is what makes it work in production: the engine is
        // constructed by resolveNodeEngine before any host exists, so a
        // host-supplied callback could never be wired there. Writing it here
        // means the very next load in this session resolves to cpu instead of
        // re-attempting a failing GPU on every subsequent request.
        setActiveGpuVerdict({ backend: 'cpu', ok: false, reason, device: null });
        // Issue #246 (AC3): the adapter identity the FAILED vulkan attempt
        // resolved (the CPU retry's factory call must not overwrite it).
        const vulkanDevice = this.lastGpuDevice;
        backendName = 'cpu';
        let cpuErr: unknown = null;
        try {
          backend = await this.constructBackend(profile, modelPath, threads, 'cpu');
        } catch (caught) {
          cpuErr = caught;
        }
        // Issue #246 (AC3): persist ONLY for incapacity-class chains (a
        // non-estimate GPU failure somewhere in the chain), ONLY AFTER the CPU
        // retry settled, and carrying the captured adapter identity so a later
        // boot's device comparison can invalidate it (AC4). An
        // entirely-estimate chain said nothing durable about the device —
        // session-only downgrade, never written, whatever the CPU retry did.
        // PRR-003 retained for incapacity: without the sidecar the next boot
        // re-read a stale GPU-ok verdict, skipped the probe, and re-paid the
        // same failing GPU load. Best-effort: a write failure must not lose the
        // in-memory downgrade that was just published.
        if (!entirelyEstimate) {
          const record: GpuProbeVerdict = { backend: 'cpu', ok: false, reason, device: vulkanDevice };
          if (this.gpuVerdictDir !== undefined) {
            // Best-effort by contract: the in-memory downgrade published above
            // stands even when the sidecar write throws (e.g. the sidecar home
            // is not a directory). writeGpuProbeVerdict's own catch covers the
            // write; this guard covers its pre-write mkdir.
            try {
              writeGpuProbeVerdict(this.gpuVerdictDir, record);
            } catch (writeErr) {
              // 4.5-review PRR-030: the plan's contract is "best-effort ...
              // logged" — a silent failure would lose PRR-003's cross-restart
              // persistence with no trace anywhere.
              console.warn(
                `[trainingapp-backend] gpu-probe.json write failed (the downgrade stays in memory for this session): ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
              );
            }
          }
          this.onGpuLoadFailure?.(record);
        } else {
          this.onGpuLoadFailure?.({ backend: 'cpu', ok: false, reason, device: null });
        }
        if (cpuErr !== null) {
          this.markLoadFailed();
          throw new ModelNotConfiguredError(
            `Failed to load the ${profile} model from ${modelPath}: ${cpuErr instanceof Error ? cpuErr.message : String(cpuErr)}`,
          );
        }
      } else {
        this.markLoadFailed();
        // PRR-009: a FORCED vulkan load that failed. The persisted verdict
        // still says the device works, so `/status/models` would otherwise keep
        // answering "GPU usable" while every request 503s. Record the failure
        // so gpuStatus() reports the truth; a later successful load clears it.
        if (backendName === 'vulkan') {
          this.gpuLoadFailure = `GPU inference is pinned in Settings, but loading the ${profile} model on the GPU failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        // Corrupt/unloadable model: wrap into the 503-diagnostic error type,
        // carrying the underlying failure for the operator.
        throw new ModelNotConfiguredError(
          `Failed to load the ${profile} model from ${modelPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    this.loads += 1;
    if (backend === undefined) {
      // Unreachable belt: every catch path above either assigned `backend`
      // (bypass recovery, CPU retry success) or threw. Keeps the compiler's
      // exhaustiveness honest if a future path forgets.
      this.markLoadFailed();
      throw new ModelNotConfiguredError(`Failed to load the ${profile} model from ${modelPath}.`);
    }
    await validateMode(backend);
    // A load that succeeded clears any prior forced-GPU failure: the reported
    // status must reflect the CURRENT state, not a stale one (PRR-009).
    this.gpuLoadFailure = null;
    this.markLoadReady();
    const entry: ResidentEntry = {
      medical,
      backend,
      profile,
      inFlight: 0,
      // Built from the values this load ACTUALLY used - `backendName` captured
      // before the awaits - not from live state re-read afterwards. A verdict
      // that lands mid-load would otherwise be folded into the key while the
      // resident was built from the old one: the next query would compute the
      // same (post-adoption) key, see a match, and reuse a resident that runs
      // the previous backend forever, while the status reports the new one.
      backendIdentity: this.identityFrom(profile, modelPath, threads, backendName),
    };
    this.resident = entry;
    return entry;
  }

  /** A load that succeeded: report 'ready' with no in-flight window. */
  private markLoadReady(): void {
    this.loadState = 'ready';
    this.loadStartedAt = null;
    this.loadingProfile = null;
  }

  /**
   * A load that failed: report 'idle', NEVER 'ready' and NEVER a stuck
   * 'loading' (the #133 round-4 contract: a failed warmup leaves state idle and
   * the first /ask retries). Called on every throw path.
   */
  private markLoadFailed(): void {
    this.loadState = 'idle';
    this.loadStartedAt = null;
    this.loadingProfile = null;
  }

  /** One construction attempt, wrapped so a failure carries the operator-facing
   *  detail without losing the load-state reset. */
  private async constructBackend(
    profile: InferenceProfileName,
    modelPath: string,
    threads: number,
    backendName: GpuBackendName,
    extra?: { ignoreMemorySafetyChecks?: boolean; medical?: boolean },
  ): Promise<LlamaEngineBackend> {
    try {
      // On shared-memory Vulkan the 43-layer MedGemma load consumed over
      // 7 GiB before generation. Reserve the configured operating floor and
      // select a smaller explicit offload when host headroom is limited.
      const medicalGpu = extra?.medical && backendName === 'vulkan';
      const headroom = medicalGpu ? this.freeMemBytes() / GIB - this.thresholdGb : Infinity;
      const gpuLayers = headroom < 7 ? 12 : headroom < 9 ? 24 : EXPLICIT_GPU_LAYERS;
      return await this.llamaFactoryFn({
        modelPath,
        threads,
        backend: backendName,
        gpuLayers,
        profile,
        ...(extra?.ignoreMemorySafetyChecks === true ? { ignoreMemorySafetyChecks: true } : {}),
        onGpuDevice: (device: string | null) => {
          this.lastGpuDevice = device;
        },
      });
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  private assertLocalChatAvailable(): void {
    if (this.medicalSession !== null) {
      throw new ModelNotConfiguredError('End Medical Training before using local Chat.');
    }
  }

  private medicalPath(session: string, preflight = false): string {
    if (!session || session !== this.medicalSession) {
      throw new ModelNotConfiguredError('Open Medical Training and accept the agreement again.');
    }
    const minimumGb = this.resident?.medical ? this.thresholdGb : Math.max(10, this.thresholdGb);
    if (this.profileOverride === 'fast' || (!preflight && this.freeMemBytes() < minimumGb * GIB)) {
      throw new ModelNotConfiguredError('Insufficient free memory for MedGemma. Close other applications and try again.');
    }
    const file = this.modelOverrides.medical ?? path.join(this.resolveModelDir(), PILOT_PROFILES.quality.id, 'model.gguf');
    if (!existsSync(file)) throw new ModelNotConfiguredError('MedGemma is not installed. Ask your administrator to install the medical training model.');
    return file;
  }

  async startMedical(session: string): Promise<void> {
    this.assertQueriesAllowed();
    const generation = this.operationGeneration;
    this.medicalSession = session;
    try {
      const gate = this.armedGate();
      if (gate !== null) await gate.catch(() => {});
      const run = this.queue.then(async () => {
        this.assertGenerationAlive(generation);
        this.assertQueriesAllowed();
        // Integrated GPUs share system RAM. Checking the cold threshold while
        // Chat is still resident charges both models for the same memory.
        // Only release an idle Chat backend inside the generation queue.
        const chat = this.resident;
        if (chat && !chat.medical) {
          this.medicalPath(session, true);
          this.resident = null;
          this.markLoadFailed();
          await chat.backend.dispose();
          this.assertGenerationAlive(generation);
          this.assertQueriesAllowed();
        }
        // Recheck consent, pressure, file and actual free RAM after disposal.
        const entry = await this.ensureResident('quality', this.medicalPath(session), true);
        if (entry.backend.pilot !== 'quality') throw new ModelNotConfiguredError('The medical model is not MedGemma 2 E4B.');
        this.medicalPath(session);
      });
      this.queue = run.catch(() => {});
      await run;
    } catch (err) {
      await this.endMedical(session);
      throw err;
    }
  }

  isMedicalActive(session: string): boolean {
    return this.medicalSession === session;
  }

  async endMedical(session: string): Promise<void> {
    if (session !== this.medicalSession) return;
    this.medicalSession = null;
    const run = this.queue.then(async () => {
      const entry = this.resident;
      if (!entry?.medical) return;
      this.resident = null;
      this.markLoadFailed();
      await entry.backend.dispose();
    });
    this.queue = run.catch(() => {});
    await run;
  }

  async query(question: string, opts: EngineQueryOptions = {}): Promise<EngineQueryResult> {
    // External early return FIRST (issue #246 rev-4 critic: external
    // inference never waits on local GPU admission or local lifecycle state).
    const medical = opts.medical;
    if (!medical && this.external.active()) return this.queryExternal(question, opts);
    if (!medical) this.assertLocalChatAvailable();
    // Issue #246 (AC5/AC6): fail fast when paused/stopped, then hold admission
    // until boot validation settles — profile, model and backend identity all
    // resolve POST-verdict so an early /ask and the warmup land in the same
    // single-flight load with one backend choice.
    this.assertQueriesAllowed();
    const generation = this.operationGeneration;
    const gate = this.armedGate();
    if (gate !== null) {
      await gate.catch(() => {});
      this.assertGenerationAlive(generation);
    }
    const started = Date.now();
    const profile = medical ? 'quality' : this.effectiveProfile();
    // PR #140 review (FB140-006): read the generation overrides together with
    // the profile and BEFORE retrieval / the queue wait — the retrieval step
    // reads n_results and the rerank flag synchronously below — so one query
    // uses one settings snapshot even if a PUT /settings lands mid-flight.
    // Still per query, never frozen at model load.
    const overrides = this.stub.generationOverrides();
    const modelPath = medical ? this.medicalPath(medical.session) : this.assertModelAvailable(profile);
    // B7 (issue #65): the retrieval step inside /ask//ask/stream. When the
    // host attached a retrieval surface, the hybrid pipeline runs BEFORE
    // generation: sources/context_length become real and the prompt is
    // grounded by prepending the retrieved chunks to the question string
    // (zero change when no surface is attached). An /ask cancellation during
    // an in-flight retrieval lets the work complete and discards the result —
    // the rerank worker is never terminated mid-query.
    //
    // Issue #157: the grounded context is now BUDGETED. The char ceiling
    // reserves the per-query answer budget (the same overrides snapshot read
    // above — explicit rag_max_tokens or the profile default), the safety
    // margin, and estimates for every other prompt channel, then also applies
    // the wired rag_context_truncation setting (min(derived, setting): the
    // setting can only tighten the CONTEXT_SIZE-derived bound).
    //
    // ONE-CAP RULE (plan-critic round 1, implementation review round 1): the
    // history is capped ONCE here (filter + capHistoryByEstimatedTokens, the
    // same first steps historyToChatHistory applies); the CAPPED text is what
    // the reservation charges, and the capped array is what generate() seeds
    // (historyToChatHistory's filter+cap on it is an identity), so the
    // estimate is exactly the seeded text — never an under-count, and never
    // the raw join's over-reservation, which zeroed all retrieved evidence on
    // large-but-legal histories (12 x 3,000-char turns drove the ceiling to
    // 0 while the seeded history itself fit its own budget).
    //
    // PRR-004 (PR review): charge the SAME slice(-MAX_HISTORY_TURNS) the
    // seeder applies — an in-budget history of >12 turns would otherwise be
    // charged in full while only 12 turns seed, needlessly shrinking the
    // grounded-context ceiling. Rows that do not fit the ceiling are dropped
    // whole at row level inside retrieveContext; when nothing is dropped the
    // assembled prompt is byte-identical to pre-#157.
    const cappedHistory = capContractHistory(opts.history);
    const seededTurns = cappedHistory.slice(-MAX_HISTORY_TURNS);
    const lookup = isShortLookup(question);
    const plannedLookup = lookup && (!!medical || (this.resident?.profile === profile && !this.resident.medical
      ? this.resident.backend.pilot !== undefined : this.pilotBudget.has(profile)));
    const contextCharCeiling = groundedContextBudgetChars({
      // Issue #223 AC4: a per-call budget (bench driver) sizes the reservation
      // when no settings override exists; settings still win, and the profile
      // default applies when neither is set. Product callers never pass the
      // option, so their reservation is unchanged.
      answerTokens: plannedLookup
        ? overrides.maxTokens ?? opts.maxTokens ?? 64
        : overrides.maxTokens ?? opts.maxTokens ?? PROFILE_GENERATION[profile].maxTokens,
      systemPrompt: (medical ? MEDICAL_PROMPT : '') + SYSTEM_PROMPT,
      groundedInstruction: GROUNDED_INSTRUCTION + (plannedLookup ? SHORT_SUFFIX : ''),
      question,
      cappedHistoryText: seededTurns.map((turn) => turn.content).join('\n'),
      truncationChars: this.stub.contextTruncationChars(),
    });
    let context = medical && !medical.retrieval ? null :
      await this.stub.retrieveContext(question, opts.nResults, contextCharCeiling, medical ? undefined : opts.pinnedSlide);
    // Issue #246 (AC5, rev-4 critic): this query suspended during retrieval —
    // a swap or stop may have begun meanwhile. Re-check before enqueueing so
    // pre-pause work never reaches the backend.
    this.assertGenerationAlive(generation);
    this.assertQueriesAllowed();
    // PRR-007 (PR review): a budget that dropped EVERY row must fall back to
    // the bare question exactly like the no-retrieval path — assembling the
    // grounded instruction with an empty context block would tell the model
    // to answer from context that is not present.
    let quizPrompt = '';
    const groundedQuestion = (short: boolean): string =>
      context === null || context.texts.length === 0
        ? question
        : `${GROUNDED_INSTRUCTION}\n\n${context.texts
            .map((text, index) => `[${index + 1}] ${text}`)
            .join('\n\n')}\n\n\nQuestion: ${question}${short ? SHORT_SUFFIX : quizPrompt}`;
    const run = this.queue.then(async () => {
      // Late-enrollment check (issue #246 AC5): a query that was suspended
      // BEFORE the gpu-test drain captured the queue tail can still reach
      // here while the resident is unloaded — it must fail retryable, never
      // touch a disposed backend.
      this.assertGenerationAlive(generation);
      this.assertQueriesAllowed();
      if (medical) this.medicalPath(medical.session);
      else this.assertLocalChatAvailable();
      const entry = await this.ensureResident(profile, modelPath, !!medical);
      if (medical) {
        this.medicalPath(medical.session);
        if (entry.backend.pilot !== 'quality') throw new ModelNotConfiguredError('Medical training requires MedGemma.');
      }
      entry.inFlight += 1;
      try {
        // settings-wiring-honesty: explicit rag_max_tokens/rag_temperature
        // (read at query start, above) are passed only when set so the
        // profile defaults apply otherwise.
        // One-cap rule: seed the SAME capped history the reservation charged
        // (historyToChatHistory's filter+cap on it is an identity; the
        // turn-cap slice still applies inside).
        const quiz = entry.backend.pilot === 'quality' && !opts.pinnedSlide &&
          !seededTurns.length && letterQuiz(question);
        if (quiz) quizPrompt = ' If the passages do not establish a choice, reply NOT FOUND.';
        const short = !quiz && lookup && entry.backend.pilot !== undefined && context !== null;
        // Revocation is synchronous, even when disposal waits behind this generation.
        const cancellationEvent = medical
          ? { isSet: () => this.medicalSession !== medical.session || !!opts.cancellationEvent?.isSet() }
          : opts.cancellationEvent;
        const stream = medical && opts.streamCallback
          ? (token: string) => { if (!cancellationEvent?.isSet()) opts.streamCallback?.(token); }
          : opts.streamCallback;
        const abstain = (cancelled = cancellationEvent?.isSet() ?? false): EngineQueryResult => {
          const answer = cancelled ? '' : 'NOT FOUND';
          if (!cancelled) opts.streamCallback?.(answer);
          return { answer, sources: [], cited: [], context_length: 0, grounding: 'general',
            learn: [], inference_time: (Date.now() - started) / 1000, ...(cancelled ? { cancelled } : {}) };
        };
        if (quiz && context && !context.texts.length) return abstain();
        if (short && (!context?.floorActive || context.cited.length !== context.texts.length)) return abstain();
        const noEvidence = new Error('No passage fits the answer budget.');
        const result = await entry.backend.generate(groundedQuestion(short), {
          trimEvidence: (keepOne) => {
            if (!context || context.texts.length <= (keepOne ? 1 : 0)) return undefined;
            context = context.withoutLastRow();
            if ((short || quiz) && !context.texts.length) throw noEvidence;
            return groundedQuestion(short);
          },
          history: cappedHistory,
          ...(medical ? { medical: true } : {}),
          // A citation cannot be validated until the short answer is complete.
          streamCallback: short || quiz ? undefined : stream,
          ...(quiz ? context?.texts.length ? { maxTokens: 16 } : { letterOnly: true, maxTokens: 4 } : {}),
          ...(quiz || short ? { temperature: 0 } : {}),
          cancellationEvent,
          ...(short ? { maxTokens: 64 } : {}),
          ...(overrides.maxTokens !== undefined ? { maxTokens: overrides.maxTokens } : {}),
          // Issue #223 AC4: per-call budget reaches the real sampler when no
          // settings override exists (absent-shape preserved — the key stays
          // absent when neither source sets it).
          ...(overrides.maxTokens === undefined && opts.maxTokens !== undefined
            ? { maxTokens: opts.maxTokens }
            : {}),
          ...(overrides.temperature !== undefined ? { temperature: overrides.temperature } : {}),
        }).catch(error => {
          if (error === noEvidence) return null;
          throw error;
        });
        if (medical && cancellationEvent?.isSet()) return abstain(true);
        if (!result) return abstain();
        if (quiz) {
          if (result.cancelled) return abstain(true);
          if (!/^[ABCD]$/.test(result.answer)) return abstain();
          opts.streamCallback?.(result.answer);
        }
        if (short && context) {
          if (result.cancelled) return abstain(true);
          const refs = checkedLookup(result.answer, context.cited.length);
          if (!refs) return abstain();
          // Reindex against the compact citation array returned on the wire.
          const cited = context.cited;
          context.cited = refs.map(n => cited[n - 1]!);
          context.sources = [...new Set(context.cited.map(row => row.source ?? ''))];
          result.answer = result.answer.replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (_, list: string) =>
            '[' + list.split(',').map(n => refs.indexOf(Number(n)) + 1).join(', ') + ']');
          opts.streamCallback?.(result.answer);
        }
        // #364 (E10): dual-report the chars-class estimate AND the real
        // evaluated prompt-token count (sequence tokenMeter delta, template
        // tokens included; null when the backend exposes none). The meter
        // remains diagnostic. The preflight uses the wrapper tokenizer.
        // NUMBERS ONLY — the
        // record never carries prompt text.
        const budgetChannels =
          SYSTEM_PROMPT + GROUNDED_INSTRUCTION + question + (short ? SHORT_SUFFIX : quizPrompt) + seededTurns.map((turn) => turn.content).join('\n');
        console.info('[RAG] token-budget', {
          profile,
          estimatedPromptTokens: estimateTokens(budgetChannels),
          promptChars: budgetChannels.length,
          realPromptTokens: entry.backend.realPromptTokenCount?.() ?? null,
        });
        const out: EngineQueryResult = {
          answer: result.answer,
          sources: context?.sources ?? [],
          context_length: context?.contextLength ?? 0,
          inference_time: (Date.now() - started) / 1000,
        };
        if (result.cancelled) out.cancelled = true;
        // Eligibility belongs to this request, including qualified hybrid fallback.
        out.grounding =
          !result.cancelled &&
          context !== null &&
          context.cited.length > 0 &&
          context.floorActive
            ? 'grounded'
            : 'general';
        // C4 (issue #71): cited chunks ride the internal result so the
        // server serializes pack-attributed citations (internal only).
        if (context !== null) out.cited = context.cited;
        // D6 (issue #82): learn rows from the attached assembler when real
        // retrieval produced cited chunks (null assembler result → omitted).
        // C5: the grounding value rides along so "general" suppresses to [].
        if (!result.cancelled && context !== null && context.cited.length > 0 && this.learnAssembler !== null) {
          const learn = this.learnAssembler(context.cited, out.grounding);
          if (learn !== null) out.learn = learn;
        }
        return out;
      } finally {
        entry.inFlight -= 1;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * universal-provider-settings-overhaul (AC5/AC6/AC13): generation through
   * the configured external endpoint. Retrieval is the SAME local pipeline
   * (skipped only for opt-in Direct chat, external.grounded=false); the
   * external generator builds its own message list, so the local llama.cpp
   * prompt above is untouched. Runs inside the engine queue (and the host's
   * generation mutex), so cancellation and timeouts always release it.
   */
  private async queryExternal(question: string, opts: EngineQueryOptions): Promise<EngineQueryResult> {
    const started = Date.now();
    const grounded = this.external.grounded();
    const context = grounded ? await this.stub.retrieveContext(question, opts.nResults, undefined, opts.pinnedSlide) : null;
    const run = this.queue.then(async () => {
      const overrides = this.stub.generationOverrides();
      const result = await generateExternal({
        config: this.external.endpoint(),
        question,
        contextTexts: context?.texts ?? null,
        history: opts.history,
        ...(overrides.maxTokens !== undefined ? { maxTokens: overrides.maxTokens } : {}),
        // Issue #223 AC4: same per-call fallback on the external path
        // (settings override wins; absent-shape preserved).
        ...(overrides.maxTokens === undefined && opts.maxTokens !== undefined
          ? { maxTokens: opts.maxTokens }
          : {}),
        ...(overrides.temperature !== undefined ? { temperature: overrides.temperature } : {}),
        streamCallback: opts.streamCallback,
        cancellationEvent: opts.cancellationEvent,
        airgap: this.external.airgap(),
        lookup: this.external.lookup,
        // Issue #351: call-time read of the committed settings (defaults when unset).
        firstByteTimeoutMs: this.external.firstByteTimeoutValueMs(),
        idleTimeoutMs: this.external.idleTimeoutValueMs(),
      });
      const out: EngineQueryResult = {
        answer: result.answer,
        sources: context?.sources ?? [],
        context_length: context?.contextLength ?? 0,
        inference_time: (Date.now() - started) / 1000,
      };
      if (result.cancelled) out.cancelled = true;
      // Same grounded/general rule as the local path (C5, issue #72).
      out.grounding =
        !result.cancelled && context !== null && context.cited.length > 0 && context.floorActive ? 'grounded' : 'general';
      if (context !== null) out.cited = context.cited;
      if (!result.cancelled && context !== null && context.cited.length > 0 && this.learnAssembler !== null) {
        const learn = this.learnAssembler(context.cited, out.grounding);
        if (learn !== null) out.learn = learn;
      }
      return out;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** universal-provider-settings-overhaul: non-secret external.* snapshot (external.json). */
  externalSnapshot(): Record<string, unknown> {
    return { ...this.external.snapshot() };
  }

  /**
   * universal-provider-settings-overhaul: POST /settings/external/test. Lists
   * the draft endpoint's models and checks the chosen model. Key selection: a
   * key in the body (never persisted) is used for this probe; otherwise the
   * stored key ONLY when the draft URL's origin equals the key's bound origin;
   * otherwise no key is sent. Persists nothing.
   *
   * PR #142 review F-002: the whole test runs under one aggregate deadline
   * (listExternalModels), and `opts.signal` (the route aborts it when the
   * client disconnects) aborts the upstream request.
   */
  async probeExternal(
    body: Record<string, unknown>,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ ok: boolean; kind?: string; message: string; models: string[] }> {
    const protocol = body.protocol === 'anthropic' ? 'anthropic' : body.protocol === 'openai' ? 'openai' : null;
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    const model = typeof body.model === 'string' ? body.model.trim() : '';
    const draftKey = typeof body.apiKey === 'string' ? body.apiKey : '';
    if (protocol === null) return { ok: false, kind: 'other', message: "protocol: expected 'openai' or 'anthropic'", models: [] };
    // The draft key is refused (never echoed) when it cannot travel in a header.
    if (!isHeaderSafeValue(draftKey)) return { ok: false, kind: 'other', message: `apiKey: ${UNSENDABLE_KEY_MESSAGE}`, models: [] };
    const verdict = validateEndpointUrl(baseUrl, { airgap: this.external.airgap() });
    if (!verdict.ok) return { ok: false, kind: 'other', message: verdict.message, models: [] };
    const apiKey = draftKey !== '' ? draftKey : this.external.keyFor(baseUrl);
    let models: string[];
    try {
      models = await listExternalModels({
        config: { protocol, baseUrl, model, apiKey },
        airgap: this.external.airgap(),
        lookup: this.external.lookup,
        ...(this.external.probeTimeoutMs !== undefined ? { totalTimeoutMs: this.external.probeTimeoutMs } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      if (err instanceof RequestCancelledError) {
        return { ok: false, kind: 'other', message: 'The connection test was cancelled.', models: [] };
      }
      if (err instanceof ExternalProviderError) {
        return { ok: false, kind: err.kind, message: scrubSecrets(err.message, apiKey), models: [] };
      }
      return { ok: false, kind: 'other', message: scrubSecrets(err instanceof Error ? err.message : String(err), apiKey), models: [] };
    }
    if (model !== '' && !models.includes(model)) {
      return {
        ok: false,
        kind: 'model',
        message: `Unknown model "${model}": ${originOf(baseUrl)} does not list it. Pick a model from the endpoint's list in Settings → Model & connection.`,
        models,
      };
    }
    return {
      ok: true,
      message: model === '' ? `Connected: ${models.length} model${models.length === 1 ? '' : 's'} available. Choose one.` : `Connected: ${model} is available.`,
      models,
    };
  }

  /** Test telemetry: how many backend constructions have completed. */
  getLoadCount(): number {
    return this.loads;
  }

  async getStats(): Promise<StatsShape> {
    const profile = this.effectiveProfile();
    const stubStats = await this.stub.getStats();
    // issue #169: attachDocumentSurface stores the surface HERE (not on the
    // internal stub), so the counts must come from this.documents — the same
    // source every sibling document method below reads. One listDocuments()
    // call derives both counts so a concurrent ingest cannot skew them.
    // issue #191: capture the attachment ONCE before the await so counts and
    // embedding_model in one payload always describe the same surface — a
    // detach/attach landing in the await window can no longer mix states.
    const docs = this.documents;
    const listed = docs !== null ? await docs.listDocuments() : null;
    // issue #198: BOTH model fields are read off the SAME captured `docs`, never
    // re-read from this.documents, so the two cannot describe different
    // surfaces — the capture-once property above extended to the new field.
    const configured = docs !== null ? docs.embedderModelId : stubStats.embedding_model;
    const vectorsModel = docs !== null ? docs.vectorsEmbeddingModelId : '';
    return {
      ...stubStats,
      ...(listed !== null
        ? {
            document_count: listed.total,
            chunk_count: listed.documents.reduce((acc, doc) => acc + doc.chunk_count, 0),
          }
        : {}),
      // B6 (issue #64): when a store surface is attached, the real embedder id
      // replaces the stub value.
      //
      // issue #198 CHANGES WHICH ID IS REPORTED HERE. It used to be the
      // configured embedder's id; it is now the model that built the stored
      // VECTORS, read from meta.embedding_model_id. They differ after a
      // prebuilt-index pack is installed into an empty store, where reporting
      // the configured id attributes the vectors to the wrong embedding space.
      // The old comment claimed this value was "also what
      // meta.embedding_model_id records" — true only while the two agree, which
      // is exactly the assumption this issue exists to remove.
      //
      // The '' fallback keeps a store with no written vectors (and a detached or
      // test surface) reporting the configured id rather than an empty string.
      embedding_model: vectorsModel.length > 0 ? vectorsModel : configured,
      configured_embedding_model: configured,
      llm_backend: this.external.active()
        ? this.external.describe()
        : `llama.cpp (node-llama-cpp) profile=${profile} model=${this.resident?.profile === profile && !this.resident.medical && this.resident.backend.pilot ? PILOT_PROFILES[this.resident.backend.pilot].label : path.basename(this.modelPathFor(profile))}`,
    };
  }

  beginSettingsRequest() { return this.external.beginRequest(); }

  applySettingsPatch(patch: Record<string, unknown>, context?: { auditBatch?: NonNullable<ReturnType<ExternalProviderState['beginRequest']>> | null }): { ok: true } | { ok: false; status: 400 | 422; detail: string; errors?: string[] } {
    const inferenceSubset: Record<string, unknown> = {};
    const externalSubset: Record<string, unknown> = {};
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (key.startsWith('inference.')) inferenceSubset[key] = value;
      else if (key.startsWith('external.')) externalSubset[key] = value;
      else rest[key] = value;
    }
    // universal-provider-settings-overhaul: every external.* key (incl. the
    // URL policy and airgap) is validated BEFORE anything commits; the
    // SecretStore write happens only on the commit path below.
    const externalErrors = Object.keys(externalSubset).length > 0 ? this.external.validate(externalSubset) : [];
    const errors: string[] = [];
    let profile: ProfileSetting | undefined;
    let thresholdGb: number | undefined;
    let threads: number | undefined;
    let vulkan: GpuSelection | undefined;
    for (const [key, value] of Object.entries(inferenceSubset)) {
      switch (key) {
        case 'inference.profile':
          if (value !== 'quality' && value !== 'fast' && value !== 'auto') {
            errors.push(`${key}: expected 'quality', 'fast', or 'auto'`);
          } else {
            profile = value;
          }
          break;
        case 'inference.profileThresholdGb':
          if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
            errors.push(`${key}: expected a positive number`);
          } else {
            thresholdGb = value;
          }
          break;
        case 'inference.threads':
          if (
            typeof value !== 'number' ||
            !Number.isInteger(value) ||
            value < INFERENCE_THREADS_MIN ||
            value > INFERENCE_THREADS_MAX
          ) {
            errors.push(`${key}: expected an integer between ${INFERENCE_THREADS_MIN} and ${INFERENCE_THREADS_MAX}`);
          } else {
            threads = value;
          }
          break;
        case 'inference.vulkan':
          // issue #155: widened from a bare boolean so "let the probe decide"
          // is expressible. 'yes' and 1 stay invalid - a coerced truthy is not
          // a selection.
          if (value !== 'auto' && typeof value !== 'boolean') {
            errors.push(`${key}: expected 'auto', true or false`);
          } else {
            vulkan = value;
          }
          break;
        default:
          errors.push(`${key}: unknown inference setting`);
          break;
      }
    }
    if (errors.length > 0) {
      return { ok: false, status: 422, detail: 'Invalid inference settings', errors: [...errors, ...externalErrors] };
    }
    if (externalErrors.length > 0) {
      return { ok: false, status: 422, detail: 'Invalid external model settings', errors: externalErrors };
    }
    if (Object.keys(rest).length > 0) {
      const stubResult = this.stub.applySettingsPatch(rest);
      if (!stubResult.ok) return stubResult;
    }
    // Commit (all values validated above).
    for (const key of Object.keys(inferenceSubset)) {
      switch (key) {
        case 'inference.profile':
          this.profileSetting = profile as ProfileSetting;
          this.stickyAuto = null;
          break;
        case 'inference.profileThresholdGb':
          this.thresholdGb = thresholdGb as number;
          this.stickyAuto = null;
          break;
        case 'inference.threads':
          this.threadsSetting = threads;
          break;
        case 'inference.vulkan':
          this.vulkanSetting = vulkan;
          break;
        default:
          break;
      }
    }
    if (Object.keys(externalSubset).length > 0) {
      const wasActive = this.external.active();
      this.external.commit(externalSubset, context?.auditBatch);
      // Switching to an external endpoint releases a resident local GGUF
      // (deferred behind any in-flight local generation). Issue #246 (rev-2
      // critic): call dispose() DIRECTLY — it captures the queue tail before
      // this reassignment, so the chained disposal can never await a queue
      // that contains itself (the old `.then(() => this.dispose())` shape
      // self-deadlocked once dispose learned to drain).
      if (!wasActive && this.external.active()) {
        const release = this.dispose();
        this.queue = release.catch(() => {});
      }
    }
    return { ok: true };
  }

  /**
   * PR #140 review (FB140-001): everything applySettingsPatch / resetSettings
   * can change — the stub's rag_* values and explicit key set, plus the
   * inference.* fields and the sticky AUTO latch an inference.profile /
   * profileThresholdGb patch clears. Resident-model and load state are not
   * settings and are never touched.
   *
   * PR #142 rebase RB-001: also the external.* state — the non-secret values,
   * the session-only key, and the two SecretStore entries — so a failed save
   * that touched external.* (above all external.apiKey) is undone too.
   */
  captureSettingsState(): LlamaSettingsState {
    return {
      stub: this.stub.captureSettingsState(),
      profileSetting: this.profileSetting,
      thresholdGb: this.thresholdGb,
      threadsSetting: this.threadsSetting,
      vulkanSetting: this.vulkanSetting,
      stickyAuto: this.stickyAuto,
      external: this.external.captureState(),
    };
  }

  /**
   * Restore a captureSettingsState() snapshot. Every in-memory value is
   * restored first; the SecretStore entries are then written back where they
   * differ, which THROWS when that write fails (the caller must then not
   * claim that nothing changed — see rollBackUnsavedSettings).
   */
  restoreSettingsState(snapshot: LlamaSettingsState): void {
    this.stub.restoreSettingsState(snapshot.stub);
    this.profileSetting = snapshot.profileSetting;
    this.thresholdGb = snapshot.thresholdGb;
    this.threadsSetting = snapshot.threadsSetting;
    this.vulkanSetting = snapshot.vulkanSetting;
    this.stickyAuto = snapshot.stickyAuto;
    this.external.restoreState(snapshot.external);
  }

  /**
   * settings-wiring-honesty: the reset directive. rag_* keys go to the stub;
   * external.* keys (universal-provider-settings-overhaul) restore their
   * defaults — resetting external.apiKey deletes BOTH secret entries (the key
   * and its bound origin). All-or-nothing: an unknown key commits nothing.
   */
  resetSettings(keys: unknown, context?: { auditBatch?: NonNullable<ReturnType<ExternalProviderState['beginRequest']>> | null }): { ok: true } | { ok: false; status: 400 | 422; detail: string; errors?: string[] } {
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) return this.stub.resetSettings(keys);
    const externalKeys = (keys as string[]).filter((key) => key.startsWith('external.'));
    const ragKeys = (keys as string[]).filter((key) => !key.startsWith('external.'));
    const known: readonly string[] = EXTERNAL_SETTING_KEYS;
    const unknown = externalKeys.filter((key) => !known.includes(key));
    if (unknown.length > 0) {
      return {
        ok: false,
        status: 422,
        detail: 'Request validation failed',
        errors: unknown.map((key) => `reset: ${key}: unknown setting`),
      };
    }
    if (ragKeys.length > 0 || externalKeys.length === 0) {
      const ragResult = this.stub.resetSettings(ragKeys);
      if (!ragResult.ok) return ragResult;
    }
    if (externalKeys.length > 0) this.external.reset(externalKeys, context?.auditBatch);
    return { ok: true };
  }

  responseSettings(): Record<string, unknown> {
    const settings: Record<string, unknown> = {
      // Effective generation values follow the profile the NEXT query uses
      // (effectiveProfile() may advance the sticky AUTO latch exactly as
      // modelStatus() does — see the PRR-240 note there).
      ...this.stub.responseSettings(this.activeGeneration()),
      'inference.profile': this.profileSetting,
      'inference.profileThresholdGb': this.thresholdGb,
      'inference.threads': this.effectiveThreads(),
      // issue #155: the operator's selection is what the setting round-trips
      // (so a saved 'auto' stays 'auto'); the resolved backend and the reason
      // ride on /status/models.
      'inference.vulkan': this.vulkanSetting ?? 'auto',
      // universal-provider-settings-overhaul: external.* (never the key).
      ...this.external.responseFields(),
    };
    // PRR-005 (PR review): GENERATION_READ_KEYS is engine-wide, but when an
    // external provider is active every grounded query runs queryExternal(),
    // which retrieves with NO char ceiling — so the honest report re-adds
    // rag_context_truncation to not_applied for exactly that configuration
    // (mirrors the stub-mode carve-out in engine.ts's readers set).
    if (this.external.active()) {
      const notApplied = settings.not_applied;
      if (Array.isArray(notApplied) && !notApplied.includes('rag_context_truncation')) {
        settings.not_applied = [...notApplied, 'rag_context_truncation'];
      }
    }
    return settings;
  }

  async search(query: string, nResults?: number): Promise<Array<{ text: string; source: string; similarity: number }>> {
    return this.stub.search(query, nResults);
  }

  /**
   * B6 (issue #64): the host attaches the store-backed document surface after
   * it opens the store. While no surface is attached, document methods keep
   * the stub's honest not-implemented behavior (the B3 conformance mode).
   */
  attachDocumentSurface(surface: DocumentSurface | null): void {
    this.documents = surface;
  }

  /**
   * B7 (issue #65): the host attaches the store-backed hybrid retrieval
   * surface after it opens the store (forwarded to the stub that owns the
   * retrieval seam). While null, search()/query() keep the stub's
   * deterministic detached behavior (the B3 conformance mode).
   */
  attachRetrievalSurface(surface: RetrievalSurface | null): void {
    this.stub.attachRetrievalSurface(surface);
  }

  /**
   * D6 (issue #82): the learn assembler is held by the llama engine itself
   * and consulted in query() when real retrieval produced cited chunks —
   * the same retrieveContext() seam the stub's own query() path uses.
   */
  attachLearnAssembler(assembler: LearnAssembler | null): void {
    this.learnAssembler = assembler;
  }

  private learnAssembler: LearnAssembler | null = null;

  /**
   * C3 (issue #70): the host attaches the store-backed pack lifecycle after
   * it opens the store (the same optional-attach pattern as the document
   * surface). Held so the API layer reaches the lifecycle through the engine,
   * exactly like documents/retrieval — never through host prototypes (the b3
   * duck-type pin reserves those for start/stop).
   */
  attachPackManager(manager: PackManager | null): void {
    this.packManager = manager;
  }

  /** The attached pack lifecycle (null until the host start path attaches). */
  get attachedPackManager(): PackManager | null {
    return this.packManager;
  }

  private packManager: PackManager | null = null;

  private documents: DocumentSurface | null = null;

  async listDocuments(): Promise<{ documents: Array<{ id: string; chunk_count: number }>; total: number }> {
    return this.documents !== null ? this.documents.listDocuments() : this.stub.listDocuments();
  }

  async clearDocuments(): Promise<void> {
    if (this.documents !== null) return this.documents.clearDocuments();
    return this.stub.clearDocuments();
  }

  async ingestDirectory(directory: string): Promise<IngestResult> {
    return this.documents !== null ? this.documents.ingestDirectory(directory) : this.stub.ingestDirectory(directory);
  }

  async ingestFile(input?: IngestFileInput): Promise<IngestResult> {
    return this.documents !== null ? this.documents.ingestFile(input) : this.stub.ingestFile(input);
  }

  async ingestBatch(inputs?: IngestFileInput[]): Promise<BatchIngestResult> {
    return this.documents !== null ? this.documents.ingestBatch(inputs) : this.stub.ingestBatch(inputs);
  }
}
