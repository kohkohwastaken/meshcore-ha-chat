import { describe, it, expect } from 'vitest';
import { toRoutes, routesIn, relayCounts, glowAt, pulsesAt } from '../src/utils/replay';
import type { RouteEvent } from '../src/api';

const ev: RouteEvent[] = [
  [100, 'a', 'Alice', 's', [['r1', false], null, ['r2', true]]],
  [200, 'b', 'Bob', null, [['r1', false]]],
  [300, 'a', 'Cat', null, [['r2', false]]],
];
const R = toRoutes(ev);
// Alice's route has 3 placed points (s, r1, r2), so at 35 s/hop it sets off 70 s before it was heard.
const S = 100 - 70;
const placed = (id: string) => ['s', 'r1', 'r2'].includes(id);
const pos = (id: string): [number, number] | null => ({ s: [0, 0], r1: [0, 1], r2: [0, 2] } as Record<string, [number, number]>)[id] ?? null;

describe('replay helpers', () => {
  it('filters by time and chat', () => {
    expect(routesIn(R, 150, 300).map((r) => r.sender)).toEqual(['Bob', 'Cat']);
    expect(routesIn(R, 0, 1000, new Set(['a'])).map((r) => r.sender)).toEqual(['Alice', 'Cat']);
  });
  it('counts relays, not senders', () => {
    expect(Object.fromEntries(relayCounts(R))).toEqual({ r1: 2, r2: 2 });
  });
  it('a relay only glows once the pulse reaches it, then fades', () => {
    const speed = 100; // 35 s per hop
    const before = glowAt([R[0]], S + 20, 3600, speed, placed); // pulse between s and r1
    expect(before.has('r1')).toBe(false);
    const reached = glowAt([R[0]], S + 35 + 20, 3600, speed, placed);
    expect(reached.get('r1')).toBeGreaterThan(0.3);
    expect(reached.has('r2')).toBe(false); // r2 is the next placed hop, reached at 70 s
    expect(glowAt([R[0]], S + 35 + 60, 3600, speed, placed).get('r1')).toBeGreaterThan(0.9);
    const faded = glowAt([R[0]], S + 35 + 3500, 3600, speed, placed);
    expect(faded.get('r1')!).toBeLessThan(0.01);
  });
  it('pulse moves hop by hop and then fades out', () => {
    const speed = 100;
    const mid = pulsesAt([R[0]], S + 17.5, speed, pos)[0];
    expect(mid.at![1]).toBeCloseTo(0.5);
    expect(pulsesAt([R[0]], S + 35 * 3, speed, pos)).toEqual([]);
  });
  it('a journey has arrived by the time it was heard, so Live shows nothing still travelling', () => {
    const speed = 3600;
    const at = pulsesAt([R[0]], 100, speed, pos)[0];
    expect(at.at).toEqual([0, 2]); // at the last hop, only fading out
    expect(pulsesAt([R[0]], 100 + 0.6 * 0.35 * speed + 1, speed, pos)).toEqual([]);
    expect(glowAt([R[0]], 100 + 0.4 * speed, 3600 * 24, speed, placed).get('r2')).toBeGreaterThan(0.95);
  });
});

import { fromLocalInput, toLocalInput } from '../src/components/replay-bar';
describe('replay date inputs', () => {
  it('round-trips a time through the datetime-local format to the minute', () => {
    const t = Math.floor(Date.UTC(2026, 11, 8, 13, 37) / 1000);
    expect(fromLocalInput(toLocalInput(t))).toBe(t);
    expect(toLocalInput(t)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(fromLocalInput('')).toBeNaN();
  });
});

import { peakRelays, relayCounts as rc, routesIn as rin, type Route as R2 } from '../src/utils/replay';
describe('peakRelays', () => {
  const mk = (t: number, ids: string[], chat = 'c'): R2 => ({ t, chat, sender: 's', senderId: null, chain: ids.map((id) => ({ id, guessed: false, relay: true })) } as unknown as R2);
  it('matches a brute-force sweep and only looks inside the range', () => {
    const rs: R2[] = [];
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = 0; i < 400; i++) rs.push(mk(Math.floor(rnd() * 100000), [['a', 'b', 'c', 'd'][Math.floor(rnd() * 4)], 'z'].slice(0, 1 + Math.floor(rnd() * 2))));
    rs.sort((x, y) => x.t - y.t);
    const trail = 3600;
    let brute = 0;
    for (const end of rs.map((r) => r.t)) for (const v of rc(rin(rs, end - trail + 1e-9, end)).values()) brute = Math.max(brute, v);
    expect(peakRelays(rs, 0, 100000, trail)).toBe(brute);
    // A burst outside the range doesn't count.
    const burst = [...rs, ...Array.from({ length: 50 }, (_, i) => mk(200000 + i, ['q']))].sort((x, y) => x.t - y.t);
    expect(peakRelays(burst, 0, 100000, trail)).toBe(brute);
    expect(peakRelays(burst, 150000, 300000, trail)).toBe(50);
  });
});

import { LIVE_HOP_SECS } from '../src/utils/replay';
describe('travelling messages, live and trails', () => {
  const pos2 = (id: string): [number, number] | null => ({ a: [0, 0], b: [1, 0], c: [2, 0] } as Record<string, [number, number]>)[id] ?? null;
  const route = (t: number, seenAt?: number) => ({ t, chat: 'c', sender: 's', hops: 3, seenAt,
    chain: [{ id: 'a', guessed: false, relay: false }, { id: 'b', guessed: false, relay: true }, { id: 'c', guessed: false, relay: true }] });
  it('live: a message that just came in travels from when it was seen, not before', () => {
    const r = route(1000, 1010); // heard at 1000, reached the panel at 1010
    const at = (t: number) => pulsesAt([r], t, 600, pos2, { live: true }).filter((p) => !p.trail);
    expect(at(1009)).toEqual([]); // not yet
    expect(at(1010 + LIVE_HOP_SECS / 2)[0].at![0]).toBeCloseTo(0.5); // half way along the first hop
    expect(at(1010 + LIVE_HOP_SECS * 3)).toEqual([]); // arrived and faded
  });
  it('without Live, or before it came in live, journeys still end at the heard time', () => {
    const r = route(1000, 1010);
    expect(pulsesAt([r], 1000, 1, pos2, { live: false })[0].at).toEqual([2, 0]);
  });
  it('leaves a faint trail along the finished route, fading over the trail time', () => {
    const r = route(1000);
    const tr = (t: number) => pulsesAt([r], t, 1, pos2, { trail: 60 }).find((p) => p.trail);
    expect(tr(1010)?.tail).toEqual([[0, 0], [1, 0], [2, 0]]);
    expect(tr(1010)!.fade).toBeGreaterThan(tr(1040)!.fade);
    expect(tr(1061)).toBeUndefined();
    expect(pulsesAt([r], 1010, 1, pos2).some((p) => p.trail)).toBe(false); // no trail unless asked
  });
});

describe('arrived pulses fade without shrinking', () => {
  it('keeps the same tail while fading out at the end', () => {
    const pos3 = (id: string): [number, number] | null => ({ a: [0, 0], b: [1, 0], c: [2, 0] } as Record<string, [number, number]>)[id] ?? null;
    const r = { t: 1000, chat: 'c', sender: 's', hops: 3, chain: ['a', 'b', 'c'].map((id) => ({ id, guessed: false, relay: true })) };
    const d = 0.35; // speed 1
    const at = (t: number) => pulsesAt([r], t, 1, pos3).filter((p) => !p.trail)[0];
    const arrived = at(1000), later = at(1000 + d * 0.4);
    expect(later.tail).toEqual(arrived.tail);
    expect(later.fade).toBeLessThan(arrived.fade);
  });
});

describe('live: full route shows at once', () => {
  it('draws the whole route as soon as a live message comes in, while the dot travels', () => {
    const pos4 = (id: string): [number, number] | null => ({ a: [0, 0], b: [1, 0], c: [2, 0] } as Record<string, [number, number]>)[id] ?? null;
    const r = { t: 1000, seenAt: 1010, chat: 'c', sender: 's', hops: 3, chain: ['a', 'b', 'c'].map((id) => ({ id, guessed: false, relay: true })) };
    const f = pulsesAt([r], 1010.1, 600, pos4, { live: true, trail: 60 });
    expect(f.find((p) => p.trail)?.tail).toEqual([[0, 0], [1, 0], [2, 0]]);
    expect(f.find((p) => !p.trail)?.at).toBeTruthy();
  });
});
