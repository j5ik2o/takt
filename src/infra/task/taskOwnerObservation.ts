import { getTaskProcessIdentity } from './taskProcessIdentity.js';

export type OwnerObservation =
  | { kind: 'dead'; evidence: 'no_process' | 'start_time_differs' }
  | { kind: 'alive' }
  | { kind: 'unknown'; reason: 'no_owner_pid' | 'no_start_time' | 'unrecognised_start_time'
      | 'probe_failed' | 'start_time_unavailable' };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PS_START = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +([1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d) ([1-9]\d{3})$/;

export function parseTaskStartTime(text: string): number | undefined {
  const match = PS_START.exec(text);
  if (!match) return undefined;
  const [, weekday, month, day, hour, minute, second, year] = match;
  const monthIndex = MONTHS.findIndex((name) => name === month);
  const date = new Date(Date.UTC(Number(year), monthIndex, Number(day), Number(hour), Number(minute), Number(second)));
  if (date.getUTCMonth() !== monthIndex || WEEKDAYS[date.getUTCDay()] !== weekday) return undefined;
  return date.getTime() / 1000;
}

function probe(pid: number): 'present' | 'dead' | 'unknown' {
  try {
    process.kill(pid, 0);
    return 'present';
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      if (error.code === 'ESRCH') return 'dead';
      if (error.code === 'EPERM') return 'present';
    }
    return 'unknown';
  }
}

export function observeTaskOwner(
  pid: number | null | undefined, startTime: string | null | undefined,
): OwnerObservation {
  if (pid == null || !Number.isSafeInteger(pid) || pid <= 0) return { kind: 'unknown', reason: 'no_owner_pid' };
  const presence = probe(pid);
  if (presence === 'dead') return { kind: 'dead', evidence: 'no_process' };
  if (presence === 'unknown') return { kind: 'unknown', reason: 'probe_failed' };
  if (startTime == null) return { kind: 'unknown', reason: 'no_start_time' };
  const saved = parseTaskStartTime(startTime);
  if (saved === undefined) return { kind: 'unknown', reason: 'unrecognised_start_time' };
  const identity = getTaskProcessIdentity(pid);
  if (identity === undefined) {
    return probe(pid) === 'dead' ? { kind: 'dead', evidence: 'no_process' }
      : { kind: 'unknown', reason: 'start_time_unavailable' };
  }
  const current = parseTaskStartTime(identity.startTime);
  if (current === undefined) return { kind: 'unknown', reason: 'unrecognised_start_time' };
  return current === saved ? { kind: 'alive' } : { kind: 'dead', evidence: 'start_time_differs' };
}
