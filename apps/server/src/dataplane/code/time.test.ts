import { describe, expect, it } from 'vitest';
import { fromLocal, nowIn, timeCall, timeCost, TimeArgError, toLocal } from './time.js';

describe('script time helpers', () => {
  it('to_local: the zone offset at the instant, across the spring-forward change (Europe/Berlin)', () => {
    expect(toLocal('2026-03-29T00:59:59Z', 'Europe/Berlin')).toBe('2026-03-29T01:59:59+01:00');
    expect(toLocal('2026-03-29T01:00:00Z', 'Europe/Berlin')).toBe('2026-03-29T03:00:00+02:00');
    expect(toLocal('2026-07-01T12:00:00+02:00', 'Europe/Berlin')).toBe('2026-07-01T12:00:00+02:00');
  });

  it('to_local: the repeated hour when clocks go back has both offsets (Europe/Berlin)', () => {
    expect(toLocal('2026-10-25T00:30:00Z', 'Europe/Berlin')).toBe('2026-10-25T02:30:00+02:00');
    expect(toLocal('2026-10-25T01:30:00Z', 'Europe/Berlin')).toBe('2026-10-25T02:30:00+01:00');
  });

  it('to_local: other zones, offsets in the input, milliseconds, no offset = UTC, date only', () => {
    expect(toLocal('2026-03-08T07:30:00Z', 'America/New_York')).toBe('2026-03-08T03:30:00-04:00');
    expect(toLocal('2026-03-08T06:30:00Z', 'America/New_York')).toBe('2026-03-08T01:30:00-05:00');
    expect(toLocal('2026-01-01T00:00:00.250Z', 'America/St_Johns')).toBe('2025-12-31T20:30:00.250-03:30');
    expect(toLocal('2026-01-01T05:30:00+05:30', 'UTC')).toBe('2026-01-01T00:00:00+00:00');
    expect(toLocal('2026-01-01T00:00:00', 'Asia/Kolkata')).toBe('2026-01-01T05:30:00+05:30');
    expect(toLocal('2026-01-01', 'Asia/Tokyo')).toBe('2026-01-01T09:00:00+09:00');
  });

  it('from_local: wall-clock time to UTC; a skipped time moves forward, a repeated one is the earlier', () => {
    expect(fromLocal('2026-07-01T12:00:00', 'America/New_York')).toBe('2026-07-01T16:00:00Z');
    expect(fromLocal('2026-01-15T09:00', 'Europe/Berlin')).toBe('2026-01-15T08:00:00Z');
    // 02:30 does not exist on 2026-03-29 in Berlin (02:00 → 03:00): 03:30 CEST
    expect(fromLocal('2026-03-29T02:30:00', 'Europe/Berlin')).toBe('2026-03-29T01:30:00Z');
    expect(fromLocal('2026-03-08T02:30:00', 'America/New_York')).toBe('2026-03-08T07:30:00Z');
    // 02:30 happens twice on 2026-10-25 in Berlin: the first (CEST)
    expect(fromLocal('2026-10-25T02:30:00', 'Europe/Berlin')).toBe('2026-10-25T00:30:00Z');
    expect(fromLocal('2026-11-01T01:30:00', 'America/New_York')).toBe('2026-11-01T05:30:00Z');
    // an explicit offset is converted as given
    expect(fromLocal('2026-07-01T12:00:00-07:00', 'Europe/Berlin')).toBe('2026-07-01T19:00:00Z');
    expect(fromLocal('2026-07-01T12:00:00.5', 'UTC')).toBe('2026-07-01T12:00:00.500Z');
  });

  it('round-trips every hour of a DST day', () => {
    for (let h = 0; h < 24; h++) {
      const iso = new Date(Date.UTC(2026, 2, 29, h)).toISOString().replace('.000', '');
      const local = toLocal(iso, 'Europe/Berlin');
      expect(fromLocal(local, 'Europe/Berlin')).toBe(iso);
    }
  });

  it('now_in: the run start time in the zone', () => {
    expect(nowIn('Europe/Berlin', Date.UTC(2026, 5, 1, 10, 0, 0))).toBe('2026-06-01T12:00:00+02:00');
    expect(timeCall('now_in', {}, Date.UTC(2026, 0, 1))).toBe('2026-01-01T00:00:00+00:00');
  });

  it('refuses unknown zones and bad timestamps with errors that say what to pass', () => {
    expect(() => toLocal('2026-01-01T00:00:00Z', 'Mars/Base')).toThrow(new TimeArgError('unknown time zone "Mars/Base": use an IANA name such as "Europe/Berlin", "America/New_York" or "UTC"'));
    expect(() => toLocal('2026-01-01T00:00:00Z', undefined)).toThrow(/tz must be an IANA time zone name/);
    expect(() => toLocal('yesterday', 'UTC')).toThrow(/iso is not an ISO-8601 date-time: "yesterday"/);
    expect(() => toLocal('2026-02-30T00:00:00Z', 'UTC')).toThrow(/not a valid date-time/);
    expect(() => fromLocal(5, 'UTC')).toThrow(/local must be an ISO-8601 string/);
  });

  it('a list converts each item in one call (at most 1000)', () => {
    expect(timeCall('to_local', { iso: ['2026-01-01T00:00:00Z', '2026-07-01T00:00:00Z'], tz: 'Europe/Berlin' }, 0)).toEqual(['2026-01-01T01:00:00+01:00', '2026-07-01T02:00:00+02:00']);
    expect(timeCall('from_local', { local: ['2026-01-01T01:00:00'], tz: 'Europe/Berlin' }, 0)).toEqual(['2026-01-01T00:00:00Z']);
    expect(() => timeCall('to_local', { iso: new Array(1001).fill('2026-01-01'), tz: 'UTC' }, 0)).toThrow(/at most 1000/);
  });

  it('years 1000–9999 only, in and out; offsets are not zones; zone names ignore case', () => {
    expect(() => toLocal('0050-01-01T00:00:00Z', 'UTC')).toThrow(/year 0050: years 1000–9999 are supported/);
    expect(() => fromLocal('0999-12-31T23:00:00', 'Europe/Berlin')).toThrow(/years 1000–9999/);
    expect(() => toLocal('9999-12-31T23:30:00Z', 'Asia/Tokyo')).toThrow(/the result is outside years 1000–9999/);
    expect(toLocal('1000-06-01T00:00:00Z', 'UTC')).toBe('1000-06-01T00:00:00+00:00');
    expect(() => toLocal('2026-01-01T00:00:00Z', '+02:00')).toThrow(/is a UTC offset, not a time zone/);
    expect(toLocal('2026-01-01T00:00:00Z', 'Etc/GMT-2')).toBe('2026-01-01T02:00:00+02:00');
    expect(toLocal('2026-07-01T00:00:00Z', 'europe/berlin')).toBe('2026-07-01T02:00:00+02:00');
  });

  it('counts each list item toward the run budget', () => {
    expect(timeCost('to_local', { iso: ['a', 'b', 'c'] })).toBe(3);
    expect(timeCost('from_local', { local: 'x' })).toBe(1);
    expect(timeCost('now_in', {})).toBe(1);
  });
});
