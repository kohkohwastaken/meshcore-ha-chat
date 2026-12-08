import { describe, it, expect } from 'vitest';
import { agoShort } from '../src/components/nodes-map';

describe('node bubble', () => {
  it('says how long ago a node was heard', () => {
    const now = 1_800_000_000_000;
    expect(agoShort(1_800_000_000, now)).toBe('now');
    expect(agoShort(1_800_000_000 - 5 * 60, now)).toBe('5m ago');
    expect(agoShort(1_800_000_000 - 3 * 3600, now)).toBe('3h ago');
    expect(agoShort(1_800_000_000 - 2 * 86400, now)).toBe('2d ago');
  });
});
