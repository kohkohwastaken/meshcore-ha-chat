import { LitElement, html, css, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import type { Contact, HomeAssistant } from '../types';
import type { DirectHop, DirectHopStats } from '../api';
import { LIVE_HOP_SECS, glowAt, peakRelays, pulsesAt, relayCounts, routesIn, type Route } from '../utils/replay';
import {
  NO_MAP_NOTE, TYPE_COLORS, boundsOf, colourMarkers, contactEntityIndex, loadHaMap, useCountClusters, usePointTooltips,
  type HaMapElement,
} from '../utils/ha-map';
import { setHeatPalette, setMapLayers, setShowGuessedHops, setShowPulses, type MapLayers } from '../utils/display-prefs';
import { homeIcon, layersIcon } from '../utils/icons';

/**
 * Whether layers can be added. MapLibre's isStyleLoaded() also waits for every
 * source to finish loading, so it stays false while replay updates the heatmap
 * each frame; the style itself being loaded is what adding a layer needs.
 */
function styleReady(gl: unknown): boolean {
  const g = gl as { style?: { _loaded?: boolean }; isStyleLoaded?: () => boolean };
  return g.style?._loaded ?? !!g.isStyleLoaded?.();
}

/** At most this many hops are drawn, the most used first. */
const MAX_HOPS = 600;
/** Without direct map access, HA's own (much slower) paths are used for at most this many. */
const FALLBACK_HOPS = 120;
const HOP_SOURCE = 'meshcore-chat-hops';
const HOP_LAYER = 'meshcore-chat-hops';
const HOP_GUESS_LAYER = 'meshcore-chat-hops-guessed';
const HEAT_SOURCE = 'meshcore-chat-heat';
const HEAT_LAYER = 'meshcore-chat-heat';
const PULSE_SOURCE = 'meshcore-chat-pulses';
const PULSE_LINE_LAYER = 'meshcore-chat-pulse-tails';
const PULSE_DOT_LAYER = 'meshcore-chat-pulse-dots';

/** Classic five-colour heat: blue → cyan → green → yellow → red, see-through where quiet. */
/** Heatmap colour schemes: five colours from quiet to busiest. */
export const HEAT_PALETTES: Record<string, { name: string; colours: [string, string, string, string, string] }> = {
  classic: { name: 'Classic', colours: ['#0000ff', '#00ffff', '#00ff00', '#ffff00', '#ff0000'] },
  thermal: { name: 'Thermal', colours: ['#2a00ff', '#b000ff', '#ff0080', '#ff8000', '#ffff00'] },
  sunset: { name: 'Sunset', colours: ['#7a00ff', '#ff00c8', '#ff2020', '#ff9900', '#ffff33'] },
  aurora: { name: 'Aurora', colours: ['#0040ff', '#00c8ff', '#00ff80', '#c8ff00', '#ffffff'] },
  neon: { name: 'Neon', colours: ['#ff00ff', '#8000ff', '#00aaff', '#00ff66', '#ffff00'] },
  ocean: { name: 'Ocean', colours: ['#0000cc', '#0066ff', '#00ccff', '#00ffcc', '#ccff00'] },
};

const rgba = (hex: string, a: number) => `rgba(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)}, ${a})`;

/** The heatmap colour ramp for a scheme: transparent, then the five colours. */
export function heatColour(palette: string): unknown[] {
  const c = (HEAT_PALETTES[palette] ?? HEAT_PALETTES.classic).colours;
  return ['interpolate', ['linear'], ['heatmap-density'],
    0, rgba(c[0], 0), 0.08, rgba(c[0], 0.35), 0.25, c[1], 0.5, c[2], 0.75, c[3], 1, c[4]];
}

/** Replay settings the map draws with. */
export interface ReplayView { trail: number; speed: number; chats: Set<string> | null; from?: number; to?: number; live?: boolean }

type GeoJSON = { type: 'FeatureCollection'; features: unknown[] };
interface GlEvent { point: { x: number; y: number }; features?: Array<{ properties?: Record<string, unknown> }> }
/** The few MapLibre calls used for hop lines. */
interface GlMap {
  addSource(id: string, src: unknown): void;
  getSource(id: string): unknown;
  addLayer(layer: unknown, before?: string): void;
  getLayer(id: string): unknown;
  isStyleLoaded?(): boolean;
  getCanvas(): HTMLCanvasElement;
  project?(lnglat: [number, number]): { x: number; y: number };
  on(type: string, layerOrFn: unknown, fn?: unknown): void;
}

/**
 * Line colour for a hop: stronger the more it's used; amber when one end was
 * guessed. With the travelling style chosen, yellow like the travelling
 * messages (guessed ones paler; they're also dashed).
 */
export function hopColour(t: number, guessed: boolean, dim: boolean, on: boolean, travel = false): string {
  if (on) return travel ? '#ffffff' : '#03a9f4';
  if (dim) return 'rgba(150, 150, 150, 0.12)';
  const a = (0.3 + 0.6 * Math.max(0, Math.min(1, t))).toFixed(2);
  if (travel) return guessed ? `rgba(255, 245, 157, ${a})` : `rgba(255, 235, 59, ${a})`;
  return guessed ? `rgba(255, 167, 38, ${a})` : `rgba(100, 181, 246, ${a})`;
}

const GROUPS_STORAGE_KEY = 'meshcore-nodes-map-groups';
const TYPE_NAMES: Record<number, string> = { 1: 'Companion', 2: 'Repeater', 3: 'Room server', 4: 'Sensor' };

/** "now", "5m ago", "3h ago", "2d ago" from a Unix time in seconds. */
export function agoShort(secs: number, now = Date.now()): string {
  const m = Math.round((now / 1000 - secs) / 60);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}
const NODE_SOURCE = 'meshcore-chat-nodes';
const NODE_LAYER = 'meshcore-chat-nodes';
const FOCUS_SOURCE = 'meshcore-chat-focus';
const FOCUS_LINE = 'meshcore-chat-focus-line';
const FOCUS_DOTS = 'meshcore-chat-focus-dots';


function storedGroups(): boolean {
  try {
    return localStorage.getItem(GROUPS_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

interface Placed {
  node: Contact;
  lat: number;
  lon: number;
}

function position(node: Contact): Placed | null {
  const lat = Number(node.adv_lat);
  const lon = Number(node.adv_lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return null;
  if (Math.abs(lat) > 85 || Math.abs(lon) > 180) return null;
  return { node, lat, lon };
}

/**
 * Nodes with a known position on Home Assistant's own map (`ha-map`).
 * Each node is a contact entity, labelled with its 2-character key prefix
 * and bordered in its type's colour. Nearby nodes group into a numbered
 * circle (tap to zoom in), which can be turned off. A tap on a node fires
 * `node-selected` instead of opening Home Assistant's entity popup.
 */
@customElement('meshcore-nodes-map')
export class NodesMap extends LitElement {
  @property({ attribute: false }) nodes: Contact[] = [];
  @property({ attribute: false }) home: { lat: number; lon: number } | null = null;
  /** Our own radio's public key (lower case), drawn with a ring. */
  @property() selfKey = '';
  @property({ type: Boolean }) loading = false;
  /** Node to highlight (its card is open). */
  @property({ attribute: false }) selected: Contact | null = null;
  /** A node pointed at in the list: ringed like the selected one. */
  @property({ attribute: false }) hovered: Contact | null = null;
  /** A message pointed at or picked in the replay list: its route drawn on top. */
  @property({ attribute: false }) focusRoute: Route | null = null;
  /** Direct hops to draw as lines (null = none). */
  @property({ attribute: false }) hops: DirectHop[] | null = null;
  /** Heard routes for the heatmap (already limited to the Heard period), or null for no heatmap. */
  @property({ attribute: false }) heatRoutes: Route[] | null = null;
  /** All heard routes, for replay. */
  @property({ attribute: false }) routes: Route[] = [];
  /** Replay on: heat, hop lines and pulses follow `replayFrame(t)` instead. */
  @property({ attribute: false }) replay: ReplayView | null = null;
  /** In replay, whether the map shows heat and/or direct hops. */
  @property({ type: Boolean }) replayHeat = false;
  @property({ type: Boolean }) replayHops = false;
  /** Keep node positions (for hops, heat and pulses) but draw no dots or pins. */
  @property({ type: Boolean }) hideNodes = false;
  /** Heatmap colour scheme (a key of HEAT_PALETTES). */
  @property() heatPalette = 'classic';
  /** Which layers are on, for the layers panel (changes are saved as display preferences). */
  @property({ attribute: false }) layers: MapLayers = { nodes: true, hops: false, heat: false };
  @property({ type: Boolean }) guessed = true;
  /** Replay: draw messages travelling (moving dot and trail). */
  @property({ type: Boolean }) pulses = true;
  /** The hop style chosen in the layers panel (travelling rather than lines). */
  @property({ type: Boolean }) travelStyle = true;
  @state() private _layersOpen = false;
  @property({ attribute: false }) hopStats: DirectHopStats | null = null;
  /** Used for the entity lookup only, so state changes don't re-render the map. */
  @property({ attribute: false, hasChanged: (value: unknown, old: unknown) => !old && !!value }) hass?: HomeAssistant;

  /** Home Assistant's map is available: null while loading. */
  @state() private _available: boolean | null = null;
  /** Group nearby nodes into numbered circles; off shows every node. Remembered per browser. */
  @state() private _groups = storedGroups();
  /** Nodes as small dots in one map layer (fast) instead of Home Assistant's labelled pins. */
  private _dotsDrawn = false;
  private _ready = false;
  /** Fitted once to real nodes; later node changes (filters, adding a contact) keep the view. */
  private _fitted = false;
  /** Contact entity id → node, for taps on markers. */
  private _entityNodes = new Map<string, Contact>();
  /** Nodes drawn on the map (those with a position and a Home Assistant entity). */
  @state() private _shown = 0;

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
    }
    .bubble {
      position: absolute;
      z-index: 650;
      transform: translate(-50%, calc(-100% - 14px));
      filter: drop-shadow(0 3px 8px rgba(0, 0, 0, 0.45));
    }
    .bubble::after {
      content: '';
      position: absolute;
      left: 50%;
      bottom: -7px;
      transform: translateX(-50%);
      border: 7px solid transparent;
      border-bottom: 0;
      border-top-color: var(--card-background-color, #1c1c1c);
    }
    .bubble-main {
      display: flex;
      align-items: center;
      gap: 8px;
      max-width: 260px;
      padding: 7px 8px 7px 10px;
      border: none;
      border-radius: 10px;
      background: var(--card-background-color, #1c1c1c);
      color: var(--primary-text-color);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .bubble-main:hover .bubble-open { background: var(--primary-color, #03a9f4); color: #fff; }
    .bubble-dot { width: 10px; height: 10px; border-radius: 50%; flex: none; }
    .bubble-text { display: flex; flex-direction: column; min-width: 0; }
    .bubble-text b { font-weight: 500; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .bubble-text span { font-size: 11.5px; color: var(--secondary-text-color); white-space: nowrap; }
    .bubble-open {
      flex: none;
      width: 24px;
      height: 24px;
      border-radius: 50%;
      display: grid;
      place-items: center;
      font-size: 18px;
      line-height: 1;
      background: rgba(127, 127, 127, 0.2);
      color: var(--primary-color, #03a9f4);
      transition: background 0.15s;
    }
    .hop-tip {
      position: absolute;
      z-index: 600;
      max-width: 260px;
      padding: 5px 8px;
      border-radius: 6px;
      background: var(--card-background-color, #1c1c1c);
      color: var(--primary-text-color);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
      font-size: 12px;
      pointer-events: none;
    }
    .wrap {
      position: relative;
      flex: 1;
      min-height: 240px;
      border-radius: 12px;
      overflow: hidden;
      display: flex;
    }
    ha-map {
      flex: 1;
      display: block;
      height: 100%;
      /* Single nodes smaller than groups; read by ha-map. */
      --ha-marker-size: 30px;
    }
    .note {
      margin: auto;
      padding: 16px;
      color: var(--secondary-text-color);
      font-size: 13px;
      text-align: center;
    }
    .controls {
      position: absolute;
      top: 8px;
      right: 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .controls button {
      width: 34px;
      height: 34px;
      border-radius: 8px;
      border: 1px solid rgba(0, 0, 0, 0.25);
      background: rgba(255, 255, 255, 0.92);
      color: #222;
      font-size: 18px;
      line-height: 1;
      cursor: pointer;
    }
    .controls button.groups {
      font-size: 16px;
    }
    .controls button.layers.on,
    .controls button.groups.on {
      background: var(--primary-color, #03a9f4);
      color: #fff;
    }
    .layers-panel { position: absolute; top: 8px; right: 50px; z-index: 3; width: 250px; max-width: calc(100% - 66px); box-sizing: border-box;
      max-height: calc(100% - 16px); overflow: auto; padding: 6px; border-radius: 10px; background: var(--card-background-color, #fff);
      border: 1px solid var(--divider-color, #ddd); box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3); color: var(--primary-text-color); }
    .layers-panel h5 { margin: 2px 6px 4px; font-size: 12px; font-weight: 500; color: var(--secondary-text-color); }
    .layers-panel label { display: flex; align-items: center; gap: 8px; padding: 5px 6px; font-size: 13px; cursor: pointer; }
    .sub-note { padding: 0 8px 4px 56px; font-size: 11px; line-height: 1.35; color: var(--secondary-text-color); }
    .sub-h { padding: 6px 6px 0 30px; font-size: 11.5px; color: var(--secondary-text-color); }
    .layers-panel label.sub { padding-left: 30px; font-size: 12px; }
    .palettes { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 2px 6px 6px 30px; }
    .palettes button { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 4px 6px; border-radius: 6px;
      border: 1px solid transparent; background: none; color: var(--primary-text-color); font: inherit; font-size: 11px; cursor: pointer; }
    .palettes button.on { border-color: var(--primary-color, #03a9f4); }
    .palettes button:hover { background: rgba(127, 127, 127, 0.12); }
    .swatch { display: block; width: 100%; height: 8px; border-radius: 4px; }
    .legend {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      gap: 4px 12px;
      padding: 6px 4px 0;
      font-size: 12px;
      color: var(--secondary-text-color);
    }
    .dot {
      display: inline-block;
      width: 10px;
      height: 10px;
      border-radius: 50%;
      margin-right: 4px;
      vertical-align: -1px;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    if (this._available === null) void loadHaMap().then((ok) => { this._available = ok; });
  }

  updated(changed: Map<string, unknown>) {
    const map = this._map();
    if (!map) return;
    const first = !this._ready;
    if (first) {
      useCountClusters(map);
      usePointTooltips(map);
      map.autoFit = false;
      this._ready = true;
    }
    if (first || changed.has('_groups')) map.clusterMarkers = this._groups;
    if (first || changed.has('nodes') || changed.has('hideNodes') || changed.has('home')) this._drawNodes(map);
    if (changed.has('heatPalette')) {
      const gl = this._gl(map);
      try { if (gl?.getLayer(HEAT_LAYER)) (gl as unknown as { setPaintProperty: (l: string, k: string, v: unknown) => void }).setPaintProperty(HEAT_LAYER, 'heatmap-color', heatColour(this.heatPalette)); } catch { /* redrawn next time */ }
    }
    if (changed.has('hovered') && !changed.has('selected') && this._dotsDrawn) this._drawDots(map);
    if (changed.has('focusRoute') || (this.focusRoute && changed.has('nodes'))) this._drawFocus(map);
    if (changed.has('selected')) {
      // Opening a node (from the bubble or the list) replaces its bubble.
      if (this.selected) this._bubble = null;
      this._markSelected();
      if (this._dotsDrawn) this._drawDots(map);
    }
    if (!this.replay && (first || ['hops', 'nodes', 'home', 'selected', 'replay', 'travelStyle'].some((k) => changed.has(k)))) this._drawHops(map);
    if (!this.replay && (first || ['heatRoutes', 'nodes', 'replay'].some((k) => changed.has(k)))) this._drawHeat(map);
    if (changed.has('replay') || changed.has('replayHeat') || changed.has('replayHops') || changed.has('pulses') || changed.has('routes')) {
      this._peak = null;
      if (!this.replay) this._setPulses([]);
      else if (this._replayT !== null) this.replayFrame(this._replayT, true);
    }
  }

  /** Hops drawn last time (after limits and positions). */
  @state() private _hopsDrawn = 0;
  /** Hover/tap label for a hop line. */
  @state() private _tip: { x: number; y: number; text: string } | null = null;
  private _hopData: GeoJSON | null = null;
  private _glHooked = new WeakSet<object>();
  private _glWait = 0;
  private _glTimer?: number;

  /**
   * The MapLibre map inside HA's ha-map, when it uses one. ha-map's own paths
   * make two sources and several layers per line, which gets very slow with
   * hundreds of hops, so hops are drawn as one layer straight on the map.
   */
  private _gl(map: HaMapElement): GlMap | null {
    const gl = (map as unknown as { _engine?: { _map?: GlMap } })._engine?._map;
    return gl && typeof gl.addSource === 'function' && typeof gl.getSource === 'function' ? gl : null;
  }

  /** Lines between nodes heard passing messages straight to each other. */
  private _drawHops(map: HaMapElement) {
    const where = new Map<string, { lat: number; lon: number; name: string }>();
    for (const p of this._placed()) {
      const id = String(p.node.public_key ?? '').toLowerCase().slice(0, 12);
      if (id) where.set(id, { lat: p.lat, lon: p.lon, name: p.node.adv_name || id });
    }
    if (this.home) where.set('self', { ...this.home, name: 'Your radio' });
    const sel = String(this.selected?.public_key ?? '').toLowerCase().slice(0, 12);
    const drawable = (this.hops ?? []).filter((h) => where.has(h.a) && where.has(h.b)).slice(0, MAX_HOPS);
    const max = Math.max(1, ...drawable.map((h) => h.count));
    // Weakest first, so the busiest (and the selected node's) end up on top.
    const ordered = drawable.slice().reverse().sort((x, y) => Number(x.a === sel || x.b === sel) - Number(y.a === sel || y.b === sel));
    const lines = ordered.map((h) => {
      const a = where.get(h.a)!;
      const b = where.get(h.b)!;
      const on = !!sel && (h.a === sel || h.b === sel);
      const guessed = h.guessed * 2 > h.count;
      const t = Math.log1p(h.count) / Math.log1p(max);
      return {
        a, b, guessed,
        colour: hopColour(t, guessed, !!sel && !on, on, this.travelStyle),
        width: (1 + 4 * t) + (on ? 1.5 : 0),
        tip: `${a.name} ⇄ ${b.name}: ${h.count} message${h.count === 1 ? '' : 's'} passed straight between them${guessed ? ' (one end guessed)' : ''}`,
      };
    });
    this._hopsDrawn = drawable.length;

    const gl = this._gl(map);
    const leaflet = !!(map as unknown as { _forceLeaflet?: boolean })._forceLeaflet;
    if (!gl && !leaflet && this.hops && this._glWait < 40) {
      // The MapLibre map starts a moment after ha-map: wait for it rather than using slow paths.
      this._glWait++;
      clearTimeout(this._glTimer);
    clearTimeout(this._dotTimer);
      this._glTimer = window.setTimeout(() => this._drawHops(map), 250);
      return;
    }
    if (!gl) {
      // Fallback (e.g. the Leaflet map): HA's own paths, kept few as each is costly.
      map.paths = lines.slice(-FALLBACK_HOPS).map((l) => ({
        points: [{ point: [l.a.lat, l.a.lon] as [number, number], tooltip: l.tip }, { point: [l.b.lat, l.b.lon] as [number, number], tooltip: l.tip }],
        color: l.colour,
      }));
      return;
    }
    if (map.paths?.length) map.paths = [];
    this._hopData = {
      type: 'FeatureCollection',
      features: lines.map((l) => ({
        type: 'Feature',
        properties: { c: l.colour, w: l.width, g: l.guessed ? 1 : 0, tip: l.tip },
        geometry: { type: 'LineString', coordinates: [[l.a.lon, l.a.lat], [l.b.lon, l.b.lat]] },
      })),
    };
    this._applyHops(gl);
    if (!this._glHooked.has(gl)) {
      this._glHooked.add(gl);
      // A theme or style change drops our layers: put them back.
      gl.on('styledata', () => this._applyHops(gl));
      for (const id of [HOP_LAYER, HOP_GUESS_LAYER]) {
        const show = (e: GlEvent) => {
          const f = e.features?.[0];
          this._tip = f ? { x: e.point.x, y: e.point.y, text: String(f.properties?.tip ?? '') } : null;
          gl.getCanvas().style.cursor = 'pointer';
        };
        gl.on('mousemove', id, show);
        gl.on('click', id, show);
        gl.on('mouseleave', id, () => { this._tip = null; gl.getCanvas().style.cursor = ''; });
      }
      gl.on('movestart', () => { this._tip = null; });
    }
  }

  // ── Heatmap and replay ──────────────────────────────────────────────

  private _heatData: GeoJSON | null = null;
  private _pulseData: GeoJSON | null = null;
  private _replayT: number | null = null;
  private _lastHopsAt = 0;
  private _peak: number | null = null;

  /** Heat from how often each node relayed in the Heard period (linear, like a classic heatmap). */
  private _drawHeat(map: HaMapElement) {
    const gl = this._gl(map);
    if (!gl) return;
    if (!this.heatRoutes) { this._setHeat(gl, null); return; }
    const counts = relayCounts(this.heatRoutes);
    const max = Math.max(1, ...counts.values());
    // In proportion to how many messages each node relayed, so a quiet repeater
    // stays cool next to a busy one.
    this._setHeat(gl, [...counts].map(([id, n]) => [id, n / max] as [string, number]));
  }

  private _setHeat(gl: GlMap, weights: Array<[string, number]> | null) {
    const features = (weights ?? []).flatMap(([id, w]) => {
      const p = this._posById.get(id);
      return p ? [{ type: 'Feature', properties: { w: Math.min(1, w) }, geometry: { type: 'Point', coordinates: p } }] : [];
    });
    this._heatData = { type: 'FeatureCollection', features };
    clearTimeout(this._heatRetry);
    try {
      const src = gl.getSource(HEAT_SOURCE) as { setData?: (d: unknown) => void } | undefined;
      if (src?.setData) src.setData(this._heatData);
      else if (styleReady(gl)) gl.addSource(HEAT_SOURCE, { type: 'geojson', data: this._heatData });
      else {
        // Map not ready yet: try again shortly (a newer call cancels this).
        this._heatRetry = window.setTimeout(() => this._setHeat(gl, weights), 200);
        return;
      }
      if (!gl.getLayer(HEAT_LAYER)) {
        const below = [HOP_LAYER, HOP_GUESS_LAYER, NODE_LAYER].find((id) => gl.getLayer(id));
        gl.addLayer({
          id: HEAT_LAYER, type: 'heatmap', source: HEAT_SOURCE,
          paint: {
            // Tuned on a real map to match the classic look.
            'heatmap-weight': ['get', 'w'],
            'heatmap-intensity': 0.7,
            // From county level in, the tuned soft blobs. Zoomed further out they shrink with
            // the map (halving per zoom level), so each covers the same ground and a whole
            // region's repeaters don't pile into one red disc.
            'heatmap-radius': ['interpolate', ['exponential', 2], ['zoom'], 0, 1, 3, 3, 5, 13, 7.5, 75, 11, 120],
            'heatmap-opacity': 0.8,
            'heatmap-color': heatColour(this.heatPalette),
          },
        }, below);
      }
    } catch {
      /* map rebuilding; drawn again on the next change */
    }
  }

  /** The busiest node in any trail-long stretch: a fixed scale so replay brightness doesn't jump. */
  /** What counts as fully lit in replay: 60% of the busiest trail-long window in the range on screen. */
  private _replayPeak(): number {
    if (this._peak !== null) return this._peak;
    const r = this.replay;
    if (!r || !this.routes.length) return 1;
    const from = r.from ?? this.routes[0].t;
    const to = r.to ?? this.routes[this.routes.length - 1].t;
    this._peak = Math.max(1, peakRelays(this.routes, from, to, r.trail, r.chats) * 0.6);
    return this._peak;
  }


  /** Draw the replay at time t: heat glowing as pulses reach each repeater, pulses, and recent hops. */
  replayFrame(t: number, force = false) {
    this._replayT = t;
    const r = this.replay;
    const map = this._map();
    const gl = map && this._gl(map);
    if (!r || !gl) return;
    const placed = (id: string) => this._posById.has(id);
    const travelling = routesIn(this.routes, t - r.trail, t + 40 * 0.35 * r.speed, r.chats);
    if (this.replayHeat) {
      const glow = glowAt(travelling, t, r.trail, r.speed, placed);
      const peak = this._replayPeak();
      // Same floor as the still heatmap, but faded in and out with the glow so nothing pops.
      this._setHeat(gl, [...glow].map(([id, g]) => [id, Math.min(1, g) * Math.max(0.3, Math.min(1, g / peak))]));
    } else this._setHeat(gl, null);
    if (!this.pulses) this._setPulses([]);
    else {
      // Routes on their way, plus the trail of those that arrived (live ones are played from when they came in).
      const back = r.trail + 41 * Math.max(0.35 * r.speed, LIVE_HOP_SECS) + 120;
      this._setPulses(pulsesAt(routesIn(this.routes, t - back, t + 41 * 0.35 * r.speed, r.chats), t, r.speed,
        (id) => this._posById.get(id) ?? null, { live: r.live, trail: r.trail }));
    }
    const now = performance.now();
    if (force || now - this._lastHopsAt > 250) {
      this._lastHopsAt = now;
      this._replayHops(gl, t);
    }
  }

  /** Hop lines used within the trail, fading with age. */
  private _replayHops(gl: GlMap, t: number) {
    const r = this.replay!;
    const lines = new Map<string, { a: [number, number]; b: [number, number]; n: number; last: number; g: number }>();
    if (this.replayHops) {
      for (const route of routesIn(this.routes, t - r.trail, t, r.chats)) {
        const pts = route.chain.filter((h): h is NonNullable<typeof h> => !!h && this._posById.has(h.id));
        for (let i = 0; i + 1 < pts.length; i++) {
          const x = pts[i];
          const y = pts[i + 1];
          if (x.id === y.id) continue;
          const k = x.id < y.id ? `${x.id}|${y.id}` : `${y.id}|${x.id}`;
          const v = lines.get(k) ?? { a: this._posById.get(x.id)!, b: this._posById.get(y.id)!, n: 0, last: 0, g: 0 };
          v.n++;
          v.last = Math.max(v.last, route.t);
          if (x.guessed || y.guessed) v.g++;
          lines.set(k, v);
        }
      }
    }
    const max = Math.max(1, ...[...lines.values()].map((v) => v.n));
    this._hopData = {
      type: 'FeatureCollection',
      features: [...lines.values()].map((v) => {
        const age = Math.min(1, (t - v.last) / r.trail);
        return {
          type: 'Feature',
          properties: { c: age < 0.1 ? '#e3f2fd' : '#64b5f6', w: 1 + 3 * Math.log1p(v.n) / Math.log1p(max), g: v.g * 2 > v.n ? 1 : 0, o: Math.max(0.08, 1 - age), tip: '' },
          geometry: { type: 'LineString', coordinates: [v.a, v.b] },
        };
      }),
    };
    this._applyHops(gl);
  }

  private _setPulses(pulses: ReturnType<typeof pulsesAt>) {
    const map = this._map();
    const gl = map && this._gl(map);
    if (!gl) return;
    this._pulseData = {
      type: 'FeatureCollection',
      features: pulses.flatMap((p) => [
        { type: 'Feature', properties: { f: p.fade, w: p.trail ? 1.5 : 2.5 }, geometry: { type: 'LineString', coordinates: p.tail } },
        ...(p.at ? [{ type: 'Feature', properties: { f: p.fade }, geometry: { type: 'Point', coordinates: p.at } }] : []),
      ]),
    };
    try {
      const src = gl.getSource(PULSE_SOURCE) as { setData?: (d: unknown) => void } | undefined;
      if (src?.setData) src.setData(this._pulseData);
      else if (styleReady(gl)) gl.addSource(PULSE_SOURCE, { type: 'geojson', data: this._pulseData });
      else return;
      if (!gl.getLayer(PULSE_LINE_LAYER)) {
        gl.addLayer({ id: PULSE_LINE_LAYER, type: 'line', source: PULSE_SOURCE, filter: ['==', ['geometry-type'], 'LineString'],
          layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffeb3b', 'line-width': ['coalesce', ['get', 'w'], 2.5], 'line-opacity': ['*', 0.8, ['get', 'f']] } });
      }
      if (!gl.getLayer(PULSE_DOT_LAYER)) {
        gl.addLayer({ id: PULSE_DOT_LAYER, type: 'circle', source: PULSE_SOURCE, filter: ['==', ['geometry-type'], 'Point'],
          paint: { 'circle-radius': 5, 'circle-color': '#ffeb3b', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2,
            'circle-opacity': ['get', 'f'], 'circle-stroke-opacity': ['get', 'f'] } });
      }
    } catch {
      /* map rebuilding */
    }
  }

  private _applyHops(gl: GlMap) {
    const data = this._hopData ?? { type: 'FeatureCollection', features: [] };
    try {
      const src = gl.getSource(HOP_SOURCE) as { setData?: (d: unknown) => void } | undefined;
      if (src?.setData) src.setData(data);
      else {
        if (!styleReady(gl)) return;
        gl.addSource(HOP_SOURCE, { type: 'geojson', data });
      }
      const below = gl.getLayer(NODE_LAYER) ? NODE_LAYER : undefined;
      if (!gl.getLayer(HOP_LAYER)) {
        gl.addLayer({ id: HOP_LAYER, type: 'line', source: HOP_SOURCE, filter: ['==', ['get', 'g'], 0],
          layout: { 'line-cap': 'round' }, paint: { 'line-color': ['get', 'c'], 'line-width': ['get', 'w'], 'line-opacity': ['coalesce', ['get', 'o'], 1] } }, below);
      }
      if (!gl.getLayer(HOP_GUESS_LAYER)) {
        gl.addLayer({ id: HOP_GUESS_LAYER, type: 'line', source: HOP_SOURCE, filter: ['==', ['get', 'g'], 1],
          paint: { 'line-color': ['get', 'c'], 'line-width': ['get', 'w'], 'line-dasharray': [2, 2], 'line-opacity': ['coalesce', ['get', 'o'], 1] } }, below);
      }
    } catch {
      /* the map is being rebuilt; the next styledata event retries */
    }
  }

  private _afterMoveTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * The map can redraw its markers as it pans and zooms (groups split and
   * merge), which drops the selected ring; put it back once movement stops.
   */
  private _onMapMoved = () => {
    if (!this.selected) return;
    if (this._afterMoveTimer) clearTimeout(this._afterMoveTimer);
    this._afterMoveTimer = setTimeout(() => this._markSelected(), 400);
  };

  disconnectedCallback() {
    super.disconnectedCallback();
    clearTimeout(this._glTimer);
    if (this._afterMoveTimer) clearTimeout(this._afterMoveTimer);
    this._afterMoveTimer = null;
  }

  /** The selected node's marker: bigger, with a white ring, on top. */
  private _markSelected() {
    const map = this._map();
    const markers = map?._entityMarkers;
    if (!markers) return;
    const key = String(this.selected?.public_key ?? '').toLowerCase();
    for (const [entityId, el] of markers) {
      const node = this._entityNodes.get(entityId);
      const on = !!key && String(node?.public_key ?? '').toLowerCase() === key;
      if (!on && !el.classList.contains('mc-selected')) continue;
      el.classList.toggle('mc-selected', on);
      // ha-map positions each marker with `transform` on this element, so
      // don't change its size or transform; mark it with a ring and glow.
      el.style.boxShadow = on ? '0 0 0 4px #fff, 0 0 14px 6px rgba(255, 255, 255, 0.85)' : '';
      el.style.borderRadius = on ? '50%' : '';
      // Only touch z-index on the selected marker; restore it afterwards.
      if (on && el.dataset.mcZ === undefined) {
        el.dataset.mcZ = el.style.zIndex;
        el.style.zIndex = '10000';
      } else if (!on && el.dataset.mcZ !== undefined) {
        el.style.zIndex = el.dataset.mcZ;
        delete el.dataset.mcZ;
      }
      el.style.transition = 'box-shadow 0.15s';
    }
  }

  private _map(): HaMapElement | null {
    return this.renderRoot.querySelector('ha-map') as HaMapElement | null;
  }

  private _placed(): Placed[] {
    return this.nodes.map(position).filter((p): p is Placed => p !== null);
  }

  /** Node id (key prefix) → [lon, lat] for every placed node. */
  private _posById = new Map<string, [number, number]>();

  private _drawNodes(map: HaMapElement) {
    this._posById = new Map(this._placed().map((p) => [String(p.node.public_key ?? '').toLowerCase().slice(0, 12), [p.lon, p.lat] as [number, number]]));
    // Our own messages start at our radio.
    if (this.home) this._posById.set('self', [this.home.lon, this.home.lat]);
    if (this.hideNodes) {
      map.entities = [];
      this._entityNodes = new Map();
      this._bubble = null;
      if (this._gl(map)) this._drawDots(map);
      this._shown = 0;
      this._fitOnce();
      return;
    }
    if (!(map as unknown as { _forceLeaflet?: boolean })._forceLeaflet) {
      if (this._gl(map)) {
        map.entities = [];
        this._entityNodes = new Map();
        this._drawDots(map);
        this._fitOnce();
        return;
      }
      // The map engine starts a moment after ha-map: try again shortly.
      if (this._dotWait < 40) {
        this._dotWait++;
        clearTimeout(this._dotTimer);
        this._dotTimer = window.setTimeout(() => this._drawNodes(map), 250);
        return;
      }
    }
    this._clearDots(map);
    const index = contactEntityIndex(this.hass);
    const colours = new Map<string, string>();
    this._entityNodes = new Map();
    const entities: Array<string | Record<string, unknown>> = [];
    for (const p of this._placed()) {
      const key = String(p.node.public_key ?? '').toLowerCase();
      const entityId = index.get(key);
      if (!entityId) continue;
      this._entityNodes.set(entityId, p.node);
      colours.set(entityId, TYPE_COLORS[p.node.type] ?? '#9e9e9e');
      // The 2-character key prefix (first byte), as repeaters appear in message routes.
      entities.push({ entity_id: entityId, label_mode: 'name', name: key.slice(0, 2) });
    }
    map.entities = entities;
    this._shown = this._entityNodes.size;
    void colourMarkers(map, (id) => colours.get(id)).then(() => this._markSelected());
    this._fitOnce();
  }

  private _fitOnce() {
    if (!this._fitted && this._placed().length > 0) {
      this._fitted = true;
      this._fit();
    }
  }

  private _dotTimer?: number;
  private _dotData: GeoJSON | null = null;
  private _dotRetry = 0;
  private _heatRetry = 0;
  private _dotByKey = new Map<string, Contact>();

  /** The focused message's route: a bright line through its placed hops, ringed ends. */
  private _drawFocus(map: HaMapElement) {
    const gl = this._gl(map);
    if (!gl) return;
    const r = this.focusRoute;
    const pts = (r?.chain ?? []).flatMap((h) => { const p = h && this._posById.get(h.id); return p ? [p] : []; });
    const data = { type: 'FeatureCollection', features: [
      ...(pts.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts } }] : []),
      ...pts.map((p, i) => ({ type: 'Feature', properties: { end: i === 0 || i === pts.length - 1 ? 1 : 0 }, geometry: { type: 'Point', coordinates: p } })),
    ] };
    try {
      const src = gl.getSource(FOCUS_SOURCE) as { setData?: (d: unknown) => void } | undefined;
      if (src?.setData) { src.setData(data); return; }
      if (!pts.length) return;
      if (!styleReady(gl)) { setTimeout(() => this._drawFocus(map), 200); return; }
      gl.addSource(FOCUS_SOURCE, { type: 'geojson', data });
      const below = gl.getLayer(NODE_LAYER) ? NODE_LAYER : undefined;
      gl.addLayer({ id: FOCUS_LINE, type: 'line', source: FOCUS_SOURCE, filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 3, 'line-opacity': 0.9 } }, below);
      gl.addLayer({ id: FOCUS_DOTS, type: 'circle', source: FOCUS_SOURCE, filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': ['case', ['==', ['get', 'end'], 1], 7, 4], 'circle-color': 'rgba(0,0,0,0)',
          'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 } }, below);
    } catch { /* style reloading; drawn again on the next change */ }
  }

  /** Every placed node as a coloured dot; the selected one bigger with a white ring. */
  private _drawDots(map: HaMapElement) {
    const gl = this._gl(map);
    if (!gl) return;
    const on = new Set([this._bubble ?? this.selected, this.hovered].map((n) => String(n?.public_key ?? '').toLowerCase()).filter(Boolean));
    this._dotByKey = new Map();
    const features = (this.hideNodes ? [] : this._placed()).map((p) => {
      const key = String(p.node.public_key ?? '').toLowerCase();
      this._dotByKey.set(key, p.node);
      return {
        type: 'Feature',
        properties: { k: key, c: TYPE_COLORS[p.node.type] ?? '#9e9e9e', s: on.has(key) ? 1 : 0, m: key && key === this.selfKey ? 1 : 0,
          tip: key && key === this.selfKey ? `${p.node.adv_name || 'Your radio'} · you` : `${p.node.adv_name || key.slice(0, 12)} · ${key.slice(0, 2)}` },
        geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
      };
    });
    // The selected dot last, so it's drawn on top.
    features.sort((a, b) => a.properties.s * 2 + a.properties.m - (b.properties.s * 2 + b.properties.m));
    this._dotData = { type: 'FeatureCollection', features };
    this._shown = features.length;
    this._dotsDrawn = true;
    this._applyDots(gl);
    if (!this._dotHooked.has(gl)) {
      this._dotHooked.add(gl);
      gl.on('styledata', () => { if (this._dotsDrawn) this._applyDots(gl); });
      gl.on('click', NODE_LAYER, (e: GlEvent) => {
        const k = String(e.features?.[0]?.properties?.k ?? '');
        const node = this._dotByKey.get(k);
        if (!node) return;
        this._bubbleDotClick = true;
        this._bubble = node;
        this._placeBubble(gl);
        this._drawDots(map);
      });
      // A tap on empty map closes the bubble.
      gl.on('click', () => {
        if (this._bubbleDotClick) { this._bubbleDotClick = false; return; }
        if (this._bubble) { this._bubble = null; this._drawDots(map); }
      });
      gl.on('move', () => this._placeBubble(gl));
      gl.on('mousemove', NODE_LAYER, (e: GlEvent) => {
        const f = e.features?.[0];
        this._tip = f ? { x: e.point.x, y: e.point.y, text: String(f.properties?.tip ?? '') } : null;
        gl.getCanvas().style.cursor = 'pointer';
      });
      gl.on('mouseleave', NODE_LAYER, () => { this._tip = null; gl.getCanvas().style.cursor = ''; });
    }
  }
  /** The node whose name bubble is showing over the map (dots mode). */
  @state() private _bubble: Contact | null = null;
  @state() private _bubbleAt: { x: number; y: number } | null = null;
  private _bubbleDotClick = false;

  private _placeBubble(gl: GlMap) {
    const p = this._bubble && position(this._bubble);
    if (!p || !gl.project) { this._bubbleAt = null; return; }
    const pt = gl.project([p.lon, p.lat]);
    this._bubbleAt = { x: pt.x, y: pt.y };
  }

  private _openBubble() {
    const node = this._bubble;
    if (!node) return;
    this._bubble = null;
    this.dispatchEvent(new CustomEvent('node-selected', { detail: { node }, bubbles: true, composed: true }));
  }

  private _renderBubble() {
    const n = this._bubble;
    const at = this._bubbleAt;
    if (!n || !at) return nothing;
    const key = String(n.public_key ?? '').toLowerCase();
    const heard = n.last_advert ? agoShort(n.last_advert) : '';
    return html`<div class="bubble" style="left:${at.x}px;top:${at.y}px" @click=${(e: Event) => e.stopPropagation()}>
      <button class="bubble-main" @click=${() => this._openBubble()} title="Open details" aria-label="Open details for ${n.adv_name || key.slice(0, 12)}">
        <span class="bubble-dot" style="background:${TYPE_COLORS[n.type] ?? '#9e9e9e'}"></span>
        <span class="bubble-text"><b>${n.adv_name || key.slice(0, 12)}</b>
          <span>${TYPE_NAMES[n.type] ?? 'Node'} · ${key.slice(0, 2)}${heard ? ` · ${heard}` : ''}</span></span>
        <span class="bubble-open" aria-hidden="true">›</span>
      </button>
    </div>`;
  }

  /** Maps the dot handlers are attached to (a new map gets them again). */
  private _dotHooked = new WeakSet<object>();
  private _dotWait = 0;

  private _applyDots(gl: GlMap) {
    const data = this._dotData ?? { type: 'FeatureCollection', features: [] };
    try {
      const src = gl.getSource(NODE_SOURCE) as { setData?: (d: unknown) => void } | undefined;
      if (src?.setData) src.setData(data);
      else {
        if (!styleReady(gl)) {
          // Not ready yet, and its ready event may already have passed: try again shortly.
          clearTimeout(this._dotRetry);
          this._dotRetry = window.setTimeout(() => { if (this._dotsDrawn) this._applyDots(gl); }, 200);
          return;
        }
        gl.addSource(NODE_SOURCE, { type: 'geojson', data });
      }
      if (!gl.getLayer(NODE_LAYER)) {
        gl.addLayer({
          id: NODE_LAYER, type: 'circle', source: NODE_SOURCE,
          paint: {
            'circle-color': ['get', 'c'],
            // Selected dots are largest; our own radio has a white ring so it stands out.
            'circle-radius': ['interpolate', ['linear'], ['zoom'],
              6, ['case', ['==', ['get', 's'], 1], 7, ['==', ['get', 'm'], 1], 6, 3.5],
              12, ['case', ['==', ['get', 's'], 1], 10, ['==', ['get', 'm'], 1], 9, 6]],
            'circle-stroke-color': ['case', ['any', ['==', ['get', 's'], 1], ['==', ['get', 'm'], 1]], '#ffffff', 'rgba(0, 0, 0, 0.7)'],
            'circle-stroke-width': ['case', ['==', ['get', 's'], 1], 3, ['==', ['get', 'm'], 1], 2.5, 1],
          },
        });
      }
    } catch {
      /* the map is being rebuilt; the next styledata event retries */
    }
  }

  private _clearDots(map: HaMapElement) {
    if (!this._dotsDrawn) return;
    this._dotsDrawn = false;
    this._dotData = null;
    const gl = this._gl(map);
    if (gl) this._applyDots(gl);
  }



  /**
   * Fit the bulk of the nodes and home: a few far away ones (another
   * country, a wrong position) would otherwise zoom out to a continent.
   */
  private _fit() {
    let pts = this._placed().map((p) => ({ lat: p.lat, lon: p.lon }));
    if (pts.length >= 20) {
      const q = (vals: number[], f: number) => vals.slice().sort((a, b) => a - b)[Math.floor(f * (vals.length - 1))];
      const lats = pts.map((p) => p.lat);
      const lons = pts.map((p) => p.lon);
      const [la0, la1, lo0, lo1] = [q(lats, 0.02), q(lats, 0.98), q(lons, 0.02), q(lons, 0.98)];
      pts = pts.filter((p) => p.lat >= la0 && p.lat <= la1 && p.lon >= lo0 && p.lon <= lo1);
    }
    if (this.home) pts.push(this.home);
    const bounds = boundsOf(pts);
    if (bounds) this._map()?.fitBounds?.(bounds, { zoom: 15, pad: 0.1 });
  }

  /** Centre the map on one node. Returns false if it has no position. */
  focusNode(node: Contact): boolean {
    const p = position(node);
    const map = this._map();
    if (!p || !map?.fitBounds) return false;
    this._fitted = true;
    const d = 0.01;
    map.fitBounds([[p.lat - d, p.lon - d], [p.lat + d, p.lon + d]], { zoom: 13 });
    return true;
  }

  private _hopNote(): string {
    return 'From the routes of your stored messages, within the Heard period. Repeaters are matched by the short key in each route; '
      + 'a hop is guessed when several share that key and one is clearly nearest. Hops seen only once are hidden.'
      + (this.home ? '' : ' Set a location on your radio to see hops to it.');
  }



  /** A tap on a node marker opens our node dialog instead of Home Assistant's entity popup. */
  private _onMoreInfo(e: CustomEvent<{ entityId?: string }>) {
    e.stopPropagation();
    const node = e.detail?.entityId ? this._entityNodes.get(e.detail.entityId) : undefined;
    if (node) {
      this.dispatchEvent(new CustomEvent('node-selected', { detail: { node }, bubbles: true, composed: true }));
    }
  }

  /** The layers panel: which layers are drawn, guessed hops and the heatmap colours. */
  private _renderLayers() {
    const L = this.layers;
    const tick = (k: keyof MapLayers, label: string, tip: string) => html`<label title=${tip}>
      <input type="checkbox" .checked=${L[k]} @change=${(e: Event) => setMapLayers({ ...L, [k]: (e.target as HTMLInputElement).checked })} />${label}</label>`;
    return html`<div class="layers-panel" role="group" aria-label="Map shows" @keydown=${(e: Event) => e.stopPropagation()}>
      <h5>Map shows</h5>
      ${tick('nodes', 'Nodes', '')}
      ${tick('hops', 'Hops', 'The hops messages took between nodes')}
      ${L.hops ? html`<label class="sub" title="Include hops whose repeater was picked as the nearest of several sharing its short key">
        <input type="checkbox" .checked=${this.guessed} @change=${(e: Event) => setShowGuessedHops((e.target as HTMLInputElement).checked)} />Include guessed hops</label>
        <div class="sub-note">A route only names each repeater by a short ID, which several repeaters can share. When it does, the nearest one is assumed, so a guessed hop (drawn dashed) may be the wrong repeater.</div>
        <div class="sub-h" title="Outside replay both show the hops as lines, in that style's colour">Hop style</div>
        <label class="sub" title="Each hop used within the trail as a line: white when just used, fading to blue">
          <input type="radio" name="hop-style" .checked=${!this.travelStyle} @change=${() => setShowPulses(false)} />Lines</label>
        <label class="sub" title="Each message moving hop by hop as a dot with a short yellow trail">
          <input type="radio" name="hop-style" .checked=${this.travelStyle} @change=${() => setShowPulses(true)} />Travelling messages</label>` : nothing}
      ${tick('heat', 'Heatmap', 'Where your heard messages were relayed')}
      ${L.heat ? html`<div class="palettes" role="radiogroup" aria-label="Heatmap colours">
        ${Object.entries(HEAT_PALETTES).map(([id, p]) => html`<button role="radio" aria-checked=${id === this.heatPalette}
          class=${id === this.heatPalette ? 'on' : ''} title=${p.name} @click=${() => setHeatPalette(id)}>
          <span class="swatch" style="background:linear-gradient(90deg, ${p.colours.join(', ')})"></span>${p.name}</button>`)}
      </div>` : nothing}
    </div>`;
  }

  /** Centre on our companion, close enough to see the nearby repeaters. */
  private _zoomHome() {
    const map = this.renderRoot.querySelector('ha-map') as HaMapElement | null;
    const gl = map && this._gl(map);
    if (!this.home) return;
    const center: [number, number] = [this.home.lon, this.home.lat];
    if (gl) (gl as unknown as { flyTo: (o: unknown) => void }).flyTo({ center, zoom: Math.max(11, (gl as unknown as { getZoom: () => number }).getZoom()), duration: 700 });
    else (map as unknown as { leafletMap?: { setView: (c: [number, number], z: number) => void } })?.leafletMap?.setView([this.home.lat, this.home.lon], 11);
    this._onMapMoved?.();
  }

  render() {
    if (this._available === null) return html`<div class="wrap"></div>`;
    if (!this._available) return html`<div class="wrap"><div class="note">${NO_MAP_NOTE}</div></div>`;
    return html`
      <div class="wrap" @hass-more-info=${this._onMoreInfo}
        @pointerdown=${(e: Event) => { if (this._layersOpen && !e.composedPath().some((el) => (el as HTMLElement).classList?.contains('layers-panel') || (el as HTMLElement).classList?.contains('layers'))) this._layersOpen = false; }}
        @pointerup=${this._onMapMoved} @wheel=${this._onMapMoved} @touchend=${this._onMapMoved}>
        <ha-map></ha-map>
        ${this._renderBubble()}
        ${this._tip ? html`<div class="hop-tip" style="left:${this._tip.x + 12}px;top:${this._tip.y + 12}px">${this._tip.text}</div>` : nothing}
        <div class="controls">
          <button aria-label="Show all" title="Show all" @click=${() => this._fit()}>⤢</button>
          ${this.home ? html`<button aria-label="Zoom to your companion" title="Zoom to your companion" @click=${() => this._zoomHome()}>${homeIcon}</button>` : nothing}
          <button class="layers ${this._layersOpen ? 'on' : ''}" aria-label="Map shows" title="Map shows" aria-expanded=${this._layersOpen}
            @click=${() => { this._layersOpen = !this._layersOpen; }}>${layersIcon}</button>
        </div>
        ${this._layersOpen ? this._renderLayers() : nothing}
      </div>
      <div class="legend">
        <span><span class="dot" style="background:${TYPE_COLORS[2]}"></span>Repeater</span>
        <span><span class="dot" style="background:${TYPE_COLORS[1]}"></span>Companion</span>
        <span><span class="dot" style="background:${TYPE_COLORS[3]}"></span>Room server</span>
        <span><span class="dot" style="background:${TYPE_COLORS[4]}"></span>Sensor</span>
        <span>${this.loading
          ? 'Loading...'
          : this.hideNodes ? 'Nodes hidden'
          : `${this._shown} of ${this.nodes.length} nodes have a known position`}</span>
        ${this.replay ? html`<span>
          ${this.pulses ? html`<span class="dot" style="background:#ffeb3b"></span>Message travelling` : nothing}
          ${this.replayHops ? html`<span class="dot" style="background:#e3f2fd;margin-left:8px"></span>Hop just used
            <span class="dot" style="background:#64b5f6;margin-left:8px"></span>Used in the trail · dashed = guessed` : nothing}</span>` : nothing}
        ${this.hops ? html`<span title=${this._hopNote()}>
          <span class="dot" style="background:${this.travelStyle ? 'rgb(255,235,59)' : 'rgb(100,181,246)'}"></span>Direct hop
          <span class="dot" style="background:${this.travelStyle ? 'rgb(255,245,157)' : 'rgb(255,167,38)'};margin-left:8px"></span>Guessed (dashed) ·
          ${this._hopsDrawn} shown${this.hopStats?.hops ? ` · ${Math.round((100 * this.hopStats.unplaced) / this.hopStats.hops)}% of hops couldn't be placed` : ''}</span>` : nothing}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'meshcore-nodes-map': NodesMap;
  }
}
