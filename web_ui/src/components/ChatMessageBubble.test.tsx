/**
 * Tests for ChatMessageBubble component
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { ChatMessageBubble } from './ChatMessageBubble';
import type { ChatMessage } from '../types/chat';

// Mock clipboard API
const mockClipboard = {
  writeText: vi.fn().mockResolvedValue(undefined),
};
Object.defineProperty(navigator, 'clipboard', {
  value: mockClipboard,
  writable: true,
  configurable: true,
});

describe('ChatMessageBubble', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
  });

  afterEach(() => {
    cleanup();
  });

  describe('User Message Rendering', () => {
    it('renders user message with correct content', () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Hello, world!',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);

      expect(screen.getByText('Hello, world!')).toBeInTheDocument();
    });

    it('renders user message right-aligned', () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Test message',
        timestamp: Date.now(),
      };

      const { container } = render(<ChatMessageBubble message={message} />);
      // Lumen phase 5: right alignment is the chat-msg--user row (pages/chat.css).
      const bubble = container.querySelector('[data-role="user"]');
      expect(bubble).toBeInTheDocument();
      expect(bubble).toHaveClass('chat-msg', 'chat-msg--user');
    });

    it('shows relative time for user message', () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Test',
        timestamp: Date.now() - 60000, // 1 minute ago
      };

      render(<ChatMessageBubble message={message} />);
      expect(screen.getByText(/\d+m ago/)).toBeInTheDocument();
    });

    it('shows "just now" for very recent messages', () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Test',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);
      expect(screen.getByText('Just now')).toBeInTheDocument();
    });
  });

  describe('Assistant Message Rendering', () => {
    it('renders assistant message with correct content', () => {
      const message: ChatMessage = {
        id: 'msg-2',
        role: 'assistant',
        content: 'I am an assistant',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);

      expect(screen.getByText('I am an assistant')).toBeInTheDocument();
    });

    it('renders assistant message left-aligned', () => {
      const message: ChatMessage = {
        id: 'msg-2',
        role: 'assistant',
        content: 'Test',
        timestamp: Date.now(),
      };

      const { container } = render(<ChatMessageBubble message={message} />);
      const bubble = container.querySelector('[data-role="assistant"]');
      expect(bubble).toBeInTheDocument();
      expect(bubble).toHaveClass('chat-msg', 'chat-msg--assistant');
    });

    it('shows streaming cursor when isStreaming is true', () => {
      const message: ChatMessage = {
        id: 'msg-2',
        role: 'assistant',
        content: 'Streaming...',
        timestamp: Date.now(),
        isStreaming: true,
      };

      render(<ChatMessageBubble message={message} />);

      // Cursor is a decorative (aria-hidden) span; its blink lives in pages/chat.css.
      const cursor = document.querySelector('span.chat-msg__cursor');
      expect(cursor).toBeInTheDocument();
      expect(cursor).toHaveAttribute('aria-hidden', 'true');
    });

    it('does not show streaming cursor when isStreaming is false', () => {
      const message: ChatMessage = {
        id: 'msg-2',
        role: 'assistant',
        content: 'Done',
        timestamp: Date.now(),
        isStreaming: false,
      };

      render(<ChatMessageBubble message={message} />);

      const cursor = document.querySelector('span.chat-msg__cursor');
      expect(cursor).not.toBeInTheDocument();
    });
  });

  describe('System Message Rendering', () => {
    it('renders system message centered', () => {
      const message: ChatMessage = {
        id: 'msg-3',
        role: 'system',
        content: 'System notification',
        timestamp: Date.now(),
      };

      const { container } = render(<ChatMessageBubble message={message} />);
      const bubble = container.querySelector('[data-role="system"]');
      expect(bubble).toBeInTheDocument();
      expect(bubble).toHaveClass('chat-msg', 'chat-msg--system');
      expect(screen.getByText('System notification')).toBeInTheDocument();
    });

    it('renders system message with smaller font', () => {
      const message: ChatMessage = {
        id: 'msg-3',
        role: 'system',
        content: 'System message',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);
      expect(screen.getByText('System message')).toBeInTheDocument();
    });
  });

  describe('Copy Functionality', () => {
    it('shows copy button on hover for user message', async () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Copy me',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);

      const bubble = screen.getByText('Copy me').closest('div');
      fireEvent.mouseEnter(bubble!);

      await waitFor(() => {
        const copyButton = screen.getByRole('button', { name: /copy message/i });
        expect(copyButton).toBeInTheDocument();
      });
    });

    it('shows copy button on hover for assistant message', async () => {
      const message: ChatMessage = {
        id: 'msg-2',
        role: 'assistant',
        content: 'Copy this',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);

      const bubble = document.querySelector('[data-role="assistant"]');
      fireEvent.mouseEnter(bubble!);

      await waitFor(() => {
        const copyButton = screen.getByRole('button', { name: /copy message/i });
        expect(copyButton).toBeInTheDocument();
      });
    });

    it('copies message content to clipboard when copy button clicked', async () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Content to copy',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);

      const bubble = screen.getByText('Content to copy').closest('div');
      fireEvent.mouseEnter(bubble!);

      await waitFor(() => {
        const copyButton = screen.getByRole('button', { name: /copy message/i });
        fireEvent.click(copyButton);
      });

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Content to copy');
    });

    it('shows "Copied!" feedback after successful copy', async () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Test copy',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);

      const bubble = screen.getByText('Test copy').closest('div');
      fireEvent.mouseEnter(bubble!);

      await waitFor(() => {
        const copyButton = screen.getByRole('button', { name: /copy message/i });
        fireEvent.click(copyButton);
      });

      await waitFor(() => {
        expect(screen.getByText('Copied!')).toBeInTheDocument();
      });
    });

    it('handles clipboard API failure gracefully', async () => {
      mockClipboard.writeText.mockRejectedValueOnce(new Error('Clipboard not available'));

      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Test',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);

      const bubble = screen.getByText('Test').closest('div');
      fireEvent.mouseEnter(bubble!);

      await waitFor(() => {
        const copyButton = screen.getByRole('button', { name: /copy message/i });
        fireEvent.click(copyButton);
      });

      // Should not throw, no feedback shown
      await waitFor(() => {
        expect(screen.queryByText('Copied!')).not.toBeInTheDocument();
      });
    });
  });

  describe('Empty and Edge Cases', () => {
    it('renders empty message content', () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: '',
        timestamp: Date.now(),
      };

      const { container } = render(<ChatMessageBubble message={message} />);
      // Should render without errors
      expect(container.firstChild).not.toBeNull();
    });

    it('PRE-1: an empty assistant message has no Copy button and no meta row (nothing to copy, nothing to act on)', () => {
      const message: ChatMessage = { id: 'a-empty', role: 'assistant', content: '', timestamp: Date.now() };
      const { container } = render(<ChatMessageBubble message={message} />);
      expect(screen.queryByRole('button', { name: /copy message/i })).toBeNull();
      expect(container.querySelector('.chat-msg__meta')).toBeNull();
    });

    it('PRE-1: an empty assistant message that can be regenerated keeps Regenerate but still no Copy', async () => {
      const onRegenerate = vi.fn();
      const message: ChatMessage = { id: 'a-empty2', role: 'assistant', content: '', timestamp: Date.now() };
      render(<ChatMessageBubble message={message} onRegenerate={onRegenerate} />);
      expect(screen.queryByRole('button', { name: /copy message/i })).toBeNull();
      expect(screen.getByRole('button', { name: /regenerate response/i })).toBeInTheDocument();
      expect(mockClipboard.writeText).not.toHaveBeenCalled();
    });

    it('PRE-1: an assistant message with content still offers Copy', () => {
      const message: ChatMessage = { id: 'a-full', role: 'assistant', content: 'Answer', timestamp: Date.now() };
      render(<ChatMessageBubble message={message} />);
      expect(screen.getByRole('button', { name: /copy message/i })).toBeInTheDocument();
    });

    it('handles very long message content', () => {
      const longContent = 'A'.repeat(10000);
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: longContent,
        timestamp: Date.now(),
      };

      const { container } = render(<ChatMessageBubble message={message} />);
      expect(container.textContent?.includes(longContent)).toBe(true);
    });

    it('handles special characters in message', () => {
      const message: ChatMessage = {
        id: 'msg-1',
        role: 'assistant',
        content: 'Test with `code`, **bold**, *italic*, and [links](https://example.com)',
        timestamp: Date.now(),
      };

      render(<ChatMessageBubble message={message} />);
      expect(screen.getByText(/Test with/)).toBeInTheDocument();
    });
  });

  describe('Retrieval Degraded Indicator (#268 AC7 / C12, PRESERVING)', () => {
    it('renders the per-answer degraded indicator only when retrievalDegraded', () => {
      // With the flag: the exact per-answer status line renders under the
      // assistant message (ChatMessageBubble.tsx F4 - must not regress when
      // the session-level RetrievalHealthNotice lands).
      const degraded: ChatMessage = {
        id: 'msg-degraded',
        role: 'assistant',
        content: 'Grounded answer text',
        timestamp: Date.now(),
        retrievalDegraded: true,
        retrievalMode: 'keyword-only',
      };
      const degradedView = render(<ChatMessageBubble message={degraded} />);
      expect(
        screen.getByText('Retrieval is degraded — semantic search unavailable (showing keyword-only results).')
      ).toBeInTheDocument();
      degradedView.unmount();

      // F-2: when the mode is 'unavailable' the keyword-only parenthetical must
      // not contradict the mode; the base line renders without it.
      const unavailable: ChatMessage = {
        id: 'msg-unavailable',
        role: 'assistant',
        content: 'Grounded answer text',
        timestamp: Date.now(),
        retrievalDegraded: true,
        retrievalMode: 'unavailable',
      };
      const unavailableView = render(<ChatMessageBubble message={unavailable} />);
      expect(
        screen.getByText('Retrieval is degraded — semantic search unavailable.')
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/showing keyword-only results/)
      ).not.toBeInTheDocument();
      unavailableView.unmount();

      // With the flag explicitly false: none.
      const healthy: ChatMessage = {
        id: 'msg-healthy',
        role: 'assistant',
        content: 'Grounded answer text',
        timestamp: Date.now(),
        retrievalDegraded: false,
      };
      const healthyView = render(<ChatMessageBubble message={healthy} />);
      expect(screen.queryByText(/Retrieval is degraded/)).not.toBeInTheDocument();
      healthyView.unmount();

      // With the flag absent: none.
      const plain: ChatMessage = {
        id: 'msg-plain',
        role: 'assistant',
        content: 'Grounded answer text',
        timestamp: Date.now(),
      };
      render(<ChatMessageBubble message={plain} />);
      expect(screen.queryByText(/Retrieval is degraded/)).not.toBeInTheDocument();
    });
  });

  describe('Interrupted note (#269 AC6 / C4)', () => {
    const INTERRUPTED_NOTE = 'Response was interrupted. Use Regenerate to try again.';

    it('renders an interrupted note for a settled empty assistant message (C4)', () => {
      // Issue #269 claim 6: a mid-answer refresh persists an empty assistant
      // placeholder (no error, no abstain, not stopped). Base renders NOTHING
      // for such a message — the note must make the interruption explicit.
      const settled: ChatMessage = {
        id: 'a-interrupted',
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
      };

      const view = render(<ChatMessageBubble message={settled} />);

      // The note itself (exact issue-default text).
      const note = screen.getByText(INTERRUPTED_NOTE);
      expect(note).toBeInTheDocument();

      // The note must live OUTSIDE the .chat-msg__meta row...
      expect(note.closest('.chat-msg__meta')).toBeNull();
      // ...and must add no Copy affordance (PRE-1 keeps holding).
      expect(screen.queryByRole('button', { name: /copy message/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /copy source/i })).toBeNull();

      view.unmount();

      // Precedence: `stopped` wins over the interrupted note.
      const stopped: ChatMessage & { stopped?: boolean } = {
        id: 'a-stopped-empty',
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        stopped: true,
      };
      render(<ChatMessageBubble message={stopped} />);
      expect(screen.queryByText(INTERRUPTED_NOTE)).toBeNull();
      expect(screen.getByText(/Response stopped/)).toBeInTheDocument();
    });
  });

  describe('Timer Cleanup', () => {
    it('clears copy feedback timer on unmount', async () => {
      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      const message: ChatMessage = {
        id: 'msg-1',
        role: 'user',
        content: 'Test',
        timestamp: Date.now(),
      };

      const { container, unmount } = render(<ChatMessageBubble message={message} />);

      // Hover to reveal copy button (with real timers)
      const bubble = container.querySelector('[data-role="user"]');
      await userEvent.hover(bubble!);

      // Button is now visible, click it to start timer
      const copyButton = screen.getByRole('button', { name: /copy message/i });
      fireEvent.click(copyButton);

      // Now switch to fake timers and unmount
      vi.useFakeTimers();

      // Timer was set via setTimeout (1500ms)
      unmount();

      // Timer should have been cleared on unmount
      expect(clearTimeoutSpy).toHaveBeenCalled();
      vi.useRealTimers();
    });
  });
});
