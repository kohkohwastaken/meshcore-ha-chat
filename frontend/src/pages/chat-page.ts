import { LitElement, html, css } from 'lit';
import { keepMenusOnScreen } from '../utils/keep-on-screen';
import { customElement, property, state } from 'lit/decorators.js';
import type { HomeAssistant, PanelConfig, Contact, Channel, ChatMessage } from '../types';
import { MessageStore } from '../chat/message-store';
import { UnreadController, markReadTailKey, pillLabel } from '../chat/unread-controller';
import { buildRenderItems } from '../chat/message-parser';
import { discoverChannelEntity, discoverContactEntity } from '../chat/entity-resolver';
import { sendDirectMessage, sendChannelMessage, getConversationPreviews, deleteConversation, deleteMessage, type ConversationPreview, roomLogin, getRoomStatus, roomForgetPassword, type RoomState } from '../api';
import {
  AT_BOTTOM_THRESHOLD_PX,
  LAZY_LOAD_TRIGGER_PX,
} from '../constants';
import '../components/conversation-list';
import '../components/manage-dialog';
import '../components/message-bubble';
import '../components/message-search';
import { findQuoted, rememberReply } from '../utils/reply-links';
import { collectReactions, findReactionTarget, parseReaction, distanceMetres, formatContact, formatLocation, formatReaction, type ReactionChip } from '../utils/rich-messages';
import { getDevices } from '../api';
import '../components/emoji-picker';
import '../components/share-pickers';
import '../components/contacts-dialog';
import { loadUnverified, watchUnverified } from '../utils/unverified';
import '../components/confirm-dialog';
import '../components/message-panel';
import '../components/spam-dialog';
import type { SpamView } from '../components/spam-dialog';
import { getSpamFilter, getFavourites, setFavourites, favKey } from '../api';
import { EMPTY_SPAM, SPAM_CHANGED, spamChatsFrom, whyBlocked, hitLabel, type ChatKind, type ScopeChat, type SpamHit, type SpamSettings, type SpamTarget } from '../utils/spam-filter';
import '../components/location-map';
import type { PickedLocation } from '../components/share-pickers';
import { DISPLAY_PREFS_EVENT, plainReactionMode, showPendingReactions, timestampFormat } from '../utils/display-prefs';
import { LIMIT_SETTING_EVENT, LOW_BYTES, messageBudget, trackableChannelLimit, type MessageBudget } from '../utils/message-limit';

/** One line describing each login attempt, for the room bar. */
function describeRoomAttempts(tried: Array<{ password: string; route: string; result: string; detail: string }>): string {
  const pw = (p: string) => (p === 'blank' ? 'no password' : p === 'saved' ? 'saved password' : 'your password');
  const limited = tried.find((t) => t.result === 'rate_limited');
  if (limited) {
    const secs = /in (\d+) seconds?/.exec(limited.detail)?.[1];
    return `Your radio's sending limit was reached${secs ? `; try again in ${secs} seconds` : '; try again shortly'}.`;
  }
  return 'Tried: ' + tried.map((t) => `${pw(t.password)} (${t.route}) – ${
    t.result === 'ok' ? 'logged in' : t.result === 'no_reply' ? 'no reply' : `error: ${t.detail}`}`).join('; ') + '.';
}

/** Most characters in one room post (the official app's limit). */
const ROOM_POST_MAX = 150;

@customElement('meshcore-chat-page')
export class ChatPage extends LitElement {
  @property({ type: Object }) hass?: HomeAssistant;
  /** Stable getter for children that need hass without re-rendering on every state change. */
  private _getHass = () => this.hass;
  /** Reactions on each message, by message id (rebuilt every render). */
  private _reactions = new Map<string, ReactionChip[]>();
  private _reactionsFor = (id: string) => this._reactions.get(id) ?? [];
  @state() private _popup: 'emoji' | 'plus' | null = null;
  @state() private _picker: 'location' | 'contact' | null = null;
  @state() private _location: PickedLocation | null = null;
  @state() private _confirmLocation = false;
  /** A contact attached to the message being written. */
  @state() private _contact: { publicKey: string; type: number; name: string } | null = null;
  @state() private _ownContact?: { publicKey: string; name: string };
  /** The message open in the message panel (sheet on phones, side panel on desktop). */
  @state() private _selMsgId: string | null = null;
  /** Shared spam filter settings, and the open spam window, if any. */
  @state() private _spam: SpamSettings = EMPTY_SPAM;
  @state() private _spamView: SpamView | null = null;
  /** This user's favourite chats (saved on the server, so they follow them between devices). */
  @state() private _favourites: string[] = [];
  /** Folded runs of blocked messages the user has opened (first message id). */
  @state() private _spamOpen = new Set<string>();
  private _spamHits = new Map<string, SpamHit>();
  private _spamRuns = new Map<string, number>();
  /** Quotes worked out per message; cleared when the loaded messages change. */
  private _quoteCache = new Map<string, ReturnType<typeof findQuoted>>();
  private _quoteCacheKey = '';

  private _quoteFor = (msg: ChatMessage) => {
    if (!this.selectedId || !this._messageStore) return null;
    const all = this._messageStore.messages;
    const key = `${this.selectedId}|${all.length}|${all[all.length - 1]?.id ?? ''}`;
    if (key !== this._quoteCacheKey) {
      this._quoteCache.clear();
      this._quoteCacheKey = key;
    }
    if (this._quoteCache.has(msg.id)) return this._quoteCache.get(msg.id) ?? null;
    const result = this._computeQuote(msg, all);
    this._quoteCache.set(msg.id, result);
    return result;
  };

  private _computeQuote(msg: ChatMessage, all: ChatMessage[]) {
    const q = findQuoted(msg, this.selectedId!, all);
    if (!q) return null;
    // Replying to a reaction: reactions are hidden from the chat, so show
    // what was reacted to and jump there instead of to the raw reaction.
    const quotedMsg = (q.id ? all.find((m) => m.id === q.id) : undefined)
      ?? ({ id: '', text: q.text, sender: q.sender, timestamp: msg.timestamp } as ChatMessage);
    const r = findReactionTarget(quotedMsg, all, this._isChannelSelected());
    if (!r) return q;
    return r.target
      ? { sender: q.sender, text: `${r.emoji} reacted to ${r.target.sender}: ${r.target.text}`, id: r.target.id }
      : { sender: q.sender, text: `${r.emoji} reacted to an older message`, id: undefined };
  }

  @property({ type: Object }) config?: PanelConfig;
  @property({ type: Array }) conversations: Array<Contact | Channel> = [];
  @property({ type: String }) selectedId: string | null = null;
  @property({ type: Boolean }) narrow = false;
  /**
   * The panel-owned `UnreadController`.
   * chat-page `subscribe`s to it in `connectedCallback` and
   * unsubscribes — but does NOT destroy it — in
   * `disconnectedCallback` (the controller outlives chat-page, which
   * is remounted on tab switch). The badge projection
   * (`_getUnreadCountForSelected`, and `<conversation-list>` via
   * `unread.counts` / `unread.badgeCount`) reads from it directly.
   */
  @property({ attribute: false }) unread!: UnreadController;
  /**
   * Per-entity "last-read" message-ID cursor map.
   * No longer parent-fed — mirrored from `unread.lastRead`
   * by the controller subscription (and an initial sync in
   * `connectedCallback`). Kept as a reactive property so the
   * late-arriving-`lastRead` re-anchor block in `updated()` still
   * sees `changedProperties.has('lastRead')`. Used by
   * `_onConversationSelected` to drive anchor-based open via
   * `MessageStore.switchEntity(entityId, anchor)`, and by
   * `_renderItemsWithDivider` to position the divider AFTER the
   * anchor message. (The read-progress machine that owns this lives
   * in the controller.)
   */
  @property({ type: Object }) lastRead: Record<string, string> = {};

  @state() private _messageStore: MessageStore | null = null;
  /** Unsubscribe handle for the `UnreadController` subscription. */
  private _unsubUnread: (() => void) | null = null;
  @state() private _inputText = '';
  /** The message being replied to; sent as "@[sender] " before the text. */
  @state() private _replyTo: { sender: string; text: string } | null = null;
  @state() private _sending = false;
  private _failedDrafts = new Map<string, string[]>();

  private _draftContext(): string {
    return JSON.stringify([this.config?.entry_id, this.selectedId]);
  }

  private _restoreFailedDraft() {
    if (this._inputText) return;
    const key = this._draftContext();
    const queue = this._failedDrafts.get(key);
    if (!queue?.length) return;
    this._inputText = queue.shift()!;
    if (!queue.length) this._failedDrafts.delete(key);
  }
  @state() private _viewportNarrow = false;
  private _mediaQuery: MediaQueryList | null = null;
  private _mediaHandler: ((e: MediaQueryListEvent) => void) | null = null;
  @state() private _narrowShowMessages = false;
  @state() private _manageOpen = false;
  // Tab the manage dialog opens on: 'contacts' from the list's Manage
  // button, 'channels' from the header scope chip.
  @state() private _manageInitialTab: 'contacts' | 'channels' = 'contacts';
  @state() private _searchOpen = false;
  @state() private _currentEntityId: string | null = null;
  @state() private _conversationResolved = false;
  @state() private _pendingScroll: 'bottom' | 'last-read' | null = null;
  private _scrollInFlight = false;
  private _scrollGuardUntil = 0;
  private _lastMessageCount = 0;
  /**
   * `markReadTailKey` of the buffer at the previous `updated()`. A
   * change without buffer growth (a realtime placeholder replaced by
   * its stored copy) re-runs the at-bottom mark-read check.
   */
  private _lastTailKey: string | null = null;
  /**
   * The per-conversation read-progress machine — the anchor, the grace
   * window, the deferred post-switch mark-read timer, the mark-read
   * dedup guard, and the
   * `markReadFired` lifecycle — moved into `UnreadController`'s
   * `ReadProgress`. chat-page now drives it through `beginConversation`
   * / `endConversation` / `onScrollState` / `onPillJump` /
   * `maybeReanchorOnLateData` and reads the divider position via
   * `dividerAfterGroupIdx`. chat-page still owns the DOM facts
   * (`_isLastMessageVisible`, scroll geometry) and feeds their results
   * into the controller's gates.
   */

  static styles = css`
    .spam-fold { display: flex; justify-content: center; margin: 6px 0; }
    .spam-fold button { font: inherit; font-size: 12.5px; color: var(--secondary-text-color); background: rgba(127, 127, 127, .12);
      border: 1px dashed var(--divider-color, #555); border-radius: 14px; padding: 4px 12px; cursor: pointer; }
    .spam-msgs { opacity: .55; }
    .spam-why { font-size: 11.5px; color: var(--secondary-text-color); margin: -2px 0 6px 12px; }
    .spam-why a { color: var(--primary-color, #03a9f4); }
    .spam-btn { position: relative; }
    .spam-count { position: absolute; top: 2px; right: 0; font-size: 10px; min-width: 14px; height: 14px; line-height: 14px; border-radius: 7px;
      background: var(--warning-color, #ff9800); color: #000; padding: 0 3px; box-sizing: border-box; }

    .room-status {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 400;
      color: var(--secondary-text-color);
    }

    .room-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex: none;
    }

    .room-check {
      font-size: 18px;
    }

    .room-check.attention {
      color: var(--warning-color, #ff9800);
    }

    .room-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin: 8px 12px;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 13px;
      color: var(--primary-text-color);
    }

    .room-bar.info {
      background: rgba(3, 169, 244, 0.1);
      border: 1px solid rgba(3, 169, 244, 0.35);
    }

    .room-bar.warn {
      background: rgba(255, 152, 0, 0.1);
      border: 1px solid rgba(255, 152, 0, 0.4);
    }

    .room-bar-text {
      flex: 1 1 260px;
    }

    .room-pw {
      width: 160px;
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid var(--divider-color, #444);
      background: var(--card-background-color, #1c1c1c);
      color: var(--primary-text-color);
      font: inherit;
    }

    .room-saved {
      font-size: 13px;
      color: var(--secondary-text-color);
    }

    .room-remember {
      display: flex;
      align-items: center;
      gap: 4px;
      font-size: 12px;
      color: var(--secondary-text-color);
    }

    .room-btn {
      border: none;
      border-radius: 6px;
      padding: 6px 12px;
      background: var(--primary-color, #03a9f4);
      color: var(--text-primary-color, #fff);
      font: inherit;
      font-weight: 500;
      cursor: pointer;
    }

    .room-btn.ghost {
      background: none;
      border: 1px solid var(--divider-color, #444);
      color: var(--primary-text-color);
    }

    .room-btn:disabled {
      opacity: 0.5;
      cursor: default;
    }

    :host {
      display: flex;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }

    .chat-layout {
      display: flex;
      width: 100%;
      height: 100%;
      gap: 0;
    }

    .chat-main {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--chat-bg);
    }

    .chat-container {
      flex: 1;
      overflow-y: auto;
      overflow-x: hidden;
      padding: 8px 12px;
      background: var(--chat-bg);
      position: relative;
      /* Disable browser-level scroll anchoring. The lazy-load-older
       * path in _onChatScroll manually preserves scroll position by
       * adding the prepended content height to scrollTop. With the
       * default (overflow-anchor: auto), the browser ALSO shifts
       * scrollTop by the prepended height -- and the two
       * compensations stack, landing the viewport past the divider
       * at the new buffer tail. That misfires mark-read on channel
       * re-entry. See 2026-05-15 unread-clearing investigation. */
      overflow-anchor: none;
    }

    .chat-container::-webkit-scrollbar {
      width: 6px;
    }

    .chat-container::-webkit-scrollbar-track {
      background: transparent;
    }

    .chat-container::-webkit-scrollbar-thumb {
      background: var(--scrollbar-thumb, var(--scrollbar-thumb-color, #c1c1c1));
      border-radius: 3px;
    }

    .input-area {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 8px 12px 10px;
      border-top: 1px solid var(--divider-color, #e0e0e0);
      background: var(--input-bg);
      flex-shrink: 0;
    }

    .composer {
      border: 1px solid var(--input-border);
      border-radius: 14px;
      background: var(--chat-bg);
      overflow: hidden;
      transition: border-color 0.2s;
    }
    .composer:focus-within {
      border-color: var(--primary-color, #03a9f4);
    }

    .composer-strip {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      font-size: 12px;
      border-bottom: 1px solid var(--divider-color, #e0e0e0);
      min-width: 0;
    }
    .composer-strip.contact {
      background: rgba(3, 169, 244, 0.12);
    }
    .composer-strip.location {
      background: rgba(255, 166, 0, 0.14);
    }
    .composer-note.location {
      color: var(--warning-color, #ffa600);
    }
    .tool-button {
      border: none;
      background: none;
      color: var(--secondary-text-color, #727272);
      cursor: pointer;
      padding: 4px;
      border-radius: 50%;
      display: flex;
    }
    .tool-button:hover, .tool-button.on { color: var(--primary-color, #03a9f4); background: rgba(127, 127, 127, 0.15); }
    .tool-button:disabled { opacity: 0.4; cursor: default; }
    .toolbar-spacer { flex: 1; }
    .input-area { position: relative; }
    .popup {
      position: absolute;
      bottom: calc(100% - 4px);
      left: 12px;
      z-index: 20;
      background: var(--card-background-color, #1c1c1c);
      border: 1px solid var(--divider-color, #444);
      border-radius: 12px;
      padding: 8px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
    }
    .popup.menu { display: flex; flex-direction: column; padding: 4px; }
    .popup.menu button {
      background: none; border: none; color: var(--primary-text-color); text-align: left;
      padding: 10px 14px; border-radius: 8px; cursor: pointer; font: inherit;
    }
    .popup.menu button:hover { background: rgba(127, 127, 127, 0.15); }
    .confirm-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.5); z-index: 1000; display: flex; align-items: center; justify-content: center; }
    .confirm { background: var(--card-background-color, #1c1c1c); color: var(--primary-text-color); border-radius: 12px; padding: 16px; width: 340px; max-width: calc(100vw - 32px); }
    .confirm-title { font-weight: 600; font-size: 16px; margin-bottom: 8px; }
    .confirm-text { font-size: 14px; opacity: 0.85; margin-bottom: 14px; }
    .confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }
    .confirm-actions button { padding: 8px 14px; border-radius: 8px; border: none; cursor: pointer; font: inherit; }
    .confirm-actions .primary { background: var(--primary-color, #03a9f4); color: #fff; }
    .confirm-actions .secondary { background: none; color: inherit; border: 1px solid var(--divider-color, #444); }
    .composer-strip.reply {
      background: var(--secondary-background-color, rgba(127, 127, 127, 0.1));
    }
    .strip-icon {
      color: var(--primary-color, #03a9f4);
      flex-shrink: 0;
    }
    .strip-title {
      font-weight: 600;
      white-space: nowrap;
      color: var(--primary-text-color);
    }
    .strip-detail {
      color: var(--secondary-text-color, #727272);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      flex: 1;
      min-width: 0;
    }
    .strip-close {
      border: none;
      background: none;
      color: var(--secondary-text-color, #727272);
      cursor: pointer;
      font-size: 13px;
      padding: 2px 4px;
      flex-shrink: 0;
    }

    .composer-body {
      padding: 6px 8px 6px 12px;
    }

    .composer-toolbar {
      display: flex;
      align-items: center;
      gap: 10px;
      border-top: 1px solid var(--divider-color, #e0e0e0);
      padding-top: 6px;
    }

    .byte-counter {
      margin-left: auto;
      white-space: nowrap;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      color: var(--secondary-text-color, #727272);
      opacity: 0.8;
    }
    .byte-counter.low { color: var(--warning-color, #ff9800); opacity: 1; }
    .byte-counter.over { color: var(--error-color, #db4437); opacity: 1; font-weight: 600; }

    .composer .send-button {
      width: 34px;
      height: 34px;
    }
    .composer .send-button svg {
      width: 17px;
      height: 17px;
    }

    .composer-note {
      font-size: 12px;
      padding: 0 6px;
    }
    .composer-note.low { color: var(--warning-color, #ff9800); }
    .composer-note.over { color: var(--error-color, #db4437); }

    .input-area textarea {
      width: 100%;
      box-sizing: border-box;
      display: block;
      padding: 4px 0 8px;
      border: none !important;
      border-radius: 0;
      background: transparent;
      color: var(--primary-text-color);
      font-size: 14px;
      font-family: inherit;
      resize: none;
      outline: none;
      max-height: 120px;
      min-height: 32px;
      line-height: 1.4;
    }

    .input-area textarea:focus {
      border-color: var(--primary-color, #03a9f4);
    }

    .input-area textarea::placeholder {
      color: var(--secondary-text-color, #727272);
    }

    .input-area textarea:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .send-button {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 44px;
      height: 44px;
      border: none;
      border-radius: 50%;
      background: var(--primary-color, #03a9f4);
      color: #fff;
      cursor: pointer;
      flex-shrink: 0;
      transition: opacity 0.15s, transform 0.15s;
    }

    .send-button:hover {
      opacity: 0.9;
    }

    .send-button:active {
      transform: scale(0.95);
    }

    .send-button:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }

    .send-button svg {
      width: 20px;
      height: 20px;
      /* Optical centering: the right-pointing icon's visual mass sits
         ~2px left of its bounding-box center at this size, so a
         geometrically centered glyph reads as shifted left. */
      transform: translateX(2px);
    }

    .empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100%;
      color: var(--secondary-text-color, #727272);
      text-align: center;
      padding: 32px 16px;
    }

    .empty-icon {
      font-size: 48px;
      margin-bottom: 16px;
      opacity: 0.5;
    }

    .empty-text {
      font-size: 16px;
      margin-bottom: 8px;
    }

    .empty-subtext {
      font-size: 13px;
      opacity: 0.7;
    }

    .error-state {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 12px 16px;
      color: var(--error-color, #db4437);
      font-size: 13px;
      background: rgba(219, 68, 55, 0.08);
      border-radius: 8px;
      margin: 8px 12px;
    }

    .loading-state {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      color: var(--secondary-text-color, #727272);
      font-size: 14px;
      gap: 8px;
    }

    .loading-older {
      display: flex;
      justify-content: center;
      padding: 12px;
    }

    .loading-spinner {
      width: 20px;
      height: 20px;
      border: 2px solid var(--divider-color, #e0e0e0);
      border-top-color: var(--primary-color, #03a9f4);
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }

    @keyframes spin {
      to {
        transform: rotate(360deg);
      }
    }

    .date-separator {
      display: flex;
      align-items: center;
      gap: 12px;
      margin: 16px 0 12px;
      color: var(--secondary-text-color, #727272);
      font-size: 12px;
      font-weight: 500;
    }

    .date-separator::before,
    .date-separator::after {
      content: '';
      flex: 1;
      height: 1px;
      background: var(--divider-color, #e0e0e0);
    }

    .unread-divider {
      display: flex;
      align-items: center;
      gap: 12px;
      margin: 12px 0;
      color: var(--error-color, #db4437);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.3px;
    }

    .unread-divider::before,
    .unread-divider::after {
      content: '';
      flex: 1;
      height: 1px;
      background: var(--error-color, #db4437);
      opacity: 0.5;
    }

    .narrow-header {
      display: flex;
      align-items: center;
      padding: 12px 16px;
      border-bottom: 1px solid var(--divider-color, #e0e0e0);
      background: var(--card-background-color, #fff);
      flex-shrink: 0;
    }

    .back-button {
      padding: 8px 12px;
      border: none;
      background: transparent;
      color: var(--primary-color, #03a9f4);
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      transition: all 0.15s;
    }

    .back-button:hover {
      background: rgba(0, 0, 0, 0.05);
      border-radius: 4px;
    }

    .narrow-conv-name {
      flex: 1;
      font-size: 14px;
      font-weight: 500;
      color: var(--primary-text-color);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Region-scope indicator next to the channel name in the thread
       header. Always visible while a scoped channel is active so the
       user knows what scope they're sending under without opening the
       channel-edit dialog. */
    .scope-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin-left: 8px;
      padding: 1px 8px;
      border: none;
      border-radius: 10px;
      background: var(--secondary-background-color, rgba(127, 127, 127, 0.15));
      color: var(--secondary-text-color);
      font-size: 12px;
      line-height: 18px;
      vertical-align: middle;
      cursor: pointer;
      white-space: nowrap;
    }

    .scope-chip:hover {
      color: var(--primary-text-color);
    }

    .narrow-full {
      width: 100% !important;
    }

    .narrow-list-only {
      width: 100% !important;
    }

    .narrow-list-only meshcore-conversation-list {
      width: 100% !important;
      flex-shrink: 1;
    }

    .header-action-btn.toggle-on {
      color: var(--primary-color, #03a9f4);
      background: rgba(var(--rgb-primary-color, 3, 169, 244), 0.15);
    }

    .conv-menu-wrap {
      position: relative;
      display: inline-flex;
    }

    .conv-menu {
      position: absolute;
      right: 0;
      top: calc(100% + 4px);
      z-index: 50;
      min-width: 230px;
      background: var(--card-background-color, #fff);
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 8px;
      padding: 4px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
    }

    .conv-menu button {
      display: block;
      width: 100%;
      text-align: left;
      padding: 8px 12px;
      border: none;
      border-radius: 6px;
      background: none;
      color: var(--primary-text-color);
      font: inherit;
      font-size: 13px;
      cursor: pointer;
    }

    .conv-menu button.danger {
      color: var(--error-color, #db4437);
    }

    .conv-menu button:disabled {
      color: var(--secondary-text-color);
      cursor: default;
    }

    .conv-menu button:hover:not(:disabled) {
      background: rgba(127, 127, 127, 0.12);
    }

    .chat-header-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-left: auto;
    }

    .header-action-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 32px;
      height: 32px;
      border: none;
      border-radius: 50%;
      background: transparent;
      color: var(--secondary-text-color);
      cursor: pointer;
      transition: all 0.15s;
      font-size: 16px;
    }

    .header-action-btn:hover {
      background: rgba(0, 0, 0, 0.05);
      color: var(--primary-text-color);
    }

    .search-panel {
      width: 300px;
      border-left: 1px solid var(--divider-color, #e0e0e0);
      background: var(--card-background-color, #fff);
      flex-shrink: 0;
      overflow: hidden;
    }

    /* "↓ N new" indicator. Shown when new messages
       arrived while scrolled away from the bottom OR when the buffer
       tail isn't yet the conversation's newest message. Click loads
       any unloaded newer messages, scrolls to bottom, and fires
       mark-read. Sticky-positioned at the bottom of the chat
       container so it sits above the input area while scrolled. */
    .new-messages-indicator {
      position: sticky;
      bottom: 12px;
      /* 'align-self: center' requires a flex parent (chat-
         container is 'display: block'); 'margin: 0 auto' requires a
         block-level element with finite width (button defaults to
         'inline-block'). Both were no-ops. Using left + transform
         works with sticky positioning regardless of parent layout. */
      left: 50%;
      transform: translateX(-50%);
      padding: 6px 14px;
      border: none;
      border-radius: 16px;
      background: var(--primary-color, #03a9f4);
      color: #fff;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
      transition: opacity 0.15s, transform 0.15s;
      z-index: 2;
    }

    .new-messages-indicator:hover {
      opacity: 0.92;
    }

    .new-messages-indicator:active {
      /* Combine the centering transform with the press
         offset. A single 'transform' declaration replaces any prior
         one, so ':active' must restate both. */
      transform: translateX(-50%) translateY(1px);
    }
  `;

  /** Treat as narrow when HA says narrow OR when the viewport is < 600px wide. */
  private get _isNarrow(): boolean {
    return this.narrow || this._viewportNarrow;
  }

  @state() private _previews: Record<string, ConversationPreview> = {};
  @state() private _previewsState: 'loading' | 'ok' | 'error' = 'loading';
  private _previewTimer: ReturnType<typeof setTimeout> | null = null;

  /** Refresh the conversation list's last-message previews (debounced). */
  private _refreshPreviews(delay = 400) {
    if (this._previewTimer) clearTimeout(this._previewTimer);
    this._previewTimer = setTimeout(async () => {
      this._previewTimer = null;
      if (!this.hass) return;
      const previews = await getConversationPreviews(this.hass, this.config?.entry_id);
      if (previews) {
        this._previews = previews;
        this._previewsState = 'ok';
      } else if (this._previewsState !== 'ok') {
        // Keep showing what we had if a later refresh fails.
        this._previewsState = 'error';
      }
    }, delay);
  }

  connectedCallback() {
    super.connectedCallback();
    this._refreshPreviews(0);
    void this._loadSpam();
    void this._loadFavourites();
    window.addEventListener(SPAM_CHANGED, this._onSpam);
    if (this.hass) {
      void loadUnverified(this.hass, this.config?.entry_id);
      watchUnverified(this.hass, this.config?.entry_id);
    }
    window.addEventListener(LIMIT_SETTING_EVENT, this._onLimitSettingChanged);
    window.addEventListener(DISPLAY_PREFS_EVENT, this._onLimitSettingChanged);
    window.addEventListener('pointerdown', this._onOutsidePointer, true);
    if (this.config && !this._messageStore) {
      this._messageStore = new MessageStore(this.config);
      this._messageStore.setOnChange(() => { this.requestUpdate(); this._refreshPreviews(); });
    }
    // Subscribe to the panel-owned UnreadController. Lit
    // commits property bindings before `connectedCallback` runs (same
    // as `this.config` above), so `this.unread` is available here.
    // The controller OUTLIVES chat-page — we subscribe here and
    // unsubscribe (but do NOT destroy) in `disconnectedCallback`.
    if (this.unread && !this._unsubUnread) {
      this._unsubUnread = this.unread.subscribe(() => {
        // Mirror `lastRead` so the late-arriving-anchor block
        // in `updated()` still sees `changedProperties.has('lastRead')`.
        // `ingestBackendData` rebuilds the controller's lastRead map
        // (fresh identity); `clearEntity` does not — so also force a
        // re-render explicitly to keep the badge projection live.
        this.lastRead = this.unread.lastRead;
        this.requestUpdate();
        this._refreshPreviews();
        // A new message may be the first from a manually added contact.
        if (this.hass) void loadUnverified(this.hass, this.config?.entry_id);
      });
      // The subscription only fires on FUTURE mutations — pull the
      // current cursor map in now so the first render is correct.
      this.lastRead = this.unread.lastRead;
      // Register the deferred post-switch re-check handler.
      // The controller owns the post-switch timer (in `ReadProgress`);
      // when it fires, it calls this handler, and chat-page —
      // owning the DOM facts — re-checks at-bottom via
      // `_checkAndMarkReadIfAtBottom`.
      this.unread.onPostSwitchTimerFire(() => this._checkAndMarkReadIfAtBottom());
    }
    // Use matchMedia for reliable viewport-based narrow detection
    // 870px matches HA's own narrow threshold (companion app WebViews report wider CSS viewports)
    this._mediaQuery = window.matchMedia('(max-width: 870px)');
    this._viewportNarrow = this._mediaQuery.matches;
    this._mediaHandler = (e: MediaQueryListEvent) => {
      this._viewportNarrow = e.matches;
    };
    this._mediaQuery.addEventListener('change', this._mediaHandler);
  }

  disconnectedCallback() {
    window.removeEventListener(SPAM_CHANGED, this._onSpam);
    super.disconnectedCallback();
    window.removeEventListener(LIMIT_SETTING_EVENT, this._onLimitSettingChanged);
    window.removeEventListener(DISPLAY_PREFS_EVENT, this._onLimitSettingChanged);
    window.removeEventListener('pointerdown', this._onOutsidePointer, true);
    if (this._previewTimer) { clearTimeout(this._previewTimer); this._previewTimer = null; }
    if (this._messageStore) {
      this._messageStore.destroy();
      this._messageStore = null;
    }
    // Unsubscribe from the UnreadController — but do NOT
    // destroy it. It is panel-owned and outlives chat-page (chat-page
    // is remounted on every tab switch; the controller is not).
    if (this._unsubUnread) {
      this._unsubUnread();
      this._unsubUnread = null;
    }
    // Tear down the active conversation's read-progress state
    // — this clears the controller's deferred post-switch timer so it
    // cannot fire against a torn-down chat-page. The controller itself
    // is NOT destroyed (it outlives chat-page).
    this.unread?.endConversation();
    if (this._mediaQuery && this._mediaHandler) {
      this._mediaQuery.removeEventListener('change', this._mediaHandler);
      this._mediaQuery = null;
      this._mediaHandler = null;
    }
  }

  // ─── Room servers ───────────────────────────────────────────────────
  // Nothing logs in until a room is opened, and only when we have no
  // working login on record. After that the room pushes new posts itself;
  // "Check for new posts" logs in again on request.

  @state() private _rooms: Record<string, RoomState> = {};
  @state() private _roomBusy: string | null = null;
  /** The open room's bar: needs a password, or the last attempt failed. */
  @state() private _roomPrompt: 'password' | 'failing' | null = null;
  @state() private _roomPw = '';
  @state() private _roomRemember = true;
  @state() private _roomNote = '';
  /** Why the last login didn't work, in words. */
  @state() private _roomWhy = '';
  @state() private _roomLimited = false;
  /** Typing a new password instead of using the saved one. */
  @state() private _roomChangePw = false;
  private _roomOpened: string | null = null;

  /** The open conversation when it's a room server. */
  private _selectedRoom(): Contact | null {
    const c = this.conversations.find((x) => 'pubkey_prefix' in x && (x as Contact).pubkey_prefix === this.selectedId) as Contact | undefined;
    return c && c.type === 3 ? c : null;
  }

  private _roomState(room: Contact | null): RoomState | undefined {
    return room ? this._rooms[room.public_key.toLowerCase()] : undefined;
  }

  private async _onRoomOpened() {
    const room = this._selectedRoom();
    const key = room?.public_key.toLowerCase() ?? null;
    if (key === this._roomOpened) return;
    this._roomOpened = key;
    this._roomPrompt = null;
    this._roomNote = '';
    this._roomPw = '';
    this._roomChangePw = false;
    if (!room || !this.hass) return;
    this._rooms = await getRoomStatus(this.hass);
    const st = this._rooms[room.public_key.toLowerCase()];
    // Already logged in before and the last attempt worked: no airtime needed.
    if (st?.access && !st.fails) return;
    void this._roomLogin(room);
  }

  private async _roomLogin(room: Contact, password?: string) {
    if (!this.hass || this._roomBusy) return;
    const key = room.public_key.toLowerCase();
    this._roomBusy = key;
    this._roomNote = '';
    try {
      const r = await roomLogin(this.hass, key, password === undefined ? {} : { password, remember: this._roomRemember }, this.config?.entry_id);
      this._rooms = { ...this._rooms, [key]: { access: r.ok ? r.access : (this._rooms[key]?.access ?? null), last_login: r.ok ? Math.floor(Date.now() / 1000) : (this._rooms[key]?.last_login ?? null), fails: r.fails, remembered: r.remembered } };
      this._roomWhy = describeRoomAttempts(r.tried);
      this._roomLimited = r.tried.some((t) => t.result === 'rate_limited');
      if (r.ok) {
        this._roomPrompt = null;
        this._roomPw = '';
        this._roomChangePw = false;
        void this._messageStore?.refresh();
      } else if (this._roomLimited) {
        this._roomPrompt = 'failing';
      } else {
        // Nothing remembered and the room doesn't know us: just ask. Otherwise it may have changed.
        this._roomPrompt = password === undefined && !r.remembered ? 'password' : 'failing';
      }
    } catch (err) {
      this._roomNote = err instanceof Error ? err.message : String(err);
      this._roomPrompt = 'failing';
    } finally {
      this._roomBusy = null;
    }
  }

  private async _forgetRoomPassword() {
    this._convMenuOpen = false;
    const room = this._selectedRoom();
    if (!room || !this.hass) return;
    await roomForgetPassword(this.hass, room.public_key.toLowerCase());
    this._rooms = await getRoomStatus(this.hass);
  }

  /** "Posts may be delayed / paused": the room re-sent a post because it didn't hear our acknowledgement. */
  private _roomPushHealth(room: Contact): 'ok' | 'delayed' | 'paused' {
    const st = this._roomState(room);
    const since = (st?.last_login ?? 0) * 1000;
    const recent = (this._messageStore?.messages ?? []).filter((m) => !m.isOutgoing && m.roomAuthor && m.timestamp.getTime() > since);
    const repeats = recent.length ? Math.max(...recent.map((m) => m.roomRepeats ?? 0)) : 0;
    return repeats >= 2 ? 'paused' : repeats >= 1 ? 'delayed' : 'ok';
  }

  private _roomCanPost(room: Contact | null): boolean {
    if (!room) return true;
    const a = this._roomState(room)?.access;
    return a === 'read_write' || a === 'admin';
  }

  private _renderRoomStatus() {
    const room = this._selectedRoom();
    if (!room) return '';
    const st = this._roomState(room);
    const busy = this._roomBusy === room.public_key.toLowerCase();
    let dot = '#777';
    let text = 'Not logged in';
    if (busy) { dot = 'var(--primary-color, #03a9f4)'; text = 'Logging in…'; }
    else if (this._roomPrompt === 'failing') { dot = 'var(--warning-color, #ff9800)'; text = 'Login failing'; }
    else if (st?.access) {
      const health = this._roomPushHealth(room);
      const access = st.access === 'admin' ? 'admin' : st.access === 'read_only' ? 'read-only' : 'read-write';
      dot = health === 'ok' && st.access !== 'read_only' ? 'var(--success-color, #4caf50)' : st.access === 'read_only' ? '#9b9b9b' : 'var(--warning-color, #ff9800)';
      text = health === 'paused' ? "Posts paused: the room can't hear your radio"
        : health === 'delayed' ? 'Posts may be delayed'
        : `Last logged in ${st.last_login ? this._agoSecs(st.last_login) : ''} · ${access}${this._roomLastPost() ? ` · last post ${this._roomLastPost()}` : ''}`;
    }
    return html`<div class="room-status"><span class="room-dot" style="background:${dot}"></span>${text}</div>`;
  }

  /** How long ago the newest post from someone else arrived. */
  private _roomLastPost(): string {
    const incoming = (this._messageStore?.messages ?? []).filter((m) => !m.isOutgoing);
    const newest = incoming.length ? Math.max(...incoming.map((m) => m.timestamp.getTime())) : 0;
    return newest ? this._agoSecs(newest / 1000) : '';
  }

  private _agoSecs(secs: number): string {
    const m = Math.max(0, Math.round((Date.now() / 1000 - secs) / 60));
    return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
  }

  private _renderRoomCheck() {
    const room = this._selectedRoom();
    if (!room) return '';
    const st = this._roomState(room);
    const busy = this._roomBusy === room.public_key.toLowerCase();
    const paused = st?.access && this._roomPushHealth(room) === 'paused';
    return html`<button class="header-action-btn room-check ${paused ? 'attention' : ''}" ?disabled=${busy}
      title="Check for new posts (logs in to the room again)" aria-label="Check for new posts"
      @click=${() => this._roomLogin(room)}>⟳</button>`;
  }

  private _renderRoomBar() {
    const room = this._selectedRoom();
    if (!room) return '';
    const st = this._roomState(room);
    const busy = this._roomBusy === room.public_key.toLowerCase();
    const useSaved = !!st?.remembered && !this._roomChangePw;
    const form = useSaved ? html`
      <span class="room-saved">Saved password <span aria-hidden="true">•••••</span> will be used</span>
      <button class="room-btn" ?disabled=${busy} @click=${() => this._roomLogin(room)}>${busy ? 'Logging in…' : 'Log in'}</button>
      <button class="room-btn ghost" ?disabled=${busy} @click=${() => { this._roomChangePw = true; }}>Change</button>` : html`
      <input class="room-pw" type="password" maxlength="15" aria-label="Room password"
        placeholder=${this._roomPrompt === 'password' ? 'Password' : 'New password'}
        .value=${this._roomPw} @input=${(e: Event) => { this._roomPw = (e.target as HTMLInputElement).value; }}
        @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') void this._roomLogin(room, this._roomPw); }} />
      <label class="room-remember"><input type="checkbox" .checked=${this._roomRemember}
        @change=${(e: Event) => { this._roomRemember = (e.target as HTMLInputElement).checked; }} /> Remember</label>
      <button class="room-btn" ?disabled=${busy} @click=${() => this._roomLogin(room, this._roomPw)}>${busy ? 'Logging in…' : 'Log in'}</button>
      ${st?.remembered ? html`<button class="room-btn ghost" @click=${() => { this._roomChangePw = false; this._roomPw = ''; }}>Use saved password</button>` : ''}`;
    if (this._roomPrompt === 'password') {
      return html`<div class="room-bar info"><div class="room-bar-text"><b>This room needs a password.</b> Most rooms use the default guest password <code>hello</code> unless the owner changed it. Up to 15 characters.</div>${form}</div>`;
    }
    if (this._roomPrompt === 'failing') {
      if (this._roomLimited) {
        return html`<div class="room-bar warn"><div class="room-bar-text"><b>Not sent yet.</b> ${this._roomWhy}</div>
          <button class="room-btn ghost" ?disabled=${busy} @click=${() => this._roomLogin(room)}>Try again</button></div>`;
      }
      return html`<div class="room-bar warn"><div class="room-bar-text"><b>Couldn't log in.</b> The room's password may have changed, or the room may be out of reach.${st?.remembered ? ' Your saved password is kept until a new one works.' : ''}${this._roomWhy ? html`<br><small>${this._roomWhy}</small>` : ''}${this._roomNote ? html`<br><small>${this._roomNote}</small>` : ''}</div>
        ${form}${useSaved ? '' : html`<button class="room-btn ghost" ?disabled=${busy} @click=${() => this._roomLogin(room)}>Try again</button>`}</div>`;
    }
    if (st?.access === 'read_only' && !busy) {
      return html`<div class="room-bar warn"><div class="room-bar-text"><b>Logged in read-only.</b> You can read posts but not post. The password may be wrong or may have changed.</div>
        <button class="room-btn ghost" @click=${() => { this._roomPrompt = 'password'; }}>Enter password</button></div>`;
    }
    if (st?.access && this._roomPushHealth(room) === 'paused' && !busy) {
      return html`<div class="room-bar warn"><div class="room-bar-text"><b>Posts paused.</b> The room re-sent posts because it couldn't hear your radio's replies, so it has stopped sending. Check for new posts to start it again.</div>
        <button class="room-btn" @click=${() => this._roomLogin(room)}>⟳ Check for new posts</button></div>`;
    }
    return '';
  }

  updated(changedProperties: Map<string, unknown>) {
    keepMenusOnScreen(this.renderRoot);
    if (changedProperties.has('selectedId') || changedProperties.has('conversations')) void this._onRoomOpened();
    if (changedProperties.has('hass') && this.hass && this._messageStore) {
      this._messageStore.setHass(this.hass);
    }
    if (changedProperties.has('config') && this.config && this._messageStore) {
      this._messageStore.setConfig(this.config);
      // When the panel-header entry switch lands a new
      // config here (entry_id changed), reset chat-page's derived
      // selection state so the user lands on the empty-state
      // placeholder for the new entry until they explicitly pick a
      // conversation.
      //
      // We must clear `this.selectedId = null` from the child here.
      // The parent (`meshcore-chat-panel.ts:_selectDevice`) clears
      // `_pendingChatTarget = null` simultaneously, but
      // `_pendingChatTarget` is normally already null — conversation-
      // list clicks set `chat-page.selectedId` directly without
      // writing back to the parent — and Lit's `.prop=` binding
      // elides null→null assignments (`===` check on the rendered
      // value). So a parent-side `_pendingChatTarget = null → null`
      // does NOT trigger the child's `selectedId` setter, leaving
      // the stale id (e.g., "0") in place against the new entry's
      // unresolved state. Result: `_renderChatArea` renders
      // "Conversation unavailable" instead of "Select a
      // conversation to start", and re-clicking the same id is a
      // no-op because `selectedId` didn't change. Clearing here is
      // safe because the parent's null is already in place — the
      // next parent re-render also re-binds null→null and is the
      // same no-op, so there's no bounce-back.
      const previousConfig = changedProperties.get('config') as PanelConfig | undefined;
      if (previousConfig && previousConfig.entry_id !== this.config.entry_id) {
        this.selectedId = null;
        this._currentEntityId = null;
        this._conversationResolved = false;
        this._pendingScroll = null;
        this._lastMessageCount = 0;
        this._lastTailKey = null;
        // The anchor, the grace window, the deferred
        // post-switch timer, the mark-read dedup guard, and the
        // markReadFired lifecycle all live in the controller now —
        // `endConversation` tears the active conversation's
        // read-progress state down (and clears the deferred timer).
        this.unread.endConversation();
        this._messageStore.switchEntity(null);
        this.dispatchEvent(new CustomEvent('active-entity-changed', {
          detail: { entityId: null },
          bubbles: true,
          composed: true,
        }));
      }
    }
    if (changedProperties.has('selectedId')) {
      this._onConversationSelected();
      if (changedProperties.get('selectedId') !== undefined) { this._replyTo = null; this._location = null; this._contact = null; this._popup = null; this._selMsgId = null; }
    }
    // Late-arriving `lastRead` re-anchor. Handles the fresh-panel-load
    // / entry-switch-immediate-click race where the user picks a
    // conversation before `_loadUnreadCounts` has resolved. At click
    // time `_onConversationSelected` ran with an empty (or stale
    // entry's) `lastRead` map, so the controller captured a null
    // anchor and `_pendingScroll` fell through to 'bottom'. When the
    // data finally arrives (the controller's subscribe callback
    // mirrors `lastRead` here, triggering this `updated()` pass),
    // retroactively capture the anchor and re-execute the scroll.
    //
    // Collaboration, not absorption: chat-page keeps the gate it owns
    // — a conversation is
    // selected and resolved, and no `_pendingScroll` is already queued
    // (avoids racing the legitimate first-render scroll). The
    // controller owns the half it can answer authoritatively (the
    // anchor is still null, mark-read has not fired,
    // `lastRead[entity]` is now populated) inside
    // `maybeReanchorOnLateData`, which re-anchors and returns whether
    // it did. The pending-scroll executor below picks this up on this
    // same render pass.
    if (
      changedProperties.has('lastRead')
      && this._currentEntityId
      && this._conversationResolved
      && this._pendingScroll === null
    ) {
      if (this.unread.maybeReanchorOnLateData(this._currentEntityId)) {
        this._pendingScroll = 'last-read';
      }
    }
    // The auto-select-first-conversation branch was removed entirely.
    // Every entry-point
    // into the chat tab — initial panel mount, switching from another
    // tab back to chat (chat-page is unmounted/remounted on tab
    // switch, so each visit starts fresh), and entry switches via
    // the device dropdown — lands on the "Select a conversation to
    // start" empty-state placeholder. The user explicitly picks
    // from the conversation list. Removing the auto-select makes
    // entry-point behavior uniform and eliminates the entire class
    // of races where lastRead/unreadCounts may not yet be loaded
    // when an automatic selection happens.

    // Handle pending scroll after render — wait until the store finishes loading
    // so we scroll against a fully-rendered message list, not an empty container.
    if (this._pendingScroll) {
      const store = this._messageStore;
      const doneLoading = store && !store.loading;
      if (doneLoading && store.messages.length > 0) {
        this._executeScroll(this._pendingScroll);
        this._pendingScroll = null;
        // Sync message count so the auto-scroll branch below doesn't
        // re-trigger on the same batch of messages that just loaded.
        this._lastMessageCount = store.messages.length;
        this._lastTailKey = markReadTailKey(store.messages);
      } else if (doneLoading && store.messages.length === 0) {
        // No messages in this conversation — nothing to scroll to
        this._pendingScroll = null;
      }
      // else: still loading — keep _pendingScroll for the next update cycle
    } else if (this._messageStore) {
      // New messages arriving doesn't auto-mark-read anymore.
      // _scrollToBottomIfNearEnd is gated on !hasNewerMessages and
      // user-was-at-bottom; it fires _checkAndMarkReadIfAtBottom itself
      // when it actually performs the scroll.
      const currentCount = this._messageStore.messages.length;
      const tailKey = markReadTailKey(this._messageStore.messages);
      if (currentCount > this._lastMessageCount && this._lastMessageCount > 0) {
        this._scrollToBottomIfNearEnd();
      } else if (this._lastMessageCount > 0 && tailKey !== this._lastTailKey) {
        // The tail changed without the buffer growing — a realtime
        // placeholder was replaced by its stored copy. Nothing scrolls,
        // so no scroll event will run the check; run it here. The
        // controller's gates (grace window, last-message-visible,
        // repeat guard) still apply.
        this._checkAndMarkReadIfAtBottom();
      }
      this._lastMessageCount = currentCount;
      this._lastTailKey = tailKey;
    }
  }

  render() {
    // Narrow mode: toggle between conversation list and messages
    if (this._isNarrow) {
      if (this._narrowShowMessages) {
        return html`
          <div class="chat-layout">
            <div class="chat-main narrow-full">
              <div class="narrow-header">
                <button class="back-button" @click=${() => (this._narrowShowMessages = false)}>← Back</button>
                <span class="narrow-conv-name">${this._getConversationName()}${this._renderScopeChip()}${this._renderRoomStatus()}</span>
                <div class="chat-header-actions">
                  ${this._renderRoomCheck()}<button class="header-action-btn" title="Search messages" aria-label="Search messages" @click=${() => { this._searchOpen = !this._searchOpen; }}><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg></button>${this._renderReactionsToggle()}${this._renderSpamButton()}${this._renderConvMenu()}
                </div>
              </div>
              ${this._renderChatArea()}
            </div>
            ${this._renderMessagePanel('sheet')}${this._renderSpamDialog()}
            ${this._renderDeleteConfirm()}
          </div>
        `;
      } else {
        return html`
          <div class="chat-layout narrow-list-only">
            <meshcore-conversation-list
              .conversations=${this.conversations}
              .favourites=${this._favourites}
              @favourite-toggled=${(e: CustomEvent) => void this._toggleFavourite((e.detail as { key: string }).key)}
              .activeId=${this.selectedId}
              .unread=${this.unread}
              .unreadCounts=${this.unread.counts}
              .nodePrefix=${this.config?.node_prefix || null}
              .previews=${this._previews}
              .previewsState=${this._previewsState}
              @retry-previews=${() => { this._previewsState = 'loading'; this._refreshPreviews(0); }}
              @conversation-selected=${(e: CustomEvent) => {
                const newId = e.detail.id;
                if (newId === this.selectedId) {
                  // Re-selecting same conversation — clear stale divider and scroll to bottom
                  this.unread.resetUnreadCountAtSelection();
                  this._pendingScroll = 'bottom';
                }
                this.selectedId = newId;
                this._narrowShowMessages = true;
              }}
              @manage-requested=${() => this._onManageRequested()}
              @add-channel-requested=${() => { this._manageInitialTab = 'channels'; this._manageOpen = true; }}
              @new-chat-requested=${() => { this._newChatOpen = true; }}></meshcore-conversation-list>
              ${this._renderNewChat()}${this._renderDeleteConfirm()}
            ${this._manageOpen ? html`
              <meshcore-manage-dialog
                .hass=${this.hass}
                .entryId=${this.config?.entry_id}
                .narrow=${this.narrow}
                .initialTab=${this._manageInitialTab}
                .channelsOnly=${this._manageInitialTab === 'channels'}
                @manage-closed=${() => this._manageOpen = false}
                @contacts-changed=${this._onContactsChanged}
                @channels-changed=${this._onChannelsChanged}
              ></meshcore-manage-dialog>
            ` : html``}
          </div>
        `;
      }
    }

    // Wide mode: side-by-side
    return html`
      <div class="chat-layout">
        <meshcore-conversation-list
          .conversations=${this.conversations}
          .favourites=${this._favourites}
          @favourite-toggled=${(e: CustomEvent) => void this._toggleFavourite((e.detail as { key: string }).key)}
          .activeId=${this.selectedId}
          .unread=${this.unread}
          .unreadCounts=${this.unread.counts}
          .nodePrefix=${this.config?.node_prefix || null}
          .previews=${this._previews}
              .previewsState=${this._previewsState}
              @retry-previews=${() => { this._previewsState = 'loading'; this._refreshPreviews(0); }}
          @conversation-selected=${(e: CustomEvent) => {
            const newId = e.detail.id;
            if (newId === this.selectedId) {
              // Re-selecting same conversation — clear stale divider and scroll to bottom
              this.unread.resetUnreadCountAtSelection();
              this._pendingScroll = 'bottom';
            }
            this.selectedId = newId;
          }}
          @manage-requested=${() => this._onManageRequested()}
              @add-channel-requested=${() => { this._manageInitialTab = 'channels'; this._manageOpen = true; }}
              @new-chat-requested=${() => { this._newChatOpen = true; }}></meshcore-conversation-list>
              ${this._renderNewChat()}${this._renderDeleteConfirm()}
        <div class="chat-main">
          ${this.selectedId ? html`
            <div class="narrow-header" style="display: flex; align-items: center; padding: 8px 16px;">
              <div style="flex: 1; font-size: 14px; font-weight: 500; color: var(--primary-text-color);">
                ${this._getConversationName()}${this._renderScopeChip()}${this._renderRoomStatus()}
              </div>
              <div class="chat-header-actions">
                ${this._renderRoomCheck()}<button class="header-action-btn" title="Search messages" aria-label="Search messages" @click=${() => { this._searchOpen = !this._searchOpen; }}><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg></button>${this._renderReactionsToggle()}${this._renderSpamButton()}${this._renderConvMenu()}
              </div>
            </div>
          ` : ''}
          ${this._renderChatArea()}
        </div>
        ${this._renderMessagePanel('side')}${this._renderSpamDialog()}
        ${this._searchOpen ? html`
          <div class="search-panel">
            <meshcore-message-search
              .hass=${this.hass}
              .entryId=${this.config?.entry_id}
              .entityId=${this._currentEntityId || undefined}
              .meshNodeName=${this.config?.node_name}
              @result-selected=${this._onSearchResultSelected}
              @search-close=${() => { this._searchOpen = false; }}
            ></meshcore-message-search>
          </div>
        ` : ''}
        ${this._manageOpen ? html`
          <meshcore-manage-dialog
            .hass=${this.hass}
            .entryId=${this.config?.entry_id}
            .narrow=${this.narrow}
            .initialTab=${this._manageInitialTab}
            .channelsOnly=${this._manageInitialTab === 'channels'}
            @manage-closed=${() => this._manageOpen = false}
            @contacts-changed=${this._onContactsChanged}
            @channels-changed=${this._onChannelsChanged}
          ></meshcore-manage-dialog>
        ` : html``}
      </div>
    `;
  }

  private async _loadFavourites(): Promise<void> {
    if (!this.hass) return;
    try { this._favourites = await getFavourites(this.hass); } catch { /* older backend */ }
  }

  private async _toggleFavourite(key: string): Promise<void> {
    if (!this.hass) return;
    const before = this._favourites;
    const next = before.includes(key) ? before.filter((k) => k !== key) : [...before, key];
    this._favourites = next; // show it straight away
    try {
      this._favourites = await setFavourites(this.hass, next);
    } catch (e) {
      this._favourites = before;
      this.dispatchEvent(new CustomEvent('hass-notification', { detail: { message: `Couldn't save favourites: ${(e as { message?: string }).message ?? e}` }, bubbles: true, composed: true }));
    }
  }

  /** The open chat's favourite key, if any. */
  private _selectedFavKey(): string | null {
    const conv = this.conversations.find((c) => ('pubkey_prefix' in c ? (c as Contact).pubkey_prefix : String((c as Channel).channel_idx)) === this.selectedId);
    return conv ? favKey(conv) : null;
  }

  private _onSpam = (e: Event) => { this._spam = (e as CustomEvent<SpamSettings>).detail; };

  private async _loadSpam(): Promise<void> {
    if (!this.hass) return;
    try { this._spam = await getSpamFilter(this.hass); } catch { /* older backend: filter stays off */ }
  }

  /** Every chat, for the spam filter's "Applies to". */
  private _spamChats(): ScopeChat[] {
    return spamChatsFrom(this.conversations as unknown as Array<Record<string, unknown>>);
  }

  private _spamChat(): ScopeChat | undefined {
    if (!this.selectedId) return undefined;
    const kind: ChatKind = this._isChannelSelected() ? 'channel' : this._selectedRoom() ? 'room' : 'dm';
    return this._spamChats().find((c) => c.id === this.selectedId && c.kind === kind)
      ?? { id: this.selectedId, kind, name: this.selectedId };
  }

  private _spamTarget(m: ChatMessage, chat = this._spamChat()): SpamTarget | null {
    if (!chat || m.isOutgoing || m.isSystem) return null;
    const key = chat.kind === 'dm' ? chat.id : chat.kind === 'room' ? m.roomAuthor : undefined;
    return { id: m.id, chatId: chat.id, kind: chat.kind, text: m.text ?? '', sender: m.sender ?? '', key };
  }

  /** Apply the spam filter to the shown messages: drop them, or fold runs into one line. */
  private _applySpam(messages: ChatMessage[]): ChatMessage[] {
    this._spamHits = new Map();
    this._spamRuns = new Map();
    if (this._spam.mode === 'off' || !this._spam.rules.length) return messages;
    const chat = this._spamChat();
    for (const m of messages) {
      const t = this._spamTarget(m, chat);
      const h = t && whyBlocked(this._spam, t);
      if (h) this._spamHits.set(m.id, h);
    }
    if (!this._spamHits.size) return messages;
    if (this._spam.mode === 'hidden') return messages.filter((m) => !this._spamHits.has(m.id));
    const out: ChatMessage[] = [];
    let run: ChatMessage[] = [];
    const marker = (id: string, at: Date): ChatMessage => ({ id, sender: '', text: '', timestamp: at, isOutgoing: false, isSystem: true, raw: '', mentions: [] });
    const flush = () => {
      if (!run.length) return;
      const key = run[0].id;
      this._spamRuns.set(key, run.length);
      out.push(marker(`spam-run:${key}`, run[0].timestamp));
      if (this._spamOpen.has(key)) {
        out.push(...run);
        out.push(marker(`spam-end:${key}`, run[run.length - 1].timestamp));
      }
      run = [];
    };
    for (const m of messages) {
      if (this._spamHits.has(m.id)) run.push(m);
      else { flush(); out.push(m); }
    }
    flush();
    return out;
  }

  private _openSpam(view: SpamView): void {
    this._convMenuOpen = false;
    this._spamView = view;
  }

  private _spamFor(id: string, kind: 'mark' | 'notspam'): void {
    const m = this._messageStore?.messages.find((x) => x.id === id);
    const t = m && this._spamTarget(m);
    if (t) this._openSpam({ kind, target: t });
  }

  private _renderSpamDialog() {
    if (!this._spamView) return html``;
    return html`<meshcore-spam-dialog .hass=${this.hass} .settings=${this._spam} .chats=${this._spamChats()}
      .current=${this._spamChat()} .view=${this._spamView}
      @spam-changed=${(e: CustomEvent) => { this._spam = (e.detail as { settings: SpamSettings }).settings; }}
      @spam-closed=${() => { this._spamView = null; }}></meshcore-spam-dialog>`;
  }

  /** "Spam filter" in the header: shows the mode and how many are hidden here. */
  private _renderSpamButton() {
    if (this._spam.mode === 'off') return html``;
    const chat = this._spamChat();
    const n = (this._messageStore?.messages ?? []).filter((m) => { const t = this._spamTarget(m, chat); return !!t && !!whyBlocked(this._spam, t); }).length;
    return html`<button class="header-action-btn spam-btn" title=${`Spam filter: on${n ? ` · ${n} blocked here` : ''}`} aria-label="Spam filter"
      @click=${() => this._openSpam({ kind: 'settings' })}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4z"/></svg>${n ? html`<span class="spam-count">${n}</span>` : ''}</button>`;
  }

  /** The tapped message's panel: a bottom sheet on phones, a column beside the chat on desktop. */
  private _renderMessagePanel(mode: 'sheet' | 'side') {
    if (!this._selMsgId || !this._messageStore) return html``;
    const msg = this._messageStore.messages.find((m) => m.id === this._selMsgId);
    if (!msg) return html``;
    const contact = msg.isOutgoing
      ? undefined
      : (this.conversations.find((c) => 'pubkey_prefix' in c && (c as Contact).adv_name === msg.sender) as Contact | undefined);
    return html`<meshcore-message-panel
      .message=${msg}
      .mode=${mode}
      .reactions=${this._reactions.get(msg.id) ?? []}
      .getHass=${this._getHass}
      .entryId=${this.config?.entry_id}
      ?isChannel=${this._isChannelSelected()}
      .timestampFormat=${timestampFormat(this.config?.timestamp_format ?? 'relative')}
      .senderConversation=${contact && contact.pubkey_prefix !== this.selectedId ? contact.pubkey_prefix : undefined}
      .replyBlocked=${this._replyBlock(msg)}
      ?spamBlocked=${this._spamHits.has(msg.id)}
      @mark-spam=${(e: CustomEvent) => { e.stopPropagation(); this._spamFor((e.detail as { id: string }).id, 'mark'); }}
      @not-spam=${(e: CustomEvent) => { e.stopPropagation(); this._spamFor((e.detail as { id: string }).id, 'notspam'); }}
      @panel-close=${() => { this._selMsgId = null; }}
      @react-to-message=${(e: CustomEvent) => { e.stopPropagation(); this._onReact(e); }}
      @reply-to-sender=${(e: CustomEvent) => { e.stopPropagation(); this._onReplyToSender(e); }}
      @resend-message=${(e: CustomEvent) => { e.stopPropagation(); this._onResendMessage(e); }}
      @delete-message=${(e: CustomEvent) => { e.stopPropagation(); void this._deleteOne((e.detail as { id: string }).id); }}
      @open-conversation=${(e: CustomEvent) => { e.stopPropagation(); this.selectedId = (e.detail as { id: string }).id; }}
    ></meshcore-message-panel>`;
  }

  private _renderChatArea() {
    if (!this._messageStore || !this.selectedId) {
      return html`
        <div class="empty-state">
          <div class="empty-icon"><svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor" opacity="0.5"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H6l-2 2V4h16v12z"/></svg></div>
          <div class="empty-text">Select a conversation to start</div>
          <div class="empty-subtext">Choose a channel or contact from the list</div>
        </div>
      `;
    }

    if (!this._conversationResolved) {
      return html`
        <div class="empty-state">
          <div class="empty-icon"><svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor" opacity="0.5"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg></div>
          <div class="empty-text">Conversation unavailable</div>
          <div class="empty-subtext">This contact may no longer be added to the node</div>
        </div>
      `;
    }

    // A room re-sends a post it thinks we missed; the stored copy is already
    // shown, so drop the live duplicate.
    let source = this._messageStore.messages;
    if (this._selectedRoom()) {
      const stored = new Set(source.filter((m) => !m.id.startsWith('rt_')).map((m) => m.text));
      source = source.filter((m) => !m.id.startsWith('rt_') || !stored.has(m.text));
    }
    const { visible: messages, reactions } = collectReactions(source, this._isChannelSelected(), {
      keepRaw: this._showReactionMsgs,
      plainMode: plainReactionMode(),
      showPending: showPendingReactions(),
    });
    this._reactions = reactions;
    const renderItems = buildRenderItems(this._applySpam(messages), {
      group_messages: this.config?.group_messages ?? true,
      group_timeout: this.config?.group_timeout ?? 300,
      show_date_separators: this.config?.show_date_separators ?? true,
    });

    const budget = this._budget();
    return html`
      <div class="chat-container" @message-selected=${(e: CustomEvent) => { this._selMsgId = (e.detail as { msg: ChatMessage }).msg.id; }} @jump-to-message=${(e: CustomEvent) => this._findAndHighlightBubble(e.detail.id)}
          @react-to-message=${this._onReact} @reply-to-sender=${this._onReplyToSender} @resend-message=${this._onResendMessage} @delete-message=${(e: CustomEvent) => { this._confirmDeleteReaction = (e.detail as { id: string }).id; }} @scroll=${this._onChatScroll}>
        ${this._renderRoomBar()}
        ${this._messageStore.loadingOlder
          ? html`<div class="loading-older"><div class="loading-spinner"></div></div>`
          : html``}
        ${this._messageStore.error
          ? html`
              <div class="error-state">
                <span><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"/></svg></span>
                <span>${this._messageStore.error}</span>
              </div>
            `
          : html``}
        ${this._messageStore.loading && messages.length === 0
          ? html`
              <div class="loading-state">
                <div class="loading-spinner"></div>
                Loading messages...
              </div>
            `
          : html``}
        ${renderItems.length === 0 && !this._messageStore.loading
          ? html`
              <div class="empty-state">
                <div class="empty-icon"><svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor" opacity="0.5"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm-1 2l5 5h-5V4zM6 20V4h5v7h7v9H6z"/></svg></div>
                <div class="empty-text">No messages yet</div>
                <div class="empty-subtext">Be the first to send a message!</div>
              </div>
            `
          : html``}
        ${this._renderItemsWithDivider(renderItems)}
        ${this._renderNewMessagesIndicator()}
      </div>
      <div class="input-area">
        <div class="composer">
          ${this._replyTo ? html`
            <div class="composer-strip reply">
              <svg class="strip-icon" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z"/></svg>
              <span class="strip-title">Replying to ${this._replyTo.sender}</span>
              <span class="strip-detail">· ${this._replyTo.text}</span>
              <button class="strip-close" aria-label="Cancel reply" @click=${() => { this._replyTo = null; }}>✕</button>
            </div>` : ''}
          ${this._location ? html`
            <div class="composer-strip location">
              <span class="strip-icon loc" aria-hidden="true">📍</span>
              <span class="strip-title">Location</span>
              <span class="strip-detail">· ${this._location.source} · ${this._location.lat.toFixed(5)}, ${this._location.lon.toFixed(5)}</span>
              <button class="strip-close" aria-label="Remove location" @click=${() => { this._location = null; }}>✕</button>
            </div>` : ''}
          ${this._contact ? html`
            <div class="composer-strip contact">
              <span class="strip-icon" aria-hidden="true">👤</span>
              <span class="strip-title">Contact</span>
              <span class="strip-detail">· ${this._contact.name} · ${this._contact.publicKey.slice(0, 6)}…</span>
              <button class="strip-close" aria-label="Remove contact" @click=${() => { this._contact = null; }}>✕</button>
            </div>` : ''}
          <div class="composer-body">
            <textarea
              placeholder=${!this._roomCanPost(this._selectedRoom()) ? (this._roomState(this._selectedRoom())?.access === 'read_only' ? "Read-only: you can't post in this room" : 'Log in to post in this room') : this._location || this._contact ? 'Add a message (optional)...' : 'Type a message...'}
              aria-label="Message text. Press Enter to send, Shift+Enter for newline."
              .value=${this._inputText}
              @input=${(e: Event) => {
                const ta = e.target as HTMLTextAreaElement;
                this._inputText = ta.value;
              }}
              @keydown=${(e: KeyboardEvent) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  this._sendMessage();
                } else if (e.key === 'Escape' && this._popup) {
                  this._popup = null;
                } else if (e.key === 'Escape' && this._replyTo) {
                  this._replyTo = null;
                }
              }}
              ?disabled=${this._sending || !this.selectedId || !this._roomCanPost(this._selectedRoom())}></textarea>
            <div class="composer-toolbar">
              <button class="tool-button ${this._popup === 'plus' ? 'on' : ''}" aria-label="Share location or contact" title="Share location or contact"
                ?disabled=${!this.selectedId}
                @click=${() => { this._popup = this._popup === 'plus' ? null : 'plus'; }}>
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>
              </button>
              <button class="tool-button ${this._popup === 'emoji' ? 'on' : ''}" aria-label="Emoji" title="Emoji"
                ?disabled=${!this.selectedId}
                @click=${() => { this._popup = this._popup === 'emoji' ? null : 'emoji'; }}>
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm3.5-9c.83 0 1.5-.67 1.5-1.5S16.33 8 15.5 8 14 8.67 14 9.5s.67 1.5 1.5 1.5zm-7 0c.83 0 1.5-.67 1.5-1.5S9.33 8 8.5 8 7 8.67 7 9.5 7.67 11 8.5 11zm3.5 6.5c2.33 0 4.31-1.46 5.11-3.5H6.89c.8 2.04 2.78 3.5 5.11 3.5z"/></svg>
              </button>
              <span class="toolbar-spacer"></span>
              <span class="byte-counter ${budget.over ? 'over' : budget.left < LOW_BYTES ? 'low' : ''}"
                title="Bytes left in this message. Accented letters use 2 bytes, most emoji 4 or more.">${budget.over ? budget.left : `${budget.left} left`}</span>
              <button
                class="send-button"
                aria-label="Send message"
                @click=${() => this._sendMessage()}
                ?disabled=${this._sending || !this.selectedId || !this._roomCanPost(this._selectedRoom()) || (!this._inputText.trim() && !this._location && !this._contact) || budget.over}>
                <svg viewBox="0 0 24 24" fill="currentColor"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>
              </button>
            </div>
          </div>
        </div>
        ${this._renderComposerNotes(budget)}
        ${this._renderPopups()}
      </div>
    `;
  }

  /** Whether the open conversation is a channel (sent as "<radio name>: <text>"). */
  private _isChannelSelected(): boolean {
    const conversation = this.conversations.find((c) => ('pubkey_prefix' in c
      ? (c as Contact).pubkey_prefix === this.selectedId
      : String((c as Channel).channel_idx) === this.selectedId));
    return !!conversation && !('pubkey_prefix' in conversation);
  }

  /** Bytes used and left for the text in the send box, as it would be sent. */
  private _budget(): MessageBudget {
    const b = messageBudget(
      this._composedText(this._inputText),
      this._isChannelSelected() ? (this.config?.node_name ?? '') : null,
      trackableChannelLimit(),
    );
    // Room posts: 150 characters, like the official MeshCore app.
    if (this._selectedRoom()) {
      const left = Math.min(b.left, ROOM_POST_MAX - [...this._composedText(this._inputText)].length);
      return { ...b, left, over: left < 0 };
    }
    return b;
  }

  private _onLimitSettingChanged = () => this.requestUpdate();

  /** A press anywhere outside the open + or emoji menu (and its button) closes it. */
  private _onOutsidePointer = (e: Event) => {
    if (this._convMenuOpen && !e.composedPath().some((n) => n instanceof HTMLElement && n.classList.contains('conv-menu-wrap'))) {
      this._convMenuOpen = false;
    }
    if (!this._popup) return;
    const inside = e.composedPath().some((n) => n instanceof HTMLElement
      && (n.classList.contains('popup') || n.classList.contains('tool-button')));
    if (!inside) this._popup = null;
  };

  /** Notes under the box: too long, or a channel message whose repeats can't be detected. */
  private _renderComposerNotes(budget: MessageBudget) {
    if (!this.selectedId) return html``;
    const contactNote = this._contact && this._inputText.trim()
      ? html`<div class="composer-note low" role="status">The MeshCore phone apps only show a contact card when it's sent on its own. With a message, they'll see the contact as a code they can copy.</div>`
      : html``;
    return html`${this._renderLimitNote(budget)}${this._renderLocationNote()}${contactNote}`;
  }

  /** The location warning under the box, plus a note if the spot is inside a zone. */
  private _renderLocationNote() {
    const loc = this._location;
    if (!loc) return html``;
    const zone = this._zoneAt(loc);
    return html`<div class="composer-note location" role="status">
      ${this._isChannelSelected()
        ? 'This is a public channel, so anyone listening can see this location.'
        : 'This shares a GPS position. Anyone who can read this conversation can see it.'}
      ${zone ? html`<br><strong>It's inside your zone "${zone}".</strong>` : ''}
    </div>`;
  }

  /** Name of a Home Assistant zone the location falls in (radius plus GPS accuracy), if any. */
  private _zoneAt(loc: PickedLocation): string | null {
    for (const [id, s] of Object.entries(this.hass?.states ?? {})) {
      if (!id.startsWith('zone.')) continue;
      const a = s.attributes as Record<string, unknown>;
      const lat = Number(a.latitude);
      const lon = Number(a.longitude);
      const radius = Number(a.radius) || 100;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (distanceMetres(lat, lon, loc.lat, loc.lon) <= radius + (loc.accuracy ?? 0)) return String(a.friendly_name ?? id);
    }
    return null;
  }

  /** The message as it would be sent: a location (caption = typed text), or the reply prefix plus text. */
  private _composedText(typed: string): string {
    if (this._location) return formatLocation(this._location.lat, this._location.lon, typed);
    if (this._contact) {
      const token = formatContact(this._contact.publicKey, this._contact.type, this._contact.name);
      return this._replyPrefix() + (typed.trim() ? `${typed} ${token}` : token);
    }
    return this._replyPrefix() + typed;
  }

  private _renderPopups() {
    return html`
      ${this._popup === 'emoji' ? html`<div class="popup" @emoji-picked=${this._insertEmoji}><meshcore-emoji-picker></meshcore-emoji-picker></div>` : ''}
      ${this._popup === 'plus' ? html`<div class="popup menu">
        <button @click=${() => { this._popup = null; this._picker = 'location'; }}>📍 Share location</button>
        <button @click=${() => { this._popup = null; void this._openContactPicker(); }}>👤 Share contact</button>
      </div>` : ''}
      ${this._picker === 'location' ? html`<meshcore-location-picker .hass=${this.hass}
        @close=${() => { this._picker = null; }}
        @location-picked=${(e: CustomEvent) => { this._picker = null; this._replyTo = null; this._contact = null; this._location = e.detail as PickedLocation; this._focusInput(); }}></meshcore-location-picker>` : ''}
      ${this._picker === 'contact' ? html`<meshcore-contact-picker
        .contacts=${this.conversations.filter((c) => 'pubkey_prefix' in c) as Contact[]}
        .own=${this._ownContact}
        @close=${() => { this._picker = null; }}
        @contact-picked=${(e: CustomEvent) => {
          this._picker = null;
          this._location = null;
          this._contact = e.detail as { publicKey: string; type: number; name: string };
          this._focusInput();
        }}></meshcore-contact-picker>` : ''}
      ${this._confirmLocation && this._location ? html`
        <div class="confirm-backdrop" @click=${() => { this._confirmLocation = false; }}>
          <div class="confirm" role="dialog" aria-label="Send location?" @click=${(e: Event) => e.stopPropagation()}>
            <div class="confirm-title">Send this location?</div>
            <meshcore-location-map style="margin-bottom:10px" .getHass=${this._getHass} .lat=${this._location.lat} .lon=${this._location.lon} .label=${this._inputText.trim()}></meshcore-location-map>
            <div class="confirm-text">${this._location.source} · ${this._location.lat.toFixed(5)}, ${this._location.lon.toFixed(5)}<br>
              ${this._isChannelSelected() ? 'Everyone on this channel will see it.' : 'They will see where this is.'}</div>
            <div class="confirm-actions">
              <button class="secondary" @click=${() => { this._confirmLocation = false; }}>Cancel</button>
              <button class="primary" @click=${() => { this._confirmLocation = false; void this._sendMessage(true); }}>Send location</button>
            </div>
          </div>
        </div>` : ''}
    `;
  }

  private _focusInput() {
    void this.updateComplete.then(() => {
      (this.renderRoot.querySelector('.composer textarea') as HTMLTextAreaElement | null)?.focus();
    });
  }

  private _insertEmoji(e: CustomEvent) {
    const emoji = (e.detail as { emoji: string }).emoji;
    const ta = this.renderRoot.querySelector('.composer textarea') as HTMLTextAreaElement | null;
    const start = ta?.selectionStart ?? this._inputText.length;
    const end = ta?.selectionEnd ?? start;
    this._inputText = this._inputText.slice(0, start) + emoji + this._inputText.slice(end);
    this._popup = null;
    void this.updateComplete.then(() => {
      if (!ta) return;
      ta.focus();
      ta.selectionStart = ta.selectionEnd = start + emoji.length;
    });
  }

  private async _openContactPicker() {
    this._picker = 'contact';
    if (this._ownContact || !this.hass) return;
    const devices = await getDevices(this.hass);
    const d = devices.find((x) => x.entry_id === this.config?.entry_id) ?? devices[0];
    if (d?.pubkey && d.pubkey.length === 64) this._ownContact = { publicKey: d.pubkey, name: d.name || this.config?.node_name || 'Me' };
  }

  private _onReact(e: CustomEvent) {
    const { emoji, msg } = e.detail as { emoji: string; msg: ChatMessage };
    void this._sendText(formatReaction(emoji, msg, this._isChannelSelected()));
  }

  private _renderLimitNote(budget: MessageBudget) {
    let note = html``;

    if (budget.over) {
      const n = -budget.left;
      note = budget.trackable
        ? html`${n} ${n === 1 ? 'byte' : 'bytes'} over the trackable limit. Shorten it to send, or allow longer channel messages in Settings.`
        : html`${n} ${n === 1 ? 'byte' : 'bytes'} too long. Shorten it to send.`;
    } else if (budget.echoUndetectable) {
      note = html`Long message: repeats can't be detected, so it'll show as Unheard.`;
    } else {
      return html``;
    }
    return html`<div class="composer-note ${budget.over ? 'over' : 'low'}" role="status">${note}</div>`;
  }

  private _renderItemsWithDivider(renderItems: Array<any>) {
    const isChannel = this._isChannelSelected();
    const results: any[] = [];
    let messageIdx = 0;
    let dividerInserted = false;

    // Divider placement is a pure projection over the
    // controller's read-progress state. `dividerAfterGroupIdx` owns
    // both the anchor-driven path — with the "outgoing never counts"
    // suppression and the cross-entry send-then-switch fix folded in
    // (the divider lands above the first genuine INBOUND group past
    // the anchor, skipping the user's own trailing sends) — and the
    // count-based fallback for an absent / pruned anchor. chat-page
    // just consumes the resulting group index.
    const dividerAtMessageIdx = this.unread.dividerAfterGroupIdx(renderItems);

    for (const item of renderItems) {
      if (item.type === 'date-separator') {
        results.push(html`
          <div class="date-separator">
            <span>${item.label}</span>
          </div>
        `);
        continue;
      }

      // Insert unread divider before the first unread message
      if (!dividerInserted && dividerAtMessageIdx !== null && messageIdx === dividerAtMessageIdx) {
        results.push(html`
          <div class="unread-divider">
            <span>New messages</span>
          </div>
        `);
        dividerInserted = true;
      }

      const first = item.group.messages[0];
      if (first?.id.startsWith('spam-run:')) {
        const key = first.id.slice(9);
        const n = this._spamRuns.get(key) ?? 0;
        const open = this._spamOpen.has(key);
        results.push(html`<div class="spam-fold"><button @click=${() => {
          const s = new Set(this._spamOpen); open ? s.delete(key) : s.add(key); this._spamOpen = s;
        }}>${n} blocked message${n === 1 ? '' : 's'} · ${open ? 'Hide' : 'Show'}</button></div>`);
        messageIdx++;
        continue;
      }
      if (first?.id.startsWith('spam-end:')) { messageIdx++; continue; }
      const hits = item.group.messages.map((m: ChatMessage) => [m, this._spamHits.get(m.id)] as const).filter(([, h]: readonly [ChatMessage, SpamHit | undefined]) => h);
      const bubble = html`
        <meshcore-message-bubble
          .group=${item.group}
          .getHass=${this._getHass}
          .quoteFor=${this._quoteFor}
          .selectedId=${this._selMsgId ?? undefined}
          .reactionsFor=${this._reactionsFor}
          .entryId=${this.config?.entry_id}
          ?isChannel=${isChannel}
          .timestampFormat=${timestampFormat(this.config?.timestamp_format ?? 'relative')}></meshcore-message-bubble>
      `;
      results.push(hits.length ? html`<div class="spam-msgs">${bubble}${hits.map(([m, h]: readonly [ChatMessage, SpamHit | undefined]) => html`<div class="spam-why">${hits.length > 1 ? `"${m.text.slice(0, 30)}${m.text.length > 30 ? '…' : ''}" · ` : ''}Blocked by ${hitLabel(h!)} · <a href="#" @click=${(e: Event) => { e.preventDefault(); this._spamFor(m.id, 'notspam'); }}>Not spam</a></div>`)}</div>` : bubble);
      messageIdx++;
    }

    return results;
  }

  /**
   * "↓ N new" indicator render.
   *
   * Visible when either (a) new realtime arrivals accumulated while the
   * user was scrolled away from the bottom, OR (b) the buffer tail
   * isn't yet the conversation's newest message (i.e., the user opened
   * with an anchor and there are unloaded newer messages on disk). In
   * case (b) the counter may be 0 — the indicator label falls back to
   * a bare "↓ new" so the user still has a visible affordance to jump
   * forward to current messages.
   */
  private _renderNewMessagesIndicator() {
    const store = this._messageStore;
    if (!store) return html``;
    const counter = store.newMessagesWhileAway;
    const hasNewer = store.hasNewerMessages;
    // Suppress the pill during a conversation-switch scroll-into-
    // place. Between buffer-populated and the queued scroll
    // executing, the chat container's `scrollTop` is at 0 (default
    // after re-render) so the last bubble appears below the
    // viewport — `_hasContentBelowViewport()` would return true and
    // the pill would briefly flash "↓ latest" (or "↓ unread") for
    // ~16-32 ms before the rAF-scheduled scroll lands. Two signals
    // identify this settling window:
    //   - `_pendingScroll !== null` — a scroll mode has been queued
    //     in `_onConversationSelected` and the executor in
    //     `updated()` will run it on the next pass once the buffer
    //     is loaded.
    //   - `_scrollInFlight === true` — `_executeScroll` has fired
    //     and `_doScrollWithRetry` is awaiting its updateComplete /
    //     rAF chain.
    // Either condition means viewport is not yet in its intended
    // position; the pill should hide until it settles.
    if (this._pendingScroll !== null || this._scrollInFlight) return html``;
    // Show the pill whenever any of three conditions hold:
    //   - realtime arrival accumulated while user was away from bottom
    //     (`counter > 0`),
    //   - unloaded newer messages exist on disk past the buffer tail
    //     (`hasNewer`),
    //   - the buffer is non-empty AND the last bubble is below the
    //     viewport (`hasContentBelow`) — the user does not currently
    //     see the latest message, so a "jump to current" affordance is
    //     useful. Whether that off-screen content is unread or already
    //     read is decided by the label logic below; the pill itself
    //     just provides the jump.
    const hasContentBelow = this._hasContentBelowViewport();
    // Label semantics:
    //   "↓ N new" — N realtime arrivals accumulated while the user was
    //               not at bottom (most precise; user knows exactly how
    //               many are waiting).
    //   "↓ unread" — there is actual unread content below the user's
    //                viewport: either unloaded newer messages on disk
    //                (`hasNewer`) OR within-buffer bubbles past the
    //                viewport that the cursor hasn't yet advanced past.
    //   "↓ latest" — the user has read everything currently known
    //                (cursor at conversation tail) but has scrolled up,
    //                so the pill is just a "jump to current" affordance.
    //                Avoids the misleading "↓ unread" label after
    //                mark_read fires.
    //   null       — nothing below the viewport (counter 0, no unloaded
    //                newer, last bubble visible) → suppress the pill.
    //
    // The label semantics are centralized in the pure
    // `pillLabel` helper, and the cursor-at-conversation-tail query is
    // the controller's `cursorAtTail` (reading the controller's
    // authoritative `_lastRead` map — the pill no longer consults
    // chat-page's `lastRead` mirror). `!hasNewer` (a `MessageStore`
    // fact, not controller state) stays a `pillLabel` input. The
    // render-state early returns above (`_pendingScroll` /
    // `_scrollInFlight`) cannot move into the pure helper.
    const label = pillLabel({
      counter,
      hasNewer,
      hasContentBelow,
      cursorAtTail: this.unread.cursorAtTail(
        this._currentEntityId,
        this._latestNonTempMessageId(),
      ),
    });
    if (label === null) return html``;
    return html`
      <button class="new-messages-indicator" @click=${this._jumpToBottom}>
        ${label}
      </button>
    `;
  }

  private _onConversationSelected() {
    this._restoreFailedDraft();
    if (this.selectedId && this._messageStore && this.config && this.hass) {
      const conversation = this.conversations.find((c) => {
        if ('pubkey_prefix' in c) {
          return (c as Contact).pubkey_prefix === this.selectedId;
        }
        return String((c as Channel).channel_idx) === this.selectedId;
      });

      if (!conversation) {
        // Conversation not in the (filtered) list — clear the entity so
        // _renderChatArea shows the unavailable state and sending is blocked.
        this._conversationResolved = false;
        this._currentEntityId = null;
        if (this._messageStore) {
          this._messageStore.switchEntity(null);
        }
        return;
      }

      this._conversationResolved = true;
      const isContact = 'pubkey_prefix' in conversation;
      let entityId: string | null = null;

      if (isContact) {
        const prefix = (conversation as Contact).pubkey_prefix;
        entityId = discoverContactEntity(this.hass, this.config, prefix);
      } else {
        const idx = (conversation as Channel).channel_idx;
        entityId = discoverChannelEntity(this.hass, this.config, idx);
      }

      // entityId may be null if no messages exchanged yet — that's OK,
      // switchEntity(null) clears the message area
      this._currentEntityId = entityId;

      // Notify parent of active entity so it can suppress unread badge updates
      this.dispatchEvent(new CustomEvent('active-entity-changed', {
        detail: { entityId },
        bubbles: true,
        composed: true,
      }));

      // Determine open behaviour.
      //
      // Anchor-driven open: when we have a persisted last-read cursor
      // for this entity, hand it to the MessageStore so it routes
      // through `meshcore_chat/get_messages_around` instead of the
      // newest-50 path. The divider then renders AFTER the anchor in
      // `_renderItemsWithDivider`, and `_doScrollWithRetry`
      // scrolls the divider to viewport top — landing the user with
      // the previously-seen newest message at the top and the unread
      // band flowing down below it.
      //
      // Fallback to the unread-count divider when no
      // anchor is available (fresh install / never marked read on this
      // entity).
      const unreadCount = this._getUnreadCountForSelected();
      const anchor = (entityId && this.lastRead?.[entityId]) || null;
      // Use 'last-read' scroll mode when EITHER the anchor or the
      // unread count is available — both the anchor-driven and the
      // count-based branch of the controller's `dividerAfterGroupIdx`
      // can produce a divider for that mode.
      this._pendingScroll = (anchor || unreadCount > 0) ? 'last-read' : 'bottom';
      this._lastMessageCount = 0; // Reset so auto-scroll doesn't trigger during initial load
      this._lastTailKey = null;

      // Hand the read-progress machine to the controller.
      // `beginConversation` captures the anchor from the controller's
      // own `lastRead` map, snapshots the unread count chat-page just
      // computed (the divider's count-based fallback needs it), arms
      // the grace window, and arms the deferred post-switch
      // re-check timer — cancelling any prior conversation's timer
      // first, so a quick conversation flip doesn't double-fire.
      //
      // NO eager mark-read here. Mark-read fires only from the
      // scroll-driven `onScrollState` (via `_checkAndMarkReadIfAtBottom`),
      // the controller's deferred post-switch timer, or the "↓ N new"
      // pill's `onPillJump` (via `_jumpToBottom`).
      this.unread.beginConversation(entityId, unreadCount);
      this._messageStore.switchEntity(entityId, anchor);
    }
  }

  private async _sendMessage(locationConfirmed = false) {
    if (this._sending || (!this._inputText.trim() && !this._location && !this._contact) || !this.selectedId || !this.hass || !this.config) {
      return;
    }
    if (this._budget().over) {
      return;
    }
    if (this._location && !locationConfirmed) {
      this._confirmLocation = true;
      return;
    }
    const text = this._composedText(this._inputText.trim());
    if (this._replyTo && !this._location) rememberReply(this.selectedId, text, this._replyTo);
    this._inputText = '';
    this._replyTo = null;
    this._location = null;
    this._contact = null;
    await this._sendText(text, true);
  }

  /**
   * Send text to the open conversation. A typed message that fails is put
   * back in the box (restoreDraft); a resend that fails just stays marked
   * failed.
   */
  private async _sendText(text: string, restoreDraft = false) {
    if (this._sending || !text.trim() || !this.selectedId || !this.hass || !this.config) {
      return;
    }
    if (!this._conversationResolved) {
      console.warn('Cannot send — conversation not resolved');
      return;
    }

    this._sending = true;
    const context = this._draftContext();
    const selectedId = this.selectedId;
    const entryId = this.config.entry_id;
    const store = this._messageStore;
    let optimisticId: string | undefined;

    try {
      // Add optimistic message
      if (this._messageStore) {
        optimisticId = this._messageStore.addOptimisticMessage(this.config.node_name, text);
        // Always scroll to bottom after sending
        this._pendingScroll = 'bottom';
      }

      // Send via service.
      // Thread the selected entry's id
      // through so upstream `meshcore.send_*` routes to the right
      // coordinator. Without entry_id, the upstream service sends from
      // whichever coordinator is iterated first in `hass.data[meshcore]`.
      if (this._isContact()) {
        await sendDirectMessage(this.hass, selectedId, text, entryId);
      } else {
        const idx = parseInt(selectedId, 10);
        if (isNaN(idx) || idx < 0 || idx > 255) {
          throw new Error('Invalid channel index');
        }
        // Thread the channel's persisted region scope into the send so
        // the upstream service applies (and then resets) the flood
        // scope around this message.
        await sendChannelMessage(
          this.hass, idx, text, entryId,
          this._getActiveChannelScope() ?? undefined,
        );
      }
      if (optimisticId) store?.confirmOptimisticMessage(optimisticId);
    } catch (err) {
      console.error('Failed to send message:', err);
      if (optimisticId) store?.markOptimisticFailed(optimisticId);
      if (restoreDraft) {
        const queue = this._failedDrafts.get(context) ?? [];
        queue.push(text);
        this._failedDrafts.set(context, queue);
        if (context === this._draftContext()) this._restoreFailedDraft();
      }
    } finally {
      this._sending = false;
      if (context === this._draftContext()) this._restoreFailedDraft();
    }
  }


  /**
   * Newest non-temporary buffer message id, or null if the buffer is
   * empty / contains only rt_/optimistic entries. Mirrors the cursor
   * the backend's `mark_read` would advance to: the backend's
   * `ws_mark_read` calls `store.get_messages(entity_id, limit=1)`
   * which returns the chronologically-newest STORED message — `rt_*`
   * and `optimistic_*` placeholders never reach the store. Used by the
   * pill's `cursorAtTail` query; the mark-read repeat guard uses
   * `markReadTailKey` instead, which counts realtime placeholders.
   */
  private _latestNonTempMessageId(): string | null {
    const messages = this._messageStore?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const id = messages[i].id;
      if (!id.startsWith('rt_') && !id.startsWith('optimistic_')) {
        return id;
      }
    }
    return null;
  }

  /**
   * Determine whether selectedId refers to a contact or a channel.
   * Channel IDs are small integers ("0", "1", …); contact IDs are hex pubkey
   * prefixes ("FE3AF5…").  Using the ID format is authoritative and does not
   * depend on the conversation being present in the (filtered) conversations
   * array — fixing the bug where an out-of-sync array caused DMs to be
   * routed as channel messages.
   */
  private _isContact(): boolean {
    if (!this.selectedId) return false;
    // Channel indices are purely numeric; anything else is a contact pubkey
    return !/^\d+$/.test(this.selectedId);
  }

  @state() private _convMenuOpen = false;
  /** Show reaction messages in the chat as sent (header toggle, not saved). */
  @state() private _showReactionMsgs = false;

  private _renderReactionsToggle() {
    const on = this._showReactionMsgs;
    return html`<button class="header-action-btn ${on ? 'toggle-on' : ''}" aria-pressed=${on ? 'true' : 'false'}
      title=${on ? 'Showing reaction messages as sent. Tap to hide them.' : 'Show reaction messages as sent'}
      aria-label="Show reaction messages"
      @click=${() => { this._showReactionMsgs = !this._showReactionMsgs; }}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm3.5-9c.83 0 1.5-.67 1.5-1.5S16.33 8 15.5 8 14 8.67 14 9.5s.67 1.5 1.5 1.5zm-7 0c.83 0 1.5-.67 1.5-1.5S9.33 8 8.5 8 7 8.67 7 9.5 7.67 11 8.5 11zm3.5 6.5c2.33 0 4.31-1.46 5.11-3.5H6.89c.8 2.04 2.78 3.5 5.11 3.5z"/></svg>
    </button>`;
  }

  /**
   * Why Reply is off for this message, if it is. Other apps attach a reply
   * to the person's latest message, so replying to an older one would look
   * like a reply to whatever they said last.
   */
  private _replyBlock(msg: ChatMessage): string | undefined {
    if (msg.isOutgoing || msg.isSystem || !this._messageStore) return undefined;
    const newer = this._messageStore.messages.filter((x) =>
      x.sender === msg.sender && !x.isOutgoing && !x.isSystem && x.id !== msg.id
      && x.timestamp.getTime() > msg.timestamp.getTime() && !parseReaction(x.text));
    if (!newer.length) return undefined;
    const latest = newer[newer.length - 1];
    const snippet = latest.text.length > 50 ? `${latest.text.slice(0, 50)}…` : latest.text;
    return `${msg.sender} has sent newer messages. Replies don't say which message they answer, so other apps show them against ${msg.sender}'s latest message ("${snippet}"). Reply is only available on their newest message.`;
  }
  @state() private _confirmDelete = false;

  /** Delete one of your messages (e.g. an unheard one). */
  private async _deleteOne(id: string) {
    this._selMsgId = null;
    const entityId = this._currentEntityId;
    if (!this.hass || !entityId || !this._messageStore) return;
    if (!id.startsWith('optimistic_')) {
      const storedId = id.startsWith('rt_') ? id.substring(3) : id;
      const res = await deleteMessage(this.hass, entityId, storedId);
      if (!res.success) {
        this._notice = "Couldn't delete that message. Try again in a moment.";
        return;
      }
    }
    this._messageStore.removeMessage(id);
    this._refreshPreviews(0);
  }

  private async _deleteChat() {
    this._confirmDelete = false;
    const entityId = this._currentEntityId;
    if (!this.hass || !entityId) return;
    const isChannel = this._isChannelSelected();
    const res = await deleteConversation(this.hass, entityId);
    if (!res.success) {
      this._notice = "Couldn't delete this chat. Try again in a moment.";
      return;
    }
    this.unread.clearEntity(entityId);
    if (isChannel) {
      await this._messageStore?.refresh();
    } else {
      this.selectedId = null;
    }
    this._refreshPreviews(0);
  }

  /** A message to acknowledge (e.g. a delete that failed). */
  @state() private _notice = '';
  /** A reaction waiting for "Delete this reaction?" to be confirmed. */
  @state() private _confirmDeleteReaction: string | null = null;

  private _renderDeleteConfirm() {
    if (this._notice) {
      return html`<meshcore-confirm-dialog .open=${true} .title=${'Something went wrong'} .message=${this._notice}
        .confirmLabel=${'OK'} .cancelLabel=${''}
        @confirm=${() => { this._notice = ''; }} @cancel=${() => { this._notice = ''; }}></meshcore-confirm-dialog>`;
    }
    if (this._confirmDeleteReaction) {
      const id = this._confirmDeleteReaction;
      return html`<meshcore-confirm-dialog .open=${true} .title=${'Delete this reaction?'}
        .message=${"It's removed from Home Assistant only, not from anyone who did receive it."}
        .confirmLabel=${'Delete'} .dangerous=${true}
        @confirm=${() => { this._confirmDeleteReaction = null; void this._deleteOne(id); }}
        @cancel=${() => { this._confirmDeleteReaction = null; }}></meshcore-confirm-dialog>`;
    }
    if (!this._confirmDelete) return html``;
    const isChannel = this._isChannelSelected();
    const name = this._getConversationName();
    return html`<meshcore-confirm-dialog
      .open=${true}
      .title=${isChannel ? `Clear the history of ${name}?` : `Delete your chat with ${name}?`}
      .message=${isChannel
        ? 'Every stored message in this channel is removed from Home Assistant. You stay in the channel.'
        : 'Every stored message with this contact is removed from Home Assistant. They stay in your contacts.'}
      .confirmLabel=${isChannel ? 'Clear history' : 'Delete chat'}
      .dangerous=${true}
      @confirm=${() => this._deleteChat()}
      @cancel=${() => { this._confirmDelete = false; }}></meshcore-confirm-dialog>`;
  }

  /** The selected direct-message contact, if a contact is selected. */
  private _selectedContactObj(): Contact | undefined {
    if (this._isChannelSelected()) return undefined;
    return this.conversations.find(
      (c) => 'pubkey_prefix' in c && (c as Contact).pubkey_prefix === this.selectedId,
    ) as Contact | undefined;
  }

  private _convAction(action: string) {
    this._convMenuOpen = false;
    const contact = this._selectedContactObj();
    switch (action) {
      case 'manage-channels':
        this._manageInitialTab = 'channels';
        this._manageOpen = true;
        break;
      case 'manage-contacts':
        this._newChatOpen = true;
        break;
      case 'search':
        this._searchOpen = true;
        break;
      case 'delete':
        this._confirmDelete = true;
        break;
      case 'trace':
      case 'show-on-map':
        if (contact) {
          this.dispatchEvent(new CustomEvent('node-action', {
            detail: { action, node: contact }, bubbles: true, composed: true,
          }));
        }
        break;
    }
  }

  private _contactHasLocation(): boolean {
    const c = this._selectedContactObj();
    const lat = Number(c?.adv_lat);
    const lon = Number(c?.adv_lon);
    return Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0);
  }

  /** ⋯ in the conversation header. */
  private _renderConvMenu() {
    const isChannel = this._isChannelSelected();
    return html`
      <span class="conv-menu-wrap">
        <button class="header-action-btn" title="More" aria-label="More" aria-haspopup="menu"
          @click=${() => { this._convMenuOpen = !this._convMenuOpen; }}>
          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 8a2 2 0 100-4 2 2 0 000 4zm0 2a2 2 0 100 4 2 2 0 000-4zm0 6a2 2 0 100 4 2 2 0 000-4z"/></svg>
        </button>
        ${this._convMenuOpen ? html`
          <div class="conv-menu" role="menu">
            ${isChannel
              ? html`
                  <button role="menuitem" @click=${() => this._convAction('manage-channels')}>Edit channel and region scope</button>`
              : html`
                  ${this._contactHasLocation()
                    ? html`<button role="menuitem" @click=${() => this._convAction('show-on-map')}>Show on map</button>`
                    : html`<button role="menuitem" disabled title="This contact hasn't shared a location in its adverts">Show on map (no location shared)</button>`}
                  <button role="menuitem" @click=${() => this._convAction('trace')}>Trace route</button>`}
            ${this._selectedRoom() ? html`
              <button role="menuitem" @click=${() => { this._convMenuOpen = false; this._roomPrompt = 'password'; this._roomChangePw = true; }}>${this._roomState(this._selectedRoom())?.remembered ? 'Change room password…' : 'Log in with a password…'}</button>
              ${this._roomState(this._selectedRoom())?.remembered ? html`<button role="menuitem" @click=${() => this._forgetRoomPassword()}>Forget saved room password</button>` : ''}` : ''}
            <button role="menuitem" @click=${() => this._convAction('search')}>Search this conversation</button>
            ${this._selectedFavKey() ? html`<button role="menuitem" @click=${() => { this._convMenuOpen = false; void this._toggleFavourite(this._selectedFavKey()!); }}>${this._favourites.includes(this._selectedFavKey()!) ? '★ Remove from favourites' : '☆ Add to favourites'}</button>` : ''}
            <button role="menuitem" @click=${() => this._openSpam({ kind: 'settings' })}>Spam filter${this._spam.mode === 'off' ? ' (off)' : this._spam.mode === 'line' ? ' (on · show a line)' : ' (on · hidden)'}…</button>
            <button role="menuitem" class="danger" @click=${() => this._convAction('delete')}>${isChannel ? 'Clear chat history' : 'Delete chat'}</button>
          </div>` : ''}
      </span>
    `;
  }

  @state() private _newChatOpen = false;

  private _renderNewChat() {
    if (!this._newChatOpen) return html``;
    return html`<meshcore-contacts-dialog
      .hass=${this.hass}
      .entryId=${this.config?.entry_id}
      .contacts=${this.conversations.filter((c) => 'pubkey_prefix' in c) as Contact[]}
      @new-chat-closed=${() => { this._newChatOpen = false; }}
      @open-chat=${(e: CustomEvent<{ id: string }>) => {
        this._newChatOpen = false;
        this.selectedId = e.detail.id;
      }}></meshcore-contacts-dialog>`;
  }

  private _onManageRequested() {
    this._manageInitialTab = 'channels';
    this._manageOpen = true;
  }

  private _onContactsChanged() {
    // Bubble up to parent to refresh conversation list
    this.dispatchEvent(new CustomEvent('contacts-changed', { bubbles: true, composed: true }));
  }

  private _onChannelsChanged() {
    // Bubble up to parent to refresh conversation list
    this.dispatchEvent(new CustomEvent('channels-changed', { bubbles: true, composed: true }));
  }

  private _onReplyToSender(e: CustomEvent) {
    const { sender, text } = e.detail as { sender?: string; text?: string };
    if (!sender) return;
    this._replyTo = { sender, text: text ?? '' };
    this._location = null;
    void this.updateComplete.then(() => {
      (this.renderRoot.querySelector('.composer textarea') as HTMLTextAreaElement | null)?.focus();
    });
  }

  private _onResendMessage(e: CustomEvent) {
    const text = (e.detail as { text?: string })?.text;
    if (text) void this._sendText(text);
  }

  /** "@[sender] " when replying, else empty: sent before the typed text. */
  private _replyPrefix(): string {
    return this._replyTo ? `@[${this._replyTo.sender}] ` : '';
  }

  private _getConversationName(): string {
    if (!this.selectedId) return '';
    const conv = this.conversations.find((c) => {
      if ('pubkey_prefix' in c) return (c as Contact).pubkey_prefix === this.selectedId;
      return String((c as Channel).channel_idx) === this.selectedId;
    });
    if (!conv) return this.selectedId;
    return 'pubkey_prefix' in conv ? (conv as Contact).adv_name : (conv as Channel).name;
  }

  /**
   * Persisted region scope of the active conversation, when it is a
   * channel with a scope configured. Threaded into
   * `meshcore.send_channel_message`'s `scope` argument on each send
   * and rendered as the header chip. Null for DMs and unscoped
   * channels.
   */
  private _getActiveChannelScope(): string | null {
    if (!this.selectedId || this._isContact()) return null;
    const conv = this.conversations.find(
      (c) => !('pubkey_prefix' in c)
        && String((c as Channel).channel_idx) === this.selectedId,
    );
    return (conv && (conv as Channel).scope) || null;
  }

  /**
   * Region-scope chip for the thread header. Absent when the active
   * conversation has no scope — the common case stays uncluttered.
   * Clicking opens Manage → Channels, where Edit reaches the scope
   * field.
   */
  private _renderScopeChip() {
    const scope = this._getActiveChannelScope();
    if (!scope) return '';
    return html`<button
      class="scope-chip"
      title="Region scope: messages on this channel flood only through '${scope}' repeaters. Click to manage."
      aria-label="Region scope ${scope} — manage channels"
      @click=${() => {
        this._manageInitialTab = 'channels';
        this._manageOpen = true;
      }}>🌐 ${scope}</button>`;
  }



  private _getChatContainer(): HTMLElement | null {
    return this.renderRoot?.querySelector('.chat-container') as HTMLElement | null;
  }

  private _isScrollGuarded(): boolean {
    return this._scrollInFlight || Date.now() < this._scrollGuardUntil;
  }

  private _executeScroll(mode: 'bottom' | 'last-read') {
    this._scrollInFlight = true;
    // Keep a time-based guard active for 2s to block any async scroll-to-bottom
    // that might fire from hass updates, polling re-fetches, etc.
    if (mode === 'last-read') {
      this._scrollGuardUntil = Date.now() + 2000;
    }
    this._doScrollWithRetry(mode, 0);
  }

  private _doScrollWithRetry(mode: 'bottom' | 'last-read', attempt: number) {
    // Wait for Lit render, then use double-rAF to ensure full layout
    this.updateComplete.then(() => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const container = this._getChatContainer();
          if (!container) {
            this._scrollInFlight = false;
            return;
          }

          if (mode === 'bottom') {
            container.scrollTop = container.scrollHeight;
            this._scrollInFlight = false;
            return;
          }

          // 'last-read' mode: scroll the unread divider into view
          const divider = container.querySelector('.unread-divider') as HTMLElement | null;
          if (divider) {
            // Position the divider at the top of the visible area
            const containerRect = container.getBoundingClientRect();
            const dividerRect = divider.getBoundingClientRect();
            container.scrollTop += dividerRect.top - containerRect.top;
            this._scrollInFlight = false;
          } else if (attempt < 10) {
            // Divider not rendered yet — retry (up to ~500ms total)
            setTimeout(() => this._doScrollWithRetry(mode, attempt + 1), 50);
          } else {
            // Final fallback: scroll to bottom
            container.scrollTop = container.scrollHeight;
            this._scrollInFlight = false;
          }
        });
      });
    });
  }

  /**
   * Auto-scroll-on-new-message.
   *
   * Gated on BOTH `!hasNewerMessages` AND user-was-at-bottom — we never
   * auto-jump to the bottom when there are unloaded newer messages
   * (the visual jump would skip past whatever the user was reading
   * mid-buffer). When auto-scroll fires, we also call
   * `_checkAndMarkReadIfAtBottom` so the cursor advances naturally as
   * each new message arrives while the user is at the tail.
   */
  private _scrollToBottomIfNearEnd() {
    // Don't auto-scroll while a conversation-switch scroll is in progress
    if (this._isScrollGuarded()) return;
    const store = this._messageStore;
    // Skip auto-scroll when buffer tail isn't the
    // conversation's newest.
    if (store?.hasNewerMessages) return;
    this.updateComplete.then(() => {
      requestAnimationFrame(() => {
        if (this._isScrollGuarded()) return;
        const container = this._getChatContainer();
        if (!container) return;
        // Only auto-scroll if user is within AT_BOTTOM_THRESHOLD_PX of bottom
        const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
        if (distFromBottom < AT_BOTTOM_THRESHOLD_PX) {
          container.scrollTop = container.scrollHeight;
          this._checkAndMarkReadIfAtBottom();
        }
      });
    });
  }

  /**
   * Unified scroll handler.
   *
   * Three responsibilities on every scroll event:
   *   (i) Lazy-load older messages near top (within
   *       LAZY_LOAD_TRIGGER_PX). Preserves scroll position by
   *       compensating for the added height after the new messages
   *       are prepended.
   *   (ii) Lazy-load newer messages near bottom when
   *       `hasNewerMessages` is true. No scroll correction needed —
   *       newer messages append to the tail.
   *   (iii) Viewport-based mark-read: when near bottom AND
   *       `!hasNewerMessages` (the user has the chronologically
   *       newest message in view), call
   *       `_checkAndMarkReadIfAtBottom`. The grace period
   *       suppresses the FIRST auto-mark-read after each conversation
   *       switch.
   *
   * Also keeps `MessageStore.setUserAtBottom(...)` synchronized with
   * the viewport every event — the store uses that flag to decide
   * whether incoming realtime messages should tick the indicator
   * counter or fire mark-read directly.
   */
  private _onChatScroll(e: Event) {
    const container = e.target as HTMLElement;
    const store = this._messageStore;
    if (!container || !store) return;

    const distFromTop = container.scrollTop;
    const distFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    const atBottom = distFromBottom < AT_BOTTOM_THRESHOLD_PX;

    // (iii) prerequisite — keep the store's at-bottom flag synchronized
    // with the viewport on every event. The store's counter logic
    // (counter reset on transition to at-bottom while caught up) and the
    // realtime path (decide whether to tick the indicator counter or
    // fire mark-read) both depend on this flag being current.
    store.setUserAtBottom(atBottom);

    // (i) Lazy-load older messages near top.
    //
    // The `!_isScrollGuarded()` gate is critical for the
    // conversation-switch flow. After `_fetchAroundAnchor` resolves,
    // Lit re-renders the chat container with the new buffer and
    // `scrollTop` resets to 0. A scroll event fires here BEFORE
    // `_doScrollWithRetry` has a chance to position the divider
    // (it runs inside a queued rAF). `distFromTop` reads as 0 → the
    // gate would fire lazy-load prematurely, the prepend + manual
    // `scrollTop += addedHeight` compensation races against the
    // in-flight scroll-to-divider, and the viewport ends up at the
    // new buffer tail instead of at the divider (with mark-read
    // auto-firing for a position the user never engaged with).
    // The scroll-guard window (set by `_executeScroll('last-read')`
    // to +2000ms, plus `_scrollInFlight: true` while the retry runs)
    // suppresses lazy-load through the entire conversation-switch
    // settle, and the divider lands correctly. After the window,
    // user-driven scroll-near-top triggers lazy-load normally.
    if (
      distFromTop < LAZY_LOAD_TRIGGER_PX &&
      store.hasOlderMessages &&
      !store.loadingOlder &&
      !this._isScrollGuarded()
    ) {
      const prevScrollHeight = container.scrollHeight;
      store.loadOlderMessages().then(() => {
        this.updateComplete.then(() => {
          requestAnimationFrame(() => {
            const newScrollHeight = container.scrollHeight;
            const addedHeight = newScrollHeight - prevScrollHeight;
            if (addedHeight > 0) {
              container.scrollTop += addedHeight;
            }
          });
        });
      });
    }

    // Near-bottom branch: either lazy-load newer (buffer tail not
    // current) or fire mark-read (buffer tail is current).
    if (atBottom) {
      if (store.hasNewerMessages && !store.loadingNewer) {
        // (ii) Append newer messages — no scroll correction needed.
        store.loadNewerMessages();
      } else if (!store.hasNewerMessages) {
        // (iii) Buffer tail IS the conversation's newest message.
        this._checkAndMarkReadIfAtBottom();
      }
    }
  }

  /**
   * Geometric "last message visible" check.
   *
   * Replaces an earlier pixel-distance check
   * (`distFromBottom < AT_BOTTOM_THRESHOLD_PX = 150`) inside the
   * mark-read trigger. 150 px is roughly 1-2 message-bubble heights,
   * so the user could be that far above the actual newest message
   * and still trigger mark-read prematurely (a many-unread conversation
   * could be marked read with the latest message still off-screen).
   *
   * The intended mark-read semantics are "user has
   * the chronologically newest message visible." This helper checks
   * exactly that by comparing the last `meshcore-message-bubble`'s
   * bottom edge against the chat container's bottom edge. 5 px slack
   * absorbs sub-pixel rounding from getBoundingClientRect.
   *
   * `AT_BOTTOM_THRESHOLD_PX = 150` is unchanged for `setUserAtBottom`
   * and lazy-load-newer triggering — those are coarser concerns where
   * pixel-perfect bottom detection isn't required (and is in fact
   * unhelpful for the lazy-load-newer case, where you want to start
   * fetching before the user hits the literal bottom).
   */
  private _isLastMessageVisible(): boolean {
    const container = this._getChatContainer();
    if (!container) return false;
    const bubbles = container.querySelectorAll('meshcore-message-bubble');
    const last = bubbles[bubbles.length - 1] as HTMLElement | undefined;
    if (!last) return false;
    const containerBottom = container.getBoundingClientRect().bottom;
    const lastBottom = last.getBoundingClientRect().bottom;
    return lastBottom <= containerBottom + 5;
  }

  /**
   * The pill should show whenever the chronologically-newest message
   * is below the viewport, regardless of whether the conversation has
   * ever had unread on this visit. The label
   * (`_renderNewMessagesIndicator`) decides whether that off-screen
   * content is "↓ N new" (realtime arrivals while away), "↓ unread"
   * (actual unread past the cursor), or "↓ latest" (read everything
   * but scrolled up).
   *
   * Returns true when:
   *   - the buffer is non-empty (there is content to scroll TO), AND
   *   - the buffer's last bubble is below the viewport bottom (the
   *     user does not currently see the latest message).
   *
   * Returns false when the buffer is empty (nothing to indicate) or
   * the last bubble is within the viewport (user is at or near the
   * conversation tail — no jump-to-current affordance needed).
   *
   * Earlier iterations gated this on the unread-divider element
   * existing. That excluded the case where a conversation has never
   * had unread on this visit (no divider rendered) but the user has
   * scrolled up and would benefit from a visible "↓ latest" pill.
   */
  private _hasContentBelowViewport(): boolean {
    const container = this._getChatContainer();
    if (!container) return false;
    const messageCount = this._messageStore?.messages.length ?? 0;
    if (messageCount === 0) return false;
    return !this._isLastMessageVisible();
  }

  /**
   * Viewport-based mark-read trigger — chat-page's side.
   *
   * chat-page owns the DOM facts; it gathers them here
   * (`_isLastMessageVisible`, the MessageStore's `hasNewerMessages`,
   * the non-temp buffer tail id) and feeds them into the controller's
   * `onScrollState`. The controller owns the gates: entity match, the
   * grace window, the `hasNewerMessages` defensive gate, the
   * last-message-visible gate, and the buffer-tail dedup.
   *
   * Called from the scroll handler (`_onChatScroll`), the auto-scroll
   * path (`_scrollToBottomIfNearEnd`), and the controller's deferred
   * post-switch re-check timer (registered via `onPostSwitchTimerFire`).
   * On a true return — a mark-read was emitted — reset the "↓ N new"
   * indicator counter, since the user is now caught up.
   */
  private _checkAndMarkReadIfAtBottom(): void {
    const store = this._messageStore;
    if (!this._currentEntityId || !store) return;
    const fired = this.unread.onScrollState({
      entityId: this._currentEntityId,
      lastMessageVisible: this._isLastMessageVisible(),
      hasNewerMessages: store.hasNewerMessages,
      bufferTailId: markReadTailKey(store.messages),
    });
    if (fired) store.resetNewMessagesCounter();
  }

  /**
   * "↓ N new" indicator click handler.
   *
   * Loads any unloaded newer messages (50 at a time) until the
   * MessageStore reports `hasNewerMessages === false`, then scrolls
   * to the bottom of the buffer and routes through the controller's
   * `onPillJump` so the cursor advances.
   *
   * `loadNewerMessages` itself is reentrance-guarded by `_loadingNewer`
   * — the `&& !store.loadingNewer` check in the loop is belt-and-
   * suspenders.
   */
  private async _jumpToBottom(): Promise<void> {
    const store = this._messageStore;
    if (!store) return;
    while (store.hasNewerMessages && !store.loadingNewer) {
      await store.loadNewerMessages();
    }
    await this.updateComplete;
    requestAnimationFrame(() => {
      const container = this._getChatContainer();
      if (!container) return;
      container.scrollTop = container.scrollHeight;
      if (!this._currentEntityId) return;
      // `onPillJump` bypasses the grace window — the user
      // explicitly clicked the indicator to jump to current, so
      // they're definitionally at the conversation tail (the loop
      // above drained `hasNewerMessages` and we just scrolled to the
      // buffer bottom). On a true return — mark-read emitted — reset
      // the "↓ N new" counter.
      const fired = this.unread.onPillJump({
        entityId: this._currentEntityId,
        bufferTailId: markReadTailKey(store.messages),
      });
      if (fired) store.resetNewMessagesCounter();
    });
  }

  private _getUnreadCountForSelected(): number {
    if (!this.selectedId || !this.unread) return 0;
    // Unified badge projection. `badgeCount` folds in the
    // former direct-`_currentEntityId`-key fast path plus the shared
    // node_prefix-scoped pattern fallback (channel
    // matches require the node_prefix to avoid cross-entry
    // contamination on same-numbered channels; null node_prefix →
    // suffix-only match). One implementation now backs both this and
    // `conversation-list._getUnreadCount`.
    return this.unread.badgeCount(
      this.selectedId,
      this.config?.node_prefix ?? null,
      this._currentEntityId,
    );
  }

  private _onSearchResultSelected(e: CustomEvent) {
    const { entityId, messageId, timestamp } = e.detail;
    // Find the conversation matching this entity and select it
    if (entityId && this._messageStore) {
      this._messageStore.switchEntity(entityId);
      this._currentEntityId = entityId;
    }
    // Scroll to and highlight the matched message
    if (messageId) {
      this._scrollToAndHighlight(messageId, timestamp);
    }
  }

  private _scrollToAndHighlight(messageId: string, timestamp?: string) {
    // Wait for render to complete then search shadow DOMs for the bubble
    this.updateComplete.then(() => {
      requestAnimationFrame(() => {
        const found = this._findAndHighlightBubble(messageId);
        if (found) return;

        // Message not in DOM — fetch around its timestamp, then retry
        if (timestamp && this._messageStore) {
          this._messageStore.fetchAroundTimestamp(timestamp).then((added) => {
            if (!added) return;
            // Wait for the store change to trigger a re-render
            this.updateComplete.then(() => {
              requestAnimationFrame(() => {
                this._findAndHighlightBubble(messageId);
              });
            });
          });
        }
      });
    });
  }

  private _findAndHighlightBubble(messageId: string): boolean {
    const container = this.shadowRoot?.querySelector('.chat-container') as HTMLElement | null;
    if (!container) return false;

    const bubbleElements = container.querySelectorAll('meshcore-message-bubble');
    for (const bubbleEl of Array.from(bubbleElements)) {
      const target = bubbleEl.shadowRoot?.querySelector(`[data-msg-id="${messageId}"]`) as HTMLElement | null;
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('search-highlight');
        setTimeout(() => target.classList.remove('search-highlight'), 2500);
        return true;
      }
    }
    return false;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'meshcore-chat-page': ChatPage;
  }
}
