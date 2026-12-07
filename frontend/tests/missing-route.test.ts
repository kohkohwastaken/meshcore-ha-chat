import { describe, it, expect } from 'vitest';
import { missingRouteNote, channelPacketSize } from '../src/utils/missing-route';
import type { ChatMessage } from '../src/types';

const msg = (o: Partial<ChatMessage>): ChatMessage => ({ id: '1', sender: 'Bob', text: 'hi', timestamp: new Date(), isOutgoing: false, ...o } as ChatMessage);
const synth = (hops: number) => [{ hop_count: hops, synthesized: true }];

describe('missingRouteNote', () => {
  it('explains a long message', () => {
    const n = missingRouteNote(msg({ sender: 'Fraud, By False Representation', text: 'x'.repeat(120), rxLogData: synth(17) }), true);
    expect(n).toMatch(/too big/);
    expect(n).toMatch(/17 hops/);
  });
  it('gives a plain note when the size would fit', () => {
    expect(missingRouteNote(msg({ rxLogData: synth(2) }), true)).toMatch(/didn't pass/);
  });
  it('says nothing when a real route exists, direct, outgoing, or a DM', () => {
    expect(missingRouteNote(msg({ rxLogData: [{ hop_count: 2, path_nodes: ['ab', 'cd'] }] }), true)).toBeNull();
    expect(missingRouteNote(msg({ rxLogData: synth(0) }), true)).toBeNull();
    expect(missingRouteNote(msg({ isOutgoing: true, rxLogData: synth(3) }), true)).toBeNull();
    expect(missingRouteNote(msg({ rxLogData: synth(3) }), false)).toBeNull();
    expect(missingRouteNote(msg({}), true)).toBeNull();
  });
  it('sizes packets like the radio', () => {
    // "Bob: hi" = 7 bytes + 5 → 16 → one block
    expect(channelPacketSize('Bob', 'hi', 3)).toBe(2 + 3 + 3 + 16);
  });
});
