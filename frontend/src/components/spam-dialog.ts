import { LitElement, html, css, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { HomeAssistant } from '../types';
import { getSpamRecent, setSpamFilter, type SpamRecent } from '../api';
import { stopHaKeys } from '../utils/stop-ha-keys';
import {
  COND_TYPES, KIND_LABELS, MAX_DEPTH, condLabel, condValid, groupText, hitLabel, nameTaken, newCond, newGroup,
  nextRuleName, nodeHit, inScope, announceSpam, exportJson, parseImport, badChars, nodePlain, riskyRegex, rowsOf, ruleMatch, rulePlain, scopeText, usesName, whyBlocked, withIds,
  type ChatKind, type CondType, type ScopeChat, type SpamCond, type SpamGroup, type SpamHit, type SpamMode, type SpamNode,
  type SpamRule, type SpamScope, type SpamSettings, type SpamTarget,
} from '../utils/spam-filter';

export type SpamView =
  | { kind: 'settings' }
  | { kind: 'rule'; rule?: SpamRule; add?: SpamCond; draft?: SpamRule }
  | { kind: 'export'; root: SpamGroup; name?: string; scope?: SpamScope; back: SpamView }
  | { kind: 'import'; into?: { draft: SpamRule; base?: SpamRule; gid: number } }
  | { kind: 'mark'; target: SpamTarget }
  | { kind: 'notspam'; target: SpamTarget };

interface RecentMsg extends SpamTarget { chatName: string }
type Row = SpamCond & { kind: 'row' };

const MODES: Array<[SpamMode, string, string]> = [
  ['off', 'Off', 'Show every message. Rules are kept but not used.'],
  ['line', 'On · show a line', 'Blocked messages fold into a line like "3 blocked messages · Show".'],
  ['hidden', 'On · hidden', "No trace in the chat. They're still kept, and listed below."],
];
const HELP: Partial<Record<CondType, string>> = {
  regex: 'JavaScript regular expression. A loose one can hide far more than you expect, so check the preview.',
  name: 'On channels a sender is only a name, so anyone can use it.',
  key: 'Only known in DMs and rooms. Channel messages carry no key, so this never matches there.',
};
const PH: Record<CondType, string> = { phrase: 'e.g. free btc', regex: 'e.g. t\\.me/\\w+', name: 'e.g. CryptoKing', key: 'e.g. e0a1b2c3' };
const FOLD = 5;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// ── tree helpers (on the draft) ──
function findNode(root: SpamGroup, id: number, parent: SpamGroup | null = null): { node: SpamNode; parent: SpamGroup | null } | null {
  if (root.id === id) return { node: root, parent };
  for (const c of root.children) {
    if (c.id === id) return { node: c, parent: root };
    if (c.kind === 'group') { const f = findNode(c, id, root); if (f) return f; }
  }
  return null;
}
const contains = (n: SpamNode, id: number): boolean => n.id === id || (n.kind === 'group' && n.children.some((c) => contains(c, id)));
const height = (n: SpamNode): number => (n.kind === 'group' ? 1 + Math.max(0, ...n.children.map(height)) : 0);
function depthOf(root: SpamGroup, id: number): number {
  let d = -1;
  const walk = (n: SpamNode, k: number) => { if (n.id === id) d = k; if (n.kind === 'group') n.children.forEach((c) => walk(c, k + 1)); };
  walk(root, 0);
  return d;
}
function tidy(g: SpamGroup): void {
  g.children = g.children.filter((c) => c.kind === 'row' || c.children.length);
  g.children.forEach((c) => { if (c.kind === 'group') tidy(c); });
}
function groupList(root: SpamGroup): Array<{ g: SpamGroup; label: string }> {
  const out: Array<{ g: SpamGroup; label: string }> = [];
  const walk = (g: SpamGroup, path: string[]) => {
    out.push({ g, label: `${path.length ? path.join(' › ') : 'Top'} [${g.op.toUpperCase()}]` });
    g.children.forEach((c) => { if (c.kind === 'group') { const t = nodePlain(c, false); walk(c, [...path, t.length > 34 ? `${t.slice(0, 33)}…` : t]); } });
  };
  walk(root, []);
  return out;
}

/**
 * The spam filter window: rules list, nested rule editor, Mark as spam and
 * Not spam. Saves the whole shared rule set itself and fires `spam-changed`
 * {settings} and `spam-closed`.
 */
@customElement('meshcore-spam-dialog')
export class MeshCoreSpamDialog extends LitElement {
  @property({ attribute: false }) hass?: HomeAssistant;
  @property({ attribute: false }) settings!: SpamSettings;
  /** Every chat, for "Applies to" and to name chats in the preview. */
  @property({ attribute: false }) chats: ScopeChat[] = [];
  @property({ attribute: false }) current?: ScopeChat;
  /** Where to open. Moves inside the window are kept in `_v`, so the page
   * re-rendering (it does on every HA state change) doesn't reset them. */
  @property({ attribute: false }) view: SpamView = { kind: 'settings' };
  @state() private _v: SpamView = { kind: 'settings' };
  private _lastView?: SpamView;

  @state() private _recent: RecentMsg[] | null = null;
  @state() private _busy = false;
  @state() private _err = '';
  @state() private _q = '';
  @state() private _test = '';
  @state() private _showBlocked = false;
  @state() private _listMenu: number | null = null;
  @state() private _confirmDel: SpamRule | null = null;
  // scope dropdowns
  @state() private _dd: ChatKind | null = null;
  @state() private _ddq = '';
  // rule editor
  @state() private _draft?: SpamRule;
  @state() private _base?: SpamRule;
  @state() private _sel = new Set<number>();
  @state() private _menu: number | null = null;
  /** Menus are fixed-position so the window's scrolling can't clip them. */
  @state() private _menuAt = '';
  @state() private _open = new Set<number>();
  @state() private _newId: number | null = null;
  private _dragId: number | null = null;
  // mark as spam
  @state() private _mStep: 'where' | 'name' | 'pick' | 'what' = 'where';
  @state() private _mWhere: 'new' | 'existing' | null = null;
  @state() private _mName = '';
  @state() private _mRule: number | null = null;
  @state() private _choice: 'text' | 'phrase' | 'name' | 'key' = 'text';
  @state() private _pick = new Set<number>();
  @state() private _markScope: SpamScope = { all: true };
  // import / export
  @state() private _imp = '';
  @state() private _copied = false;

  static styles = css`
    :host { color: var(--primary-text-color); }
    dialog { background: var(--card-background-color, #1c1c1c); color: inherit; border: 1px solid var(--divider-color, #333);
      border-radius: 14px; padding: 18px 20px; width: min(680px, 94vw); max-height: 90vh; overflow: auto; box-sizing: border-box; }
    dialog::backdrop { background: rgba(0, 0, 0, .6); }
    h3 { margin: 0 0 6px; font-size: 18px; }
    .note { color: var(--secondary-text-color); font-size: 12.5px; }
    .h4 { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--secondary-text-color); margin: 16px 0 6px;
      display: flex; align-items: center; gap: 8px; }
    .sp { flex: 1; }
    .opt { display: flex; gap: 10px; align-items: flex-start; border: 1px solid var(--divider-color, #333); border-radius: 10px;
      padding: 8px 10px; margin-top: 6px; cursor: pointer; }
    .opt.on { border-color: var(--primary-color, #03a9f4); background: rgba(3, 169, 244, .08); }
    .opt.dis { opacity: .5; cursor: default; }
    .opt small { display: block; color: var(--secondary-text-color); font-size: 12px; margin-top: 2px; }
    button { font: inherit; font-size: 13px; border-radius: 8px; padding: 6px 12px; cursor: pointer;
      border: 1px solid var(--divider-color, #444); background: transparent; color: inherit; }
    button.p { background: var(--primary-color, #03a9f4); border-color: transparent; color: #fff; }
    button:disabled { opacity: .45; cursor: default; }
    button.sm { padding: 2px 8px; font-size: 12.5px; }
    .in { font: inherit; font-size: 13.5px; background: var(--secondary-background-color, #111); color: inherit;
      border: 1px solid var(--divider-color, #444); border-radius: 8px; padding: 7px 9px; box-sizing: border-box; }
    input.in { width: 100%; }
    label.f { display: block; font-size: 12.5px; color: var(--secondary-text-color); }
    label.f > .in { margin-top: 4px; color: var(--primary-text-color); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th { text-align: left; font-weight: 500; color: var(--secondary-text-color); font-size: 12px; padding: 4px 6px; }
    td { padding: 6px; border-top: 1px solid var(--divider-color, #333); vertical-align: top; }
    td.act { white-space: nowrap; text-align: right; }
    .sw { width: 34px; height: 20px; border-radius: 10px; background: #555; position: relative; cursor: pointer; border: none; padding: 0; }
    .sw::after { content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: left .15s; }
    .sw.on { background: var(--primary-color, #03a9f4); }
    .sw.on::after { left: 16px; }
    .tag { font-size: 11px; border-radius: 9px; padding: 1px 7px; background: rgba(127, 127, 127, .2); white-space: nowrap; }
    .tag.warn { background: rgba(255, 152, 0, .15); color: var(--warning-color, #ff9800); }
    .grp { border: 1px solid var(--divider-color, #3a3a3a); border-left: 3px solid var(--primary-color, #03a9f4); border-radius: 8px; padding: 8px; }
    .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .row .in.grow { flex: 1; min-width: 130px; width: auto; }
    .or { text-align: center; margin: 6px 0; }
    .and { font-size: 11.5px; font-weight: 600; letter-spacing: .05em; color: var(--secondary-text-color); margin: 4px 0 4px 4px; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .chip { border: 1px solid var(--divider-color, #444); border-radius: 14px; padding: 5px 11px; font-size: 12.5px; cursor: pointer; background: none; color: inherit; }
    .chip.on { background: var(--primary-color, #03a9f4); border-color: transparent; color: #fff; }
    .chip.dim { opacity: .5; }
    .ddp { margin-top: 6px; border: 1px solid var(--divider-color, #444); border-radius: 8px; padding: 6px; background: var(--secondary-background-color, #181818); }
    .ddp label { display: flex; gap: 8px; padding: 5px 6px; cursor: pointer; align-items: center; }
    .ddp .list { max-height: 200px; overflow: auto; }
    .box { border-radius: 8px; padding: 8px 10px; margin-top: 10px; font-size: 13px; }
    .warnbox { background: rgba(255, 152, 0, .1); color: var(--warning-color, #ff9800); }
    .okbox { background: rgba(76, 175, 80, .1); color: var(--success-color, #4caf50); }
    .prev { max-height: 180px; overflow: auto; margin-top: 6px; color: var(--primary-text-color); font-size: 12.5px; }
    .prev div { padding: 4px 0; border-top: 1px solid rgba(127, 127, 127, .15); word-break: break-word; }
    .quote { background: rgba(127, 127, 127, .12); border-radius: 10px; padding: 8px 10px; margin: 6px 0 4px; word-break: break-word; }
    .quote b { font-size: 12.5px; color: var(--primary-color, #03a9f4); display: block; }
    .acts { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; margin-top: 16px; }
    .err { color: var(--error-color, #f44336); font-size: 13px; margin-top: 8px; }
    .ok { color: var(--success-color, #4caf50); }
    .warn { color: var(--warning-color, #ff9800); }
    .steps { display: flex; gap: 6px; margin: 2px 0 10px; flex-wrap: wrap; }
    .steps span { font-size: 12px; padding: 2px 9px; border-radius: 10px; background: rgba(127,127,127,.18); color: var(--secondary-text-color); }
    .steps span.on { background: var(--primary-color, #03a9f4); color: #fff; }
    .tg { border: 1px solid var(--divider-color, #3a3a3a); border-left: 3px solid #26a69a; border-radius: 8px; padding: 6px 8px 8px; margin: 6px 0; }
    .tg.and { border-left-color: #7e57c2; }
    .trow.ro { flex-wrap: nowrap; }
    .trow.ro { font-size: 13px; text-align: left; }
    .trow.ro .rov { flex: 1; min-width: 0; word-break: break-word; font-size: 13px; text-align: left; }
    .opl { font-size: 13px; padding: 2px 8px; }
    .tg.and > .gh .opl { color: #b39ddb; }
    .tg:not(.and) > .gh .opl { color: #80cbc4; }
    .ro-box { max-height: 40vh; overflow: auto; margin-top: 10px; }
    .tg.new { background: rgba(255,193,7,.10); outline: 1px solid rgba(255,193,7,.5); }
    .gh { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .gh select.op { font-weight: 700; }
    .kids { margin-left: 12px; padding-left: 8px; border-left: 1px dashed var(--divider-color, #3a3a3a); }
    .trow { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; padding: 3px; border-radius: 7px; margin: 3px 0; }
    .trow .grow { flex: 1 1 120px; min-width: 90px; width: auto; }
    .trow > select { max-width: 150px; }
    .trow.new { background: rgba(255,193,7,.14); outline: 1px solid rgba(255,193,7,.5); }
    .sel { background: rgba(3,169,244,.12); }
    .hd { cursor: grab; color: #888; user-select: none; padding: 0 2px; font-size: 15px; }
    .cnt { font-size: 11.5px; color: var(--secondary-text-color); white-space: nowrap; }
    .cnt.hit { color: var(--warning-color, #ff9800); }
    .menu { position: relative; display: inline-block; }
    .pop { position: fixed; width: 250px; z-index: 10; background: var(--card-background-color, #262626); border: 1px solid var(--divider-color, #444);
      border-radius: 8px; padding: 4px; min-width: 230px; box-shadow: 0 8px 24px rgba(0,0,0,.6); max-height: 320px; overflow: auto; }
    .pop button { display: block; width: 100%; text-align: left; border: none; border-radius: 6px; padding: 6px 9px; }
    .pop button:hover:not(:disabled) { background: rgba(127,127,127,.2); }
    .pop .lbl { font-size: 11px; color: var(--secondary-text-color); padding: 6px 9px 2px; text-transform: uppercase; letter-spacing: .05em; }
    .selbar { position: sticky; top: -18px; z-index: 5; background: rgba(3,169,244,.18); border: 1px solid var(--primary-color, #03a9f4);
      border-radius: 8px; padding: 6px 10px; margin-bottom: 8px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .reads { border: 1px solid var(--divider-color, #333); border-radius: 8px; padding: 8px 10px; margin-top: 10px; font-size: 13px; word-break: break-word; }
    .more { font-size: 12.5px; color: var(--primary-color, #03a9f4); border: none; background: none; padding: 3px 4px; }
    .drop-in { outline: 2px dashed var(--primary-color, #03a9f4); outline-offset: 2px; }
    .drop-before { box-shadow: 0 -2px 0 var(--primary-color, #03a9f4); }
    .lrow { display: flex; gap: 10px; align-items: center; padding: 8px 0; border-top: 1px solid var(--divider-color, #333); }
    .lrow .b { flex: 1; min-width: 0; }
    .lrow .sum { font-size: 12.5px; color: var(--secondary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sw { flex: none; }
  `;

  protected willUpdate(changed: PropertyValues): void {
    if (changed.has('view') && this.view !== this._lastView) {
      this._lastView = this.view;
      this._v = this.view;
    }
    if (changed.has('_v')) this._enter(this._v);
  }

  /** Reset the per-screen state when moving to a screen. */
  private _enter(v: SpamView): void {
    this._err = '';
    this._dd = null;
    this._menu = null;
    this._sel = new Set();
    this._listMenu = null;
    this._confirmDel = null;
    if (v.kind === 'rule') {
      this._base = v.rule;
      if (v.draft) { this._draft = v.draft; this._open = new Set(); return; } // _newId is set by whoever built the draft
      const d: SpamRule = v.rule ? clone(v.rule) : { id: 0, on: true, name: '', root: newGroup('or', [newCond()]), scope: { all: true } };
      withIds(d.root);
      this._newId = null;
      if (v.add) {
        const row = { ...clone(v.add), kind: 'row' as const };
        withIds(row);
        d.root.children.unshift(row);
        this._newId = row.id!;
      }
      this._draft = d;
      this._open = new Set();
    }
    if (v.kind === 'import') {
      this._imp = '';
      this._copied = false;
    }
    if (v.kind === 'export') this._copied = false;
    if (v.kind === 'mark') {
      this._mStep = 'where';
      this._mWhere = null;
      this._mName = '';
      this._mRule = null;
      this._q = '';
      this._choice = 'text';
      this._pick = new Set();
      this._markScope = this.current ? { all: false, kinds: [], chats: [this.current] } : { all: true };
    }
  }

  protected firstUpdated(): void {
    this.shadowRoot?.querySelector('dialog')?.showModal();
    void this._loadRecent();
  }

  private async _loadRecent(): Promise<void> {
    if (!this.hass) return;
    try {
      const { messages } = await getSpamRecent(this.hass, 500);
      this._recent = messages.map((m) => this._toTarget(m)).filter((x): x is RecentMsg => !!x);
    } catch {
      this._recent = [];
    }
  }

  /** Stored message → something a rule can be checked against. */
  private _toTarget(m: SpamRecent): RecentMsg | null {
    const ch = /_ch_(\d+)_messages$/.exec(m.entity_id);
    let chat: ScopeChat | undefined;
    if (ch) chat = this.chats.find((c) => c.kind === 'channel' && c.id === ch[1]);
    else {
      const p = /_([0-9a-f]{6})_messages$/i.exec(m.entity_id)?.[1]?.toLowerCase();
      if (p) chat = this.chats.find((c) => c.kind !== 'channel' && c.id.toLowerCase().startsWith(p));
    }
    if (!chat) return null;
    const key = chat.kind === 'dm' ? chat.id : chat.kind === 'room' ? m.room_author ?? undefined : undefined;
    return { id: m.id, chatId: chat.id, kind: chat.kind, text: m.text ?? '', sender: m.sender ?? '', key, chatName: chat.name };
  }

  private _close(): void {
    this.shadowRoot?.querySelector('dialog')?.close();
    this.dispatchEvent(new CustomEvent('spam-closed', { bubbles: true, composed: true }));
  }

  private async _save(next: SpamSettings, done?: (s: SpamSettings) => string): Promise<boolean> {
    if (!this.hass) return false;
    this._busy = true;
    this._err = '';
    try {
      const r = await setSpamFilter(this.hass, next);
      if (r.conflict && r.current) {
        this._emit(r.current);
        this._err = 'Someone else changed the spam filter just now. Their version is loaded; please make your change again.';
        return false;
      }
      this._emit(r);
      if (done) this._toast(done(r));
      return true;
    } catch (e) {
      this._err = (e as { message?: string }).message ?? 'Could not save.';
      return false;
    } finally {
      this._busy = false;
    }
  }

  private _emit(s: SpamSettings): void {
    this.settings = s;
    announceSpam(s);
    this.dispatchEvent(new CustomEvent('spam-changed', { detail: { settings: s }, bubbles: true, composed: true }));
  }

  private _toast(message: string): void {
    this.dispatchEvent(new CustomEvent('hass-notification', { detail: { message }, bubbles: true, composed: true }));
  }

  private _go(view: SpamView): void { this._v = view; }

  // ── preview ──
  /** With `base` (the saved rule) it shows what the edit changes. */
  private _preview(rule: SpamRule, base?: SpamRule) {
    if (this._recent === null) return html`<div class="box note">Checking your recent messages…</div>`;
    const n = this._recent.length;
    const now = this._recent.filter((m) => ruleMatch(rule, m));
    if (!base) {
      if (!now.length) return html`<div class="box okbox">Wouldn't hide any of your last ${n} received messages.</div>`;
      return html`<div class="box warnbox">Would hide <b>${now.length}</b> of your last ${n} received messages:
        <div class="prev">${now.slice(0, 100).map((m) => html`<div><b>${m.sender}</b> in ${m.chatName}: ${m.text}</div>`)}</div></div>`;
    }
    const was = new Set(this._recent.filter((m) => ruleMatch(base, m)));
    const added = now.filter((m) => !was.has(m));
    const removed = [...was].filter((m) => !now.includes(m));
    return html`<div class="box ${added.length ? 'warnbox' : 'okbox'}">
      ${added.length ? html`Will also hide <b>${added.length}</b> more` : 'No new messages hidden'}${removed.length ? html` · <b>${removed.length}</b> will show again` : nothing}
      <span class="note">(currently ${was.size} of your last ${n})</span>
      ${added.length ? html`<div class="prev">${added.slice(0, 100).map((m) => html`<div><b>${m.sender}</b> in ${m.chatName}: ${m.text}</div>`)}</div>` : nothing}</div>`;
  }

  // ── Applies to ──

  private _ddLabel(sc: SpamScope, k: ChatKind): string {
    if (sc.all || sc.kinds?.includes(k)) return 'All';
    const picked = (sc.chats ?? []).filter((c) => c.kind === k);
    const total = this.chats.filter((c) => c.kind === k).length;
    if (!picked.length) return 'None';
    return picked.length <= 2 ? picked.map((c) => c.name).join(', ') : `${picked.length} of ${total}`;
  }

  private _scopePicker(sc: SpamScope, set: (s: SpamScope) => void) {
    const toggleAll = () => { set(sc.all ? { all: false, kinds: [], chats: [] } : { all: true }); this._dd = null; };
    const openDd = (k: ChatKind) => {
      this._ddq = '';
      if (this._dd === k) { this._dd = null; return; }
      this._dd = k;
      if (sc.all) set({ all: false, kinds: ['channel', 'room', 'dm'], chats: [] });
    };
    const k = this._dd;
    const inAll = !!k && (sc.all || !!sc.kinds?.includes(k));
    const tickAll = (on: boolean) => {
      if (!k) return;
      const kinds = (sc.kinds ?? []).filter((x) => x !== k);
      set({ all: false, kinds: on ? [...kinds, k] : kinds, chats: (sc.chats ?? []).filter((c) => c.kind !== k) });
    };
    const tickChat = (c: ScopeChat, on: boolean) => {
      let kinds = sc.kinds ?? [];
      let chats = sc.chats ?? [];
      if (kinds.includes(c.kind)) {
        // Was "All": keep every other chat of this type ticked.
        kinds = kinds.filter((x) => x !== c.kind);
        chats = [...chats.filter((x) => x.kind !== c.kind), ...this.chats.filter((x) => x.kind === c.kind && x.id !== c.id)];
      } else if (on) chats = [...chats, c];
      else chats = chats.filter((x) => !(x.id === c.id && x.kind === c.kind));
      set({ all: false, kinds, chats });
    };
    const q = this._ddq.toLowerCase();
    const list = k ? this.chats.filter((c) => c.kind === k && c.name.toLowerCase().includes(q)) : [];
    const ticked = (c: ScopeChat) => inAll || !!sc.chats?.some((x) => x.id === c.id && x.kind === c.kind);
    return html`
      <label class="f" style="margin-top:14px">Applies to</label>
      <div class="chips">
        <button class="chip ${sc.all ? 'on' : ''}" @click=${toggleAll}>All chats</button>
        ${(Object.keys(KIND_LABELS) as ChatKind[]).map((kind) => {
          const v = this._ddLabel(sc, kind);
          return html`<button class="chip ${v !== 'None' && !sc.all ? 'on' : ''} ${sc.all ? 'dim' : ''}" @click=${() => openDd(kind)}>${KIND_LABELS[kind][0]}: ${v} ▾</button>`;
        })}
      </div>
      ${k ? html`<div class="ddp">
        <label style="border-bottom:1px solid var(--divider-color,#333)"><input type="checkbox" .checked=${inAll} @change=${(e: Event) => tickAll((e.target as HTMLInputElement).checked)}><b>${KIND_LABELS[k][1]}</b></label>
        <input class="in" style="margin:6px 0" placeholder="Search ${KIND_LABELS[k][0].toLowerCase()}…" .value=${this._ddq} @input=${(e: Event) => { this._ddq = (e.target as HTMLInputElement).value; }}>
        <div class="list">
          ${list.map((c) => html`<label><input type="checkbox" .checked=${ticked(c)} @change=${(e: Event) => tickChat(c, (e.target as HTMLInputElement).checked)}>${c.name}</label>`)}
          ${!list.length ? html`<div class="note" style="padding:4px 6px">${this.chats.some((c) => c.kind === k) ? 'No matches.' : `No ${KIND_LABELS[k][0].toLowerCase()} yet.`}</div>` : nothing}
        </div>
        <div class="note" style="padding:4px 6px 0">"${KIND_LABELS[k][1]}" also covers ${k === 'dm' ? 'new DMs' : `${KIND_LABELS[k][0].toLowerCase()} added later`}.</div>
      </div>` : nothing}`;
  }

  // ── views ──
  render() {
    const v = this._v;
    return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys}
        @cancel=${(e: Event) => { e.preventDefault(); this._close(); }}
        @click=${(e: Event) => { if ((this._menu !== null || this._listMenu !== null) && !(e.composedPath() as Element[]).some((x) => x.classList?.contains('menu'))) { this._menu = null; this._listMenu = null; } }}>
      ${v.kind === 'settings' ? this._renderSettings()
        : v.kind === 'rule' ? this._renderRule()
          : v.kind === 'mark' ? this._renderMark(v.target)
            : v.kind === 'export' ? this._renderExport(v)
              : v.kind === 'import' ? this._renderImport(v)
                : this._renderNotSpam(v.target)}
      ${this._err ? html`<div class="err">${this._err}</div>` : nothing}
    </dialog>`;
  }

  private _renderSettings() {
    const s = this.settings;
    if (this._confirmDel) {
      const r = this._confirmDel;
      const n = this._recent?.filter((m) => ruleMatch(r, m)).length;
      return html`<h3>Delete "${r.name}"?</h3>
        <p>${n === undefined ? '' : `It catches ${n} of your recent messages; they'll show again. `}This can't be undone. You could switch it off instead.</p>
        <div class="acts"><button @click=${() => { this._confirmDel = null; }}>Cancel</button>
          <button ?disabled=${this._busy} @click=${async () => {
            if (await this._save({ ...s, rules: s.rules.filter((x) => x.id !== r.id) }, () => `Deleted "${r.name}"`)) this._confirmDel = null;
          }} style="background:var(--error-color,#f44336);border-color:transparent;color:#fff">Delete</button></div>`;
    }
    const blocked = this._recent?.map((m) => ({ m, h: whyBlocked(s, m) })).filter((x): x is { m: RecentMsg; h: SpamHit } => !!x.h) ?? [];
    const test = this._test.trim();
    const cur = this.current;
    const testHit = test ? whyBlocked(s, { chatId: cur?.id ?? '', kind: cur?.kind ?? 'channel', text: test, sender: '' }, true) : null;
    const q = this._q.toLowerCase();
    const list = s.rules.filter((r) => !q || r.name.toLowerCase().includes(q) || rulePlain(r).toLowerCase().includes(q));
    const toggle = (r: SpamRule) => void this._save({ ...s, rules: s.rules.map((x) => (x.id === r.id ? { ...x, on: !x.on } : x)) });
    const dup = (r: SpamRule) => {
      this._listMenu = null;
      let n = 2;
      while (nameTaken(s.rules, `${r.name} (${n})`)) n++;
      void this._save({ ...s, rules: [...s.rules, { ...clone(r), id: 0, name: `${r.name} (${n})` }] }, () => `Duplicated as "${r.name} (${n})"`);
    };
    return html`
      <h3>Spam filter</h3>
      <div class="note">Shared by everyone using this Home Assistant. Blocked messages are never deleted.</div>
      ${MODES.map(([k, l, d]) => html`<div class="opt ${s.mode === k ? 'on' : ''}" @click=${() => { if (k !== s.mode) void this._save({ ...s, mode: k }); }}>
        <input type="radio" .checked=${s.mode === k} ?disabled=${this._busy}><div><b>${l}</b><small>${d}</small></div></div>`)}
      <div class="h4">Rules · ${s.rules.filter((r) => r.on).length} of ${s.rules.length} on<span class="sp"></span>
        ${s.rules.length > 3 ? html`<input class="in" style="width:180px;text-transform:none;letter-spacing:0" placeholder="Search rules…" .value=${this._q} @input=${(e: Event) => { this._q = (e.target as HTMLInputElement).value; }}>` : nothing}
        <button class="sm" style="text-transform:none;letter-spacing:0" title="Add a rule someone shared with you" @click=${() => this._go({ kind: 'import' })}>Import…</button>
        <button class="sm p" style="text-transform:none;letter-spacing:0" @click=${() => this._go({ kind: 'rule' })}>+ New rule</button></div>
      ${list.map((r) => html`<div class="lrow">
          <button class="sw ${r.on ? 'on' : ''}" title=${r.on ? 'On' : 'Off'} ?disabled=${this._busy} @click=${() => toggle(r)}></button>
          <div class="b"><b>${r.name}</b> <span class="tag">${this._recent === null ? '…' : this._recent.filter((m) => ruleMatch(r, m)).length} caught</span>
            ${usesName(r) ? html` <span class="tag warn" title="Anyone can use any name on a channel">names can be faked</span>` : nothing}
            <div class="sum" title=${rulePlain(r)}>${rulePlain(r)}</div><div class="note">${scopeText(r.scope)}</div></div>
          <button class="sm" @click=${() => this._go({ kind: 'rule', rule: r })}>Edit</button>
          <span class="menu"><button class="sm" @click=${(e: Event) => this._toggleMenu(r.id, e, true)}>⋯</button>
            ${this._listMenu === r.id ? html`<div class="pop" style=${this._menuAt}><button @click=${() => dup(r)}>Duplicate</button>
              <button @click=${() => { this._listMenu = null; this._go({ kind: 'export', root: r.root, name: r.name, scope: r.scope, back: { kind: 'settings' } }); }}>Export (share)…</button>
              <button @click=${() => { this._listMenu = null; this._confirmDel = r; }}>Delete rule…</button></div>` : nothing}</span>
        </div>`)}
      ${!list.length ? html`<p class="note">${s.rules.length ? `No rules match "${this._q}".` : 'No rules yet. Add one here, or tap a message in a chat and choose Mark as spam.'}</p>` : nothing}
      <div class="h4">Test a message</div>
      <input class="in" placeholder="Paste a message to see which rule would catch it" .value=${this._test} @input=${(e: Event) => { this._test = (e.target as HTMLInputElement).value; }}>
      ${test ? html`<div class="note" style="margin-top:6px">${testHit
        ? html`<span class="warn">Would be blocked by ${hitLabel(testHit)}</span>`
        : html`<span class="ok">Would get through.</span>`} (name and key filters aren't checked here)</div>` : nothing}
      <div class="h4"><button class="more" style="padding:0" @click=${() => { this._showBlocked = !this._showBlocked; }}>${this._showBlocked ? '▾' : '▸'} Blocked recently (${this._recent === null ? '…' : blocked.length})</button></div>
      ${this._showBlocked ? (s.mode === 'off' ? html`<p class="note">The filter is off.</p>`
        : blocked.length ? html`<div class="prev">${blocked.map(({ m, h }) => html`<div><b>${m.sender}</b> in ${m.chatName}: ${m.text} <span class="note">· ${hitLabel(h)}</span></div>`)}</div>`
          : html`<p class="note">${this._recent === null ? 'Checking…' : 'Nothing in your last 500 received messages.'}</p>`) : nothing}
      <div class="acts"><button class="p" @click=${() => this._close()}>Done</button></div>`;
  }

  // ── rule editor (nested And/Or) ──
  private _countNode(n: SpamNode, scope: SpamScope): number | null {
    if (this._recent === null) return null;
    return this._recent.filter((m) => inScope(scope, m) && nodeHit(n, m) === true).length;
  }

  private _redraw(): void { if (this._draft) this._draft = { ...this._draft }; }

  private _moveInto(id: number, gid: number, beforeId?: number): void {
    const root = this._draft!.root;
    const node = findNode(root, id)?.node;
    const target = findNode(root, gid)?.node;
    if (!node || !target || target.kind !== 'group') return;
    if (contains(node, gid)) { this._flash("Can't put a group inside itself."); return; }
    if (node.kind === 'group' && depthOf(root, gid) + 1 + height(node) > MAX_DEPTH) { this._flash(`That would go deeper than ${MAX_DEPTH} levels.`); return; }
    const from = findNode(root, id)!.parent!;
    from.children.splice(from.children.indexOf(node), 1);
    const i = beforeId ? target.children.findIndex((c) => c.id === beforeId) : -1;
    if (i >= 0) target.children.splice(i, 0, node); else target.children.push(node);
    tidy(root);
    this._menu = null;
    this._redraw();
  }

  private _flash(t: string): void {
    this._err = t;
    setTimeout(() => { if (this._err === t) this._err = ''; }, 3500);
  }

  private _toggleMenu(id: number, e: Event, list = false): void {
    const open = list ? this._listMenu === id : this._menu === id;
    this._menu = null;
    this._listMenu = null;
    if (open) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const w = 250;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
    const below = window.innerHeight - r.bottom;
    this._menuAt = below > 240 || below > r.top
      ? `top:${r.bottom + 4}px;left:${left}px;max-height:${below - 16}px`
      : `bottom:${window.innerHeight - r.top + 4}px;left:${left}px;max-height:${r.top - 16}px`;
    if (list) this._listMenu = id; else this._menu = id;
  }

  private _menuFor(n: SpamNode) {
    const root = this._draft!.root;
    const parent = findNode(root, n.id!)?.parent;
    const targets = groupList(root).filter((x) => x.g.id !== parent?.id && !contains(n, x.g.id!));
    const moveList = html`<div class="lbl">Move to</div>
      ${targets.map((x) => html`<button @click=${() => this._moveInto(n.id!, x.g.id!)}>${x.label}</button>`)}
      ${!targets.length ? html`<div class="note" style="padding:4px 9px">No other groups</div>` : nothing}`;
    if (n.kind === 'row') {
      return html`<div class="pop" style=${this._menuAt}>${moveList}
        <button @click=${() => { const g = newGroup(parent!.op === 'or' ? 'and' : 'or'); parent!.children.splice(parent!.children.indexOf(n), 0, g); this._moveInto(n.id!, g.id!); }}>New group…</button>
        <div class="lbl">Filter</div>
        <button @click=${() => { const c = { ...clone(n), id: undefined }; withIds(c); parent!.children.splice(parent!.children.indexOf(n) + 1, 0, c); this._menu = null; this._redraw(); }}>Duplicate</button>
        <button @click=${() => this._delete(n)}>Delete</button></div>`;
    }
    const isRoot = n.id === root.id;
    const deep = depthOf(root, n.id!) + 1 >= MAX_DEPTH;
    return html`<div class="pop" style=${this._menuAt}>
      <button @click=${() => this._add(n, 'row')}>Add filter</button>
      <button ?disabled=${deep} @click=${() => this._add(n, 'group')}>Add group</button>
      <div class="lbl">Share</div>
      <button @click=${() => { this._menu = null; const d = this._draft!; this._go({ kind: 'export', root: clone(n), name: isRoot ? d.name : undefined, scope: isRoot ? d.scope : undefined, back: { kind: 'rule', draft: d, rule: this._base } }); }}>Export ${isRoot ? 'the whole rule' : 'this group'}…</button>
      <button ?disabled=${deep} @click=${() => { this._menu = null; this._go({ kind: 'import', into: { draft: this._draft!, base: this._base, gid: n.id! } }); }}>Import into this group…</button>
      ${isRoot ? nothing : html`${moveList}<div class="lbl">Group</div>
        <button @click=${() => { const i = parent!.children.indexOf(n); parent!.children.splice(i, 1, ...n.children); this._menu = null; this._redraw(); this._toast(`Ungrouped. Its filters now follow the ${parent!.op.toUpperCase()} above.`); }}>Ungroup (keep its filters)</button>
        <button @click=${() => this._delete(n)}>Delete group and its filters</button>`}</div>`;
  }

  private _add(g: SpamGroup, what: 'row' | 'group'): void {
    const row = newCond();
    g.children.push(what === 'row' ? row : newGroup(g.op === 'or' ? 'and' : 'or', [row]));
    this._open = new Set([...this._open, g.id!]);
    this._menu = null;
    this._redraw();
    void this.updateComplete.then(() => (this.shadowRoot?.querySelector(`[data-v="${row.id}"]`) as HTMLInputElement | null)?.focus());
  }

  private _delete(n: SpamNode): void {
    const root = this._draft!.root;
    const p = findNode(root, n.id!)?.parent;
    if (!p) return;
    p.children.splice(p.children.indexOf(n), 1);
    tidy(root);
    if (!root.children.length) root.children.push(newCond());
    this._sel.delete(n.id!);
    this._menu = null;
    this._redraw();
  }

  private _dnd(n: SpamNode, isRow: boolean) {
    return {
      start: (e: DragEvent) => { e.stopPropagation(); this._dragId = n.id!; e.dataTransfer?.setData('text/plain', String(n.id)); },
      end: () => { this._dragId = null; this.shadowRoot?.querySelectorAll('.drop-in,.drop-before').forEach((x) => x.classList.remove('drop-in', 'drop-before')); },
      over: (e: DragEvent) => {
        if (this._dragId === null) return;
        e.preventDefault(); e.stopPropagation();
        this.shadowRoot?.querySelectorAll('.drop-in,.drop-before').forEach((x) => x.classList.remove('drop-in', 'drop-before'));
        (e.currentTarget as HTMLElement).classList.add(isRow ? 'drop-before' : 'drop-in');
      },
      drop: (e: DragEvent) => {
        e.preventDefault(); e.stopPropagation();
        const id = this._dragId;
        this._dragId = null;
        (e.currentTarget as HTMLElement).classList.remove('drop-in', 'drop-before');
        if (id === null || id === n.id) return;
        if (isRow) this._moveInto(id, findNode(this._draft!.root, n.id!)!.parent!.id!, n.id);
        else this._moveInto(id, n.id!);
      },
    };
  }

  private _rowT(r: Row): TemplateResult {
    const scope = this._draft!.scope;
    const n = condValid(r) ? this._countNode(r, scope) : null;
    const d = this._dnd(r, true);
    const bad = r.value.trim() && !condValid(r);
    const sel = r.type === 'phrase'
      ? html`<select class="in" @change=${(e: Event) => { const v = (e.target as HTMLSelectElement).value; r.not = v.startsWith('!'); r.match = v.replace('!', '') as SpamCond['match']; this._redraw(); }}>
          ${([['contains', 'contains'], ['word', 'has word'], ['!contains', "doesn't contain"], ['!word', "doesn't have word"]] as const)
            .map(([val, l]) => html`<option value=${val} ?selected=${(r.not ? '!' : '') + r.match === val}>${l}</option>`)}</select>`
      : html`<select class="in" @change=${(e: Event) => { r.not = (e.target as HTMLSelectElement).value === '1'; this._redraw(); }}>
          <option value="" ?selected=${!r.not}>${{ regex: 'matches', name: 'is', key: 'starts with' }[r.type as 'regex']}</option>
          <option value="1" ?selected=${r.not}>${{ regex: "doesn't match", name: 'is not', key: "doesn't start with" }[r.type as 'regex']}</option></select>`;
    return html`<div class="trow ${this._newId === r.id ? 'new' : ''} ${this._sel.has(r.id!) ? 'sel' : ''}" draggable="true"
        @dragstart=${d.start} @dragend=${d.end} @dragover=${d.over} @drop=${d.drop}>
      <span class="hd" title="Drag to move">⠿</span>
      <input type="checkbox" .checked=${this._sel.has(r.id!)} @change=${(e: Event) => { const s = new Set(this._sel); (e.target as HTMLInputElement).checked ? s.add(r.id!) : s.delete(r.id!); this._sel = s; }}>
      <select class="in" @change=${(e: Event) => { r.type = (e.target as HTMLSelectElement).value as CondType; this._redraw(); }}>
        ${(Object.keys(COND_TYPES) as CondType[]).map((t) => html`<option value=${t} ?selected=${r.type === t}>${COND_TYPES[t]}</option>`)}</select>
      ${sel}
      <input class="in grow" data-v=${r.id} .value=${r.value} placeholder=${PH[r.type]} maxlength="200" title=${HELP[r.type] ?? ''}
        @input=${(e: Event) => { r.value = (e.target as HTMLInputElement).value; this._redraw(); }}>
      <span class="cnt ${n ? 'hit' : ''}" title="Recent messages this filter catches on its own">${n === null ? '' : `caught ${n}`}</span>
      ${this._newId === r.id ? html`<span class="tag warn">new</span>` : nothing}
      <span class="menu"><button class="sm" @click=${(e: Event) => this._toggleMenu(r.id!, e)}>⋯</button>${this._menu === r.id ? this._menuFor(r) : nothing}</span>
      ${bad ? html`<div class="note warn" style="flex-basis:100%">${badChars(r.value) ? "Contains a hidden control character or a broken emoji, which can't be stored. Retype it." : r.type === 'regex' ? (riskyRegex(r.value) ? 'A repeat inside a repeat, like (a+)+, can freeze the chat. Simplify it.' : 'Not a valid regex.') : 'A key is hex characters (0-9, a-f).'}</div>` : nothing}
    </div>`;
  }

  private _groupT(g: SpamGroup): TemplateResult {
    const root = this._draft!.root;
    const isRoot = g.id === root.id;
    const depth = depthOf(root, g.id!);
    const n = g.children.length ? this._countNode(g, this._draft!.scope) : null;
    const all = this._open.has(g.id!) || g.children.length <= FOLD + 1;
    const kids = all ? g.children : g.children.slice(0, FOLD);
    const d = this._dnd(g, false);
    return html`<div class="tg ${g.op} ${this._newId === g.id ? 'new' : ''}" draggable=${isRoot ? 'false' : 'true'} @dragstart=${isRoot ? null : d.start} @dragend=${d.end}>
      <div class="gh ${this._sel.has(g.id!) ? 'sel' : ''}">
        ${isRoot ? nothing : html`<span class="hd" title="Drag to move">⠿</span>
          <input type="checkbox" .checked=${this._sel.has(g.id!)} @change=${(e: Event) => { const s = new Set(this._sel); (e.target as HTMLInputElement).checked ? s.add(g.id!) : s.delete(g.id!); this._sel = s; }}>`}
        <select class="in op" @change=${(e: Event) => { g.op = (e.target as HTMLSelectElement).value as 'and' | 'or'; this._redraw(); }}>
          <option value="or" ?selected=${g.op === 'or'}>Or</option><option value="and" ?selected=${g.op === 'and'}>And</option></select>
        <span class="note">${g.op === 'or' ? 'any of these' : 'all of these'}${isRoot ? '' : ` · level ${depth + 1}`}</span><span class="sp"></span>
        <span class="cnt ${n ? 'hit' : ''}">${n === null ? '' : `caught ${n}`}</span>
        <span class="menu"><button class="sm" @click=${(e: Event) => this._toggleMenu(g.id!, e)}>⋯</button>${this._menu === g.id ? this._menuFor(g) : nothing}</span>
      </div>
      <div class="kids" @dragover=${d.over} @drop=${d.drop}>
        ${kids.map((c) => (c.kind === 'group' ? this._groupT(c) : this._rowT(c)))}
        ${!all ? html`<button class="more" @click=${() => { this._open = new Set([...this._open, g.id!]); }}>+ ${g.children.length - FOLD} more ▾</button>`
          : g.children.length > FOLD + 1 ? html`<button class="more" @click=${() => { const s = new Set(this._open); s.delete(g.id!); this._open = s; }}>Show fewer ▴</button>` : nothing}
        <div style="display:flex;gap:6px;margin-top:4px">
          <button class="sm" @click=${() => this._add(g, 'row')}>+ Filter</button>
          <button class="sm" ?disabled=${depth + 1 >= MAX_DEPTH} title=${depth + 1 >= MAX_DEPTH ? 'Deepest level' : ''} @click=${() => this._add(g, 'group')}>+ Group</button>
        </div>
      </div></div>`;
  }

  private _groupSelected(op: 'and' | 'or'): void {
    const root = this._draft!.root;
    const fs = [...this._sel].map((id) => findNode(root, id)).filter((f): f is NonNullable<typeof f> => !!f && !!f.parent);
    const parents = new Set(fs.map((f) => f.parent!.id));
    if (!fs.length || parents.size !== 1) { this._flash('Tick filters that sit in the same group, then group them.'); return; }
    const parent = fs[0].parent!;
    if (depthOf(root, parent.id!) + 1 + Math.max(...fs.map((f) => height(f.node))) + 1 > MAX_DEPTH) { this._flash(`That would go deeper than ${MAX_DEPTH} levels.`); return; }
    const first = Math.min(...fs.map((f) => parent.children.indexOf(f.node)));
    fs.forEach((f) => parent.children.splice(parent.children.indexOf(f.node), 1));
    parent.children.splice(first, 0, newGroup(op, fs.map((f) => f.node)));
    this._sel = new Set();
    this._redraw();
  }

  private _renderRule() {
    const r = this._draft;
    if (!r) return nothing;
    const rows = rowsOf(r.root);
    const valid = rows.length > 0 && rows.every(condValid);
    const editing = !!this._base;
    const taken = nameTaken(this.settings.rules, r.name, this._base?.id);
    const blankExisting = editing && !r.name.trim();
    const save = async () => {
      const clean: SpamRule = clone(r);
      tidy(clean.root);
      const s = this.settings;
      const turnOn = s.mode === 'off';
      const rules = editing ? s.rules.map((x) => (x.id === this._base!.id ? clean : x)) : [...s.rules, { ...clean, id: 0 }];
      const ok = await this._save({ ...s, rules, mode: turnOn ? 'line' : s.mode },
        (res) => { const nm = editing ? clean.name : res.rules[res.rules.length - 1]?.name; return turnOn ? `"${nm}" saved. The filter was off, so it's now on (show a line).` : `"${nm}" saved`; });
      if (ok) this._go({ kind: 'settings' });
    };
    return html`
      <h3>${editing ? 'Edit rule' : 'New rule'}</h3>
      ${this._sel.size ? html`<div class="selbar"><b>${this._sel.size} selected</b><span class="sp"></span>
        <button class="sm" @click=${() => this._groupSelected('or')}>Group as Or</button>
        <button class="sm" @click=${() => this._groupSelected('and')}>Group as And</button>
        <button class="sm" @click=${() => { this._sel = new Set(); }}>Clear</button></div>` : nothing}
      <label class="f">Name<input class="in" .value=${r.name} maxlength="80" placeholder=${editing ? '' : nextRuleName(this.settings.rules)}
        @input=${(e: Event) => { r.name = (e.target as HTMLInputElement).value; this._redraw(); }}></label>
      ${taken ? html`<div class="err">Another rule is already called "${r.name.trim()}".</div>` : blankExisting ? html`<div class="err">Give the rule a name.</div>` : nothing}
      <div class="h4">Block a message if</div>
      ${this._groupT(r.root)}
      ${valid ? (rulePlain(r).length > 300 ? this._readsFolded(r.root)
        : html`<div class="reads"><span class="note">Reads as:</span> ${rulePlain(r)}</div>`) : nothing}
      <p class="note">Drag ⠿ to move, or use ⋯ → Move to. Tick filters and use Group to put them in their own And/Or group.</p>
      ${this._scopePicker(r.scope, (sc) => { r.scope = sc; this._redraw(); })}
      ${valid ? this._preview(r, this._base) : nothing}
      <div class="acts">
        <button @click=${() => this._go({ kind: 'settings' })}>Cancel</button>
        <button class="p" ?disabled=${!valid || taken || blankExisting || this._busy} @click=${save}>${editing ? 'Save' : 'Add rule'}</button>
      </div>`;
  }

  // ── Mark as spam: Where → (Name | Pick rule) → What → create / fine-tune ──
  private _renderMark(t: SpamTarget) {
    const s = this.settings;
    const ex = this._mWhere === 'existing';
    const steps = ex ? ['Where', 'Pick rule', 'What', 'Fine-tune'] : ['Where', 'Name', 'What', 'Save'];
    const cur = { where: 0, name: 1, pick: 1, what: 2 }[this._mStep];
    const head = html`<h3>Mark as spam</h3>
      <div class="steps">${steps.map((x, i) => html`<span class=${i === cur ? 'on' : ''}>${i + 1} · ${x}</span>`)}</div>
      <div class="quote"><b>${t.sender}</b>${t.text}</div>`;
    const opt = (on: boolean, click: () => void, title: unknown, sub: unknown, disabled = false) => html`
      <div class="opt ${on ? 'on' : ''} ${disabled ? 'dis' : ''}" @click=${() => { if (!disabled) click(); }}>
        <input type="radio" .checked=${on} ?disabled=${disabled}><div style="min-width:0"><b>${title}</b><small>${sub}</small></div></div>`;
    if (this._mStep === 'where') {
      return html`${head}<div class="note">Where should this go?</div>
        ${opt(this._mWhere === 'new', () => { this._mWhere = 'new'; }, 'A new rule', 'Starts a rule with just this filter.')}
        ${opt(ex, () => { this._mWhere = 'existing'; }, 'An existing rule', s.rules.length ? `Add it to one of your ${s.rules.length} rules, then fine-tune where it sits.` : 'You have no rules yet.', !s.rules.length)}
        <div class="acts"><button @click=${() => this._close()}>Cancel</button>
          <button class="p" ?disabled=${!this._mWhere} @click=${() => { this._mStep = ex ? 'pick' : 'name'; }}>Next</button></div>`;
    }
    if (this._mStep === 'name') {
      const taken = nameTaken(s.rules, this._mName);
      const next = () => { if (!taken) this._mStep = 'what'; };
      return html`${head}
        <label class="f">Name the new rule<input class="in" maxlength="80" .value=${this._mName} placeholder=${nextRuleName(s.rules)}
          @input=${(e: Event) => { this._mName = (e.target as HTMLInputElement).value; }} @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') next(); }}></label>
        ${taken ? html`<p class="err">You already have a rule called "${this._mName.trim()}". Pick another name, or
            <a href="#" style="color:var(--primary-color)" @click=${(e: Event) => { e.preventDefault(); const r = s.rules.find((x) => x.name.trim().toLowerCase() === this._mName.trim().toLowerCase()); this._mWhere = 'existing'; this._mRule = r?.id ?? null; this._mStep = 'what'; }}>add to that rule instead</a>.</p>`
          : html`<p class="note">Optional. Leave it blank and it'll be called <b>${nextRuleName(s.rules)}</b>. You can rename it any time.</p>`}
        <div class="acts"><button @click=${() => { this._mStep = 'where'; }}>Back</button><button class="p" ?disabled=${taken} @click=${next}>Next</button></div>`;
    }
    if (this._mStep === 'pick') {
      const q = this._q.toLowerCase();
      const list = s.rules.filter((r) => !q || r.name.toLowerCase().includes(q) || rulePlain(r).toLowerCase().includes(q));
      return html`${head}
        <input class="in" placeholder="Search rules by name or what they block…" .value=${this._q} @input=${(e: Event) => { this._q = (e.target as HTMLInputElement).value; }}>
        <div style="max-height:46vh;overflow:auto;margin-top:4px">
          ${list.map((r) => opt(this._mRule === r.id, () => { this._mRule = r.id; },
            html`${r.name} <span class="tag">${this._recent === null ? '…' : this._recent.filter((m) => ruleMatch(r, m)).length} caught</span>${r.on ? '' : html` <span class="tag">off</span>`}`,
            html`<span style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${rulePlain(r)}</span>`))}
          ${!list.length ? html`<p class="note">No rules match "${this._q}".</p>` : nothing}
        </div>
        <div class="acts"><button @click=${() => { this._mStep = 'where'; }}>Back</button>
          <button class="p" ?disabled=${this._mRule === null} @click=${() => { this._mStep = 'what'; }}>Next</button></div>`;
    }
    // what
    const words = t.text.split(/\s+/).filter(Boolean);
    const phrase = words.filter((_, i) => this._pick.has(i)).join(' ');
    const cond: Row = this._choice === 'text' ? newCond('phrase', t.text.trim().slice(0, 200))
      : this._choice === 'phrase' ? newCond('phrase', phrase)
        : this._choice === 'name' ? newCond('name', t.sender) : newCond('key', t.key ?? '');
    const ok = condValid(cond);
    const tgt = ex ? s.rules.find((r) => r.id === this._mRule) : undefined;
    const already = s.rules.filter((r) => rowsOf(r.root).some((c) => c.type === cond.type && c.value.toLowerCase() === cond.value.toLowerCase() && !c.not));
    const name = this._mName.trim() || nextRuleName(s.rules);
    const rule: SpamRule = { id: 0, on: true, name, root: newGroup('or', [cond]), scope: this._markScope };
    const create = async () => {
      const ok2 = await this._save({ ...s, rules: [...s.rules, rule], mode: s.mode === 'off' ? 'line' : s.mode },
        (res) => `"${res.rules[res.rules.length - 1]?.name ?? name}" created${s.mode === 'off' ? '. The filter was off, so it\'s now on (show a line).' : ''}`);
      if (ok2) this._close();
    };
    return html`${head}<div class="note">What should it block?</div>
      ${opt(this._choice === 'text', () => { this._choice = 'text'; }, 'This exact text', 'Catches repeats of this message.')}
      ${opt(this._choice === 'phrase', () => { this._choice = 'phrase'; }, 'A phrase from it', html`Tap the words to use:
        <span class="chips">${words.map((w, i) => html`<button class="chip ${this._pick.has(i) ? 'on' : ''}" @click=${(e: Event) => {
          e.stopPropagation(); const p = new Set(this._pick); p.has(i) ? p.delete(i) : p.add(i); this._pick = p; this._choice = 'phrase';
        }}>${w}</button>`)}</span>`)}
      ${opt(this._choice === 'name', () => { this._choice = 'name'; }, `Sender by name: ${t.sender}`, `Anyone using this name${t.kind === 'channel' ? ' (on channels names can be faked)' : ''}.`)}
      ${t.key ? opt(this._choice === 'key', () => { this._choice = 'key'; }, `This person, by key (${t.key.slice(0, 8)}…)`, 'Only them, whatever name they use.')
        : opt(false, () => undefined, 'This person, by key', "Channel messages don't carry the sender's key, so it isn't known here.", true)}
      ${ok && already.length ? html`<div class="box warnbox">Already in ${already.map((r, i) => html`${i ? ', ' : ''}<b>${r.name}</b>`)}.
          ${!ex ? html`<a href="#" style="color:var(--primary-color)" @click=${(e: Event) => { e.preventDefault(); this._go({ kind: 'rule', rule: already[0] }); }}>Open that rule</a>` : nothing}</div>` : nothing}
      ${ex ? nothing : this._scopePicker(this._markScope, (sc) => { this._markScope = sc; })}
      ${ok && !ex ? this._preview(rule) : nothing}
      <div class="acts"><button @click=${() => { this._mStep = ex ? 'pick' : 'name'; }}>Back</button>
        ${ex ? html`<button class="p" ?disabled=${!ok || !tgt} @click=${() => this._go({ kind: 'rule', rule: tgt, add: cond })}>Open "${tgt?.name}" to fine-tune →</button>`
          : html`<button class="p" ?disabled=${!ok || this._busy} @click=${create}>Create "${name}"</button>`}</div>`;
  }

  // ── share: export / import ──
  /** "24 filters in 3 groups", for exports and imports (the full text can be very long). */
  private _sizeText(root: SpamGroup): string {
    const rows = rowsOf(root).length;
    let groups = 0;
    const walk = (g: SpamGroup) => g.children.forEach((c) => { if (c.kind === 'group') { groups++; walk(c); } });
    walk(root);
    return `${rows} filter${rows === 1 ? '' : 's'}${groups ? ` in ${groups + 1} groups` : ''}`;
  }

  /** The filters as the builder shows them, read-only (for imports). */
  private _treeRO(n: SpamNode, top = true): TemplateResult {
    if (n.kind !== 'group') {
      const op = n.type === 'phrase' ? `${n.not ? "doesn't " : ''}${n.match === 'word' ? (n.not ? 'have word' : 'has word') : (n.not ? 'contain' : 'contains')}`
        : ({ regex: ['matches', "doesn't match"], name: ['is', 'is not'], key: ['starts with', "doesn't start with"] } as const)[n.type][n.not ? 1 : 0];
      return html`<div class="trow ro"><span class="tag">${COND_TYPES[n.type]}</span><span class="note">${op}</span><span class="rov">${n.value}</span></div>`;
    }
    return html`<div class="tg ${n.op}" style=${top ? 'margin-top:0' : ''}>
      <div class="gh"><b class="opl">${n.op === 'or' ? 'Or' : 'And'}</b><span class="note">${n.op === 'or' ? 'any of these' : 'all of these'}</span></div>
      <div class="kids">${n.children.map((c) => this._treeRO(c, false))}</div></div>`;
  }

  /** The full reading, folded away unless asked for. */
  private _readsFolded(root: SpamGroup) {
    return html`<details class="reads"><summary class="note" style="cursor:pointer">${this._sizeText(root)} · show what it blocks</summary>
      <div style="margin-top:6px;max-height:30vh;overflow:auto">${nodePlain(root)}</div></details>`;
  }
  private _renderExport(v: Extract<SpamView, { kind: 'export' }>) {
    const { json, droppedChats } = exportJson(v.root, v.name, v.scope);
    const file = `${(v.name || 'spam-filter').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'spam-filter'}.json`;
    const copy = async () => {
      try { await navigator.clipboard.writeText(json); this._copied = true; } catch { this._flash('Copying was blocked. Select the text and copy it instead.'); }
    };
    const download = () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
      a.download = file;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    return html`<h3>Export ${v.name ? `"${v.name}"` : 'this group'}</h3>
      <p class="note">${this._sizeText(v.root)}. Send this to someone; they paste it into <b>Import…</b> in their spam filter, or load the file.</p>
      ${droppedChats ? html`<p class="note warn">The ${droppedChats} chat${droppedChats === 1 ? '' : 's'} picked in "Applies to" aren't included, as they only exist on this Home Assistant. Whole types (e.g. All channels) are.</p>` : nothing}
      <textarea class="in" readonly rows="12" style="width:100%;font-family:monospace;font-size:12px" @focus=${(e: Event) => (e.target as HTMLTextAreaElement).select()} .value=${json}></textarea>
      <div class="acts"><button @click=${() => this._go(v.back)}>Back</button>
        <button @click=${download}>Download ${file}</button>
        <button class="p" @click=${copy}>${this._copied ? 'Copied ✓' : 'Copy'}</button></div>`;
  }

  private _renderImport(v: Extract<SpamView, { kind: 'import' }>) {
    const s = this.settings;
    const res = this._imp.trim() ? parseImport(this._imp) : null;
    const share = res?.ok ? res.share : undefined;
    const into = v.into;
    const back = () => this._go(into ? { kind: 'rule', draft: into.draft, rule: into.base } : { kind: 'settings' });
    const load = async (e: Event) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      if (f.size > 256 * 1024) { this._flash('That file is too big to be a spam filter.'); return; }
      this._imp = await f.text();
    };
    const onText = (t: string) => { this._imp = t; };
    let body: unknown = nothing;
    let action: unknown = nothing;
    if (res && !res.ok) body = html`<div class="err">${res.error}</div>`;
    if (share) {
      body = html`<div class="note" style="margin-top:10px">${this._sizeText(share.root)}${share.name ? html` · shared as <b>${share.name}</b>` : nothing}</div>
        <div class="ro-box">${this._treeRO(share.root)}</div>`;
      if (into) {
        action = html`<button class="p" @click=${() => {
          const g = findNode(into.draft.root, into.gid)?.node;
          if (!g || g.kind !== 'group') return;
          const add = share.root.children.length === 1 ? share.root.children[0] : share.root;
          if (depthOf(into.draft.root, g.id!) + 1 + height(add) > MAX_DEPTH) { this._flash(`That would go deeper than ${MAX_DEPTH} levels. Import it into a group higher up.`); return; }
          g.children.push(add);
          this._newId = add.id ?? null;
          this._go({ kind: 'rule', draft: { ...into.draft }, rule: into.base });
        }}>Add to the group</button>`;
      } else {
        action = html`<button class="p" @click=${() => {
          // Open it in the normal builder as a new, unsaved rule.
          let nm = share.name?.trim() ?? '';
          if (nm && nameTaken(s.rules, nm)) { let n = 2; while (nameTaken(s.rules, `${nm} (${n})`)) n++; nm = `${nm} (${n})`; }
          this._newId = null;
          this._go({ kind: 'rule', draft: { id: 0, on: true, name: nm, root: share.root, scope: share.scope ?? { all: true } } });
        }}>Open in the rule builder →</button>`;
      }
    }
    return html`<h3>${into ? 'Import into this group' : 'Import a rule'}</h3>
      <p class="note">Paste a filter someone exported, or load the .json file. Nothing in it runs; it's only read as filters, and checked the same way as ones you type.</p>
      <textarea class="in" rows="8" style="width:100%;font-family:monospace;font-size:12px" placeholder='{ "kind": "meshcore-chat-spam-filter", … }'
        .value=${this._imp} @input=${(e: Event) => onText((e.target as HTMLTextAreaElement).value)}></textarea>
      <div style="margin-top:6px"><label class="note">Or load a file: <input type="file" accept=".json,application/json" @change=${load}></label></div>
      ${body}
      <div class="acts"><button @click=${back}>${into ? 'Back to the rule' : 'Cancel'}</button>${action}</div>`;
  }

  private _renderNotSpam(t: SpamTarget) {
    const s = this.settings;
    const h = whyBlocked(s, t);
    if (!h) return html`<h3>Not spam</h3><p>This message isn't blocked any more.</p><div class="acts"><button class="p" @click=${() => this._close()}>OK</button></div>`;
    const many = rowsOf(h.rule.root).length > h.conds.length;
    const showOne = async () => {
      if (await this._save({ ...s, allowed: [...s.allowed, t.id!] }, () => 'Shown. The rule still applies to other messages')) this._close();
    };
    const removePart = async () => {
      const ids = new Set(h.conds.map((c) => c.id));
      const root = clone(h.rule.root);
      const strip = (g: SpamGroup) => { g.children = g.children.filter((c) => !(c.kind === 'row' && ids.has(c.id))); g.children.forEach((c) => { if (c.kind === 'group') strip(c); }); };
      strip(root);
      tidy(root);
      if (await this._save({ ...s, rules: s.rules.map((r) => (r.id === h.rule.id ? { ...r, root } : r)) }, () => 'Removed. The rest of the rule still applies')) this._close();
    };
    const off = async () => {
      if (await this._save({ ...s, rules: s.rules.map((r) => (r.id === h.rule.id ? { ...r, on: false } : r)) }, () => 'Rule turned off')) this._close();
    };
    return html`
      <h3>Not spam</h3>
      <div class="quote"><b>${t.sender}</b>${t.text}</div>
      <p>Blocked by the rule <b>${h.rule.name}</b> (${scopeText(h.rule.scope)}), because it matched <b>${groupText(h.conds)}</b>.</p>
      <div class="acts">
        ${t.id ? html`<button ?disabled=${this._busy} @click=${showOne}>Show just this message</button>` : nothing}
        ${many ? html`<button ?disabled=${this._busy} @click=${removePart}>Remove ${h.conds.length > 1 ? 'those filters' : `"${condLabel(h.conds[0])}"`} from the rule</button>` : nothing}
        <button @click=${() => this._go({ kind: 'rule', rule: h.rule })}>Edit the rule</button>
        <button ?disabled=${this._busy} @click=${off}>Turn the whole rule off</button>
        <button class="p" @click=${() => this._close()}>Cancel</button>
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap { 'meshcore-spam-dialog': MeshCoreSpamDialog }
}
