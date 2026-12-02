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

/** Problems worth flagging on a repeater's card, most serious first. */
export function repeaterIssues(o: { online: boolean | null; battery: number | null; faults: number }): string[] {
  const out: string[] = [];
  if (o.online === false) out.push('offline');
  if (o.battery !== null && o.battery < 20) out.push('battery low');
  if (o.faults > 0) out.push('fault');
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
  const per = a.per_hour ? (a.per_hour >= 60 ? `${Math.round(a.per_hour / 60)} a minute` : `1 every ${Math.round(60 / a.per_hour)} min`) : 'over time';
  const left = `${a.available} of ${a.capacity ?? '?'} left, topping up ${per}.`;
  if (a.available >= 6) return `${left} Enough to read radio settings (6) and still send a chat message straight away.`;
  if (a.available >= 1) return `${left} A longer read will pause partway and finish as it tops up. A chat message can still go now.`;
  return `${left} Anything sent now waits until it tops up, including chat messages.`;
}

/** The firmware's region list ("*^ F", then indented children) in plain words.
 *  Each line: indent = depth, name, "^" = home region, " F" = floods repeated. */
export function describeRegions(raw: string): { summary: string; regions: Array<{ name: string; depth: number; home: boolean; flood: boolean }> } {
  const regions = String(raw || '').split('\n').filter((l) => l.trim()).map((l) => {
    const depth = l.length - l.trimStart().length;
    const m = l.trim().match(/^(.*?)(\^)?(\s+F)?$/);
    return { name: (m?.[1] ?? l.trim()).trim(), depth, home: !!m?.[2], flood: !!m?.[3] };
  });
  if (!regions.length) return { summary: '', regions };
  const named = regions.filter((r) => r.name !== '*');
  const all = regions.find((r) => r.name === '*');
  if (!named.length) return { summary: `All traffic · floods ${all?.flood ? 'repeated' : 'blocked'}`, regions };
  const parts = named.map((r) => `${r.name}${r.home ? ' (home)' : ''}${r.flood ? '' : ' · floods blocked'}`);
  const other = all && !all.flood ? ' · other floods blocked' : '';
  return { summary: parts.join(', ') + other, regions };
}
