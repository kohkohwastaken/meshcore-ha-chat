/**
 * One managed repeater: header, live stats (node-summary), and its settings
 * read over the mesh on demand. Settings are remembered on the server with
 * when they were read; Edit always reads the card fresh first. Every read and
 * write is one CLI message from the core integration's message allowance, so
 * a used-up allowance pauses the work instead of failing it.
 */
import { stopHaKeys } from '../utils/stop-ha-keys';
import { LitElement, html, css, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { HomeAssistant, ManagedDevice, PanelConfig, Contact, DeviceConfig } from '../types';
import type { EntityInfo } from '../utils/classify-entity';
import {
  repeaterGet, repeaterSet, getRepeaterLink, setLogSource, type RepeaterLink, repeaterAction, repeaterUsers, getDeviceConfig,
  type RepeaterCache, type RepeaterKey, type RepeaterGroup, type MeshAllowance, type RepeaterReply,
} from '../api';
import {
  ago, every, describeDrift, describeRegions, hashName, driftFromAdvert, radioFormErrors, sameRadio, allowanceSummary, BANDWIDTHS,
  type RadioForm, type RadioSettings,
} from '../utils/repeater';
import './node-summary';
import './location-map';
import './firmware-source';

const GROUP_KEYS: Record<RepeaterGroup, RepeaterKey[]> = {
  radio: ['radio', 'tx', 'repeat', 'advert_interval', 'flood_advert_interval', 'flood_max'],
  location: ['lat', 'lon', 'gps', 'gps_advert'],
  general: ['board', 'power', 'boot', 'region', 'default_scope', 'owner'],
  clock: ['clock'],
};
const GROUP_LABEL: Record<RepeaterGroup, string> = { radio: 'radio settings', location: 'location', general: 'general', clock: 'clock' };

type RegionRow = { name: string; depth: number; home: boolean; flood: boolean; parent: string };
type RegionOp = { op: 'put' | 'remove' | 'allowf' | 'denyf' | 'home' | 'default'; name: string; parent?: string; label: string };
type Editor =
  | { kind: 'loading'; title: string; failed: boolean }
  | { kind: 'region'; step: 'form' | 'saving' | 'done'; rows: RegionRow[]; ops: RegionOp[]; def: string | null; defCur: string | null; defSupported: boolean; newName: string; newParent: string; log: Array<[string, 'run' | 'ok' | 'fail']>; note?: string }
  | { kind: 'radio'; step: 'form' | 'review' | 'saving' | 'done'; form: RadioForm; cur: RadioForm; ack: boolean; log: Array<[string, 'run' | 'ok' | 'fail']>; note?: string; errors?: string[] }
  | { kind: 'location'; step: 'form' | 'saving' | 'done'; src: 'gps' | 'manual'; share: boolean; lat: string; lon: string; cur: { src: 'gps' | 'manual'; share: boolean; lat: number; lon: number }; gpsAvail: boolean; log: Array<[string, 'run' | 'ok' | 'fail']>; note?: string };

@customElement('meshcore-repeater-view')
export class RepeaterView extends LitElement {
  @property({ attribute: false }) hass?: HomeAssistant;
  @property({ attribute: false }) config?: PanelConfig;
  @property({ attribute: false }) device!: ManagedDevice;
  @property({ attribute: false }) entities: EntityInfo[] = [];
  @property({ attribute: false }) contact?: Contact;
  @property({ attribute: false }) cache: RepeaterCache = { values: {} };
  @property({ attribute: false }) allowance: MeshAllowance | null = null;
  @property({ type: Number }) hiddenCount = 0;

  @state() private _busy = false;
  @state() private _prog: TemplateResult | string = '';
  /** The repeater's command line, polled while this view is open (no mesh traffic). */
  @state() private _link: RepeaterLink | null = null;
  /** Cards whose last read got a reply that didn't fit: values may be mixed up. */
  @state() private _suspect = new Set<RepeaterGroup>();
  private _linkTimer?: number;

  connectedCallback(): void {
    super.connectedCallback();
    const poll = async () => {
      if (this.hass && this._admin) {
        try { this._link = await getRepeaterLink(this.hass, this.device.pubkey_prefix.slice(0, 12)); } catch { this._link = null; }
      }
      this._linkTimer = window.setTimeout(poll, this._link && this._link.state !== 'ready' ? 1000 : 3000);
    };
    void poll();
  }

  disconnectedCallback(): void {
    window.clearTimeout(this._linkTimer);
    super.disconnectedCallback();
  }

  /** Shown under the actions when nothing of ours is running. */
  private _linkLine() {
    const l = this._link;
    if (!l || l.state === 'ready') return nothing;
    if (l.state === 'settling') {
      return html`<span class="badge warn">settling</span> A reply went missing, so ${this.device.name} is left quiet for ${l.settle_s} s in case it turns up late. Nothing is sent until then.${l.queued ? ` ${l.queued} waiting.` : ''}`;
    }
    const s = l.since ? Math.max(0, Math.round(Date.now() / 1000 - l.since)) : 0;
    return html`<span class="spin"></span> Waiting for ${this.device.name} to answer <code>${l.command}</code> (${s} s)${l.queued ? ` · ${l.queued} more waiting their turn` : ''}. Commands go one at a time so replies can't get mixed up.`;
  }
  @state() private _editor: Editor | null = null;
  @state() private _dialog: 'allowance' | 'users' | null = null;
  @state() private _companion: DeviceConfig | null = null;

  static styles = css`
    :host { display: block; }
    .head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
    .ico { width: 34px; height: 34px; border-radius: 8px; background: rgba(3,169,244,.15); display: grid; place-items: center; color: var(--primary-color); }
    .nm { font-weight: 700; font-size: 16px; }
    .meta { color: var(--secondary-text-color); font-size: 12.5px; }
    .sp { flex: 1; }
    .cog { background: none; border: 0; color: var(--secondary-text-color); cursor: pointer; padding: 4px; border-radius: 50%; display: grid; }
    .cog:hover { color: var(--primary-text-color); background: var(--secondary-background-color); }
    .pill { font-size: 12px; border-radius: 12px; padding: 2px 10px; font-weight: 600; }
    .pill.on { background: rgba(76,175,80,.15); color: var(--success-color, #4caf50); }
    .pill.off { background: rgba(244,67,54,.15); color: var(--error-color, #f44336); }
    .pill.unk { background: rgba(128,128,128,.15); color: var(--secondary-text-color); }
    .bat { font: inherit; font-size: 12px; border-radius: 12px; padding: 2px 10px; background: var(--secondary-background-color); border: 0; color: var(--primary-text-color); cursor: pointer; }
    .note { font-size: 12.5px; color: var(--secondary-text-color); }
    .warnbox { background: rgba(255,152,0,.12); color: var(--warning-color, #ff9800); border-radius: 8px; padding: 8px 12px; font-size: 12.5px; margin: 8px 0; }
    .errbox { background: rgba(244,67,54,.12); color: var(--error-color, #f44336); border-radius: 8px; padding: 8px 12px; font-size: 12.5px; margin: 8px 0; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 14px; }
    button.b { background: none; border: 1px solid var(--divider-color); color: var(--primary-text-color); border-radius: 6px; padding: 6px 11px; font: inherit; font-size: 12.5px; cursor: pointer; }
    button.b:disabled { opacity: .45; cursor: default; }
    button.p { background: var(--primary-color); border: 0; color: var(--text-primary-color, #fff); font-weight: 600; border-radius: 6px; padding: 8px 14px; font: inherit; cursor: pointer; }
    button.p:disabled { opacity: .45; cursor: default; }
    button.p.red { background: var(--error-color, #f44336); }
    a, .link { color: var(--primary-color); cursor: pointer; background: none; border: 0; font: inherit; padding: 0; }
    .allow { color: var(--secondary-text-color); font-size: 12.5px; cursor: pointer; background: none; border: 0; font-family: inherit; }
    .stamp.warnc { color: var(--warning-color, #ff9800); }
    .prog code { font-size: 12px; }
    .prog { margin-top: 8px; min-height: 18px; font-size: 12.5px; color: var(--secondary-text-color); }
    .card { background: var(--card-background-color, var(--ha-card-background)); border: 1px solid var(--divider-color); border-radius: 12px; padding: 16px 18px; margin-top: 16px; }
    .two { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    .two .card { margin-top: 16px; display: flex; flex-direction: column; }
    .actions.bottom { justify-content: flex-end; margin-top: auto; padding-top: 14px; }
    @media (max-width: 900px) { .two { grid-template-columns: 1fr; } }
    .ttl { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
    .ttl h3 { margin: 0; font-size: 16px; }
    .stamp { margin-left: auto; font-size: 11.5px; color: var(--secondary-text-color); }
    .rows { display: grid; grid-template-columns: 1fr 1fr; gap: 0 24px; }
    @media (max-width: 700px) { .rows { grid-template-columns: 1fr; } }
    .row { display: flex; align-items: center; gap: 10px; padding: 8px 2px; border-bottom: 1px solid var(--divider-color); font-size: 13px; min-height: 36px; min-width: 0; }
    .row .k { color: var(--secondary-text-color); flex-shrink: 0; }
    .row .v { margin-left: auto; text-align: right; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: flex-end; min-width: 0; }
    .dash { color: var(--secondary-text-color); }
    .mono { font-family: monospace; font-size: 12px; }
    .badge { font-size: 11px; border-radius: 10px; padding: 1px 8px; font-weight: 600; white-space: nowrap; }
    .badge.ok { background: rgba(76,175,80,.15); color: var(--success-color, #4caf50); }
    .badge.warn { background: rgba(255,152,0,.15); color: var(--warning-color, #ff9800); }
    .badge.err { background: rgba(244,67,54,.15); color: var(--error-color, #f44336); }
    .i { display: inline-grid; place-items: center; width: 14px; height: 14px; border-radius: 50%; background: var(--divider-color); color: var(--secondary-text-color); font-size: 9px; cursor: help; margin-left: 4px; }
    .spin { display: inline-block; width: 11px; height: 11px; border: 2px solid var(--divider-color); border-top-color: var(--primary-color); border-radius: 50%; animation: r 1s linear infinite; vertical-align: middle; }
    @keyframes r { to { transform: rotate(360deg); } }
    .scrim { position: fixed; inset: 0; background: rgba(0,0,0,.55); z-index: 20; display: flex; align-items: center; justify-content: center; padding: 16px; }
    dialog.dlg { background: var(--card-background-color, #1c1c1c); color: var(--primary-text-color); border: 1px solid var(--divider-color); border-radius: 14px; padding: 18px 20px; width: min(600px, calc(100vw - 32px)); max-height: 92vh; overflow: auto; box-sizing: border-box; }
    dialog.dlg::backdrop { background: rgba(0,0,0,.55); }
    .dlg h3 { margin: 0 0 10px; }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    label.f { display: block; font-size: 12.5px; color: var(--secondary-text-color); }
    .in { display: block; width: 100%; box-sizing: border-box; margin-top: 4px; background: var(--secondary-background-color); border: 1px solid var(--divider-color); color: var(--primary-text-color); border-radius: 6px; padding: 7px 9px; font: inherit; }
    .in.changed { border-color: var(--warning-color, #ff9800); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    td, th { padding: 6px; border-bottom: 1px solid var(--divider-color); text-align: left; }
    th { color: var(--secondary-text-color); font-weight: 500; font-size: 12px; }
    .steps { list-style: none; margin: 8px 0 0; padding: 0; font-size: 13px; }
    .steps li { padding: 3px 0; }
  `;

  updated() {
    const d = this.renderRoot.querySelector('dialog.dlg') as HTMLDialogElement | null;
    if (d && !d.open) {
      try { d.showModal(); } catch { d.setAttribute('open', ''); }
    }
  }

  // ─── values ─────────────────────────────────────────────────────────

  private _v<T = any>(key: RepeaterKey): T | undefined { return this.cache?.values?.[key]?.v as T | undefined; }
  private _at(key: RepeaterKey): number | undefined { return this.cache?.values?.[key]?.at; }
  private _groupAt(g: RepeaterGroup): number | undefined {
    const ats = GROUP_KEYS[g].map((k) => this._at(k)).filter((x): x is number => typeof x === 'number');
    return ats.length ? Math.min(...ats) : undefined;
  }
  private get _admin(): boolean { return this.cache?.access !== 'guest'; }
  private _entry() { return this.config?.entry_id; }
  private _ent(sub: string) { return this.entities.find((e) => e.entity_id.includes(sub)); }

  private _statusAttrs(): { last?: number; interval?: number; online: boolean | null } {
    const id = this.device.status_entity_id;
    const st = id ? this.hass?.states[id] : undefined;
    const last = st?.attributes?.last_successful_request ? Date.parse(String(st.attributes.last_successful_request)) / 1000 : undefined;
    const interval = Number(st?.attributes?.update_interval ?? this.device.update_interval) || undefined;
    const online = st?.state === 'on' ? true : st?.state === 'off' ? false : null;
    return { last, interval, online };
  }

  private _hops(): number | null {
    const n = this.contact?.out_path_len;
    return typeof n === 'number' && n >= 0 ? n + 1 : null;
  }

  // ─── requests ───────────────────────────────────────────────────────

  /** Run one request, waiting out the allowance when it's used up. */
  private async _send(label: string, run: () => Promise<RepeaterReply>): Promise<RepeaterReply> {
    for (;;) {
      let r: RepeaterReply;
      try {
        r = await run();
      } catch (e) {
        return { error: (e as { message?: string }).message || 'Failed' };
      }
      if (r.allowance !== undefined) this.allowance = r.allowance ?? this.allowance;
      if (!r.paused) return r;
      for (let t = r.paused; t > 0; t--) {
        this._prog = html`<span class="badge warn">paused</span> Waiting for your message allowance so direct messages aren't blocked · ${label} · next in ${t} s`;
        await new Promise((res) => setTimeout(res, 1000));
        if (!this.isConnected) return { error: 'cancelled' };
      }
    }
  }

  private _notify() { this.dispatchEvent(new CustomEvent('repeater-changed', { bubbles: true, composed: true })); }

  private _local(key: RepeaterKey, v: unknown) {
    this.cache = { ...this.cache, values: { ...this.cache.values, [key]: { v, at: Math.floor(Date.now() / 1000) } } };
  }

  /** Read a settings card, one message per setting. Returns false if it stopped. */
  private async _read(group: RepeaterGroup, why = ''): Promise<boolean> {
    { const short = ({ radio: 'radio', location: 'location', general: 'general', clock: 'clock' } as Record<string, string>)[group] ?? group; setLogSource(why ? `Edit ${short} (reading)` : `Read ${short}`); }
    if (!this.hass || this._busy) return false;
    this._busy = true;
    const keys = GROUP_KEYS[group];
    try {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key === 'gps_advert' && this._v<{ available?: boolean }>('gps')?.available === false) continue;
        this._prog = html`<span class="spin"></span> ${why ? `${why} · ` : ''}Reading ${GROUP_LABEL[group]} · ${i + 1} of ${keys.length}`;
        const r = await this._send(GROUP_LABEL[group], () => repeaterGet(this.hass!, this.device.pubkey_prefix.slice(0, 12), key, this._entry()));
        if (r.access === 'guest') {
          this.cache = { ...this.cache, access: 'guest' };
          this._prog = html`<span class="badge warn">guest login</span> Reading settings needs the admin password.`;
          return false;
        }
        if (r.no_reply) { this._prog = html`<span class="badge err">no reply</span> ${this.device.name} didn't answer (tried twice), so the rest was stopped to save airtime. Settings already read are kept.`; return false; }
        if (r.mismatch) {
          this._suspect = new Set([...this._suspect, group]);
          this._prog = html`<span class="badge err">mixed up?</span> ${this.device.name} sent a reply that doesn't fit ${key.replace(/_/g, ' ')} ("${r.error}"), even after asking again. The read was stopped; read the card again in a minute.`;
          return false;
        }
        if (r.error && r.value === undefined) {
          if (r.error === 'cancelled') return false;
          // An error reply for one setting (e.g. not supported on this board) isn't fatal.
          continue;
        }
        this.cache = { ...this.cache, access: 'admin' };
        this._local(key, r.value);
      }
      if (this._suspect.has(group)) { const s = new Set(this._suspect); s.delete(group); this._suspect = s; }
      this._prog = '';
      return true;
    } finally {
      this._busy = false;
      this._notify();
    }
  }

  private async _action(action: 'advert' | 'clock_sync' | 'discover', label: string, done: string) {
    setLogSource(label);
    if (!this.hass || this._busy) return;
    this._busy = true;
    this._prog = html`<span class="spin"></span> ${label}: waiting for ${this.device.name}…`;
    try {
      const r = await this._send(label, () => repeaterAction(this.hass!, this.device.pubkey_prefix.slice(0, 12), action, this._entry()));
      if (r.access === 'guest') { this.cache = { ...this.cache, access: 'guest' }; this._prog = html`<span class="badge warn">guest login</span> ${label} needs the admin password.`; }
      else if (r.no_reply) this._prog = html`<span class="badge err">no reply</span> ${label}: ${this.device.name} didn't answer.`;
      else if (r.ok === false || r.error) this._prog = html`<span class="badge err">failed</span> ${r.reply || r.error}`;
      else { this._prog = html`<span class="badge ok">done</span> ${done}`; if (action === 'clock_sync') this._local('clock', { time: Math.floor(Date.now() / 1000), drift_s: 0 }); }
    } finally { this._busy = false; this._notify(); }
  }

  private async _refresh() {
    if (!this.hass || this._busy) return;
    this._busy = true;
    this._prog = html`<span class="spin"></span> Asking ${this.device.name} for its status…`;
    try {
      const call: Record<string, unknown> = { command: `req_status_sync ${this.device.pubkey_prefix}` };
      if (this._entry()) call.entry_id = this._entry();
      await this.hass.callService('meshcore', 'execute_command', call);
      if (this._admin) {
        const u = await this._send('logged-in users', () => repeaterUsers(this.hass!, this.device.pubkey_prefix.slice(0, 12), this._entry()));
        if (u.users) this.cache = { ...this.cache, users: u.users, users_at: Math.floor(Date.now() / 1000), access: 'admin' };
        if (u.access === 'guest') this.cache = { ...this.cache, access: 'guest' };
      }
      this._prog = html`<span class="badge ok">done</span> Status updated · no messages used`;
    } catch (e) {
      this._prog = html`<span class="badge err">no reply</span> ${(e as { message?: string }).message || `${this.device.name} didn't answer`}`;
    } finally { this._busy = false; this._notify(); }
  }

  // ─── render ─────────────────────────────────────────────────────────

  private _stamp(g: RepeaterGroup) {
    if (!this._admin) return nothing;
    const at = this._groupAt(g);
    const n = GROUP_KEYS[g].length;
    if (this._suspect.has(g)) {
      return html`<span class="stamp warnc">⚠ last read may be mixed up ·
        <button class="link" ?disabled=${this._busy} @click=${() => this._read(g)}>read again</button></span>`;
    }
    return html`<span class="stamp">${at ? `as of ${ago(Date.now() / 1000 - at)}` : 'not read yet'} ·
      <button class="link" ?disabled=${this._busy} @click=${() => this._read(g)}>${at ? 'read again' : 'read'}</button>
      (${n} messages)<span class="i" title="Reading this sends ${n} short messages to ${this.device.name}, one per setting. They use the same allowance as your direct messages, so reading several cards in a row can make your next direct message wait a minute.">i</span></span>`;
  }

  private _row(k: string, v: unknown, tip = '') {
    return html`<div class="row"><span class="k">${k}${tip ? html`<span class="i" title=${tip}>i</span>` : nothing}</span><span class="v">${v === undefined || v === null || v === '' ? html`<span class="dash">—</span>` : v}</span></div>`;
  }

  private _clockRow(): TemplateResult {
    const c = this._v<{ drift_s?: number }>('clock');
    const exact = typeof c?.drift_s === 'number';
    const drift = exact ? c!.drift_s! : driftFromAdvert(this.contact?.last_advert, this.contact?.lastmod);
    const { online } = this._statusAttrs();
    let body: TemplateResult;
    if (drift === null) body = html`<span>—</span>`;
    else {
      const d = describeDrift(drift, exact);
      body = d.ok ? html`In step <span class="hbadge ok">ok</span>`
        : html`${d.text} <span class="hbadge warn">drift</span>
          ${d.slow && this._admin && online !== false
            ? html`<button style="background:none;border:1px solid var(--divider-color);color:var(--primary-text-color);border-radius:6px;padding:1px 8px;font:inherit;font-size:12px;cursor:pointer" ?disabled=${this._busy} @click=${(e: Event) => { e.stopPropagation(); this._action('clock_sync', 'Sync clock', `${this.device.name}'s clock set from your companion's`); }}>Sync</button>`
            : !d.slow ? html`<span style="display:inline-grid;place-items:center;width:14px;height:14px;border-radius:50%;background:var(--divider-color);color:var(--secondary-text-color);font-size:9px;cursor:help;margin-left:4px" title="A repeater's clock can only be moved forward over the mesh. Winding it back would make other radios ignore its adverts until real time caught up, so it's left alone.">i</span>` : nothing}`;
    }
    const tip = exact ? 'Read from the repeater, to the nearest minute.' : 'Estimated from its last advert against your companion\'s clock. Rough.';
    return html`<div class="health-row"><span class="hk">Clock<span style="display:inline-grid;place-items:center;width:14px;height:14px;border-radius:50%;background:var(--divider-color);color:var(--secondary-text-color);font-size:9px;cursor:help;margin-left:4px" title=${tip}>i</span></span>
      <span class="hv">${body}${this._admin && online !== false ? html` <button style="background:none;border:0;color:var(--primary-color);cursor:pointer;font:inherit;font-size:12px;padding:0" ?disabled=${this._busy} @click=${(e: Event) => { e.stopPropagation(); this._read('clock'); }} title="1 message">check</button>` : nothing}</span></div>`;
  }

  private _extraHealth(): TemplateResult {
    const { last, interval } = this._statusAttrs();
    return html`${this._clockRow()}
      ${last ? html`<div class="health-row"><span class="hk">Last answered</span><span class="hv">${ago(Date.now() / 1000 - last)}</span></div>` : nothing}
      ${interval ? html`<div class="health-row"><span class="hk">Status poll<span style="display:inline-grid;place-items:center;width:14px;height:14px;border-radius:50%;background:var(--divider-color);color:var(--secondary-text-color);font-size:9px;cursor:help;margin-left:4px" title="Set in the MeshCore integration: Configure → Manage Monitored Devices → Edit, 'Telemetry Refresh Rate'.">i</span></span>
        <span class="hv">${every(interval)} <button style="background:none;border:0;color:var(--primary-color);cursor:pointer;font:inherit;font-size:12px;padding:0" @click=${(e: Event) => { e.stopPropagation(); this._openIntegration(); }}>change</button></span></div>` : nothing}`;
  }

  private _openIntegration() {
    history.pushState(null, '', '/config/integrations/integration/meshcore');
    window.dispatchEvent(new CustomEvent('location-changed'));
  }

  render() {
    if (!this.device) return nothing;
    const { last, interval, online } = this._statusAttrs();
    const hops = this._hops();
    const batt = this._ent('battery_percentage');
    const battV = this._ent('_bat_') ?? this.entities.find((e) => /sensor\..*_bat(_|$)/.test(e.entity_id));
    const pct = batt ? Number(this.hass?.states[batt.entity_id]?.state) : NaN;
    const volts = battV ? Number(this.hass?.states[battV.entity_id]?.state) : NaN;
    const next = last && interval ? Math.max(0, last + interval - Date.now() / 1000) : null;
    const meta = [hops ? `${hops} hop${hops > 1 ? 's' : ''}` : null,
      interval ? `status ${every(interval)}` : null,
      last ? `last ${ago(Date.now() / 1000 - last)}` : null,
      next !== null && online !== false ? `next in ${Math.round(next / 60)} min` : null].filter(Boolean).join(' · ');
    const admin = this._admin;
    return html`
      <div class="head">
        <div class="ico"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 5c-3.87 0-7 3.13-7 7h2c0-2.76 2.24-5 5-5s5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4C5.93 1 1 5.93 1 12h2c0-4.97 4.03-9 9-9s9 4.03 9 9h2c0-6.07-4.93-11-11-11zm0 8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg></div>
        <div><div class="nm">${this.device.name}</div><div class="meta">Repeater${meta ? ` · ${meta}` : ''}</div></div>
        <div class="sp"></div>
        ${Number.isFinite(pct) ? html`<button class="bat" title="Battery graph" @click=${() => (this.renderRoot.querySelector('meshcore-node-summary') as unknown as { openChart?: (c: string) => void })?.openChart?.('battery')}>🔋 ${Math.round(pct)}%${Number.isFinite(volts) ? ` · ${volts.toFixed(2)} V` : ''}</button>` : nothing}
        <button class="cog" title="Repeater settings" aria-label="Repeater settings" @click=${() => this.dispatchEvent(new CustomEvent('open-settings', { bubbles: true, composed: true }))}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 00.12-.61l-1.92-3.32a.49.49 0 00-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 00-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 00-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 00-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/></svg></button>
        <span class="pill ${online === true ? 'on' : online === false ? 'off' : 'unk'}">● ${online === true ? 'Online' : online === false ? 'Offline' : 'Unknown'}</span>
      </div>
      ${online === false ? html`<div class="errbox">No reply for over ${interval ? every(Math.round(interval * 2.5)).replace('every ', '') : 'a while'} (2.5 × the status poll), so it's shown offline.${last ? ` Last heard ${ago(Date.now() / 1000 - last)}.` : ''} Figures below are from then.</div>` : nothing}
      ${!admin ? html`<div class="warnbox">Logged in as a <b>guest</b>. Guests get status, battery and neighbours only; reading or changing settings, adverts, clock sync and commands need the admin password.
        <button class="link" @click=${this._openIntegration}>Add it in the MeshCore integration</button></div>` : nothing}

      <meshcore-node-summary .hass=${this.hass} .device=${{ ...this.device, type: 'repeater' }} .entities=${this.entities}
        .hiddenCount=${this.hiddenCount} .extraHealth=${this._extraHealth()}></meshcore-node-summary>

      <div class="actions">
        <button class="b" ?disabled=${this._busy} @click=${this._refresh}>⟳ Refresh status</button>
        <button class="b" ?disabled=${this._busy || !admin} title=${admin ? '1 message' : 'Needs the admin password'} @click=${() => this._action('advert', 'Flood advert', `${this.device.name} sent a flood advert`)}>Flood advert</button>
        <button class="b" ?disabled=${!admin} title=${admin ? 'Each command is 1 message' : 'Needs the admin password'} @click=${() => this.dispatchEvent(new CustomEvent('open-command', { bubbles: true, composed: true }))}>Command…</button>
        <span class="sp"></span>
        <button class="allow" @click=${() => { this._dialog = 'allowance'; }}>Message allowance <span class="i">i</span>
          ${this.allowance?.available != null ? html` <b>${this.allowance.available} left</b>` : nothing}</button>
      </div>
      <div class="prog" aria-live="polite">${this._prog || this._linkLine()}</div>

      ${this._renderGeneral()}
      <div class="two">${this._renderLocation()}${this._renderRadio()}</div>
      ${this._renderDialogs()}
    `;
  }

  private _renderGeneral() {
    const pw = this._v<{ batt_mv?: number; usb?: boolean | null; solar?: boolean | null; ext?: boolean | null }>('power');
    const boot = this._v<{ start?: string | null; stop?: string | null }>('boot');
    const fw = this.device.firmware_version;
    const users = this.cache.users;
    const ext = pw ? (pw.ext === true ? 'Connected' : pw.ext === false && (pw.usb !== null || pw.solar !== null) ? 'Not connected'
      : pw.ext === false ? html`<span class="dash">not detected (board can't tell)</span>` : html`<span class="dash">board can't tell</span>`) : undefined;
    return html`<div class="card">
      <div class="ttl"><h3>General</h3>${this._stamp('general')}</div>
      <div class="rows">
        ${this._row('Hardware model', this._v('board'))}
        ${this._row('Firmware', fw ? html`<span class="mono">${fw}</span>
          <meshcore-firmware-source .hass=${this.hass} prefix=${this.device.pubkey_prefix}
            role=${this.contact?.type === 3 ? 'room' : 'repeater'} .installed=${fw}></meshcore-firmware-source>` : undefined)}
        ${this._row('Public key', html`<span class="mono">${this.device.pubkey_prefix}…</span>
          <button class="b" style="padding:1px 7px" title="Copy" @click=${() => navigator.clipboard?.writeText(this.contact?.public_key || this.device.pubkey_prefix)}>⧉</button>`)}
        ${this._row('Path', this._hops() ? (this._hops() === 1 ? 'Direct' : `${this._hops()} hops`) : undefined, 'How many radios a message passes through to reach it, from its contact on your radio.')}
        ${this._row('External power', ext ? html`${ext} <span class="dash">(when read)</span>` : undefined, 'Whether power is coming in on its USB/charge input when last read. A solar panel on that input shows as connected while it\'s producing.')}
        ${this._row('Solar charging', pw ? (pw.solar === null || pw.solar === undefined ? html`<span class="dash">board can't tell</span>` : pw.solar ? html`<span class="badge ok">Charging</span>` : 'Not charging') : undefined)}
        ${this._row('Last start', boot ? boot.start ?? html`<span class="dash">not reported</span>` : undefined)}
        ${this._row('Last shutdown', boot ? (boot.stop ? html`${boot.stop}${/low.?volt/i.test(boot.stop) ? html` <span class="badge warn">battery ran flat</span>` : nothing}` : html`<span class="dash">not reported</span>`) : undefined)}
        ${this._row('Regions', html`${this._v('region') ? html`<span title=${String(this._v('region'))}>${describeRegions(String(this._v('region'))).summary || this._v('region')}</span>` : html`<span class="dash">—</span>`}${this._admin ? html` <button class="b" style="padding:1px 8px" ?disabled=${this._busy} title="Reads the regions first (1 message)" @click=${this._editRegions}>Edit</button>` : nothing}`, 'Which areas this repeater serves. "All traffic" means no regions are set up, so it repeats everything. Hover the value to see the raw setting.')}
        ${this._row('Default scope', this._at('default_scope') !== undefined ? (this._v('default_scope') ? hashName(String(this._v('default_scope'))) : 'None') : undefined,
          'The region stamped on messages this repeater sends itself (its adverts). Needs firmware 1.15 or newer.')}
        ${this._row('Owner info', this._v('owner') ? `"${this._v('owner')}"` : undefined)}
        ${this._row('Logged-in users', !this._admin ? html`<span class="dash">admins only</span>` : users ? html`<button class="link" @click=${() => { this._dialog = 'users'; }}>${users.length} (${users.filter((u) => u.role === 'admin').length} admin)</button>` : html`<span class="dash">— press Refresh status</span>`,
          'Clients that have logged in with read-only, read-write or admin rights. Guests are never listed. Only admins are kept after it restarts. Fetched with Refresh status; not a message.')}
      </div></div>`;
  }

  private _loc(): { lat: number; lon: number; fromAdvert: boolean } | null {
    const lat = this._v<number>('lat'), lon = this._v<number>('lon');
    if (typeof lat === 'number' && typeof lon === 'number') return { lat, lon, fromAdvert: false };
    const c = this.contact;
    if (c && typeof c.adv_lat === 'number' && typeof c.adv_lon === 'number' && (c.adv_lat || c.adv_lon)) return { lat: c.adv_lat, lon: c.adv_lon, fromAdvert: true };
    return null;
  }

  private _renderLocation() {
    const loc = this._loc();
    const gps = this._v<{ available?: boolean; on?: boolean; fix?: boolean; sats?: number }>('gps');
    const policy = this._v<string | null>('gps_advert');
    const read = this._at('lat') !== undefined;
    return html`<div class="card">
      <div class="ttl"><h3>Location</h3>${this._stamp('location')}</div>
      ${loc && (loc.lat || loc.lon) ? html`<meshcore-location-map fill .getHass=${() => this.hass} .lat=${loc.lat} .lon=${loc.lon} .label=${this.device.name}></meshcore-location-map>` : nothing}
      ${this._row(read ? 'Location' : 'Location (from last advert)', loc ? `${loc.lat.toFixed(5)}, ${loc.lon.toFixed(5)}` : undefined)}
      ${read && gps?.available === false
        ? this._row('GPS', html`<span class="dash">not in this firmware build</span>`)
        : html`${this._row('Location source', policy === undefined ? undefined : policy === 'share' ? 'Built-in GPS' : 'Manual')}
          ${this._row('Share in adverts', policy === undefined ? undefined : policy === 'none' ? 'No' : 'Yes')}
          ${this._row('GPS status', gps === undefined ? undefined : gps.on ? `On · ${gps.fix ? 'fix' : 'no fix'} · ${gps.sats ?? 0} satellites` : 'Off')}`}
      <div class="actions bottom"><button class="b" ?disabled=${!this._admin || this._busy} title=${this._admin ? 'Reads the current values first' : 'Needs the admin password'} @click=${this._editLocation}>Edit</button></div>
    </div>`;
  }

  private _renderRadio() {
    const r = this._v<RadioSettings>('radio');
    const adv = this._v<number>('advert_interval'), fadv = this._v<number>('flood_advert_interval');
    return html`<div class="card">
      <div class="ttl"><h3>Radio transmission settings</h3>${this._stamp('radio')}</div>
      ${this._row('Frequency (MHz)', r?.freq)}${this._row('Bandwidth (kHz)', r?.bw)}
      ${this._row('Spreading factor', r?.sf)}${this._row('Coding rate', r?.cr)}
      ${this._row('TX power (dBm)', this._v('tx'))}
      ${this._row('Repeating', this._v<boolean>('repeat') === undefined ? undefined : this._v<boolean>('repeat') ? html`<span class="badge ok">On</span>` : html`<span class="badge warn">Off</span>`)}
      ${this._row('Local advert', adv === undefined ? undefined : adv === 0 ? 'Off' : `every ${adv} min`)}
      ${this._row('Flood advert', fadv === undefined ? undefined : fadv === 0 ? 'Off' : `every ${fadv} h`)}
      ${this._row('Flood max hops', this._v('flood_max'))}
      <div class="actions bottom"><button class="b" ?disabled=${!this._admin || this._busy} title=${this._admin ? 'Reads the current values first (6 messages)' : 'Needs the admin password'} @click=${this._editRadio}>Edit</button></div>
    </div>`;
  }

  // ─── editing ────────────────────────────────────────────────────────

  private _radioForm(): RadioForm | null {
    const r = this._v<RadioSettings>('radio');
    const tx = this._v<number>('tx'), rep = this._v<boolean>('repeat');
    const adv = this._v<number>('advert_interval'), fadv = this._v<number>('flood_advert_interval'), fm = this._v<number>('flood_max');
    if (!r || tx === undefined || rep === undefined || adv === undefined || fadv === undefined || fm === undefined) return null;
    return { ...r, tx, repeat: rep, advert_interval: adv, flood_advert_interval: fadv, flood_max: fm };
  }

  /** Open the window straight away and say what it's waiting for. */
  private async _readForEdit(group: RepeaterGroup, title: string): Promise<boolean> {
    this._editor = { kind: 'loading', title, failed: false };
    const ok = await this._read(group, `Asking ${this.device.name} for its current settings`);
    if (!ok) {
      if (this._editor?.kind === 'loading') this._editor = { ...this._editor, failed: true };
      return false;
    }
    return this._editor?.kind === 'loading';  // false if the user closed it meanwhile
  }

  private _editRadio = async () => {
    const before = JSON.stringify(this._radioForm());
    if (!(await this._readForEdit('radio', `Edit radio transmission settings · ${this.device.name}`))) return;
    const cur = this._radioForm();
    if (!cur) {
      const missing = GROUP_KEYS.radio.filter((k) => this._v(k) === undefined);
      this._prog = html`<span class="badge err">incomplete</span> ${this.device.name} didn't send ${missing.join(', ')}, so it can't be edited safely yet. Try again in a moment.`;
      this._editor = { kind: 'loading', title: `Edit radio transmission settings · ${this.device.name}`, failed: true };
      return;
    }
    if (before !== 'null' && before !== JSON.stringify(cur)) this._prog = html`<span class="badge info">changed</span> These changed since the last read, so you're editing the new values.`;
    if (this.hass && !this._companion) {
      try { this._companion = await getDeviceConfig(this.hass, this._entry()); } catch { /* compared only when known */ }
    }
    this._editor = { kind: 'radio', step: 'form', form: { ...cur }, cur, ack: false, log: [] };
  };

  private _editLocation = async () => {
    if (!(await this._readForEdit('location', `Edit location · ${this.device.name}`))) return;
    const lat = this._v<number>('lat') ?? 0, lon = this._v<number>('lon') ?? 0;
    const gps = this._v<{ available?: boolean }>('gps');
    const policy = this._v<string | null>('gps_advert');
    const cur = { src: (policy === 'share' ? 'gps' : 'manual') as 'gps' | 'manual', share: policy !== 'none', lat, lon };
    this._editor = { kind: 'location', step: 'form', src: cur.src, share: cur.share, lat: String(lat), lon: String(lon), cur, gpsAvail: gps?.available !== false, log: [] };
  };

  private _regionRows(raw: string): RegionRow[] {
    return describeRegions(raw).regions.map((r) => ({ ...r }));
  }

  private _editRegions = async () => {
    this._editor = { kind: 'loading', title: `Edit regions · ${this.device.name}`, failed: false };
    if (!this.hass) return;
    this._busy = true;
    try {
      this._prog = html`<span class="spin"></span> Asking ${this.device.name} for its regions · 1 message`;
      const r = await this._send('regions', () => repeaterGet(this.hass!, this.device.pubkey_prefix.slice(0, 12), 'region', this._entry()));
      if (r.value === undefined) {
        this._prog = html`<span class="badge err">no reply</span> ${r.access === 'guest' ? 'Needs the admin password.' : `${this.device.name} didn't answer.`}`;
        if (this._editor?.kind === 'loading') this._editor = { ...this._editor, failed: true };
        return;
      }
      this._local('region', r.value);
      this._prog = html`<span class="spin"></span> Asking ${this.device.name} for its default scope · 2 of 2`;
      const d = await this._send('default scope', () => repeaterGet(this.hass!, this.device.pubkey_prefix.slice(0, 12), 'default_scope', this._entry()));
      const defSupported = d.value !== undefined;
      if (defSupported) this._local('default_scope', d.value);
      this._prog = '';
      if (this._editor?.kind !== 'loading') return;
      const def = defSupported ? (d.value as string | null) : null;
      this._editor = { kind: 'region', step: 'form', rows: this._regionRows(String(r.value)), ops: [], newName: '', newParent: '*', log: [], def, defCur: def, defSupported };
    } finally { this._busy = false; this._notify(); }
  };

  private async _saveRegions() {
    setLogSource('Edit regions (saving)');
    const ed = this._editor;
    if (!ed || ed.kind !== 'region' || !this.hass) return;
    const p = this.device.pubkey_prefix.slice(0, 12), e = this._entry();
    ed.step = 'saving'; ed.log = []; this._busy = true; this.requestUpdate();
    try {
      const steps: Array<[string, () => Promise<RepeaterReply>]> = ed.ops.map((o) => [o.label, () => repeaterSet(this.hass!, p, 'region', { op: o.op, name: o.name, parent: o.parent }, e)]);
      if (ed.defSupported && ed.def !== ed.defCur) steps.push([`default scope ${ed.def ? hashName(ed.def) : 'none'}`, () => repeaterSet(this.hass!, p, 'region', { op: 'default', name: ed.def ?? '' }, e)]);
      steps.push(['save (so it survives a reboot)', () => repeaterSet(this.hass!, p, 'region', { op: 'save' }, e)]);
      if (!(await this._runSteps(steps))) return;
      const r = await this._send('regions', () => repeaterGet(this.hass!, p, 'region', e));
      if (r.value !== undefined) this._local('region', r.value);
      if (ed.defSupported && ed.def !== ed.defCur) this._local('default_scope', ed.def);
      ed.note = 'Saved. The regions were read back from the repeater.';
      ed.step = 'done';
    } finally { this._busy = false; this._notify(); this.requestUpdate(); }
  }

  private _companionRadio(): RadioSettings | null {
    const c = this._companion;
    if (!c || c.frequency == null || c.bandwidth == null || c.spreading_factor == null || c.coding_rate == null) return null;
    return { freq: Number(c.frequency), bw: Number(c.bandwidth), sf: Number(c.spreading_factor), cr: Number(c.coding_rate) };
  }

  private async _runSteps(steps: Array<[string, () => Promise<RepeaterReply>]>): Promise<boolean> {
    const ed = this._editor as Extract<Editor, { log: unknown }>;
    for (const [label, run] of steps) {
      ed.log = [...ed.log, [label, 'run']];
      this.requestUpdate();
      const r = await this._send(label, run);
      // No reply, but reading it back shows the change was made: carry on.
      const confirmed = r.no_reply && r.verified === 'applied';
      const ok = (!r.no_reply || confirmed) && !r.error && r.ok !== false && r.access !== 'guest';
      ed.log = ed.log.map((l, i) => (i === ed.log.length - 1 ? [confirmed ? `${l[0]} (no reply, but it reads back as changed)` : l[0], ok ? 'ok' : 'fail'] : l)) as typeof ed.log;
      if (!ok) {
        ed.note = !r.no_reply
          ? (r.access === 'guest' ? 'Needs the admin password.' : `The repeater said: ${r.reply || r.error}`)
          : r.verified === 'not_applied'
            ? `${this.device.name} didn't answer, and reading it back shows it wasn't changed${r.now !== undefined ? ` (still ${typeof r.now === 'object' ? JSON.stringify(r.now) : r.now})` : ''}. Nothing after it was sent. Anything above with ✓ was changed.`
            : `${this.device.name} didn't answer, and it couldn't be read back either, so it's not known whether "${label}" was made. Nothing after it was sent (no reboot). Read the card again before changing anything else.`;
        ed.step = 'done';
        this.requestUpdate();
        return false;
      }
    }
    return true;
  }

  private async _saveRadio() {
    setLogSource('Edit radio (saving)');
    const ed = this._editor;
    if (!ed || ed.kind !== 'radio' || !this.hass) return;
    const p = this.device.pubkey_prefix.slice(0, 12), e = this._entry(), f = ed.form, c = ed.cur;
    const steps: Array<[string, () => Promise<RepeaterReply>]> = [];
    const radioChanged = !sameRadio(f, c);
    if (radioChanged) steps.push(['set radio', () => repeaterSet(this.hass!, p, 'radio', { freq: f.freq, bw: f.bw, sf: f.sf, cr: f.cr }, e)]);
    if (f.tx !== c.tx) steps.push(['set tx', () => repeaterSet(this.hass!, p, 'tx', f.tx, e)]);
    if (f.repeat !== c.repeat) steps.push(['set repeat', () => repeaterSet(this.hass!, p, 'repeat', f.repeat, e)]);
    if (f.advert_interval !== c.advert_interval) steps.push(['set advert.interval', () => repeaterSet(this.hass!, p, 'advert_interval', f.advert_interval, e)]);
    if (f.flood_advert_interval !== c.flood_advert_interval) steps.push(['set flood.advert.interval', () => repeaterSet(this.hass!, p, 'flood_advert_interval', f.flood_advert_interval, e)]);
    if (f.flood_max !== c.flood_max) steps.push(['set flood.max', () => repeaterSet(this.hass!, p, 'flood_max', f.flood_max, e)]);
    if (radioChanged) steps.push(['reboot', () => repeaterAction(this.hass!, p, 'reboot', e)]);
    ed.step = 'saving'; ed.log = []; this._busy = true; this.requestUpdate();
    try {
      if (!(await this._runSteps(steps))) return;
      // Remember what we set; it was accepted with "OK".
      this._local('radio', { freq: f.freq, bw: f.bw, sf: f.sf, cr: f.cr });
      for (const [k, v] of [['tx', f.tx], ['repeat', f.repeat], ['advert_interval', f.advert_interval], ['flood_advert_interval', f.flood_advert_interval], ['flood_max', f.flood_max]] as Array<[RepeaterKey, unknown]>) this._local(k, v);
      const comp = this._companionRadio();
      ed.note = radioChanged
        ? (comp && !sameRadio(comp, f) ? `${this.device.name} is now on different radio settings from your companion, so it will show offline until your companion is changed to match.` : `${this.device.name} is rebooting with the new radio settings. It may take a minute to answer again.`)
        : 'Saved.';
      ed.step = 'done';
    } finally { this._busy = false; this._notify(); this.requestUpdate(); }
  }

  private async _saveLocation() {
    setLogSource('Edit location (saving)');
    const ed = this._editor;
    if (!ed || ed.kind !== 'location' || !this.hass) return;
    const p = this.device.pubkey_prefix.slice(0, 12), e = this._entry();
    const lat = Number(ed.lat), lon = Number(ed.lon);
    if (ed.src === 'manual' && (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)) { ed.note = 'Enter a valid latitude and longitude.'; this.requestUpdate(); return; }
    const pol = (src: string, share: boolean) => (!share ? 'none' : src === 'gps' ? 'share' : 'prefs');
    const steps: Array<[string, () => Promise<RepeaterReply>]> = [];
    if (ed.gpsAvail && ed.src !== ed.cur.src) steps.push([`gps ${ed.src === 'gps' ? 'on' : 'off'}`, () => repeaterSet(this.hass!, p, 'gps', ed.src === 'gps', e)]);
    if (ed.gpsAvail && pol(ed.src, ed.share) !== pol(ed.cur.src, ed.cur.share)) steps.push([`gps advert ${pol(ed.src, ed.share)}`, () => repeaterSet(this.hass!, p, 'gps_advert', pol(ed.src, ed.share), e)]);
    if (ed.src === 'manual' && lat !== ed.cur.lat) steps.push(['set lat', () => repeaterSet(this.hass!, p, 'lat', lat, e)]);
    if (ed.src === 'manual' && lon !== ed.cur.lon) steps.push(['set lon', () => repeaterSet(this.hass!, p, 'lon', lon, e)]);
    if (!steps.length) { this._editor = null; return; }
    ed.step = 'saving'; ed.log = []; ed.note = undefined; this._busy = true; this.requestUpdate();
    try {
      if (!(await this._runSteps(steps))) return;
      if (ed.src === 'manual') { this._local('lat', lat); this._local('lon', lon); }
      if (ed.gpsAvail) this._local('gps_advert', pol(ed.src, ed.share));
      ed.note = `Saved. Other radios see the change after ${this.device.name}'s next advert.`;
      ed.step = 'done';
    } finally { this._busy = false; this._notify(); this.requestUpdate(); }
  }

  private _renderDialogs() {
    if (this._dialog === 'allowance') {
      const a = this.allowance;
      return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => { e.preventDefault(); this._dialog = null; }}>
        <h3>What's the message allowance?</h3>
        <p>Everything Home Assistant sends over the mesh goes out on airwaves everyone shares. To stop it hogging them, the MeshCore integration only lets your radio send ${a?.capacity ? html`<b>${a.capacity} messages in a burst</b>` : 'a few messages in a burst'}, then tops it up over time.</p>
        <p><b>What uses it:</b> your direct messages, and commands to repeaters, like reading a settings card (one message per setting) or saving a change.<br>
        <b>What doesn't:</b> channel messages, status updates, battery, neighbours and the logged-in user list. Those have their own, separate limits.<br><b>Nearby repeaters</b> (heard directly, 0 hops) cost a quarter as much.</p>
        <div class="warnbox" style="color:inherit;background:rgba(3,169,244,.1)">${allowanceSummary(a)}</div>
        <p class="note">In practice: reading a card or two is fine. Reading several in a row can make your next direct message wait a minute or two. Reads pause rather than fail, and pick up again on their own.</p>
        <div class="actions" style="justify-content:flex-end"><button class="p" @click=${() => { this._dialog = null; }}>Close</button></div>
      </dialog>`;
    }
    if (this._dialog === 'users') {
      return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => { e.preventDefault(); this._dialog = null; }}>
        <h3>Logged-in users · ${this.device.name}</h3>
        <table><thead><tr><th>Key (first 6 bytes)</th><th>Rights</th></tr></thead><tbody>
          ${(this.cache.users || []).map((u) => html`<tr><td class="mono">${u.key}</td><td>${({ admin: 'Admin', read_write: 'Read-write', read_only: 'Read-only' } as Record<string, string>)[u.role] ?? u.role}</td></tr>`)}
        </tbody></table>
        <p class="note">Guests aren't listed. Read-only and read-write users are forgotten when ${this.device.name} restarts; admins are kept.</p>
        <div class="actions" style="justify-content:flex-end"><button class="p" @click=${() => { this._dialog = null; }}>Close</button></div>
      </dialog>`;
    }
    const ed = this._editor;
    if (!ed) return nothing;
    if (ed.kind === 'loading') {
      return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => { e.preventDefault(); this._editor = null; }}>
        <h3>${ed.title}</h3>
        <p>${this._prog || html`<span class="spin"></span> Asking ${this.device.name} for its current settings…`}</p>
        ${ed.failed ? nothing : html`<p class="note">The form opens as soon as ${this.device.name} has answered. Each setting is one short message over the mesh, so this can take a little while${this.contact?.out_path_len && this.contact.out_path_len > 0 ? ' for a repeater a few hops away' : ''}.</p>`}
        <div class="actions" style="justify-content:flex-end"><button class="b" @click=${() => { this._editor = null; }}>${ed.failed ? 'Close' : 'Cancel'}</button></div>
      </dialog>`;
    }
    const close = () => { if (ed.step !== 'saving') this._editor = null; };
    const log = html`<ul class="steps">${ed.log.map(([l, s]) => html`<li>${s === 'run' ? html`<span class="spin"></span>` : s === 'ok' ? '✓' : '✕'} ${l}</li>`)}</ul>`;
    const doneBar = html`${ed.note ? html`<p class="note">${ed.note}</p>` : nothing}<div class="actions" style="justify-content:flex-end"><button class="p" @click=${() => { this._editor = null; }}>Done</button></div>`;
    if (ed.kind === 'region') {
      if (ed.step !== 'form') return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => e.preventDefault()}><h3>${ed.step === 'saving' ? 'Saving…' : 'Regions'}</h3>${log}${ed.step === 'done' ? doneBar : nothing}</dialog>`;
      const upd = () => this.requestUpdate();
      const add = (o: RegionOp) => { ed.ops = [...ed.ops, o]; upd(); };
      const named = ed.rows.filter((r) => r.name !== '*');
      const hasKids = (n: string) => ed.rows.some((r) => r.parent === n);
      const valid = /^#?[A-Za-z0-9._-]{1,30}$/.test(ed.newName) && !ed.rows.some((r) => r.name.replace(/^#/, '') === ed.newName.replace(/^#/, ''));
      return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => { e.preventDefault(); close(); }}>
        <h3>Edit regions · ${this.device.name}</h3>
        <p class="note">Regions let a repeater only pass on flood messages scoped to certain areas. <b>*</b> is everything else (messages with no region). Blocking floods for a region stops ${this.device.name} repeating them.</p>
        <table><thead><tr><th>Region</th><th>Floods</th><th></th></tr></thead><tbody>
          ${ed.rows.map((r) => html`<tr>
            <td style="padding-left:${6 + r.depth * 16}px">${r.name === '*' ? html`<b>*</b> <span class="note">messages with no region</span>` : hashName(r.name)}</td>
            <td><select class="in" style="margin:0;width:auto" @change=${(e: Event) => { const allow = (e.target as HTMLSelectElement).value === 'on'; r.flood = allow; add({ op: allow ? 'allowf' : 'denyf', name: r.name, label: `${allow ? 'repeat' : 'block'} floods for ${hashName(r.name)}` }); }}>
              <option value="on" ?selected=${r.flood}>Repeated</option><option value="off" ?selected=${!r.flood}>Blocked</option></select></td>
            <td>${r.name !== '*' ? html`<button class="b" style="padding:1px 8px" ?disabled=${hasKids(r.name)} title=${hasKids(r.name) ? 'Remove the regions inside it first' : 'Remove'}
              @click=${() => { ed.rows = ed.rows.filter((x) => x !== r); add({ op: 'remove', name: r.name, label: `remove ${hashName(r.name)}` }); if (ed.def && ed.def.replace(/^#/, '') === r.name.replace(/^#/, '')) { ed.def = null; } }}>✕</button>` : nothing}</td></tr>`)}
        </tbody></table>
        <div class="grid2" style="margin-top:10px;align-items:end">
          <label class="f">New region<input class="in" placeholder="e.g. kent" .value=${ed.newName} @input=${(e: Event) => { ed.newName = (e.target as HTMLInputElement).value.trim(); upd(); }}></label>
          <label class="f">Inside<select class="in" @change=${(e: Event) => { ed.newParent = (e.target as HTMLSelectElement).value; upd(); }}>
            <option value="*" ?selected=${ed.newParent === '*'}>* (top level)</option>${named.map((r) => html`<option value=${r.name} ?selected=${ed.newParent === r.name}>${hashName(r.name)}</option>`)}</select></label>
        </div>
        <div class="actions"><button class="b" ?disabled=${!valid} @click=${() => {
          const parent = ed.rows.find((r) => r.name === ed.newParent);
          const depth = parent ? parent.depth + 1 : 1;
          const at = parent ? ed.rows.indexOf(parent) + 1 : ed.rows.length;
          ed.rows = [...ed.rows.slice(0, at), { name: ed.newName.replace(/^#/, ''), depth, home: false, flood: true, parent: ed.newParent }, ...ed.rows.slice(at)];
          add({ op: 'put', name: ed.newName, parent: ed.newParent, label: `add ${hashName(ed.newName.replace(/^#/, ''))}${ed.newParent !== '*' ? ` inside ${hashName(ed.newParent)}` : ''}` });
          ed.newName = ''; upd(); }}>Add region</button>
          <span class="note">Letters, numbers, - _ . (up to 30). New regions repeat floods.</span></div>
        ${ed.defSupported ? html`<label class="f" style="margin-top:12px">Default scope<span class="i" title="The region stamped on messages ${this.device.name} sends itself (its adverts). Local guides often use their area here, e.g. #sa.">i</span>
            <select class="in" @change=${(e: Event) => { const v = (e.target as HTMLSelectElement).value; ed.def = v || null; upd(); }}>
              <option value="" ?selected=${!ed.def}>None</option>
              ${named.map((r) => html`<option value=${r.name} ?selected=${!!ed.def && ed.def.replace(/^#/, '') === r.name.replace(/^#/, '')}>${hashName(r.name)}</option>`)}</select></label>`
          : html`<p class="note">Default scope needs firmware 1.15 or newer.</p>`}
        ${(() => { const n = ed.ops.length + (ed.def !== ed.defCur ? 1 : 0); return n ? html`<p class="note"><b>To send (${n + 1} messages):</b> ${[...ed.ops.map((o) => o.label), ...(ed.def !== ed.defCur ? [`default scope ${ed.def ? hashName(ed.def) : 'none'}`] : [])].join(' · ')} · then save</p>` : nothing; })()}
        ${ed.rows.find((r) => r.name === '*' && !r.flood) ? html`<div class="warnbox">With <b>*</b> blocked, ${this.device.name} won't repeat floods that have no region, which is most messages today.</div>` : nothing}
        <div class="actions" style="justify-content:flex-end"><button class="b" @click=${close}>Cancel</button>
          <button class="p" ?disabled=${!ed.ops.length && ed.def === ed.defCur} @click=${() => this._saveRegions()}>Save</button></div>
      </dialog>`;
    }
    if (ed.kind === 'location') {
      if (ed.step !== 'form') return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => e.preventDefault()}><h3>${ed.step === 'saving' ? 'Saving…' : 'Location'}</h3>${log}${ed.step === 'done' ? doneBar : nothing}</dialog>`;
      const set = (patch: Partial<typeof ed>) => { Object.assign(ed, patch); this.requestUpdate(); };
      return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => { e.preventDefault(); close(); }}>
        <h3>Edit location · ${this.device.name}</h3>
        ${ed.gpsAvail ? html`<label class="f">Location source
          <select class="in" @change=${(e: Event) => set({ src: (e.target as HTMLSelectElement).value as 'gps' | 'manual' })}>
            <option value="gps" ?selected=${ed.src === 'gps'}>Built-in GPS</option><option value="manual" ?selected=${ed.src === 'manual'}>Manual (coordinates below)</option></select></label>
          <p class="note">GPS uses extra power, which matters on solar.</p>` : html`<p class="note">No GPS in this firmware build, so the location is set by hand.</p>`}
        ${ed.src === 'manual' ? html`<div class="grid2">
            <label class="f">Latitude<input class="in ${ed.lat !== String(ed.cur.lat) ? 'changed' : ''}" .value=${ed.lat} @input=${(e: Event) => set({ lat: (e.target as HTMLInputElement).value })}></label>
            <label class="f">Longitude<input class="in ${ed.lon !== String(ed.cur.lon) ? 'changed' : ''}" .value=${ed.lon} @input=${(e: Event) => set({ lon: (e.target as HTMLInputElement).value })}></label></div>
          <meshcore-location-map editable fill .getHass=${() => this.hass} .lat=${Number(ed.lat) || 0} .lon=${Number(ed.lon) || 0} .label=${this.device.name}
            @location-picked=${(e: CustomEvent<{ lat: number; lon: number }>) => set({ lat: e.detail.lat.toFixed(6), lon: e.detail.lon.toFixed(6) })}></meshcore-location-map>
          <p class="note">Open the larger map (⤢) and click to drop the pin.</p>` : nothing}
        ${ed.gpsAvail ? html`<label class="f" style="margin-top:10px">Share in adverts
            <select class="in" @change=${(e: Event) => set({ share: (e.target as HTMLSelectElement).value === 'yes' })}>
              <option value="yes" ?selected=${ed.share}>Yes</option><option value="no" ?selected=${!ed.share}>No (hidden from the map)</option></select></label>`
          : html`<p class="note">This build can't turn location sharing off. To keep ${this.device.name} off the map, set the location to 0, 0. <button class="link" @click=${() => set({ lat: '0', lon: '0' })}>Set to 0, 0</button></p>`}
        ${ed.note ? html`<div class="errbox">${ed.note}</div>` : nothing}
        <div class="actions" style="justify-content:flex-end"><button class="b" @click=${close}>Cancel</button><button class="p" @click=${() => this._saveLocation()}>Save</button></div>
      </dialog>`;
    }
    // radio
    const f = ed.form, c = ed.cur;
    if (ed.step === 'saving' || ed.step === 'done') return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => e.preventDefault()}><h3>${ed.step === 'saving' ? 'Saving…' : 'Radio transmission settings'}</h3>${log}${ed.step === 'done' ? doneBar : nothing}</dialog>`;
    const set = (patch: Partial<RadioForm>) => { ed.form = { ...ed.form, ...patch }; this.requestUpdate(); };
    const num = (k: keyof RadioForm, label: string) => html`<label class="f">${label}<input class="in ${f[k] !== c[k] ? 'changed' : ''}" type="number" .value=${String(f[k])}
      @input=${(e: Event) => set({ [k]: Number((e.target as HTMLInputElement).value) } as Partial<RadioForm>)}></label>`;
    const sel = (k: keyof RadioForm, label: string, opts: Array<number | string>) => html`<label class="f">${label}<select class="in ${f[k] !== c[k] ? 'changed' : ''}"
      @change=${(e: Event) => set({ [k]: Number((e.target as HTMLSelectElement).value) } as Partial<RadioForm>)}>
      ${opts.map((o) => html`<option value=${o} ?selected=${Number(o) === Number(f[k])}>${o}</option>`)}</select></label>`;
    if (ed.step === 'form') {
      return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => { e.preventDefault(); close(); }}>
        <h3>Edit radio transmission settings · ${this.device.name}</h3>
        <div class="warnbox">Frequency, bandwidth, spreading factor and coding rate must match every radio this one talks to, <b>including your companion</b>. If they don't, you won't be able to reach ${this.device.name} to change them back; you'd need to visit it with a cable.</div>
        <div class="grid2">
          ${num('freq', 'Frequency (MHz)')}${sel('bw', 'Bandwidth (kHz)', BANDWIDTHS)}
          ${sel('sf', 'Spreading factor', [5, 6, 7, 8, 9, 10, 11, 12])}${sel('cr', 'Coding rate', [5, 6, 7, 8])}
          ${num('tx', 'TX power (dBm)')}
          <label class="f">Repeating<select class="in ${f.repeat !== c.repeat ? 'changed' : ''}" @change=${(e: Event) => set({ repeat: (e.target as HTMLSelectElement).value === 'on' })}>
            <option value="on" ?selected=${f.repeat}>On</option><option value="off" ?selected=${!f.repeat}>Off</option></select></label>
          ${num('advert_interval', 'Local advert (min, 60–240, 0 = off)')}${num('flood_advert_interval', 'Flood advert (h, 3–168, 0 = off)')}
          ${num('flood_max', 'Flood max hops (up to 64)')}
        </div>
        ${ed.errors?.length ? html`<div class="errbox">${ed.errors.map((x) => html`${x}<br>`)}</div>` : nothing}
        <div class="actions" style="justify-content:flex-end"><button class="b" @click=${close}>Cancel</button>
          <button class="p" @click=${() => { const errs = radioFormErrors(f); if (errs.length) { ed.errors = errs; this.requestUpdate(); return; } ed.errors = []; if (JSON.stringify(f) === JSON.stringify(c)) { this._editor = null; return; } ed.step = 'review'; ed.ack = false; this.requestUpdate(); }}>Review changes</button></div>
      </dialog>`;
    }
    // review
    const names: Record<string, string> = { freq: 'Frequency (MHz)', bw: 'Bandwidth (kHz)', sf: 'Spreading factor', cr: 'Coding rate', tx: 'TX power (dBm)', repeat: 'Repeating', advert_interval: 'Local advert (min)', flood_advert_interval: 'Flood advert (h)', flood_max: 'Flood max hops' };
    const changed = (Object.keys(names) as Array<keyof RadioForm>).filter((k) => f[k] !== c[k]);
    const radioChanged = !sameRadio(f, c);
    const comp = this._companionRadio();
    const mismatch = radioChanged && comp !== null && !sameRadio(comp, f);
    const show = (k: keyof RadioForm, v: unknown) => (k === 'repeat' ? (v ? 'On' : 'Off') : String(v));
    return html`<dialog @keydown=${stopHaKeys} @keyup=${stopHaKeys} @keypress=${stopHaKeys} class="dlg" @cancel=${(e: Event) => e.preventDefault()}>
      <h3>Confirm changes · ${this.device.name}</h3>
      <table><thead><tr><th>Setting</th><th>Now</th><th>New</th></tr></thead><tbody>
        ${changed.map((k) => html`<tr><td>${names[k]}</td><td>${show(k, c[k])}</td><td><b style=${['freq', 'bw', 'sf', 'cr'].includes(k) ? 'color:var(--warning-color,#ff9800)' : ''}>${show(k, f[k])}</b></td></tr>`)}
      </tbody></table>
      ${mismatch ? html`<div class="errbox"><b>These don't match your companion (${comp!.freq} · ${comp!.bw} · SF ${comp!.sf} · CR ${comp!.cr}).</b> After ${this.device.name} reboots, Home Assistant loses contact with it until you change your companion to match, and so does everyone still on the old settings.</div>` : nothing}
      ${radioChanged ? html`<div class="warnbox">Frequency, bandwidth, SF and CR take effect after ${this.device.name} reboots. We send the change, then a reboot. TX power and the rest apply straight away.</div>` : nothing}
      ${!f.repeat && c.repeat ? html`<div class="warnbox">With repeating off, ${this.device.name} stops forwarding other people's messages.</div>` : nothing}
      ${radioChanged ? html`<label style="display:flex;gap:8px;align-items:center;margin-top:12px;font-size:13px"><input type="checkbox" .checked=${ed.ack} @change=${(e: Event) => { ed.ack = (e.target as HTMLInputElement).checked; this.requestUpdate(); }}> I understand I may lose contact with ${this.device.name}</label>` : nothing}
      <div class="actions" style="justify-content:flex-end"><button class="b" @click=${() => { ed.step = 'form'; this.requestUpdate(); }}>Back</button>
        <button class="p ${mismatch ? 'red' : ''}" ?disabled=${radioChanged && !ed.ack} @click=${() => this._saveRadio()}>${radioChanged ? `Save and reboot ${this.device.name}` : 'Save'}</button></div>
    </dialog>`;
  }
}

declare global {
  interface HTMLElementTagNameMap { 'meshcore-repeater-view': RepeaterView }
}
