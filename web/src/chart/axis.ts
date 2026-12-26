/**
 * Where the axis writes a date, and where it writes a clock.
 *
 * A packed intraday axis has no calendar distance of its own: the engine picks
 * tick instants by presentation time, and several of them can land on the same
 * bar, or in the middle of one day. Printing the date at every one of those
 * put two "20 Oct" stamps on top of each other, which reads as a broken axis
 * rather than as a session boundary. The rule here is the one the chart needs:
 * a date is printed once, on the bar that opens it.
 */

const KARACHI_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

/** The rank a packed axis should print at this real history span. */
export type AxisSpanRank = "year" | "month" | "day";

/**
 * A decade needs years, a year needs months, a month needs days.
 *
 * The engine ranks ticks from presentation time, which is only a few minutes
 * long on a packed decade chart. Using its rank printed "14 Nov" again and
 * again with no year, so the real span of the visible history decides the
 * label rank instead.
 */
export function axisSpanRank(spanDays: number): AxisSpanRank {
  if (!Number.isFinite(spanDays) || spanDays <= 0) {
    return "day";
  }
  if (spanDays > 730) {
    return "year";
  }
  if (spanDays > 90) {
    return "month";
  }
  return "day";
}

/** The Karachi calendar day of an instant, `YYYY-MM-DD`, or "" if unusable. */
export function karachiDayText(ms: number): string {
  if (!Number.isFinite(ms)) {
    return "";
  }
  return new Date(Math.floor((ms + KARACHI_OFFSET_MS) / DAY_MS) * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** The Karachi calendar year of an instant, `YYYY`, or "" if unusable. */
export function karachiYearText(ms: number): string {
  return karachiDayText(ms).slice(0, 4);
}

/**
 * The bar each Karachi year opens on.
 *
 * A decade's axis is packed at one minute of presentation time per session,
 * so the engine's own tick marks sit on a fixed minute grid whose phase drifts
 * against the calendar: printing the year on the first tick inside it put
 * "2020" in February and "2021" in October, and the gaps between the labels
 * came out uneven by a whole year in places. Anchoring every label to the
 * session the year actually starts on keeps those gaps equal, because the
 * store holds about the same number of sessions in each year.
 */
export function yearStarts(realMs: ArrayLike<number>): number[] {
  const starts: number[] = [];
  let year = "";
  for (let index = 0; index < realMs.length; index += 1) {
    const next = karachiYearText(realMs[index] ?? Number.NaN);
    if (next.length === 0) {
      continue;
    }
    if (next !== year) {
      starts.push(index);
      year = next;
    }
  }
  return starts;
}

/**
 * The bar each Karachi month opens on.
 *
 * The engine's ticks sit on the packed minute grid, so a month label could
 * drift into the next month or miss November and December between two sparse
 * ticks. Anchoring every month label to its first session keeps each month
 * named exactly once.
 */
export function monthStarts(realMs: ArrayLike<number>): number[] {
  const starts: number[] = [];
  let month = "";
  for (let index = 0; index < realMs.length; index += 1) {
    const next = karachiDayText(realMs[index] ?? Number.NaN).slice(0, 7);
    if (next.length === 0) {
      continue;
    }
    if (next !== month) {
      starts.push(index);
      month = next;
    }
  }
  return starts;
}

/**
 * Does the bar at `index` start a new Karachi date?
 *
 * True for the first bar of the series and for every bar whose predecessor
 * belongs to another date. A bar in the middle of a day is false, so its tick
 * prints a clock instead of repeating the date.
 */
export function opensDay(realMs: ArrayLike<number>, index: number): boolean {
  const day = karachiDayText(realMs[index] ?? Number.NaN);
  if (day.length === 0) {
    return false;
  }
  if (index <= 0) {
    return true;
  }
  // An unknown predecessor cannot contradict the day, so the day is named.
  return karachiDayText(realMs[index - 1] ?? Number.NaN) !== day;
}
