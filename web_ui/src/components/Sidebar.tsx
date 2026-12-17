import { isElectron } from '../lib/desktop-session';
import { useEffect, useId, useRef } from 'react';
import { Button, Icon, IconButton, SideNav, useAppShell, type SideNavItem } from '../ui';
import { SidebarConversationItem } from './SidebarConversationItem';
import { CONVERSATION_QUERY_MAX_LENGTH } from '../db/conversation-query';
import { SidebarConnectionChip } from './SidebarConnectionChip';
import '../layouts/shell.css';

interface SidebarConversation {
  id: string;
  title: string;
  updatedAt: string;
}

export type SidebarPage = 'chat' | 'documents' | 'training' | 'medical' | 'settings';

interface SidebarProps {
  currentConversationId?: string;
  conversations?: SidebarConversation[];
  currentPage?: string;
  onNewChat: () => void;
  onSelectConversation: (id: string) => void;
  onNavigate: (page: SidebarPage) => void;
  onRenameConversation?: (id: string, newTitle: string) => void;
  /**
   * May return a promise. Resolving `false` or rejecting is the explicit failure
   * signal that expires the delete's pending focus rescue; any other resolution
   * keeps it until the row actually leaves the list.
   */
  onDeleteConversation?: (id: string) => void | Promise<boolean | void>;
  hasMore?: boolean;
  onLoadMore?: () => void;
  /** Conversation search (whole store, see useConversations). Omit to hide the field. */
  searchQuery?: string;
  onSearchChange?: (query: string) => void;
  /** null while no search is active; otherwise the matches (newest first). */
  searchResults?: SidebarConversation[] | null;
  /** More matches exist than were returned. */
  searchTruncated?: boolean;
  /** A search is pending or running: the shown results are not yet current. */
  isSearching?: boolean;
  /** Footer connection chip target (Settings > model connection); no chip without it. */
  onOpenModelSettings?: () => void;
}

/** Primary destinations, at the TOP of the sidebar (design-language.md section 5). */
export const PRIMARY_NAV: readonly (SideNavItem & { id: SidebarPage })[] = [
  { id: 'chat', label: 'Chat', icon: 'message-square' },
  { id: 'documents', label: 'Documents', icon: 'file-text' },
  { id: 'training', label: 'Training', icon: 'layers' },
  { id: 'medical', label: 'Medical Training', icon: 'book-open' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
];

const isSidebarPage = (id: string): id is SidebarPage => PRIMARY_NAV.some((item) => item.id === id);

/**
 * Sidebar body rendered inside the AppShell: primary navigation first, then the
 * "Conversations" section (New chat + list). In the 64px rail only the nav icons
 * and a New chat icon button remain. In the drawer, starting a new chat or
 * choosing a conversation closes the drawer.
 */
export function Sidebar({
  currentConversationId,
  conversations = [],
  currentPage = 'chat',
  onNewChat,
  onSelectConversation,
  onNavigate,
  onRenameConversation,
  onDeleteConversation,
  hasMore,
  onLoadMore,
  searchQuery = '',
  onSearchChange,
  searchResults = null,
  searchTruncated = false,
  isSearching = false,
  onOpenModelSettings,
}: SidebarProps) {
  const { collapsed, drawer, closeDrawer } = useAppShell();
  const headingId = useId();
  const searchId = useId();
  const searching = searchResults !== null;
  // Busy only while a query is set (clearing is immediate, never "busy").
  const busy = isSearching && searchQuery.trim() !== '';
  // Stale results while a search is pending are made INACTIVE (inert): not
  // clickable or focusable, which is what lets shell.css dim them (inactive UI is
  // exempt from WCAG 1.4.3). Never applied while focus is inside the list (a
  // re-run triggered by a save while the user is keyboarding through results),
  // so focus is never dropped; those rows simply stay at full contrast.
  const listRef = useRef<HTMLDivElement>(null);
  const newChatRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (busy && !list.contains(document.activeElement)) list.setAttribute('inert', '');
    else list.removeAttribute('inert');
  }, [busy]);
  const shown = searchResults ?? conversations;

  // Review round 4, LOW-2: confirming a delete unmounts the focused row, so focus
  // would fall to <body>. Remember where the row was; once the list no longer
  // contains it, focus the next row's select button, else the previous one, else
  // the search field (or New chat when there is no search field).
  //
  // The entry is dropped once one non-deferred attempt has been made (whether or
  // not focus landed), when the user moved on, or when the delete explicitly
  // failed (resolved false or rejected). A delete that resolves successfully does
  // NOT drop it: the row may leave `shown` later (an active search refreshes
  // asynchronously after the delete settles). While the list is inert (a search
  // re-run is in flight) the rescue is deferred and retried on the next
  // shown/busy change, because focus() on an inert row is a silent no-op.
  //
  // Not every success is observable: when the delete succeeds but the follow-up
  // refresh fails, or the callback returns void, there is no signal either way.
  // The entry then waits until the row actually leaves `shown`, and rescues focus
  // only if it is still on <body> at that point.
  const pendingDeleteFocus = useRef<{ id: string; index: number } | null>(null);
  const deleteConversation = (id: string) => {
    const entry = { id, index: shown.findIndex((c) => c.id === id) };
    pendingDeleteFocus.current = entry;
    const expire = () => {
      if (pendingDeleteFocus.current === entry) pendingDeleteFocus.current = null;
    };
    // Void return: no failure signal, so the entry waits for the row to leave.
    // Still invoked synchronously, but a synchronous throw counts as a rejection.
    let outcome: Promise<boolean | void>;
    try {
      outcome = Promise.resolve(onDeleteConversation?.(id));
    } catch (error) {
      outcome = Promise.reject(error);
    }
    outcome.then((deleted) => {
      if (deleted === false) expire();
    }, expire);
  };
  useEffect(() => {
    const pending = pendingDeleteFocus.current;
    if (!pending) return;
    if (shown.some((c) => c.id === pending.id)) return; // row not gone yet
    const active = document.activeElement;
    if (active && active !== document.body) {
      pendingDeleteFocus.current = null; // the user already moved on
      return;
    }
    const list = listRef.current;
    if (list?.closest('[inert]')) return; // deferred: retried when busy clears
    const rows = Array.from(list?.querySelectorAll<HTMLElement>('.app-conv__select') ?? []).filter(
      (el) => !el.closest('[inert]')
    );
    const target =
      rows[Math.min(Math.max(pending.index, 0), rows.length - 1)] ??
      document.getElementById(searchId) ??
      newChatRef.current?.querySelector<HTMLElement>('button') ??
      null;
    target?.focus();
    pendingDeleteFocus.current = null; // one attempt only, even if focus did not land
  }, [shown, busy, searchId]);
  const clearSearch = () => {
    onSearchChange?.('');
    document.getElementById(searchId)?.focus();
  };

  const startNewChat = () => {
    onNewChat();
    if (drawer) closeDrawer('navigate');
  };
  const selectConversation = (id: string) => {
    onSelectConversation(id);
    if (drawer) closeDrawer('navigate');
  };

  return (
    <>
      <SideNav
        label="Main navigation"
        items={isElectron() ? PRIMARY_NAV : PRIMARY_NAV.filter(item => item.id !== 'medical')}
        activeId={currentPage}
        onNavigate={(id) => {
          if (isSidebarPage(id)) onNavigate(id);
        }}
      />
      {collapsed ? (
        <div className="app-sidebar__rail-actions">
          <IconButton icon="plus" aria-label="New chat" onClick={startNewChat} />
        </div>
      ) : (
        <section className="app-sidebar__conversations" aria-labelledby={headingId}>
          <div ref={newChatRef} className="app-sidebar__section-head">
            <h2 id={headingId} className="app-sidebar__section-title">
              Conversations
            </h2>
            <Button size="sm" variant="secondary" onClick={startNewChat}>
              <Icon name="plus" size={16} />
              New chat
            </Button>
          </div>
          {onSearchChange ? (
            <div className="app-sidebar__search" role="search">
              <label htmlFor={searchId} className="ui-visually-hidden">
                Search conversations
              </label>
              <div className="app-sidebar__search-box">
                {busy ? (
                  <span className="ui-spinner app-sidebar__search-icon" aria-hidden="true" data-testid="search-spinner" />
                ) : (
                  <Icon name="search" size={16} className="app-sidebar__search-icon" />
                )}
                <input
                  id={searchId}
                  type="search"
                  className="ui-input ui-focusable app-sidebar__search-input"
                  placeholder="Search conversations"
                  autoComplete="off"
                  maxLength={CONVERSATION_QUERY_MAX_LENGTH}
                  spellCheck={false}
                  value={searchQuery}
                  onChange={(e) => onSearchChange(e.target.value)}
                  onKeyDown={(e) => {
                    // Escape clears a non-empty search (and stops there); on an empty
                    // field it falls through, e.g. to close the drawer.
                    if (e.key === 'Escape' && searchQuery !== '') {
                      e.preventDefault();
                      e.stopPropagation();
                      onSearchChange('');
                    }
                  }}
                />
                {searchQuery !== '' ? (
                  <IconButton
                    icon="x"
                    size="sm"
                    aria-label="Clear search"
                    className="app-sidebar__search-clear"
                    onClick={clearSearch}
                  />
                ) : null}
              </div>
              <p className="ui-visually-hidden" role="status">
                {/* Never announce a count for results that are about to be replaced. */}
                {busy ? 'Searching…' : searching
                  ? shown.length === 0
                    ? 'No conversations found'
                    : `${shown.length}${searchTruncated ? ' or more' : ''} conversation${shown.length === 1 && !searchTruncated ? '' : 's'} found`
                  : ''}
              </p>
            </div>
          ) : null}
          <div ref={listRef} className="app-sidebar__list" aria-busy={busy || undefined}>
            {shown.length === 0 ? (
              <p className="app-sidebar__empty">{searching ? 'No conversations match' : 'No conversations yet'}</p>
            ) : (
              shown.map((conversation) => (
                <SidebarConversationItem
                  key={conversation.id}
                  id={conversation.id}
                  title={conversation.title}
                  timestamp={conversation.updatedAt}
                  isSelected={currentConversationId === conversation.id}
                  onSelect={selectConversation}
                  onRename={onRenameConversation || (() => {})}
                  onDelete={deleteConversation}
                />
              ))
            )}
            {searching && searchTruncated ? (
              <p className="app-sidebar__note">Showing the most recent matches. Refine your search to see others.</p>
            ) : null}
            {!searching && conversations.length > 0 && hasMore ? (
              <Button size="sm" variant="ghost" className="app-sidebar__more" onClick={onLoadMore || (() => {})}>
                Load more
              </Button>
            ) : null}
          </div>
        </section>
      )}
      {onOpenModelSettings ? <SidebarConnectionChip onOpenModelSettings={onOpenModelSettings} /> : null}
    </>
  );
}
