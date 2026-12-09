import { LitElement, html, css, nothing } from 'lit';
import { assessLog, openSummary } from '../utils/repeater-log';
import { customElement, property, state } from 'lit/decorators.js';
import type { HomeAssistant } from '../types';
import { getRepeaterLog, type RepeaterLogLine } from '../api';

/**
 * A repeater's command log: each command paired with its reply, who sent it
 * and why, plus retries, settling and late replies. Folded by default;
 * fetched only while open (it's local, no mesh traffic).
 */
@customElement('meshcore-repeater-log')
export class RepeaterLog extends LitElement {
  @property({ attribute: false }) hass?: HomeAssistant;
  @property() prefix = '';
  @state() private _open = false;
  @state() private _lines: RepeaterLogLine[] | null = null;
  @state() private _max = 200;
  @state() private _problems = false;
  @state() private _copied = false;
  private _timer?: number;

  static styles = css`
    :host { display: block; }
    .card { background: var(--card-background-color); border: 1px solid var(--divider-color); border-radius: 12px; padding: 12px 14px; margin-top: 12px; }
    .head { display: flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; background: none; border: none; color: inherit; font: inherit; width: 100%; padding: 0; text-align: left; }
    .head h3 { margin: 0; font-size: 15px; }
    .caret { color: var(--secondary-text-color); transition: transform .15s; display: inline-block; }
    .open .caret { transform: rotate(90deg); }
    .sp { flex: 1; }
    .tag { font-size: 11px; border-radius: 9px; padding: 1px 7px; background: rgba(127,127,127,.2); color: var(--secondary-text-color); white-space: nowrap; }
    .tag.warn { color: var(--warning-color, #ff9800); }
    .latest { font-size: 12px; color: var(--secondary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 45%; }
    .tools { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin: 10px 0 6px; }
    button.b { font: inherit; font-size: 12.5px; border-radius: 8px; padding: 3px 9px; cursor: pointer; border: 1px solid var(--divider-color, #444); background: transparent; color: inherit; }
    button.b.on { background: var(--primary-color); border-color: transparent; color: var(--text-primary-color, #fff); }
    .note { color: var(--secondary-text-color); font-size: 12px; }
    .log { font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; max-height: 420px; overflow: auto; border-top: 1px solid var(--divider-color); }
    .ln { display: grid; grid-template-columns: 70px 220px 1fr auto; gap: 10px; padding: 5px 2px; border-bottom: 1px solid rgba(127,127,127,.12); align-items: baseline; }
    .ln .t { color: var(--secondary-text-color); white-space: nowrap; }
    .ln .c { color: var(--primary-color); word-break: break-all; }
    .ln .r { word-break: break-word; }
    .ln .s { font-family: var(--paper-font-body1_-_font-family, system-ui); font-size: 11.5px; color: var(--secondary-text-color); text-align: right; white-space: nowrap; }
    .ln.warn .r { color: var(--warning-color, #ff9800); }
    .ln.err .r { color: var(--error-color, #f44336); }
    /* Unanswered reads and late replies: expected now and then, nothing to do. */
    .ln.quiet .r, .ln.quiet .c { color: var(--secondary-text-color); }
    /* Failed, but a later attempt worked. */
    .ln.fixed { opacity: .6; }
    .ln.fixed .r { color: var(--secondary-text-color); text-decoration: line-through; text-decoration-color: rgba(127,127,127,.6); }
    .ln.fixed .why { text-decoration: none; display: inline-block; }
    .why { color: var(--secondary-text-color); font-style: italic; }
    .ln.warn .why, .ln.err .why { color: inherit; font-style: normal; }
    .ln.day { grid-template-columns: 1fr; color: var(--secondary-text-color); font-family: system-ui; font-size: 11.5px; text-transform: uppercase; letter-spacing: .05em; background: rgba(127,127,127,.06); }
    .x { color: var(--secondary-text-color); }
    @media (max-width: 760px) { .ln { grid-template-columns: 64px 1fr; } .ln .r, .ln .s { grid-column: 2; text-align: left; } }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    void this._load();
  }

  disconnectedCallback(): void {
    window.clearTimeout(this._timer);
    super.disconnectedCallback();
  }

  private async _load(): Promise<void> {
    window.clearTimeout(this._timer);
    if (!this.hass || !this.prefix) return;
    try {
      const r = await getRepeaterLog(this.hass, this.prefix.slice(0, 12));
      this._lines = r.lines;
      this._max = r.max;
    } catch {
      this._lines = this._lines ?? [];
    }
    // Keep it current while open; when folded just refresh the summary now and then.
    this._timer = window.setTimeout(() => this._load(), this._open ? 2500 : 15000);
  }

  private _time(t: number): string {
    return new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }

  private _text(l: RepeaterLogLine): string {
    return `${new Date(l.t * 1000).toLocaleString()}  ${l.cmd}  →  ${l.res}${l.x ? ` (${l.x})` : ''}${l.src || l.who ? `  [${[l.src, l.who].filter(Boolean).join(' · ')}]` : ''}`;
  }

  private async _copy(): Promise<void> {
    const text = (this._lines ?? []).map((l) => this._text(l)).join('\n');
    try { await navigator.clipboard.writeText(text); this._copied = true; setTimeout(() => { this._copied = false; }, 2000); } catch { /* blocked */ }
  }

  render() {
    const all = this._lines ?? [];
    const { status, open } = assessLog(all);
    const summary = openSummary(status);
    const rows = all.map((l, i) => ({ l, s: status[i] }));
    const shown = this._problems ? rows.filter((r) => r.s.kind === 'open') : rows;
    const last = all[all.length - 1];
    let day = '';
    return html`<div class="card ${this._open ? 'open' : ''}">
      <button class="head" aria-expanded=${this._open ? 'true' : 'false'} @click=${() => { this._open = !this._open; void this._load(); }}>
        <span class="caret">▸</span><h3>Command log</h3>
        <span class="tag">${all.length ? `last ${all.length} of ${this._max}` : 'empty'}</span>
        ${open ? html`<span class="tag warn" title="Changes that got no reply or were refused, and haven't been confirmed since. Unanswered reads don't count: they leave nothing half done.">${summary}</span>` : nothing}
        <span class="sp"></span>
        ${!this._open && last ? html`<span class="latest">${this._time(last.t)} · ${last.cmd} → ${last.res}</span>` : nothing}
      </button>
      ${this._open ? html`
        <div class="tools">
          <button class="b ${this._problems ? '' : 'on'}" @click=${() => { this._problems = false; }}>Everything</button>
          <button class="b ${this._problems ? 'on' : ''}" @click=${() => { this._problems = true; }}>Needs attention${open ? ` (${open})` : ''}</button>
          <span class="sp"></span>
          <span class="note">Commands from everyone using this Home Assistant. Passwords and keys show as "…".</span>
          <button class="b" ?disabled=${!all.length} @click=${() => this._copy()}>${this._copied ? 'Copied ✓' : 'Copy log'}</button>
        </div>
        ${!shown.length ? html`<p class="note">${this._lines === null ? 'Loading…' : this._problems ? 'Nothing needs attention. Unanswered reads and anything a retry fixed aren\'t counted.' : 'Nothing sent yet. Reads, edits, actions and the Command… box all show up here.'}</p>` : html`
        <div class="log">${shown.map(({ l, s: st }) => {
          const d = new Date(l.t * 1000).toLocaleDateString();
          const sep = d !== day ? html`<div class="ln day">${d}</div>` : nothing;
          day = d;
          const cls = st.kind === 'open' ? (st.why === 'not confirmed' ? 'warn' : 'err') : st.kind === 'ok' ? '' : st.kind;
          return html`${sep}<div class="ln ${cls}">
            <span class="t">${this._time(l.t)}</span>
            <span class="c">${l.cmd}</span>
            <span class="r">${l.k === 'ok' ? '→ ' : ''}${l.res.replace(/^>\s*/, '')}${l.x ? html` <span class="x">· ${l.x}</span>` : nothing}${'note' in st && st.note ? html` <span class="why">· ${st.note}</span>` : nothing}</span>
            <span class="s">${[l.src, l.who].filter(Boolean).join(' · ')}</span></div>`;
        })}</div>
        <div class="note" style="margin-top:6px">Newest at the bottom. Keeps the last ${this._max} per repeater.</div>`}` : nothing}
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap { 'meshcore-repeater-log': RepeaterLog }
}
