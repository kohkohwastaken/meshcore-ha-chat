// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { mapLayers, setMapLayers } from '../src/utils/display-prefs';

describe('map layers', () => {
  beforeEach(() => localStorage.clear());
  it('defaults to nodes only', () => {
    expect(mapLayers()).toEqual({ nodes: true, hops: false, heat: false });
  });
  it('carries over the old single choice, keeping nodes on', () => {
    localStorage.setItem('meshcore-map-shows', 'heat');
    expect(mapLayers()).toEqual({ nodes: true, hops: false, heat: true });
    localStorage.setItem('meshcore-map-shows', 'hops');
    expect(mapLayers()).toEqual({ nodes: true, hops: true, heat: false });
  });
  it('stores any mix, including nothing', () => {
    setMapLayers({ nodes: false, hops: true, heat: true });
    expect(mapLayers()).toEqual({ nodes: false, hops: true, heat: true });
    setMapLayers({ nodes: false, hops: false, heat: false });
    expect(mapLayers()).toEqual({ nodes: false, hops: false, heat: false });
  });
});
