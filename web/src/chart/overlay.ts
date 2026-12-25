/**
 * The drawing overlay: shapes a reader places over the price pane.
 *
 * The overlay is an ordinary canvas filling the chart surface; the shapes
 * inside it are placed with the engine's own mappings, so a drawing glued
 * to a bar stays glued when the reader pans, zooms or the next bars arrive.
 *
 * One concrete fault has a name here: `timeToCoordinate` answers only for
 * instants that are exactly a bar of the series, and returns null for any
 * point between bars or in the margin after the last one. A trend line
 * whose end was a sliver off a bar would silently refuse to be drawn. The
 * overlay therefore maps time → x in *bar-index space* (the tape's own
 * clip, interpolated linearly between real bars), which never drops a line
 * and reads exactly like the terminal's own crosshair placement.
 */

import type {
  IChartApi,
  ISeriesApi,
} from "lightweight-charts";

import {
  type AnchoredPoint,
  type Drawing,
  type MeasureResult,
} from "./drawings";
import type { SessionBreak } from "./sessions";

export interface DrawingChip {
  /** Drawing colour, TV's active blue. */
  color: string;
}

/** The pixels a shape may use: the price pane inside the axes. */
export interface OverlayFrame {
  /** Width of the price plot (the price axis is excluded). */
  readonly plotWidth: number;
  /** Height of pane 0, the price pane itself. */
  readonly plotHeight: number;
}

/** The price axis's width when the time scale cannot answer, or 60. */
function axisForFallback(chart: IChartApi): number {
  try {
    const measured = Math.round(chart.priceScale("right").width());
    return Number.isFinite(measured) && measured > 0 ? measured : 60;
  } catch {
    return 60;
  }
}

/** The measurements of the surface the overlay draws on. */
export function frameFor(chart: IChartApi, width: number, height: number):
  OverlayFrame {
  let axisWidth = 60;
  try {
    // The time scale's own width is the plot's width: it already excludes the
    // price axis. `priceScale("right").width()` answers 0 on the current
    // engine, which made every shape believe the axis was free and paint a
    // retracement's levels over the prices themselves.
    const plot = Math.round(chart.timeScale().width());
    if (Number.isFinite(plot) && plot > 0 && plot <= width) {
      axisWidth = Math.max(0, width - plot);
    } else {
      axisWidth = axisForFallback(chart);
    }
  } catch {
    axisWidth = axisForFallback(chart);
  }
  let paneHeight = height;
  try {
    const paneArray = chart.panes();
    const first = paneArray[0];
    if (first !== undefined && typeof first.getHeight === "function") {
      const shown = first.getHeight();
      if (Number.isFinite(shown) && shown > 0) {
        paneHeight = Math.min(height, shown);
      }
    }
  } catch {
    // Older panes API: fall back to the whole height.
  }
  return {
    plotWidth: Math.max(0, width - axisWidth),
    plotHeight: Math.max(0, paneHeight),
  };
}

/** An anchor back into the tape's coordinates: the instant and the price. */
export function anchorAt(
  chart: IChartApi,
  candles: ISeriesApi<"Candlestick">,
  x: number,
  y: number,
  /** Map the engine's presentation instant back to the tape's own instant. */
  toRealMs: (chartMs: number) => number = (value) => value,
): AnchoredPoint | null {
  const time = chart.timeScale().coordinateToTime(x);
  const price = candles.coordinateToPrice(y);
  if (time === null || price === null) {
    return null;
  }
  return { t: toRealMs(Number(time) * 1000), price };
}


/** The bar columns a fixed-range volume profile reads. */
export interface ProfileBarSource {
  readonly time: ArrayLike<number>;
  readonly high: ArrayLike<number>;
  readonly low: ArrayLike<number>;
  readonly volume: ArrayLike<number>;
}

export interface ProfileBin {
  readonly lo: number;
  readonly hi: number;
  readonly volume: number;
}

export interface VolumeProfile {
  readonly bins: readonly ProfileBin[];
  readonly max: number;
  readonly total: number;
  /** The price with the most volume traded through it. */
  readonly poc: number;
  /** Value area edges: the busiest 70% of the range's volume. */
  readonly vah: number;
  readonly val: number;
}

/** The ratios every retracement tool draws, low to high. */
const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1] as const;

/**
 * Each ratio's own colour, from the swing's start to its end.
 *
 * One colour per level is what makes the shelf readable at a glance: a reader
 * who knows 0.618 is green can find it without reading the labels, and the
 * label of a level is painted in the same colour as its line so the two can
 * never be paired wrongly. The deepest retracements stay warm, the shallow
 * ones cool, and the two anchors are neutral because they are the swing's own
 * prices rather than a retracement of it.
 */
const FIB_COLORS: ReadonlyMap<number, string> = new Map([
  [0, "#cbd5e1"],
  [0.236, "#ff7b72"],
  [0.382, "#ffa657"],
  [0.5, "#e3b341"],
  [0.618, "#56d364"],
  [0.786, "#58a6ff"],
  [1, "#bc8cff"],
]);

/** The colour of one retracement level; any ratio not listed stays grey. */
export function fibColor(ratio: number): string {
  return FIB_COLORS.get(ratio) ?? "#8f9bb3";
}

export interface FibLevel {
  readonly ratio: number;
  readonly price: number;
}

/**
 * The levels between two anchors, measured from the first across the swing.
 *
 * The list is the classic one the terminal draws, and the price of each level
 * is the swing's own arithmetic: no rounding, because a retracement that
 * snapped its levels would sit off the swing it was drawn on.
 */
export function fibLevels(a: AnchoredPoint, b: AnchoredPoint): FibLevel[] {
  return FIB_RATIOS.map((ratio) => ({
    ratio,
    price: a.price + (b.price - a.price) * ratio,
  }));
}

/**
 * Volume at price across the selected range: the FRVP tool's numbers.
 *
 * Each bar's own volume is spread evenly across the prices that bar traded
 * (its high-low span), so a tall candle feeds every bin it crossed rather
 * than dumping its whole volume on the close. Bins outside the range, and
 * bars whose time sits outside it, contribute nothing. The value area is the
 * busiest bins that together hold 70% of the range's volume.
 */
export function volumeProfile(
  bars: ProfileBarSource | null | undefined,
  a: AnchoredPoint,
  b: AnchoredPoint,
  bins = 24,
): VolumeProfile | null {
  if (bars === null || bars === undefined || bins < 1) {
    return null;
  }
  const count = Math.min(bars.time.length, bars.high.length,
    bars.low.length, bars.volume.length);
  const priceLow = Math.min(a.price, b.price);
  const priceHigh = Math.max(a.price, b.price);
  const timeLow = Math.min(a.t, b.t);
  const timeHigh = Math.max(a.t, b.t);
  if (count === 0 || !(priceHigh > priceLow)) {
    return null;
  }
  const step = (priceHigh - priceLow) / bins;
  const filled = new Float64Array(bins);
  for (let index = 0; index < count; index += 1) {
    const time = bars.time[index];
    const high = bars.high[index];
    const low = bars.low[index];
    const volume = bars.volume[index];
    if (time === undefined || high === undefined || low === undefined
      || volume === undefined) {
      continue;
    }
    if (!Number.isFinite(time) || time < timeLow || time > timeHigh) {
      continue;
    }
    if (!Number.isFinite(high) || !Number.isFinite(low)
      || !Number.isFinite(volume) || volume <= 0) {
      continue;
    }
    const top = Math.min(high, priceHigh);
    const bottom = Math.max(low, priceLow);
    if (!(top > bottom)) {
      continue;
    }
    const span = high - low;
    const first = Math.max(0,
      Math.min(bins - 1, Math.floor((bottom - priceLow) / step)));
    const last = Math.max(0,
      Math.min(bins - 1, Math.floor((top - priceLow) / step)));
    for (let bin = first; bin <= last; bin += 1) {
      const binLow = priceLow + bin * step;
      const overlap = Math.min(top, binLow + step)
        - Math.max(bottom, binLow);
      if (overlap <= 0) {
        continue;
      }
      filled[bin] = (filled[bin] ?? 0)
        + (span > 0 ? volume * (overlap / span) : volume);
    }
  }
  let total = 0;
  let max = 0;
  let pocIndex = -1;
  for (let bin = 0; bin < bins; bin += 1) {
    const value = filled[bin] ?? 0;
    total += value;
    if (value > max) {
      max = value;
      pocIndex = bin;
    }
  }
  if (pocIndex < 0 || total <= 0) {
    return null;
  }
  const order: number[] = [];
  for (let bin = 0; bin < bins; bin += 1) {
    order.push(bin);
  }
  order.sort((left, right) => (filled[right] ?? 0) - (filled[left] ?? 0));
  let taken = 0;
  let lowest = bins;
  let highest = -1;
  for (const bin of order) {
    if (taken >= total * 0.7) {
      break;
    }
    taken += filled[bin] ?? 0;
    lowest = Math.min(lowest, bin);
    highest = Math.max(highest, bin);
  }
  const binLow = (bin: number): number => priceLow + bin * step;
  const rows: ProfileBin[] = [];
  for (let bin = 0; bin < bins; bin += 1) {
    rows.push({ lo: binLow(bin), hi: binLow(bin) + step,
                volume: filled[bin] ?? 0 });
  }
  const pocBase = binLow(pocIndex);
  return {
    bins: rows,
    max,
    total,
    poc: pocBase + step / 2,
    vah: binLow(highest) + step,
    val: binLow(lowest),
  };
}

/** One of the three prices a fixed-range profile is read by. */
export interface ProfileLevel {
  readonly key: "VAH" | "POC" | "VAL";
  readonly price: number;
  readonly color: string;
  readonly dashed: boolean;
  readonly bright: boolean;
}

/**
 * The value area's edges and the point of control between them, in the order
 * a reader scans them: the top of value, the busiest price, the bottom.
 */
export function profileLevels(profile: VolumeProfile): ProfileLevel[] {
  return [
    { key: "VAH", price: profile.vah, color: "rgba(41, 98, 255, 0.55)",
      dashed: true, bright: false },
    { key: "POC", price: profile.poc, color: "rgba(41, 98, 255, 0.95)",
      dashed: false, bright: true },
    { key: "VAL", price: profile.val, color: "rgba(41, 98, 255, 0.55)",
      dashed: true, bright: false },
  ];
}

/**
 * A tape instant → x mapping that never drops a line.
 *
 * The engine's own `timeToCoordinate` answers only for instants that are
 * exactly a bar time. A sliver off a bar returned null, and a trend line
 * whose end sat between bars refused to be drawn at all. Chart draws in
 * bar-index space instead - each real bar occupies one linear unit - and
 * interpolates inside it, so a pixel exists for every instant, including
 * the empty margin after the newest bar and the sliver between two bars.
 */
export interface OverlayPositions {
  /** Pixel x for a tape instant (ms), or null with no bars at all. */
  xAt(tMs: number): number | null;
  /** Pixel y of a price on the candle pane. */
  yAt(price: number): number;
}

export function makePositions(
  chart: IChartApi,
  candles: ISeriesApi<"Candlestick">,
  barTimesMs: readonly number[],
  /** The tape's real instants, parallel to the presentation times. */
  realTimesMs: readonly number[] = barTimesMs,
): OverlayPositions {
  const timeScale = chart.timeScale();
  // The drawing path speaks milliseconds (`anchorAt` multiplies the
  // engine's seconds by 1000), so the positions take milliseconds and
  // drop back to seconds only for the engine's own calls. Presentations
  // are the engine's packed instants; anchors stay the tape's real ones.
  const barTimes = barTimesMs.map((t) => Math.floor(t / 1000));
  const realTimes = realTimesMs.length === barTimesMs.length
    ? realTimesMs.map((t) => Math.floor(t / 1000))
    : barTimes;
  const cache = new Map<number, number | null>();
  const pxAt = (i: number): number | null => {
    const known = cache.get(i);
    if (known !== undefined) {
      return known;
    }
    const t = barTimes[i];
    const x = t === undefined ? null
      : timeScale.timeToCoordinate(t as never);
    cache.set(i, x);
    return x;
  };
  const count = barTimes.length;
  return {
    xAt(tMs: number): number | null {
      if (count === 0) {
        return null;
      }
      if (count === 1) {
        return pxAt(0);
      }
      // The bar-index coordinate of this instant, in seconds: inside the
      // series it is the bracketing pair interpolated; outside either
      // edge it is the edge extended at the series' own bar pace. The
      // interpolation uses real tape times, while the pixels come from
      // the engine's packed ones.
      const tSec = Math.floor(tMs / 1000);
      const first = realTimes[0]!;
      const second = realTimes[1] ?? first;
      const last = realTimes[count - 1]!;
      const beforeLast = realTimes[count - 2] ?? first;
      let indexFloat: number;
      if (tSec <= first) {
        indexFloat = second === first
          ? 0
          : (tSec - first) / (second - first);
      } else if (tSec >= last) {
        const pace = last - beforeLast;
        indexFloat = (count - 1) + (pace === 0 ? 0 : (tSec - last) / pace);
      } else {
        let lo = 0;
        let hi = count - 1;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (realTimes[mid]! <= tSec) {
            lo = mid;
          } else {
            hi = mid;
          }
        }
        const span = realTimes[hi]! - realTimes[lo]!;
        indexFloat = lo + (span === 0 ? 0 : (tSec - realTimes[lo]!) / span);
      }
      // Before the first bar: extend at the first two bars' pixel pace.
      if (indexFloat < 0) {
        const edge = pxAt(0);
        const next = pxAt(1);
        if (edge === null) {
          return null;
        }
        return next === null ? edge : edge + (edge - next) * -indexFloat;
      }
      if (indexFloat > count - 1) {
        const edge = pxAt(count - 1);
        const before = pxAt(count - 2);
        if (edge === null) {
          return null;
        }
        return before === null
          ? edge
          : edge + (edge - before) * (indexFloat - (count - 1));
      }
      const from = Math.floor(indexFloat);
      const to = Math.min(count - 1, from + 1);
      const left = pxAt(from);
      const right = pxAt(to);
      if (left === null || right === null) {
        return left ?? right;
      }
      return left + (right - left) * (indexFloat - from);
    },
    yAt(price: number): number {
      return candles.priceToCoordinate(price) ?? 0;
    },
  };
}

/**
 * Where a session break may paint, decided before any canvas is touched.
 *
 * A merged chart full of daily-grain backfill packs a day into every few
 * pixels, and a line and a date for *each* day is the dashed forest and the
 * unreadable strip that reads as noise. The plan is decided on pixel
 * geometry instead: day joins get their rule while there is room for one,
 * and once they crowd below a thirty-pixel rhythm only the month's first
 * bar keeps one - the months stay findable, the days are left to the
 * zoom that actually has space for them. A normal one-hour PSX day is six
 * candles, about 36 px at the default window, so it keeps its five day
 * joins; a packed decade still falls back to months. Rules carry no dates;
 * the time axis owns every date label.
 */
export interface BreakPlan {
  readonly x: number;
  /** The date a rule opens, when the caller asked for labels. */
  readonly label?: string;
}

const LINE_MIN_PX = 18;
// A six-candle hour day needs a rule at roughly 36 px at the default 1h
// window. Collapse only below that; otherwise every day becomes a month.
const DENSE_PX = 30;
// The recorded tape is ruled finer than the calendar history behind it. A 4h
// session is two candles, and a month of them puts those two candles about
// twelve pixels apart - the width at which a reader is still counting them.
// The owner's law is one rule per session from 1m to 4h, so the floor is the
// session's own two candles at their narrowest legible width (4 px a candle),
// not a comfortable label rhythm: the twelve-pixel floor this replaces sat
// exactly on a month of 4h bars and culled the whole plate to month starts.
// Only a view that cannot give a candle four pixels is a decade, and only
// then does the tape fall to the month's rule. Daily backfill rows behind it
// stay on the thirty-pixel floor above.
const SESSION_PX = 4;

export function breakPlan(
  breaks: readonly SessionBreak[],
  xOf: (t: number) => number | null,
  plotWidth: number,
  /** Kept for callers: both plans obey the same rhythm. Dates are the axis's. */
  _denseAllowed = true,
  /** Carry one date label per day when the caller paints it. */
  withLabels = false,
): BreakPlan[] {
  const visible: { x: number; day: string; label: string; daily: boolean }[] = [];
  for (const item of breaks) {
    if (item.first) {
      continue;
    }
    let x = xOf(item.t);
    // The engine now spaces bars uniformly, so the previous and new
    // sessions' bars are adjacent even when the calendar between them
    // contains a weekend. Put the rule at their midpoint: between the
    // two candles, not through the first candle of the new session.
    if (x !== null && item.previous !== undefined) {
      const before = xOf(item.previous);
      if (before !== null) {
        x = (before + x) / 2;
      }
    }
    if (x === null || x < -1 || x > plotWidth + 1) {
      continue;
    }
    visible.push({
      x: Math.round(x), day: item.day, label: item.label,
      daily: item.daily === true,
    });
  }
  if (visible.length === 0) {
    return [];
  }
  // Crowding is the viewport's property, not the rung's: a real session span
  // packs as tight as a decade of daily rows the moment the reader zooms out.
  // Both passes - calendar history and real sessions - obey the same law:
  // roomy keeps every join's rule, crowded keeps the month's rule.
  //
  // But the two populations are measured separately. A decade of daily rows
  // packed at half a pixel each used to declare the whole viewport dense and
  // thin the recorded sessions' rules away with it; those sessions can be
  // roomy while the history behind them is not. Each grain keeps its own
  // rhythm, and the two plans merge in x order.
  const plan: BreakPlan[] = [];
  let lastLabelDay = "";
  for (const grain of [false, true] as const) {
    const items = visible.filter((item) => item.daily === grain);
    if (items.length === 0) {
      continue;
    }
    let span = 0;
    for (let i = 1; i < items.length; i += 1) {
      span += items[i]!.x - items[i - 1]!.x;
    }
    // Each grain is judged by its own rhythm: a session of this rung's tape
    // keeps its rule down to two candles, a day of calendar history only
    // while there is a month's worth of room.
    const dense = items.length > 1
      && span / (items.length - 1) < (grain ? DENSE_PX : SESSION_PX);
    let lastLine = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const monthStart = i === 0
        || item.day.slice(0, 7) !== items[i - 1]!.day.slice(0, 7);
      // Rules keep a rhythm of their own: in the dense mode only the month's
      // first bar asks for one, and none crowds the previous within 18px.
      const asks = !dense || monthStart;
      if (asks && (!dense || item.x - lastLine >= LINE_MIN_PX)) {
        // A packed axis has no calendar distance of its own, so the first
        // rule of each session carries the date. A Friday lunch rule stays
        // label-free because it names the same day as the morning rule.
        plan.push({
          x: item.x,
          ...(withLabels && item.day !== lastLabelDay
            ? { label: item.label } : {}),
        });
        lastLine = item.x;
        lastLabelDay = item.day;
      }
    }
  }
  plan.sort((a, b) => a.x - b.x);
  // A daily rule and a session rule can land on the same pixel at a month
  // boundary; one stroke is enough. The session's plan is built first, so its
  // label wins.
  const deduped: BreakPlan[] = [];
  for (const item of plan) {
    if (deduped[deduped.length - 1]?.x !== item.x) {
      deduped.push(item);
    }
  }
  return deduped;
}

/**
 * The session breaks, painted from a pre-decided plan.
 *
 * The line is one dashed stroke where the exchange's session changes, and
 * the label is the date of the day that just began at the top of the plot.
 * Which breaks earn a line and a label is the plan's own decision - the
 * geometry lives in `breakPlan`, so what a reader sees can be tested
 * without a canvas in sight.
 */
export function paintSessionBreaks(
  context: CanvasRenderingContext2D,
  chart: IChartApi,
  frame: OverlayFrame,
  breaks: readonly SessionBreak[],
  colors: { line: string; label: string },
  denseAllowed = true,
  /** How far down the stack the rule runs: every pane, not only price. */
  bottom = frame.plotHeight,
  /** The display's device-pixel ratio, so every rule has equal weight. */
  dpr = 1,
  /** Name the day each session opens on the packed axis. */
  showDates = false,
  /**
   * The bar index a presentation time occupies. Bars are packed one per
   * logical slot, so this stays correct while the engine is still laying out
   * its time range; falling back to time-to-coordinate is for callers that
   * have only timestamps.
   */
  indexOf?: (t: number) => number | null,
): void {
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  // A one-CSS-pixel rule at a fractional DPR lands on a different pixel
  // phase from one rule to the next, so some lines read bold and some read
  // faint. Snap every rule to a device-pixel centre: same width and weight.
  const deviceX = (x: number): number =>
    (Math.round(x * ratio - 0.5) + 0.5) / ratio;
  if (breaks.length < 2) {
    return;
  }
  const scale = chart.timeScale();
  const xAt = (t: number): number | null => {
    if (indexOf !== undefined) {
      const index = indexOf(t);
      if (index !== null) {
        const x = scale.logicalToCoordinate(index as never);
        if (x !== null) {
          return x;
        }
      }
    }
    return scale.timeToCoordinate((t / 1000) as never);
  };
  const plan = breakPlan(
    breaks,
    xAt,
    frame.plotWidth,
    denseAllowed,
    showDates,
  );
  if (plan.length === 0) {
    return;
  }
  context.save();
  for (const item of plan) {
    context.setLineDash([2, 4]);
    context.strokeStyle = colors.line;
    context.lineWidth = 1;
    const x = deviceX(item.x);
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, bottom);
    context.stroke();
    context.setLineDash([]);
    if (item.label !== undefined) {
      context.font = "10px 'Trebuchet MS', 'Segoe UI', sans-serif";
      context.fillStyle = colors.label;
      context.textAlign = "left";
      context.textBaseline = "top";
      context.fillText(item.label, x + 4, 4);
    }
  }
  context.restore();
}

export interface OverlayShapeInput {
  readonly drawings: readonly Drawing[];
  readonly hidden: boolean;
  /** The drawing the reader has picked, which wears its own handles. */
  readonly selectedId?: string | null;
  readonly toolColor: string;
  readonly midDrag: MeasureResult | null;
  readonly positions: OverlayPositions;
  /** The liquidity study's zones, painted under every drawing. */
  readonly zones?: readonly LiquidityZonePaint[];
  /** REHAN3's structure breaks, liquidity levels and FVG boxes. */
  readonly smc?: SmcOverlayPaint;
  /** Bars behind the profile tool, or null when the chart holds none. */
  readonly bars?: ProfileBarSource | null;
  /**
   * Clear the canvas before painting. Kept drawings need the default true;
   * a live shape is painted over them and must pass false, or starting a new
   * drawing erases every line already committed.
   */
  readonly clear?: boolean;
}

/** One band a confirmed swing left behind, in the reader's coordinates. */
export interface LiquidityZonePaint {
  readonly kind: "supply" | "demand";
  /** Tape instants, in milliseconds: where the zone opens and confirms. */
  readonly from: number;
  readonly to: number;
  readonly top: number;
  readonly bottom: number;
  /**
   * A right-edge tag, e.g. "15m BSL". The multi-timeframe study names its
   * source timeframe, and a tagged box is drawn in the stronger ink: it is
   * the reader's own marker, not the quiet context the older study gives.
   */
  readonly label?: string;
}

export interface SmcStructurePaint {
  readonly from: number;
  readonly to: number;
  readonly level: number;
  readonly labelAt: number;
  readonly tag: string;
  readonly color: string;
  readonly bullish: boolean;
}

export interface SmcLiquidityPaint {
  readonly anchor: number;
  readonly price: number;
  readonly label: string;
  readonly color: string;
  readonly isHigh: boolean;
  readonly swept: boolean;
  readonly extendRight: boolean;
}

export interface SmcGapPaint {
  readonly from: number;
  readonly to: number;
  readonly top: number;
  readonly bottom: number;
  readonly color: string;
  readonly inverted: boolean;
  readonly touched: boolean;
  readonly label: string;
}

export interface SmcOverlayPaint {
  readonly structure: readonly SmcStructurePaint[];
  readonly liquidity: readonly SmcLiquidityPaint[];
  readonly gaps: readonly SmcGapPaint[];
}

interface ZoneInk {
  readonly fill: string;
  readonly edge: string;
  /** The label's own colour, bright enough to read on the dark plate. */
  readonly tag: string;
}

const ZONE_INK: Readonly<Record<"supply" | "demand", ZoneInk>> = {
  supply: {
    fill: "rgba(224, 82, 82, 0.12)", edge: "rgba(224, 82, 82, 0.55)",
    tag: "#e05252",
  },
  demand: {
    fill: "rgba(47, 191, 113, 0.12)", edge: "rgba(47, 191, 113, 0.55)",
    tag: "#2fbf71",
  },
};

/** The tagged study's ink: the same red and green, carried further. */
const MTF_INK: Readonly<Record<"supply" | "demand", ZoneInk>> = {
      supply: {
      fill: "rgba(242, 54, 69, 0.26)", edge: "rgba(255, 96, 108, 0.95)",
      tag: "#ff606c",
    },
    demand: {
      fill: "rgba(8, 153, 129, 0.26)", edge: "rgba(38, 208, 168, 0.95)",
      tag: "#26d0a8",
    },
};

const TAG_FONT =
  "600 9px ui-sans-serif, system-ui, -apple-system, \"Segoe UI\", sans-serif";
const TAG_HEIGHT = 14;
const TAG_PAD = 5;
const TAG_GAP = 2;

/** A tag's plate: a rounded rectangle, drawn by hand for the tag's radius. */
function roundedRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
}

/** One tag waiting for a free spot at the plot's right edge. */
interface ZoneTag {
  readonly label: string;
  readonly ink: ZoneInk;
  readonly y: number;
}

/**
 * Stack tags that landed on the same price apart instead of over each other.
 *
 * Four timeframes can mark the same swing, and two boxes at one price would
 * put two chips on one pixel row, where the lower one is unreadable. Each tag
 * keeps its own row: the nearest free one, searched outwards from its price.
 */
function placeTags(tags: readonly ZoneTag[], bottomLimit: number): ZoneTag[] {
  const placed: ZoneTag[] = [];
  const step = TAG_HEIGHT + TAG_GAP;
  const lowest = bottomLimit - TAG_HEIGHT - TAG_GAP;
  const free = (y: number) => placed.every((other) =>
    y + TAG_HEIGHT + TAG_GAP <= other.y
    || y >= other.y + TAG_HEIGHT + TAG_GAP);
  for (const tag of [...tags].sort((a, b) => a.y - b.y)) {
    const clamp = (y: number) => Math.min(Math.max(y, TAG_GAP), lowest);
    let y = clamp(tag.y);
    // Downwards first: a tag pushed down keeps the price order the reader
    // reads, and the pane's bottom is the slack it needs.
    for (let attempt = 1; attempt <= 12 && !free(y); attempt += 1) {
      const shift = Math.ceil(attempt / 2) * step * (attempt % 2 === 1 ? 1 : -1);
      y = clamp(tag.y + shift);
    }
    placed.push({ label: tag.label, ink: tag.ink, y });
  }
  return placed;
}

/**
 * The liquidity study's boxes: a confirmed swing's price band, held to the
 * right edge, exactly the way the source script's `extend.right` boxes read.
 * Tagged bands carry their timeframe at the right edge, as the source's
 * right-aligned box text does.
 */
function paintZones(
  context: CanvasRenderingContext2D,
  frame: OverlayFrame,
  zones: readonly LiquidityZonePaint[],
  positions: OverlayPositions,
): void {
  context.save();
  const tags: ZoneTag[] = [];
  for (const zone of zones) {
    const left = positions.xAt(zone.from);
    if (left === null || left > frame.plotWidth) {
      continue;
    }
    const confirmed = positions.xAt(zone.to) ?? left;
    const right = Math.max(frame.plotWidth, confirmed);
    const top = Math.min(positions.yAt(zone.top), positions.yAt(zone.bottom));
    const bottom = Math.max(positions.yAt(zone.top), positions.yAt(zone.bottom));
    // Half an ATR is a thin band, and a few months of 4h bars compress the
    // price axis until it is a hairline lost among the candles. A box has to
    // read as a box: three pixels is the least a bordered band can be and
    // still show its edge, its fill, and the price it holds.
    const tagged = zone.label !== undefined && zone.label.length > 0;
    // The tagged study's bands are two ticks thick at most, which a few weeks
    // of bars on the price axis turns into a hairline. Seven pixels is the
    // least that still reads as a band with an edge, a fill and a price the
    // reader can find; the untagged studies keep their own three.
    const height = Math.max(tagged ? 7 : 3, bottom - top);
    const ink = tagged ? MTF_INK[zone.kind] : ZONE_INK[zone.kind];
    context.fillStyle = ink.fill;
    context.strokeStyle = ink.edge;
    context.lineWidth = tagged ? 1.4 : 1;
    context.beginPath();
    context.rect(left, top, Math.max(0, right - left), height);
    context.fill();
    context.stroke();
    if (tagged) {
      tags.push({
        label: zone.label as string,
        ink,
        y: top + (height - TAG_HEIGHT) / 2,
      });
    }
  }
  if (tags.length > 0) {
    context.font = TAG_FONT;
    context.textAlign = "left";
    context.textBaseline = "middle";
    for (const tag of placeTags(tags, frame.plotHeight)) {
      const width = context.measureText(tag.label).width + TAG_PAD * 2;
      const x = Math.max(0, frame.plotWidth - width - TAG_GAP);
      roundedRect(context, x, tag.y, width, TAG_HEIGHT, 3);
      context.fillStyle = "rgba(8, 13, 21, 0.88)";
      context.fill();
      context.strokeStyle = tag.ink.tag;
      context.lineWidth = 1;
      context.stroke();
      context.fillStyle = tag.ink.tag;
      context.fillText(tag.label, x + TAG_PAD, tag.y + TAG_HEIGHT / 2 + 0.5);
    }
  }
  context.restore();
}

function hexAlpha(color: string, alpha: number): string {
  const hex = color.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return color;
}

/** REHAN3's study layer: gaps first, then structure and liquidity marks. */
function paintSmc(
  context: CanvasRenderingContext2D,
  frame: OverlayFrame,
  smc: SmcOverlayPaint,
  positions: OverlayPositions,
): void {
  context.save();
  context.font = TAG_FONT;
  context.textBaseline = "middle";
  for (const gap of smc.gaps) {
    const left = positions.xAt(gap.from);
    if (left === null || left > frame.plotWidth) {
      continue;
    }
    const right = Math.max(frame.plotWidth, positions.xAt(gap.to) ?? left);
    const top = Math.min(positions.yAt(gap.top), positions.yAt(gap.bottom));
    const bottom = Math.max(positions.yAt(gap.top), positions.yAt(gap.bottom));
    const height = Math.max(3, bottom - top);
    const alpha = gap.inverted ? 0.18 : gap.touched ? 0.04 : 0.10;
    context.fillStyle = hexAlpha(gap.color, alpha);
    context.strokeStyle = gap.color;
    context.lineWidth = 1;
    context.beginPath();
    context.rect(left, top, Math.max(0, right - left), height);
    context.fill();
    context.stroke();
    context.fillStyle = gap.color;
    context.textAlign = "center";
    context.font = "600 9px ui-sans-serif, system-ui, -apple-system, \"Segoe UI\", sans-serif";
    context.fillText(gap.label, left + Math.max(20, right - left) / 2,
      top + height / 2);
    context.font = TAG_FONT;
  }
  for (const mark of smc.structure) {
    const x1 = positions.xAt(mark.from);
    const x2 = positions.xAt(mark.to);
    if (x1 === null || x2 === null) {
      continue;
    }
    const y = positions.yAt(mark.level);
    context.strokeStyle = mark.color;
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(x1, y);
    context.lineTo(x2, y);
    context.stroke();
    const labelX = positions.xAt(mark.labelAt) ?? (x1 + x2) / 2;
    context.fillStyle = mark.color;
    context.textAlign = "center";
    context.textBaseline = mark.bullish ? "bottom" : "top";
    context.fillText(mark.tag, labelX, y + (mark.bullish ? -3 : 3));
  }
  context.font = TAG_FONT;
  context.textBaseline = "middle";
  for (const level of smc.liquidity) {
    const x = positions.xAt(level.anchor);
    if (x === null || x > frame.plotWidth) {
      continue;
    }
    const y = positions.yAt(level.price);
    if (!level.swept && level.extendRight) {
      context.strokeStyle = level.color;
      context.lineWidth = 1;
      context.setLineDash([2, 3]);
      context.beginPath();
      context.moveTo(x, y);
      context.lineTo(frame.plotWidth, y);
      context.stroke();
      context.setLineDash([]);
    }
    context.fillStyle = level.color;
    context.textAlign = "left";
    context.textBaseline = level.isHigh ? "bottom" : "top";
    context.fillText(level.label, x + 3, y + (level.isHigh ? -3 : 3));
  }
  context.restore();
}

/**
 * Paint one frame: every kept drawing, then the live one mid-drag.
 * context/globalAlpha are the caller's; this must not touch state.
 */
export function paintOverlay(
  context: CanvasRenderingContext2D,
  chart: IChartApi,
  candles: ISeriesApi<"Candlestick">,
  frame: OverlayFrame,
  input: OverlayShapeInput,
): void {
  void chart; // positions carry their own mapping
  void candles;
  if (input.clear !== false) {
    context.clearRect(0, 0, context.canvas.width, context.canvas.height);
    // Zones are a study, not a drawing: they live under the shapes and stay
    // up when the reader hides their own lines.
    if (input.zones !== undefined && input.zones.length > 0) {
      paintZones(context, frame, input.zones, input.positions);
    }
    if (input.smc !== undefined) {
      paintSmc(context, frame, input.smc, input.positions);
    }
  }
  if (input.hidden && input.midDrag === null) {
    return;
  }
  const lineWidth = 1.6;
  for (const drawing of input.drawings) {
    if (input.hidden) {
      continue;
    }
    paintDrawing(context, frame, drawing,
      input.toolColor, lineWidth, input.positions, input.bars ?? null);
  }
  const selectedId = input.selectedId ?? null;
  if (selectedId !== null && !input.hidden) {
    const selected = input.drawings.find((item) => item.id === selectedId);
    if (selected !== undefined) {
      paintSelection(context, frame, selected, input.positions);
    }
  }
  if (input.midDrag !== null) {
    paintMeasure(context, input.midDrag, input.toolColor,
      input.positions);
  }
}

function paintDrawing(
  context: CanvasRenderingContext2D,
  frame: OverlayFrame,
  drawing: Drawing,
  color: string,
  lineWidth: number,
  positions: OverlayPositions,
  bars: ProfileBarSource | null,
): void {
  const a = drawing.points[0];
  const b = drawing.points[1];
  if (a === undefined) {
    return;
  }
  if (drawing.kind === "fib") {
    if (b === null) {
      return;
    }
    paintFib(context, frame, a, b, positions);
    return;
  }
  if (drawing.kind === "profile") {
    if (b === null) {
      return;
    }
    paintProfile(context, frame, a, b, positions, bars);
    return;
  }
  context.beginPath();
  if (drawing.kind === "hline") {
    const y = positions.yAt(a.price);
    context.moveTo(0, y);
    context.lineTo(frame.plotWidth, y);
  } else if (drawing.kind === "hray") {
    const start = positions.xAt(a.t);
    const y = positions.yAt(a.price);
    if (start === null) {
      return;
    }
    context.moveTo(start, y);
    context.lineTo(frame.plotWidth, y);
  } else if (drawing.kind === "ob") {
    if (b === null) {
      return;
    }
    paintOrderBlock(context, positions, a, b);
    return;
  } else {
    if (b === null) {
      return;
    }
    if (drawing.kind === "trend") {
      const x1 = positions.xAt(a.t);
      const x2 = positions.xAt(b.t);
      if (x1 === null || x2 === null) {
        return;
      }
      context.moveTo(x1, positions.yAt(a.price));
      context.lineTo(x2, positions.yAt(b.price));
    } else {
      // flatTop / flatBottom: a level held between two instants.
      const y = positions.yAt(a.price);
      const x1 = positions.xAt(a.t);
      const x2 = positions.xAt(b.t);
      if (x1 === null || x2 === null) {
        return;
      }
      context.moveTo(x1, y);
      context.lineTo(x2, y);
      paintEndCert(context, x1, y);
      paintEndCert(context, x2, y);
    }
  }
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  context.stroke();
}


/** The pixels a drawing occupies, for hit-testing and its handles. */
export interface DrawingBox {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly anchors: number;
}

/** Where a drawing's two ends land, or null when it is off the tape. */
export function drawingBox(
  drawing: Drawing,
  positions: OverlayPositions,
  frame: OverlayFrame,
): DrawingBox | null {
  const a = drawing.points[0];
  const b = drawing.points[1];
  const y = positions.yAt(a.price);
  if (drawing.kind === "hline") {
    return { x1: 0, y1: y, x2: frame.plotWidth, y2: y, anchors: 1 };
  }
  if (drawing.kind === "hray") {
    const x = positions.xAt(a.t);
    if (x === null) {
      return null;
    }
    return { x1: x, y1: y, x2: frame.plotWidth, y2: y, anchors: 1 };
  }
  if (b === null) {
    return null;
  }
  const x1 = positions.xAt(a.t);
  const x2 = positions.xAt(b.t);
  if (x1 === null || x2 === null) {
    return null;
  }
  return { x1, y1: y, x2, y2: positions.yAt(b.price), anchors: 2 };
}

/** The × badge that deletes one drawing, beside its upper right corner. */
export const BADGE_RADIUS = 8;

export function deleteBadgeAt(
  drawing: Drawing,
  positions: OverlayPositions,
  frame: OverlayFrame,
): { x: number; y: number } | null {
  const box = drawingBox(drawing, positions, frame);
  if (box === null) {
    return null;
  }
  const right = Math.max(box.x1, box.x2);
  const top = Math.min(box.y1, box.y2);
  return {
    x: Math.min(frame.plotWidth - BADGE_RADIUS, Math.max(BADGE_RADIUS, right + BADGE_RADIUS + 6)),
    y: Math.max(BADGE_RADIUS + 1, top - BADGE_RADIUS - 2),
  };
}

/** How a shape answers a pointer: its body, an end, or its delete badge. */
export interface DrawingHit {
  readonly drawing: Drawing;
  readonly endpoint: 0 | 1 | null;
  readonly badge: boolean;
}

/** Pixels from a point to a segment, the usual closest-point distance. */
function segmentDistance(
  px: number, py: number,
  x1: number, y1: number, x2: number, y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = dx * dx + dy * dy;
  if (length === 0) {
    return Math.hypot(px - x1, py - y1);
  }
  const t = Math.max(0, Math.min(1,
    ((px - x1) * dx + (py - y1) * dy) / length));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/**
 * The drawing under a pointer, newest first, with the grab it offers.
 *
 * A shape is grabbable where it is painted: its line, its box, its levels.
 * The ends win over the body so a long trend can be lengthened rather than
 * dragged, and the delete badge wins over both so one line can go without
 * clearing the notebook.
 */
export function hitDrawing(
  drawings: readonly Drawing[],
  x: number,
  y: number,
  positions: OverlayPositions,
  frame: OverlayFrame,
  tolerance = 6,
): DrawingHit | null {
  for (let index = drawings.length - 1; index >= 0; index -= 1) {
    const drawing = drawings[index];
    if (drawing === undefined) {
      continue;
    }
    const badge = deleteBadgeAt(drawing, positions, frame);
    if (badge !== null
      && Math.hypot(x - badge.x, y - badge.y) <= BADGE_RADIUS + 2) {
      return { drawing, endpoint: null, badge: true };
    }
    const box = drawingBox(drawing, positions, frame);
    if (box === null) {
      continue;
    }
    if (box.anchors === 2) {
      if (Math.hypot(x - box.x1, y - box.y1) <= tolerance + 4) {
        return { drawing, endpoint: 0, badge: false };
      }
      if (Math.hypot(x - box.x2, y - box.y2) <= tolerance + 4) {
        return { drawing, endpoint: 1, badge: false };
      }
    }
    const left = Math.min(box.x1, box.x2);
    const right = Math.max(box.x1, box.x2);
    const top = Math.min(box.y1, box.y2);
    const bottom = Math.max(box.y1, box.y2);
    let inside = false;
    if (drawing.kind === "ob" || drawing.kind === "profile") {
      inside = x >= left - tolerance && x <= right + tolerance
        && y >= top - tolerance && y <= bottom + tolerance;
    } else if (drawing.kind === "fib") {
      const a = drawing.points[0];
      const b = drawing.points[1];
      const swing = segmentDistance(x, y, box.x1, box.y1, box.x2, box.y2);
      const levels = b === null ? [] : fibLevels(a, b);
      const nearLevel = x >= left - tolerance && x <= frame.plotWidth
        && levels.some((level) =>
          Math.abs(positions.yAt(level.price) - y) <= tolerance);
      inside = swing <= tolerance || nearLevel;
    } else if (box.anchors === 1) {
      inside = Math.abs(y - box.y1) <= tolerance
        && x >= Math.min(box.x1, left) - tolerance;
    } else {
      inside = segmentDistance(x, y, box.x1, box.y1, box.x2, box.y2)
        <= tolerance;
    }
    if (inside) {
      return { drawing, endpoint: null, badge: false };
    }
  }
  return null;
}

/** The picked drawing's handles and its delete badge. */
function paintSelection(
  context: CanvasRenderingContext2D,
  frame: OverlayFrame,
  drawing: Drawing,
  positions: OverlayPositions,
): void {
  const box = drawingBox(drawing, positions, frame);
  if (box === null) {
    return;
  }
  context.save();
  if (box.anchors === 2) {
    for (const point of [{ x: box.x1, y: box.y1 }, { x: box.x2, y: box.y2 }]) {
      context.fillStyle = "#131722";
      context.strokeStyle = "#2962ff";
      context.lineWidth = 1.5;
      context.beginPath();
      context.rect(point.x - 4, point.y - 4, 8, 8);
      context.fill();
      context.stroke();
    }
  }
  const badge = deleteBadgeAt(drawing, positions, frame);
  if (badge !== null) {
    context.fillStyle = "rgba(19, 23, 34, 0.94)";
    context.strokeStyle = "#2962ff";
    context.lineWidth = 1.5;
    context.beginPath();
    context.arc(badge.x, badge.y, BADGE_RADIUS, 0, Math.PI * 2);
    context.fill();
    context.stroke();
    context.strokeStyle = "#e8ecf6";
    context.lineWidth = 1.6;
    context.beginPath();
    context.moveTo(badge.x - 3, badge.y - 3);
    context.lineTo(badge.x + 3, badge.y + 3);
    context.moveTo(badge.x + 3, badge.y - 3);
    context.lineTo(badge.x - 3, badge.y + 3);
    context.stroke();
  }
  context.restore();
}

/** The ratio's own label: 0 and 1 stay whole, the rest keep their digits. */
function ratioText(ratio: number): string {
  if (ratio === 0 || ratio === 1) {
    return String(ratio);
  }
  return ratio.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

/** A volume figure a chart label can hold: 2.4M, 780.1K, 512. */
function compactVolume(value: number): string {
  const size = Math.abs(value);
  if (size >= 1e9) {
    return `${(value / 1e9).toFixed(2)}B`;
  }
  if (size >= 1e6) {
    return `${(value / 1e6).toFixed(2)}M`;
  }
  if (size >= 1e3) {
    return `${(value / 1e3).toFixed(1)}K`;
  }
  return value.toFixed(0);
}

/**
 * The retracement: the dashed swing, then each level across the panel.
 *
 * The levels run to the right edge of the plot rather than stopping at the
 * second anchor, which is the terminal's own default: the reader uses them
 * as a shelf for what happens after the swing, not as a box around it. Each
 * level owns its colour (see `FIB_COLORS`), so the shelf is a set of distinct
 * lines rather than one blue fan.
 */
function paintFib(
  context: CanvasRenderingContext2D,
  frame: OverlayFrame,
  a: AnchoredPoint,
  b: AnchoredPoint,
  positions: OverlayPositions,
): void {
  const x1 = positions.xAt(a.t);
  const x2 = positions.xAt(b.t);
  if (x1 === null || x2 === null) {
    return;
  }
  const left = Math.min(x1, x2);
  const right = Math.max(frame.plotWidth, Math.max(x1, x2));
  context.save();
  context.font = "10px 'Trebuchet MS', 'Segoe UI', sans-serif";
  context.textAlign = "right";
  context.textBaseline = "middle";
  context.setLineDash([3, 4]);
  context.strokeStyle = "rgba(148, 163, 184, 0.55)";
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(x1, positions.yAt(a.price));
  context.lineTo(x2, positions.yAt(b.price));
  context.stroke();
  context.setLineDash([]);
  for (const level of fibLevels(a, b)) {
    const y = Math.round(positions.yAt(level.price)) + 0.5;
    const edge = level.ratio === 0 || level.ratio === 1;
    const levelColor = fibColor(level.ratio);
    context.globalAlpha = edge ? 0.95 : 0.6;
    context.strokeStyle = levelColor;
    context.lineWidth = edge ? 1.4 : 1;
    context.beginPath();
    context.moveTo(left, y);
    context.lineTo(right, y);
    context.stroke();
    context.globalAlpha = 1;
    context.fillStyle = levelColor;
    context.fillText(`${ratioText(level.ratio)}  ${level.price.toFixed(2)}`,
      right - 6, Math.max(8, y - 8));
  }
  context.restore();
}

/**
 * The fixed range volume profile: the selection box, then one bar per price
 * bin, grown leftward from the right edge of the selection exactly like the
 * terminal's own tool. The point of control is brightest and the value area
 * is tinted, so the shape reads at a glance without a legend.
 */
function paintProfile(
  context: CanvasRenderingContext2D,
  frame: OverlayFrame,
  a: AnchoredPoint,
  b: AnchoredPoint,
  positions: OverlayPositions,
  bars: ProfileBarSource | null,
): void {
  void frame;
  const x1 = positions.xAt(a.t);
  const x2 = positions.xAt(b.t);
  if (x1 === null || x2 === null) {
    return;
  }
  const left = Math.min(x1, x2);
  const right = Math.max(x1, x2);
  const top = Math.min(positions.yAt(a.price), positions.yAt(b.price));
  const bottom = Math.max(positions.yAt(a.price), positions.yAt(b.price));
  const width = Math.max(1, right - left);
  context.save();
  context.setLineDash([4, 3]);
  context.strokeStyle = "rgba(41, 98, 255, 0.55)";
  context.lineWidth = 1;
  context.strokeRect(left + 0.5, top + 0.5, width, Math.max(1, bottom - top));
  context.setLineDash([]);
  const profile = volumeProfile(bars, a, b, 24);
  context.font = "10px 'Trebuchet MS', 'Segoe UI', sans-serif";
  context.textAlign = "left";
  context.textBaseline = "bottom";
  context.fillStyle = "#8f9bb3";
  context.fillText(
    profile === null
      ? "no volume in this range"
      : `Vol ${compactVolume(profile.total)}`,
    left + 6, Math.max(12, bottom - 6));
  if (profile === null || profile.max <= 0) {
    context.restore();
    return;
  }
  const height = Math.max(1, bottom - top) / profile.bins.length;
  for (let index = 0; index < profile.bins.length; index += 1) {
    const bin = profile.bins[index];
    if (bin === undefined || !(bin.volume > 0)) {
      continue;
    }
    const y = bottom - (index + 1) * height;
    const barWidth = (bin.volume / profile.max) * width * 0.92;
    if (barWidth <= 0) {
      continue;
    }
    const nearPoc = profile.poc >= bin.lo && profile.poc < bin.hi;
    const inValue = bin.hi > profile.val && bin.lo < profile.vah;
    context.fillStyle = nearPoc ? "rgba(41, 98, 255, 0.62)"
      : inValue ? "rgba(41, 98, 255, 0.30)"
      : "rgba(120, 123, 134, 0.20)";
    context.fillRect(right - barWidth, y + 0.5, barWidth,
      Math.max(1, height - 1));
  }
  const pocY = Math.round(positions.yAt(profile.poc)) + 0.5;
  context.strokeStyle = "rgba(41, 98, 255, 0.9)";
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(left, pocY);
  context.lineTo(right, pocY);
  context.stroke();
  // The three levels, all named: VAH and VAL as dashed edges, POC as the
  // solid centre, each rule reaching the pane's right edge so the labels can
  // sit there without covering the distribution itself.
  const levels = profileLevels(profile);
  const labelRight = Math.max(left + 64, frame.plotWidth - 8);
  let lastLabelY = Number.NEGATIVE_INFINITY;
  context.font = "10px 'Trebuchet MS', 'Segoe UI', sans-serif";
  context.textAlign = "left";
  context.textBaseline = "middle";
  for (const level of levels) {
    const levelY = Math.round(positions.yAt(level.price)) + 0.5;
    if (level.key !== "POC") {
      context.save();
      context.setLineDash([4, 3]);
      context.strokeStyle = level.color;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(left, levelY);
      context.lineTo(frame.plotWidth - 2, levelY);
      context.stroke();
      context.restore();
    }
    const text = `${level.key} ${level.price.toFixed(2)}`;
    const textWidth = context.measureText(text).width;
    // Keep the three labels apart when the value area is only pixels tall.
    const boxY = Math.min(bottom - 8,
      Math.max(top + 8, Math.max(levelY, lastLabelY + 13)));
    lastLabelY = boxY;
    context.fillStyle = "rgba(19, 23, 34, 0.92)";
    context.fillRect(labelRight - textWidth - 10, boxY - 7,
      textWidth + 10, 14);
    context.fillStyle = level.bright ? "#d1d4dc" : "#8f9bb3";
    context.fillText(text, labelRight - textWidth - 5, boxY);
  }
  context.restore();
}

/**
 * The order block: a box from one anchor to another, filled with the side
 * it faces (a box lifted up is bullish, driven down bearish) at TV's own
 * translucency, with the OB tag inside the corner. An order block survives
 * being read later: the fill is quiet, the edge is enough.
 */
function paintOrderBlock(
  context: CanvasRenderingContext2D,
  positions: OverlayPositions,
  a: AnchoredPoint,
  b: AnchoredPoint,
): void {
  const x1 = positions.xAt(a.t);
  const x2 = positions.xAt(b.t);
  if (x1 === null || x2 === null) {
    return;
  }
  const y1 = positions.yAt(a.price);
  const y2 = positions.yAt(b.price);
  const left = Math.min(x1, x2);
  const right = Math.max(x1, x2);
  const top = Math.min(y1, y2);
  const bottom = Math.max(y1, y2);
  const bullish = b.price >= a.price;
  const fill = bullish ? "rgba(8, 153, 129, 0.13)"
    : "rgba(242, 54, 69, 0.13)";
  const edge = bullish ? "rgba(8, 153, 129, 0.65)"
    : "rgba(242, 54, 69, 0.65)";
  context.fillStyle = fill;
  context.fillRect(left, top, Math.max(2, right - left),
    Math.max(2, bottom - top));
  context.strokeStyle = edge;
  context.lineWidth = 1;
  context.strokeRect(left, top, Math.max(2, right - left),
    Math.max(2, bottom - top));
  context.fillStyle = edge;
  context.font = "10px 'Trebuchet MS', sans-serif";
  context.textBaseline = "top";
  context.fillText("OB", left + 4, top + 3);
}

function paintEndCert(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
): void {
  context.fillStyle = "rgba(41, 98, 255, 0.9)";
  context.beginPath();
  context.arc(x, y, 1.6, 0, Math.PI * 2);
  context.fill();
}

/** The measure readout, TV's dashed rectangle with the counting label. */
function paintMeasure(
  context: CanvasRenderingContext2D,
  midDrag: MeasureResult,
  color: string,
  positions: OverlayPositions,
): void {
  const p1 = {
    x: positions.xAt(midDrag.from.t) ?? NaN,
    y: positions.yAt(midDrag.from.price),
  };
  const p2 = {
    x: positions.xAt(midDrag.to.t) ?? NaN,
    y: positions.yAt(midDrag.to.price),
  };
  if (Number.isNaN(p1.x) || Number.isNaN(p2.x)) {
    return;
  }
  const left = Math.min(p1.x, p2.x);
  const right = Math.max(p1.x, p2.x);
  const top = Math.min(p1.y, p2.y);
  const bottom = Math.max(p1.y, p2.y);

  context.save();
  context.setLineDash([4, 3]);
  context.strokeStyle = color;
  context.lineWidth = 1;
  context.fillStyle = "rgba(41, 98, 255, 0.12)";
  context.fillRect(left, top, Math.max(1, right - left),
    Math.max(1, bottom - top));
  context.strokeRect(left, top, Math.max(1, right - left),
    Math.max(1, bottom - top));

  const tone = midDrag.up === true ? "#089981" : midDrag.up === false
    ? "#f23645" : "#787b86";
  const label =
    `${midDrag.delta >= 0 ? "+" : ""}${midDrag.delta.toFixed(2)} ` +
    `(${midDrag.pct >= 0 ? "+" : ""}${midDrag.pct.toFixed(2)}%)`;
  const bars = `${Math.round(midDrag.minutes / 1)} m`;
  context.setLineDash([]);
  context.font = "11px 'Trebuchet MS', sans-serif";
  const textWidth = context.measureText(label).width;
  const boxWidth = textWidth + 12;
  const boxHeight = 18;
  const boxX = Math.min(right, boxWidth) - boxWidth;
  const boxY = bottom + 2;
  context.fillStyle = "rgba(19, 23, 34, 0.92)";
  context.fillRect(boxX, boxY, boxWidth, boxHeight + 14);
  context.fillStyle = tone;
  context.textAlign = "left";
  context.fillText(label, boxX + 6, boxY + 12);
  context.fillStyle = "#787b86";
  context.font = "10px 'Trebuchet MS', sans-serif";
  context.fillText(bars, boxX + 6, boxY + 26);
  context.restore();
}

/**
 * A presentation bar index - fractional, and past either end - back to the
 * tape's own instant.
 *
 * The inverse of `makePositions().xAt`: inside the series it interpolates
 * between the two bracketing real instants, outside it extends at the edge
 * pair's own pace. A nearest-index lookup looked right until the reader
 * dragged into the margin after the newest bar, where every point collapsed
 * onto the last candle and a long trend could never reach further right.
 */
export function realTimeAt(
  realTimes: readonly number[],
  index: number,
): number {
  const count = realTimes.length;
  if (count === 0) {
    return Number.NaN;
  }
  if (count === 1) {
    return realTimes[0] ?? Number.NaN;
  }
  if (index <= 0) {
    const first = realTimes[0]!;
    const second = realTimes[1]!;
    return first + index * (second - first);
  }
  if (index >= count - 1) {
    const last = realTimes[count - 1]!;
    const before = realTimes[count - 2]!;
    return last + (index - (count - 1)) * (last - before);
  }
  const from = Math.floor(index);
  const a = realTimes[from]!;
  const b = realTimes[from + 1]!;
  return a + (b - a) * (index - from);
}
