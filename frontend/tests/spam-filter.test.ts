import { describe, it, expect } from 'vitest';
import { whyBlocked, ruleMatch, rulePlain, scopeText, condValid, newCond, type SpamRule, type SpamSettings, type SpamTarget } from '../src/utils/spam-filter';

const c = (type: any, value: string, extra: any = {}) => ({ ...newCond(type, value), ...extra });
const rule = (groups: any[][], scope: any = { all: true }, extra: any = {}): SpamRule => ({ id: 1, on: true, name: 'R', groups, scope, ...extra });
const set = (rules: SpamRule[], mode: any = 'line', allowed: string[] = []): SpamSettings => ({ mode, rules, allowed, next_id: 9, rev: 0 });
const t = (text: string, extra: Partial<SpamTarget> = {}): SpamTarget => ({ chatId: '0', kind: 'channel', text, sender: 'Bob', ...extra });

describe('spam filter matching', () => {
  it('contains vs whole word', () => {
    const r = rule([[c('phrase', 'sol')]]);
    expect(ruleMatch(r, t('my solar panel'))).toBeTruthy();
    const w = rule([[c('phrase', 'sol', { match: 'word' })]]);
    expect(ruleMatch(w, t('my solar panel'))).toBeNull();
    expect(ruleMatch(w, t('buy SOL now!'))).toBeTruthy();
  });
  it('OR of AND groups, with NOT', () => {
    const r = rule([
      [c('phrase', 'meshcore.co.uk')],
      [c('key', 'c4d5'), c('phrase', 'nodes'), c('phrase', 'link in bio', { not: true })],
    ]);
    expect(ruleMatch(r, t('see meshcore.co.uk'))).toHaveLength(1);
    expect(ruleMatch(r, t('cheap nodes', { kind: 'room', key: 'c4d5e6' }))).toHaveLength(3);
    expect(ruleMatch(r, t('cheap nodes link in bio', { kind: 'room', key: 'c4d5e6' }))).toBeNull();
    expect(ruleMatch(r, t('cheap nodes'))).toBeNull(); // no key on channels
    expect(rulePlain(r)).toBe('contains "meshcore.co.uk" OR (key c4d5… AND contains "nodes" AND NOT contains "link in bio")');
  });
  it('scope by kind and by chat', () => {
    const r = rule([[c('phrase', 'x')]], { all: false, kinds: ['dm'], chats: [{ id: '3', kind: 'channel', name: '#uk' }] });
    expect(ruleMatch(r, t('x', { kind: 'dm', chatId: 'abc' }))).toBeTruthy();
    expect(ruleMatch(r, t('x', { chatId: '3' }))).toBeTruthy();
    expect(ruleMatch(r, t('x', { chatId: '4' }))).toBeNull();
    expect(scopeText(r.scope)).toBe('All DMs, #uk');
  });
  it('mode off, rule off, allowed, outgoing', () => {
    const r = rule([[c('phrase', 'btc')]]);
    expect(whyBlocked(set([r], 'off'), t('btc'))).toBeNull();
    expect(whyBlocked(set([r], 'off'), t('btc'), true)).toBeTruthy();
    expect(whyBlocked(set([{ ...r, on: false }]), t('btc'))).toBeNull();
    expect(whyBlocked(set([r], 'line', ['m1']), t('btc', { id: 'm1' }))).toBeNull();
    expect(whyBlocked(set([r]), t('btc', { outgoing: true }))).toBeNull();
    expect(whyBlocked(set([r]), t('btc'))?.rule.name).toBe('R');
  });
  it('bad regex never matches and is invalid', () => {
    expect(condValid(c('regex', '(['))).toBe(false);
    expect(ruleMatch(rule([[c('regex', '([')]]), t('(['))).toBeNull();
    expect(condValid(c('key', 'zz'))).toBe(false);
    expect(condValid(c('regex', '(a+)+$'))).toBe(false);
    expect(condValid(c('regex', '(\\w*)*x'))).toBe(false);
    expect(condValid(c('regex', 't\\.me/\\w+'))).toBe(true);
  });
});
