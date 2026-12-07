/**
 * REHAN2: the "Multi-Timeframe Liquidity Zones" study.
 *
 * The source is a Pine v6 script that asks `request.security` for the latest
 * confirmed swing on the 5, 15, 30 and 60 minute series, draws each one as a
 * box with `extend.right`, and deletes a box once price trades through its
 * boundary. The formula engine replays numeric plots only, so the study is
 * ported here instead, against the chart's own tape:
 *
 *  - the higher timeframes are folded up out of the chart's bars in session
 *    order, so a 5m chart yields a true 5m/15m/30m/1h series and a coarser
 *    chart degrades to the rung it actually has, which is what
 *    `request.security` does when asked for a timeframe below its own;
 *  - a swing needs `pivotStrength` bars on each side that it strictly beats,
 *    the same test `ta.pivothigh/pivotlow` makes, and it is only known when
 *    that right-hand count has printed;
 *  - the source's own final mapping is the inverted one it asks for by name:
 *    a BSL box is built from the swing LOW and hangs just below it, an SSL
 *    box from the swing HIGH and sits just above it. BSL is the source's
 *    green (8, 153, 129), SSL its red (242, 54, 69);
 *  - the box runs from the swing bar's open time to the right edge, from the
 *    wick outwards for `minZoneTicks` ticks, or to the pivot candle's body
 *    where that is further away;
 *  - only the latest swing each way per timeframe lives, and a box is gone
 *    once a later chart bar trades through its far edge - the low below a
 *    BSL band, the high above an SSL one - the source's removal rule;
 *  - a band that every rung finds at the same swing is drawn once, under the
 *    coarsest rung's tag, instead of as a stack of identical boxes;
 *  - daily-grain backfill rows are not fold material: one candle per day
 *    would seed swings no intraday box belongs to.
 */

/** One chart bar, in tape order. `SeriesData`-shaped columns are converted. */
export interface MtfBar {
  readonly realMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  /** A daily-grain history row behind an intraday tape; never fold material. */
  readonly daily?: boolean;
}

/** A timeframe the study reads, and whether the reader asked for it. */
export interface MtfTimeframe {
  readonly label: string;
  readonly minutes: number;
  readonly shown: boolean;
}

export interface MtfParams {
  /** Bars on each side a swing must beat, the script's "swing strength". */
  readonly pivotStrength: number;
  /** Least box thickness, in ticks, when the pivot candle has a short body. */
  readonly minZoneTicks: number;
  /** One quote tick; 0.01 on a KSE scrip, `syminfo.mintick` in the source. */
  readonly tick: number;
  readonly timeframes: readonly MtfTimeframe[];
}

/** The script's own defaults: strength 3, two ticks, all four timeframes on. */
export const MTF_DEFAULTS: MtfParams = {
  pivotStrength: 3,
  minZoneTicks: 2,
  tick: 0.01,
  timeframes: [
    { label: "5m", minutes: 5, shown: true },
    { label: "15m", minutes: 15, shown: true },
    { label: "30m", minutes: 30, shown: true },
    { label: "1h", minutes: 60, shown: true },
  ],
};

/** One active box: a swing's liquidity boundary and the band around it. */
export interface MtfZone {
  /** The box's own tag, e.g. "15m BSL". */
  readonly label: string;
  /**
   * The source's inverted mapping: a "bsl" band hangs below a swing low and
   * is green, an "ssl" band sits above a swing high and is red.
   */
  readonly kind: "bsl" | "ssl";
  /** Tape instant of the pivot bar, milliseconds: the box's left edge. */
  readonly from: number;
  /** Tape instant the swing was confirmed, milliseconds. */
  readonly to: number;
  /** The swing price itself, the boundary a sweep has to cross. */
  readonly price: number;
  readonly top: number;
  readonly bottom: number;
}

const MINUTE_MS = 60_000;

interface Folded {
  /** Instant the higher-timeframe bar opens at. */
  readonly openTime: number;
  readonly open: number;
  high: number;
  low: number;
  close: number;
  /** Index into the chart's own bars of this bucket's last bar. */
  lastBar: number;
}

interface Pivot {
  /** Index of the pivot bar in the folded series. */
  readonly index: number;
  /** The swing's price: the high for a BSL swing, the low for an SSL one. */
  readonly price: number;
  /** The pivot candle's body edge on the zone's side of the wick. */
  readonly body: number;
}

function isHistory(bar: MtfBar): boolean {
  return bar.daily === true;
}

function priced(bar: MtfBar): boolean {
  return Number.isFinite(bar.realMs)
    && Number.isFinite(bar.open)
    && Number.isFinite(bar.high)
    && Number.isFinite(bar.low)
    && Number.isFinite(bar.close);
}

/**
 * The bars a fold may use, paired with their index in the chart's own array.
 *
 * A tape with intraday bars behind it carries daily history rows for context;
 * those are not this rung's candles and are dropped. A chart whose every bar
 * is a daily row is a daily chart, and its own bars are the material.
 */
function foldable(bars: readonly MtfBar[]): { bar: MtfBar; index: number }[] {
  const intraday = bars.some((bar) => !isHistory(bar));
  const out: { bar: MtfBar; index: number }[] = [];
  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index] as MtfBar;
    if (intraday && isHistory(bar)) {
      continue;
    }
    if (!priced(bar)) {
      continue;
    }
    out.push({ bar, index });
  }
  return out;
}

/**
 * Fold the chart's bars up into `stepMs` bars.
 *
 * Buckets are clock-aligned, so the first bar of a session can be short and
 * two blocks never share a bucket across a session gap - there are no bars in
 * the gap to merge. The bucket keeps the instant it opens at (the box's left
 * anchor) and the index of its last underlying bar (when a swing in it can be
 * known).
 */
function fold(
  sample: readonly { bar: MtfBar; index: number }[],
  stepMs: number,
): Folded[] {
  const buckets: Folded[] = [];
  let current: Folded | null = null;
  for (const { bar, index } of sample) {
    const openTime = Math.floor(bar.realMs / stepMs) * stepMs;
    if (current === null || current.openTime !== openTime) {
      current = {
        openTime,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        lastBar: index,
      };
      buckets.push(current);
      continue;
    }
    current.high = Math.max(current.high, bar.high);
    current.low = Math.min(current.low, bar.low);
    current.close = bar.close;
    current.lastBar = index;
  }
  return buckets;
}

/**
 * The latest confirmed swing on one side, or null while none has printed.
 *
 * The test is `ta.pivothigh`'s: the bar must beat every bar within
 * `strength` on both sides, strictly, so a repeated high is not a swing.
 */
function latestPivot(
  buckets: readonly Folded[],
  strength: number,
  side: "high" | "low",
): Pivot | null {
  for (let i = buckets.length - 1 - strength; i >= strength; i -= 1) {
    const bar = buckets[i] as Folded;
    let isPivot = true;
    for (let at = i - strength; at <= i + strength && isPivot; at += 1) {
      if (at === i) {
        continue;
      }
      const other = buckets[at] as Folded;
      if (side === "high" ? other.high >= bar.high : other.low <= bar.low) {
        isPivot = false;
      }
    }
    if (!isPivot) {
      continue;
    }
    return side === "high"
      ? { index: i, price: bar.high, body: Math.max(bar.open, bar.close) }
      : { index: i, price: bar.low, body: Math.min(bar.open, bar.close) };
  }
  return null;
}

/**
 * Whether the chart traded through a box after the swing was confirmed.
 *
 * The source tests the box itself, not the swing: a BSL band is gone when a
 * low prints below its bottom (`low < bottom`), an SSL band when a high
 * prints above its top (`high > top`). The check runs on the chart's own
 * bars, so a finer rung sees the sweep sooner than the folded series would.
 */
function swept(
  bars: readonly MtfBar[],
  skipHistory: boolean,
  from: number,
  kind: "bsl" | "ssl",
  edge: number,
): boolean {
  for (let i = Math.max(0, from); i < bars.length; i += 1) {
    const bar = bars[i] as MtfBar;
    if (skipHistory && isHistory(bar)) {
      continue;
    }
    if (!Number.isFinite(bar.high) || !Number.isFinite(bar.low)) {
      continue;
    }
    if (kind === "bsl" ? bar.low < edge : bar.high > edge) {
      return true;
    }
  }
  return false;
}

/**
 * Every active multi-timeframe liquidity box, one per side per timeframe.
 *
 * `bars` must be the chart's own rung in tape order; the returned instants
 * are tape milliseconds, so the caller maps them however it maps its own
 * anchors.
 */
export function liquidityMtf(
  bars: readonly MtfBar[],
  params: Partial<MtfParams> = {},
): MtfZone[] {
  const { pivotStrength, minZoneTicks, tick, timeframes } = {
    ...MTF_DEFAULTS,
    ...params,
  };
  const strength = Math.min(20, Math.max(2, Math.round(pivotStrength)));
  const minHeight = Math.max(0, tick) * Math.max(1, Math.round(minZoneTicks));
  const sample = foldable(bars);
  if (sample.length < strength * 2 + 1) {
    return [];
  }
  const skipHistory = bars.some((bar) => !isHistory(bar));
  const zones: Array<{ zone: MtfZone; minutes: number }> = [];
  for (const timeframe of timeframes) {
    if (!timeframe.shown || !(timeframe.minutes > 0)) {
      continue;
    }
    const stepMs = timeframe.minutes * MINUTE_MS;
    const buckets = fold(sample, stepMs);
    // A swing needs its whole window, and one bar after the confirming bar:
    // the confirming bar has to have closed for the swing to be known.
    if (buckets.length < strength * 2 + 3) {
      continue;
    }
    // The inverted mapping the source calls for: BSL reads the low, SSL the
    // high. It is deliberate, not a mislabel - the bands sit where the
    // script puts them.
    const sides = [
      { side: "low", kind: "bsl", tag: "BSL" },
      { side: "high", kind: "ssl", tag: "SSL" },
    ] as const;
    for (const { side, kind, tag } of sides) {
      const pivot = latestPivot(buckets, strength, side);
      if (pivot === null) {
        continue;
      }
      const pivotBar = buckets[pivot.index] as Folded;
      const confirm = buckets[pivot.index + strength];
      if (confirm === undefined || pivot.index + strength > buckets.length - 2) {
        continue;
      }
      const top = kind === "bsl"
        ? pivot.price
        : Math.max(pivot.body, pivot.price + minHeight);
      const bottom = kind === "bsl"
        ? Math.min(pivot.body, pivot.price - minHeight)
        : pivot.price;
      if (swept(bars, skipHistory, confirm.lastBar, kind,
        kind === "bsl" ? bottom : top)) {
        continue;
      }
      zones.push({
        minutes: timeframe.minutes,
        zone: {
          label: `${timeframe.label} ${tag}`,
          kind,
          from: pivotBar.openTime,
          to: confirm.openTime + stepMs,
          price: pivot.price,
          top,
          bottom,
        },
      });
    }
  }
  // One swing is often the latest on several rungs at once - on a coarse
  // chart the four folds are the same series, so the very same band would be
  // drawn four times with four tags piled on one line. Keep the coarsest
  // rung's box for each distinct band; the finer ones add nothing to it.
  const halfBand = Math.max(minHeight / 2, 1e-9);
  const kept: typeof zones = [];
  for (const candidate of [...zones].sort((a, b) => b.minutes - a.minutes)) {
    const { zone } = candidate;
    // The same swing shows up on each rung with the rung's own bucket open,
    // so the band's prices - not its left edge - are what identify it.
    const drawn = kept.some(({ zone: other }) => other.kind === zone.kind
      && Math.abs(other.price - zone.price) <= halfBand
      && Math.abs(other.top - zone.top) <= halfBand
      && Math.abs(other.bottom - zone.bottom) <= halfBand);
    if (!drawn) {
      kept.push(candidate);
    }
  }
  return kept
    .sort((a, b) => a.minutes - b.minutes)
    .map(({ zone }) => zone);
}
