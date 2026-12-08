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

import { heatColour, HEAT_PALETTES } from '../src/components/nodes-map';
describe('heatmap colours', () => {
  it('classic matches the tuned ramp; unknown falls back to classic', () => {
    expect(heatColour('classic')).toEqual(['interpolate', ['linear'], ['heatmap-density'],
      0, 'rgba(0, 0, 255, 0)', 0.08, 'rgba(0, 0, 255, 0.35)', 0.25, '#00ffff', 0.5, '#00ff00', 0.75, '#ffff00', 1, '#ff0000']);
    expect(heatColour('nope')).toEqual(heatColour('classic'));
    expect(Object.keys(HEAT_PALETTES)).toHaveLength(6);
  });
});
