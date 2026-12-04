import { describe, it, expect } from 'vitest';
import {
  whyBlocked, ruleMatch, rulePlain, scopeText, condValid, newCond, newGroup, normaliseRule, nextRuleName, nameTaken, spamChatsFrom,
  type SpamRule, type SpamSettings, type SpamTarget, type SpamNode,
} from '../src/utils/spam-filter';

const c = (type: any, value: string, extra: any = {}) => ({ ...newCond(type, value), ...extra });
const or = (...k: SpamNode[]) => newGroup('or', k);
const and = (...k: SpamNode[]) => newGroup('and', k);
const rule = (root: any, scope: any = { all: true }, extra: any = {}): SpamRule => ({ id: 1, on: true, name: 'R', root, scope, ...extra });
const set = (rules: SpamRule[], mode: any = 'line', allowed: string[] = []): SpamSettings => ({ mode, rules, allowed, next_id: 9, rev: 0 });
const t = (text: string, extra: Partial<SpamTarget> = {}): SpamTarget => ({ chatId: '0', kind: 'channel', text, sender: 'Bob', ...extra });

describe('spam filter matching', () => {
  it('contains vs whole word', () => {
    expect(ruleMatch(rule(or(c('phrase', 'sol'))), t('my solar panel'))).toBeTruthy();
    const w = rule(or(c('phrase', 'sol', { match: 'word' })));
    expect(ruleMatch(w, t('my solar panel'))).toBeNull();
    expect(ruleMatch(w, t('buy SOL now!'))).toBeTruthy();
  });

  it('nested groups (children of children) with NOT', () => {
    const r = rule(or(
      c('phrase', 'wadamesh.com'),
      and(or(c('phrase', 'trademark'), c('phrase', 'Kirby')), or(c('name', 'troll1'), c('name', 'troll2'))),
    ));
    expect(ruleMatch(r, t('see wadamesh.com'))).toHaveLength(1);
    expect(ruleMatch(r, t('Kirby again', { sender: 'troll2' }))?.map((x) => x.value)).toEqual(['Kirby', 'troll2']);
    expect(ruleMatch(r, t('Kirby again', { sender: 'Pete' }))).toBeNull();
    expect(rulePlain(r)).toBe('contains "wadamesh.com" OR ((contains "trademark" OR contains "Kirby") AND (name is "troll1" OR name is "troll2"))');
    const n = rule(and(c('key', 'c4d5'), c('phrase', 'link in bio', { not: true })));
    expect(ruleMatch(n, t('cheap nodes', { kind: 'room', key: 'c4d5e6' }))).toBeTruthy();
    expect(ruleMatch(n, t('cheap nodes link in bio', { kind: 'room', key: 'c4d5e6' }))).toBeNull();
  });

  it('empty rows are ignored rather than matching everything', () => {
    expect(ruleMatch(rule(or(c('phrase', ''))), t('anything'))).toBeNull();
    expect(ruleMatch(rule(and(c('phrase', 'x'), c('phrase', ''))), t('x'))).toBeTruthy();
  });

  it('scope by kind and by chat', () => {
    const r = rule(or(c('phrase', 'x')), { all: false, kinds: ['dm'], chats: [{ id: '3', kind: 'channel', name: '#uk' }] });
    expect(ruleMatch(r, t('x', { kind: 'dm', chatId: 'abc' }))).toBeTruthy();
    expect(ruleMatch(r, t('x', { chatId: '3' }))).toBeTruthy();
    expect(ruleMatch(r, t('x', { chatId: '4' }))).toBeNull();
    expect(scopeText(r.scope)).toBe('All DMs, #uk');
  });

  it('mode off, rule off, allowed, outgoing', () => {
    const r = rule(or(c('phrase', 'btc')));
    expect(whyBlocked(set([r], 'off'), t('btc'))).toBeNull();
    expect(whyBlocked(set([r], 'off'), t('btc'), true)).toBeTruthy();
    expect(whyBlocked(set([{ ...r, on: false }]), t('btc'))).toBeNull();
    expect(whyBlocked(set([r], 'line', ['m1']), t('btc', { id: 'm1' }))).toBeNull();
    expect(whyBlocked(set([r]), t('btc', { outgoing: true }))).toBeNull();
  });

  it('bad or risky regex never matches and is invalid', () => {
    expect(condValid(c('regex', '(['))).toBe(false);
    expect(condValid(c('regex', '(a+)+$'))).toBe(false);
    expect(condValid(c('key', 'zz'))).toBe(false);
    expect(condValid(c('regex', 't\\.me/\\w+'))).toBe(true);
  });

  it('converts old OR-of-AND rules', () => {
    const old: any = { id: 2, on: true, name: 'old', scope: { all: true }, groups: [[{ type: 'phrase', value: 'a', match: 'contains', not: false }], [{ type: 'phrase', value: 'b', match: 'contains', not: false }, { type: 'name', value: 'bob', match: 'contains', not: false }]] };
    const r = normaliseRule(old);
    expect(rulePlain(r)).toBe('contains "a" OR (contains "b" AND name is "bob")');
    expect(r.root.id).toBeTruthy();
  });

  it('Rule N names and uniqueness', () => {
    const rs = [rule(or(), undefined, { name: 'Rule 1' }), rule(or(), undefined, { id: 2, name: 'Spam' })];
    expect(nextRuleName(rs)).toBe('Rule 2');
    expect(nameTaken(rs, 'spam')).toBe(true);
    expect(nameTaken(rs, 'spam', 2)).toBe(false);
    expect(nameTaken(rs, '  ')).toBe(false);
  });

  it('chat list for Applies to', () => {
    expect(spamChatsFrom([{ channel_idx: 0, name: 'Public' }, { pubkey_prefix: 'ab', type: 3, adv_name: 'Room' }, { pubkey_prefix: 'cd', type: 2 }, { pubkey_prefix: 'ef', type: 1, adv_name: 'Sam' }]))
      .toEqual([{ id: '0', kind: 'channel', name: 'Public' }, { id: 'ab', kind: 'room', name: 'Room' }, { id: 'ef', kind: 'dm', name: 'Sam' }]);
  });
});

import { exportJson, parseImport, badChars } from '../src/utils/spam-filter';

const ODD = [
  'he said "hi"', "it's", 'back\\slash \\n \\u0041', 'C:\\temp\\', '<script>alert(1)</script>', '${x} `tick`',
  '50% off (today) [only] {now} *wow* +1 ?? ^^ $$ | a.b', '🚀🔥 free 👍🏽', 'Ünïcödé ß', 'مرحبا', 'שלום', '日本語テキスト',
  'zero\u200bwidth', 'tab\there', 'line\nbreak', '\\\\', '"\'`', '-- ; DROP TABLE x', '../../etc/passwd', '%00%0a',
];

describe('odd characters in filters', () => {
  it('phrase "contains" and "whole word" match them literally', () => {
    for (const v of ODD) {
      const msg = t(`before ${v} after`);
      expect(ruleMatch(rule(or(c('phrase', v))), msg), `contains ${JSON.stringify(v)}`).toBeTruthy();
      expect(ruleMatch(rule(or(c('phrase', v, { match: 'word' }))), msg), `word ${JSON.stringify(v)}`).toBeTruthy();
      expect(ruleMatch(rule(or(c('phrase', v))), t('nothing to see')), `no false hit ${JSON.stringify(v)}`).toBeNull();
    }
  });
  it('sender names with odd characters match exactly', () => {
    for (const v of ['8(WQ8/AK', 'PHG£U=58', '<0CE0=R%', '#9LG(453', 'a"b\\c', '🚀 Bot']) {
      expect(ruleMatch(rule(or(c('name', v))), t('x', { sender: v }))).toBeTruthy();
      expect(ruleMatch(rule(or(c('name', v))), t('x', { sender: v + 'x' }))).toBeNull();
    }
  });
  it('regex special characters in a phrase are not treated as regex', () => {
    expect(ruleMatch(rule(or(c('phrase', 'a.b'))), t('axb'))).toBeNull();
    expect(ruleMatch(rule(or(c('phrase', '.*'))), t('anything'))).toBeNull();
    expect(ruleMatch(rule(or(c('phrase', '.*', { match: 'word' }))), t('anything'))).toBeNull();
  });
  it('control characters and broken emoji halves are refused, everything else allowed', () => {
    for (const v of ODD) expect(badChars(v), JSON.stringify(v)).toBe(false);
    expect(badChars('a\u0000b')).toBe(true);
    expect(badChars('a\u0007b')).toBe(true);
    expect(badChars('half \ud83d emoji')).toBe(true);
    expect(badChars('🚀')).toBe(false);
    expect(condValid(c('phrase', 'a\u0000b'))).toBe(false);
  });
});

describe('export and import', () => {
  const root = or(c('phrase', 'wadamesh.com'), and(or(c('phrase', 'he said "hi"'), c('regex', 't\\.me/\\w+')), c('name', '<0CE0=R%', { not: true })), c('phrase', '🚀 back\\slash', { match: 'word' }));
  it('round-trips a nested rule with odd characters exactly', () => {
    const { json } = exportJson(root, 'Trolls "and" co', { all: false, kinds: ['channel'], chats: [{ id: '3', kind: 'dm', name: 'Sam' }] });
    const r = parseImport(json);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows).toBe(5);
    expect(r.share.name).toBe('Trolls "and" co');
    expect(r.share.scope).toEqual({ all: false, kinds: ['channel'], chats: [] });
    expect(rulePlain({ id: 1, on: true, name: '', root: r.share.root, scope: { all: true } })).toBe(rulePlain({ id: 1, on: true, name: '', root, scope: { all: true } }));
  });
  it('says how many picked chats were left out', () => {
    expect(exportJson(root, 'x', { all: false, kinds: ['channel'], chats: [{ id: '3', kind: 'dm', name: 'Sam' }, { id: '0', kind: 'channel', name: 'Public' }] }).droppedChats).toBe(1);
    expect(exportJson(root).json).not.toContain('"id"');
  });
  it('accepts a bare group', () => {
    expect(parseImport(JSON.stringify({ kind: 'group', op: 'or', children: [{ kind: 'row', type: 'phrase', value: 'x' }] })).ok).toBe(true);
  });
  it.each([
    ['not json', '{oops', "isn't valid JSON"],
    ['wrong kind', '{"kind":"something-else","root":{}}', "doesn't look like"],
    ['newer version', JSON.stringify({ kind: 'meshcore-chat-spam-filter', version: 2, root: { kind: 'group', op: 'or', children: [] } }), 'newer version'],
    ['unknown type', JSON.stringify({ root: { kind: 'group', op: 'or', children: [{ kind: 'row', type: 'script', value: 'x' }] } }), 'unknown filter type'],
    ['non-text value', JSON.stringify({ root: { kind: 'group', op: 'or', children: [{ kind: 'row', type: 'phrase', value: { a: 1 } }] } }), "isn't text"],
    ['risky regex', JSON.stringify({ root: { kind: 'group', op: 'or', children: [{ kind: 'row', type: 'regex', value: '(a+)+$' }] } }), "regex that isn't allowed"],
    ['control char', JSON.stringify({ root: { kind: 'group', op: 'or', children: [{ kind: 'row', type: 'phrase', value: 'a\u0000b' }] } }), "can't be stored"],
    ['too deep', JSON.stringify({ root: { kind: 'group', op: 'or', children: [{ kind: 'group', op: 'and', children: [{ kind: 'group', op: 'or', children: [{ kind: 'group', op: 'and', children: [{ kind: 'group', op: 'or', children: [{ kind: 'row', type: 'phrase', value: 'x' }] }] }] }] }] } }), 'levels deep'],
    ['empty', JSON.stringify({ root: { kind: 'group', op: 'or', children: [] } }), 'no filters'],
    ['huge', 'x'.repeat(300 * 1024), 'too big'],
  ])('refuses %s', (_n, text, msg) => {
    const r = parseImport(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(msg);
  });
  it('ignores __proto__ and other extra keys', () => {
    const r = parseImport('{"__proto__":{"polluted":1},"root":{"kind":"group","op":"or","extra":1,"children":[{"kind":"row","type":"phrase","value":"x","onclick":"alert(1)"}]}}');
    expect(r.ok).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    if (r.ok) expect(Object.keys(r.share.root.children[0]).sort()).toEqual(['id', 'kind', 'match', 'not', 'type', 'value']);
  });
});
