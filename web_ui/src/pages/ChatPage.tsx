/**
 * Chat page component - primary user interface for document Q&A.
 * Displays messages, renders markdown, and supports streaming responses.
 */

import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import type { ChatMessage, TrainingTarget, CitationRef } from '../types/chat';
import type { SearchResult } from '../types/search';
import type { ModelStatus } from '../lib/api/types';
import { ChatMessageList } from '../components/ChatMessageList';
import { ChatInput } from '../components/ChatInput';
import { StreamingIndicator } from '../components/StreamingIndicator';
import { ModelBlockedOverlay } from '../components/ModelBlockedOverlay';
import { IsolationBanner } from '../components/IsolationBanner';
import { RetrievalHealthNotice } from '../components/RetrievalHealthNotice';
import { PinnedSlideContext, pinnedSlideLabel, type PinnedSlide } from '../components/PinnedSlideContext';
import { useInferenceMode } from '../lib/inference';
import { InferenceModeToggle } from '../components/InferenceModeToggle';
import { registerClearHandler } from '../lib/session/session-clear';
import { TokenStreamManager } from '../lib/streaming';
import { desktopFirstByteBudgetMs, isValidExternalTimeoutValue, DEFAULT_FIRST_BYTE_TIMEOUT_MS } from '../lib/api/streaming';
import { RAGOrchestrator } from '../lib/rag/rag-orchestrator';
import { buildDesktopHistorySnapshot, buildHistorySnapshot } from '../lib/chat/history-snapshot';
import { getLLMService } from '../lib/llm/llm-factory';
import { createExternalLLMService, isExternalActive, loadExternalConfig } from '../lib/llm/external-provider';
import {
  EXTERNAL_GROUNDED_INSTRUCTION,
  EXTERNAL_GROUNDED_QUESTION_LABEL,
  EXTERNAL_SYSTEM_PROMPT,
} from '../lib/llm/external-prompts';
import { ensureReadinessGateChecked, getReadinessResultSnapshot, resetReadinessCache } from '../lib/llm/readiness-gate';
import { READINESS_IN_FLIGHT_EVENT, type ReadinessInFlightDetail } from '../lib/llm/readiness-events';
import { WEBLLM_DEFAULT_MODEL_ID } from '../lib/llm/model-constants';
import { LLM_MODEL_DIR } from '../lib/models/model-manifest';
import { citationsToRefs } from '../lib/api/citations';
import type { Citation } from '../lib/api/types';
import { presetOptions } from '../lib/rag/rag-presets';
import { classifyTopic } from '../lib/rag/safety-classifier';
import { SAFETY_REFUSAL_TEXT } from '../lib/rag/safety-notice';
import { downloadConversation } from '../lib/export/conversation-export';
import { messagesForRegenerate } from '../lib/chat/message-ops';
import { sequenceConversationSave } from '../lib/chat/save-sequencer';
import type { ConversationSaveScope, SaveConversation } from '../hooks/useConversations';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { NEW_DRAFT_SENTINEL } from '../lib/chat/draft-store';
import { fetchModelStatus, isElectron, modelsAbsentForRealEngine, useDesktopSession } from '../lib/desktop-session';
import { notifyDesktopModelsChanged } from '../lib/desktop-models-events';
import { DesktopModelBlockedOverlay } from '../components/DesktopModelBlockedOverlay';
import { useInertFallback } from '../components/inertFallback';
import { Button, Icon, PageHeader, StatusPill } from '../ui';
import { ModelChip } from '../components/ModelChip';
import { describeChatModel, routesToDesktopBackend } from '../lib/chat/model-chip';
import { MODEL_CONNECTION_SECTION_ID } from '../lib/settings-sections';
import { useExternalConfig } from '../lib/llm/use-external-config';
import './chat.css';

function generateId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * #269 (AC5): minimum wall-clock gap between partial-answer checkpoints,
 * measured with Date.now() inside onToken. This is a TOKEN-driven throttle,
 * never a free-running timer — a checkpoint only ever fires when a token
 * actually arrives, so it can never race a terminal save on its own.
 */
export const CHECKPOINT_INTERVAL_MS = 2000;

/**
 * #269 (R2''/R3): sequencer key for a first-turn save whose owning
 * conversation id does not exist yet. The stream adopts the real id only
 * after the awaited create resolves, so no later save for that stream can be
 * issued ahead of the create (they chain on the created id afterwards).
 */
const NEW_CONVERSATION_RESERVED_KEY = '\u0000new';

async function saveForTurn(
  scope: ConversationSaveScope,
  owner: string | undefined,
  save: () => void | Promise<void>,
): Promise<void> {
  // Admitting a real save immediately orders it with deletes. Waiting in a
  // second queue here can let a delete in the new view overtake this owner's
  // terminal save. Standalone callers still need the per-owner sequencer.
  if (scope.mutationsAreSequenced) {
    await save();
  } else {
    await sequenceConversationSave(owner ?? NEW_CONVERSATION_RESERVED_KEY, save);
  }
}

/**
 * #269 (R3): the single terminalization protocol's reason. Drives whether the
 * finalized partial is persisted (switch / stop / engine-switch / unmount
 * persist; the clear paths discard — their views are emptied by the caller)
 * and whether the live view is replaced with the finalized thread.
 */
type TerminalReason =
  | 'switch'
  | 'stop'
  | 'engine-switch'
  | 'unmount'
  | 'session-clear'
  | 'messages-cleared'
  | 'clear-chat';

function shouldSavePartial(reason: TerminalReason): boolean {
  return reason === 'switch' || reason === 'stop' || reason === 'engine-switch' || reason === 'unmount';
}

function finalizePartial(thread: ChatMessage[], assistantId: string, reason: TerminalReason): ChatMessage[] {
  return thread.map((msg) => {
    if (msg.id !== assistantId) return msg;
    const { isStreaming: _streaming, interrupted: _interrupted, ...rest } = msg;
    return reason === 'stop' ? { ...rest, stopped: true } : { ...rest, interrupted: true };
  });
}

/**
 * D7 (issue #83): the injected pinned-slide text — a header line with the
 * "Section > Title" label (always contains the slide title) plus the resolved
 * on-screen text when the slide doc resolved in the store. Budgeted by the
 * orchestrator's computeReservedTokens like history is.
 */
export function composePinnedContext(pinned: PinnedSlide): string {
  const header = `Pinned training slide: ${pinnedSlideLabel(pinned)}`;
  const text = pinned.text?.trim();
  return text ? `${header}\n${text}` : header;
}

export interface ChatPageProps {
  messages: ChatMessage[];
  onMessagesChange: React.Dispatch<React.SetStateAction<ChatMessage[]>>;
  onSaveConversation: SaveConversation;
  captureConversationSaveScope?: () => ConversationSaveScope;
  isSelectingConversation?: boolean;
  /** The active conversation id (lifted state from useConversations). */
  currentConversationId: string | undefined;
  /** Set the active conversation id (also updates the ref mirror). Exposed so
   *  a send-time-created conversation becomes the owning + active id. */
  setCurrentConversationId: (id: string | undefined) => void;
  onNewChat: () => void;
  /** Navigate to the Settings page (wired from App). Used by the model-block
   *  overlay's "Open Settings" button and the Ctrl+, shortcut. The optional
   *  section id (settings-wiring-honesty) scrolls Settings to that section and
   *  focuses its heading, e.g. 'model-connection' for the overlay's
   *  local-server/cloud model action. */
  onOpenSettings: (section?: string) => void;
  /** U4: navigate to the Documents page (zero-doc empty-state CTA). */
  onNavigateToDocuments?: () => void;
  /** D6 (issue #82): navigate into the embedded training player, targeting a
   *  slide ("Open in training" deep link from the Learn panel). */
  onOpenTraining?: (target: TrainingTarget) => void;
  /** D7 (issue #83): the slide currently pinned from the training player, or
   *  null/undefined when no pin is active (never set, dismissed, or cleared). */
  pinnedSlide?: PinnedSlide | null;
  /** D7 (issue #83): clears the pin (App nulls its state). Same for live and
   *  stale pins. */
  onDismissPinnedSlide?: () => void;
}

export function ChatPage(props: ChatPageProps) {
  return <ChatPageInner {...props} />;
}

/**
 * C7 (issue #74): citations for a finished answer, from whichever surface
 * produced it. Electron/SSE answers carry the contract's pack-attributed
 * `citations` (mapped through the citationsToRefs choke point so pack
 * provenance cannot be silently dropped); browser-RAG answers carry retrieval
 * `chunks` (mapped explicitly so the retrieval-only `score` field is not
 * persisted into the message / Dexie, PRR-008). Browser-RAG chunks DO carry
 * pack provenance when they come from a knowledge pack (pack-ingest stamps
 * packId AND packVersion on every pack-doc chunk, and the fused results
 * forward both) — the mapping carries them through so the aggregate
 * pack-provenance chip renders identically on both surfaces (PRR-001 fix,
 * PR #263 review round).
 */
function citationsFromDone(data: {
  citations?: Citation[];
  chunks?: SearchResult[];
}): CitationRef[] | undefined {
  if (data.citations !== undefined) {
    return data.citations.length > 0 ? citationsToRefs(data.citations) : [];
  }
  return data.chunks?.map((c) => ({
    docId: c.docId,
    chunkIndex: c.chunkIndex,
    source: c.source,
    page: c.page,
    text: c.text,
    ...(c.packId !== undefined ? { packId: c.packId } : {}),
    ...(c.packVersion !== undefined ? { packVersion: c.packVersion } : {}),
  }));
}

/**
 * Storage tag for a persisted conversation (PR #138 review hygiene): api turns
 * ride the server surface; browser-local turns the browser surface. Extracted
 * from six identical inline ternaries so the mode→surface mapping has exactly
 * one definition.
 */
function conversationStorageTag(mode: ReturnType<typeof useInferenceMode>['mode']): 'server' | 'wllama' {
  return mode === 'api' ? 'server' : 'wllama';
}

function ChatPageInner({ messages: messagesProp, onMessagesChange, onSaveConversation, captureConversationSaveScope, isSelectingConversation = false, currentConversationId, setCurrentConversationId, onNewChat, onOpenSettings, onNavigateToDocuments, onOpenTraining, pinnedSlide, onDismissPinnedSlide }: ChatPageProps) {
  const { mode, browserEngine, ragPreset, isModelReady, isServerConnected, modelLoadingProgress, setModelLoadingProgress } = useInferenceMode();
  // B9 (issue #67): desktop session drives the SSE endpoint/auth and the
  // first-run model gate. Both are inert outside Electron (session null,
  // predicate false).
  const { session: desktopSession, models: desktopModels } = useDesktopSession();
  // Issue #351: the desktop chat first-byte budget follows the backend's
  // effective external.firstByteTimeoutMs (a raised limit must not be clipped
  // at the renderer). Refreshed from the send flow's OWN GET /settings
  // response (F-012 reads the backend settings exactly once per send — a
  // separate mount-time read broke that pin, so the earlier mount effect was
  // removed). Failed-read contract (Phase-4.5 round 2): a failed or key-less
  // read keeps the LAST SUCCESSFULLY-read budget (the last true reading of
  // the backend's effective limit; floor-clipping it on a transient read
  // failure would re-create the #350-era clipping bug) — with no successful
  // read yet, the 600000 floor (desktopFirstByteBudgetMs). Only the ACTIVE
  // send publishes (identity-gated sink): a stopped/superseded send's late
  // response never seeds the state.
  const [externalFirstByteTimeoutMs, setExternalFirstByteTimeoutMs] = useState<number | undefined>(undefined);
  // Mirror of the last SUCCESSFULLY-read budget (the sink's read source for the
  // failed/key-less contract — a ref so the callback stays referentially
  // stable and never reads stale closure state; Phase-4.5 r3 F-1).
  const externalFirstByteTimeoutRef = useRef<number | undefined>(undefined);
  const syncExternalFirstByteTimeout = useCallback((settings: unknown): number | undefined => {
    const raw = (settings as Record<string, unknown> | null)?.['external.firstByteTimeoutMs'];
    if (isValidExternalTimeoutValue(raw)) {
      externalFirstByteTimeoutRef.current = raw;
      setExternalFirstByteTimeoutMs(raw);
      return raw;
    }
    // Failed/key-less/invalid response: keep the LAST SUCCESSFUL reading —
    // floor-clipping it (or resetting to the floor) on a transient bad read
    // would re-create the #350-era clipping bug this feature exists to fix.
    return externalFirstByteTimeoutRef.current;
  }, []);
  // universal-provider-settings-overhaul: an enabled external endpoint
  // replaces the GENERATOR (retrieval stays local). Desktop app: the backend
  // generates through it and reports engine 'external' — chat then always
  // routes to the backend, the only place that holds the key and may reach
  // the endpoint (renderer CSP unchanged). Browser app: the renderer's own
  // generators (never inside Electron).
  const desktopExternal = desktopSession !== null && desktopModels?.engine === 'external';
  // Live view of the stored config (re-renders on save / other-tab change). Send-time
  // routing in runGeneration still reads loadExternalConfig() at the moment of sending.
  const externalConfigLive = useExternalConfig();
  const browserExternal = !isElectron() && mode === 'browser-local' && isExternalActive(externalConfigLive);
  // AC8: engine 'external' never gates on absent local GGUFs.
  const desktopModelBlocked = modelsAbsentForRealEngine(desktopModels);
  const messages = messagesProp;
  const setMessages = onMessagesChange;
  const [isLoading, setIsLoading] = useState(false);
  const [isSettlingStoppedCreate, setIsSettlingStoppedCreate] = useState(false);
  // PRE-2: true once the in-flight turn was cancelled (Stop / clear / switch); reset when
  // the next turn starts. Lets the message list announce "Response stopped", not "complete".
  const [turnStopped, setTurnStopped] = useState(false);
  // #133: the desktop backend's resident-model load state (polled while a
  // load is in flight) — drives the "chat disabled while the model loads"
  // banner. Null = unknown/not applicable (browser mode, or the backend
  // predates the field) and never blocks input.
  const [modelLoad, setModelLoad] = useState<ModelStatus['resident'] | null>(null);
  const [modelLoadNow, setModelLoadNow] = useState(() => Date.now());

  // #133 (round 4): chat is DISABLED while the desktop backend reports a
  // resident-model load in flight — the honest state, not a time heuristic.
  // Poll /status/models every 2s while eligible (a real engine with models
  // present) so the banner also catches mid-session reloads after a profile
  // switch; a missing `resident` field never gates.
  // F-002 (PR #138 review): BOTH gates ignore an external engine — it never
  // touches the staged local models, so a local load must not disable chat.
  const residentLoad = modelLoad;
  const isModelLoading =
    !desktopExternal && desktopSession !== null && residentLoad?.state === 'loading';
  // Poll only when a load is plausibly in flight: a real local engine with
  // models present. When the models are absent (blocked overlay already
  // explains it), with an external engine (no local load can gate the input),
  // or in browser mode, no poll ever fires — the gate stays inert.
  const modelsAbsent = desktopModels !== null && modelsAbsentForRealEngine(desktopModels);
  const pollEligible =
    !desktopExternal && desktopSession !== null && !modelsAbsent;
  // Read inside the poll effect without re-running it on every snapshot change.
  const desktopModelsRef = useRef(desktopModels);
  desktopModelsRef.current = desktopModels;
  useEffect(() => {
    if (!pollEligible) return;
    let cancelled = false;
    // The resident model swaps lazily (a profile change takes effect on the next query), so
    // App's /status/models snapshot (the sidebar footer chip) goes stale the moment the
    // resident state/profile moves. Announce each transition so App re-reads it and the
    // footer chip keeps naming the same model as this page's header chip.
    // Seeded from App's own snapshot so a swap that happened while Chat was not mounted
    // (or during startup warmup) is announced on the first poll instead of waiting for
    // the next transition.
    const residentKey = (r: ModelStatus['resident'] | undefined): string =>
      r ? `${r.state}|${r.profile ?? ''}` : '';
    // A missing snapshot (App's boot fetch failed) or one without a resident counts as '' so the
    // first successful poll that reports a resident notifies once.
    let lastResident: string = residentKey(desktopModelsRef.current?.resident);
    const poll = (): void => {
      void fetchModelStatus(desktopSession)
        .then((status) => {
          if (cancelled) return;
          setModelLoad(status.resident ?? null);
          const key = residentKey(status.resident);
          if (lastResident !== key) notifyDesktopModelsChanged();
          lastResident = key;
        })
        .catch(() => {
          // Transient poll failure (PRR-204): KEEP the last-known state — a
          // hiccup during a heavy load must not fail the gate open. The next
          // successful poll (2s) corrects; a failure on the very first poll
          // leaves null, which never gates (older backends stay inert).
        });
    };
    poll();
    const id = setInterval(poll, 2_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [pollEligible, desktopSession]);
  // Elapsed counter for the loading banner (1s tick only while loading).
  useEffect(() => {
    if (!isModelLoading) return undefined;
    const id = setInterval(() => setModelLoadNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [isModelLoading]);

  const [clearConfirmState, setClearConfirmState] = useState<'idle' | 'confirming'>('idle');
  const tokenStreamManagerRef = useRef<TokenStreamManager | null>(null);
  const pendingTurnRef = useRef<((reason: TerminalReason) => void) | null>(null);
  const activeStreamRef = useRef<{
    manager: TokenStreamManager;
    terminalize: (reason: TerminalReason) => void;
  } | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const clearTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Current input draft, mirrored from ChatInput so the Ctrl+Enter shortcut can
  // send it without ChatPage owning the textarea state.
  const draftRef = useRef('');
  // #267 (AC5): the composer textarea, focused by the Ctrl/Cmd+K and '/' shortcuts.
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Mirror of the current messages so async callbacks (onToken) can read the
  // latest array without placing side effects inside a state updater. NOTE
  // (S1): onDone/onError do NOT read this ref — they read the owningMessages
  // snapshot captured at send time, so switching conversations mid-stream
  // cannot overwrite the switched-FROM conversation with the switched-TO
  // conversation's messages.
  const messagesRef = useRef<ChatMessage[]>(messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // D7 (issue #83): the pin is read through a ref at SEND time (same pattern
  // as messagesRef) so runGeneration needs no pinnedSlide dependency and an
  // Explain click always attaches the pin as of the click, never a stale
  // closure from an earlier render.
  const pinnedSlideRef = useRef<PinnedSlide | null | undefined>(pinnedSlide);
  pinnedSlideRef.current = pinnedSlide;

  // #267 (AC8): the composer's draft-store key. The new-conversation
  // sentinel value (NEW_DRAFT_SENTINEL, draft-store) is the same '\u0000new'
  // value the persistence sequencer reserves for the not-yet-created
  // conversation; a first-turn send later adopts the real id and the
  // sentinel's draft travels with it (the migration runs inside the
  // composer's key-switch handler — ChatInput owns it, review round 1).
  const draftKey = currentConversationId ?? NEW_DRAFT_SENTINEL;

  // #267 review r2 (COR-1): the EXPLICIT adoption signal for the composer's
  // sentinel→real-id draft migration. Set — batched with
  // setCurrentConversationId(resolvedOwningId) — exactly when a first turn
  // adopts its real conversation id; ChatInput migrates the sentinel's draft
  // only onto THIS id, never onto an arbitrary key switch away from the
  // sentinel.
  const [adoptedDraftKey, setAdoptedDraftKey] = useState<string | undefined>(undefined);
  // Delta review r2 backstop: the adoption signal is one-shot (ChatInput also
  // tracks consumed adoptions), so when the conversation id drifts away from
  // the adopted key (New chat, selecting another conversation), drop the
  // stale signal so it can never re-arm the migration.
  useEffect(() => {
    if (adoptedDraftKey !== undefined && currentConversationId !== adoptedDraftKey) {
      setAdoptedDraftKey(undefined);
    }
  }, [adoptedDraftKey, currentConversationId]);

  // #267 (AC1/AC2): conversation-scoped recall history, derived from the
  // messages PROP (newest last). Named composerHistory: the bare `history`
  // name collides with the history snapshots used by runGeneration.
  const composerHistory = useMemo(
    () => messages.map((m) => (m.role === 'user' ? m.content : null)).filter((c): c is string => c !== null),
    [messages]
  );

  // S1: cancel any in-flight stream when the active conversation changes (a
  // non-empty→non-empty switch). This is ADDITIVE to the existing
  // non-empty→empty New-Chat guard below; both must be preserved.
  const prevConversationIdRef = useRef(currentConversationId);
  const currentConversationIdRef = useRef(currentConversationId);
  currentConversationIdRef.current = currentConversationId;
  const terminalizeStream = useCallback((reason: TerminalReason) => {
    pendingTurnRef.current?.(reason);
    activeStreamRef.current?.terminalize(reason);
  }, []);

  // Issue #34 item 6p (AC6, session-clear bus): register this page's clear
  // handler — isBusy while a generation streams (the inactivity auto-clear
  // DEFERS instead of killing the turn), onClear terminalizes the in-flight
  // stream (discarding its partial — the session is being cleared) and
  // resets the local message state. Re-registered when isLoading flips so
  // isBusy always reflects the live stream state. Cleanup unregisters on
  // unmount.
  useEffect(() => registerClearHandler({
    isBusy: () => isLoading || pendingTurnRef.current !== null || activeStreamRef.current !== null,
    onClear: () => {
      terminalizeStream('session-clear');
      setMessages([]);
    },
  }), [isLoading, terminalizeStream, setMessages]);

  useEffect(() => {
    if (prevConversationIdRef.current !== currentConversationId) {
      // A conversation switch happened while a stream is active — including a
      // switch to New Chat (A → undefined). #269 (R3): terminalize FIRST
      // (cancel, whose flush routes the buffered tail through the guarded
      // onToken into the OWNING snapshot), then persist the finalized partial
      // to the OWNING conversation id (PRR-001: cancel() never fires
      // onDone/onError, so this persist is the only way the partial survives).
      // The switched-TO view is NEVER written (#269 AC1/AC2: base wrote the
      // owning thread back into the live view here, polluting it).
      terminalizeStream('switch');
    }
    prevConversationIdRef.current = currentConversationId;
  }, [currentConversationId, terminalizeStream]);

  const isBrowserMode = mode === 'browser-local';
  // The local browser model gates input only when it is the generator.
  const isModelBlocked = isBrowserMode && !isModelReady && !browserExternal && !desktopExternal;
  const isInputDisabled = isLoading || isSelectingConversation || isSettlingStoppedCreate || isModelBlocked || isModelLoading;
  // (Issue #156: no image-attachment capability — the packaged browser LLM,
  // LFM2-1.2B-RAG, is text-only; the multimodal mmproj surface is gone.)

  // Abort any in-flight generation on a genuine engine switch — NOT on unmount.
  // Disposal of the OLD engine singleton itself now lives in
  // InferenceModeContext's setBrowserEngine, since that context is mounted for
  // the app's entire lifetime and survives ChatPage unmount/remount — whereas
  // this component only sees an engine change on the rare occasion it stays
  // mounted across one (in practice, engine changes happen from SettingsPage,
  // which unmounts ChatPage first). Kept here defensively, but note the actual
  // ordering: setBrowserEngine's disposeBrowserEngine() call runs synchronously
  // in the SettingsPage onClick/onChange handler, BEFORE React even schedules a
  // re-render — so it runs BEFORE this effect, not after. This abort only fires
  // once React commits the re-render and flushes effects, i.e. AFTER dispose
  // has already happened. That ordering doesn't currently cause a crash because
  // WllamaService's and WebLLMService's dispose paths are self-guarding against
  // being called while a generation or init is still in flight — but that's a
  // property of those services, not an ordering guarantee provided here. (PR #28
  // PRR-010, issue #21 F-LEAK; Stage B review corrected the prior inaccurate
  // "BEFORE the context's dispose call runs" claim)
  //
  // Declared BEFORE the readiness effect below so on an engine switch React
  // runs this effect's body (abort old) before re-checking readiness for the
  // new engine.
  const prevEngineRef = useRef(browserEngine);
  useEffect(() => {
    const prev = prevEngineRef.current;
    prevEngineRef.current = browserEngine;
    if (mode === 'browser-local' && prev !== browserEngine) {
      // S2/S3 + PRR-006b: finalize the in-flight assistant message and
      // persist the partial turn before aborting, so an engine switch doesn't
      // discard minutes of generation or leave a blinking cursor. #269 (R3):
      // through the single terminalization protocol — the terminal save
      // targets the OWNING conversation (engine switches don't change the
      // active conversation) and the view is replaced with the finalized
      // thread when it still belongs to the owner.
      terminalizeStream('engine-switch');
    }
  }, [browserEngine, mode, terminalizeStream]);

  // Evaluate model readiness for the selected engine when entering browser-local
  // mode or switching engines. This drives `isModelReady` (and the input gate)
  // engine-awarely — e.g. wllama unblocks on no-WebGPU hardware once its packaged
  // model is present, without waiting for a (blocked) first query.
  useEffect(() => {
    if (mode === 'browser-local') {
      void ensureReadinessGateChecked(browserEngine);
    }
  }, [mode, browserEngine]);

  // The gate's Retry (PRR-151-015): one re-check at a time. While it runs the
  // overlay's Retry is `loading` (aria-disabled: presses are ignored, focus stays;
  // a click is a discrete event, so the busy state renders before the next one),
  // and readiness-gate's latest-request guard keeps an older in-flight check from
  // overwriting this one's result.
  // Busy ends only when BOTH the Retry's own check has settled AND no newer check is
  // in flight (PR #151 final review LOW-3): a reset + re-check from elsewhere (the
  // WebGPU watchdog, Settings) supersedes the Retry's check, which then settles
  // early while the newest check still runs. readiness-gate announces its in-flight
  // state (READINESS_IN_FLIGHT_EVENT); either completion order releases busy.
  const [gateRetrying, setGateRetrying] = useState(false);
  const retryPendingRef = useRef(false);
  const readinessInFlightRef = useRef(false);
  useEffect(() => {
    const onInFlight = (event: Event): void => {
      readinessInFlightRef.current = (event as CustomEvent<ReadinessInFlightDetail>).detail?.inFlight === true;
      if (!readinessInFlightRef.current && !retryPendingRef.current) setGateRetrying(false);
    };
    window.addEventListener(READINESS_IN_FLIGHT_EVENT, onInFlight);
    return () => window.removeEventListener(READINESS_IN_FLIGHT_EVENT, onInFlight);
  }, []);
  const retryReadinessCheck = useCallback(() => {
    retryPendingRef.current = true;
    setGateRetrying(true);
    resetReadinessCache();
    void Promise.resolve(ensureReadinessGateChecked(browserEngine)).finally(() => {
      retryPendingRef.current = false;
      if (!readinessInFlightRef.current) setGateRetrying(false);
    });
  }, [browserEngine]);

  // Cleanup on unmount — finalize + persist the in-flight turn (S2/S3 +
  // PRR-006a) through the single terminalization protocol before releasing
  // resources. #269 (R2''): the save goes through the MODULE-scope
  // per-conversation sequencer, so it still orders correctly against a
  // REMOUNTED ChatPage saving into the same conversation.
  //
  // S2/S3 + PRR-001 unblock: dep array is `[]` so the cleanup fires ONLY on a
  // genuine unmount, NOT on every conversation switch. Previously the dep was
  // `[currentConversationId]`; because React runs pending effect DESTROYS
  // before CREATES on a dep change, that cleanup ran BEFORE the switch
  // effect's create on an A->B switch. Reads the terminalizers through refs.
  useEffect(() => {
    return () => {
      // S2/S3: if a stream was in flight, terminalize it (cancel-flush into
      // the owning snapshot, finalize, persist to the owning id) so unmount
      // (e.g. navigating away mid-generation) doesn't discard the turn or
      // leave a blinking cursor persisted.
      pendingTurnRef.current?.('unmount');
      const active = activeStreamRef.current;
      if (active) {
        active.terminalize('unmount');
        active.manager.dispose();
      }
      if (clearTimeoutRef.current !== null) {
        clearTimeout(clearTimeoutRef.current);
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, []);

  // Run a query for an existing assistant placeholder message. Shared by send +
  // regenerate.
  //
  // S1 fix: `owningConversationId` + `owningMessages` are captured at send
  // time and threaded through so onDone/onError read from the SNAPSHOT, never
  // from the live messagesRef (which reassigns on a conversation switch). This
  // is what prevents a mid-stream switch from overwriting the switched-FROM
  // conversation with the switched-TO conversation's messages.
  const runGeneration = useCallback((
    text: string,
    assistantMessageId: string,
    owningId: string | undefined,
    owningMessages: ChatMessage[],
    scope: ConversationSaveScope,
    activePin: PinnedSlide | null | undefined,
  ) => {
    // Create TokenStreamManager for this request
    const streamManager = new TokenStreamManager(
      desktopSession !== null
        // Review finding reliability-performance-001: the external first-byte
        // setting describes the EXTERNAL endpoint's transport, so it may raise
        // the watchdog only while the backend actually generates through that
        // endpoint. On the local-model path (external off) the watchdog keeps
        // its own 600000 ceiling — an endpoint knob must not govern a local
        // hang for up to ~24.8 days.
        ? desktopFirstByteBudgetMs(desktopExternal ? externalFirstByteTimeoutMs : undefined)
        : DEFAULT_FIRST_BYTE_TIMEOUT_MS,
    );
    tokenStreamManagerRef.current = streamManager;

    let snapshot = owningMessages;
    let finalized = false;
    let lastCheckpointAt = Date.now();
    const viewOwnsTurn = () => scope.isCurrentView() && currentConversationIdRef.current === owningId;
    const saveThread = (thread: ChatMessage[]) =>
      saveForTurn(scope, owningId, () =>
        scope.save(owningId, thread, conversationStorageTag(mode), browserEngine)
      ).catch((err) => console.error('[ChatPage] Turn save failed', err));

    const releaseStream = () => {
      tokenStreamManagerRef.current = null;
      activeStreamRef.current = null;
      abortControllerRef.current = null;
    };

    const terminalize = (reason: TerminalReason) => {
      if (finalized || tokenStreamManagerRef.current !== streamManager) return;
      finalized = true;
      // cancel() flushes previously accepted bytes through onToken.
      streamManager.cancel();
      const controller = abortControllerRef.current;
      releaseStream();
      controller?.abort();
      if (mode === 'browser-local') {
        try {
          getLLMService(browserEngine).interrupt();
        } catch (err) {
          console.warn('[ChatPage] LLM interrupt failed during stream cancel', err);
        }
      }
      if (reason !== 'unmount') {
        setTurnStopped(true);
        setIsLoading(false);
      }
      const thread = finalizePartial(snapshot, assistantMessageId, reason);
      if (shouldSavePartial(reason)) void saveThread(thread);
      if ((reason === 'stop' || reason === 'engine-switch') && viewOwnsTurn()) {
        messagesRef.current = thread;
        setMessages(thread);
      }
    };

    // Async producer routes can resume before React runs the switch effect.
    const stillGenerating = () => {
      if (finalized || tokenStreamManagerRef.current !== streamManager) return false;
      if (viewOwnsTurn()) return true;
      terminalize('switch');
      return false;
    };
    activeStreamRef.current = { manager: streamManager, terminalize };

    // #269 (AC5): throttled partial-answer checkpoint. Fires inside onToken
    // ONLY (never a free-running timer), at most once per
    // CHECKPOINT_INTERVAL_MS of Date.now() time, saving the owning snapshot
    // with the streaming assistant message marked interrupted:true. The task
    // re-checks the finalized flag at its sequenced turn and drops if the
    // stream terminalized meanwhile, so a queued checkpoint can never
    // overtake (or land after) the terminal save.
    const maybeCheckpoint = (thread: ChatMessage[]) => {
      if (finalized) return;
      if (tokenStreamManagerRef.current !== streamManager) return;
      if (owningId === undefined) return; // no owning conversation to checkpoint into
      const now = Date.now();
      if (now - lastCheckpointAt < CHECKPOINT_INTERVAL_MS) return;
      lastCheckpointAt = now;
      const checkpointThread = thread.map((msg) =>
        msg.isStreaming ? { ...msg, interrupted: true } : msg
      );
      void saveForTurn(scope, owningId, () => {
        if (finalized) return; // terminalized while queued — drop
        return scope.save(owningId, checkpointThread, conversationStorageTag(mode), browserEngine);
      }).catch((err) => {
        console.error('[ChatPage] Checkpoint save failed', err);
      });
    };

    // Wire token callback - append tokens to assistant message.
    streamManager.onToken((token) => {
      if (tokenStreamManagerRef.current !== streamManager) return;
      const next = snapshot.map((msg) =>
        msg.id === assistantMessageId
          ? { ...msg, content: msg.content + token, timestamp: Date.now() }
          : msg
      );
      snapshot = next;
      if (viewOwnsTurn()) {
        messagesRef.current = next;
        setMessages(next);
      }
      maybeCheckpoint(next);
    });

    // Wire done callback - finalize message with sources.
    // TokenStreamManager.complete() flushes the token buffer (firing onToken)
    // and then invokes onDone synchronously in the same call stack, so the
    // snapshot already reflects every streamed token here. Read from the
    // snapshot (NOT messagesRef) so a mid-stream switch cannot mis-target.
    streamManager.onDone((data) => {
      if (!stillGenerating()) return;
      finalized = true;
      const updated = snapshot.map((msg) => {
        if (msg.id !== assistantMessageId) return msg;
        const { isStreaming: _isStreaming, interrupted: _interrupted, ...rest } = msg;
        void _isStreaming;
        void _interrupted;
        return {
          ...rest,
          // Structured citations (F7). Two surfaces: the Electron/SSE
          // done event carries the contract's pack-attributed `citations`
          // (C7, issue #74 — mapped via the citationsToRefs choke point so
          // pack provenance cannot be dropped), while the browser-RAG
          // surface carries retrieval `chunks` (mapped explicitly so the
          // retrieval-only `score` field is not persisted into the
          // message / Dexie, PRR-008). Either way the array stays in
          // context order so pill [i+1] maps to entry i.
          citations: citationsFromDone(data),
          sources: data.sources,
          // C5 (issue #72): provenance from either surface (badge input).
          grounding: data.grounding,
          // D6 (issue #82): Learn-panel rows from either surface.
          learn: data.learn,
          abstain: data.abstain,
          abstainReason: data.abstainReason,
          retrievalDegraded: data.retrievalDegraded,
          retrievalMode: data.retrievalMode,
          degradationCause: data.degradationCause,
          retryAvailable: data.retryAvailable,
          requestId: data.requestId,
          stageTimings: data.stageTimings,
          // #365 (WI4): safety-branch metadata - persisted so a reload still
          // renders the safety notice (and suppresses badge/copy/citations).
          safety: data.safety,
        };
      });
      messagesRef.current = updated;
      setMessages(updated);
      void saveThread(updated);
      releaseStream();
      setIsLoading(false);
    });

    // Wire error callback. Like onDone, onError fires synchronously after
    // flushBuffer() inside TokenStreamManager.error(), so read from snapshot.
    // S6: set the structured `error` field instead of injecting into content.
    streamManager.onError((errorMessage) => {
      if (!stillGenerating()) return;
      finalized = true;
      const updated = snapshot.map((msg) => {
        if (msg.id !== assistantMessageId) return msg;
        const { isStreaming: _isStreaming, interrupted: _interrupted, ...rest } = msg;
        void _isStreaming;
        void _interrupted;
        return { ...rest, error: errorMessage };
      });
      messagesRef.current = updated;
      setMessages(updated);
      void saveThread(updated);
      releaseStream();
      setIsLoading(false);
    });

    // Issue #365 (WI4): PRE-ROUTE clinical safety branch. Runs before the
    // answer-route split (desktop SSE / ungrounded external / grounded RAG)
    // so an out-of-scope clinical advice question never reaches model init,
    // retrieval, or generation on ANY renderer path. Send and Regenerate
    // share this entry, so a regenerated refusal re-runs the classifier. The
    // refusal rides the exact token+complete streaming contract a normal
    // answer uses - it renders, persists, and reloads identically (content
    // arrives via the token event; the onDone map carries `safety`, which the
    // bubble renders as the safety notice in place of the grounding badge).
    // No settings read happens here (F-012 one-read-per-send pin preserved).
    const safetyClassification = classifyTopic(text);
    if (safetyClassification.outOfScope) {
      streamManager.pushToken(SAFETY_REFUSAL_TEXT);
      streamManager.complete({
        sources: [],
        contextLength: SAFETY_REFUSAL_TEXT.length,
        inferenceTime: 0,
        safety: { category: 'clinical', matchedRules: safetyClassification.matchedRules },
      });
      return;
    }

    // universal-provider-settings-overhaul: with the desktop backend on an
    // external engine, every turn goes to the backend regardless of the
    // renderer's local mode (the "Use external model" switch is the single
    // control; only the backend can reach the endpoint).
    // Lumen phase 5: the same predicate drives the header model chip, so the chip
    // always names the generator this branch actually uses.
    const toDesktopBackend = routesToDesktopBackend(mode, desktopSession !== null, desktopModels?.engine);
    if (toDesktopBackend) {
      // Desktop backend mode — SSE streaming via /ask/stream endpoint. Wrap
      // setup so a synchronous throw (e.g. URL validation) routes to onError
      // and clears the stream ref instead of wedging the send pipeline
      // permanently. (issue #21 F5, F9)
      // B9 (issue #67): the URL + per-launch token come from the desktop
      // session and auth travels via X-Desktop-Token (the loopback guard
      // rejects Bearer). settings-wiring-honesty (AC4): 'api' is the desktop
      // app's built-in backend only — the browser app has no API-server mode,
      // so there is no user-entered server URL to fall back to.
      if (desktopSession === null) {
        streamManager.error('The desktop backend is not available yet. Wait for it to start, then try again.');
        return;
      }
      const session = desktopSession;
      void (async () => {
        // F-012 (PR #142 Stage B): with the backend on an external model in
        // Direct chat (external.grounded=false), retrieval-grounded answers
        // must not ride along to the external endpoint. The backend's own
        // settings are read fresh for every send; a failed read excludes
        // them (fail closed).
        const history = await buildDesktopHistorySnapshot(session.apiClient, owningMessages, (settings) => {
          // Issue #351: the SAME one-per-send settings read feeds the renderer
          // watchdog budget (F-012 pin); the fresh number applies to THIS send
          // via the setter (the timer arms later, at startSSEStream). Only the
          // ACTIVE send may publish: a superseded send's late response must
          // not seed externalFirstByteTimeoutMs ahead of a real reading (that
          // seed would masquerade as last-known data for later sends).
          // (Phase-4.5 review F-1; the failed/key-less/invalid contract keeps
          // the LAST SUCCESSFUL reading per the state block above.)
          if (!stillGenerating()) return;
          // Review finding reliability-performance-001: raise the watchdog only
          // when the backend is generating through the external endpoint. The
          // settings response always reports the effective first-byte value
          // even when external.enabled is false, so an ungated read let an
          // external transport limit govern the local-model watchdog. A failed
          // read never reaches this sink at all, so the last-known contract
          // (Phase-4.5 r2) is untouched.
          const externalActive = (settings as Record<string, unknown> | null)?.['external.enabled'] === true;
          streamManager.setFirstByteTimeoutMs(
            desktopFirstByteBudgetMs(externalActive ? syncExternalFirstByteTimeout(settings) : undefined),
          );
        });
        // Stopped, or superseded by a newer send, while the settings loaded.
        if (!stillGenerating()) return;
        try {
          // Issue #40 RC1: thread conversation history into the desktop backend
          // request so api mode benefits from multi-turn memory + retrieval
          // rewriting too. The desktop backend's /ask/stream accepts and validates
          // `history` (at most 20 turns; parseQuestionRequest in
          // desktop/main/backend/server.ts).
          streamManager.startSSEStream(
            session.sseUrl(),
            {
              question: text,
              history,
              ...(activePin && activePin.stale !== true
                ? {
                    pinned_slide: {
                      slide_id: activePin.slideId,
                      ...(activePin.packId
                        ? { pack_id: activePin.packId }
                        : {}),
                    },
                  }
                : {}),
            },
            session.token,
            'X-Desktop-Token'
          );
        } catch (err) {
          streamManager.error(err instanceof Error ? err.message : String(err));
        }
      })();
    } else {
      // Browser-local mode. The generator is the external endpoint when one
      // is enabled (universal-provider-settings-overhaul; browser app only —
      // inside Electron the backend owns external generation), else the local
      // engine singleton.
      const abortController = new AbortController();
      abortControllerRef.current = abortController;
      const externalConfig = isElectron() ? null : loadExternalConfig();
      const externalService = externalConfig !== null ? createExternalLLMService(externalConfig) : null;

      if (externalService !== null && externalConfig !== null && !externalConfig.grounded) {
        // Opt-in Direct chat (AC13): ungrounded — no retrieval, labeled
        // "General knowledge". Conversation context (bounded by
        // buildHistorySnapshot, 4000 chars per history turn) IS threaded —
        // fail closed (F-012): only 'general' answers that showed no sources
        // or citations ride along, so an answer built from document passages
        // (or a Stopped, untagged one) never rides into an ungrounded turn.
        abortController.signal.addEventListener('abort', () => externalService.interrupt());
        (async () => {
          const wireMessages = [
            // F-004: the same system prompt the desktop backend sends.
            { role: 'system' as const, content: EXTERNAL_SYSTEM_PROMPT },
            ...buildHistorySnapshot(owningMessages, { excludeGrounded: true }).map((turn) => ({
              role: turn.role,
              content: turn.content.slice(0, 4000),
            })),
            { role: 'user' as const, content: text },
          ];
          const startTime = Date.now();
          let fullAnswer = '';
          try {
            for await (const delta of externalService.generate(wireMessages, {
              ...presetOptions(ragPreset),
              signal: abortController.signal,
            })) {
              if (abortController.signal.aborted) return;
              if (!stillGenerating()) return;
              fullAnswer += delta;
              streamManager.pushToken(delta);
            }
            if (abortController.signal.aborted) return;
            if (!stillGenerating()) return;
            streamManager.complete({
              sources: [],
              // Ungrounded by design: never emit 'grounded' provenance here.
              grounding: 'general',
              contextLength: fullAnswer.length,
              inferenceTime: Date.now() - startTime,
            });
          } catch (error) {
            if (abortController.signal.aborted) return;
            if (error instanceof DOMException && error.name === 'AbortError') return;
            streamManager.error(error instanceof Error ? error.message : 'External model request failed');
          }
        })();
        return;
      }

      // RAG pipeline AsyncGenerator (grounded). The local LLM service
      // singleton is fetched uninitialized from the factory; we MUST
      // initialize it before the orchestrator calls generate(), otherwise
      // generate() throws "not initialized" and the assistant bubble shows the
      // raw error (issue #21 F1). initialize() is idempotent — fast no-op when
      // the model is already loaded — so calling it on every send is safe. An
      // external generator needs no local load at all.
      const llmService = externalService ?? getLLMService(browserEngine);
      const initModelId = browserEngine === 'wllama' ? LLM_MODEL_DIR : WEBLLM_DEFAULT_MODEL_ID;
      if (externalService !== null) {
        abortController.signal.addEventListener('abort', () => externalService.interrupt());
      }

      (async () => {
        try {
          if (externalService !== null) {
            await externalService.initialize();
          } else {
            // Ensure the model is loaded before the pipeline touches
            // generate(). Route real load progress into the overlay so a cold
            // first send shows progress instead of an apparent hang.
            setModelLoadingProgress(0);
            await llmService.initialize(initModelId, (p) => {
              if (!stillGenerating()) return;
              setModelLoadingProgress(Math.min(100, Math.max(0, Math.round((p.progress ?? 0) * 100))));
            });
          }
          if (abortController.signal.aborted) return;
          if (!stillGenerating()) return;

          const orchestrator = new RAGOrchestrator({ llmService });
          let fullAnswer = '';
          const startTime = Date.now();
          let sources: string[] = [];

          // Attach the live pin captured for this turn.
          const pinnedContext =
            activePin && activePin.stale !== true
              ? composePinnedContext(activePin)
              : undefined;
          for await (const event of orchestrator.query(text, {
            ...presetOptions(ragPreset),
            signal: abortController.signal,
            // Issue #40 RC1: thread prior conversation turns for multi-turn
            // memory + retrieval contextualization (RC3).
            history: buildHistorySnapshot(owningMessages),
            pinnedContext,
            // F-004: an external generator gets the desktop's prompt text
            // (system prompt + grounded framing); local engines keep theirs.
            ...(externalService !== null
              ? {
                  systemPrompt: EXTERNAL_SYSTEM_PROMPT,
                  groundedFraming: {
                    instruction: EXTERNAL_GROUNDED_INSTRUCTION,
                    questionLabel: EXTERNAL_GROUNDED_QUESTION_LABEL,
                  },
                }
              : {}),
          })) {
            if (abortController.signal.aborted) return;
            if (!stillGenerating()) return;

            switch (event.type) {
              case 'token':
                fullAnswer += event.data;
                streamManager.pushToken(event.data);
                break;
              case 'complete':
                sources = event.data.sources;
                streamManager.complete({
                  sources,
                  chunks: event.data.chunks,
                  grounding: event.data.grounding,
                  learn: event.data.learn,
                  abstain: event.data.abstain,
                  abstainReason: event.data.abstainReason,
                  retrievalDegraded: event.data.retrievalDegraded,
                  retrievalMode: event.data.retrievalMode,
                  degradationCause: event.data.degradationCause,
                  retryAvailable: event.data.retryAvailable,
                  requestId: event.data.requestId,
                  stageTimings: event.data.stageTimings,
                  contextTrimmed: event.data.contextTrimmed,
                  contextLength: fullAnswer.length,
                  inferenceTime: Date.now() - startTime,
                  // #365: forwarded from the orchestrator's defense-in-depth
                  // branch (normally unset - ChatPage's pre-route check fires
                  // first; kept so any other orchestrator consumer's refusal
                  // persists its safety metadata unchanged).
                  safety: event.data.safety,
                });
                break;
              case 'error': {
                // Only embedding/generation failures are fatal. The orchestrator
                // treats vector/keyword/rerank/rrf errors as recoverable (it
                // yields the error and continues); mirror that here so a single
                // retrieval hiccup doesn't kill a response that could degrade
                // gracefully (issue #21 F11).
                const stage = (event.data as { stage?: string }).stage;
                if (stage === 'embedding' || stage === 'generation') {
                  streamManager.error((event.data as { message: string }).message);
                  return;
                }
                console.warn(
                  `[ChatPage] Recoverable RAG stage failed: ${stage}`,
                  (event.data as { message?: string }).message
                );
                break;
              }
            }
          }
        } catch (error) {
          // A failed or aborted load must not leave a stale 0 < progress < 100 behind
          // (InferenceModeToggle would keep saying "Loading…"). Skip the reset only when a
          // newer stream has taken over the shared progress value.
          if (tokenStreamManagerRef.current === streamManager || tokenStreamManagerRef.current === null) {
            setModelLoadingProgress(0);
          }
          if (error instanceof DOMException && error.name === 'AbortError') {
            return; // User cancelled — no error message needed
          }
          const message = error instanceof Error ? error.message : 'RAG pipeline failed';
          streamManager.error(message);
        }
      })();
    }
  }, [mode, desktopSession, desktopModels, browserEngine, ragPreset, setModelLoadingProgress, setMessages, externalFirstByteTimeoutMs, syncExternalFirstByteTimeout]);

  const beginTurn = useCallback(async (
    text: string,
    assistantId: string,
    thread: ChatMessage[],
    saveBeforeGeneration: boolean,
  ) => {
    const activePin = pinnedSlideRef.current;
    const scope = captureConversationSaveScope?.() ?? { save: onSaveConversation, isCurrentView: () => true };
    const initialId = currentConversationIdRef.current;
    let owningId = initialId;
    let cancelled: TerminalReason | undefined;
    let terminalSaveIssued = false;
    const ownsView = () => scope.isCurrentView() && currentConversationIdRef.current === initialId &&
      messagesRef.current.some((msg) => msg.id === assistantId);
    const savePartial = () => {
      if (!cancelled || !shouldSavePartial(cancelled) || owningId === undefined || terminalSaveIssued) return;
      const id = owningId;
      const partial = finalizePartial(thread, assistantId, cancelled);
      terminalSaveIssued = true;
      void saveForTurn(scope, id, () => scope.save(id, partial, conversationStorageTag(mode), browserEngine))
        .catch((err) => console.error('[ChatPage] Pending turn save failed', err));
    };
    const cancel = (reason: TerminalReason) => {
      if (!cancelled || !shouldSavePartial(reason)) cancelled = reason;
      const retainView = (reason === 'stop' || reason === 'engine-switch') && ownsView();
      const retainWhileCreating = retainView && initialId === undefined;
      if (!retainWhileCreating && pendingTurnRef.current === cancel) pendingTurnRef.current = null;
      if (retainView) {
        const partial = finalizePartial(thread, assistantId, cancelled);
        messagesRef.current = partial;
        setMessages(partial);
      }
      savePartial();
      if (reason !== 'unmount') {
        setIsSettlingStoppedCreate(retainWhileCreating);
        setTurnStopped(true);
        setIsLoading(false);
      }
    };

    // Register cancellation before the first save can wait on another turn.
    pendingTurnRef.current = cancel;
    messagesRef.current = thread;
    setMessages(thread);
    setTurnStopped(false);
    setIsLoading(true);

    if (saveBeforeGeneration || (captureConversationSaveScope && initialId === undefined)) {
      try {
        await saveForTurn(scope, initialId, () => {
          if (cancelled && !shouldSavePartial(cancelled)) return;
          return scope.save(initialId, thread, conversationStorageTag(mode), browserEngine, (id) => {
            if (initialId === undefined) {
              owningId = id;
              savePartial();
            }
            // Only the owner can adopt the ID after the initial save settles.
            return false;
          });
        });
      } catch (err) {
        console.error('[ChatPage] Initial turn save failed', err);
      }
    }
    if (pendingTurnRef.current !== cancel) return;
    pendingTurnRef.current = null;
    setIsSettlingStoppedCreate(false);
    if (!ownsView()) {
      setIsLoading(false);
      return;
    }
    if (initialId !== owningId) {
      currentConversationIdRef.current = owningId;
      prevConversationIdRef.current = owningId;
      setAdoptedDraftKey(owningId);
      setCurrentConversationId(owningId);
    }
    if (cancelled) return;
    if (captureConversationSaveScope && owningId === undefined) {
      const failed = thread.map((msg) => msg.id === assistantId
        ? { ...msg, isStreaming: false, error: 'Could not save the conversation. Try again.' }
        : msg);
      messagesRef.current = failed;
      setMessages(failed);
      setIsLoading(false);
      return;
    }
    runGeneration(text, assistantId, owningId, thread, scope, activePin);
  }, [captureConversationSaveScope, onSaveConversation, mode, browserEngine, runGeneration, setCurrentConversationId, setMessages]);


  const handleSend = useCallback(async (text: string) => {
    // Prevent overlapping streams
    if (pendingTurnRef.current || activeStreamRef.current) return;

    // B9 first-run gate: with a real engine and no staged models the first
    // /ask would 503 — the informative overlay is shown instead.
    if (desktopModelBlocked || isSelectingConversation) return;

    const userMessage: ChatMessage = {
      id: generateId(),
      role: 'user',
      content: text,
      timestamp: Date.now(),
    };

    const assistantMessageId = generateId();
    const assistantMessage: ChatMessage = {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      isStreaming: true,
    };

    await beginTurn(text, assistantMessageId, [...messagesRef.current, userMessage, assistantMessage], true);
  }, [beginTurn, desktopModelBlocked, isSelectingConversation]);

  // Re-run the most recent user turn, replacing the last assistant response.
  // #269 (B3/AC4): the turn is DERIVED from the displayed thread (the last
  // user message), never from a send-time ref — a ref survives conversation
  // switches and would re-run A's question against B's thread. Also restores
  // Try again on persisted failures after a reload.
  const handleRegenerate = useCallback(() => {
    if (isSelectingConversation || pendingTurnRef.current || activeStreamRef.current) return;
    const thread = messagesRef.current;
    const lastUser = [...thread].reverse().find((m) => m.role === 'user');
    if (!lastUser) return; // no regenerable turn
    if (thread[thread.length - 1]?.role !== 'assistant') return; // thread must end in an assistant reply

    const assistantMessageId = generateId();
    const regenerated = messagesForRegenerate(thread, {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      isStreaming: true,
    });
    void beginTurn(lastUser.content, assistantMessageId, regenerated, false);
  }, [beginTurn, isSelectingConversation]);

  const handleCancel = useCallback(() => terminalizeStream('stop'), [terminalizeStream]);

  // If messages are cleared while a stream is in flight (e.g. the sidebar
  // "New Chat" button calls newChat() in App, which empties currentMessages
  // without going through ChatPage), terminalize the orphaned stream so its
  // callbacks don't fire against the cleared state and resources are released.
  // Only react to a non-empty → empty transition so this never cancels a
  // stream that was started while the view was already empty (e.g. the render
  // window between handleSend setting the stream ref and the messages prop
  // updating). #269 (R3): discards the partial (persist=false) — when the id
  // changed too, the switch effect above already persisted it and nulled the
  // stream before this can double-run.
  const prevMessagesLengthRef = useRef(messages.length);
  useEffect(() => {
    const prev = prevMessagesLengthRef.current;
    prevMessagesLengthRef.current = messages.length;
    if (prev > 0 && messages.length === 0) {
      terminalizeStream('messages-cleared');
    }
  }, [messages.length, terminalizeStream]);

  const handleClearClick = useCallback(() => {
    if (isLoading || pendingTurnRef.current !== null || activeStreamRef.current !== null) return;
    if (clearConfirmState === 'idle') {
      setClearConfirmState('confirming');
      clearTimeoutRef.current = setTimeout(() => {
        setClearConfirmState('idle');
        clearTimeoutRef.current = null;
      }, 3000);
    } else if (clearConfirmState === 'confirming') {
      // Second click - clear messages
      if (clearTimeoutRef.current !== null) {
        clearTimeout(clearTimeoutRef.current);
        clearTimeoutRef.current = null;
      }
      // Terminalize any in-flight stream (discarding its partial — #269 R3)
      // so its callbacks don't fire against the cleared state and resources
      // are released immediately.
      terminalizeStream('clear-chat');
      setMessages([]);
      messagesRef.current = [];
      onNewChat();
      setClearConfirmState('idle');
    }
  }, [clearConfirmState, terminalizeStream, onNewChat, isLoading]);

  // Keyboard shortcuts — ChatPage registers the chat-scoped set (send/clear-chat
  // plus its own Ctrl+, handling for the model-blocked overlay's Open Settings
  // affordance). App.tsx's AppContent ALSO registers useKeyboardShortcuts with
  // only `onOpenSettings`, at the root, so Ctrl+, works from every page — while
  // on the Chat page there are therefore two window keydown listeners, and both
  // fire on Ctrl+,, but `openSettings` is idempotent (`setCurrentPage('settings')`
  // called twice with the same value), so the double-firing is harmless.
  // Ctrl+Enter sends the current draft; Ctrl+Shift+L clears; Ctrl+, opens
  // Settings; Escape stops the in-flight generation; Ctrl/Cmd+K and '/' focus
  // the composer (#267).
  useKeyboardShortcuts({
    onSendMessage: () => {
      const draft = draftRef.current.trim();
      // Mirror the ChatInput Send button's guard so Ctrl+Enter can't bypass
      // the model-blocked overlay or send while a response is in flight.
      // (PR #28 F-CTRL-ENTER-BYPASS)
      if (draft && !pendingTurnRef.current && !activeStreamRef.current && !isInputDisabled) {
        handleSend(draft);
      }
    },
    onClearChat: handleClearClick,
    onOpenSettings,
    // #267 (AC4): Escape stops the in-flight turn through the single
    // terminalization protocol (the same path as the Stop button).
    onStopGeneration: handleCancel,
    isGenerating: isLoading,
    // #267 (AC5): Ctrl/Cmd+K (any target) and plain '/' (non-editable
    // targets) focus the composer.
    onFocusComposer: () => composerTextareaRef.current?.focus(),
  });

  // Lumen phase 5 model chip: which generator answers the next turn, from the same
  // inputs runGeneration routes on (lib/chat/model-chip.ts documents each mode).
  const modelDescription = describeChatModel({
    mode,
    hasDesktopSession: desktopSession !== null,
    desktopModels,
    residentProfile: residentLoad?.profile ?? null,
    // Inside Electron the renderer's stored external config is not authoritative
    // (runGeneration ignores it there too).
    externalConfig: isElectron() ? null : externalConfigLive,
    browserEngine,
    wllamaModelId: LLM_MODEL_DIR,
    webllmModelId: WEBLLM_DEFAULT_MODEL_ID,
    // The model gate's own flag (isModelBlocked above), not a new probe.
    modelReady: isModelReady,
  });

  // Lumen phase 7: while either model gate is up, everything it covers (header,
  // banners, pinned slide, message list, composer) is inert: unreachable by Tab,
  // pointer and assistive tech. Scoped to this wrapper, NOT <main>: the shell's
  // sidebar/top bar stay usable (PR #147 PRR-022) and AppShell owns <main>'s own
  // inert for the nav drawer, so the two never touch the same element. Attribute
  // (not the typed prop) because React 18 has no `inert`; the gate Dialogs are
  // siblings of this wrapper, never inside it.
  const modelGateUp = desktopModelBlocked || isModelBlocked;
  // #269 (B3): Regenerate is offered from the DISPLAYED thread — a user
  // message exists, the thread ends in an assistant message, and nothing is
  // streaming. Derived per render (no send-time ref), so the button follows
  // whatever conversation is on screen.
  const canRegenerate =
    !isLoading && !isSelectingConversation && !isSettlingStoppedCreate &&
    messages.length > 0 &&
    messages[messages.length - 1].role === 'assistant' &&
    messages.some((m) => m.role === 'user');
  // PRR-151-018: in an engine without native `inert` the attribute does nothing;
  // emulate its keyboard/AT effects there (no-op where inert is implemented).
  const gatedContentRef = useRef<HTMLDivElement>(null);
  useInertFallback(gatedContentRef, modelGateUp);
  // PRR-151-017: exactly ONE gate at a time. The desktop gate wins: handleSend
  // returns early on desktopModelBlocked in every inference mode, so it is the
  // gate that actually binds. (#265 AC7 removed the Electron browser-local
  // option entirely, so the browser gate can no longer be reached inside
  // Electron; the precedence rule stays as belt for legacy migrated state.)
  const browserGateUp = isModelBlocked && !desktopModelBlocked;

  return (
    <div className="chat-page">
      {/* React 19 makes `inert` a BOOLEAN DOM prop (it was an unknown attribute
          in React 18, where `inert: ''` rendered `inert=""`). `inert: true` is
          the React 19 spelling and renders the identical `inert=""` attribute,
          so the DOM the gates produce is byte-for-byte what React 18 produced.
          The fallback hook (components/inertFallback.ts) emulates `inert` only
          where the engine lacks native support. */}
      <div ref={gatedContentRef} className="chat-page__content" {...(modelGateUp ? { inert: true } : {})}>
      {/* Session-level retrieval-degradation notice (#268): exactly one
          persistent status line while keyword-only, nothing while ok. */}
      <RetrievalHealthNotice />
      {/* Header (Lumen phase 5): model chip, desktop mode toggle, connection
          warning, then the conversation actions. */}
      <PageHeader
        title="Chat"
        actions={
          <div className="chat-header-actions">
            <ModelChip
              description={modelDescription}
              onOpenSettings={() => onOpenSettings(MODEL_CONNECTION_SECTION_ID)}
            />
            <InferenceModeToggle />
            {/* API mode warning */}
            {mode === 'api' && !isServerConnected && (
              <span title="The desktop backend is not reachable. Restart the app if this persists.">
                <StatusPill status="warning">Server not connected</StatusPill>
              </span>
            )}
            {messages.length > 0 && (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => downloadConversation(messages, 'markdown')}
                  title="Export conversation as Markdown"
                  aria-label="Export conversation as Markdown"
                >
                  <Icon name="download" size={16} />
                  Export
                </Button>
                <Button
                  variant={clearConfirmState === 'confirming' ? 'danger' : 'ghost'}
                  size="sm"
                  onClick={handleClearClick}
                  disabled={isLoading}
                  aria-disabled={isLoading || undefined}
                  title={isLoading ? 'Cancel the active response before clearing' : 'Clear chat'}
                  data-state={clearConfirmState}
                >
                  <Icon name="trash" size={16} />
                  {clearConfirmState === 'confirming' ? 'Confirm Clear?' : 'Clear Chat'}
                </Button>
              </>
            )}
          </div>
        }
      />

      {/* Issue #37 P3: COOP/COEP misconfiguration banner.
          Persistent per-session, dismissible. Shows when !crossOriginIsolated,
          which causes wllama and ORT to fall back to single-threaded WASM
          (~3-4x slower decode, minutes of TTFT on the target i5). */}
      <IsolationBanner />

      {/* D7 (issue #83): pinned "Ask about this slide" banner — shown in BOTH
          inference modes (C10); only browser-local mode injects its context
          into the query. A stale pin renders visibly marked (data-stale) and
          never attaches to questions. */}
      {pinnedSlide && (
        <PinnedSlideContext
          pinnedSlide={pinnedSlide}
          onDismiss={() => onDismissPinnedSlide?.()}
          onExplainThisStep={() => { void handleSend('Explain what this step does'); }}
          onReturnToSlide={onOpenTraining
            ? () => onOpenTraining({
                slideId: pinnedSlide.slideId,
                ...(pinnedSlide.packId ? { packId: pinnedSlide.packId } : {}),
              })
            : undefined}
        />
      )}

      {/* Message List */}
      <ChatMessageList
        messages={messages}
        isStreaming={isLoading}
        stopped={turnStopped}
        onRegenerate={canRegenerate ? handleRegenerate : undefined}
        onSuggestedPrompt={(prompt) => handleSend(prompt)}
        onNavigateToDocuments={onNavigateToDocuments}
        onOpenTraining={onOpenTraining}
      />

      {/* Input */}
      <ChatInput
        onSend={handleSend}
        isLoading={isLoading}
        onCancel={handleCancel}
        disabled={isInputDisabled}
        disabledReasonId={isModelLoading ? 'chat-model-loading-note' : undefined}
        onDraftChange={(text) => { draftRef.current = text; }}
        history={composerHistory}
        draftKey={draftKey}
        adoptedDraftKey={adoptedDraftKey}
        textareaRef={composerTextareaRef}
        status={
          /* Lumen phase 5 (design-language.md section 5): every chat status lives
             in the composer card's status row: the desktop resident-model load
             notice (#133; still the textarea's aria-describedby target) and the
             streaming indicator. */
          <>
            {isModelLoading && (
              <div
                data-testid="chat-model-loading"
                id="chat-model-loading-note"
                className="chat-notice"
              >
                {/* Only the STABLE sentence is a live region. The 1s-ticking elapsed
                    span stays OUTSIDE it (review PRR-222): text mutations inside a
                    polite live region are announced by screen readers, so a ticking
                    counter in here would drip announcements every second for the
                    whole multi-minute cold load. */}
                <span role="status" className="chat-notice__title">
                  Loading the AI model ({residentLoad?.profile ?? 'auto'} profile) — chat is disabled until it is ready.
                </span>
                <span aria-live="off">
                  Elapsed:{' '}
                  {residentLoad?.loadStartedAt != null
                    ? `${Math.max(0, Math.floor((modelLoadNow - residentLoad.loadStartedAt) / 1000))}s`
                    : '…'}
                  . This happens once per launch and typically takes a few minutes for the Quality model
                  (under a minute for Fast). You can keep using Documents and Training — your chat will be
                  ready here.
                </span>
              </div>
            )}
            {/* Streaming Indicator — U1: during a cold model load (multi-minute on
                target CPU hardware), show a determinate progress bar instead of the
                indeterminate "Generating" cursor so the load is visible. */}
            <StreamingIndicator
              isVisible={isLoading}
              modelLoadProgress={isLoading && modelLoadingProgress > 0 && modelLoadingProgress < 100 ? modelLoadingProgress : undefined}
              modelLoadLabel="Loading the AI model — one-time, may take a few minutes…"
            />
          </>
        }
      />
      </div>

      {/* Model loading blocking overlay.
          Engine-aware: shows the actual readiness failures/recommendations
          instead of a generic "please wait for download" message (which is
          actively wrong for wllama, where there is no download step — the real
          cause is usually missing packaged weights). Offers Retry and Open
          Settings actions. Extracted into ModelBlockedOverlay (issue #25), now a
          contained, non-modal Dialog (Lumen phase 7; the chat content is inert
          while it is up). (originally issue #21 F10) */}
      {/* B9 (issue #67): desktop first-run gate — real engine, no staged
          models. Blocks send with an informative state instead of a doomed
          /ask (AC5). Extracted component per the shared-file convention. */}
      <DesktopModelBlockedOverlay open={desktopModelBlocked} onOpenSettings={onOpenSettings} />

      {browserGateUp && (
        <ModelBlockedOverlay
          readinessResult={getReadinessResultSnapshot()}
          browserEngine={browserEngine}
          modelLoadingProgress={modelLoadingProgress}
          retrying={gateRetrying}
          onRetry={retryReadinessCheck}
          onOpenSettings={onOpenSettings}
        />
      )}
    </div>
  );
}
