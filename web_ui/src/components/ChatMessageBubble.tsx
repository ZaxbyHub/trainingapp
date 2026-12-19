/**
 * Single message bubble component.
 * Displays a chat message with appropriate styling based on role.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatMessage } from '../types/chat';
import { MarkdownRenderer } from './MarkdownRenderer';
import { PackProvenance } from './PackProvenance';
import { SourceCitation } from './SourceCitation';
import { LearnPanel } from './LearnPanel';
import { GroundingBadge } from './GroundingBadge';
import { ClinicalDisclaimer } from './ClinicalDisclaimer';
import { SAFETY_NOTICE_TEXT } from '../lib/rag/safety-notice';
import { formatRelativeTime } from '../utils/relativeTime';
import { markdownToPlainText } from '../lib/markdown/plain-text';
import { Banner, Button, Icon } from '../ui';
import '../pages/chat.css';

/** True when the content carries at least one markdown shape the plain-text
 *  transform would render differently from the raw source (review PRR-005).
 *  Deliberately generous: any structural marker or emphasis character. */
const HAS_MARKDOWN_SHAPE = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|`{3,})|[*_`~[\]|]/;

function hasMarkdownShape(content: string): boolean {
  return HAS_MARKDOWN_SHAPE.test(content);
}

interface ChatMessageBubbleProps {
  message: ChatMessage;
  /** When set, renders a Regenerate action (last assistant message only). */
  onRegenerate?: () => void;
  /** S8: current timestamp tick from the parent, so relative-time labels
   *  recompute every 60s instead of freezing at first paint. The prop change
   *  defeats React.memo so formatRelativeTime re-runs. */
  now?: number;
  /** D6 (issue #82): "Open in training" deep link (Learn panel buttons). */
  onOpenTraining?: (target: { packId?: string; slideId: string }) => void;
}

export const ChatMessageBubble: React.FC<ChatMessageBubbleProps> = React.memo(({ message, onRegenerate, now, onOpenTraining }) => {
  // S8: recompute the label whenever `now` changes. Falling back to Date.now()
  // keeps one-off renders (tests, direct usage) correct.
  const relativeLabel = formatRelativeTime(message.timestamp, now);
  const [copied, setCopied] = useState(false);
  const [copiedSource, setCopiedSource] = useState(false);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySourceFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyFeedbackTimerRef.current !== null) {
        clearTimeout(copyFeedbackTimerRef.current);
      }
      if (copySourceFeedbackTimerRef.current !== null) {
        clearTimeout(copySourceFeedbackTimerRef.current);
      }
    };
  }, []);

  // #35 C4: the default Copy writes a PLAIN-TEXT rendition of ASSISTANT
  // messages — users paste into editors that want the prose, not `**bold**`
  // markers. User/system messages are copied BYTE-IDENTICAL (the transform is
  // assistant-only): user input may legitimately contain markdown-shaped
  // characters (backticked code terms, snake_case, *emphasis*) that are
  // displayed verbatim and must copy verbatim. The raw markdown source stays
  // reachable through the distinct Copy-source action below (assistant
  // messages only; see handleCopySource).
  const handleCopy = useCallback(async () => {
    try {
      const payload =
        message.role === 'assistant' ? markdownToPlainText(message.content) : message.content;
      // PRE-1 (review round): content that renders to nothing (whitespace-only
      // or markdown-only markup) must not clobber the clipboard with ''.
      if (payload === '') return;
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      if (copyFeedbackTimerRef.current !== null) {
        clearTimeout(copyFeedbackTimerRef.current);
      }
      copyFeedbackTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyFeedbackTimerRef.current = null;
      }, 1500);
    } catch {
      console.warn('[ChatMessageBubble] Clipboard write failed');
    }
  }, [message.content, message.role]);

  // #35 C4: distinct affordance for the raw markdown source (byte-identical
  // `message.content`) — rendered on assistant messages only, since user
  // message content is already plain text.
  const handleCopySource = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopiedSource(true);
      if (copySourceFeedbackTimerRef.current !== null) {
        clearTimeout(copySourceFeedbackTimerRef.current);
      }
      copySourceFeedbackTimerRef.current = setTimeout(() => {
        setCopiedSource(false);
        copySourceFeedbackTimerRef.current = null;
      }, 1500);
    } catch {
      console.warn('[ChatMessageBubble] Clipboard write failed');
    }
  }, [message.content]);

  // PRE-1: an empty message has nothing to copy (it would write '' to the clipboard).
  const copyButton = message.content === '' ? null : (
    <Button
      variant="ghost"
      size="sm"
      className="chat-msg__action"
      onClick={handleCopy}
      aria-label={copied ? 'Copied to clipboard' : 'Copy message'}
    >
      <Icon name={copied ? 'check' : 'copy'} size={16} />
      {copied ? 'Copied!' : 'Copy'}
    </Button>
  );

  // #35 C4: the raw-source action only makes sense when the content carries
  // markdown shapes (review round PRR-005: a plain-prose answer renders
  // identically under both actions, so the second button would be an
  // unexplained duplicate); an empty message has nothing to copy.
  const copySourceButton =
    message.role === 'assistant' && message.content !== '' && hasMarkdownShape(message.content) ? (
      <Button
        variant="ghost"
        size="sm"
        className="chat-msg__action"
        onClick={handleCopySource}
        aria-label={copiedSource ? 'Copied source to clipboard' : 'Copy source'}
      >
        <Icon name={copiedSource ? 'check' : 'copy'} size={16} />
        {copiedSource ? 'Copied!' : 'Copy source'}
      </Button>
    ) : null;

  if (message.role === 'user') {
    return (
      <div className="chat-msg chat-msg--user" data-role="user" data-message-id={message.id}>
        <div className="chat-msg__bubble">
          <div className="chat-msg__text">{message.content}</div>
          {message.images && message.images.length > 0 && (
            <div className="chat-msg__images">
              {message.images.map((img) => (
                <img
                  key={img.id}
                  src={img.dataUrl}
                  alt={img.fileName || 'attached image'}
                  className="chat-msg__image"
                />
              ))}
            </div>
          )}
        </div>
        <div className="chat-msg__meta">
          <span className="chat-msg__time">{relativeLabel}</span>
          {copyButton}
        </div>
      </div>
    );
  }

  if (message.role === 'system') {
    return (
      <div className="chat-msg chat-msg--system" data-role="system">
        <div className="chat-msg__system">{message.content}</div>
      </div>
    );
  }

  // Assistant message — full-width prose on the canvas (no card).
  return (
    <div
      className="chat-msg chat-msg--assistant"
      data-role="assistant"
      data-message-id={message.id}
      data-request-id={message.requestId}
      data-retrieval-mode={message.retrievalMode}
      data-stage-total-ms={message.stageTimings?.total}
    >
      {message.abstain ? (
        // F2: distinct abstention state. The pipeline deliberately did NOT
        // answer because it found no usable evidence, so we never show the
        // model's content or copy/citation actions.
        <div role="status" aria-live="polite" className="chat-msg__note">
          {message.abstainReason === 'retrieval_degraded'
            ? 'Retrieval is degraded (semantic search unavailable) and no relevant passages were found.'
            : 'Insufficient evidence in the knowledge base to answer this question.'}
          {message.retrievalMode && <span data-testid="retrieval-mode"> Retrieval mode: {message.retrievalMode}.</span>}
          {message.retryAvailable && onRegenerate && (
            <Button variant="ghost" size="sm" onClick={onRegenerate} aria-label="Retry retrieval" data-testid="retrieval-retry">
              Retry
            </Button>
          )}
        </div>
      ) : message.error ? (
        <>
          {/* #269 (AC9): keep the streamed partial visible — non-empty content
              renders ABOVE the error banner (never inside it), so the answer
              the user already watched stream in does not disappear behind the
              error card. */}
          {message.content !== '' && (
            <div className="chat-msg__body">
              <MarkdownRenderer content={message.content} isStreaming={message.isStreaming} />
            </div>
          )}
          {/* S6: structured error card. The error message is stored on the
              dedicated `error` field (NOT injected into content, which would be
              parsed as markdown and could linkify/mangle). The Try-again button
              only renders when onRegenerate is present (M4) — otherwise the card
              just reports the failure. Banner(danger) keeps role="alert". */}
          <Banner
            tone="danger"
            title="Something went wrong while answering."
            action={
              onRegenerate ? (
                <Button variant="secondary" size="sm" onClick={onRegenerate} aria-label="Try again">
                  <Icon name="rotate-ccw" size={16} />
                  Try again
                </Button>
              ) : undefined
            }
          >
            <span className="chat-msg__error-detail">{message.error}</span>
          </Banner>
        </>
      ) : (
        <>
          {/* A7: an empty assistant message (Stop before first token, or a
              placeholder that never received content) renders only the
              cursor while streaming, and nothing at all once settled — no
              bordered box, no Copy button that copies "". */}
          {message.content === '' && !message.isStreaming ? null : (
            <div className="chat-msg__body">
              <MarkdownRenderer content={message.content} isStreaming={message.isStreaming} />
              {message.isStreaming && <span className="chat-msg__cursor" aria-hidden="true" />}
            </div>
          )}
          {/* #269 (AC6/AC12): interruption note for a SETTLED assistant
              message — either an empty placeholder that never completed (a
              mid-answer refresh persisted the empty placeholder) or a
              checkpointed partial (interrupted:true). Lives outside the
              .chat-msg__meta row and adds no Copy affordance; `stopped` wins
              (its own note below). */}
          {!message.isStreaming && !message.stopped && (message.content === '' || message.interrupted === true) && (
            <div className="chat-msg__note">Response was interrupted. Use Regenerate to try again.</div>
          )}
          {/* #269 (AC7/AC8): the user stopped this answer — the note renders
              under the content and wins over the interrupted note. */}
          {!message.isStreaming && message.stopped && (
            <div className="chat-msg__note">Response stopped</div>
          )}
          {/* #440: an affected answer that is not flagged degraded (e.g. vector-only)
              still states the mode that actually ran. */}
          {!message.retrievalDegraded && message.retrievalMode && message.retrievalMode !== 'hybrid' && (
            <div role="status" aria-live="polite" className="chat-msg__retrieval-note">
              <span data-testid="retrieval-mode">Retrieval mode: {message.retrievalMode}.</span>
            </div>
          )}
          {/* F4: non-blocking indicator when only keyword search was available. */}
          {message.retrievalDegraded && (
            <div role="status" aria-live="polite" className="chat-msg__degraded">
              Retrieval is degraded — semantic search unavailable{message.retrievalMode === 'keyword-only' ? ' (showing keyword-only results)' : ''}.
              {message.retrievalMode && <span data-testid="retrieval-mode"> Retrieval mode: {message.retrievalMode}.</span>}
              {message.retryAvailable && onRegenerate && (
                <Button variant="ghost" size="sm" onClick={onRegenerate} aria-label="Retry retrieval" data-testid="retrieval-retry">
                  Retry
                </Button>
              )}
            </div>
          )}
          {/* PRE-1: a settled empty reply with no Regenerate action would leave a
              meta row holding only a timestamp under nothing; omit it. */}
          {message.content === '' && !message.isStreaming && !onRegenerate ? null : (
          <div className="chat-msg__meta">
            <span className="chat-msg__time">{relativeLabel}</span>
            {/* #365 (WI4): a safety-branch refusal gets no copy/copy-source
                affordances (the refusal body is not quotable answer content);
                Regenerate stays - re-running the classifier on retry is a
                pinned behavior. */}
            {message.safety ? null : copyButton}
            {message.safety ? null : copySourceButton}
            {onRegenerate && (
              <Button
                variant="ghost"
                size="sm"
                className="chat-msg__action"
                onClick={onRegenerate}
                aria-label="Regenerate response"
              >
                <Icon name="rotate-ccw" size={16} />
                Regenerate
              </Button>
            )}
          </div>
          )}
          {/* Issue #365 (WI4): a safety-branch refusal replaces the
              provenance badge with an explicit safety notice (never "General
              knowledge" beside a deterministic refusal - plan-critic r1
              BLOCKER-2 shape) and suppresses pack provenance/citations/learn
              (there are none; the guards make the intent explicit). */}
          {message.safety ? (
            <div role="status" aria-live="polite" className="chat-msg__note" data-testid="safety-notice">
              {SAFETY_NOTICE_TEXT}
            </div>
          ) : (
            /* C5 (issue #72): per-answer provenance badge (above the
               citations it describes); accessible, never color-only. */
            <GroundingBadge grounding={message.grounding} />
          )}
          {/* #34 item 3: aggregate in-chat pack-version provenance, above the
              citation pills it summarizes. Renders nothing without
              pack-attributed citations, and is suppressed when the engine
              labeled the answer grounding:'general' — the degraded-floor path
              can emit pack-attributed citations beside a "General knowledge"
              badge, and the repo treats general as no-provenance-surfaces
              (learn is suppressed for general in three places); suppresses the
              same collision for the chip (PRR-006, PR #263 review round). */}
          {message.grounding !== 'general' && <PackProvenance citations={message.citations} />}
          {/* F7: prefer structured numbered citations; fall back to legacy
              sources string array for older persisted messages. */}
          {message.citations && message.citations.length > 0 ? (
            <SourceCitation citations={message.citations} />
          ) : (
            message.sources && message.sources.length > 0 && <SourceCitation sources={message.sources} />
          )}
          {/* D6 (issue #82): "where to learn this" deep links, rendered after
              the citations they are derived from. */}
          {message.learn && message.learn.length > 0 && (
            <LearnPanel learn={message.learn} onOpenTraining={onOpenTraining} />
          )}
        </>
      )}
      {/* Issue #365 (WI4) AC2: the clinical disclaimer renders with EVERY
          assistant answer (normal, streamed, abstain, error) - below the
          body and provenance, above nothing. It is assistant-only (this is
          inside the assistant return), so user/system bubbles never carry it
          and the normal copy path is byte-identical. */}
      <ClinicalDisclaimer />
    </div>
  );
});

ChatMessageBubble.displayName = 'ChatMessageBubble';
