/**
 * Script time helpers (docs/overlays.md, "Time zones in scripts"): `ops.to_local`, `ops.from_local` and `ops.now_in`, answered
 * by the host (Node's `Intl` time zone data, real DST rules), so scripts need no datetime/zoneinfo. Zones are IANA
 * names (`Europe/Berlin`, `America/New_York`, `UTC`); an unknown zone is refused with a clear error.
 */

/** The host time helpers, as `ops.<name>` functions. */
export const TIME_OPS = ['to_local', 'from_local', 'now_in'] as const;
export type TimeOp = (typeof TIME_OPS)[number];

/** At most this many timestamps per call (a list argument). */
export const TIME_LIST_MAX = 1000;
/** At most this many conversions per script run (each item of a list counts): bounds the work a run puts on the gateway. */
export const TIME_ITEMS_PER_RUN = 5000;

/** The conversions a call asks for (a list counts each item; a call that is not a list counts 1). */
export function timeCost(op: TimeOp, kwargs: Record<string, unknown>): number {
  const v = op === 'to_local' ? kwargs.iso : op === 'from_local' ? kwargs.local : undefined;
  return Array.isArray(v) ? Math.max(1, v.length) : 1;
}

export class TimeArgError extends Error {}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** A formatter for the zone (cached); throws `TimeArgError` for a name that is not an IANA zone. */
function formatter(tz: unknown): Intl.DateTimeFormat {
  if (typeof tz !== 'string' || !tz.trim()) throw new TimeArgError('tz must be an IANA time zone name, e.g. "Europe/Berlin" or "America/New_York"');
  const hit = formatters.get(tz);
  if (hit) return hit;
  // a fixed offset is not a zone (no DST rules); IANA has Etc/GMT±N for that (signs inverted: Etc/GMT-2 is +02:00)
  if (/^[+-]\d/.test(tz.trim())) throw new TimeArgError(`"${tz.slice(0, 16)}" is a UTC offset, not a time zone: use an IANA name such as "Europe/Berlin" (Etc/GMT-2 is a fixed +02:00)`);
  let f: Intl.DateTimeFormat;
  try {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    throw new TimeArgError(`unknown time zone "${tz.slice(0, 64)}": use an IANA name such as "Europe/Berlin", "America/New_York" or "UTC"`);
  }
  if (formatters.size > 500) formatters.clear();
  formatters.set(tz, f);
  return f;
}

/** The wall-clock fields of an instant in the zone, as a UTC epoch (ms, without the instant's milliseconds). */
function wallMs(f: Intl.DateTimeFormat, ms: number): number {
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour === 24 ? 0 : p.hour!, p.minute!, p.second!);
}

/** The zone's UTC offset at the instant, in minutes. */
function offsetMinutes(f: Intl.DateTimeFormat, ms: number): number {
  const whole = Math.floor(ms / 1000) * 1000;
  return Math.round((wallMs(f, whole) - whole) / 60_000);
}

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;

interface Parsed {
  /** wall-clock fields as a UTC epoch (ms) */
  wall: number;
  /** offset in minutes, when the text has one (`Z` = 0) */
  offset: number | null;
  hasMs: boolean;
}

function parseIso(text: unknown, what: string): Parsed {
  if (typeof text !== 'string') throw new TimeArgError(`${what} must be an ISO-8601 string, e.g. "2026-03-29T01:30:00Z"`);
  const m = ISO_INSTANT.exec(text.trim());
  if (!m) throw new TimeArgError(`${what} is not an ISO-8601 date-time: "${text.slice(0, 64)}" (e.g. "2026-03-29T01:30:00Z")`);
  const [, y, mo, d, h = '0', mi = '0', s = '0', frac, off] = m;
  if (Number(y) < YEAR_MIN) throw new TimeArgError(`${what} has the year ${y}: years ${YEAR_MIN}–${YEAR_MAX} are supported`);
  const ms = frac ? Math.floor(Number(`0.${frac}`) * 1000) : 0;
  const wall = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms);
  const check = new Date(wall);
  if (Number.isNaN(wall) || check.getUTCFullYear() !== Number(y) || check.getUTCMonth() !== Number(mo) - 1 || check.getUTCDate() !== Number(d) || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) {
    throw new TimeArgError(`${what} is not a valid date-time: "${text.slice(0, 64)}"`);
  }
  let offset: number | null = null;
  if (off) {
    if (off === 'Z' || off === 'z') offset = 0;
    else {
      const digits = off.slice(1).replace(':', '');
      const oh = Number(digits.slice(0, 2));
      const om = Number(digits.slice(2) || '0');
      if (oh > 23 || om > 59) throw new TimeArgError(`${what} has an invalid UTC offset: "${off}"`);
      offset = (off[0] === '-' ? -1 : 1) * (oh * 60 + om);
    }
  }
  return { wall, offset, hasMs: ms !== 0 };
}

/** Supported years (4-digit ISO-8601, in and out). */
const YEAR_MIN = 1000;
const YEAR_MAX = 9999;

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

/** `YYYY-MM-DDTHH:MM:SS[.mmm]` of a UTC epoch's fields. */
function fields(ms: number, withMs: boolean): string {
  const d = new Date(ms);
  if (d.getUTCFullYear() < YEAR_MIN || d.getUTCFullYear() > YEAR_MAX) throw new TimeArgError(`the result is outside years ${YEAR_MIN}–${YEAR_MAX}`);
  const base = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return withMs ? `${base}.${pad(d.getUTCMilliseconds(), 3)}` : base;
}

function offsetText(min: number): string {
  const sign = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  return `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** An instant as local time in the zone, ISO-8601 with the zone's offset at that instant. */
function localText(instant: number, tz: string, withMs: boolean): string {
  const f = formatter(tz);
  const off = offsetMinutes(f, instant);
  return `${fields(instant + off * 60_000, withMs)}${offsetText(off)}`;
}

/**
 * `ops.to_local(iso, tz)`: an instant (ISO-8601 with `Z` or an offset; without one it is read as UTC) as local time in
 * `tz`, e.g. `to_local("2026-03-29T01:30:00Z", "Europe/Berlin")` → `"2026-03-29T03:30:00+02:00"`.
 */
export function toLocal(iso: unknown, tz: unknown): string {
  formatter(tz);
  const p = parseIso(iso, 'iso');
  return localText(p.wall - (p.offset ?? 0) * 60_000, tz as string, p.hasMs);
}

/**
 * `ops.from_local(local, tz)`: a wall-clock time in `tz` as a UTC instant (`…Z`). A time that occurs twice (the hour
 * repeated when clocks go back) is the earlier one; a time that does not exist (skipped when clocks go forward) is
 * moved forward by the gap, as Temporal's "compatible" rule does. A text with an offset is converted as given.
 */
export function fromLocal(local: unknown, tz: unknown): string {
  const f = formatter(tz);
  const p = parseIso(local, 'local');
  if (p.offset !== null) return `${fields(p.wall - p.offset * 60_000, p.hasMs)}Z`;
  const sec = Math.floor(p.wall / 1000) * 1000;
  const frac = p.wall - sec;
  const before = offsetMinutes(f, sec - 86_400_000);
  const after = offsetMinutes(f, sec + 86_400_000);
  const candidates = [...new Set([before, after])].map((o) => sec - o * 60_000).filter((t) => wallMs(f, t) === sec);
  // a gap: the offset before the change, which lands after it (02:30 in a 02:00→03:00 gap is 03:30)
  const instant = (candidates.length ? Math.min(...candidates) : sec - before * 60_000) + frac;
  return `${fields(instant, p.hasMs)}Z`;
}

/** `ops.now_in(tz)`: the run's start time (fixed for the whole run, as `ops.now()`) as local time in `tz`. */
export function nowIn(tz: unknown, runStart: number): string {
  formatter(tz);
  return localText(runStart, tz as string, false);
}

/** One host call of a time helper: positional-free keyword arguments; a list `iso`/`local` converts each item. */
export function timeCall(op: TimeOp, kwargs: Record<string, unknown>, runStart: number): unknown {
  const tz = kwargs.tz === undefined || kwargs.tz === null ? (op === 'now_in' ? 'UTC' : undefined) : kwargs.tz;
  if (op === 'now_in') return nowIn(tz, runStart);
  const key = op === 'to_local' ? 'iso' : 'local';
  const fn = op === 'to_local' ? toLocal : fromLocal;
  const v = kwargs[key];
  if (Array.isArray(v)) {
    if (v.length > TIME_LIST_MAX) throw new TimeArgError(`${key} has ${v.length} items; at most ${TIME_LIST_MAX} per call`);
    return v.map((x) => fn(x, tz));
  }
  return fn(v, tz);
}
