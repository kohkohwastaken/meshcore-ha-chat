/**
 * Spam filter matching. One shared mode and rule set (see spam_filter.py).
 * A rule has a root group; a group is And/Or over rows (conditions) and
 * nested groups, up to MAX_DEPTH levels. Blocked messages are only hidden.
 */

export type SpamMode = 'off' | 'line' | 'hidden';
export type CondType = 'phrase' | 'regex' | 'name' | 'key';
export type ChatKind = 'channel' | 'room' | 'dm';

export interface SpamCond { kind?: 'row'; id?: number; type: CondType; value: string; match: 'contains' | 'word'; not: boolean }
export interface SpamGroup { kind: 'group'; id?: number; op: 'and' | 'or'; children: SpamNode[] }
export type SpamNode = (SpamCond & { kind: 'row' }) | SpamGroup;
export const MAX_DEPTH = 4;
export interface ScopeChat { id: string; kind: ChatKind; name: string }
export interface SpamScope { all: boolean; kinds?: ChatKind[]; chats?: ScopeChat[] }
export interface SpamRule { id: number; on: boolean; name: string; root: SpamGroup; scope: SpamScope }
export interface SpamSettings { mode: SpamMode; rules: SpamRule[]; allowed: string[]; next_id: number; rev: number }

/** What a rule is checked against. */
export interface SpamTarget { id?: string; chatId: string; kind: ChatKind; text: string; sender: string; key?: string; outgoing?: boolean }
export interface SpamHit { rule: SpamRule; conds: SpamCond[] }

/** Fired on window after any save, so every open view picks up the change. */
export const SPAM_CHANGED = 'meshcore-spam-changed';
export function announceSpam(s: SpamSettings): void {
  window.dispatchEvent(new CustomEvent(SPAM_CHANGED, { detail: s }));
}

export const EMPTY_SPAM: SpamSettings = { mode: 'off', rules: [], allowed: [], next_id: 1, rev: 0 };

export const COND_TYPES: Record<CondType, string> = {
  phrase: 'Word or phrase', regex: 'Regex (advanced)', name: 'Sender name', key: 'Sender key',
};
export const KIND_LABELS: Record<ChatKind, [string, string]> = {
  channel: ['Channels', 'All channels'], room: ['Rooms', 'All rooms'], dm: ['DMs', 'All DMs'],
};

let nodeSeq = 1;
/** Client-side ids for editing (the server ignores them). */
export function withIds<T extends SpamNode>(n: T): T {
  n.id = nodeSeq++;
  if (n.kind === 'group') n.children.forEach(withIds);
  return n;
}
export function newCond(type: CondType = 'phrase', value = ''): SpamCond & { kind: 'row' } {
  return { kind: 'row', id: nodeSeq++, type, value, match: 'contains', not: false };
}
export function newGroup(op: 'and' | 'or', children: SpamNode[] = []): SpamGroup {
  return { kind: 'group', id: nodeSeq++, op, children };
}
export const rowsOf = (n: SpamNode): SpamCond[] => (n.kind === 'group' ? n.children.flatMap(rowsOf) : [n]);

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

/** null = nothing usable in this node; otherwise whether it matches. */
export function nodeHit(n: SpamNode, t: SpamTarget): boolean | null {
  if (n.kind !== 'group') return condValid(n) ? condMatch(n, t) : null;
  const rs = n.children.map((c) => nodeHit(c, t)).filter((x): x is boolean => x !== null);
  if (!rs.length) return null;
  return n.op === 'and' ? rs.every(Boolean) : rs.some(Boolean);
}
/** The rows that made a matching node match (for "Blocked by …"). */
function why(n: SpamNode, t: SpamTarget): SpamCond[] {
  if (n.kind !== 'group') return [n];
  const kids = n.children.filter((c) => nodeHit(c, t) !== null);
  if (n.op === 'and') return kids.flatMap((c) => why(c, t));
  const first = kids.find((c) => nodeHit(c, t) === true);
  return first ? why(first, t) : [];
}

/** The conditions that made the rule match, or null. Ignores `on`. */
export function ruleMatch(r: SpamRule, t: SpamTarget): SpamCond[] | null {
  if (t.outgoing || !inScope(r.scope, t)) return null;
  return nodeHit(r.root, t) === true ? why(r.root, t) : null;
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
export function nodePlain(n: SpamNode, top = true): string {
  if (n.kind !== 'group') return condLabel(n);
  const parts = n.children.map((c) => nodePlain(c, false));
  const s = parts.join(n.op === 'and' ? ' AND ' : ' OR ');
  return top || parts.length === 1 ? s : `(${s})`;
}
export const rulePlain = (r: SpamRule) => nodePlain(r.root);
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

/** "Rule N" with the lowest free N (the server does the same). */
export function nextRuleName(rules: SpamRule[]): string {
  const used = new Set(rules.map((r) => r.name.trim().toLowerCase()));
  let n = 1;
  while (used.has(`rule ${n}`)) n++;
  return `Rule ${n}`;
}
export const nameTaken = (rules: SpamRule[], name: string, exceptId?: number) =>
  !!name.trim() && rules.some((r) => r.id !== exceptId && r.name.trim().toLowerCase() === name.trim().toLowerCase());

export const usesName = (r: SpamRule) => rowsOf(r.root).some((c) => c.type === 'name' && !c.not);

/** Older stored rules (`groups`: OR of AND lists) → a root group. */
export function normaliseRule(r: SpamRule & { groups?: SpamCond[][] }): SpamRule {
  if (!r.root && r.groups) {
    r.root = { kind: 'group', op: 'or', children: r.groups.map((g) => (g.length === 1
      ? { ...g[0], kind: 'row' as const }
      : { kind: 'group' as const, op: 'and' as const, children: g.map((c) => ({ ...c, kind: 'row' as const })) })) };
    delete r.groups;
  }
  withIds(r.root);
  return r;
}

/** Chats from the panel's conversations, for "Applies to". */
export function spamChatsFrom(conversations: Array<Record<string, unknown>>): ScopeChat[] {
  return conversations.flatMap((c): ScopeChat[] => {
    if (!('pubkey_prefix' in c)) {
      const idx = String(c.channel_idx);
      return [{ id: idx, kind: 'channel', name: (c.name as string) || `Channel ${idx}` }];
    }
    if (c.type === 2) return []; // repeaters don't chat
    const id = c.pubkey_prefix as string;
    return [{ id, kind: c.type === 3 ? 'room' : 'dm', name: (c.adv_name as string) || id }];
  });
}
