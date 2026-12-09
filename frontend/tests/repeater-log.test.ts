import { describe, it, expect } from 'vitest';
import { assessLog, changeKey, openSummary } from '../src/utils/repeater-log';
import type { RepeaterLogLine } from '../src/api';

const L = (t: number, cmd: string, k: RepeaterLogLine['k'], res = k === 'ok' ? 'OK' : 'no reply'): RepeaterLogLine => ({ t, cmd, res, k, src: '', who: '', x: '' });

describe('repeater command log', () => {
  it('reads changes apart from reads', () => {
    expect(changeKey('set radio 869.525,62.5,8,8')).toBe('radio');
    expect(changeKey('set advert.interval 120')).toBe('advert interval');
    expect(changeKey('password …')).toBe('password');
    expect(changeKey('region put #kent')).toBe('region put #kent');
    expect(changeKey('region default #kent')).toBe('default scope');
    expect(changeKey('reboot')).toBe('reboot');
    expect(changeKey('gps advert on')).toBe('gps advert');
    for (const read of ['region', 'region default', 'get radio', 'board', 'gps', 'gps advert', 'clock', 'advert', '(check after no reply) radio']) {
      expect(changeKey(read)).toBeNull();
    }
  });

  it('a real log: unanswered reads, later answered, need nothing', () => {
    const { status, open } = assessLog([
      L(1, 'region', 'warn'), L(2, 'region', 'warn'), L(3, 'region', 'ok', '*^ F'),
      L(4, 'region default', 'warn'), L(5, 'region default', 'ok', 'default scope is <null>'),
    ]);
    expect(open).toBe(0);
    expect(status.map((s) => s.kind)).toEqual(['fixed', 'fixed', 'ok', 'fixed', 'ok']);
  });

  it('an unanswered read never retried is quiet, not a problem', () => {
    expect(assessLog([L(1, 'get radio', 'warn')]).status[0].kind).toBe('quiet');
  });

  it('an unanswered change stays open until that setting is changed or read back as applied', () => {
    const lines = [L(1, 'set tx 22', 'warn')];
    expect(openSummary(assessLog(lines).status)).toBe('1 change not confirmed');
    expect(assessLog([...lines, L(2, 'set tx 20', 'ok')]).open).toBe(0); // a later change of tx settles it
    expect(assessLog([...lines, L(2, '(check after no reply) tx', 'ok', 'read back: applied ✓')]).open).toBe(0);
    const no = assessLog([...lines, L(2, '(check after no reply) tx', 'warn', 'read back: NOT applied')]);
    expect(no.open).toBe(1);
    expect(openSummary(no.status)).toBe('1 change not applied');
  });

  it('a rejected change, and one never sent, are open; other settings don\'t settle them', () => {
    const r = assessLog([L(1, 'set radio 1,2,3,4', 'err', 'Error: bad params'), L(2, 'reboot', 'err', 'gave up waiting for its turn'), L(3, 'set tx 20', 'ok')]);
    expect(r.open).toBe(2);
    expect(openSummary(r.status)).toBe('2 changes to check');
  });
});
