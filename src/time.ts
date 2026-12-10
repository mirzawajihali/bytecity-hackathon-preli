// All timestamps are "YYYY-MM-DDTHH:MM:SS+06:00" (Dhaka time).

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= days;
}

export function isTimestamp(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const m = TS_RE.exec(v);
  if (!m) return false;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  return validDate(y, mo, d) && h < 24 && mi < 60 && s < 60;
}

export function isDate(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  return validDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

export function toMs(ts: string): number {
  return Date.parse(ts);
}

// Local Dhaka hour, read straight from the string.
export function dhakaHour(ts: string): number {
  return Number(ts.slice(11, 13));
}

// "2026-12-10T23" style key for the hold-capacity hour.
export function hourKey(ts: string): string {
  return ts.slice(0, 13);
}

// Calendar days between a YYYY-MM-DD date and the Dhaka date of ts.
export function daysBetween(date: string, ts: string): number {
  const a = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10));
  const b = Date.UTC(+ts.slice(0, 4), +ts.slice(5, 7) - 1, +ts.slice(8, 10));
  return Math.round((b - a) / 86400000);
}

export function minutesBetween(fromMs: number, toMs: number): number {
  return Math.floor((toMs - fromMs) / 60000);
}
