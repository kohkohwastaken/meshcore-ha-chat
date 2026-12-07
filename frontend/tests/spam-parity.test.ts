import { describe, it, expect } from 'vitest';
import rawCases from '../../tests/fixtures/spam_cases.json';
import { whyBlocked, type SpamSettings } from '../src/utils/spam-filter';

interface Case { name: string; settings: SpamSettings; target: { id: string; chat_id: string; kind: 'channel' | 'room' | 'dm'; text: string; sender: string; key: string | null; outgoing: boolean }; spam: boolean }
const cases = rawCases as unknown as Case[];

describe('spam matching matches the server (shared cases)', () => {
  for (const c of cases) {
    it(c.name, () => {
      const t = c.target;
      const hit = whyBlocked(c.settings, { id: t.id, chatId: t.chat_id, kind: t.kind, text: t.text, sender: t.sender, key: t.key ?? undefined, outgoing: t.outgoing });
      expect(!!hit).toBe(c.spam);
    });
  }
});
