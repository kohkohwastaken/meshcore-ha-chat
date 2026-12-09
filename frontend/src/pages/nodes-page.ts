import { NODE_TYPE_NAMES } from '../utils/rich-messages';
import { TYPE_COLORS } from '../utils/ha-map';
import { UNVERIFIED_EVENT, loadUnverified, unverifiedSince, watchUnverified } from '../utils/unverified';
import {
  DISPLAY_PREFS_EVENT, HEARD_OPTIONS, heardFromSecs, heardRecently, heardSince, heardWithin, mapLayers, setHeardSince, setHeardWithin,
  setMapLayers, heatPalette, showPulses, showGuessedHops, type HeardWithin, type MapLayers,
} from '../utils/display-prefs';
import { LitElement, html, css, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { Contact, Channel, HomeAssistant, PanelConfig } from '../types';
import {
  getContactsPaginated, getNodeCounts, clearStaleNodes, getRouteEvents, getDeviceConfig,
} from '../api';
import { toRoutes, routesIn, relayCounts, type Route } from '../utils/replay';
import '../components/replay-bar';
import type { ReplaySettings } from '../components/replay-bar';
import type { ReplayView } from '../components/nodes-map';
import { FRESH_MS, keepRoutes, keptHops, keptRoutes, loadHops, loadRoutes } from '../utils/map-cache';
import { keepMenusOnScreen } from '../utils/keep-on-screen';
import { playIcon, stopIcon } from '../utils/icons';
import type {
  PrimaryCategory, TypeCounts, NodeCounts, DirectHop, DirectHopStats,
} from '../api';
import '../components/contact-card';
import '../components/node-card';
import '../components/node-detail-dialog';
import '../components/nodes-map';
import { loadOwnPosition } from '../utils/own-position';

const PAGE_SIZE = 50;
/** Page size when the map collects every node that matches the filters. */
const MAP_PAGE_SIZE = 500;
const VIEW_STORAGE_KEY = 'meshcore-nodes-view';

type NodeType = 'clients' | 'repeaters' | 'room_servers' | 'sensors';

const trailText = (secs: number) => (secs >= 86400 ? `${Math.round(secs / 86400)} day${secs >= 172800 ? 's' : ''}` : secs >= 3600 ? `${Math.round(secs / 3600)} hour${secs >= 7200 ? 's' : ''}` : `${Math.round(secs / 60)} minutes`);

function hasPosition(c: Contact): boolean {
  const lat = Number(c.adv_lat);
  const lon = Number(c.adv_lon);
  return Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0);
}

function agoShort(ms: number): string {
  const m = Math.max(0, (Date.now() - ms) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${Math.floor(m)}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}
const NODE_TYPE_MAP: Record<NodeType, number> = {
  clients: 1,
  repeaters: 2,
  room_servers: 3,
  sensors: 4,
};

// Type / category colours moved into CSS classes (.l1-btn.<category>,
// .l2-btn.<type>) since iter18 -- per-button colour grammar lives in
// the stylesheet, not in inline style attributes.

const TYPE_LABELS: Record<NodeType, string> = {
  clients: 'Clients',
  repeaters: 'Repeaters',
  room_servers: 'Room Servers',
  sensors: 'Sensors',
};

@customElement('meshcore-nodes-page')
export class NodesPage extends LitElement {
  @property({ type: Array }) contacts: Contact[] = [];
  @property({ type: Array }) channels: Channel[] = [];
  // managedDevices removed — devices now live on the Devices tab
  @property({ type: Boolean }) narrow = false;
  @property({ type: Object }) hass?: HomeAssistant;
  @property({ type: Object }) config?: PanelConfig;
  private _mediaQuery?: MediaQueryList;
  @state() private _viewportNarrow = false;

  // ─── Two-level filter state ─────────────────────────────────────────
  @state() private _primaryFilter: PrimaryCategory = 'all';
  /** Node types shown; empty means all of them. */
  @state() private _types: NodeType[] = [];
  @state() private _typesOpen = false;

  /** The one type picked, when exactly one is (for labels). */
  private get _typeFilter(): NodeType | null {
    return this._types.length === 1 ? this._types[0] : null;
  }

  private _typeParams(): number[] | undefined {
    return this._types.length ? this._types.map((t) => NODE_TYPE_MAP[t]) : undefined;
  }
  @state() private _moreOpen = false;
  /** Phones: the filter controls are folded behind a Filters button. */
  @state() private _filtersOpen = false;
  @state() private _heard: HeardWithin = heardWithin();
  private _onPrefs = () => {
    this._heard = heardWithin();
    this._layers = mapLayers();
    this._palette = heatPalette();
    this._pulses = showPulses();
    this._guessed = showGuessedHops();
    this._refreshTrail();
    this.requestUpdate();
  };
  /** Which layers the map draws, and whether guessed hops count. */
  @state() private _layers: MapLayers = mapLayers();
  @state() private _palette = heatPalette();
  @state() private _pulses = showPulses();
  @state() private _guessed = showGuessedHops();
  @state() private _hops: DirectHop[] | null = null;
  @state() private _hopStats: DirectHopStats | null = null;
  /** The heard-filter start the hops were loaded for (re-load when it changes). */
  private _hopsFrom: number | null = null;
  private _hopsSeq = 0;

  /** Load direct hops for the current heard filter, at most every 10 minutes for rolling periods. */
  private async _loadHops() {
    if (!this.hass) return;
    const from = heardFromSecs(this._heard);
    const key = this._heard === 'custom' || from === 0 ? from : Math.floor(from / 600) * 600;
    if (key === this._hopsFrom) return;
    this._hopsFrom = key;
    const seq = ++this._hopsSeq;
    const entry = this.config?.entry_id ?? '';
    // Draw what we had last visit straight away; refresh it if it's old.
    const kept = keptHops(entry, key);
    if (kept) { this._hops = kept.hops; this._hopStats = kept.stats; if (Date.now() - kept.at < FRESH_MS) return; }
    const r = await loadHops(this.hass, entry, key);
    if (seq !== this._hopsSeq || !r) return;
    this._hops = r.hops;
    this._hopStats = r.stats;
  }

  /** Hops to draw: seen at least twice, and certain ones only unless guesses are on. */
  private _shownHops(): DirectHop[] | null {
    if (!this._layers.hops || !this._hops) return null;
    // The same array until its inputs change: the map redraws every line when it gets a new one.
    const memo = this._hopsMemo;
    if (memo && memo.hops === this._hops && memo.guessed === this._guessed) return memo.out;
    const out = this._hops.filter((h) => h.count >= 2 && (this._guessed || h.guessed * 2 <= h.count));
    this._hopsMemo = { hops: this._hops, guessed: this._guessed, out };
    return out;
  }
  private _hopsMemo: { hops: DirectHop[]; guessed: boolean; out: DirectHop[] } | null = null;

  /** Map nodes after the "heard within" filter (the same array until its inputs change). */
  private _heardMapContacts(): Contact[] {
    const memo = this._heardMemo;
    const since = heardSince();
    if (memo && memo.list === this._mapContacts && memo.heard === this._heard && memo.since === since) return memo.out;
    const out = this._mapContacts.filter((c) => heardRecently(c.last_advert, this._heard));
    this._heardMemo = { list: this._mapContacts, heard: this._heard, since, out };
    return out;
  }
  private _heardMemo: { list: Contact[]; heard: HeardWithin; since: string; out: Contact[] } | null = null;
  /** Node to centre on and show a card for (set by "Show on map"). */
  @property({ attribute: false }) focusNode: Contact | null = null;
  private _focusedFor: Contact | null = null;
  /** Node whose card is shown over the map. */
  @state() private _mapCard: Contact | null = null;
  @state() private _searchQuery = '';

  // ─── Results state ──────────────────────────────────────────────────
  @state() private _displayedContacts: Contact[] = [];
  @state() private _totalCount = 0;
  @state() private _typeCounts: TypeCounts = { clients: 0, repeaters: 0, room_servers: 0, sensors: 0 };
  @state() private _l1Counts: NodeCounts = { all: 0, added: 0, discovered: 0 };
  @state() private _loading = false;

  // ─── Node detail dialog state ───────────────────────────────────────
  @state() private _selectedNode?: Contact;
  @state() private _nodeDetailDialogOpen = false;
  // Pending state for in-flight Add/Remove contact actions triggered from
  // the modal. Set when the action is dispatched, cleared by the parent
  // panel's try/finally after the WS call resolves.
  @state() private _pendingAction: 'add-contact' | 'remove-contact' | null = null;

  // ─── List / map view ────────────────────────────────────────────────
  @state() private _view: 'list' | 'map' = NodesPage._storedView();
  /** Every node matching the filters (the list loads only a page at a time). */
  @state() private _mapContacts: Contact[] = [];
  @state() private _mapLoading = false;
  @state() private _home: { lat: number; lon: number } | null = null;
  /** Bumped on each map load so a slower, older load can't overwrite a newer one. */
  private _mapLoadSeq = 0;

  // ─── Sort state ─────────────────────────────────────────────────────
  @state() private _sortBy: 'last_heard' | 'name' | 'prefix' | 'relayed' | 'found' = 'last_heard';
  /** Map list order reversed. */
  @state() private _sortRev = false;
  /** Server-side list sort (the map-only sorts fall back to last heard). */
  private get _serverSort(): 'last_heard' | 'name' | 'prefix' {
    return this._sortBy === 'relayed' || this._sortBy === 'found' ? 'last_heard' : this._sortBy;
  }

  // ── Heatmap and replay ──
  /** Every stored heard route (loaded when the heatmap, replay or a relay sort needs it). */
  @state() private _routes: Route[] = [];
  private _routesLoadedAt = 0;
  @state() private _replayOn = false;
  @state() private _replay: ReplayView | null = null;
  /** Routes heard in the replay trail, for the list (refreshed a few times a second). */
  @state() private _trail: Route[] = [];
  private _trailAt = 0;
  /** The replay bar is following now. */
  @state() private _replayLive = false;
  /** List rows pointed at, and a message picked to keep its route shown. */
  @state() private _hoverNode: Contact | null = null;
  @state() private _hoverRoute: Route | null = null;
  @state() private _pinRoute: Route | null = null;
  /** Away from Live: the list shows the latest messages instead of those at the playhead. */
  @state() private _listLatest = false;
  private _playT = 0;
  private _replayTimer = 0;

  /** While replay is open: fetch routes heard since the last one, every 15 s; keep a "latest" list current. */
  private _startReplayTimer() {
    clearInterval(this._replayTimer);
    let n = 0;
    this._replayTimer = window.setInterval(() => {
      // Live: look for new messages every tick, so they're played soon after they're heard.
      if (this._replayLive || ++n % 5 === 0) void this._fetchNewRoutes();
      if (this._listLatest && !this._replayLive) this._refreshTrail();
    }, 3000);
  }

  private async _fetchNewRoutes() {
    if (!this.hass || !this._routes.length) return;
    const last = this._routes[this._routes.length - 1].t;
    const r = await getRouteEvents(this.hass, Math.max(0, last - 60));
    if (!r?.events.length) return;
    const key = (x: Route) => `${x.t}|${x.chat}|${x.sender}|${x.hops}`;
    const have = new Set(routesIn(this._routes, last - 60, Infinity).map(key));
    const fresh = toRoutes(r.events).filter((x) => !have.has(key(x)));
    if (!fresh.length) return;
    // Live: play each new message's journey from now, a little apart if several came at once.
    if (this._replayLive) { const now = Date.now() / 1000; fresh.forEach((x, i) => { x.seenAt = now + i * 0.6; }); }
    this._routes = [...this._routes, ...fresh].sort((a, b) => a.t - b.t);
    this._routesLoadedAt = Date.now();
    keepRoutes(this.config?.entry_id ?? '', this._routesSince, this._routes);
    this._refreshTrail();
  }

  private _refreshTrail() {
    if (!this._replay) return;
    const t = this._listLatest && !this._replayLive ? Date.now() / 1000 : this._playT;
    this._trail = routesIn(this._shownRoutes(), t - this._replay.trail, t, this._replay.chats).slice(-80).reverse();
  }

  /**
   * Load routes heard from `since` on (epoch seconds; 0 = everything stored).
   * What's loaded already covers any later start, so a narrower request reuses it.
   */
  private async _loadRoutes(force = false, since = this._routesWant()) {
    if (!this.hass) return;
    const entry = this.config?.entry_id ?? '';
    // Use what was loaded on an earlier visit at once, if it reaches back far enough.
    const kept = keptRoutes(entry, since);
    if (kept && kept.since < this._routesSince) {
      this._routes = kept.routes;
      this._routesSince = kept.since;
      this._routesLoadedAt = kept.at;
    }
    const covered = since >= this._routesSince;
    if (!force && covered && Date.now() - this._routesLoadedAt < FRESH_MS) return;
    const from = Math.min(since, covered ? this._routesSince : since);
    this._routesLoadedAt = Date.now();
    const r = await loadRoutes(this.hass, entry, from);
    if (r && r.since <= this._routesSince + 1) { this._routes = r.routes; this._routesSince = r.since; }
  }

  /** How far back the map needs routes outside replay: the Heard period, or everything for "first found". */
  private _routesWant(): number {
    return this._sortBy === 'found' ? 0 : heardFromSecs(this._heard);
  }

  /**
   * Our own companion, as a node: every message starts or ends here, so it's
   * on the map and pinned to the top of the list whatever the filters.
   */
  @state() private _self: Contact | null = null;
  private _selfLoading = false;
  private async _loadSelf() {
    if (!this.hass || this._self || this._selfLoading) return;
    this._selfLoading = true;
    try {
      const c = await getDeviceConfig(this.hass, this.config?.entry_id);
      const key = String(c.pubkey ?? '').toLowerCase();
      const lat = Number(c.latitude), lon = Number(c.longitude);
      this._self = {
        public_key: key, pubkey_prefix: key.slice(0, 12), adv_name: c.name || 'Your companion', type: 1,
        adv_lat: Number.isFinite(lat) ? lat : 0, adv_lon: Number.isFinite(lon) ? lon : 0,
        added_to_node: false, last_advert: Date.now() / 1000, isSelf: true,
      } as unknown as Contact;
    } catch { /* no device info: nothing to pin */ } finally { this._selfLoading = false; }
  }
  private _isSelf(c: Contact | null | undefined): boolean {
    return !!c && !!this._self && String(c.public_key ?? '').toLowerCase() === String(this._self.public_key).toLowerCase();
  }
  /** The nodes given to the map: the shown ones (or all, in replay) plus our companion. */
  private _withSelf(nodes: Contact[]): Contact[] {
    if (!this._self || nodes.some((c) => this._isSelf(c))) return nodes;
    const m = this._withSelfMemo;
    if (m && m.nodes === nodes && m.self === this._self) return m.out;
    const out = [this._self, ...nodes];
    this._withSelfMemo = { nodes, self: this._self, out };
    return out;
  }
  private _withSelfMemo: { nodes: Contact[]; self: Contact; out: Contact[] } | null = null;

  /** Every node with a known position, ignoring the toolbar's filters: replay places routes with these. */
  @state() private _replayNodes: Contact[] = [];
  private async _loadReplayNodes() {
    if (!this.hass) return;
    try {
      const all: Contact[] = [];
      for (;;) {
        const r = await getContactsPaginated(this.hass, 'all', { limit: MAP_PAGE_SIZE, offset: all.length, entryId: this.config?.entry_id });
        all.push(...r.contacts);
        if (!r.contacts.length || all.length >= r.total) break;
      }
      this._replayNodes = all.filter(hasPosition);
    } catch { /* fall back to the filtered map nodes */ }
  }

  /** Routes are loaded from this time on (epoch seconds; 0 = everything). */
  private _routesSince = Infinity;

  private _replayViewMemo: { base: ReplayView; live: boolean; out: ReplayView } | null = null;
  /** The replay settings for the map, with Live (the same object until either changes). */
  private _replayView(): ReplayView | null {
    if (!this._replay) return null;
    const m = this._replayViewMemo;
    if (m && m.base === this._replay && m.live === this._replayLive) return m.out;
    const out = { ...this._replay, live: this._replayLive };
    this._replayViewMemo = { base: this._replay, live: this._replayLive, out };
    return out;
  }

  private _shownMemo: { routes: Route[]; guessed: boolean; out: Route[] } | null = null;
  /** Routes as drawn: with "Include guessed hops" off, guessed hops become gaps. */
  private _shownRoutes(): Route[] {
    const m = this._shownMemo;
    if (m && m.routes === this._routes && m.guessed === this._guessed) return m.out;
    const out = this._guessed ? this._routes
      : this._routes.map((r) => (r.chain.some((h) => h?.guessed) ? { ...r, chain: r.chain.map((h) => (h?.guessed ? null : h)) } : r));
    this._shownMemo = { routes: this._routes, guessed: this._guessed, out };
    return out;
  }

  private _routesMemo: { routes: Route[]; heard: HeardWithin; out: Route[] } | null = null;
  /** Routes within the Heard period (the same array until inputs change). */
  private _heardRoutes(): Route[] {
    const m = this._routesMemo;
    const shown = this._shownRoutes();
    if (m && m.routes === shown && m.heard === this._heard) return m.out;
    const out = routesIn(shown, heardFromSecs(this._heard), Infinity);
    this._routesMemo = { routes: shown, heard: this._heard, out };
    return out;
  }

  private _relayMemo: { routes: Route[]; counts: Map<string, number>; first: Map<string, number>; last: Map<string, number> } | null = null;
  private _relayStats() {
    const routes = this._heardRoutes();
    if (this._relayMemo?.routes === routes) return this._relayMemo;
    const first = new Map<string, number>();
    const last = new Map<string, number>();
    for (const r of this._shownRoutes()) for (const h of r.chain) if (h) { if (!first.has(h.id)) first.set(h.id, r.t); last.set(h.id, r.t); }
    this._relayMemo = { routes, counts: relayCounts(routes), first, last };
    return this._relayMemo;
  }

  private _chatNamesMemo: { routes: Route[]; out: Map<string, string> } | null = null;
  /** Chat id → name (the same Map until the routes change, so the replay bar isn't redrawn needlessly). */
  private _chatNames(): Map<string, string> {
    if (this._chatNamesMemo?.routes === this._routes) return this._chatNamesMemo.out;
    const m = new Map<string, string>();
    for (const r of this._routes) {
      if (m.has(r.chat)) continue;
      const f = String(this.hass?.states[r.chat]?.attributes?.friendly_name ?? r.chat.split('.').pop());
      m.set(r.chat, f.replace(/ Messages$/, '').replace(/^MeshCore .*?\) /, ''));
    }
    this._chatNamesMemo = { routes: this._routes, out: m };
    return m;
  }

  private _toggleReplay() {
    this._replayOn = !this._replayOn;
    if (this._replayOn) {
      this._startReplayTimer();
      void this._loadReplayNodes();
      if (!this._layers.hops && !this._layers.heat) setMapLayers({ ...this._layers, heat: true });
    } else {
      this._replay = null;
      this._trail = [];
      this._replayLive = false;
      this._listLatest = false;
      clearInterval(this._replayTimer);
    }
  }

  private _onReplayTime(t: number) {
    const map = this.renderRoot.querySelector('meshcore-nodes-map') as (HTMLElement & { replayFrame?: (t: number) => void }) | null;
    map?.replayFrame?.(t);
    this._playT = t;
    const now = performance.now();
    if (now - this._trailAt > 400 && this._replay && !(this._listLatest && !this._replayLive)) {
      this._trailAt = now;
      this._refreshTrail();
    }
  }

  private _searchTimer?: ReturnType<typeof setTimeout>;

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }

    .nodes-layout {
      display: flex;
      flex-direction: column;
      height: 100%;
    }

    .nodes-header {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px;
      background: var(--card-background-color, #fff);
      border-bottom: 1px solid var(--divider-color, #e0e0e0);
      flex-shrink: 0;
    }

    /* ─── Level 1 filter buttons ────────────────────────────────────── */

    .l1-filters {
      display: flex;
      gap: 6px;
    }

    .l1-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 8px 14px;
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 20px;
      background: transparent;
      color: var(--secondary-text-color, #727272);
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: all 0.2s;
      border-left: 3px solid transparent;
    }

    .l1-btn:hover {
      background: rgba(0, 0, 0, 0.03);
      color: var(--primary-text-color);
    }

    /* Inactive left-edge accent — same alpha as the active border
       below, so the active/inactive transition doesn't visibly jump
       in saturation. */
    .l1-btn.added,
    .l1-btn.all         { border-left-color: rgba(3, 169, 244, 0.5); }
    .l1-btn.discovered  { border-left-color: rgba(76, 175, 80, 0.5); }

    /* Active state: translucent category background + saturated text,
       matching the per-card category-badge treatment so the filter
       reads as the same tag concept. Normalize border-left-width back
       to 1px so the filled active button isn't visibly chunkier on the
       left than the other three sides (the 3px accent only makes
       sense as an inactive-state visual cue). */
    .l1-btn.active {
      border-left-width: 1px;
    }
    .l1-btn.active.all,
    .l1-btn.active.added {
      background: rgba(3, 169, 244, 0.15);
      color: #0277bd;
      border-color: rgba(3, 169, 244, 0.5);
      border-left-color: rgba(3, 169, 244, 0.5);
    }
    .l1-btn.active.discovered {
      background: rgba(76, 175, 80, 0.15);
      color: #2e7d32;
      border-color: rgba(76, 175, 80, 0.5);
      border-left-color: rgba(76, 175, 80, 0.5);
    }

    .l1-count {
      font-size: 11px;
      opacity: 0.8;
    }

    /* ─── Level 2 filter buttons ────────────────────────────────────── */

    .l2-bar {
      display: flex;
      gap: 6px;
      align-items: center;
    }

    .l2-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 5px 10px;
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 14px;
      background: transparent;
      color: var(--secondary-text-color, #727272);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: all 0.2s;
    }

    .l2-btn:hover {
      background: rgba(0, 0, 0, 0.03);
      color: var(--primary-text-color);
    }

    /* Inactive L2 left-edge accent — same alpha as the active border
       below for a clean active/inactive transition. */
    .l2-btn.clients      { border-left: 2px solid rgba(76, 175, 80, 0.5); }
    .l2-btn.repeaters    { border-left: 2px solid rgba(255, 152, 0, 0.5); }
    .l2-btn.room_servers { border-left: 2px solid rgba(156, 39, 176, 0.5); }
    .l2-btn.sensors      { border-left: 2px solid rgba(96, 125, 139, 0.5); }

    /* When active, normalize the left edge back to 1px so the filled
       button doesn't have a chunkier left border than its other edges. */
    .l2-btn.active {
      border-left-width: 1px;
    }

    /* Active L2: same translucent treatment as L1 active and the
       per-card avatar/category-badge. */
    .l2-btn.active.clients {
      background: rgba(76, 175, 80, 0.15);
      color: #388e3c;
      border-color: rgba(76, 175, 80, 0.5);
    }
    .l2-btn.active.repeaters {
      background: rgba(255, 152, 0, 0.15);
      color: #f57c00;
      border-color: rgba(255, 152, 0, 0.5);
    }
    .l2-btn.active.room_servers {
      background: rgba(156, 39, 176, 0.15);
      color: #7b1fa2;
      border-color: rgba(156, 39, 176, 0.5);
    }
    .l2-btn.active.sensors {
      background: rgba(96, 125, 139, 0.15);
      color: #455a64;
      border-color: rgba(96, 125, 139, 0.5);
    }

    .l2-count {
      font-size: 10px;
      opacity: 0.8;
    }

    .l2-spacer {
      flex: 1;
    }

    /* ─── Search bar ────────────────────────────────────────────────── */

    .search-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      background: var(--primary-background-color, #fafafa);
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 8px;
      padding: 6px 10px;
    }

    .search-icon {
      flex-shrink: 0;
      color: var(--secondary-text-color, #727272);
      display: flex;
    }

    .search-bar input {
      flex: 1;
      border: none;
      background: transparent;
      font-size: 13px;
      color: var(--primary-text-color);
      outline: none;
    }

    .clear-search {
      border: none;
      background: none;
      cursor: pointer;
      color: var(--secondary-text-color, #727272);
      font-size: 16px;
      padding: 0 2px;
    }

    .header-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .header-actions .search-bar {
      min-width: 180px;
    }

    /* Wide screens: the filters sit inline. Phones: folded behind the Filters button. */
    .filters { display: contents; }
    .filters-btn { display: none; }
    @media (max-width: 600px) {
      .nodes-header { padding: 8px; }
      .header-actions .search-bar { min-width: 0; flex: 1 0 calc(100% - 110px) !important; }
      .filters-btn { display: inline-flex; align-items: center; }
      .filters { display: none; order: 1; flex: 1 0 100%; flex-wrap: wrap; gap: 8px; }
      .filters.open { display: flex; }
      .filters + * , .filters ~ * { order: 2; }
    }

    .more-wrap {
      position: relative;
    }

    .more-menu {
      position: absolute;
      right: 0;
      top: calc(100% + 4px);
      z-index: 1000;
      min-width: 220px;
      background: var(--card-background-color, #fff);
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 8px;
      padding: 4px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
    }

    .more-menu button {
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

    .stale-overlay {
      position: fixed;
      inset: 0;
      z-index: 1000;
      background: rgba(0, 0, 0, 0.5);
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .stale-card {
      background: var(--card-background-color, #fff);
      color: var(--primary-text-color);
      border-radius: 12px;
      padding: 16px 18px;
      width: min(420px, 94vw);
      max-height: 90vh;
      overflow-y: auto;
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
    }

    .stale-card h3 {
      margin: 0 0 12px;
      font-size: 17px;
    }

    .stale-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 14px;
    }

    .stale-row input {
      width: 80px;
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid var(--divider-color, #e0e0e0);
      background: var(--secondary-background-color, rgba(127, 127, 127, 0.08));
      color: var(--primary-text-color);
      font: inherit;
    }

    .stale-group {
      margin-top: 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 14px;
    }

    .stale-group label {
      display: flex;
      align-items: baseline;
      gap: 8px;
      cursor: pointer;
    }

    .stale-label {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--secondary-text-color);
    }

    .stale-help {
      font-size: 12px;
      color: var(--secondary-text-color);
    }

    .stale-preview {
      margin-top: 12px;
      padding: 8px 10px;
      border-radius: 8px;
      background: rgba(127, 127, 127, 0.1);
      font-size: 13px;
    }

    .stale-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 14px;
    }

    .types-menu label {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 7px 10px;
      font-size: 13px;
      color: var(--primary-text-color);
      cursor: pointer;
      border-radius: 6px;
    }

    .types-menu label:hover {
      background: rgba(127, 127, 127, 0.12);
    }

    .type-count {
      margin-left: auto;
      color: var(--secondary-text-color);
      font-size: 12px;
    }

    .types-btn {
      cursor: pointer;
      white-space: nowrap;
    }

    .more-menu button:hover {
      background: rgba(127, 127, 127, 0.12);
    }

    .sync-btn {
      padding: 6px 12px;
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 6px;
      background: transparent;
      color: var(--secondary-text-color, #727272);
      font-size: 12px;
      cursor: pointer;
      transition: all 0.15s;
    }
    .sync-btn:hover {
      background: var(--primary-color, #03a9f4);
      color: #fff;
      border-color: var(--primary-color, #03a9f4);
    }

    .sort-select {
      padding: 4px 8px; border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 4px; background: var(--card-background-color, #fff);
      color: var(--primary-text-color); font-size: 11px; cursor: pointer;
      box-sizing: border-box;
      height: 28px;
      min-height: 28px;
      line-height: normal;
      appearance: menulist;
      -webkit-appearance: menulist;
    }

    /* ─── Content area ──────────────────────────────────────────────── */

    .content-area {
      flex: 1;
      overflow-y: auto;
      overflow-x: hidden;
      padding: 12px;
      background: var(--primary-background-color, #fafafa);
    }

    .map-split {
      display: flex;
      flex: 1;
      min-height: 0;
      gap: 12px;
    }

    .map-list {
      width: 280px;
      flex-shrink: 0;
      overflow-y: auto;
      background: var(--card-background-color, #fff);
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 12px;
      padding: 4px;
    }

    /* With search: the box stays put and only the rows below it scroll. */
    .map-list.has-search { display: flex; flex-direction: column; overflow: hidden; }
    .map-list-rows { flex: 1; min-height: 0; overflow-y: auto; }

    @media (max-width: 870px) {
      .map-list, .map-list.has-search { display: none; }
    }

    .map-row {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      padding: 8px 10px;
      border: none;
      border-radius: 8px;
      background: none;
      color: var(--primary-text-color);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }

    .palettes { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 2px 8px 6px 32px; }
    .palettes button { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 4px 6px; border-radius: 6px;
      border: 1px solid transparent; background: none; color: var(--primary-text-color); font: inherit; font-size: 11px; cursor: pointer; }
    .palettes button.on { border-color: var(--primary-color, #03a9f4); }
    .palettes button:hover { background: rgba(127, 127, 127, 0.12); }
    .swatch { display: block; width: 100%; height: 8px; border-radius: 4px; }
    .layers-menu { position: fixed; right: auto; width: 280px; max-width: calc(100vw - 16px); box-sizing: border-box; }
    .types-menu label.sub { padding-left: 32px; font-size: 12px; }
    .guess-toggle {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      white-space: nowrap;
    }

    .rev-btn { min-width: 34px; cursor: pointer; }
    .replay-on { border-color: var(--primary-color, #03a9f4); color: var(--primary-color, #03a9f4); }
    meshcore-replay-bar.replay { margin-top: 8px; flex: none; }
    /* On a short screen the map keeps a usable size and the page scrolls, instead of the map spilling over the replay bar. */
    .content-area.map-view .map-split { min-height: 320px; }
    .trail-row { cursor: pointer; }
    .tb-grow { flex: 1; }
    .you { margin-left: 4px; padding: 0 6px; border-radius: 8px; font-size: 10.5px; font-weight: 500; vertical-align: 1px;
      background: rgba(3, 169, 244, 0.18); color: var(--primary-color, #03a9f4); }
    .self-dot { box-shadow: 0 0 0 2px var(--card-background-color), 0 0 0 3.5px #fff; }
    .slim-btn { display: inline-flex; align-items: center; gap: 5px; padding: 5px 10px; font-size: 12.5px; }
    .list-search { flex: none; display: flex; align-items: center; gap: 6px; margin: 0 0 6px; padding: 6px 8px;
      border: 1px solid var(--divider-color, #444); border-radius: 8px; background: var(--card-background-color); color: var(--secondary-text-color); }
    .list-search input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; color: var(--primary-text-color); font: inherit; font-size: 13px; }
    .list-search .clear-search { position: static; }
    /* Wide screens: in map view the search sits at the top of the node list instead of the toolbar. */
    @media (min-width: 871px) { .search-bar.in-list-on-wide { display: none; } }
    @media (max-width: 870px) { .list-search { display: none; } }
    .rp-menu { width: 250px; max-height: 320px; overflow: auto; }
    .rp-menu label { display: flex; gap: 8px; align-items: center; padding: 5px 12px; font-size: 13px; cursor: pointer; }
    .rp-menu label span { margin-left: auto; color: var(--secondary-text-color); font-size: 11px; }
    .rp-menu .h { padding: 2px 12px 6px; font-size: 12px; color: var(--secondary-text-color); }
    .rp-menu a { color: var(--primary-color, #03a9f4); cursor: pointer; }
    .rp-dates { width: auto; padding: 8px 12px; display: grid; gap: 8px; }
    .rp-dates label { display: grid; gap: 3px; padding: 0; font-size: 12px; color: var(--secondary-text-color); cursor: default; }
    .rp-dates input { padding: 5px 6px; border-radius: 8px; border: 1px solid var(--divider-color, #555); background: var(--card-background-color);
      color: var(--primary-text-color); font: inherit; font-size: 13px; color-scheme: light dark; }
    .list-mode { display: flex; align-items: center; gap: 4px; padding: 6px 8px; font-size: 12px; color: var(--secondary-text-color); }
    .list-mode button { padding: 3px 8px; border-radius: 6px; border: 1px solid var(--divider-color, #555); background: none; color: inherit; font: inherit; cursor: pointer; }
    .list-mode button.on { border-color: var(--primary-color, #03a9f4); color: var(--primary-color, #03a9f4); }
    .list-mode span { margin-left: auto; }

    .map-row:hover {
      background: rgba(127, 127, 127, 0.12);
    }

    .map-row.on {
      background: rgba(var(--rgb-primary-color, 3, 169, 244), 0.18);
      box-shadow: inset 3px 0 0 var(--primary-color, #03a9f4);
    }

    .map-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      flex-shrink: 0;
    }

    .map-row-text {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .map-row-name {
      font-size: 13px;
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .unv {
      display: inline-block;
      margin-left: 6px;
      padding: 0 6px;
      border-radius: 8px;
      font-size: 10px;
      font-weight: 600;
      line-height: 16px;
      vertical-align: middle;
      color: var(--warning-color, #ff9800);
      border: 1px solid var(--warning-color, #ff9800);
    }

    .map-row-meta {
      font-size: 12px;
      color: var(--secondary-text-color);
    }

    .map-wrap {
      position: relative;
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }

    .map-wrap > meshcore-nodes-map {
      flex: 1;
    }

    .map-card {
      position: absolute;
      left: 12px;
      bottom: 36px;
      z-index: 500;
      width: min(340px, calc(100% - 24px));
      /* As tall as the details need; only scrolls if the map is shorter. */
      max-height: calc(100% - 48px);
      border-radius: 12px;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
      overflow-y: auto;
    }

    @media (max-width: 870px) {
      .map-card {
        left: 8px;
        right: 8px;
        bottom: 8px;
        width: auto;
        max-height: 75%;
      }
    }

    .map-bar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px 6px 4px 0;
      background: var(--card-background-color, #1c1c1c);
      overflow: hidden;
    }

    .map-bar-main {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 10px;
      border: none;
      background: none;
      color: var(--primary-text-color);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }

    .map-bar-more {
      color: var(--primary-color, #03a9f4);
      font-size: 13px;
      white-space: nowrap;
    }

    .map-bar .map-card-close {
      font-size: 18px;
      padding: 8px;
    }

    .map-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .map-card-close {
      border: none;
      background: none;
      color: var(--secondary-text-color);
      cursor: pointer;
      font-size: 14px;
    }

    .map-card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 10px;
    }

    .content-area.map-view {
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
      overflow-y: auto;
    }

    .view-switch {
      display: inline-flex;
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 6px;
      overflow: hidden;
    }

    .view-switch button {
      padding: 6px 12px;
      border: none;
      background: transparent;
      color: var(--secondary-text-color, #727272);
      font: inherit;
      font-size: 12px;
      cursor: pointer;
    }

    .view-switch button.on {
      background: var(--primary-color, #03a9f4);
      color: #fff;
    }

    .view-btn {
      padding: 6px 12px;
      border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 6px;
      background: transparent;
      color: var(--secondary-text-color, #727272);
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    .view-btn:hover {
      background: var(--primary-color, #03a9f4);
      color: #fff;
      border-color: var(--primary-color, #03a9f4);
    }

    .content-area::-webkit-scrollbar { width: 6px; }
    .content-area::-webkit-scrollbar-track { background: transparent; }
    .content-area::-webkit-scrollbar-thumb {
      background: var(--scrollbar-thumb, var(--scrollbar-thumb-color, #c1c1c1));
      border-radius: 3px;
    }

    .nodes-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 8px;
    }

    .empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      height: 100%;
      color: var(--secondary-text-color, #727272);
      text-align: center;
    }
    .empty-icon { font-size: 48px; margin-bottom: 16px; opacity: 0.5; }
    .empty-text { font-size: 16px; margin-bottom: 8px; }
    .empty-subtext { font-size: 13px; opacity: 0.7; max-width: 300px; }

    .clear-btn {
      padding: 4px 10px; border: 1px solid rgba(219, 68, 55, 0.3);
      border-radius: 4px; background: transparent;
      color: var(--error-color, #db4437); font-size: 11px;
      font-weight: 500; cursor: pointer; transition: all 0.15s;
    }
    .clear-btn:hover {
      background: var(--error-color, #db4437); color: #fff;
      border-color: var(--error-color, #db4437);
    }

    .confirm-bar {
      display: flex; align-items: center; gap: 8px;
      padding: 8px 12px; background: rgba(219, 68, 55, 0.08);
      border: 1px solid rgba(219, 68, 55, 0.2); border-radius: 6px;
      margin-bottom: 12px; font-size: 12px;
    }
    .confirm-bar button {
      padding: 4px 10px; border: none; border-radius: 4px;
      font-size: 11px; font-weight: 600; cursor: pointer;
    }
    .confirm-bar .yes { background: var(--error-color, #db4437); color: #fff; }
    .confirm-bar .no { background: var(--divider-color, #e0e0e0); color: var(--primary-text-color); }

    .category-badge {
      font-size: 10px; font-weight: 500; padding: 2px 8px;
      border-radius: 10px; white-space: nowrap; flex-shrink: 0; align-self: center;
    }

    .load-more {
      display: flex; justify-content: center; padding: 12px;
    }
    .load-more button {
      padding: 8px 20px; border: 1px solid var(--divider-color, #e0e0e0);
      border-radius: 6px; background: transparent;
      color: var(--primary-text-color); font-size: 12px;
      cursor: pointer; transition: all 0.15s;
    }
    .load-more button:hover {
      background: var(--primary-color, #03a9f4); color: #fff;
      border-color: var(--primary-color, #03a9f4);
    }

    /* ─── Narrow overrides ──────────────────────────────────────────── */

    :host([narrow]) .l1-filters { gap: 4px; flex-wrap: wrap; }
    :host([narrow]) .l1-btn { font-size: 11px; padding: 5px 10px; }
    :host([narrow]) .l2-btn { font-size: 11px; padding: 5px 10px; }
    :host([narrow]) .nodes-grid { grid-template-columns: 1fr; }
  `;

  private _onUnverified = () => this.requestUpdate();

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener(UNVERIFIED_EVENT, this._onUnverified);
    if (this.hass) {
      void loadUnverified(this.hass, this.config?.entry_id);
      watchUnverified(this.hass, this.config?.entry_id);
    }
    window.addEventListener(DISPLAY_PREFS_EVENT, this._onPrefs);
    // Use matchMedia for reliable viewport-based narrow detection
    // 870px matches HA's own narrow threshold (companion app WebViews report wider CSS viewports)
    this._mediaQuery = window.matchMedia('(max-width: 870px)');
    this._viewportNarrow = this._mediaQuery.matches;
    this._mediaQuery.addEventListener('change', this._onMediaChange);
    this._loadCounts();
    this._loadPage(true);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener(UNVERIFIED_EVENT, this._onUnverified);
    window.removeEventListener(DISPLAY_PREFS_EVENT, this._onPrefs);
    clearInterval(this._replayTimer);
    this._mediaQuery?.removeEventListener('change', this._onMediaChange);
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = undefined;
    }
  }

  private _onMediaChange = (e: MediaQueryListEvent) => {
    this._viewportNarrow = e.matches;
  };

  private get _isNarrow(): boolean {
    return this.narrow || this._viewportNarrow;
  }

  willUpdate(changedProperties: Map<string, unknown>) {
    super.willUpdate?.(changedProperties);
    // A different node starts with the short bar on phones.
    const prev = changedProperties.get('_mapCard') as Contact | null | undefined;
    if (changedProperties.has('_mapCard') && prev?.public_key !== this._mapCard?.public_key) this._cardOpen = false;
  }

  updated(changedProperties: Map<string, unknown>) {
    keepMenusOnScreen(this.renderRoot);
    super.updated(changedProperties);
    if (this._view === 'map' && this._layers.hops) void this._loadHops();
    if (this._view === 'map' && (this._layers.heat || this._sortBy === 'relayed' || this._sortBy === 'found')) void this._loadRoutes();
    // A node picked on the map: bring its row into view in the list.
    if (changedProperties.has('_mapCard') && this._mapCard) {
      (this.renderRoot.querySelector('.map-row.on') as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
    }
    if (this.focusNode && this.focusNode !== this._focusedFor) {
      const node = this.focusNode;
      this._focusedFor = node;
      if (this._view !== 'map') this._setView('map');
      this._mapCard = node;
      // The map loads asynchronously; try a few times until it can centre.
      let tries = 0;
      const attempt = () => {
        const map = this.renderRoot.querySelector('meshcore-nodes-map') as (HTMLElement & { focusNode?: (n: Contact) => boolean }) | null;
        if (map?.focusNode?.(node) || ++tries > 10) return;
        setTimeout(attempt, 400);
      };
      setTimeout(attempt, 300);
    }
    // Sync the narrow attribute on the host so :host([narrow]) CSS selectors work
    if (this._isNarrow) {
      this.setAttribute('narrow', '');
    } else {
      this.removeAttribute('narrow');
    }
    // When the panel switches between upstream meshcore entries, the
    // panel rebuilds `config` (new entry_id). Reset the per-page filter
    // results and re-fetch counts + page so the displayed grid reflects
    // the new entry rather than stale data from the previous one.
    if (changedProperties.has('config')) {
      this._home = null;
      this._mapContacts = [];
      this._displayedContacts = [];
      this._totalCount = 0;
      this._loadCounts();
      this._loadPage(true);
    }
  }

  render() {
    return html`
      <div class="nodes-layout" @pointerdown=${(e: Event) => {
        const inside = (cls: string) => e.composedPath().some((n) => n instanceof HTMLElement && n.classList.contains(cls));
        if (this._moreOpen && !inside('more-wrap')) this._moreOpen = false;
        if (this._typesOpen && !inside('types-wrap')) this._typesOpen = false;
      }}>
        <div class="nodes-header">
          <!-- Search + actions row -->
          <div class="header-actions">
            ${this._replayOn ? nothing : html`<div class="search-bar ${this._view === 'map' ? 'in-list-on-wide' : ''}" style="flex: 1;">
              <span class="search-icon"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg></span>
              <input
                type="text"
                placeholder=${this._getSearchPlaceholder()}
                .value=${this._searchQuery}
                @input=${this._onSearchInput}>
              ${this._searchQuery
                ? html`<button class="clear-search" @click=${() => { this._searchQuery = ''; this._loadPage(true); }}>✕</button>`
                : nothing}
            </div>`}
            ${this._replayOn ? this._renderReplayToolbar() : html`
            <button class="sort-select filters-btn ${this._activeFilters() ? 'replay-on' : ''}" aria-expanded=${this._filtersOpen}
              @click=${() => { this._filtersOpen = !this._filtersOpen; }}>Filters${this._activeFilters() ? ` (${this._activeFilters()})` : ''} ${this._filtersOpen ? '▴' : '▾'}</button>
            <div class="filters ${this._filtersOpen ? 'open' : ''}">
            <select class="sort-select" aria-label="Which nodes"
              .value=${this._primaryFilter}
              @change=${(e: Event) => this._setPrimaryFilter((e.target as HTMLSelectElement).value as PrimaryCategory)}>
              <option value="all">All (${this._l1Counts.all})</option>
              <option value="added">★ Added (${this._l1Counts.added})</option>
              <option value="discovered">Discovered (${this._l1Counts.discovered})</option>
            </select>
            <div class="more-wrap types-wrap">
              <button class="sort-select types-btn" aria-haspopup="true" aria-expanded=${this._typesOpen}
                @click=${() => { this._typesOpen = !this._typesOpen; }}>
                ${this._types.length === 0 ? 'All types' : this._types.length === 1 ? TYPE_LABELS[this._types[0]] : `${this._types.length} types`} ▾
              </button>
              ${this._typesOpen ? html`
                <div class="more-menu types-menu" role="group" aria-label="Node types">
                  <label><input type="checkbox" .checked=${this._types.length === 0} @change=${() => this._toggleType('all')} /> All types</label>
                  ${(['clients', 'repeaters', 'room_servers', 'sensors'] as NodeType[]).map((t) => html`
                    <label><input type="checkbox" .checked=${this._types.includes(t)} @change=${() => this._toggleType(t)} />
                      ${TYPE_LABELS[t]} <span class="type-count">${this._typeCounts[t]}</span></label>`)}
                </div>` : nothing}
            </div>
            <select class="sort-select" aria-label="Sort by"
              .value=${this._sortBy}
              @change=${(e: Event) => {
                this._sortBy = (e.target as HTMLSelectElement).value as typeof this._sortBy;
                if (this._sortBy === 'relayed' || this._sortBy === 'found') void this._loadRoutes();
                this._loadPage(true);
              }}>
              <option value="last_heard">Sort: ${this._view === 'map' && this._sortRev ? 'longest since heard' : 'last heard'}</option>
              <option value="name">Sort: name ${this._view === 'map' && this._sortRev ? 'Z–A' : 'A–Z'}</option>
              <option value="prefix">Sort: key prefix</option>
              ${this._view === 'map' ? html`
                <option value="relayed">Sort: ${this._sortRev ? 'least' : 'most'} relayed</option>
                <option value="found">Sort: ${this._sortRev ? 'oldest' : 'newest'} seen</option>` : nothing}
            </select>
            ${this._view === 'map' ? html`<button class="sort-select rev-btn" title="Reverse order" aria-label="Reverse order" aria-pressed=${this._sortRev}
              @click=${() => { this._sortRev = !this._sortRev; }}>${this._sortRev ? '↑' : '↓'}</button>` : nothing}
            ${html`
              <select class="sort-select" aria-label="Heard within" .value=${this._heard}
                @change=${(e: Event) => setHeardWithin((e.target as HTMLSelectElement).value as HeardWithin)}>
                ${HEARD_OPTIONS.map(([v, l]) => html`<option value=${v}>Heard: ${l.toLowerCase()}</option>`)}
              </select>
              ${this._heard === 'custom' ? html`<input class="sort-select" type="date" aria-label="Heard since"
                .value=${heardSince()} max=${new Date().toISOString().slice(0, 10)}
                @change=${(e: Event) => setHeardSince((e.target as HTMLInputElement).value)} />` : nothing}
`}
            </div>
            <div class="more-wrap">
              <button class="sync-btn" aria-label="More actions" aria-haspopup="menu"
                @click=${() => { this._moreOpen = !this._moreOpen; }}>⋯</button>
              ${this._moreOpen
                ? html`
                    <div class="more-menu" role="menu">
                      <button role="menuitem" @click=${() => { this._moreOpen = false; this._syncAll(); }}>⟳ Sync contacts from radio</button>
                      <button role="menuitem" title="Remove discovered contacts older than the configured threshold"
                        @click=${() => { this._moreOpen = false; this._clearStaleContacts(); }}>Clear stale nodes</button>
                    </div>
                  `
                : nothing}
            </div>
            <div class="view-switch" role="radiogroup" aria-label="View">
              <button role="radio" aria-checked=${this._view === 'map'} class=${this._view === 'map' ? 'on' : ''}
                @click=${() => this._setView('map')}>Map</button>
              <button role="radio" aria-checked=${this._view === 'list'} class=${this._view === 'list' ? 'on' : ''}
                @click=${() => this._setView('list')}>List</button>
            </div>
            ${this._view === 'map' ? html`<span class="tb-grow"></span>
              <button class="sort-select slim-btn" title="Play back the routes of your stored messages"
                @click=${() => this._toggleReplay()}>${playIcon} Replay</button>` : nothing}
            `}
          </div>
        </div>

        <!-- Content area -->
        <div class="content-area ${this._view === 'map' ? 'map-view' : ''}">
          ${this._view === 'map' ? this._renderMap() : this._renderContactsContent()}
        </div>
      </div>

      ${this._renderClearStale()}

      <!-- Node detail dialog -->
      <meshcore-node-detail-dialog
        .hass=${this.hass}
        .node=${this._selectedNode}
        .pendingAction=${this._pendingAction}
        ?open=${this._nodeDetailDialogOpen}
        @node-detail-closed=${() => { this._nodeDetailDialogOpen = false; }}
        @node-message=${() => this._dispatchNodeAction('message')}
        @node-trace=${() => this._dispatchNodeAction('trace')}
        @node-add-contact=${() => this._dispatchNodeAction('add-contact')}
        @node-remove-contact=${() => this._dispatchNodeAction('remove-contact')}>
      </meshcore-node-detail-dialog>

    `;
  }

  // ─── Filter actions ───────────────────────────────────────────────

  private _setPrimaryFilter(category: PrimaryCategory) {
    if (this._primaryFilter === category) return;
    this._primaryFilter = category;
    this._displayedContacts = [];
    this._totalCount = 0;
    this._loadPage(true);
  }

  /** Tick or untick one type; "all" clears the selection. */
  private _toggleType(type: NodeType | 'all') {
    if (type === 'all') this._types = [];
    else if (this._types.includes(type)) this._types = this._types.filter((t) => t !== type);
    else this._types = [...this._types, type];
    // Every type ticked is the same as all of them.
    if (this._types.length === 4) this._types = [];
    this._displayedContacts = [];
    this._totalCount = 0;
    this._loadPage(true);
  }

  // ─── Search ───────────────────────────────────────────────────────

  private _onSearchInput(e: Event) {
    this._searchQuery = (e.target as HTMLInputElement).value;
    if (this._searchTimer) clearTimeout(this._searchTimer);
    this._searchTimer = setTimeout(() => this._loadPage(true), 300);
  }

  private _getSearchPlaceholder(): string {
    const cat = this._primaryFilter;
    const type = this._typeFilter ? TYPE_LABELS[this._typeFilter].toLowerCase() : 'nodes';
    if (cat === 'all') return `Search all ${type}...`;
    return `Search ${cat} ${type}...`;
  }

  // ─── Data loading ─────────────────────────────────────────────────

  private async _loadPage(reset = false) {
    if (!this.hass) return;
    this._loading = true;

    try {
      const offset = reset ? 0 : this._displayedContacts.length;
      const nodeTypes = this._typeParams();
      const search = this._searchQuery.trim() || undefined;

      const result = await getContactsPaginated(this.hass, this._primaryFilter, {
        nodeTypes,
        search,
        limit: PAGE_SIZE,
        offset,
        entryId: this.config?.entry_id,
        sortBy: this._serverSort,
      });

      if (reset) {
        this._displayedContacts = result.contacts;
      } else {
        this._displayedContacts = [...this._displayedContacts, ...result.contacts];
      }
      this._totalCount = result.total;
      this._typeCounts = result.counts;
      if (reset && this._view === 'map') void this._loadMapContacts();
    } catch (err) {
      console.error('Failed to load contacts:', err);
    } finally {
      this._loading = false;
    }
  }

  private async _loadCounts() {
    if (!this.hass) return;
    try {
      this._l1Counts = await getNodeCounts(this.hass, this.config?.entry_id);
    } catch (err) {
      console.error('Failed to load node counts:', err);
    }
  }

  // ─── Clear stale nodes ────────────────────────────────────────────

  @state() private _staleOpen = false;
  @state() private _staleDays = 30;
  @state() private _staleTypes: NodeType[] = ['clients', 'repeaters', 'room_servers', 'sensors'];
  @state() private _staleDiscovered = true;
  @state() private _staleManual = false;
  @state() private _stalePreview: { discovered: number; manual: number } | null = null;
  @state() private _staleBusy = false;
  private _staleTimer: ReturnType<typeof setTimeout> | null = null;

  private _clearStaleContacts() {
    this._staleOpen = true;
    this._staleBusy = false;
    this._previewStale();
  }

  private _staleOpts(dryRun: boolean) {
    return {
      days: this._staleDays,
      types: this._staleTypes.map((t) => NODE_TYPE_MAP[t]),
      discovered: this._staleDiscovered,
      manual: this._staleManual,
      dryRun,
    };
  }

  /** Count what would be removed (debounced while the options change). */
  private _previewStale() {
    if (this._staleTimer) clearTimeout(this._staleTimer);
    this._stalePreview = null;
    this._staleTimer = setTimeout(async () => {
      if (!this.hass || !this._staleValid()) return;
      this._stalePreview = await clearStaleNodes(this.hass, this._staleOpts(true), this.config?.entry_id);
    }, 250);
  }

  private _staleValid(): boolean {
    return this._staleDays >= 1 && this._staleTypes.length > 0 && (this._staleDiscovered || this._staleManual);
  }

  private _toggleStaleType(t: NodeType | 'all') {
    const all: NodeType[] = ['clients', 'repeaters', 'room_servers', 'sensors'];
    if (t === 'all') this._staleTypes = this._staleTypes.length === all.length ? [] : all;
    else this._staleTypes = this._staleTypes.includes(t) ? this._staleTypes.filter((x) => x !== t) : [...this._staleTypes, t];
    this._previewStale();
  }

  private async _runClearStale() {
    if (!this.hass || !this._staleValid() || this._staleBusy) return;
    this._staleBusy = true;
    const result = await clearStaleNodes(this.hass, this._staleOpts(false), this.config?.entry_id);
    this._staleBusy = false;
    this._staleOpen = false;
    if (result && result.discovered + result.manual > 0) {
      this._loadPage(true);
      this._loadCounts();
      this.dispatchEvent(new CustomEvent('contacts-changed', { bubbles: true, composed: true }));
    }
  }

  private _renderClearStale() {
    if (!this._staleOpen) return nothing;
    const all: NodeType[] = ['clients', 'repeaters', 'room_servers', 'sensors'];
    const p = this._stalePreview;
    const total = p ? p.discovered + p.manual : 0;
    return html`
      <div class="stale-overlay" @click=${() => { this._staleOpen = false; }}>
        <div class="stale-card" role="dialog" aria-modal="true" aria-label="Clear stale nodes"
          @click=${(e: Event) => e.stopPropagation()}>
          <h3>Clear stale nodes</h3>
          <label class="stale-row">Not heard for more than
            <input type="number" min="1" step="1" .value=${String(this._staleDays)}
              @input=${(e: Event) => { this._staleDays = Math.max(0, Math.floor(Number((e.target as HTMLInputElement).value) || 0)); this._previewStale(); }} />
            days</label>
          <div class="stale-group">
            <div class="stale-label">Types</div>
            <label><input type="checkbox" .checked=${this._staleTypes.length === all.length} @change=${() => this._toggleStaleType('all')} /> All</label>
            ${all.map((t) => html`<label><input type="checkbox" .checked=${this._staleTypes.includes(t)} @change=${() => this._toggleStaleType(t)} /> ${TYPE_LABELS[t]}</label>`)}
          </div>
          <div class="stale-group">
            <div class="stale-label">Which</div>
            <label><input type="checkbox" .checked=${this._staleDiscovered && this._staleManual}
              @change=${(e: Event) => { const on = (e.target as HTMLInputElement).checked; this._staleDiscovered = on; this._staleManual = on; this._previewStale(); }} /> All</label>
            <label><input type="checkbox" .checked=${this._staleDiscovered}
              @change=${(e: Event) => { this._staleDiscovered = (e.target as HTMLInputElement).checked; this._previewStale(); }} />
              Discovered <span class="stale-help">heard on the mesh, not added to your radio</span></label>
            <label><input type="checkbox" .checked=${this._staleManual}
              @change=${(e: Event) => { this._staleManual = (e.target as HTMLInputElement).checked; this._previewStale(); }} />
              Manually added <span class="stale-help">added by hand and never heard from; removed from your radio</span></label>
          </div>
          <div class="stale-help" style="margin-top:6px">"Heard" means when your radio last heard them, by its own clock. Contacts you added from the mesh are never removed.</div>
          <div class="stale-preview">
            ${!this._staleValid()
              ? 'Pick at least one type and one kind of node.'
              : p === null ? 'Counting…'
              : total === 0 ? 'Nothing to remove.'
              : `This removes ${p.discovered} discovered node${p.discovered === 1 ? '' : 's'}${this._staleManual ? ` and ${p.manual} manually added contact${p.manual === 1 ? '' : 's'}` : ''}. They come back if your radio hears them again.`}
          </div>
          <div class="stale-actions">
            <button class="sync-btn" @click=${() => { this._staleOpen = false; }}>Cancel</button>
            <button class="clear-btn" ?disabled=${!this._staleValid() || !p || total === 0 || this._staleBusy}
              @click=${this._runClearStale}>${this._staleBusy ? 'Removing…' : `Remove ${total || ''}`.trim()}</button>
          </div>
        </div>
      </div>`;
  }


  private _syncAll() {
    this._loadPage(true);
    this._loadCounts();
    this.dispatchEvent(new CustomEvent('contacts-changed', { bubbles: true, composed: true }));
  }

  // ─── Map view ─────────────────────────────────────────────────────

  private static _storedView(): 'list' | 'map' {
    try {
      return localStorage.getItem(VIEW_STORAGE_KEY) === 'list' ? 'list' : 'map';
    } catch {
      return 'map';
    }
  }

  private _setView(view: 'list' | 'map') {
    this._view = view;
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, view);
    } catch {
      // localStorage full or unavailable
    }
    if (view === 'map') void this._loadMapContacts();
  }

  /** Every node matching the current filters and search, a large page at a time. */
  private async _loadMapContacts() {
    if (!this.hass) return;
    const seq = ++this._mapLoadSeq;
    this._mapLoading = true;
    if (!this._home) {
      void loadOwnPosition(this.hass, this.config?.entry_id).then((pos) => { this._home = pos; });
    }
    void this._loadSelf();
    try {
      const nodeTypes = this._typeParams();
      const search = this._searchQuery.trim() || undefined;
      const all: Contact[] = [];
      for (;;) {
        const result = await getContactsPaginated(this.hass, this._primaryFilter, {
          nodeTypes,
          search,
          limit: MAP_PAGE_SIZE,
          offset: all.length,
          entryId: this.config?.entry_id,
          sortBy: this._serverSort,
        });
        if (seq !== this._mapLoadSeq) return;
        all.push(...result.contacts);
        if (result.contacts.length === 0 || all.length >= result.total) break;
      }
      this._mapContacts = all;
    } catch (err) {
      console.error('Failed to load contacts for the map:', err);
    } finally {
      if (seq === this._mapLoadSeq) this._mapLoading = false;
    }
  }

  /** Same order as the Sort menu (the server sorts the list view; the map's list is sorted here). */
  private _compare = (a: Contact, b: Contact): number => (this._sortRev && this._view === 'map' ? this._compareBase(b, a) : this._compareBase(a, b));

  private _compareBase = (a: Contact, b: Contact): number => {
    const id = (c: Contact) => String(c.public_key ?? '').toLowerCase().slice(0, 12);
    if (this._sortBy === 'relayed') {
      const n = this._relayStats().counts;
      return (n.get(id(b)) ?? 0) - (n.get(id(a)) ?? 0);
    }
    if (this._sortBy === 'found') {
      const f = this._relayStats().first;
      return (f.get(id(b)) ?? 0) - (f.get(id(a)) ?? 0);
    }
    // Ignore leading emoji and symbols, so "🍋Chillerton" sorts under C.
    const nameKey = (c: Contact) => { const n = (c.adv_name || '').trim(); return n.replace(/^[^\p{L}\p{N}]+/u, '') || n; };
    if (this._sortBy === 'name') return nameKey(a).localeCompare(nameKey(b), undefined, { sensitivity: 'base', numeric: true });
    if (this._sortBy === 'prefix') return (a.pubkey_prefix || '').localeCompare(b.pubkey_prefix || '');
    // As the server: adverts stamped over a day ahead count as unknown and go last.
    const horizon = Date.now() / 1000 + 86400;
    const heard = (c: Contact) => { const t = c.last_advert || 0; return t > 0 && t <= horizon ? t : 0; };
    return heard(b) - heard(a);
  };

  private _renderMap() {
    const q = this._searchQuery.trim().toLowerCase();
    const shown = this._heardMapContacts();
    const list = shown
      .filter((c) => !q || (c.adv_name || '').toLowerCase().includes(q) || (c.pubkey_prefix || '').toLowerCase().startsWith(q))
      .slice()
      .sort(this._compare)
      .slice(0, 300);
    const card = this._mapCard;
    const me = this._self && (!q || (this._self.adv_name || '').toLowerCase().includes(q) || 'you'.startsWith(q)) ? this._self : null;
    return html`
      <div class="map-split">
        ${this._replayOn ? this._renderTrailList() : html`<div class="map-list has-search">
          <div class="list-search">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
            <input type="text" placeholder="Search nodes…" aria-label="Search nodes" .value=${this._searchQuery} @input=${this._onSearchInput}>
            ${this._searchQuery ? html`<button class="clear-search" aria-label="Clear search" @click=${() => { this._searchQuery = ''; this._loadPage(true); }}>✕</button>` : nothing}
          </div>
          <div class="map-list-rows" role="list" aria-label="Nodes">
          ${me ? html`<button role="listitem" class="map-row self-row ${this._isSelf(card) ? 'on' : ''}"
              @click=${() => this._focusOnMap(me)}
              @mouseenter=${() => { this._hoverNode = me; }} @mouseleave=${() => { this._hoverNode = null; }}>
              <span class="map-dot self-dot" style="background:${TYPE_COLORS[1]}"></span>
              <span class="map-row-text">
                <span class="map-row-name">${me.adv_name} <span class="you">You</span></span>
                <span class="map-row-meta">Your companion${hasPosition(me) ? '' : ' · no location set'}</span>
              </span>
            </button>` : nothing}
          ${list.filter((c) => !this._isSelf(c)).map((c) => html`
            <button role="listitem" class="map-row ${card?.public_key === c.public_key ? 'on' : ''}"
              @click=${() => this._focusOnMap(c)}
              @mouseenter=${() => { this._hoverNode = c; }} @mouseleave=${() => { this._hoverNode = null; }}>
              <span class="map-dot" style="background:${TYPE_COLORS[c.type] ?? '#9e9e9e'}"></span>
              <span class="map-row-text">
                <span class="map-row-name">${c.added_to_node ? '★ ' : ''}${c.adv_name || c.pubkey_prefix}${c.added_to_node && unverifiedSince(c.public_key || c.pubkey_prefix) !== null ? html`<span class="unv">Unverified</span>` : nothing}</span>
                <span class="map-row-meta">${NODE_TYPE_NAMES[c.type] ?? 'Node'}${c.last_advert ? ` · ${agoShort(c.last_advert * 1000)}` : ''}${hasPosition(c) ? '' : ' · no location'}${this._relayLabel(c)}</span>
              </span>
            </button>`)}
          ${list.length === 0 ? html`<div class="map-row-meta" style="padding:12px">No nodes match</div>` : nothing}
          </div>
        </div>`}
        <div class="map-wrap">
          <meshcore-nodes-map
            .hass=${this.hass}
            .nodes=${this._withSelf(this._replayOn && this._replayNodes.length ? this._replayNodes : shown)}
            selfKey=${String(this._self?.public_key ?? '').toLowerCase()}
            .layers=${this._layers}
            ?guessed=${this._guessed}
            ?pulses=${this._layers.hops && this._pulses}
            ?travelStyle=${this._pulses}
            .home=${this._home}
            ?loading=${this._mapLoading}
            .selected=${card}
            .hovered=${this._hoverNode}
            .focusRoute=${this._replayOn ? (this._hoverRoute ?? this._pinRoute) : null}
            .hops=${this._replayOn ? null : this._shownHops()}
            .hopStats=${this._hopStats}
            .heatRoutes=${this._layers.heat && !this._replayOn ? this._heardRoutes() : null}
            .routes=${this._shownRoutes()}
            .replay=${this._replayOn ? this._replayView() : null}
            ?replayHeat=${this._layers.heat}
            ?hideNodes=${!this._layers.nodes}
            .heatPalette=${this._palette}
            ?replayHops=${this._layers.hops && !this._pulses}
            @node-selected=${(e: CustomEvent<{ node: Contact }>) => { this._mapCard = e.detail.node; }}>
          </meshcore-nodes-map>
          ${card ? this._renderMapCard(card) : nothing}
        </div>
      </div>
      ${this._replayOn ? html`<meshcore-replay-bar class="replay" .routes=${this._routes}
        @replay-ui=${() => this.requestUpdate()}
        @replay-range=${(e: CustomEvent<{ since: number }>) => void this._loadRoutes(false, e.detail.since)} .chatNames=${this._chatNames()}
        @replay-settings=${(e: CustomEvent<ReplaySettings>) => { this._replay = { ...e.detail }; }}
        @replay-time=${(e: CustomEvent<{ t: number }>) => this._onReplayTime(e.detail.t)}
        @replay-live=${(e: CustomEvent<{ live: boolean }>) => { this._replayLive = e.detail.live; this._refreshTrail(); }}></meshcore-replay-bar>` : nothing}
    `;
  }

  /** How many filters differ from the defaults, shown on the phone Filters button. */
  private _activeFilters(): number {
    return (this._primaryFilter !== 'all' ? 1 : 0) + (this._types.length ? 1 : 0) + (this._heard !== '0' ? 1 : 0);
  }



  /** " · 42 relayed" when the list is sorted by relays or the heatmap is on. */
  private _relayLabel(c: Contact) {
    if (this._sortBy !== 'relayed' && !this._layers.heat) return '';
    if (!this._routes.length) return '';
    const n = this._relayStats().counts.get(String(c.public_key ?? '').toLowerCase().slice(0, 12)) ?? 0;
    return n ? ` · ${n.toLocaleString()} relayed` : '';
  }

  /** In replay the toolbar holds only replay's own settings (from the bar) and Close. */
  private _renderReplayToolbar() {
    const bar = this.renderRoot?.querySelector('meshcore-replay-bar') as (HTMLElement & { settingsTemplate?: () => unknown }) | null;
    return html`${bar?.settingsTemplate?.() ?? nothing}
      <span class="tb-grow"></span>
      <button class="sort-select slim-btn replay-on" title="Close replay" @click=${() => this._toggleReplay()}>${stopIcon} Close</button>`;
  }

  private _renderTrailList() {
    const names = this._chatNames();
    const when = (t: number) => new Date(t * 1000).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    return html`<div class="map-list" role="list" aria-label="Messages heard in the trail">
      ${this._replayLive ? html`<div class="map-row-meta" style="padding:8px 10px">● Live · heard in the last ${trailText(this._replay?.trail ?? 0)} · ${this._trail.length.toLocaleString()}</div>`
        : html`<div class="list-mode" role="group" aria-label="List shows">
          <button aria-pressed=${!this._listLatest} class=${this._listLatest ? '' : 'on'}
            @click=${() => { this._listLatest = false; this._refreshTrail(); }}>At playhead</button>
          <button aria-pressed=${this._listLatest} class=${this._listLatest ? 'on' : ''}
            @click=${() => { this._listLatest = true; this._refreshTrail(); }}>Latest</button>
          <span>${this._trail.length.toLocaleString()}</span>
        </div>`}
      ${this._trail.map((r) => html`<div role="listitem" class="map-row trail-row ${this._pinRoute === r ? 'on' : ''}" tabindex="0"
        title="Show this message's route on the map (click to keep it shown)"
        @mouseenter=${() => { this._hoverRoute = r; }} @mouseleave=${() => { this._hoverRoute = null; }}
        @click=${() => { this._pinRoute = this._pinRoute === r ? null : r; }}
        @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this._pinRoute = this._pinRoute === r ? null : r; } }}>
        <span class="map-row-text">
          <span class="map-row-name">${r.sender || 'Unknown'} <span class="map-row-meta" style="display:inline">in ${names.get(r.chat) ?? r.chat}</span></span>
          <span class="map-row-meta">${when(r.t)} · ${r.hops} hop${r.hops === 1 ? '' : 's'}</span>
        </span></div>`)}
      ${this._trail.length ? nothing : html`<div class="map-row-meta" style="padding:12px">${this._replayLive || this._listLatest ? `Nothing heard in the last ${trailText(this._replay?.trail ?? 0)}.` : 'Nothing heard in this trail. Press play, or drag the timeline.'}</div>`}
    </div>`;
  }

  private _focusOnMap(c: Contact) {
    this._mapCard = c;
    const map = this.renderRoot.querySelector('meshcore-nodes-map') as (HTMLElement & { focusNode?: (n: Contact) => boolean }) | null;
    map?.focusNode?.(c);
  }

  private _mapCardAction(c: Contact, action: string) {
    this._selectedNode = c;
    this._dispatchNodeAction(action);
  }

  /** On a phone the full card covers the map: start with a one-line bar. */
  @state() private _cardOpen = false;

  /** "3 direct hops" for a node, when the map shows hops. */
  private _hopLine(c: Contact): string {
    const hops = this._shownHops();
    if (!hops) return '';
    const id = String(c.public_key ?? '').toLowerCase().slice(0, 12);
    const n = hops.filter((h) => h.a === id || h.b === id).length;
    return ` · ${n} direct hop${n === 1 ? '' : 's'}`;
  }

  private _renderMapCard(c: Contact) {
    if (this._isSelf(c)) {
      return html`<div class="map-card">
        <button class="map-card-close" aria-label="Close" @click=${() => { this._mapCard = null; }}>✕</button>
        <div class="map-row-name">${c.adv_name} <span class="you">You</span></div>
        <div class="map-row-meta">Your companion · ${String(c.public_key).slice(0, 12)}</div>
        <div class="map-row-meta">${hasPosition(c) ? `${c.adv_lat.toFixed(4)}, ${c.adv_lon.toFixed(4)}` : 'No location set. Set one on the Companion tab to place your radio on the map.'}</div>
        <button class="sort-select" style="margin-top:8px" @click=${() => this.dispatchEvent(new CustomEvent('meshcore-open-tab', { detail: { tab: 'radio' }, bubbles: true, composed: true }))}>Open Companion tab</button>
      </div>`;
    }
    if (this._isNarrow && !this._cardOpen) {
      return html`
        <div class="map-card map-bar">
          <button class="map-bar-main" @click=${() => { this._cardOpen = true; }} aria-label="Show details">
            <span class="map-dot" style="background:${TYPE_COLORS[c.type] ?? '#9e9e9e'}"></span>
            <span class="map-row-text">
              <span class="map-row-name">${c.adv_name || c.pubkey_prefix}</span>
              <span class="map-row-meta">${NODE_TYPE_NAMES[c.type] ?? 'Node'}${this._hopLine(c)}</span>
            </span>
            <span class="map-bar-more">Details ▴</span>
          </button>
          <button class="map-card-close" aria-label="Close" @click=${() => { this._mapCard = null; }}>✕</button>
        </div>`;
    }
    return html`
      <div class="map-card">
        <meshcore-node-detail-dialog
          inline open
          .hass=${this.hass}
          .node=${c}
          .pendingAction=${this._pendingAction}
          @node-detail-closed=${() => { this._mapCard = null; }}
          @node-message=${() => this._mapCardAction(c, 'message')}
          @node-trace=${() => this._mapCardAction(c, 'trace')}
          @node-add-contact=${() => this._mapCardAction(c, 'add-contact')}
          @node-remove-contact=${() => this._mapCardAction(c, 'remove-contact')}>
        </meshcore-node-detail-dialog>
      </div>
    `;
  }


  // ─── Contact cards rendering ──────────────────────────────────────

  private _renderContactsContent() {
    if (this._loading && this._displayedContacts.length === 0) {
      return html`
        <div class="empty-state">
          <div class="empty-text">Loading...</div>
        </div>
      `;
    }

    if (this._displayedContacts.length === 0) {
      return this._renderEmptyState();
    }

    // Order comes from the server (see get_contacts_paginated in coordinator.py).
    // Sorting is selected via the sort-select above; @change triggers _loadPage(true)
    // so the visible page always reflects the chosen sort across the entire
    // filtered dataset — not just the first page.
    return html`
      <div class="nodes-grid">
        ${this._displayedContacts.filter((c) => heardRecently((c as Contact).last_advert, this._heard)).map((c) => html`
          <div @click=${() => this._openNodeDetail(c)}>
            <meshcore-chat-contact-card .contact=${c as Contact}></meshcore-chat-contact-card>
          </div>
        `)}
      </div>
      ${this._displayedContacts.length < this._totalCount ? html`
        <div class="load-more">
          <button ?disabled=${this._loading} @click=${() => this._loadPage()}>
            ${this._loading ? 'Loading...' : `Load More (${this._displayedContacts.length} of ${this._totalCount})`}
          </button>
        </div>
      ` : nothing}
    `;
  }

  private _renderEmptyState() {
    const cat = this._primaryFilter;
    const type = this._typeFilter;

    let icon = html`<svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor" opacity="0.5"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>`;
    let text = 'No nodes found';
    let subtext = '';

    if (this._searchQuery) {
      text = 'No matching nodes';
      subtext = `No results for "${this._searchQuery}"`;
    } else if (cat === 'added') {
      text = 'No added contacts';
      subtext = type ? `No added ${TYPE_LABELS[type].toLowerCase()}` : 'Add discovered contacts to see them here';
    } else if (cat === 'discovered') {
      text = 'No discovered nodes';
      subtext = type ? `No discovered ${TYPE_LABELS[type].toLowerCase()}` : 'Nodes seen on the mesh will appear here';
    } else if (cat === 'all') {
      text = 'No nodes';
      subtext = 'No contacts or discovered nodes yet';
    }

    return html`
      <div class="empty-state">
        <div class="empty-icon">${icon}</div>
        <div class="empty-text">${text}</div>
        ${subtext ? html`<div class="empty-subtext">${subtext}</div>` : nothing}
      </div>
    `;
  }

  // ─── Node detail actions ──────────────────────────────────────────

  private _openNodeDetail(node: Contact) {
    this._selectedNode = node;
    this._nodeDetailDialogOpen = true;
  }

  private _dispatchNodeAction(action: string) {
    // Mark the in-flight mutation so the still-visible button can show
    // "Adding…" / "Removing…". The parent panel clears this in try/finally
    // after the WS call + coordinator refresh resolve.
    if (action === 'add-contact' || action === 'remove-contact') {
      this._pendingAction = action;
    }
    this.dispatchEvent(
      new CustomEvent('node-action', {
        detail: { action, node: this._selectedNode },
        bubbles: true,
        composed: true,
      })
    );
    // 'remove-contact' intentionally dropped: the dialog's own _close()
    // (called synchronously from _confirmAction_exec) already fires
    // 'node-detail-closed' which sets _nodeDetailDialogOpen = false.
    if (action === 'message' || action === 'delete') {
      this._nodeDetailDialogOpen = false;
    }
  }

  // ─── Public API for parent panel (called after WS mutation resolves) ─

  /**
   * Clear the pending-action flag. Called by the parent panel's finally
   * block regardless of whether the mutation succeeded or failed, so the
   * button never stays stuck in "Adding…" / "Removing…" state.
   */
  public clearPendingAction() {
    this._pendingAction = null;
  }

  /**
   * Re-fetch the paginated contact list + L1 counts, then re-resolve
   * _selectedNode from the fresh data so a still-open modal reflects
   * the mutation (e.g. Add Contact → Status field flips to "Added").
   */
  public async refreshAfterMutation(pubkey: string) {
    await Promise.all([this._loadPage(true), this._loadCounts()]);
    // Only matters for add-contact, where the modal stays open. Remove-
    // contact closes the modal synchronously via the dialog's _close().
    if (this._nodeDetailDialogOpen && this._selectedNode && pubkey) {
      const match = this._displayedContacts.find((c) => {
        if (c.public_key && c.public_key === pubkey) return true;
        if (c.pubkey_prefix && pubkey.startsWith(c.pubkey_prefix)) return true;
        return false;
      });
      if (match) {
        // Trigger re-render by replacing the reference
        this._selectedNode = { ...match };
      } else {
        // Contact fell outside current filter (e.g. user has "Discovered"
        // filter active and just added the contact). Close the modal.
        this._nodeDetailDialogOpen = false;
      }
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'meshcore-nodes-page': NodesPage;
  }
}
