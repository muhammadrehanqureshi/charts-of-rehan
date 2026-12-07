/**
 * Session boundaries inside one chart, decided once for every timeframe.
 *
 * A chart that merges several days packs the sessions edge to edge: Friday's
 * 11:59 is followed by Friday's 14:32 with nothing between them, and a
 * Thursday's 15:29 is followed by the next Monday's 09:32. Read without a
 * break that looks like a clock running backwards, so the renderer draws a
 * dashed rule wherever the exchange's session changes.
 *
 * PSX does not have one shape per date. Monday to Thursday trade one band;
 * Friday trades two, with the exchange's own midday break between them. The
 * canonical statement of those hours is `src/data/sessions.py`, and the server
 * already sends resolved session facts in every payload. This module therefore
 * accepts a `SessionSchedule` built from the service's own session list, so a
 * changed exchange hour reaches the drawing code as data rather than as a
 * second copy of the table. The weekday constants below are the fallback for a
 * payload from a service that does not send one, and they mirror the same
 * schedule:
 * https://www.psx.com.pk/psx/exchange/general/trading-hours
 *
 * Two properties matter for visual consistency across the ladder:
 *
 *  - **One policy table.** Every rung declares whether it carries intraday
 *    session rules and whether it may carry daily EOD rows. A `Record` over
 *    the `Resolution` union means a new rung cannot compile without an
 *    answer, so no rung silently renders with a different rule set.
 *  - **One rule.** A rule is drawn wherever the Karachi date changes, for
 *    every intraday rung: `dayBreaks` is the chart's law. The exchange's own
 *    Friday lunch is a gap inside one date, so it never divides a block -
 *    the candles between two rules are exactly one session of the rung.
 */

import type { Resolution } from "../api/types";

const KARACHI_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const MINUTES_PER_DAY = 24 * 60;

const dayLabelFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Karachi",
  day: "2-digit",
  month: "short",
});

/** A band is [open, close) in minutes after midnight, Karachi time. */
export type SessionBand = readonly [open: number, close: number];

const WEEKDAY_OPEN = 9 * 60 + 32;
const WEEKDAY_CLOSE = 15 * 60 + 30;
const FRIDAY_OPEN = 9 * 60 + 17;
const FRIDAY_FIRST_CLOSE = 12 * 60;
const FRIDAY_SECOND_OPEN = 14 * 60 + 32;
const FRIDAY_CLOSE = 16 * 60 + 30;

const WEEKDAY_BANDS: readonly SessionBand[] = [[WEEKDAY_OPEN, WEEKDAY_CLOSE]];
const FRIDAY_BANDS: readonly SessionBand[] = [
  [FRIDAY_OPEN, FRIDAY_FIRST_CLOSE],
  [FRIDAY_SECOND_OPEN, FRIDAY_CLOSE],
];

const SLOT_SECONDS: Partial<Record<Resolution, number>> = {
  "1s": 1,
  "10s": 10,
  "1m": 60,
  "5m": 300,
  "10m": 600,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
  "4h": 14400,
};

/** What the renderer must know about one rung before drawing it. */
export interface RungPolicy {
  /** Does a change of trading session draw a rule on this rung? */
  readonly breaks: boolean;
  /**
   * May this rung carry daily EOD rows (stamped Karachi noon) behind its
   * recorded sessions?
   *
   * Intraday rungs may, as a bounded context behind the capture: the tape
   * only started in October 2026, while the exchange's stored daily history
   * reaches 2016. Those rows are a coarser grain and carry their own flag:
   * each is one whole session, ruled on a daily cadence that never joins the
   * recorded tape's population. The payload note names them so the reader is
   * never told a daily candle is an interval of the rung.
   */
  readonly calendarGrain: boolean;
}

/**
 * Every rung's policy, in one exhaustive table.
 *
 * Calendar rungs get no intraday rules: a daily, weekly or monthly candle
 * already is a whole session, so an open/close rule through it would be a lie
 * about its grain.
 */
export const RUNG_POLICY: Readonly<Record<Resolution, RungPolicy>> = {
  // An intraday rung carries its captured tape plus the bounded daily
  // history behind it. Daily rows are their own session each, with their own
  // rule class, so a block between two tape rules still holds one session at
  // this timeframe; the decade exists only as clearly-noted context for the
  // years the tape never recorded.
  "1s": { breaks: true, calendarGrain: true },
  "10s": { breaks: true, calendarGrain: true },
  "1m": { breaks: true, calendarGrain: true },
  "5m": { breaks: true, calendarGrain: true },
  "10m": { breaks: true, calendarGrain: true },
  "15m": { breaks: true, calendarGrain: true },
  "30m": { breaks: true, calendarGrain: true },
  "1h": { breaks: true, calendarGrain: true },
  "4h": { breaks: true, calendarGrain: true },
  "1D": { breaks: false, calendarGrain: false },
  "1d": { breaks: false, calendarGrain: false },
  session: { breaks: false, calendarGrain: false },
  "1W": { breaks: false, calendarGrain: false },
  "1M": { breaks: false, calendarGrain: false },
};

export function hasSessionBreaks(resolution: Resolution): boolean {
  return RUNG_POLICY[resolution]?.breaks ?? false;
}

export function hasDailyBackfill(resolution: Resolution): boolean {
  return RUNG_POLICY[resolution]?.calendarGrain ?? false;
}

/**
 * Is this rung a calendar series: one bar per session, no intraday clock?
 *
 * A 1D/1W/1M bar is stamped at Karachi noon so it sorts inside its own date.
 * That stamp is a calendar position, not a trading moment, so every label on
 * these rungs names the day and never prints a clock.
 */
export function isCalendarRung(resolution: Resolution): boolean {
  return CALENDAR_RUNGS.has(resolution);
}

const CALENDAR_RUNGS: ReadonlySet<Resolution> =
  new Set<Resolution>(["1D", "1d", "session", "1W", "1M"]);

/** One session day as the service states it: a date and its trading bands. */
export interface ScheduledDay {
  readonly day: string;
  readonly bands: readonly { readonly open: string; readonly close: string }[];
}

/**
 * The bands each day actually traded, converted once for cheap lookups.
 *
 * Keyed by Karachi day *number* rather than by date string, because the
 * renderer asks this question once per bar and a string key would allocate a
 * date per bar. A day absent from the table falls back to the weekday mirror,
 * so a partial schedule degrades rather than deleting rules.
 */
export interface SessionSchedule {
  readonly byDay: ReadonlyMap<number, readonly SessionBand[]>;
}

/** Parse "HH:MM" to minutes after midnight; NaN when it is not a clock. */
function parseClock(text: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (match === null) {
    return Number.NaN;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)
      || hour < 0 || hour > 24 || minute < 0 || minute > 59) {
    return Number.NaN;
  }
  return hour * 60 + minute;
}

/**
 * Build a schedule from the service's own session rows.
 *
 * A malformed day or band is skipped rather than guessed at: the fallback
 * table then describes that day, which is the same answer a service with no
 * schedule would give.
 */
export function scheduleFrom(
  rows: readonly ScheduledDay[],
): SessionSchedule {
  const byDay = new Map<number, readonly SessionBand[]>();
  for (const row of rows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.day) || row.bands.length === 0) {
      continue;
    }
    // `dayNumber` counts Karachi days, and a date's UTC midnight is the same
    // integer: the schedule is keyed exactly the way a bar asks for it, with
    // no offset arithmetic of its own to get wrong.
    const dayStart = Date.parse(`${row.day}T00:00:00Z`);
    if (!Number.isFinite(dayStart)) {
      continue;
    }
    const bands: SessionBand[] = [];
    for (const band of row.bands) {
      const open = parseClock(band.open);
      const close = parseClock(band.close);
      if (Number.isFinite(open) && Number.isFinite(close) && close > open) {
        bands.push([open, close]);
      }
    }
    if (bands.length > 0) {
      byDay.set(Math.floor(dayStart / DAY_MS), bands);
    }
  }
  return { byDay };
}

export interface SessionBreak {
  /** Epoch milliseconds of the session's first bar. */
  readonly t: number;
  /** The day as the tape labels it, e.g. "23 Oct". */
  readonly label: string;
  /** The ISO day in Karachi, e.g. "2026-10-23". */
  readonly day: string;
  /** True for the first bar of the series (no line is drawn there). */
  readonly first: boolean;
  /** The last bar before this session, when the series holds one. */
  readonly previous?: number | undefined;
  /**
   * True when this rule opens a daily-grain history row rather than a
   * session of the chart's own rung. The rule is still true - one daily
   * candle is one whole session - but the planner keeps the two populations
   * on separate spacing rhythms, so a decade of daily rows cannot thin the
   * recorded sessions' rules away.
   */
  readonly daily?: boolean;
}

/** Whole Karachi days since the epoch; the identity of a session date. */
function dayNumber(ms: number): number {
  return Math.floor((ms + KARACHI_OFFSET_MS) / DAY_MS);
}

/** The `YYYY-MM-DD` Karachi date of a day number. */
function dayText(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Minutes after Karachi midnight, 0 to 1439. */
function minuteOfDay(ms: number): number {
  return Math.floor(((ms + KARACHI_OFFSET_MS) % DAY_MS) / MINUTE_MS);
}

/** 0 = Sunday, matching `Date#getUTCDay`, without allocating a Date. */
function weekdayOf(day: number): number {
  return (((day % 7) + 4) % 7);
}

/**
 * A daily EOD bar is stamped at Karachi noon, which is 07:00 UTC. It is a
 * calendar row, not an intraday session bar. The exchange's clock has no DST,
 * so the conversion is integer arithmetic and never touches a Date.
 */
export function isDailyGrainStamp(ms: number): boolean {
  if (!Number.isFinite(ms)) {
    return false;
  }
  const local = ms + KARACHI_OFFSET_MS;
  return local % MINUTE_MS === 0
    && Math.floor(local / MINUTE_MS) % MINUTES_PER_DAY === 12 * 60;
}

/**
 * True when a stamp belongs to this rung's own intraday tape.
 *
 * On the coarse rungs the service prepends one daily EOD row per trading day,
 * stamped at noon. Those rows are a calendar series wearing an intraday
 * resolution, so they are excluded there. On a 1m chart noon is a real bar
 * and is kept.
 */
export function isIntradayStamp(
  ms: number,
  resolution: Resolution,
  daily?: boolean,
): boolean {
  if (!Number.isFinite(ms)) {
    return false;
  }
  // A payload carrying the service's own grain flag is read from that flag:
  // a real noon minute on a recorded day is not the daily backfill.
  if (daily !== undefined) {
    return !daily;
  }
  return !hasDailyBackfill(resolution) || !isDailyGrainStamp(ms);
}

/** The stamps that belong to this rung's real intraday sessions. */
export function intradayStamps(
  times: ArrayLike<number>,
  resolution: Resolution,
  daily?: ArrayLike<boolean | number>,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    if (t === undefined) {
      continue;
    }
    const flag = daily?.[i];
    const isDaily = flag !== undefined
      ? flag === true || flag === 1
      : hasDailyBackfill(resolution) && isDailyGrainStamp(t);
    if (!isDaily) {
      out.push(t);
    }
  }
  return out;
}

/** The bands in force on one Karachi day, or undefined outside the week. */
function bandsFor(
  day: number,
  schedule?: SessionSchedule,
): readonly SessionBand[] | undefined {
  const scheduled = schedule?.byDay.get(day);
  if (scheduled !== undefined && scheduled.length > 0) {
    return scheduled;
  }
  const weekday = weekdayOf(day);
  if (weekday >= 1 && weekday <= 5) {
    return weekday === 5 ? FRIDAY_BANDS : WEEKDAY_BANDS;
  }
  return undefined;
}

/** Expected bar starts for one trading day, with the exchange bands packed. */
export function expectedSessionTimes(
  day: string,
  resolution: Resolution,
  schedule?: SessionSchedule,
): number[] {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const seconds = SLOT_SECONDS[resolution];
  if (match === null || seconds === undefined || seconds < 60) {
    return [];
  }
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(midnight)) {
    return [];
  }
  const dayId = Math.floor(midnight / DAY_MS);
  const bands = bandsFor(dayId, schedule);
  if (bands === undefined) {
    return [];
  }
  const step = seconds * 1000;
  const times: number[] = [];
  for (const [open, close] of bands) {
    const start = midnight - KARACHI_OFFSET_MS + open * MINUTE_MS;
    const end = midnight - KARACHI_OFFSET_MS + close * MINUTE_MS;
    for (let time = start; time < end; time += step) {
      times.push(time);
    }
  }
  return times;
}

/** Number of timeframe buckets that fit in the actual PSX bands for a day. */
export function expectedSessionCount(
  day: string,
  resolution: Resolution,
  schedule?: SessionSchedule,
): number {
  const seconds = SLOT_SECONDS[resolution];
  if (seconds === undefined) {
    return 0;
  }
  if (seconds >= 60) {
    return expectedSessionTimes(day, resolution, schedule).length;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (match === null) {
    return 0;
  }
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(midnight)) {
    return 0;
  }
  const bands = bandsFor(Math.floor(midnight / DAY_MS), schedule);
  if (bands === undefined) {
    return 0;
  }
  const stepMinutes = seconds / 60;
  return bands.reduce((total, [open, close]) =>
    total + Math.ceil((close - open) / stepMinutes), 0);
}

/**
 * Build the expected chart slots for dates that actually have intraday bars.
 * Missing prices stay whitespace on the chart; this function never creates a
 * candle or carries a previous close into an unobserved bucket.
 */
export function expectedSessionGrid(
  times: ArrayLike<number>,
  resolution: Resolution,
  schedule?: SessionSchedule,
  throughMs = Date.now(),
): number[] {
  const seconds = SLOT_SECONDS[resolution];
  if (seconds === undefined || seconds < 60) {
    return Array.from({ length: times.length }, (_, index) => times[index] ?? 0)
      .filter(Number.isFinite);
  }
  const days = new Set<string>();
  for (let index = 0; index < times.length; index += 1) {
    const time = times[index];
    if (time !== undefined && Number.isFinite(time)) {
      days.add(dayText(dayNumber(time)));
    }
  }
  const today = dayText(dayNumber(throughMs));
  const grid: number[] = [];
  for (const day of [...days].sort()) {
    const daySlots = expectedSessionTimes(day, resolution, schedule);
    // Do not draw future empty buckets while today's live session is open.
    grid.push(...daySlots.filter((time) => day !== today || time <= throughMs));
  }
  return grid;
}

/** Map an observed bar's time to its band-aligned timeframe slot. */
export function expectedBucketTime(
  time: number,
  resolution: Resolution,
  schedule?: SessionSchedule,
): number | null {
  const seconds = SLOT_SECONDS[resolution];
  if (seconds === undefined || seconds < 60 || !Number.isFinite(time)) {
    return null;
  }
  const day = dayNumber(time);
  const bands = bandsFor(day, schedule);
  if (bands === undefined) {
    return null;
  }
  const minute = minuteOfDay(time);
  const band = bands.find(([open, close]) => minute >= open && minute < close);
  if (band === undefined) {
    return null;
  }
  const midnight = day * DAY_MS - KARACHI_OFFSET_MS;
  const opened = midnight + band[0] * MINUTE_MS;
  const step = seconds * 1000;
  return opened + Math.floor((time - opened) / step) * step;
}

/**
 * The session slot a Karachi instant belongs to: day number plus band, packed
 * into one integer so the hot loop compares numbers instead of strings.
 *
 * A real band owns its instant. Bars just outside a band (a pre-open print or
 * a post-close one) are attached to the nearest band of that day so they do
 * not invent a boundary of their own. Friday's lunch belongs to the first
 * band: the break is then the move into the 14:32 band, not a second edge
 * inside the lunch.
 */
function slotId(
  ms: number,
  schedule?: SessionSchedule,
  daily = false,
): number {
  const day = dayNumber(ms);
  // A daily-grain row is a whole session by itself: one slot for its date,
  // not the hour band its noon stamp happens to fall in (on a Friday noon is
  // the lunch break, which would otherwise attach it to the afternoon).
  if (daily) {
    return day * 1024 + 1;
  }
  const bands = bandsFor(day, schedule);
  const minute = minuteOfDay(ms);
  let band = -1;
  if (bands !== undefined) {
    band = bands.findIndex(([open, close]) => minute >= open && minute < close);
    if (band < 0) {
      if (minute < (bands[0]?.[0] ?? 0)) {
        band = 0;
      } else {
        // The nearest preceding band: the Friday lunch attaches to the
        // morning, and an after-close print attaches to the last band.
        band = bands.length - 1;
        for (let index = 0; index < bands.length; index += 1) {
          if (minute >= (bands[index]?.[0] ?? 0)) {
            band = index;
          }
        }
      }
    }
  }
  // 1024 leaves room for every band a session could plausibly have without
  // the packed key colliding across days, and stays inside exact integers.
  return day * 1024 + band + 1;
}

/**
 * The chart's rule: one break per trading session, read from the rung's own
 * candles.
 *
 * The candles between two rules are what matters: they must be exactly one
 * session of this rung, so a 1h block holds the session's six hours, a 30m
 * block its twelve half-hours, a 4h block its two plates. That is arithmetic
 * the data answers rather than a constant to guess: an intraday rung now
 * carries only its own tape, so consecutive candles of one Karachi date are
 * one session, and the date change is where the rule belongs.
 *
 * The first session is never ruled off - there is nothing to its left inside
 * the series - and Friday's lunch is a gap inside one date, not a division.
 */
export function dayBreaks(
  times: ArrayLike<number>,
  resolution: Resolution,
): SessionBreak[] {
  if (!hasSessionBreaks(resolution)) {
    return [];
  }
  const out: SessionBreak[] = [];
  let lastDay = Number.NaN;
  let previous: number | undefined;
  let started = false;
  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    if (t === undefined || !Number.isFinite(t)) {
      continue;
    }
    const day = dayNumber(t);
    if (day === lastDay) {
      previous = t;
      continue;
    }
    if (started) {
      out.push({
        t,
        day: dayText(day),
        label: dayLabelFormat.format(new Date(t)),
        first: false,
        ...(previous !== undefined ? { previous } : {}),
      });
    }
    started = true;
    lastDay = day;
    previous = t;
  }
  return out;
}

/**
 * Every band change in a series, in bar order.
 *
 * This is the finer-grained reading of a session list, kept for callers that
 * want each band separately: a date change is a break, and Friday's
 * 12:00-14:32 lunch is a second band on the same date. The chart itself does
 * not use it - a rule there must bound exactly one session, so it asks
 * `dayBreaks` instead. The first band is still returned (with `first: true`)
 * so callers can anchor it, but the renderer draws no rule before the series
 * begins.
 *
 * The rung's own policy is applied here, not by the caller: a calendar rung
 * yields no intraday rules even if a caller forgets to ask, which is the
 * whole point of keeping the policy in one table.
 *
 * A daily-grain backfill row behind an intraday chart is also a session - one
 * whole day of it - so it earns a rule of its own. The flag from the payload
 * says which rows those are; the planner keeps their cadence separate from
 * the recorded tape's, so a decade of them never crowds the sessions out.
 */
export function sessionBreaks(
  times: ArrayLike<number>,
  resolution: Resolution,
  schedule?: SessionSchedule,
  /** Per-bar grain flags from the payload; absent on an older service. */
  daily?: ArrayLike<boolean | number>,
): SessionBreak[] {
  if (!hasSessionBreaks(resolution)) {
    return [];
  }
  const out: SessionBreak[] = [];
  let lastSlot = Number.NaN;
  let previous: number | undefined;
  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    if (t === undefined || !Number.isFinite(t)) {
      continue;
    }
    const flag = daily?.[i];
    const isDaily = flag !== undefined
      ? flag === true || flag === 1
      : hasDailyBackfill(resolution) && isDailyGrainStamp(t);
    // A service that sends no grain flags is read the old way: its noon rows
    // are history, and folding them into the intraday rules would rule a
    // decade of days as if each were this rung's own candle. With flags, a
    // daily row earns its own one-session rule and the planner keeps its
    // cadence separate from the recorded tape's.
    if (flag === undefined && isDaily) {
      continue;
    }
    const slot = slotId(t, schedule, isDaily);
    if (slot === lastSlot) {
      previous = t;
      continue;
    }
    out.push({
      t,
      day: dayText(dayNumber(t)),
      label: dayLabelFormat.format(new Date(t)),
      first: out.length === 0,
      daily: isDaily,
      ...(previous !== undefined ? { previous } : {}),
    });
    lastSlot = slot;
    previous = t;
  }
  return out;
}
