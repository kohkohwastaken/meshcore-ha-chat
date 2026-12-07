// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { usePointTooltips, escapeHtml } from '../src/utils/ha-map';

/** A stand-in for Home Assistant's ha-map: its own tooltip escapes the name and adds <br>. */
function fakeMap() {
  return { _computePathTooltip: (path: { name: string }) => `${escapeHtml(path.name)}<br>12:00` } as any;
}

describe('route map tooltips', () => {
  const evil = [
    '<img src=x onerror=alert(1)>',
    'Sender: <b id="x">bold</b>',
    '"><script>alert(1)</script>',
    "'><svg onload=alert(1)>",
    '`${x}`',
  ];
  it('never return node names as raw HTML', () => {
    const m = fakeMap();
    usePointTooltips(m);
    for (const name of evil) {
      const out = m._computePathTooltip({ name: 'n' }, { point: [0, 0], tooltip: name });
      expect(out, name).not.toMatch(/[<>"'`]/);
      // and it reads back as exactly the original text
      const d = document.createElement('div');
      d.innerHTML = out;
      expect(d.textContent).toBe(name);
      expect(d.children.length).toBe(0);
    }
  });
  it('keep ordinary names, emoji and symbols readable', () => {
    const m = fakeMap();
    usePointTooltips(m);
    for (const name of ['🦊 CB Fox Den 🏠', 'M7OJC » M5', 'PHG£U=58', 'Fraud, By False Representation', 'A & B']) {
      const d = document.createElement('div');
      d.innerHTML = m._computePathTooltip({ name: 'n' }, { point: [0, 0], tooltip: name });
      expect(d.textContent).toBe(name);
    }
  });
  it('fall back to Home Assistant’s own tooltip when a point has none', () => {
    const m = fakeMap();
    usePointTooltips(m);
    expect(m._computePathTooltip({ name: '<i>x</i>' }, { point: [0, 0] })).toBe('&lt;i&gt;x&lt;/i&gt;<br>12:00');
  });
  it('is only wrapped once', () => {
    const m = fakeMap();
    usePointTooltips(m);
    usePointTooltips(m);
    expect(m._computePathTooltip({ name: 'n' }, { point: [0, 0], tooltip: '<b>' })).toBe('&lt;b&gt;');
  });
});
