import { LitElement, html, css, nothing, type PropertyValues } from 'lit';
import { stopHaKeys } from '../utils/stop-ha-keys';
import { customElement, property, state } from 'lit/decorators.js';
import type { HomeAssistant } from '../types';
import { getSpamRecent, setSpamFilter, type SpamRecent } from '../api';
import {
  COND_TYPES, KIND_LABELS, condLabel, condValid, defaultName, groupText, hitLabel, newCond, ruleMatch,
  rulePlain, riskyRegex, scopeText, usesName, whyBlocked,
  type ChatKind, type CondType, type ScopeChat, type SpamCond, type SpamHit, type SpamMode, type SpamRule,
  type SpamScope, type SpamSettings, type SpamTarget,
} from '../utils/spam-filter';

export type SpamView =
  | { kind: 'settings' }
  | { kind: 'rule'; rule?: SpamRule }
  | { kind: 'mark'; target: SpamTarget }
  | { kind: 'notspam'; target: SpamTarget };

interface RecentMsg extends SpamTarget { chatName: string }

const MODES: Array<[SpamMode, string, string]> = [
  ['off', 'Off', 'Show every message. Rules are kept but not used.'],
  ['line', 'On · show a line', 'Blocked messages fold into a line like "3 blocked messages · Show".'],
  ['hidden', 'On · hidden', "No trace in the chat. They're still kept, and listed below."],
];
const HELP: Record<CondType, string> = {
  phrase: "Case doesn't matter. Whole word won't match inside other words (\"sol\" won't catch \"solar\").",
  regex: 'JavaScript regular expression. A loose one can hide far more than you expect, so check the preview.',
  name: 'On channels a sender is only a name, so anyone can use it.',
  key: 'Only known in DMs and rooms. Channel messages carry no key, so this never matches there.',
};
const PH: Record<CondType, string> = { phrase: 'e.g. free btc', regex: 'e.g. t\\.me/\\w+', name: 'e.g. CryptoKing', key: 'e.g. e0a1b2c3' };
/** Same limit as the server (spam_filter.py MAX_GROUPS). */
const MAX_GROUPS = 200;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * The spam filter window: mode, rules, rule editor, Mark as spam and Not spam.
 * Saves the whole shared rule set itself and fires `spam-changed` {settings}
 * and `spam-closed`.
 */
@customElement('meshcore-spam-dialog')
export class MeshCoreSpamDialog extends LitElement {
  @property({ attribute: false }) hass?: HomeAssistant;
  @property({ attribute: false }) settings!: SpamSettings;
  /** Every chat, for "Applies to" and to name the chats in the preview. */
  @property({ attribute: false }) chats: ScopeChat[] = [];
  @property({ attribute: false }) current?: ScopeChat;
  /** Where to open. Later moves inside the window are kept in `_v`, so the
   * page re-rendering (it does on every HA state change) doesn't reset them. */
  @property({ attribute: false }) view: SpamView = { kind: 'settings' };
  @state() private _v: SpamView = { kind: 'settings' };
  private _lastView?: SpamView;

  @state() private _recent: RecentMsg[] | null = null;
  @state() private _draft?: SpamRule;
  @state() private _editing?: number;
  @state() private _test = '';
  @state() private _busy = false;
  @state() private _err = '';
  @state() private _dd: ChatKind | null = null;
  @state() private _ddq = '';
  // Mark as spam
  @state() private _choice: 'text' | 'phrase' | 'name' | 'key' = 'text';
  @state() private _pick = new Set<number>();
  @state() private _target: 'new' | number = 'new';
  @state() private _markScope: SpamScope = { all: true };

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
  `;

  protected willUpdate(changed: PropertyValues): void {
    if (changed.has('view') && this.view !== this._lastView) {
      this._lastView = this.view;
      this._v = this.view;
    }
    if (changed.has('_v')) {
      this._err = '';
      this._dd = null;
      const v = this._v;
      if (v.kind === 'rule') {
        this._draft = v.rule ? clone(v.rule) : { id: 0, on: true, name: '', groups: [[newCond()]], scope: { all: true } };
        this._editing = v.rule?.id;
      }
      if (v.kind === 'mark') {
        this._choice = 'text';
        this._pick = new Set();
        this._target = 'new';
        this._markScope = this.current ? { all: false, kinds: [], chats: [this.current] } : { all: true };
      }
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

  private async _save(next: SpamSettings, done?: string): Promise<boolean> {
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
      if (done) this._toast(done);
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
    this.dispatchEvent(new CustomEvent('spam-changed', { detail: { settings: s }, bubbles: true, composed: true }));
  }

  private _toast(message: string): void {
    this.dispatchEvent(new CustomEvent('hass-notification', { detail: { message }, bubbles: true, composed: true }));
  }

  private _go(view: SpamView): void { this._v = view; }

  // ── preview ──
  /** With `base` (adding to an existing rule) only counts what the change adds. */
  private _preview(rule: SpamRule, base?: SpamRule) {
    if (this._recent === null) return html`<div class="box note">Checking your recent messages…</div>`;
    const hits = this._recent.filter((m) => ruleMatch(rule, m) && !(base && ruleMatch(base, m)));
    const n = this._recent.length;
    const already = base ? this._recent.filter((m) => ruleMatch(base, m)).length : 0;
    const note = base ? html` <span class="note">(the rule already catches ${already})</span>` : nothing;
    if (!hits.length) return html`<div class="box okbox">${base ? 'Wouldn\'t catch anything new' : 'Wouldn\'t hide any'} of your last ${n} received messages.${note}</div>`;
    return html`<div class="box warnbox">Would ${base ? 'also ' : ''}hide <b>${hits.length}</b>${base ? ' more' : ''} of your last ${n} received messages:${note}
      <div class="prev">${hits.slice(0, 100).map((m) => html`<div><b>${m.sender}</b> in ${m.chatName}: ${m.text}</div>`)}</div></div>`;
  }

  private _recentCount(rule: SpamRule): string {
    if (this._recent === null) return '…';
    return String(this._recent.filter((m) => ruleMatch(rule, m)).length);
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
    return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} @cancel=${(e: Event) => { e.preventDefault(); this._close(); }}>
      ${v.kind === 'settings' ? this._renderSettings()
        : v.kind === 'rule' ? this._renderRule()
          : v.kind === 'mark' ? this._renderMark(v.target)
            : this._renderNotSpam(v.target)}
      ${this._err ? html`<div class="err">${this._err}</div>` : nothing}
    </dialog>`;
  }

  private _renderSettings() {
    const s = this.settings;
    const blocked = this._recent?.map((m) => ({ m, h: whyBlocked(s, m) })).filter((x): x is { m: RecentMsg; h: SpamHit } => !!x.h) ?? [];
    const test = this._test.trim();
    const cur = this.current;
    const testHit = test && cur ? whyBlocked(s, { chatId: cur.id, kind: cur.kind, text: test, sender: '' }, true) : null;
    const setMode = (mode: SpamMode) => { if (mode !== s.mode) void this._save({ ...s, mode }); };
    const toggle = (r: SpamRule) => void this._save({ ...s, rules: s.rules.map((x) => (x.id === r.id ? { ...x, on: !x.on } : x)) });
    const remove = (r: SpamRule) => {
      if (!confirm(`Remove the rule "${r.name}"? Messages it hid will show again.`)) return;
      void this._save({ ...s, rules: s.rules.filter((x) => x.id !== r.id) }, 'Rule removed');
    };
    return html`
      <h3>Spam filter</h3>
      <div class="note">Shared by everyone using this Home Assistant. Blocked messages are never deleted.</div>
      ${MODES.map(([k, l, d]) => html`<div class="opt ${s.mode === k ? 'on' : ''}" @click=${() => setMode(k)}>
        <input type="radio" .checked=${s.mode === k} ?disabled=${this._busy}><div><b>${l}</b><small>${d}</small></div></div>`)}
      <div class="h4">Rules <span class="sp"></span><button class="sm" @click=${() => this._go({ kind: 'rule' })}>+ Add rule</button></div>
      ${s.rules.length ? html`<table><thead><tr><th></th><th>Blocks</th><th>Where</th><th title="Of your last 500 received messages">Recent</th><th></th></tr></thead><tbody>
        ${s.rules.map((r) => html`<tr>
          <td><button class="sw ${r.on ? 'on' : ''}" title=${r.on ? 'On' : 'Off'} ?disabled=${this._busy} @click=${() => toggle(r)}></button></td>
          <td><b>${r.name}</b>${usesName(r) ? html` <span class="tag warn" title="Anyone can use any name on a channel">names can be faked</span>` : nothing}
            <div class="note">${rulePlain(r)}</div></td>
          <td>${scopeText(r.scope)}</td>
          <td>${this._recentCount(r)}</td>
          <td class="act"><button class="sm" @click=${() => this._go({ kind: 'rule', rule: r })}>Edit</button> <button class="sm" title="Remove" @click=${() => remove(r)}>✕</button></td>
        </tr>`)}</tbody></table>`
        : html`<p class="note">No rules yet. Add one here, or tap a message and choose <b>Mark as spam</b>.</p>`}
      <div class="h4">Test a message</div>
      <input class="in" placeholder="Paste a message to see which rule would catch it" .value=${this._test} @input=${(e: Event) => { this._test = (e.target as HTMLInputElement).value; }}>
      ${test ? html`<div class="note" style="margin-top:6px">${testHit
        ? html`<span class="warn">Would be blocked by ${hitLabel(testHit)}</span>`
        : html`<span class="ok">Would get through.</span>`}${cur ? html` (as if posted in ${cur.name}; name and key rules aren't checked here)` : nothing}</div>` : nothing}
      <div class="h4">Blocked recently (${this._recent === null ? '…' : blocked.length})</div>
      ${s.mode === 'off' ? html`<p class="note">The filter is off.</p>`
        : blocked.length ? html`<div class="prev">${blocked.map(({ m, h }) => html`<div><b>${m.sender}</b> in ${m.chatName}: ${m.text} <span class="note">· ${hitLabel(h)}</span></div>`)}</div>`
          : html`<p class="note">${this._recent === null ? 'Checking…' : 'Nothing in your last 500 received messages.'}</p>`}
      <div class="acts"><button class="p" @click=${() => this._close()}>Done</button></div>`;
  }

  private _renderRule() {
    const r = this._draft;
    if (!r) return nothing;
    const upd = () => { this._draft = { ...r }; };
    const conds = r.groups.flat();
    const valid = conds.length > 0 && conds.every(condValid);
    const condRow = (c: SpamCond, gi: number, ci: number) => {
      const setType = (t: CondType) => { c.type = t; upd(); };
      const sel = c.type === 'phrase'
        ? html`<select class="in" @change=${(e: Event) => { const v = (e.target as HTMLSelectElement).value; c.not = v.startsWith('!'); c.match = v.replace('!', '') as SpamCond['match']; upd(); }}>
            ${([['contains', 'contains'], ['word', 'has whole word'], ['!contains', "doesn't contain"], ['!word', "doesn't have word"]] as const)
              .map(([val, l]) => html`<option value=${val} ?selected=${(c.not ? '!' : '') + c.match === val}>${l}</option>`)}</select>`
        : html`<select class="in" @change=${(e: Event) => { c.not = (e.target as HTMLSelectElement).value === '1'; upd(); }}>
            <option value="" ?selected=${!c.not}>${{ regex: 'matches', name: 'is', key: 'starts with' }[c.type as 'regex']}</option>
            <option value="1" ?selected=${c.not}>${{ regex: "doesn't match", name: 'is not', key: "doesn't start with" }[c.type as 'regex']}</option></select>`;
      const bad = c.value.trim() && !condValid(c);
      return html`${ci ? html`<div class="and">AND</div>` : nothing}
        <div class="row">
          <select class="in" @change=${(e: Event) => setType((e.target as HTMLSelectElement).value as CondType)}>
            ${(Object.keys(COND_TYPES) as CondType[]).map((t) => html`<option value=${t} ?selected=${c.type === t}>${COND_TYPES[t]}</option>`)}</select>
          ${sel}
          <input class="in grow" .value=${c.value} placeholder=${PH[c.type]} maxlength="200" @input=${(e: Event) => { c.value = (e.target as HTMLInputElement).value; upd(); }}>
          <button class="sm" title="Remove" @click=${() => { r.groups[gi].splice(ci, 1); if (!r.groups[gi].length) r.groups.splice(gi, 1); if (!r.groups.length) r.groups = [[newCond()]]; upd(); }}>✕</button>
        </div>
        ${bad ? html`<div class="note warn">${c.type === 'regex' ? (riskyRegex(c.value) ? 'A repeat inside a repeat, like (a+)+, can freeze the chat. Simplify it.' : 'Not a valid regex.') : 'A key is hex characters (0-9, a-f).'}</div>` : nothing}
        ${c.type !== 'phrase' ? html`<div class="note">${HELP[c.type]}</div>` : nothing}`;
    };
    const save = async () => {
      const clean: SpamRule = { ...r, groups: r.groups.map((g) => g.filter((c) => c.value.trim())).filter((g) => g.length) };
      if (!clean.name.trim()) clean.name = defaultName(clean);
      const s = this.settings;
      const rules = this._editing ? s.rules.map((x) => (x.id === this._editing ? clean : x)) : [...s.rules, { ...clean, id: 0 }];
      const turnOn = s.mode === 'off';
      const ok = await this._save({ ...s, rules, mode: turnOn ? 'line' : s.mode },
        turnOn ? "Rule saved. The filter was off, so it's now on (show a line)." : 'Rule saved');
      if (ok) this._go({ kind: 'settings' });
    };
    return html`
      <h3>${this._editing ? 'Edit rule' : 'New rule'}</h3>
      <label class="f">Name<input class="in" .value=${r.name} maxlength="80" placeholder="e.g. meshcore.co.uk spam" @input=${(e: Event) => { r.name = (e.target as HTMLInputElement).value; }}></label>
      <div class="h4">Block a message if</div>
      ${r.groups.map((g, gi) => html`
        ${gi ? html`<div class="or"><span class="tag" style="font-weight:700">OR</span></div>` : nothing}
        <div class="grp">
          <div class="note" style="margin-bottom:6px">${r.groups.length > 1 ? `Group ${gi + 1}: ` : ''}${g.length > 1 ? 'all of these' : 'this'}</div>
          ${g.map((c, ci) => condRow(c, gi, ci))}
          <button class="sm" style="margin-top:6px" @click=${() => { g.push(newCond()); upd(); }}>+ AND condition</button>
        </div>`)}
      <button style="margin-top:8px" @click=${() => { r.groups.push([newCond()]); upd(); }}>+ OR group</button>
      <p class="note">Inside a box every condition must match (AND). The rule blocks if any box matches (OR).
        ${conds.length > 1 && valid ? html`<br>Reads as: <b>${rulePlain(r)}</b>` : nothing}</p>
      ${this._scopePicker(r.scope, (sc) => { r.scope = sc; upd(); })}
      ${valid ? this._preview(r) : nothing}
      <div class="acts">
        <button @click=${() => this._go({ kind: 'settings' })}>Cancel</button>
        <button class="p" ?disabled=${!valid || this._busy} @click=${save}>${this._editing ? 'Save' : 'Add rule'}</button>
      </div>`;
  }

  private _renderMark(t: SpamTarget) {
    const words = t.text.split(/\s+/).filter(Boolean);
    const phrase = words.filter((_, i) => this._pick.has(i)).join(' ');
    const cond: SpamCond = this._choice === 'text' ? newCond('phrase', t.text.trim().slice(0, 200))
      : this._choice === 'phrase' ? newCond('phrase', phrase)
        : this._choice === 'name' ? newCond('name', t.sender) : newCond('key', t.key ?? '');
    const s = this.settings;
    const tgt = typeof this._target === 'number' ? s.rules.find((r) => r.id === this._target) : undefined;
    const rule: SpamRule = tgt
      ? { ...clone(tgt), on: true, groups: [...clone(tgt.groups), [cond]] }
      : { id: 0, on: true, name: '', groups: [[cond]], scope: this._markScope };
    const ok = condValid(cond);
    const opt = (k: typeof this._choice, title: unknown, sub: unknown, disabled = false) => html`
      <div class="opt ${this._choice === k ? 'on' : ''} ${disabled ? 'dis' : ''}" @click=${() => { if (!disabled) this._choice = k; }}>
        <input type="radio" .checked=${this._choice === k} ?disabled=${disabled}><div><b>${title}</b><small>${sub}</small></div></div>`;
    const go = async () => {
      let rules: SpamRule[];
      if (tgt) rules = s.rules.map((r) => (r.id === tgt.id ? { ...r, on: true, groups: [...r.groups, [cond]] } : r));
      else rules = [...s.rules, { ...rule, name: condLabel(cond).slice(0, 80) }];
      const ok2 = await this._save({ ...s, rules, mode: s.mode === 'off' ? 'line' : s.mode },
        tgt ? `Added to ${tgt.name}` : `Blocked · ${condLabel(cond)}`);
      if (ok2) this._close();
    };
    return html`
      <h3>Mark as spam</h3>
      <div class="quote"><b>${t.sender}</b>${t.text}</div>
      <div class="h4">Block</div>
      ${opt('text', 'This exact text', 'Catches repeats of this message.')}
      ${opt('phrase', 'A phrase from it', html`Tap the words to use:
        <span class="chips">${words.map((w, i) => html`<button class="chip ${this._pick.has(i) ? 'on' : ''}" @click=${(e: Event) => {
          e.stopPropagation(); const p = new Set(this._pick); p.has(i) ? p.delete(i) : p.add(i); this._pick = p; this._choice = 'phrase';
        }}>${w}</button>`)}</span>`)}
      ${opt('name', `Sender by name: ${t.sender}`, `Anyone using this name${t.kind === 'channel' ? ' (on channels names can be faked)' : ''}.`)}
      ${t.key
        ? opt('key', `This person, by key (${t.key.slice(0, 8)}…)`, 'Only them, whatever name they use.')
        : opt('key', 'This person, by key', "Channel messages don't carry the sender's key, so it isn't known here.", true)}
      <label class="f" style="margin-top:12px">Put it in
        <select class="in" style="width:100%" @change=${(e: Event) => { const v = (e.target as HTMLSelectElement).value; this._target = v === 'new' ? 'new' : Number(v); }}>
          <option value="new">A new rule</option>
          ${s.rules.map((r) => html`<option value=${r.id} ?selected=${this._target === r.id} ?disabled=${r.groups.length >= MAX_GROUPS}>Add to: ${r.name}${r.groups.length >= MAX_GROUPS ? ' (full)' : ''}</option>`)}
        </select></label>
      ${tgt ? html`<p class="note">Adds "${condLabel(cond)}" to this rule as a new OR group, so it catches messages on its own. Edit the rule afterwards to AND it with something.
          It applies where the rule does: ${scopeText(tgt.scope)}.${tgt.on ? '' : ' The rule is off and will be turned on.'}</p>`
        : this._scopePicker(this._markScope, (sc) => { this._markScope = sc; })}
      ${ok ? this._preview(rule, tgt) : nothing}
      <div class="acts"><button @click=${() => this._close()}>Cancel</button>
        <button class="p" ?disabled=${!ok || this._busy} @click=${go}>Block</button></div>`;
  }

  private _renderNotSpam(t: SpamTarget) {
    const s = this.settings;
    const h = whyBlocked(s, t);
    if (!h) return html`<h3>Not spam</h3><p>This message isn't blocked any more.</p><div class="acts"><button class="p" @click=${() => this._close()}>OK</button></div>`;
    const multi = h.rule.groups.length > 1;
    const keys = new Set(h.conds.map((c) => JSON.stringify(c)));
    const showOne = async () => {
      if (await this._save({ ...s, allowed: [...s.allowed, t.id!] }, 'Shown. The rule still applies to other messages')) this._close();
    };
    const removePart = async () => {
      const groups = h.rule.groups.filter((g) => !(g.length === h.conds.length && g.every((c) => keys.has(JSON.stringify(c)))));
      if (await this._save({ ...s, rules: s.rules.map((r) => (r.id === h.rule.id ? { ...r, groups } : r)) }, 'Removed that part. The rest of the rule still applies')) this._close();
    };
    const off = async () => {
      if (await this._save({ ...s, rules: s.rules.map((r) => (r.id === h.rule.id ? { ...r, on: false } : r)) }, 'Rule turned off')) this._close();
    };
    return html`
      <h3>Not spam</h3>
      <div class="quote"><b>${t.sender}</b>${t.text}</div>
      <p>Blocked by the rule <b>${h.rule.name}</b> (${scopeText(h.rule.scope)}), because it matched <b>${groupText(h.conds)}</b>.</p>
      <div class="acts">
        ${t.id ? html`<button ?disabled=${this._busy} @click=${showOne}>Show just this message</button>` : nothing}
        ${multi ? html`<button ?disabled=${this._busy} @click=${removePart}>Remove "${groupText(h.conds)}" from the rule</button>` : nothing}
        <button @click=${() => this._go({ kind: 'rule', rule: h.rule })}>Edit the rule</button>
        <button ?disabled=${this._busy} @click=${off}>Turn the whole rule off</button>
        <button class="p" @click=${() => this._close()}>Cancel</button>
      </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap { 'meshcore-spam-dialog': MeshCoreSpamDialog }
}
