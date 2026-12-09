/**
 * What a repeater's command log means for the user: which entries, if any,
 * still need their attention.
 *
 * Requests go over the mesh, so an unanswered one is normal now and then.
 * Only a change that may not have applied is worth flagging:
 * - a read (get …, region, board …) that got no reply leaves nothing half
 *   done: it's shown quietly, never counted;
 * - anything a later identical request did manage is history ("worked on
 *   retry");
 * - a change (set …, password, region put/remove/…, reboot, clear stats,
 *   clock sync) that got no reply or was rejected stays open until that
 *   setting is changed successfully or read back as applied.
 */
import type { RepeaterLogLine } from '../api';

export type LogStatus =
  | { kind: 'ok' }
  | { kind: 'quiet'; note: string } // unanswered read, dropped late reply
  | { kind: 'fixed'; note: string } // failed, but a later attempt worked
  | { kind: 'open'; note: string; why: 'not confirmed' | 'rejected' | 'not applied' };

const CHECK = /^\(check after no reply\) (.+)$/;
/** Actions with a lasting effect; advert and discover only send something out. */
const LASTING_ACTIONS = new Set(['reboot', 'clear stats', 'clock sync']);

/**
 * The setting a change command alters (as the server's read-back check names
 * it, where there is one), or null when the command only reads.
 */
export function changeKey(cmd: string): string | null {
  const c = cmd.trim().toLowerCase().replace(/\s+/g, ' ');
  if (CHECK.test(c)) return null;
  let m = /^set ([a-z0-9._]+)\b/.exec(c);
  if (m) return m[1].replace(/\./g, ' ');
  if (/^password\b/.test(c)) return 'password';
  if (LASTING_ACTIONS.has(c)) return c;
  if (/^gps advert \S/.test(c)) return 'gps advert';
  if (/^gps (on|off)\b/.test(c)) return 'gps';
  if (/^region default \S/.test(c)) return 'default scope';
  if ((m = /^region (put|remove|allowf|denyf|home) (\S+)/.exec(c))) return `region ${m[1]} ${m[2]}`;
  if (/^region save\b/.test(c)) return 'region save';
  return null;
}

const timeOf = (t: number) => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** A status for every line (same order), and how many changes still need checking. */
export function assessLog(lines: RepeaterLogLine[]): { status: LogStatus[]; open: number } {
  const status: LogStatus[] = lines.map(() => ({ kind: 'ok' }));
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.k === 'ok') continue;
    if (l.k === 'drop') { status[i] = { kind: 'quiet', note: '' }; continue; }
    const check = CHECK.exec(l.cmd.trim());
    if (check) { status[i] = { kind: 'quiet', note: '' }; continue; } // the verdict is applied to the change itself
    const key = changeKey(l.cmd);
    const cmd = l.cmd.trim().toLowerCase();
    // Did a later identical request (or, for a change, any later successful change of that setting) work?
    let fixedAt: number | null = null;
    let notApplied = false;
    for (let j = i + 1; j < lines.length; j++) {
      const n = lines[j];
      const nc = CHECK.exec(n.cmd.trim());
      if (key && nc && nc[1].trim().toLowerCase() === key) {
        if (n.k === 'ok') { fixedAt = n.t; break; }
        if (/not applied/i.test(n.res)) notApplied = true;
        continue;
      }
      if (n.k !== 'ok') continue;
      if (key ? changeKey(n.cmd) === key : n.cmd.trim().toLowerCase() === cmd) { fixedAt = n.t; break; }
    }
    if (fixedAt !== null) {
      status[i] = { kind: 'fixed', note: key ? `applied after all, confirmed ${timeOf(fixedAt)}` : `worked on retry, ${timeOf(fixedAt)}` };
    } else if (!key) {
      status[i] = { kind: 'quiet', note: 'no harm done: only a read' };
    } else if (notApplied) {
      status[i] = { kind: 'open', why: 'not applied', note: 'read back: not applied. Try the change again' };
    } else if (/gave up/i.test(l.res)) {
      status[i] = { kind: 'open', why: 'not applied', note: 'never sent (the mesh was busy). Try again' };
    } else if (l.k === 'err' && !/no reply/i.test(l.res)) {
      status[i] = { kind: 'open', why: 'rejected', note: 'rejected. Not applied' };
    } else {
      status[i] = { kind: 'open', why: 'not confirmed', note: 'may or may not have applied. Read it or try again' };
    }
  }
  return { status, open: status.filter((s) => s.kind === 'open').length };
}

/** "1 change not confirmed", "2 changes to check" … for the log's header. */
export function openSummary(status: LogStatus[]): string {
  const open = status.filter((s): s is Extract<LogStatus, { kind: 'open' }> => s.kind === 'open');
  if (!open.length) return '';
  const whys = new Set(open.map((s) => s.why));
  if (whys.size === 1) {
    const why = [...whys][0];
    return `${open.length} change${open.length === 1 ? '' : 's'} ${why === 'rejected' ? 'rejected' : why === 'not applied' ? 'not applied' : 'not confirmed'}`;
  }
  return `${open.length} changes to check`;
}
