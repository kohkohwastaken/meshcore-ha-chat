/**
 * Spam filter matching. One shared mode and rule set (see spam_filter.py).
 * A rule blocks a message if ANY of its groups match; a group matches if
 * ALL of its conditions match. Blocked messages are only hidden, never deleted.
 */

export type SpamMode = 'off' | 'line' | 'hidden';
export type CondType = 'phrase' | 'regex' | 'name' | 'key';
export type ChatKind = 'channel' | 'room' | 'dm';

export interface SpamCond { type: CondType; value: string; match: 'contains' | 'word'; not: boolean }
export interface ScopeChat { id: string; kind: ChatKind; name: string }
export interface SpamScope { all: boolean; kinds?: ChatKind[]; chats?: ScopeChat[] }
export interface SpamRule { id: number; on: boolean; name: string; groups: SpamCond[][]; scope: SpamScope }
export interface SpamSettings { mode: SpamMode; rules: SpamRule[]; allowed: string[]; next_id: number; rev: number }

/** What a rule is checked against. */
export interface SpamTarget { id?: string; chatId: string; kind: ChatKind; text: string; sender: string; key?: string; outgoing?: boolean }
export interface SpamHit { rule: SpamRule; conds: SpamCond[] }

export const EMPTY_SPAM: SpamSettings = { mode: 'off', rules: [], allowed: [], next_id: 1, rev: 0 };

export const COND_TYPES: Record<CondType, string> = {
  phrase: 'Word or phrase', regex: 'Regex (advanced)', name: 'Sender name', key: 'Sender key',
};
export const KIND_LABELS: Record<ChatKind, [string, string]> = {
  channel: ['Channels', 'All channels'], room: ['Rooms', 'All rooms'], dm: ['DMs', 'All DMs'],
};

export function newCond(type: CondType = 'phrase', value = ''): SpamCond {
  return { type, value, match: 'contains', not: false };
}

const regexCache = new Map<string, RegExp | null>();
function compile(src: string, flags = 'i'): RegExp | null {
  const k = flags + '\u0000' + src;
  if (!regexCache.has(k)) {
    try { regexCache.set(k, new RegExp(src, flags)); } catch { regexCache.set(k, null); }
    if (regexCache.size > 500) regexCache.delete(regexCache.keys().next().value as string);
  }
  return regexCache.get(k) ?? null;
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Nested repeats like (a+)+ can lock up the browser on some messages. */
export const riskyRegex = (src: string) => /\([^()]*[+*][^()]*\)\s*[+*{]/.test(src);

export function condValid(c: SpamCond): boolean {
  const v = String(c.value ?? '').trim();
  if (!v) return false;
  if (c.type === 'regex') return !riskyRegex(c.value) && compile(c.value) !== null;
  if (c.type === 'key') return /^[0-9a-f]{1,64}$/i.test(v);
  return true;
}

function condHits(c: SpamCond, t: SpamTarget): boolean {
  const v = c.value.trim().toLowerCase();
  switch (c.type) {
    case 'phrase':
      if (c.match === 'word') return !!compile(`(^|[^\\p{L}\\p{N}_])${escapeRe(v)}([^\\p{L}\\p{N}_]|$)`, 'iu')?.test(t.text);
      return t.text.toLowerCase().includes(v);
    case 'regex': return !!compile(c.value)?.test(t.text);
    case 'name': return t.sender.trim().toLowerCase() === v;
    case 'key': return !!t.key && t.key.toLowerCase().startsWith(v);
  }
  return false;
}
const condMatch = (c: SpamCond, t: SpamTarget) => (c.not ? !condHits(c, t) : condHits(c, t));

export function inScope(s: SpamScope, t: SpamTarget): boolean {
  if (s.all) return true;
  if (s.kinds?.includes(t.kind)) return true;
  return !!s.chats?.some((c) => c.id === t.chatId && c.kind === t.kind);
}

/** The conditions of the first group that matches, or null. Ignores `on`. */
export function ruleMatch(r: SpamRule, t: SpamTarget): SpamCond[] | null {
  if (t.outgoing || !inScope(r.scope, t)) return null;
  for (const g of r.groups) {
    const gs = g.filter(condValid);
    if (gs.length && gs.every((c) => condMatch(c, t))) return gs;
  }
  return null;
}

/** Why a message is blocked, or null. Respects the mode, rule switches and "Not spam". */
export function whyBlocked(s: SpamSettings, t: SpamTarget, ignoreMode = false): SpamHit | null {
  if ((!ignoreMode && s.mode === 'off') || t.outgoing) return null;
  if (t.id && s.allowed.includes(t.id)) return null;
  for (const rule of s.rules) {
    if (!rule.on) continue;
    const conds = ruleMatch(rule, t);
    if (conds) return { rule, conds };
  }
  return null;
}

export function condLabel(c: SpamCond): string {
  const base = c.type === 'phrase' ? `${c.match === 'word' ? 'whole word' : 'contains'} "${c.value}"`
    : c.type === 'regex' ? `regex /${c.value}/`
      : c.type === 'name' ? `name is "${c.value}"` : `key ${c.value}…`;
  return (c.not ? 'NOT ' : '') + base;
}
export const groupText = (g: SpamCond[]) => g.map(condLabel).join(' AND ');
export function rulePlain(r: SpamRule): string {
  return r.groups.map((g) => (g.length > 1 && r.groups.length > 1 ? `(${groupText(g)})` : groupText(g))).join(' OR ');
}
export function hitLabel(h: SpamHit): string {
  const why = groupText(h.conds);
  return h.rule.name === why ? why : `${h.rule.name} (${why})`;
}

export function scopeText(s: SpamScope): string {
  if (s.all) return 'All chats';
  const kinds = s.kinds ?? [];
  if ((['channel', 'room', 'dm'] as ChatKind[]).every((k) => kinds.includes(k))) return 'All chats';
  const parts = kinds.map((k) => KIND_LABELS[k][1]);
  const chats = (s.chats ?? []).filter((c) => !kinds.includes(c.kind));
  if (chats.length > 3) parts.push(`${chats.length} chats`);
  else parts.push(...chats.map((c) => c.name));
  return parts.join(', ') || 'Nowhere';
}

/** A rule's name if none was typed: its first condition. */
export function defaultName(r: SpamRule): string {
  const c = r.groups.flat()[0];
  return c ? condLabel(c).slice(0, 80) : 'Rule';
}

export const usesName = (r: SpamRule) => r.groups.flat().some((c) => c.type === 'name' && !c.not);
