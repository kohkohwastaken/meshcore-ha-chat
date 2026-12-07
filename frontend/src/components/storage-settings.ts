import { LitElement, html, css, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { HomeAssistant } from '../types';
import {
  clearChatHistory, getStorage, setStorage,
  type ChatKindKey, type KeepRule, type StorageChat, type StorageOverview, type StorageSettings,
} from '../api';
import { stopHaKeys } from '../utils/stop-ha-keys';

const KINDS: ChatKindKey[] = ['channel', 'dm', 'room'];
const KIND_PLURAL: Record<ChatKindKey, string> = { channel: 'Channels', dm: 'Direct messages', room: 'Rooms' };
const KIND_ONE: Record<ChatKindKey, string> = { channel: 'Channel', dm: 'Direct message', room: 'Room' };
const KIND_COLOUR: Record<ChatKindKey, string> = { channel: '#03a9f4', dm: '#66bb6a', room: '#ab47bc' };
export const COUNTS: Array<[number, string]> = [
  [500, '500'], [1000, '1,000'], [2000, '2,000'], [5000, '5,000'], [10000, '10,000'],
  [25000, '25,000'], [50000, '50,000'], [100000, '100,000'], [0, 'No limit'],
];
export const DAYS: Array<[number, string]> = [
  [7, '7 days'], [30, '30 days'], [90, '90 days'], [180, '6 months'], [365, '1 year'], [730, '2 years'], [0, 'Forever'],
];

export function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** "5,000 messages or 90 days", "Forever"… */
export function keepText(r: KeepRule): string {
  if ('forever' in r) return 'Forever';
  const n = r.count ? `${r.count.toLocaleString()} messages` : '';
  const d = r.days ? (DAYS.find(([v]) => v === r.days)?.[1] ?? `${r.days} days`) : '';
  return n && d ? `${n} or ${d}` : n || d || 'Forever';
}

/** Options for a select, keeping an unusual saved value selectable. */
function opts(list: Array<[number, string]>, value: number, unit: string) {
  const all = list.some(([v]) => v === value) ? list : [...list, [value, `${value.toLocaleString()} ${unit}`] as [number, string]];
  return all.map(([v, l]) => html`<option value=${v} ?selected=${v === value}>${l}</option>`);
}

/**
 * Settings → Message storage: how long messages are kept, shared by
 * everyone. Admins change it; others see it read-only.
 */
@customElement('meshcore-storage-settings')
export class StorageSettingsCard extends LitElement {
  @property({ attribute: false }) hass?: HomeAssistant;
  @state() private _data: StorageOverview | null = null;
  @state() private _err = '';
  @state() private _saved = false;
  @state() private _edit: StorageChat | null = null;
  @state() private _clearing: StorageChat | null = null;
  @state() private _busy = false;
  private _loaded = false;
  private _savedTimer?: number;

  protected updated(): void {
    if (this.hass && !this._loaded) {
      this._loaded = true;
      void this._load();
    }
  }

  private async _load() {
    if (!this.hass) return;
    try {
      this._data = await getStorage(this.hass);
      this._err = '';
    } catch {
      this._err = "Couldn't load message storage.";
    }
  }

  private async _save(next: StorageSettings) {
    if (!this.hass || !this._data) return;
    const before = this._data;
    this._data = { ...before, settings: next };
    try {
      const r = await setStorage(this.hass, next);
      this._data = { ...this._data, settings: r.settings };
      this._err = '';
      this._saved = true;
      clearTimeout(this._savedTimer);
      this._savedTimer = window.setTimeout(() => { this._saved = false; }, 1500);
      // The clean-up runs straight after a save; refresh the counts shortly.
      window.setTimeout(() => void this._load(), 2500);
    } catch (e) {
      const err = e as { code?: string; message?: string };
      this._err = err.code === 'conflict' ? 'Someone else changed these just now. Their version is loaded.' : err.message ?? "Couldn't save.";
      await this._load();
    }
  }

  private _setDefault(kind: ChatKindKey, field: 'count' | 'days', value: number) {
    const s = this._data!.settings;
    void this._save({ ...s, defaults: { ...s.defaults, [kind]: { ...s.defaults[kind], [field]: value } } });
  }

  private _rule(c: StorageChat): { rule: KeepRule; own: boolean } {
    const s = this._data!.settings;
    const own = s.chats[c.entity_id];
    return own ? { rule: own, own: true } : { rule: s.defaults[c.kind], own: false };
  }

  static styles = css`
    :host { display: block; }
    .card { background: var(--card-background-color); border: 1px solid var(--divider-color, #e0e0e0); border-radius: 12px; padding: 16px; margin-bottom: 16px; }
    h2 { font-size: 15px; font-weight: 600; margin: 0 0 8px; color: var(--primary-text-color); }
    h3 { font-size: 13px; font-weight: 600; margin: 16px 0 6px; color: var(--primary-text-color); }
    .help { font-size: 12px; color: var(--secondary-text-color); line-height: 1.45; margin: 0 0 8px; }
    .bar { height: 10px; background: rgba(127, 127, 127, 0.2); border-radius: 5px; overflow: hidden; display: flex; margin: 8px 0 4px; }
    .bar span { display: block; height: 100%; }
    .legend { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; color: var(--secondary-text-color); }
    .legend i { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 4px; }
    .grid { display: grid; grid-template-columns: minmax(110px, auto) 1fr 1fr; gap: 6px 12px; align-items: center; font-size: 13px; }
    .grid .h { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--secondary-text-color); }
    select, input[type='number'] { padding: 6px 8px; border-radius: 8px; border: 1px solid var(--divider-color, #555);
      background: var(--card-background-color); color: var(--primary-text-color); font: inherit; font-size: 13px; }
    input[type='number'] { width: 96px; }
    .ctl { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; font-size: 13px; }
    .unit { color: var(--secondary-text-color); font-size: 12px; }
    label.r { display: flex; gap: 8px; align-items: center; padding: 3px 0; font-size: 13px; cursor: pointer; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th { text-align: left; font-weight: 500; color: var(--secondary-text-color); font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; padding: 6px; border-bottom: 1px solid var(--divider-color, #444); }
    td { padding: 8px 6px; border-bottom: 1px solid var(--divider-color, #333); vertical-align: middle; }
    td.num, th.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .kind { display: block; font-size: 11px; color: var(--secondary-text-color); }
    .rule b { font-weight: 500; } .rule span { font-size: 11.5px; color: var(--secondary-text-color); }
    button { font: inherit; font-size: 12.5px; border-radius: 8px; padding: 5px 10px; cursor: pointer;
      border: 1px solid var(--divider-color, #444); background: transparent; color: var(--primary-text-color); }
    button.pri { background: var(--primary-color, #03a9f4); border-color: var(--primary-color, #03a9f4); color: var(--text-primary-color, #fff); }
    button.danger { color: var(--error-color, #ef5350); }
    button:disabled { opacity: 0.5; cursor: default; }
    .err { color: var(--error-color); font-size: 12px; margin-top: 6px; }
    .ok { color: var(--success-color, #4caf50); font-size: 12px; margin-left: 8px; }
    .ov { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5); display: grid; place-items: center; z-index: 20; }
    .dlg { background: var(--card-background-color); color: var(--primary-text-color); border-radius: 12px; padding: 18px; width: min(400px, 92vw); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4); }
    .dlg h3 { margin: 0 0 4px; font-size: 16px; }
    .acts { display: flex; gap: 8px; justify-content: space-between; margin-top: 16px; flex-wrap: wrap; }
    @media (max-width: 600px) { .grid { grid-template-columns: 1fr 1fr; } .grid .k { grid-column: 1 / -1; font-weight: 500; } .grid .h { display: none; } td.size, th.size { display: none; } }
  `;

  render() {
    if (!this._data) {
      return html`<div class="card"><h2>Message storage</h2><p class="help">${this._err || 'Loading…'}</p></div>`;
    }
    const { settings: s, chats, total, admin } = this._data;
    const byKind = (k: ChatKindKey) => chats.filter((c) => c.kind === k).reduce((a, c) => a + c.bytes, 0);
    const capB = s.cap_mb * 1024 * 1024;
    const scale = capB || Math.max(total.bytes, 1);
    const shown = chats.filter((c) => c.count > 0 || s.chats[c.entity_id]);
    return html`
      <div class="card" @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys}>
        <h2>Message storage ${this._saved ? html`<span class="ok">Saved</span>` : nothing}</h2>
        <p class="help">${total.count.toLocaleString()} messages in ${chats.filter((c) => c.count).length} chats, taking
          <b>${sizeText(total.bytes)}</b>${capB ? ` of your ${s.cap_mb.toLocaleString()} MB limit` : ''}
          (the database file is ${sizeText(total.file_bytes)}). Shared by everyone using this Home Assistant${admin ? '' : '; only admins can change it'}.</p>
        <div class="bar">${KINDS.map((k) => html`<span style="width:${Math.min(100, (100 * byKind(k)) / scale)}%;background:${KIND_COLOUR[k]}"></span>`)}</div>
        <div class="legend">${KINDS.map((k) => html`<span><i style="background:${KIND_COLOUR[k]}"></i>${KIND_PLURAL[k]} ${sizeText(byKind(k))}</span>`)}
          ${capB ? html`<span>Free ${sizeText(Math.max(0, capB - total.bytes))}</span>` : nothing}</div>

        <h3>How long to keep messages</h3>
        <p class="help">Defaults for each kind of chat. A message is removed when its chat goes over the count <b>or</b> it's older than the age, whichever comes first. Individual chats can be set differently below.</p>
        <div class="grid">
          <span class="h"></span><span class="h">Most messages per chat</span><span class="h">Oldest kept</span>
          ${KINDS.map((k) => html`
            <span class="k">${KIND_PLURAL[k]}</span>
            <select aria-label="${KIND_PLURAL[k]}: most messages per chat" ?disabled=${!admin}
              @change=${(e: Event) => this._setDefault(k, 'count', Number((e.target as HTMLSelectElement).value))}>
              ${opts(COUNTS, s.defaults[k].count, 'messages')}</select>
            <select aria-label="${KIND_PLURAL[k]}: oldest kept" ?disabled=${!admin}
              @change=${(e: Event) => this._setDefault(k, 'days', Number((e.target as HTMLSelectElement).value))}>
              ${opts(DAYS, s.defaults[k].days, 'days')}</select>`)}
        </div>

        <h3>Total size limit</h3>
        <p class="help">A ceiling for all messages together. When it's reached, the oldest messages are removed first, from whichever chats hold the most, so one busy channel can't push out everything else. Chats set to <b>keep forever</b> are never trimmed by this.</p>
        <div class="ctl">
          <select aria-label="Total size limit" ?disabled=${!admin}
            @change=${(e: Event) => void this._save({ ...s, cap_mb: (e.target as HTMLSelectElement).value === '1' ? 500 : 0 })}>
            <option value="0" ?selected=${!s.cap_mb}>No total limit</option>
            <option value="1" ?selected=${!!s.cap_mb}>Limit total size to</option>
          </select>
          ${s.cap_mb ? html`<input type="number" min="10" max="100000" step="10" .value=${String(s.cap_mb)} ?disabled=${!admin}
            aria-label="Total size limit in MB"
            @change=${(e: Event) => { const v = Math.round(Number((e.target as HTMLInputElement).value)); if (v >= 10 && v <= 100000) void this._save({ ...s, cap_mb: v }); else (e.target as HTMLInputElement).value = String(s.cap_mb); }} />
            <span class="unit">MB</span>` : nothing}
        </div>

        <h3>Spam</h3>
        <p class="help">Messages caught by the spam filter above.</p>
        <label class="r"><input type="radio" name="spam" ?disabled=${!admin} .checked=${s.spam.mode === 'keep'}
          @change=${() => void this._save({ ...s, spam: { ...s.spam, mode: 'keep' } })} /> Keep them like any other message <span class="unit">(they stay hidden in chats)</span></label>
        <label class="r"><input type="radio" name="spam" ?disabled=${!admin} .checked=${s.spam.mode === 'days'}
          @change=${() => void this._save({ ...s, spam: { ...s.spam, mode: 'days' } })} /> Delete them after
          <input type="number" min="1" max="365" .value=${String(s.spam.days)} style="width:64px" aria-label="Days before spam is deleted"
            ?disabled=${!admin || s.spam.mode !== 'days'}
            @change=${(e: Event) => { const v = Math.round(Number((e.target as HTMLInputElement).value)); if (v >= 1 && v <= 365) void this._save({ ...s, spam: { mode: 'days', days: v } }); else (e.target as HTMLInputElement).value = String(s.spam.days); }} /> days</label>

        <h3>Chats</h3>
        <p class="help">What each chat holds now and what it keeps.${admin ? html` Use <b>Change</b> to set a chat apart from the defaults.` : ''}</p>
        ${shown.length ? html`<table>
          <thead><tr><th>Chat</th><th class="num">Messages</th><th class="num size">Size</th><th>Keeps</th>${admin ? html`<th></th>` : nothing}</tr></thead>
          <tbody>${shown.map((c) => {
            const { rule, own } = this._rule(c);
            return html`<tr>
              <td>${c.name}<span class="kind">${KIND_ONE[c.kind]}</span></td>
              <td class="num">${c.count.toLocaleString()}</td>
              <td class="num size">${sizeText(c.bytes)}</td>
              <td class="rule"><b>${keepText(rule)}</b> <span>· ${own ? 'set for this chat' : `default for all ${KIND_PLURAL[c.kind].toLowerCase()}`}</span></td>
              ${admin ? html`<td class="num"><button @click=${() => { this._edit = c; }}>Change</button></td>` : nothing}
            </tr>`;
          })}</tbody></table>` : html`<p class="help">No messages stored yet.</p>`}
        ${this._err ? html`<div class="err">${this._err}</div>` : nothing}
      </div>
      ${this._edit ? this._renderEdit(this._edit) : nothing}
      ${this._clearing ? this._renderClear(this._clearing) : nothing}`;
  }

  private _renderEdit(c: StorageChat) {
    const s = this._data!.settings;
    const own = s.chats[c.entity_id];
    const d = s.defaults[c.kind];
    const mode = !own ? 'default' : 'forever' in own ? 'forever' : 'custom';
    const start = own && !('forever' in own) ? own : d;
    const close = () => { this._edit = null; };
    const save = () => {
      const root = this.renderRoot;
      const m = (root.querySelector('input[name="keep"]:checked') as HTMLInputElement | null)?.value ?? 'default';
      const chatsNext = { ...s.chats };
      if (m === 'default') delete chatsNext[c.entity_id];
      else if (m === 'forever') chatsNext[c.entity_id] = { forever: true };
      else chatsNext[c.entity_id] = {
        count: Number((root.querySelector('#oc') as HTMLSelectElement).value),
        days: Number((root.querySelector('#od') as HTMLSelectElement).value),
      };
      close();
      void this._save({ ...s, chats: chatsNext });
    };
    return html`<div class="ov" @click=${(e: Event) => { if (e.target === e.currentTarget) close(); }}
      @keydown=${(e: KeyboardEvent) => { stopHaKeys(e); if (e.key === 'Escape') close(); }}>
      <div class="dlg" role="dialog" aria-label="Keep settings for ${c.name}">
        <h3>${c.name}</h3>
        <p class="help">${c.count.toLocaleString()} messages · ${sizeText(c.bytes)}</p>
        <label class="r"><input type="radio" name="keep" value="default" ?checked=${mode === 'default'} />
          Default for all ${KIND_PLURAL[c.kind].toLowerCase()}: <b>${keepText(d)}</b></label>
        <label class="r"><input type="radio" name="keep" value="forever" ?checked=${mode === 'forever'} />
          Keep forever <span class="unit">(also skipped by the total size limit)</span></label>
        <label class="r"><input type="radio" name="keep" value="custom" ?checked=${mode === 'custom'} /> Keep</label>
        <div class="ctl" style="padding-left:24px">
          <select id="oc" aria-label="Most messages" @change=${() => { (this.renderRoot.querySelector('input[value="custom"]') as HTMLInputElement).checked = true; }}>${opts(COUNTS, start.count, 'messages')}</select>
          <span class="unit">or</span>
          <select id="od" aria-label="Oldest kept" @change=${() => { (this.renderRoot.querySelector('input[value="custom"]') as HTMLInputElement).checked = true; }}>${opts(DAYS, start.days, 'days')}</select>
        </div>
        <div class="acts">
          <button class="danger" ?disabled=${!c.count} @click=${() => { this._edit = null; this._clearing = c; }}>Clear history…</button>
          <span><button @click=${close}>Cancel</button> <button class="pri" @click=${save}>Save</button></span>
        </div>
      </div></div>`;
  }

  private _renderClear(c: StorageChat) {
    const close = () => { this._clearing = null; };
    const go = async () => {
      if (!this.hass) return;
      this._busy = true;
      try {
        await clearChatHistory(this.hass, c.entity_id);
        this._err = '';
      } catch (e) {
        this._err = (e as { message?: string }).message ?? "Couldn't clear that chat.";
      }
      this._busy = false;
      close();
      await this._load();
    };
    return html`<div class="ov" @click=${(e: Event) => { if (e.target === e.currentTarget) close(); }}
      @keydown=${(e: KeyboardEvent) => { stopHaKeys(e); if (e.key === 'Escape') close(); }}>
      <div class="dlg" role="alertdialog" aria-label="Clear ${c.name}">
        <h3>Clear ${c.name}?</h3>
        <p class="help">Deletes all ${c.count.toLocaleString()} stored messages in this chat, for everyone. This can't be undone. The chat itself stays, and new messages will keep arriving.</p>
        <div class="acts" style="justify-content:flex-end">
          <button @click=${close}>Cancel</button>
          <button class="danger" ?disabled=${this._busy} @click=${go}>Clear ${c.count.toLocaleString()} messages</button>
        </div>
      </div></div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'meshcore-storage-settings': StorageSettingsCard;
  }
}
