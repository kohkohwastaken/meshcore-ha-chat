import { LitElement, html, css, nothing } from 'lit';
import { keepMenusOnScreen } from '../utils/keep-on-screen';
import { customElement, property, state } from 'lit/decorators.js';
import type { Route } from '../utils/replay';
import { backIcon, forwardIcon, pauseIcon, playIcon } from '../utils/icons';
import { stopHaKeys } from '../utils/stop-ha-keys';

export const SPEEDS: Array<[number, string]> = [[60, '1 min / sec'], [600, '10 min / sec'], [3600, '1 hour / sec'], [21600, '6 hours / sec']];
export const TRAILS: Array<[number, string]> = [[900, 'Trail: 15 min'], [3600, 'Trail: 1 hour'], [21600, 'Trail: 6 hours'], [86400, 'Trail: 24 hours']];

/** What replay shows: trail and speed, the chats ticked, and the timeline's range (epoch seconds). */
export interface ReplaySettings { trail: number; speed: number; chats: Set<string> | null; from: number; to: number }

/**
 * The replay timeline under the Nodes map: activity bars, play/pause,
 * speed, trail, chats and Live. Owns the replay clock; fires
 * `replay-time` every frame while playing (and on any jump) and
 * `replay-settings` when speed, trail or chats change.
 */
type RangeKey = '24h' | '7d' | '30d' | '1y' | 'all' | 'custom';
const RANGES: [RangeKey, string, number?][] = [
  ['24h', 'Last 24 hours', 86400], ['7d', 'Last 7 days', 7 * 86400], ['30d', 'Last 30 days', 30 * 86400],
  ['1y', 'Last year', 365 * 86400], ['all', 'Everything stored'], ['custom', 'Choose dates…'],
];
const RANGE_KEY = 'meshcore-replay-range';
function storedRange(): RangeKey {
  try {
    const v = localStorage.getItem(RANGE_KEY) as RangeKey | null;
    // Custom dates aren't kept between visits, so start from the last week instead.
    if (v && v !== 'custom' && RANGES.some(([k]) => k === v)) return v;
  } catch { /* storage unavailable */ }
  return '7d';
}
const pad = (n: number) => String(n).padStart(2, '0');
/** Seconds → the local "YYYY-MM-DDTHH:MM" a datetime-local input shows. */
export function toLocalInput(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** A short "8 Dec 09:00 – 9 Dec 13:00" for the dates button (year shown only when not this year). */
export function rangeText(from: number, to: number): string {
  const yr = new Date().getFullYear();
  const f = (t: number) => {
    const d = new Date(t * 1000);
    return d.toLocaleString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== yr ? { year: 'numeric' } : {}), hour: '2-digit', minute: '2-digit' });
  };
  return `${f(from)} – ${f(to)}`;
}
export const fromLocalInput = (v: string): number => (v ? new Date(v).getTime() / 1000 : NaN);

@customElement('meshcore-replay-bar')
export class ReplayBar extends LitElement {
  @property({ attribute: false }) routes: Route[] = [];
  /** Chat entity id → display name. */
  @property({ attribute: false }) chatNames: Map<string, string> = new Map();
  @state() private _t = 0;
  @state() private _playing = false;
  @state() private _speed = 600;
  @state() private _trail = 3600;
  @state() private _chats: Set<string> | null = null;
  @state() private _chatsOpen = false;
  @state() private _datesOpen = false;
  /** Following now: the playhead moves with the clock and new messages appear as they're heard. */
  @state() private _live = false;
  private _liveTimer = 0;
  private _raf = 0;
  private _last = 0;
  private _started = false;

  /** How much the timeline covers: a span back from now, everything stored, or chosen dates. */
  @state() private _range: RangeKey = storedRange();
  @state() private _from = Date.now() / 1000 - 7 * 86400;
  @state() private _to = Date.now() / 1000;

  private get _t0() {
    if (this._range === 'custom') return this._from;
    const first = this.routes[0]?.t ?? Date.now() / 1000;
    const span = RANGES.find(([k]) => k === this._range)?.[2];
    return span ? Math.max(first, Date.now() / 1000 - span) : first;
  }
  private get _t1() {
    if (this._range === 'custom') return this._to;
    return Math.max(this.routes[this.routes.length - 1]?.t ?? 0, Date.now() / 1000);
  }

  /** Ask the page for routes from the range's start (it fetches only what it doesn't have). */
  private _emitRange() {
    const span = RANGES.find(([k]) => k === this._range)?.[2];
    const since = this._range === 'custom' ? this._from : span ? Math.floor(Date.now() / 1000 - span) : 0;
    this.dispatchEvent(new CustomEvent('replay-range', { detail: { since: Math.max(0, since) } }));
  }

  private _setRange(k: RangeKey) {
    if (k === 'custom' && this._range !== 'custom') {
      // Start the custom dates from what's on screen now.
      this._from = this._t0;
      this._to = this._t1;
    }
    this._range = k;
    this._datesOpen = k === 'custom';
    try { localStorage.setItem(RANGE_KEY, k); } catch { /* storage unavailable */ }
    if (k === 'custom') this._setLive(false);
    this._setT(this._t);
    this._emitRange();
    this._emitSettings();
  }

  private _setDates(from: number, to: number) {
    if (!Number.isFinite(from) || !Number.isFinite(to)) return;
    this._from = Math.min(from, to - 60);
    this._to = Math.max(to, from + 60);
    this._setT(this._t);
    this._emitRange();
    this._emitSettings();
  }

  connectedCallback(): void {
    super.connectedCallback();
    queueMicrotask(() => this._emitRange());
    document.addEventListener('click', this._closeChats);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    cancelAnimationFrame(this._raf);
    clearInterval(this._liveTimer);
    document.removeEventListener('click', this._closeChats);
  }

  private _closeChats = () => { this._chatsOpen = false; this._datesOpen = false; };

  protected updated(changed: Map<string, unknown>): void {
    keepMenusOnScreen(this.renderRoot, '.menu');
    if (changed.has('routes') && this.routes.length && !this._started) {
      this._started = true;
      // Start a day back, so pressing play shows the last day.
      this._setT(this._t1 - 86400);
      this._emitSettings();
    }
    this._drawBars();
  }

  get time(): number { return this._t; }
  get live(): boolean { return this._live; }

  private _setLive(on: boolean) {
    if (on === this._live) return;
    // Live follows now, so a custom range that ends in the past gives way to the last day.
    if (on && this._range === 'custom') { this._range = '24h'; try { localStorage.setItem(RANGE_KEY, '24h'); } catch { /* */ } this._emitRange(); this._emitSettings(); }
    this._live = on;
    clearInterval(this._liveTimer);
    if (on) {
      this._stop();
      this._setT(this._t1);
      this._liveTimer = window.setInterval(() => this._setT(this._t1), 1000);
    }
    this.dispatchEvent(new CustomEvent('replay-live', { detail: { live: on } }));
  }

  /** A seek by the user leaves Live. */
  private _seek(t: number) {
    this._setLive(false);
    this._setT(t);
  }

  private _setT(t: number) {
    this._t = Math.max(this._t0, Math.min(this._t1, t));
    this.dispatchEvent(new CustomEvent('replay-time', { detail: { t: this._t } }));
  }

  private _emitSettings() {
    const detail: ReplaySettings = { trail: this._trail, speed: this._speed, chats: this._chats, from: this._t0, to: this._t1 };
    this.dispatchEvent(new CustomEvent('replay-settings', { detail }));
    this.dispatchEvent(new CustomEvent('replay-time', { detail: { t: this._t } }));
  }

  private _loop = (ts: number) => {
    if (!this._playing) return;
    const dt = this._last ? (ts - this._last) / 1000 : 0;
    this._last = ts;
    this._setT(this._t + dt * this._speed);
    if (this._t >= this._t1) { this._stop(); return; }
    this._raf = requestAnimationFrame(this._loop);
  };

  private _play() {
    this._setLive(false);
    if (this._t >= this._t1 - 1) this._setT(this._t0);
    this._playing = true;
    this._last = 0;
    this._raf = requestAnimationFrame(this._loop);
  }

  private _stop() {
    this._playing = false;
    cancelAnimationFrame(this._raf);
  }

  private _visible(): Route[] {
    return this._chats ? this.routes.filter((r) => this._chats!.has(r.chat)) : this.routes;
  }

  private _drawBars() {
    const c = this.renderRoot.querySelector('canvas');
    if (!c) return;
    const w = (c.width = c.clientWidth * 2);
    const h = (c.height = c.clientHeight * 2);
    const ctx = c.getContext('2d');
    if (!ctx || !w) return;
    const span = Math.max(1, this._t1 - this._t0);
    const bins = new Array(200).fill(0);
    const t0 = this._t0, t1 = this._t1;
    for (const r of this._visible()) if (r.t >= t0 && r.t <= t1) bins[Math.min(199, Math.floor(((r.t - t0) / span) * 200))]++;
    const max = Math.max(1, ...bins);
    ctx.fillStyle = 'rgba(127, 127, 127, 0.45)';
    bins.forEach((v, i) => {
      const bh = v ? Math.max(2, (h - 2) * Math.sqrt(v / max)) : 0;
      ctx.fillRect((i * w) / 200, h - bh, w / 200 - 1, bh);
    });
    const x = ((this._t - this._t0) / span) * w;
    const tw = (this._trail / span) * w;
    ctx.fillStyle = 'rgba(3, 169, 244, 0.25)';
    ctx.fillRect(x - tw, 0, tw, h);
    ctx.fillStyle = '#03a9f4';
    ctx.fillRect(x - 1, 0, 3, h);
  }

  private _chatList(): Array<[string, number]> {
    const counts = new Map<string, number>();
    for (const r of this.routes) counts.set(r.chat, (counts.get(r.chat) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]);
  }

  private _toggleChat(id: string, on: boolean) {
    const all = this._chatList().map(([c]) => c);
    const next = new Set(this._chats ?? all);
    if (on) next.add(id); else next.delete(id);
    this._chats = next.size === all.length ? null : next;
    this._emitSettings();
  }

  static styles = css`
    :host { display: block; }
    .bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; padding: 8px 10px; background: var(--card-background-color);
      border: 1px solid var(--divider-color, #333); border-radius: 10px; }
    .round { width: 34px; height: 34px; border-radius: 50%; border: 1px solid var(--divider-color, #444); background: transparent;
      color: var(--primary-text-color); cursor: pointer; font-size: 13px;
      display: inline-flex; align-items: center; justify-content: center; padding: 0; }
    .round.pri { background: var(--primary-color, #03a9f4); border-color: var(--primary-color, #03a9f4); color: #fff; }
    .tl { position: relative; flex: 1; min-width: 180px; height: 40px; }
    canvas { position: absolute; left: 0; right: 0; top: 0; width: 100%; height: 26px; }
    input[type='range'] { position: absolute; left: 0; right: 0; bottom: 0; width: 100%; margin: 0; }
    .menu.dates { width: auto; padding: 8px 12px; display: grid; gap: 8px; }
    .menu.dates label { display: grid; gap: 3px; padding: 0; font-size: 12px; color: var(--secondary-text-color); cursor: default; }
    .menu.dates input { padding: 5px 6px; border-radius: 8px; border: 1px solid var(--divider-color, #555); background: var(--card-background-color);
      color: var(--primary-text-color); font: inherit; font-size: 13px; color-scheme: light dark; }
    select, .btn { padding: 6px 8px; border-radius: 8px; border: 1px solid var(--divider-color, #555); background: var(--card-background-color);
      color: var(--primary-text-color); font: inherit; font-size: 12.5px; cursor: pointer; }
    .btn.on { border-color: var(--primary-color, #03a9f4); color: var(--primary-color, #03a9f4); }
    .when { font-size: 12.5px; font-variant-numeric: tabular-nums; min-width: 128px; text-align: center; }
    .wrap { position: relative; }
    .menu { position: absolute; bottom: 42px; right: 0; z-index: 20; width: 250px; max-height: 320px; overflow: auto; padding: 6px 0;
      background: var(--card-background-color); border: 1px solid var(--divider-color, #444); border-radius: 8px; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4); }
    .menu label { display: flex; gap: 8px; align-items: center; padding: 5px 12px; font-size: 13px; cursor: pointer; }
    .menu label span { margin-left: auto; color: var(--secondary-text-color); font-size: 11px; }
    .menu .h { padding: 2px 12px 6px; font-size: 12px; color: var(--secondary-text-color); }
    .menu a { color: var(--primary-color, #03a9f4); cursor: pointer; }
    .empty { font-size: 13px; color: var(--secondary-text-color); padding: 6px; }
    /* Phones: play controls, time and Live on one row, the timeline full width, then speed, trail and chats. */
    @media (max-width: 600px) {
      .bar { gap: 8px; padding: 8px; }
      .when { flex: 1; min-width: 0; text-align: left; }
      .tl { order: 1; flex: 1 0 100%; min-width: 0; }
      select, .wrap { order: 2; flex: 1 1 0; min-width: 0; }
      select { width: 100%; }
      .wrap .btn { width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .menu { width: min(250px, calc(100vw - 40px)); max-height: 50vh; }
    }
  `;

  render() {
    const list = this._chatList();
    const n = this._chats ? list.filter(([c]) => this._chats!.has(c)).length : list.length;
    const name = (id: string) => this.chatNames.get(id) ?? id.split('.').pop() ?? id;
    const label = n === list.length ? 'Chats: all' : n === 0 ? 'Chats: none' : n === 1 ? `Chats: ${name([...this._chats!][0])}` : `Chats: ${n} of ${list.length}`;
    const span = Math.max(1, this._t1 - this._t0);
    const when = new Date(this._t * 1000);
    return html`<div class="bar" @keydown=${stopHaKeys}>
      <button class="round" title="Back 1 hour" aria-label="Back 1 hour" @click=${() => this._seek(this._t - 3600)}>${backIcon}</button>
      <button class="round pri" title=${this._playing ? 'Pause' : 'Play'} aria-label=${this._playing ? 'Pause' : 'Play'}
        @click=${() => (this._playing ? this._stop() : this._play())}>${this._playing ? pauseIcon : playIcon}</button>
      <button class="round" title="Forward 1 hour" aria-label="Forward 1 hour" @click=${() => this._seek(this._t + 3600)}>${forwardIcon}</button>
      <span class="when">${when.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}
        ${when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</span>
      ${this.routes.length ? nothing : html`<span class="empty">No routes in this range yet.</span>`}
      <div class="tl"><canvas></canvas>
        <input type="range" min="0" max="1000" aria-label="Replay time" .value=${String(Math.round(((this._t - this._t0) / span) * 1000))}
          @input=${(e: Event) => { this._stop(); this._seek(this._t0 + (span * Number((e.target as HTMLInputElement).value)) / 1000); }} /></div>
      <select aria-label="Timeline covers" title="How much the timeline covers"
        @change=${(e: Event) => this._setRange((e.target as HTMLSelectElement).value as RangeKey)}>
        ${RANGES.map(([k, l]) => html`<option value=${k} ?selected=${k === this._range}>${l}</option>`)}</select>
      ${this._range === 'custom' ? html`<div class="wrap" @click=${(e: Event) => e.stopPropagation()}>
        <button class="btn on" aria-haspopup="true" aria-expanded=${this._datesOpen} title="Change the dates"
          @click=${() => { this._datesOpen = !this._datesOpen; this._chatsOpen = false; }}>${rangeText(this._from, this._to)} ▾</button>
        ${this._datesOpen ? html`<div class="menu dates">
          <label>From<input type="datetime-local" .value=${toLocalInput(this._from)}
            @change=${(e: Event) => this._setDates(fromLocalInput((e.target as HTMLInputElement).value), this._to)} /></label>
          <label>To<input type="datetime-local" .value=${toLocalInput(this._to)}
            @change=${(e: Event) => this._setDates(this._from, fromLocalInput((e.target as HTMLInputElement).value))} /></label>
        </div>` : nothing}
      </div>` : nothing}

      <select aria-label="Replay speed" @change=${(e: Event) => { this._speed = Number((e.target as HTMLSelectElement).value); this._emitSettings(); }}>
        ${SPEEDS.map(([v, l]) => html`<option value=${v} ?selected=${v === this._speed}>${l}</option>`)}</select>
      <select aria-label="How long hops stay lit" @change=${(e: Event) => { this._trail = Number((e.target as HTMLSelectElement).value); this._emitSettings(); }}>
        ${TRAILS.map(([v, l]) => html`<option value=${v} ?selected=${v === this._trail}>${l}</option>`)}</select>
      <div class="wrap" @click=${(e: Event) => e.stopPropagation()}>
        <button class="btn ${n === list.length ? '' : 'on'}" aria-haspopup="true" aria-expanded=${this._chatsOpen}
          @click=${() => { this._chatsOpen = !this._chatsOpen; this._datesOpen = false; }}>${label} ▾</button>
        ${this._chatsOpen ? html`<div class="menu">
          <div class="h"><a @click=${() => { this._chats = null; this._emitSettings(); }}>All</a> ·
            <a @click=${() => { this._chats = new Set(); this._emitSettings(); }}>None</a></div>
          ${list.map(([id, count]) => html`<label><input type="checkbox" .checked=${!this._chats || this._chats.has(id)}
            @change=${(e: Event) => this._toggleChat(id, (e.target as HTMLInputElement).checked)} />${name(id)}<span>${count.toLocaleString()}</span></label>`)}
        </div>` : nothing}
      </div>
      <button class="btn ${this._live ? 'on' : ''}" aria-pressed=${this._live}
        title=${this._live ? 'Following now: new messages appear as they are heard' : 'Jump to now and follow new messages'}
        @click=${() => this._setLive(!this._live)}>${this._live ? '● Live' : 'Live'}</button>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'meshcore-replay-bar': ReplayBar;
  }
}
