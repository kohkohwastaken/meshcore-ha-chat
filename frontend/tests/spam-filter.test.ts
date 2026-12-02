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
