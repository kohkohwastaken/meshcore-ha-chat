import { describe, it, expect } from 'vitest';
import { decodeErrFlags, repeaterIssues, issueLevel, describeDrift, radioFormErrors, sameRadio, allowanceSummary, every } from '../src/utils/repeater';

describe('repeater helpers', () => {
  it('flags offline, low battery and faults, worst first', () => {
    expect(repeaterIssues({ online: false, battery: 8, errFlags: 1 })).toEqual(['offline', 'battery low', 'queue full']);
    expect(issueLevel(['queue full'])).toBe('warn');
    expect(issueLevel(['battery low'])).toBe('err');
    expect(repeaterIssues({ online: true, battery: null, errFlags: 0 })).toEqual([]);
  });
  it('describes clock drift to the minute', () => {
    expect(describeDrift(-130, false)).toMatchObject({ text: 'about 2 min slow', slow: true });
    expect(describeDrift(190, true).text).toBe('3 min fast');
    expect(describeDrift(20, true).ok).toBe(true);
  });
  it('checks radio limits like the firmware', () => {
    const ok = { freq: 869.618, bw: 62.5, sf: 8, cr: 8, tx: 22, repeat: true, advert_interval: 120, flood_advert_interval: 12, flood_max: 64 };
    expect(radioFormErrors(ok)).toEqual([]);
    expect(radioFormErrors({ ...ok, advert_interval: 30 })).toHaveLength(1);
    expect(radioFormErrors({ ...ok, advert_interval: 0, flood_advert_interval: 0 })).toEqual([]);
    expect(radioFormErrors({ ...ok, bw: 63, flood_max: 65 })).toHaveLength(2);
    expect(sameRadio(ok, { freq: 869.618, bw: 62.5, sf: 9, cr: 8 })).toBe(false);
  });
  it('explains the allowance in plain words', () => {
    expect(allowanceSummary({ policy: 'governed', available: 7, capacity: 10, per_hour: 60 })).toContain('1 a minute');
    expect(allowanceSummary({ policy: 'governed', available: 30, capacity: 30, per_hour: 90 })).toContain('1½ a minute');
    expect(allowanceSummary({ policy: 'legacy', available: 0, capacity: 20, per_hour: 30 })).toContain('1 every 2 min');
    expect(every(7200)).toBe('every 2 h');
  });
});

import { describeRegions } from '../src/utils/repeater';
describe('regions', () => {
  it('reads the firmware shorthand', () => {
    expect(describeRegions('*^ F').summary).toBe('All traffic · floods repeated');
    expect(describeRegions('* F\n uk F\n  wales F\n   sa^ F\n   carmarthen F').summary).toBe('#uk › #wales › #sa, #carmarthen');
    expect(describeRegions('* F\n uk F\n  kent F\n  essex').summary).toBe('#uk › #kent, #essex (floods blocked)');
    expect(describeRegions('*\n sa F').summary).toBe('#sa · other floods blocked');
  });
});

describe('repeater error flags', () => {
  it('is flags, not a count: 2 is a channel-busy timeout and not a problem', () => {
    expect(decodeErrFlags(2).map((f) => f.name)).toEqual(['Channel-busy timeout']);
    expect(repeaterIssues({ online: true, battery: 90, errFlags: 2 })).toEqual([]);
  });
  it('names each flag set, and only dropped packets or a stuck radio count as problems', () => {
    expect(decodeErrFlags(7).map((f) => f.short)).toEqual(['queue full', 'channel busy', 'radio stuck']);
    expect(repeaterIssues({ online: true, battery: null, errFlags: 7 })).toEqual(['queue full', 'radio stuck']);
    expect(decodeErrFlags(0)).toEqual([]);
    expect(decodeErrFlags(null)).toEqual([]);
    expect(decodeErrFlags(NaN)).toEqual([]);
  });
});
