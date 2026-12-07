import type { ChatMessage } from '../types';

/**
 * The companion radio passes a heard packet on to Home Assistant only when it
 * fits one serial frame (len + 3 <= 176 from firmware 1.16.0). Longer channel
 * packets still deliver the message, but never their route.
 */
const MAX_FRAME = 176;

/** Rough size of a heard channel packet: header, path, channel hash, MAC, ciphertext. */
export function channelPacketSize(sender: string, text: string, hops: number, hashSize = 1): number {
  const plain = 5 + new TextEncoder().encode(`${sender}: ${text}`).length;
  return 1 + 1 + hops * hashSize + 1 + 2 + Math.ceil(plain / 16) * 16;
}

/**
 * Why a received channel message has no route to show, or null when it has
 * one (or a route wouldn't mean anything, like a message heard directly).
 */
export function missingRouteNote(m: ChatMessage, isChannel: boolean): string | null {
  if (m.isOutgoing || !isChannel) return null;
  const rx = m.rxLogData ?? [];
  if (!rx.length || rx.some((e) => !e.synthesized)) return null;
  const hops = Number(rx[0].hop_count ?? 0);
  if (!(hops > 0)) return null;
  const via = `${hops} hop${hops === 1 ? '' : 's'}`;
  return channelPacketSize(m.sender ?? '', m.text ?? '', hops) + 3 > MAX_FRAME
    ? `Route not recorded (heard via ${via}). This message was too big for your radio to pass its route on to Home Assistant: long text, a long sender name and many hops all add to the size.`
    : `Route not recorded (heard via ${via}). Your radio didn't pass this message's route on to Home Assistant.`;
}
