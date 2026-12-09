import type { RouteEvent } from '../api';

/** A heard route, ready to draw: the nodes along it in order (only placed ones), with each hop's position. */
export interface Route {
  t: number;
  chat: string;
  sender: string;
  /** Node ids along the route, sender first when known; null where a hop couldn't be placed. */
  chain: Array<{ id: string; guessed: boolean; relay: boolean } | null>;
  hops: number;
  /** Live only: when this panel first got the route (epoch s). Its journey is played from then. */
  seenAt?: number;
}

export function toRoutes(events: RouteEvent[]): Route[] {
  return events.map(([t, chat, sender, senderId, hops]) => ({
    t, chat, sender, hops: hops.length,
    chain: [
      senderId ? { id: senderId, guessed: false, relay: false } : null,
      ...hops.map((h) => (h ? { id: h[0], guessed: h[1], relay: true } : null)),
    ],
  }));
}

/** Routes heard between a and b (inclusive), from a list sorted by time. */
export function routesIn(routes: Route[], a: number, b: number, chats?: Set<string> | null): Route[] {
  let lo = 0;
  let hi = routes.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (routes[m].t < a) lo = m + 1; else hi = m;
  }
  const out: Route[] = [];
  for (let i = lo; i < routes.length && routes[i].t <= b; i++) {
    if (!chats || chats.has(routes[i].chat)) out.push(routes[i]);
  }
  return out;
}

/** How many times each node relayed a message in these routes. */
export function relayCounts(routes: Route[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of routes) for (const h of r.chain) if (h?.relay) m.set(h.id, (m.get(h.id) ?? 0) + 1);
  return m;
}

/** Seconds of replay time each hop takes, so a pulse moves one hop per `hopSecs` on screen. */
export const hopTime = (speed: number, hopSecs = 0.35) => hopSecs * speed;

const smooth = (x: number) => x * x * (3 - 2 * x);

/**
 * Heat for each node at time `t`: every relay glows in as the pulse reaches
 * it, then fades over `trail` seconds. Sums per node.
 */
export function glowAt(routes: Route[], t: number, trail: number, speed: number, placed: (id: string) => boolean): Map<string, number> {
  const d = hopTime(speed);
  const rise = 0.4 * speed;
  const out = new Map<string, number>();
  for (const r of routes) {
    const n = r.chain.filter((h) => h && placed(h.id)).length;
    const start = r.t - Math.max(0, n - 1) * d;
    let i = 0;
    for (const h of r.chain) {
      if (!h || !placed(h.id)) continue;
      const ti = start + i * d;
      i++;
      if (!h.relay || ti > t) continue;
      const age = Math.min(1, Math.max(0, (t - ti) / trail));
      const up = Math.min(1, (t - ti) / rise);
      const w = smooth(up) * smooth(1 - age);
      if (w > 0.001) out.set(h.id, (out.get(h.id) ?? 0) + w);
    }
  }
  return out;
}

/** Pulse positions at time `t` (each journey arrives at us at its heard time): for each route still travelling, where its pulse is and a short tail. */
/** Seconds each hop takes on screen when a live message is played as it arrives. */
export const LIVE_HOP_SECS = 0.5;

export interface PulseFrame { at: [number, number] | null; tail: Array<[number, number]>; fade: number; trail?: boolean }

/**
 * What travelling messages show at time `t`:
 * - a pulse (dot and short tail) for each route on its way. In replay a
 *   journey arrives at us at its heard time; live, a route that just came in
 *   (`seenAt`) is played from that moment, a hop every LIVE_HOP_SECS, so new
 *   messages are seen travelling rather than having already arrived;
 * - with `trail`, a faint line along each finished route, fading out over
 *   the trail time (`trail: true`, no dot).
 */
export function pulsesAt(routes: Route[], t: number, speed: number, pos: (id: string) => [number, number] | null,
  opts: { live?: boolean; trail?: number } = {}): PulseFrame[] {
  const out: PulseFrame[] = [];
  for (const r of routes) {
    const pts = r.chain.map((h) => (h ? pos(h.id) : null)).filter((p): p is [number, number] => !!p);
    if (!pts.length) continue;
    const playLive = !!opts.live && r.seenAt !== undefined;
    const d = playLive ? LIVE_HOP_SECS : hopTime(speed);
    // Replay: the journey ends when we heard it, so it starts (hops × d) earlier.
    const start = playLive ? r.seenAt! : r.t - (pts.length - 1) * d;
    const p = (t - start) / d;
    if (p < 0) continue;
    const end = pts.length - 1;
    // Live: the whole route shows (faintly) as soon as the message comes in, with the dot travelling along it.
    if (playLive && opts.trail && pts.length > 1) {
      const age = t - start;
      if (age < opts.trail) out.push({ at: null, tail: pts, fade: 0.35 * (1 - age / opts.trail), trail: true });
      if (p > end + 0.6) continue;
    } else if (p > end + 0.6) {
      // Arrived: a faint line along the route, fading over the trail.
      const age = t - (start + end * d);
      if (opts.trail && pts.length > 1 && age < opts.trail) out.push({ at: null, tail: pts, fade: 0.35 * (1 - age / opts.trail), trail: true });
      continue;
    }
    const i = Math.min(end, Math.floor(p));
    const f = Math.min(1, p - i);
    const lerp = (a: [number, number], b: [number, number], k: number): [number, number] => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
    const at = i >= end ? pts[end] : lerp(pts[i], pts[i + 1], f);
    // Once arrived the tail stays put while it fades, rather than shrinking into the end.
    const back = Math.max(0, Math.min(p, end) - 1.5);
    const bi = Math.floor(back);
    const from = bi >= end ? pts[end] : lerp(pts[bi], pts[bi + 1], back - bi);
    out.push({ at, tail: [from, ...pts.slice(bi + 1, i + 1), at], fade: p > end ? 1 - (p - end) / 0.6 : 1 });
  }
  return out;
}

/**
 * The most relays any one node made within any `trail`-long window between
 * `from` and `to`: what a fully lit node means in replay. One pass with a
 * sliding window over the (time-sorted) routes.
 */
export function peakRelays(routes: Route[], from: number, to: number, trail: number, chats: Set<string> | null = null): number {
  const rs = routesIn(routes, from, to, chats);
  const live = new Map<string, number>();
  let best = 0;
  let lo = 0;
  for (const r of rs) {
    while (lo < rs.length && rs[lo].t <= r.t - trail) {
      for (const h of rs[lo].chain) if (h?.relay) live.set(h.id, (live.get(h.id) ?? 1) - 1);
      lo++;
    }
    for (const h of r.chain) {
      if (!h?.relay) continue;
      const n = (live.get(h.id) ?? 0) + 1;
      live.set(h.id, n);
      if (n > best) best = n;
    }
  }
  return best;
}
