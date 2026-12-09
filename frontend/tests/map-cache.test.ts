import { describe, it, expect, vi } from 'vitest';

const calls: number[] = [];
vi.mock('../src/api', () => ({
  getRouteEvents: vi.fn(async (_h: unknown, since: number) => {
    calls.push(since);
    await new Promise((r) => setTimeout(r, 5));
    return { events: [[since + 10, 'c', 's', null, [['aa', false]]]], truncated: false };
  }),
  getDirectHops: vi.fn(async () => ({ hops: [], stats: null })),
}));

import { keptRoutes, loadRoutes } from '../src/utils/map-cache';

describe('map cache', () => {
  it('shares a request already on its way, and keeps the answer for the next visit', async () => {
    const hass = {} as never;
    const [a, b] = await Promise.all([loadRoutes(hass, 'e', 100), loadRoutes(hass, 'e', 200)]);
    expect(calls).toEqual([100]); // the second asked for less history, so it shared the first
    expect(a).toBe(b);
    expect(keptRoutes('e', 150)?.since).toBe(100); // a later visit can draw at once
    expect(keptRoutes('e', 50)).toBeUndefined(); // but not if it needs further back
    await loadRoutes(hass, 'e', 50);
    expect(calls).toEqual([100, 50]);
    expect(keptRoutes('e', 50)?.since).toBe(50);
  });
});
