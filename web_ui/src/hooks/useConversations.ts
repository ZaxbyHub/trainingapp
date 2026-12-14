import { useState, useEffect, useCallback, useRef } from 'react';
import {
  listConversations,
  getConversation,
  createConversation,
  updateConversation,
  deleteConversation,
  countConversations,
  searchConversations,
  type Conversation,
} from '../db/conversations';
import {
  clearAllConversationsInDb,
  maybeAutoMigrateLegacyConversations,
  onConversationsCleared,
  readConversationEpoch,
  replayPendingConversationClear,
} from '../db/conv-protocol';
import * as profileStorage from '../lib/storage/profile';
import { sequenceConversationMutation } from '../lib/chat/save-sequencer';
import { onSessionCleared, runClearHandlers } from '../lib/session/session-clear';

/** Delay between the last keystroke and the conversation search query. */
export const CONVERSATION_SEARCH_DEBOUNCE_MS = 250;

const toSummary = (c: Conversation): ConversationSummary => ({
  id: c.id,
  title: c.title,
  updatedAt: new Date(c.updatedAt).toISOString(),
});
import type { ChatMessage } from '../types/chat';

const getProfilePrefix = profileStorage.getProfilePrefix;

export type SaveConversation = (
  conversationId: string | undefined,
  messages: ChatMessage[],
  mode: 'server' | 'wllama',
  modelUsed: string,
  onCreate?: (newId: string) => void | boolean
) => void | Promise<void>;

export interface ConversationSaveScope {
  save: SaveConversation;
  isCurrentView(): boolean;
  /** The store orders scoped saves with the rest of its mutations. */
  mutationsAreSequenced?: true;
}

interface CapturedConversationSaveScope {
  epochPromise: Promise<number>;
  profilePrefix: string;
  databaseName?: string;
  view: ConversationViewIdentity;
  blockedAtCapture: boolean;
  allowEpochRebind: boolean;
}

interface ConversationViewIdentity {
  localDeleteEpochProof?: LocalDeleteEpochProof;
}

interface LocalDeleteEpochProof {
  profilePrefix: string;
  databaseName?: string;
  fromEpoch: number;
  toEpoch: number;
}

function currentConversationDatabaseName(): string | undefined {
  try {
    return profileStorage.getStorageDbNames?.().conversations;
  } catch {
    // Older profile test doubles may expose only getProfilePrefix.
    return undefined;
  }
}

function currentStoreBinding(): { profilePrefix: string; databaseName?: string } {
  return {
    profilePrefix: getProfilePrefix(),
    databaseName: currentConversationDatabaseName(),
  };
}

function matchesCurrentStore(binding: Pick<CapturedConversationSaveScope, 'profilePrefix' | 'databaseName'>): boolean {
  try {
    const current = currentStoreBinding();
    return current.profilePrefix === binding.profilePrefix &&
      (binding.databaseName === undefined || current.databaseName === binding.databaseName);
  } catch {
    return false;
  }
}

/**
 * Strip transient UI state from messages before persistence so nothing
 * render-only (the streaming cursor flag) is ever written to IndexedDB.
 * Persisting `isStreaming:true` causes a permanent blinking cursor after
 * reload (S3). The flag is always re-derived in-memory at send time. */
function stripTransientFlags(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (m.isStreaming === undefined) return m;
    // Destructure out isStreaming; keep every other field.
    const { isStreaming: _isStreaming, ...rest } = m;
    void _isStreaming;
    return m.role === 'assistant' && m.isStreaming && !m.stopped
      ? { ...rest, interrupted: true }
      : rest;
  });
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
}

/**
 * Hook for managing conversation state with Dexie IndexedDB persistence.
 *
 * Provides:
 * - Conversation list management (load, paginate, rename, delete)
 * - Current conversation selection and message state
 * - Persistence error surfacing via `persistenceError` state
 *
 * All Dexie operations surface user-friendly error messages via `persistenceError`.
 * Call `clearPersistenceError()` to dismiss an error banner.
 *
 * @returns {Object} Conversation state and operations
 * @returns {ConversationSummary[]} conversations - Paginated conversation list
 * @returns {string|undefined} currentConversationId - Active conversation ID
 * @returns {ChatMessage[]} currentMessages - Messages for active conversation
 * @returns {function} setCurrentMessages - Direct message state setter
 * @returns {function} selectConversation - Load conversation by ID
 * @returns {function} newChat - Clear current conversation
 * @returns {function} saveMessages - Create/update conversation in Dexie
 * @returns {function} removeConversation - Delete conversation
 * @returns {function} renameConversation - Update conversation title
 * @returns {function} refreshConversations - Reload conversation list
 * @returns {boolean} hasMore - Whether more conversations exist
 * @returns {function} loadMore - Load next page
 * @returns {boolean} isLoadingMore - Pagination loading state
 * @returns {string|null} persistenceError - Current error message or null
 * @returns {function} clearPersistenceError - Clear persistence error state
 */
export function useConversations() {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [currentConversationId, setCurrentConversationId] = useState<string | undefined>(undefined);
  const [currentMessages, setCurrentMessages] = useState<ChatMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [persistenceError, setPersistenceError] = useState<string | null>(null);
  const [bootComplete, setBootComplete] = useState(false);
  const [historyReady, setHistoryReady] = useState(false);
  const [isSelectingConversation, setIsSelectingConversation] = useState(false);
  const historyReadyRef = useRef(false);
  const pageSize = 50;
  const isInitialized = useRef(false);

  // Ref mirror of currentConversationId so async callbacks (e.g. an in-flight
  // generation's onDone/onError) can read the LIVE id for the no-re-point
  // guard (S1) without a stale closure. Kept in sync by the effect below.
  const currentConversationIdRef = useRef<string | undefined>(currentConversationId);
  const viewIdentityRef = useRef<ConversationViewIdentity>({});
  const selectionRequestRef = useRef(0);
  const pendingSelectionRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    currentConversationIdRef.current = currentConversationId;
  }, [currentConversationId]);
  const setCurrentConversationIdBoth = useCallback((id: string | undefined) => {
    currentConversationIdRef.current = id;
    setCurrentConversationId(id);
  }, []);

  const clearPersistenceError = useCallback(() => setPersistenceError(null), []);

  // ==========================================================================
  // stateEpoch binding (issue #34 item 6p, R5-3/R6-2): the db epoch the
  // CURRENT in-memory conversation state was loaded or created under. Bound
  // at every state creation/replacement point (mount init, selectConversation,
  // newChat, the cross-tab reset) — never freshly read inside saveMessages.
  // A save carries the epoch of the state that produced it; the write
  // transaction aborts when the db moved on (a clear), so cleared history can
  // never be resurrected by a stale save, and a post-clear new chat saves
  // normally.
  // ==========================================================================
  const stateEpochRef = useRef<Promise<number>>(Promise.resolve(0));
  const bindFreshEpoch = useCallback(() => {
    stateEpochRef.current = readConversationEpoch();
  }, []);

  const replaceViewIdentity = useCallback(() => {
    viewIdentityRef.current = {};
  }, []);

  const invalidateCurrentView = useCallback(() => {
    replaceViewIdentity();
    selectionRequestRef.current += 1;
    pendingSelectionRef.current = undefined;
    setIsSelectingConversation(false);
  }, [replaceViewIdentity]);

  const captureSaveBinding = useCallback((allowEpochRebind = false): CapturedConversationSaveScope => {
    const store = currentStoreBinding();
    return {
      epochPromise: stateEpochRef.current,
      profilePrefix: store.profilePrefix,
      databaseName: store.databaseName,
      view: viewIdentityRef.current,
      blockedAtCapture: pendingSelectionRef.current !== undefined,
      allowEpochRebind,
    };
  }, []);

  const isCapturedViewCurrent = useCallback((binding: CapturedConversationSaveScope): boolean => {
    return !binding.blockedAtCapture &&
      viewIdentityRef.current === binding.view &&
      matchesCurrentStore(binding);
  }, []);

  const resolveCapturedEpoch = useCallback(async (
    binding: CapturedConversationSaveScope
  ): Promise<number | undefined> => {
    if (!matchesCurrentStore(binding)) return undefined;
    try {
      const capturedEpoch = await binding.epochPromise;
      if (!matchesCurrentStore(binding)) return undefined;
      const currentEpoch = await readConversationEpoch();
      if (!matchesCurrentStore(binding)) return undefined;
      if (currentEpoch === capturedEpoch) return capturedEpoch;

      const proof = binding.view.localDeleteEpochProof;
      if (
        proof !== undefined &&
        proof.profilePrefix === binding.profilePrefix &&
        proof.databaseName === binding.databaseName &&
        capturedEpoch >= proof.fromEpoch &&
        capturedEpoch <= proof.toEpoch &&
        currentEpoch === proof.toEpoch
      ) {
        return currentEpoch;
      }
    } catch {
      // The database mutation remains the final gate when the epoch is unreadable.
      return undefined;
    }
    return undefined;
  }, []);

  const mayRebindCapturedEpoch = useCallback((binding: CapturedConversationSaveScope): boolean => {
    return binding.allowEpochRebind && stateEpochRef.current === binding.epochPromise &&
      isCapturedViewCurrent(binding);
  }, [isCapturedViewCurrent]);

  /**
   * Verify `epochPromise` still matches the db at completion: a load that
   * raced a clear discards its payload (the epoch moved) and re-reads the
   * list instead — stale conversations are never applied to state.
   */
  const epochStillCurrent = useCallback(async (epochPromise: Promise<number>): Promise<boolean> => {
    try {
      const [bound, now] = await Promise.all([epochPromise, readConversationEpoch()]);
      return bound === now;
    } catch {
      return true; // epoch unreadable (no IndexedDB): nothing to gate on
    }
  }, []);

  // Sidebar search (Lumen phase 3). Queries the WHOLE store (searchConversations),
  // never filters the loaded page. `searchResults` is null while no query is set.
  // A sequence number drops responses that arrive after a newer query.
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<ConversationSummary[] | null>(null);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const searchSeq = useRef(0);
  const searchQueryRef = useRef('');
  useEffect(() => {
    searchQueryRef.current = searchQuery;
  }, [searchQuery]);
  // PR #147 PRR-011: refresh-driven re-runs coordinate with the debounce and an
  // in-flight walk instead of always starting a new one.
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightQuery = useRef<string | null>(null);
  const rerunAfterFlight = useRef(false);
  const runSearchRef = useRef<(query: string) => Promise<void>>(async () => {});

  const runSearch = useCallback(async (query: string) => {
    const seq = ++searchSeq.current;
    // This walk starts after any pending mutation, so it already sees it.
    rerunAfterFlight.current = false;
    if (!historyReadyRef.current) {
      // Search reads the whole persisted store. While an owed boot clear is
      // deferred, publishing matches could expose history that replay will
      // remove. The query remains in state and reruns once boot settles.
      inFlightQuery.current = null;
      setSearchResults(null);
      setSearchTruncated(false);
      setIsSearching(false);
      return;
    }
    if (query.trim() === '') {
      inFlightQuery.current = null;
      setSearchResults(null);
      setSearchTruncated(false);
      setIsSearching(false);
      return;
    }
    inFlightQuery.current = query;
    setIsSearching(true);
    try {
      // The cursor stops as soon as a newer search (or a clear) bumps the sequence.
      const { matches, truncated } = await searchConversations(query, {
        isCancelled: () => seq !== searchSeq.current,
      });
      if (!historyReadyRef.current || seq !== searchSeq.current) return;
      setSearchResults(matches.map(toSummary));
      setSearchTruncated(truncated);
    } catch (error) {
      if (seq !== searchSeq.current) return;
      console.error('[useConversations] Failed to search conversations:', error);
      setPersistenceError('Failed to search conversations');
      setSearchResults([]);
      setSearchTruncated(false);
    } finally {
      if (seq === searchSeq.current) {
        inFlightQuery.current = null;
        if (rerunAfterFlight.current) {
          // A save/rename/delete landed while this walk was reading: its
          // read snapshot may predate it, so walk once more to stay current.
          rerunAfterFlight.current = false;
          void runSearchRef.current(searchQueryRef.current);
        } else if (debounceTimer.current === null) {
          // A newer query still inside its debounce window keeps the busy cue:
          // the results this walk produced are already stale for it.
          setIsSearching(false);
        }
      }
    }
  }, []);
  runSearchRef.current = runSearch;

  // Debounce: clearing the query takes effect immediately; typing waits. The
  // shown results are stale from the first keystroke, so isSearching turns on
  // now, not when the query starts.
  useEffect(() => {
    if (!bootComplete) {
      void runSearch(searchQuery);
      return undefined;
    }
    if (searchQuery.trim() === '') {
      void runSearch('');
      return undefined;
    }
    setIsSearching(true);
    const timer = setTimeout(() => {
      debounceTimer.current = null;
      void runSearch(searchQuery);
    }, CONVERSATION_SEARCH_DEBOUNCE_MS);
    debounceTimer.current = timer;
    return () => {
      clearTimeout(timer);
      if (debounceTimer.current === timer) debounceTimer.current = null;
    };
  }, [searchQuery, runSearch, bootComplete]);

  /**
   * Keep an active search in step with a mutation (rename, delete, save):
   * - a debounced query still pending runs now (its timer is cleared, so it
   *   does not run twice);
   * - an identical walk already in flight is not restarted; it is re-run once
   *   when it finishes, because its read may predate the mutation;
   * - otherwise the current query runs now.
   */
  const refreshActiveSearch = useCallback(() => {
    const query = searchQueryRef.current;
    if (query.trim() === '') return;
    if (debounceTimer.current !== null) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
      void runSearch(query);
    } else if (inFlightQuery.current === query) {
      rerunAfterFlight.current = true;
    } else {
      void runSearch(query);
    }
  }, [runSearch]);

  // PR #147 PRR-005: bumped by every list refresh; a "Load more" (or an older
  // refresh) that resolves after a newer refresh discards its stale result.
  const listGeneration = useRef(0);

  // Load conversation list from Dexie on mount
  const refreshConversations = useCallback(async (
    binding?: Pick<CapturedConversationSaveScope, 'profilePrefix' | 'databaseName'>
  ) => {
    if (!historyReadyRef.current) return;
    if (binding !== undefined && !matchesCurrentStore(binding)) return;
    const generation = ++listGeneration.current;
    try {
      const list = await listConversations(0, pageSize);
      const total = await countConversations();
      if (generation !== listGeneration.current) return;
      if (binding !== undefined && !matchesCurrentStore(binding)) return;
      setConversations(list.map(toSummary));
      setHasMore(list.length < total);
      setPersistenceError(null);
      // Keep an active search in step with renames, deletes and new saves.
      refreshActiveSearch();
    } catch (error) {
      if (binding !== undefined && !matchesCurrentStore(binding)) return;
      console.error('[useConversations] Failed to load conversations:', error);
      setPersistenceError('Failed to load conversations');
    }
  }, [pageSize, refreshActiveSearch]);

  // Load more conversations for pagination
  const loadMore = useCallback(async () => {
    if (!historyReadyRef.current || isLoadingMore) return;
    try {
      setIsLoadingMore(true);
      const generation = listGeneration.current;
      const more = await listConversations(conversations.length, pageSize);
      // A refresh (rename/save/delete) replaced the first page while this page
      // was loading: its offset no longer lines up, so drop it.
      if (generation !== listGeneration.current) return;
      if (more.length > 0) {
        const total = await countConversations();
        if (generation !== listGeneration.current) return;
        // Defensive de-duplication by id on top of the generation check; hasMore
        // counts only the rows actually added (review round 4, LOW-3).
        const loadedIds = new Set(conversations.map(c => c.id));
        const fresh = more.filter(c => !loadedIds.has(c.id));
        setConversations(prev => {
          const seen = new Set(prev.map(c => c.id));
          return [...prev, ...fresh.filter(c => !seen.has(c.id)).map(toSummary)];
        });
        setHasMore(conversations.length + fresh.length < total);
      } else {
        setHasMore(false);
      }
      setPersistenceError(null);
    } catch (error) {
      console.error('[useConversations] Failed to load more conversations:', error);
      setPersistenceError('Failed to load more conversations');
    } finally {
      setIsLoadingMore(false);
    }
  }, [conversations.length, pageSize, isLoadingMore]);

  /**
   * Rename a conversation's title.
   *
   * @param id - Conversation ID to rename
   * @param newTitle - New title string
   * @returns true when the rename landed; false when the write FAILED (error
   *   banner surfaced) or when the epoch gate aborted it as a deliberate
   *   silent no-op (reviewer round 2 F-a, restoring the documented
   *   conversations.ts contract: a stale write is discarded, not errored)
   */
  const renameConversation = useCallback(async (id: string, newTitle: string): Promise<boolean> => {
    const binding = captureSaveBinding();
    const renamed = await sequenceConversationMutation(async () => {
      const stateEpoch = await resolveCapturedEpoch(binding);
      if (stateEpoch === undefined || !matchesCurrentStore(binding)) return false;
      try {
        const applied = await updateConversation(id, { title: newTitle, updatedAt: Date.now() }, {
          stateEpoch,
          profilePrefix: binding.profilePrefix,
          databaseName: binding.databaseName,
        });
        if (applied && isCapturedViewCurrent(binding)) setPersistenceError(null);
        return applied;
      } catch (error) {
        console.error('[useConversations] Failed to rename conversation:', error);
        if (isCapturedViewCurrent(binding)) setPersistenceError('Failed to rename conversation');
        return false;
      }
    });
    if (renamed) await refreshConversations(binding);
    return renamed;
  }, [captureSaveBinding, isCapturedViewCurrent, refreshConversations, resolveCapturedEpoch]);

  useEffect(() => {
    if (!isInitialized.current) {
      isInitialized.current = true;
      let cancelled = false;
      let replaySettled = false;
      (async () => {
        try {
          // Boot protocol (R4-2/R6-4): the automatic legacy-conversation
          // adoption and the pending-clear replay run BEFORE the first
          // conversation load. Both are self-arbitrating no-ops when nothing
          // is pending / Web Locks are unavailable.
          await maybeAutoMigrateLegacyConversations();
          if (cancelled) return;
          let replay = await replayPendingConversationClear();
          while (replay.deferred && !cancelled) {
            // A transient writer/repair deferral must settle before history is
            // exposed. Retry independently of inactivity auto-clear or another
            // storage notification; unmount cancels the loop.
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
            if (cancelled) return;
            replay = await replayPendingConversationClear();
          }
          if (cancelled) return;
          replaySettled = true;
          historyReadyRef.current = true;
          setHistoryReady(true);
          bindFreshEpoch();
          // Verify THIS load's own epoch binding at completion (a later
          // rebind by a select must not mask a stale init).
          const epochPromise = stateEpochRef.current;
          await refreshConversations();
          if (cancelled) return;
          // Restore last conversation on load
          const list = await listConversations(0, 1);
          if (cancelled) return;
          if (list.length > 0) {
            const last = list[0];
            if (!(await epochStillCurrent(epochPromise))) {
              // A clear raced the init: drop the stale restore and re-read.
              await refreshConversations();
              return;
            }
            if (cancelled) return;
            setCurrentConversationIdBoth(last.id);
            setCurrentMessages(last.messages);
          }
        } catch (error) {
          if (cancelled) return;
          console.error('[useConversations] Failed to initialize conversations:', error);
          setPersistenceError('Failed to load conversations');
        } finally {
          // Consumers that hold the session-active shared lock (notably the
          // inactivity watcher) must wait until pending-clear replay settles.
          if (!cancelled) {
            // Finishing the boot attempt is not proof that history is safe to
            // publish. A rejection before replay settles leaves the search
            // fence closed while the persistence error is surfaced.
            historyReadyRef.current = replaySettled;
            setBootComplete(true);
          }
        }
      })();
      return () => {
        cancelled = true;
        // React StrictMode replays setup→cleanup→setup in development. Allow
        // the second setup to initialize after the first async chain is cancelled.
        isInitialized.current = false;
      };
    }
  }, [refreshConversations, bindFreshEpoch, epochStillCurrent]);

  /**
   * Select a conversation by ID and load its messages. The db epoch is bound
   * BEFORE the fetch and verified at completion — a load that raced a clear
   * is discarded and the list re-read (R5-3).
   * @param id - Conversation ID to load
   */
  const selectConversation = useCallback(async (id: string) => {
    if (!historyReadyRef.current) return;
    if (currentConversationIdRef.current === id) {
      if (pendingSelectionRef.current !== undefined) {
        selectionRequestRef.current += 1;
        pendingSelectionRef.current = undefined;
        setIsSelectingConversation(false);
      }
      return;
    }
    const request = ++selectionRequestRef.current;
    const viewIdentity = viewIdentityRef.current;
    pendingSelectionRef.current = request;
    setIsSelectingConversation(true);
    const store = currentStoreBinding();
    const selectionIsCurrent = () =>
      pendingSelectionRef.current === request &&
      selectionRequestRef.current === request &&
      viewIdentityRef.current === viewIdentity &&
      matchesCurrentStore(store);

    try {
      // Reopening a recently interrupted conversation must read after its
      // admitted terminal save, even when the IndexedDB commit is still held.
      const loaded = await sequenceConversationMutation(async () => {
        if (!selectionIsCurrent()) return undefined;
        const epochPromise = readConversationEpoch();
        const conv = await getConversation(id);
        return { conv, epochPromise };
      });
      if (!loaded || !selectionIsCurrent()) return;
      const { conv, epochPromise } = loaded;
      if (conv && !(await epochStillCurrent(epochPromise))) {
        if (selectionIsCurrent()) {
          await refreshConversations(store);
        }
        return;
      }
      if (!selectionIsCurrent()) return;
      if (conv) {
        replaceViewIdentity();
        stateEpochRef.current = epochPromise;
        setCurrentConversationIdBoth(conv.id);
        setCurrentMessages(conv.messages);
      }
      setPersistenceError(null);
    } catch (error) {
      if (!selectionIsCurrent()) return;
      console.error('[useConversations] Failed to load conversation:', error);
      setPersistenceError('Failed to load conversation');
    } finally {
      if (pendingSelectionRef.current === request) {
        pendingSelectionRef.current = undefined;
        setIsSelectingConversation(false);
      }
    }
  }, [replaceViewIdentity, epochStillCurrent, refreshConversations]);

  /**
   * Clear current conversation state to start a new chat. The fresh state
   * binds the CURRENT db epoch (R6-2): a brand-new pre-clear chat therefore
   * aborts on save after an epoch bump, exactly like loaded history, while a
   * post-clear new chat saves normally.
   */
  const newChat = useCallback(() => {
    invalidateCurrentView();
    setCurrentConversationIdBoth(undefined);
    setCurrentMessages([]);
    bindFreshEpoch();
  }, [bindFreshEpoch, invalidateCurrentView]);

  /**
   * Save messages to Dexie, targeting a SPECIFIC conversation id.
   *
   * S1 fix: the `conversationId` param is the OWNING id captured at send time
   * (not the live `currentConversationId`). This breaks the stale-closure race
   * where an in-flight stream's onDone would save the switched-to
   * conversation's messages into the switched-FROM conversation. Callers
   * capture the owning id once (in ChatPage.handleSend) and pass it through
   * runGeneration to onDone/onError. When `conversationId` is undefined (no
   * prior conversation), a new conversation is created and its id returned via
   * the ref + state setters so subsequent saves target it.
   *
   * S3 fix: transient `isStreaming` is stripped before writing so a saved
   * mid-stream snapshot never persists a blinking-cursor flag.
   *
   * @param conversationId - Owning conversation ID (captured at send time);
   *   undefined creates a new conversation.
   * @param messages - ChatMessage array to save
   * @param mode - Inference mode ('server' or 'wllama')
   * @param modelUsed - Model identifier string
   * @param onCreate - Optional callback receiving the created conversation id
   *   when a new conversation is created (lets the caller re-point its owning
   *   id + the active conversation atomically).
   */
  const saveMessagesForBinding = useCallback(async (
    binding: CapturedConversationSaveScope,
    conversationId: string | undefined,
    messages: ChatMessage[],
    mode: 'server' | 'wllama',
    modelUsed: string,
    onCreate?: (newId: string) => void | boolean
  ): Promise<void> => {
    if (binding.blockedAtCapture) return;
    const persisted = stripTransientFlags(messages);
    if (persisted.length === 0) return;

    const saved = await sequenceConversationMutation(async (): Promise<boolean> => {
      if (!matchesCurrentStore(binding)) return false;
      const stateEpoch = await resolveCapturedEpoch(binding);
      if (stateEpoch === undefined) {
        if (mayRebindCapturedEpoch(binding)) bindFreshEpoch();
        else if (isCapturedViewCurrent(binding)) {
          setPersistenceError('Conversation history changed. Open a conversation or start a new chat before saving.');
        }
        return false;
      }
      if (!matchesCurrentStore(binding)) return false;

      const now = Date.now();
      const existing = conversationId ? await getConversation(conversationId) : undefined;
      if (!matchesCurrentStore(binding)) return false;

      // A deleted owner must never be recreated by a terminal save.
      if (conversationId !== undefined && !existing) {
        if (isCapturedViewCurrent(binding)) setPersistenceError('Failed to save conversation');
        return false;
      }

      const firstUserMsg = persisted.find((message) => message.role === 'user');
      const title = existing?.title ?? (firstUserMsg
        ? firstUserMsg.content.slice(0, 50) + (firstUserMsg.content.length > 50 ? '...' : '')
        : 'New conversation');
      const storeBinding = {
        stateEpoch,
        profilePrefix: binding.profilePrefix,
        databaseName: binding.databaseName,
      };

      try {
        if (conversationId === undefined) {
          const newConversation: Conversation = {
            id: (typeof crypto !== 'undefined' && crypto.randomUUID)
              ? crypto.randomUUID()
              : Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
            title,
            messages: persisted,
            createdAt: now,
            updatedAt: now,
            mode,
            modelUsed,
          };
          const applied = await createConversation(newConversation, storeBinding);
          if (!applied) {
            if (mayRebindCapturedEpoch(binding)) bindFreshEpoch();
            return false;
          }
          if (!matchesCurrentStore(binding)) return true;

          let callbackAllowsAdoption: boolean | void;
          try {
            callbackAllowsAdoption = onCreate?.(newConversation.id);
          } catch (error) {
            console.error('[useConversations] Failed to notify created conversation:', error);
            callbackAllowsAdoption = false;
          }
          if (
            callbackAllowsAdoption !== false &&
            isCapturedViewCurrent(binding) &&
            currentConversationIdRef.current === conversationId
          ) {
            setCurrentConversationIdBoth(newConversation.id);
          }
        } else {
          const applied = await updateConversation(conversationId, {
            messages: persisted,
            updatedAt: now,
          }, storeBinding);
          if (!applied) {
            if (mayRebindCapturedEpoch(binding)) bindFreshEpoch();
            return false;
          }
        }
      } catch (error) {
        if (!matchesCurrentStore(binding)) return false;
        console.error('[useConversations] Failed to save conversation:', error);
        if (isCapturedViewCurrent(binding)) setPersistenceError('Failed to save conversation');
        return false;
      }

      if (isCapturedViewCurrent(binding)) setPersistenceError(null);
      return true;
    });

    // Sidebar refresh is intentionally outside the mutation sequencer; a slow
    // list/search read must not hold up writes to other conversation owners.
    if (saved) await refreshConversations(binding);
  }, [
    bindFreshEpoch,
    isCapturedViewCurrent,
    mayRebindCapturedEpoch,
    refreshConversations,
    resolveCapturedEpoch,
    setCurrentConversationIdBoth,
  ]);

  const saveMessages = useCallback<SaveConversation>((
    conversationId,
    messages,
    mode,
    modelUsed,
    onCreate
  ) => saveMessagesForBinding(
    captureSaveBinding(true),
    conversationId,
    messages,
    mode,
    modelUsed,
    onCreate
  ), [captureSaveBinding, saveMessagesForBinding]);

  const captureConversationSaveScope = useCallback((): ConversationSaveScope => {
    const binding = captureSaveBinding();
    return {
      save: (conversationId, messages, mode, modelUsed, onCreate) =>
        saveMessagesForBinding(binding, conversationId, messages, mode, modelUsed, onCreate),
      isCurrentView: () => isCapturedViewCurrent(binding),
      mutationsAreSequenced: true,
    };
  }, [captureSaveBinding, isCapturedViewCurrent, saveMessagesForBinding]);
  /**
   * Delete a conversation by ID. If the deleted conversation is the current one,
   * clears currentConversationId and currentMessages.
   *
   * @param id - Conversation ID to delete
   * @returns true when deleted, false when the delete FAILED (error banner
   *   surfaced) or when the epoch gate aborted it as a deliberate silent
   *   no-op (reviewer round 2 F-a, restoring the documented
   *   conversations.ts contract: the caller discards its stale state
   *   instead of surfacing an error — current state is kept and no banner
   *   fires, because nothing actually went wrong)
   */
  const removeConversation = useCallback(async (id: string): Promise<boolean> => {
    const binding = captureSaveBinding();
    const removesBoundOwner = currentConversationIdRef.current === id;
    const deleted = await sequenceConversationMutation(async () => {
      if (!matchesCurrentStore(binding)) return false;
      const stateEpoch = await resolveCapturedEpoch(binding);
      if (stateEpoch === undefined) return false;
      try {
        let committedEpoch: number | undefined;
        const applied = await deleteConversation(id, {
          stateEpoch,
          profilePrefix: binding.profilePrefix,
          databaseName: binding.databaseName,
          onCommittedEpoch: (epoch) => { committedEpoch = epoch; },
        });
        if (!matchesCurrentStore(binding)) return applied;
        if (!applied) return false;
        const sameView = isCapturedViewCurrent(binding);
        // The committed edge belongs to the view that admitted this delete.
        // Navigation can replace the live view while its transaction is open.
        // Its old turn still owns its final save, provided the target was
        // unrelated and the transaction proved the exact epoch transition.
        if (!binding.blockedAtCapture && !removesBoundOwner && committedEpoch === stateEpoch + 1) {
          const previous = binding.view.localDeleteEpochProof;
          const contiguous = previous?.toEpoch === stateEpoch &&
            previous.profilePrefix === binding.profilePrefix &&
            previous.databaseName === binding.databaseName;
          binding.view.localDeleteEpochProof = {
            profilePrefix: binding.profilePrefix,
            databaseName: binding.databaseName,
            fromEpoch: contiguous ? previous.fromEpoch : stateEpoch,
            toEpoch: committedEpoch,
          };
        }
        if (currentConversationIdRef.current === id) {
          invalidateCurrentView();
          setCurrentConversationIdBoth(undefined);
          setCurrentMessages([]);
          stateEpochRef.current = committedEpoch === undefined
            ? readConversationEpoch() : Promise.resolve(committedEpoch);
        } else if (sameView) {
          stateEpochRef.current = committedEpoch === undefined
            ? readConversationEpoch() : Promise.resolve(committedEpoch);
        }
        if (sameView) setPersistenceError(null);
        return true;
      } catch (error) {
        console.error('[useConversations] Failed to delete conversation:', error);
        if (isCapturedViewCurrent(binding)) setPersistenceError('Failed to delete conversation');
        return false;
      }
    });
    if (deleted) await refreshConversations(binding);
    return deleted;
  }, [
    captureSaveBinding, invalidateCurrentView, isCapturedViewCurrent,
    refreshConversations, resolveCapturedEpoch, setCurrentConversationIdBoth,
  ]);

  /**
   * Reset ALL in-memory conversation state and bind a fresh epoch (the
   * post-reset constructor, R6-2): list, current id/messages, pagination,
   * search, and any in-flight load generation.
   */
  const resetAllConversationState = useCallback(() => {
    invalidateCurrentView();
    listGeneration.current += 1;
    setConversations([]);
    setCurrentConversationIdBoth(undefined);
    setCurrentMessages([]);
    setHasMore(false);
    setIsLoadingMore(false);
    searchSeq.current += 1;
    setSearchResults(null);
    setSearchTruncated(false);
    setIsSearching(false);
    bindFreshEpoch();
  }, [bindFreshEpoch, invalidateCurrentView, setCurrentConversationIdBoth]);

  /**
   * Clear EVERY conversation of the active profile (issue #34 item 6p,
   * AC6): the full conv-protocol clear — locks-first workstation
   * arbitration (busy/active colleagues defer with NOTHING persisted), then
   * the pending record (the cross-tab storage event), then one epoch
   * transaction emptying the whole table (not a 50-row page). On success
   * the in-memory state resets with a fresh epoch. Returns {deferred: true}
   * when the clear was deferred (the re-arm poll retries it).
   */
  const clearAllConversations = useCallback(async (): Promise<{ cleared: boolean } | { deferred: true }> => {
    const result = await clearAllConversationsInDb(getProfilePrefix());
    if ('cleared' in result && result.cleared) {
      resetAllConversationState();
    }
    return result;
  }, [resetAllConversationState]);

  // Cross-tab reset (R4-3): another tab cleared — run THIS tab's in-tab
  // reset (cancel streams via the session-clear bus, drop all state with a
  // fresh epoch). The db clear itself belongs to the clearing tab.
  useEffect(() => onConversationsCleared(() => {
    void (async () => {
      await runClearHandlers();
      resetAllConversationState();
    })();
  }), [resetAllConversationState]);

  // Local clear path: a storage event never fires in the WRITING tab, so the
  // bus's cleared notice (dispatched by requestSessionClear after the db
  // clear completed) drives this tab's own in-memory reset.
  useEffect(() => onSessionCleared(() => {
    resetAllConversationState();
  }), [resetAllConversationState]);

  return {
    conversations,
    currentConversationId,
    currentMessages,
    setCurrentMessages,
    // Exposed so ChatPage can adopt a send-time-created conversation id as
    // both the owning id (for the in-flight stream) and the active id.
    setCurrentConversationId: setCurrentConversationIdBoth,
    selectConversation,
    newChat,
    saveMessages,
    captureConversationSaveScope,
    removeConversation,
    clearAllConversations,
    refreshConversations,
    renameConversation,
    hasMore,
    loadMore,
    isLoadingMore,
    persistenceError,
    clearPersistenceError,
    searchQuery,
    setSearchQuery,
    searchResults,
    searchTruncated,
    isSearching,
    isInitialized: bootComplete,
    historyReady,
    isSelectingConversation,
  };
}
