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
  if (!v || badChars(v)) return false;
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

// ── Sharing rules and groups as JSON ──

/** Same characters the server refuses: control characters and broken emoji halves. */
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
export const badChars = (s: string) => BAD_CHARS.test(s);

export const SHARE_KIND = 'meshcore-chat-spam-filter';
export interface SpamShare {
  kind: typeof SHARE_KIND;
  version: 1;
  name?: string;
  /** "All chats" or whole kinds only. Picked chats belong to one install, so they aren't shared. */
  scope?: SpamScope;
  root: SpamGroup;
}

function plain(n: SpamNode): SpamNode {
  if (n.kind === 'group') return { kind: 'group', op: n.op, children: n.children.map(plain) };
  const { type, value, match, not } = n;
  return { kind: 'row', type, value, match, not };
}

/** A rule (or one group of it) as shareable JSON text. */
export function exportJson(root: SpamGroup, name?: string, scope?: SpamScope): { json: string; droppedChats: number } {
  let shared: SpamScope | undefined;
  let droppedChats = 0;
  if (scope) {
    droppedChats = scope.all ? 0 : (scope.chats ?? []).filter((c) => !(scope.kinds ?? []).includes(c.kind)).length;
    shared = scope.all ? { all: true } : { all: false, kinds: scope.kinds ?? [] };
  }
  const out: SpamShare = { kind: SHARE_KIND, version: 1, ...(name ? { name } : {}), ...(shared ? { scope: shared } : {}), root: plain(root) as SpamGroup };
  return { json: JSON.stringify(out, null, 2), droppedChats };
}

const MAX_IMPORT = 256 * 1024;
/**
 * Pasted or loaded JSON → a checked rule tree, or a reason it can't be used.
 * Accepts our export, a bare group, or a whole rule. Never runs anything:
 * values are only kept as text, and regexes are checked like typed ones.
 */
export function parseImport(text: string): { ok: true; share: SpamShare; rows: number } | { ok: false; error: string } {
  if (text.length > MAX_IMPORT) return { ok: false, error: 'That is too big to be a spam filter (over 256 KB).' };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, error: "That isn't valid JSON. Paste the whole text you were given, from { to }." }; }
  if (!raw || typeof raw !== 'object') return { ok: false, error: "That doesn't look like a spam filter." };
  const o = raw as Record<string, unknown>;
  if (o.kind && o.kind !== SHARE_KIND && o.kind !== 'group') return { ok: false, error: "That doesn't look like a MeshCore Chat spam filter." };
  if (o.version && o.version !== 1) return { ok: false, error: 'That was made by a newer version of MeshCore Chat. Update first.' };
  const rootIn = (o.root ?? (o.kind === 'group' ? o : undefined)) as unknown;
  let rows = 0;
  const node = (n: unknown, depth: number): SpamNode | string => {
    if (!n || typeof n !== 'object') return 'a filter that isn\'t valid';
    const x = n as Record<string, unknown>;
    if (x.kind === 'group') {
      if (depth >= MAX_DEPTH) return `groups nested more than ${MAX_DEPTH} levels deep`;
      if (x.op !== 'and' && x.op !== 'or') return 'a group that isn\'t And or Or';
      if (!Array.isArray(x.children)) return 'a group without filters';
      const kids: SpamNode[] = [];
      for (const c of x.children) { const k = node(c, depth + 1); if (typeof k === 'string') return k; kids.push(k); }
      return { kind: 'group', op: x.op, children: kids };
    }
    if (!['phrase', 'regex', 'name', 'key'].includes(x.type as string)) return `an unknown filter type (${String(x.type).slice(0, 20)})`;
    if (typeof x.value !== 'string') return 'a filter whose value isn\'t text';
    if (badChars(x.value)) return 'a filter with a character that can\'t be stored';
    if (x.value.trim().length > 200) return 'a filter longer than 200 characters';
    const c: SpamCond = { type: x.type as CondType, value: x.value.trim(), match: x.match === 'word' ? 'word' : 'contains', not: x.not === true };
    if (!condValid(c)) return c.type === 'regex' ? `a regex that isn't allowed (${c.value.slice(0, 40)})` : c.type === 'key' ? 'a key that isn\'t hex' : 'an empty filter';
    rows++;
    if (rows > 1000) return 'more than 1000 filters';
    return { kind: 'row', ...c };
  };
  const root = node(rootIn, 0);
  if (typeof root === 'string') return { ok: false, error: `It has ${root}.` };
  if (root.kind !== 'group' || !rows) return { ok: false, error: 'It has no filters.' };
  let name = typeof o.name === 'string' ? o.name.trim().slice(0, 80) : undefined;
  if (name && badChars(name)) name = undefined;
  let scope: SpamScope | undefined;
  const sc = o.scope as SpamScope | undefined;
  if (sc && typeof sc === 'object') scope = sc.all ? { all: true } : { all: false, kinds: (sc.kinds ?? []).filter((k) => k === 'channel' || k === 'room' || k === 'dm'), chats: [] };
  withIds(root);
  return { ok: true, share: { kind: SHARE_KIND, version: 1, name, scope, root }, rows };
}
