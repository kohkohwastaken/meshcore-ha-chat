import { describe, it, expect } from 'vitest';
import { hopColour } from '../src/components/nodes-map';
import { heardFromSecs } from '../src/utils/display-prefs';

describe('direct hops', () => {
  it('colours by use, guess, selection', () => {
    expect(hopColour(1, false, false, false)).toBe('rgba(100, 181, 246, 0.90)');
    expect(hopColour(0, true, false, false)).toBe('rgba(255, 167, 38, 0.30)');
    expect(hopColour(1, false, false, false, true)).toBe('rgba(255, 235, 59, 0.90)'); // travelling style: yellow
    expect(hopColour(0, true, false, false, true)).toBe('rgba(255, 245, 157, 0.30)');
    expect(hopColour(0.5, false, true, false)).toMatch(/0\.12/);
    expect(hopColour(0.5, true, true, true)).toBe('#03a9f4');
  });
  it('follows the heard filter', () => {
    const now = 1_800_000_000_000;
    expect(heardFromSecs('0', now)).toBe(0);
    expect(heardFromSecs('1', now)).toBe(1_800_000_000 - 86400);
    expect(heardFromSecs('custom', now, '')).toBe(0);
    expect(heardFromSecs('custom', now, '2027-01-02')).toBe(Math.floor(new Date('2027-01-02T00:00:00').getTime() / 1000));
  });
});
