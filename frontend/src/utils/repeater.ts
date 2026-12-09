/**
 * Pure helpers for the Repeaters tab: what needs attention, clock drift,
 * radio-setting checks and the message allowance wording. Limits match the
 * MeshCore firmware (see custom_components/meshcore_chat/repeater_settings.py).
 */
import type { MeshAllowance } from '../api';

export interface RadioSettings { freq: number; bw: number; sf: number; cr: number }
export interface RadioForm extends RadioSettings {
  tx: number; repeat: boolean; advert_interval: number; flood_advert_interval: number; flood_max: number;
}

export const BANDWIDTHS = [7.8, 10.4, 15.6, 20.8, 31.25, 41.7, 62.5, 125, 250, 500];

/**
 * The error flags a repeater (or companion) reports in its status: what
 * MeshCore calls `err_events` and meshcore_py `full_evts`. Not a count: since
 * firmware 1.6.1 each bit is set the first time something happens and stays
 * set until a restart or Clear stats. `warn` ones mean traffic suffered;
 * a channel-busy timeout just means it waited over 4 s, then sent anyway.
 */
export const ERR_FLAGS: Array<{ bit: number; name: string; short: string; level: 'warn' | 'info'; what: string }> = [
  { bit: 1, name: 'Queue full', short: 'queue full', level: 'warn', what: 'it ran out of room for packets and dropped one' },
  { bit: 2, name: 'Channel-busy timeout', short: 'channel busy', level: 'info', what: 'it heard traffic for over 4 seconds before a transmit, then sent anyway' },
  { bit: 4, name: 'Receive start timeout', short: 'radio stuck', level: 'warn', what: 'its radio took over 8 seconds to start listening again' },
];

/** The flags set in a status value (none for a missing or non-numeric one). */
export function decodeErrFlags(value: number | null | undefined): typeof ERR_FLAGS {
  if (typeof value !== 'number' || !Number.isFinite(value)) return [];
  return ERR_FLAGS.filter((f) => (value & f.bit) !== 0);
}

/**
 * Problems worth flagging on a repeater's card, most serious first. Error
 * flags count only when traffic suffered (queue full, radio stuck); a
 * channel-busy timeout is shown on the repeater itself, not as a problem.
 */
export function repeaterIssues(o: { online: boolean | null; battery: number | null; errFlags: number | null }): string[] {
  const out: string[] = [];
  if (o.online === false) out.push('offline');
  if (o.battery !== null && o.battery < 20) out.push('battery low');
  for (const f of decodeErrFlags(o.errFlags)) if (f.level === 'warn') out.push(f.short);
  return out;
}

export function issueLevel(issues: string[]): '' | 'warn' | 'err' {
  if (issues.includes('offline') || issues.includes('battery low')) return 'err';
  return issues.length ? 'warn' : '';
}

/** "about 2 min slow" / "3 min fast" / "In step". Negative drift = slow. */
export function describeDrift(driftS: number, exact: boolean): { text: string; slow: boolean; ok: boolean } {
  const m = Math.round(Math.abs(driftS) / 60);
  if (m < 1) return { text: 'In step', slow: false, ok: true };
  const amount = m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`;
  return { text: `${exact ? '' : 'about '}${amount} ${driftS < 0 ? 'slow' : 'fast'}`, slow: driftS < 0, ok: false };
}

/** Rough clock drift from the repeater's last advert: its own timestamp vs when
 *  the companion stored it. Only meaningful right after an advert. */
export function driftFromAdvert(lastAdvert?: number, lastmod?: number): number | null {
  if (!lastAdvert || !lastmod) return null;
  return lastAdvert - lastmod;
}

export function ago(secondsAgo: number): string {
  const m = Math.max(0, secondsAgo / 60);
  if (m < 1) return 'just now';
  if (m < 60) return `${Math.floor(m)} min ago`;
  if (m < 1440) return `${Math.floor(m / 60)} h ago`;
  return `${Math.floor(m / 1440)} d ago`;
}

export function every(seconds: number): string {
  if (seconds % 3600 === 0) return `every ${seconds / 3600} h`;
  if (seconds >= 3600) return `every ${(seconds / 3600).toFixed(1)} h`;
  return `every ${Math.round(seconds / 60)} min`;
}

/** Problems with a radio form, in plain words. Empty when it can be saved. */
export function radioFormErrors(f: RadioForm): string[] {
  const e: string[] = [];
  if (!(f.freq >= 150 && f.freq <= 2500)) e.push('Frequency must be 150–2500 MHz');
  if (!BANDWIDTHS.some((b) => Math.abs(b - f.bw) < 0.01)) e.push('Pick a bandwidth from the list');
  if (!(f.sf >= 5 && f.sf <= 12)) e.push('Spreading factor must be 5–12');
  if (!(f.cr >= 5 && f.cr <= 8)) e.push('Coding rate must be 5–8');
  if (!(f.tx >= 1 && f.tx <= 30)) e.push('TX power must be 1–30 dBm (check your board and local limits)');
  if (!(f.advert_interval === 0 || (f.advert_interval >= 60 && f.advert_interval <= 240))) e.push('Local advert must be 60–240 minutes, or 0 for off');
  if (!(f.flood_advert_interval === 0 || (f.flood_advert_interval >= 3 && f.flood_advert_interval <= 168))) e.push('Flood advert must be 3–168 hours, or 0 for off');
  if (!(f.flood_max >= 0 && f.flood_max <= 64)) e.push('Flood max hops can be up to 64');
  return e;
}

export function sameRadio(a: RadioSettings, b: RadioSettings): boolean {
  return Math.abs(a.freq - b.freq) < 0.0005 && Math.abs(a.bw - b.bw) < 0.01 && a.sf === b.sf && a.cr === b.cr;
}

/** "You have 7 left …" in plain words. */
export function allowanceSummary(a: MeshAllowance | null): string {
  if (!a || a.available == null) return 'Home Assistant limits how many messages it sends, so reads may pause briefly.';
  const pm = a.per_hour ? a.per_hour / 60 : 0;
  const per = !a.per_hour ? 'over time'
    : pm >= 1 ? `${Number.isInteger(pm) ? pm : pm === 1.5 ? '1½' : pm.toFixed(1)} a minute`
    : `1 every ${Math.round(60 / a.per_hour)} min`;
  const left = `${a.available} of ${a.capacity ?? '?'} left, topping up ${per}.`;
  if (a.available >= 6) return `${left} Enough to read radio settings (6) and still send a direct message straight away.`;
  if (a.available >= 1) return `${left} A longer read will pause partway and finish as it tops up. A direct message can still go now.`;
  return `${left} Anything sent now waits until it tops up, including direct messages.`;
}

/** Region names as people write them: "#sa" ("*" stays "*"). */
export function hashName(name: string): string {
  return name === '*' || name.startsWith('#') ? name : `#${name}`;
}

/** The firmware's region list ("*^ F", then indented children) in plain words.
 *  Each line: indent = depth, name, "^" = home region (unused), " F" = floods repeated.
 *  The summary keeps the nesting: "#uk › #wales › #sa, #carmarthen". */
export function describeRegions(raw: string): { summary: string; regions: Array<{ name: string; depth: number; home: boolean; flood: boolean; parent: string }> } {
  const stack: string[] = [];
  const regions = String(raw || '').split('\n').filter((l) => l.trim()).map((l) => {
    const depth = l.length - l.trimStart().length;
    const m = l.trim().match(/^(.*?)(\^)?(\s+F)?$/);
    const name = (m?.[1] ?? l.trim()).trim();
    stack[depth] = name;
    return { name, depth, home: !!m?.[2], flood: !!m?.[3], parent: depth > 0 ? stack[depth - 1] : '' };
  });
  if (!regions.length) return { summary: '', regions };
  const all = regions.find((r) => r.name === '*');
  const named = regions.filter((r) => r.name !== '*');
  if (!named.length) return { summary: `All traffic · floods ${all?.flood ? 'repeated' : 'blocked'}`, regions };
  const label = (r: typeof regions[0]) => `${hashName(r.name)}${r.flood ? '' : ' (floods blocked)'}`;
  const byName = new Map(regions.map((r) => [r.name, r]));
  const path = (r: typeof regions[0]): string[] => {
    const out: string[] = [];
    for (let p = byName.get(r.parent); p && p.name !== '*'; p = byName.get(p.parent)) out.unshift(label(p));
    return out;
  };
  const leaves = named.filter((r) => !regions.some((c) => c.parent === r.name));
  const groups = new Map<string, string[]>();
  for (const leaf of leaves) {
    const key = path(leaf).join(' › ');
    groups.set(key, [...(groups.get(key) ?? []), label(leaf)]);
  }
  const parts = [...groups.entries()].map(([pre, ls]) => (pre ? `${pre} › ${ls.join(', ')}` : ls.join(', ')));
  return { summary: parts.join(' · ') + (all && !all.flood ? ' · other floods blocked' : ''), regions };
}
