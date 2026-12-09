/**
 * Routes and direct hops for the Nodes map, kept between visits to the tab.
 *
 * The Nodes page is rebuilt each time its tab opens, and these take a second
 * or more to work out on the server. Keeping the last answer means the map is
 * drawn at once when you come back, while a fresh copy loads quietly; and a
 * request already on its way is shared rather than sent again, so switching
 * tabs quickly doesn't pile up work on Home Assistant.
 */
import type { HomeAssistant } from '../types';
import { getDirectHops, getRouteEvents, type DirectHop, type DirectHopStats } from '../api';
import { toRoutes, type Route } from './replay';

/** How long a kept answer counts as fresh. */
export const FRESH_MS = 60_000;

interface Routes { since: number; at: number; routes: Route[] }
const routes = new Map<string, Routes>();
const routesInFlight = new Map<string, { since: number; p: Promise<Routes | null> }>();

/** Routes kept for this entry, if they reach back to `since`. */
export function keptRoutes(entry: string, since: number): Routes | undefined {
  const r = routes.get(entry);
  return r && r.since <= since ? r : undefined;
}

/** Replace the kept routes (e.g. after appending live ones). */
export function keepRoutes(entry: string, since: number, list: Route[]): void {
  routes.set(entry, { since, at: Date.now(), routes: list });
}

/** Load routes from `since` on, sharing a request already on its way that reaches as far back. */
export function loadRoutes(hass: HomeAssistant, entry: string, since: number): Promise<Routes | null> {
  const going = routesInFlight.get(entry);
  if (going && going.since <= since) return going.p;
  const p = getRouteEvents(hass, since).then((r) => {
    if (!r) return null;
    const out = { since, at: Date.now(), routes: toRoutes(r.events) };
    const kept = routes.get(entry);
    // Don't swap a longer history for a shorter one that finished later.
    if (!kept || kept.since >= since || Date.now() - kept.at > FRESH_MS) routes.set(entry, out);
    return out;
  }).finally(() => { if (routesInFlight.get(entry)?.p === p) routesInFlight.delete(entry); });
  routesInFlight.set(entry, { since, p });
  return p;
}

interface Hops { at: number; hops: DirectHop[]; stats: DirectHopStats | null }
const hops = new Map<string, Hops>();
const hopsInFlight = new Map<string, Promise<Hops | null>>();

export function keptHops(entry: string, from: number): Hops | undefined {
  return hops.get(`${entry}|${from}`);
}

export function loadHops(hass: HomeAssistant, entry: string, from: number): Promise<Hops | null> {
  const key = `${entry}|${from}`;
  const going = hopsInFlight.get(key);
  if (going) return going;
  const p = getDirectHops(hass, from).then((r) => {
    if (!r) return null;
    const out = { at: Date.now(), hops: r.hops ?? [], stats: r.stats ?? null };
    hops.set(key, out);
    return out;
  }).finally(() => hopsInFlight.delete(key));
  hopsInFlight.set(key, p);
  return p;
}
