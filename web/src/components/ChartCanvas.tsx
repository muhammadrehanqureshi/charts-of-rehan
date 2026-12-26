/**
 * The chart surface: TradingView's own engine, bound to the PSX tape.
 *
 * The renderer is `lightweight-charts`, TradingView's open-source engine
 * (Apache-2.0), so pan, zoom, the price scale, the crosshair and the candles
 * are drawn by their code. The plate is true black (#000) with one step of
 * separation for the grid (#141414) and the borders (#1f1f1f), the candles
 * are TV's own teal (#089981) and red (#f23645), the crosshair is #758696
 * and the type is Trebuchet MS. Their attribution badge is switched off: the
 * chart is the owner's, and nothing here links off the page.
 *
 * The drawing rule survives from the previous renderer: React re-renders
 * for metadata only, the engine owns the pixels, and a pointer move goes
 * through one subscription that writes a DOM node, never a rendered tree.
 * The tape owns time exactly as before: bars live in the Karachi clock and
 * reach the engine as UTC seconds, with the tick marks labelled explicitly
 * in Asia/Karachi, so a viewer in any zone reads the exchange's clock.
 *
 * The honesty features keep their place: an empty window says so on the
 * chart, and the order tape (the venue's own counters) is the floating
 * surface that draws when the tape has something to show.
 */

import {
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type ISeriesApi,
  type LineData,
  type Logical,
  LineStyle,
  type AutoscaleInfo,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
  CandlestickSeries,
  HistogramSeries,
  LineSeries,
  CrosshairMode,
  ColorType,
  createChart,
  createTextWatermark,
} from "lightweight-charts";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  DeltaMinute,
  Gap,
  Resolution,
} from "../api/types";
import {
  axisSpanRank, karachiDayText, karachiYearText, monthStarts, opensDay,
  yearStarts,
} from "../chart/axis";
import {
  measureBetween,
  newDrawingId,
  type AnchoredPoint,
  type Drawing,
  type DrawingKind,
  type DrawTool,
  type MeasureResult,
} from "../chart/drawings";
import {
  frameFor,
  hitDrawing,
  makePositions,
  paintOverlay,
  paintSessionBreaks,
  realTimeAt,
  type LiquidityZonePaint,
  type OverlayPositions,
  type SmcOverlayPaint,
  type ProfileBarSource,
} from "../chart/overlay";
import { flowColumns } from "../chart/flow";
import {
  dayBreaks,
  hasDailyBackfill,
  hasSessionBreaks,
  isCalendarRung,
  isDailyGrainStamp,
  type SessionBreak,
  type SessionSchedule,
} from "../chart/sessions";
import { formatPrice, formatVolume } from "../chart/format";
import { type ColumnSeries } from "../chart/series";
import type { ChartAppearance } from "../hooks/useAppearance";
import type {
  IndicatorOutput,
  IndicatorSpec,
  SeriesData,
} from "../indicators/types";
import { computeIndicators, seriesData } from "../indicators/compute";
import { definitionFor } from "../indicators/registry";
import { liquidityZones, scriptDrawsZones } from "../indicators/zones";
import { liquidityMtf } from "../indicators/liquidityMtf";
import { smcStructure, type SmcBar } from "../indicators/smcStructure";

const MIN_WIDTH = 320;
const MIN_HEIGHT = 220;
/**
 * The rule between the price pane and a study pane.
 *
 * At the theme's hairline (#1f1f1f) the panes read as one undivided plate and
 * the study looked like a glitch under the candles. One step brighter, and
 * only the separators: the candles keep the full-weight plate.
 */
const PANE_SEPARATOR = "#262b36";
const RIGHT_OFFSET_BARS = 5;
/** How many bars the chart shows when it opens, TradingView's own window. */
const WINDOW_BARS = 160;
/**
 * Daily rows the opening window keeps behind the first recorded session.
 *
 * Enough to show that history continues to the left, few enough that the
 * sessions still own the plate: a decade of daily candles belongs to a pan,
 * not to the view the chart opens on.
 */
const DAILY_CONTEXT_BARS = 30;
/**
 * The narrowest a bar may be drawn when a short series is fitted.
 *
 * A rung with one or two candles used to be stretched across the whole
 * plate: a single 1h candle became a hundred-pixel block with a matching
 * volume block, which reads as a broken chart rather than as one hour. The
 * fit keeps the bars at a readable width instead, and the hours the recorder
 * never saw stay empty.
 */
const MIN_BAR_PX = 14;

/** How many logical slots a pane shows for a series of `bars` bars. */
function slotsFor(width: number, bars: number): number {
  const fits = Math.round(Math.max(MIN_WIDTH, width) / MIN_BAR_PX);
  return Math.max(bars, fits);
}

/**
 * The bar a calendar day points at in the loaded series.
 *
 * Exact day bars answer with their first bar. A weekly or monthly bar, or a
 * day the scrip did not trade, answers with the bar that covers that date or
 * the one just before it. -1 means the date is outside the loaded series.
 */
function indexForFocusDay(
  realTimes: readonly number[],
  day: string,
): number {
  if (day.length === 0 || realTimes.length === 0) {
    return -1;
  }
  const start = Date.parse(`${day}T00:00:00+05:00`);
  if (!Number.isFinite(start)) {
    return -1;
  }
  const firstDay = karachiDayText(realTimes[0] ?? Number.NaN);
  const lastDay = karachiDayText(realTimes[realTimes.length - 1] ?? Number.NaN);
  if (day < firstDay || day > lastDay) {
    return -1;
  }
  const end = start + 86_400_000;
  let lo = 0;
  let hi = realTimes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((realTimes[mid] ?? Number.POSITIVE_INFINITY) < start) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo < realTimes.length && (realTimes[lo] ?? Number.POSITIVE_INFINITY) < end) {
    return lo;
  }
  return Math.max(0, Math.min(realTimes.length - 1, lo - 1));
}

/**
 * The opening window for a coarse rung.
 *
 * A 1h/30m/15m feed can carry a decade of one-per-day backfill before the
 * real sessions. Counting the last 160 *merged* bars would fill most of the
 * window with those daily rows and leave the newest session as one or two
 * candles. Count 160 real intraday bars instead, and keep the daily tail
 * (the 4-6 Nov gap, when it exists) attached at the right edge so the chart
 * still reaches the newest exchange day.
 */
function openingRange(
  times: readonly number[],
  daily?: ArrayLike<boolean | number>,
): { from: number; to: number } {
  const total = times.length;
  if (total === 0) {
    return { from: 0, to: 0 };
  }
  const isDaily = (index: number): boolean => {
    const flag = daily?.[index];
    if (flag !== undefined) {
      return flag === true || flag === 1;
    }
    return isDailyGrainStamp(times[index] ?? 0);
  };
  let lastIntraday = total - 1;
  while (lastIntraday >= 0 && isDaily(lastIntraday)) {
    lastIntraday -= 1;
  }
  let first = Math.max(0, total - 1 - WINDOW_BARS);
  if (lastIntraday >= 0) {
    first = lastIntraday;
    let seen = 0;
    for (let i = lastIntraday; i >= 0 && seen < WINDOW_BARS; i -= 1) {
      if (!isDaily(i)) {
        first = i;
        seen += 1;
      }
    }
    // A little daily context behind the tape, never the whole store: the
    // decade is one pan away, while 2,500 daily rows on screen would squeeze
    // the recorded sessions into a sliver of the axis.
    first = Math.max(0, first - DAILY_CONTEXT_BARS);
  }
  return {
    from: Math.max(0, first),
    to: total - 1 + RIGHT_OFFSET_BARS,
  };
}

/** The chart's colour tokens: one theme, black, with TV's own candle hues. */
export interface TvTheme {
  readonly background: string;
  readonly grid: string;
  readonly text: string;
  readonly border: string;
  readonly up: string;
  readonly down: string;
  /** The muted body of a daily-grain history candle. */
  readonly daily: string;
  readonly volumeUp: string;
  readonly volumeDown: string;
  readonly crosshair: string;
  readonly labelBack: string;
  readonly watermark: string;
}

/**
 * Black, and only black.
 *
 * The chart used to sit on TV's slate (#131722), which reads grey once it
 * fills a screen. The plate is now true black so the candles, the grid and
 * the axes are the only things with weight on it; the grid and the borders
 * are one step off black so they separate without becoming lines of their
 * own. The candle hues stay TV's own teal and red.
 */
export const TV_DARK_THEME: TvTheme = {
  background: "#000000",
  grid: "#141414",
  text: "#d1d4dc",
  border: "#1f1f1f",
  up: "#089981",
  down: "#f23645",
  daily: "#5d6675",
  volumeUp: "rgba(8, 153, 129, 0.45)",
  volumeDown: "rgba(242, 54, 69, 0.45)",
  crosshair: "#758696",
  labelBack: "#2a2a2a",
  watermark: "rgba(120, 123, 134, 0.16)",
};

export interface ChartCanvasProps {
  readonly series: ColumnSeries;
  readonly gaps: readonly Gap[];
  readonly resolution: Resolution;
  /** Symbol, session and timeframe: a new value means a new chart. */
  readonly viewKey: string;
  /** A calendar day to bring into view, or "" for the newest bars. */
  readonly focusDay?: string;
  /** Bumped on every calendar pick so the same day jumps again. */
  readonly focusNonce?: number;
  readonly version: number;
  readonly volumeAvailable: boolean;
  /**
   * Kept so an older shell still type-checks. The chart has one plate now:
   * true black, in both themes, because the owner asked for black only.
   */
  readonly theme?: "dark" | "light";
  /** A sentence for the accessible description: which session is on screen. */
  readonly sessionLabel: string;
  /** The service's own band schedule, so breaks use actual exchange hours. */
  readonly schedule?: SessionSchedule;
  /** What to say when there is nothing to draw, and why. */
  readonly emptyNote: string;
  /** Configured indicators; unlimited overlays, up to eight panes. */
  readonly indicators: readonly IndicatorSpec[];
  /** The tape's per-minute buy/sell split, for the volume-delta plate. */
  readonly delta?: readonly DeltaMinute[];
  /** The chart headline, TV-style: `PRL · 1h · PSX` watermark. */
  readonly heading?: string;
  /** True while a live stream is open; the chart itself does not need it. */
  readonly live?: boolean;
  /** The active drawing tool, or "cursor" when the chart is being read. */
  readonly tool?: DrawTool;
  /** Committed drawings on this chart, oldest first. */
  readonly drawings?: readonly Drawing[];
  /** Every drawing hidden, the eye toggle. */
  readonly drawingsHidden?: boolean;
  /** A drawing the reader just committed: the note belongs to the app. */
  readonly onDrawingComplete?: (drawing: Drawing) => void;
  /** A kept drawing the reader moved or reshaped. */
  readonly onDrawingChange?: (drawing: Drawing) => void;
  /** One drawing the reader deleted, by id. */
  readonly onDrawingDelete?: (id: string) => void;
  /** The settings dialog's appearance: colours and what shows behind price. */
  readonly appearance?: ChartAppearance;
}

interface PaneRef {
  readonly lines: readonly ISeriesApi<"Line", Time>[];
  readonly histogram?: ISeriesApi<"Histogram", Time>;
  /** The study pane this output owns, for the off-switch's removal. */
  readonly pane?: number;
}

/**
 * What a study pane says about itself, as TradingView's panes do.
 *
 * A pane with an axis and no name reads as a broken price chart: the reader
 * cannot tell which study owns those bars, what the unit is, or what the
 * value under the pointer is. The definition's own values are kept here so
 * the legend needs no second pass over the tape.
 */
interface StudyLegend {
  readonly title: string;
  /** The study's colour, the tick at the head of its legend. */
  readonly color: string;
  readonly lines: readonly {
    readonly label: string;
    readonly color: string;
    readonly values: Float64Array;
  }[];
  readonly histogram: {
    readonly values: Float64Array;
    readonly positive: string;
    readonly negative: string;
  } | null;
  /** The series this study holds, so its pane is found again after a removal. */
  readonly ref: PaneRef;
}

interface ChartTimeMap {
  /** Presentation seconds, one step per expected or observed slot. */
  readonly chartSec: readonly number[];
  /** Karachi slot instants, parallel to `chartSec`. */
  readonly realMs: readonly number[];
}

/**
 * How much presentation time one expected candle slot occupies.
 *
 * A one-second step packed the bars but left the engine's tick generator with
 * a 49-second span, so it produced one label and its crosshair found nothing
 * to name. A minute per bar still packs every bar next to its neighbour and
 * gives the axis enough scope to place real date/time labels.
 */
const PRESENTATION_STEP_SEC = 60;

interface EngineState {
  readonly chart: IChartApi;
  readonly candles: ISeriesApi<"Candlestick", Time>;
  readonly volume: ISeriesApi<"Histogram", Time> | null;
  readonly panes: Map<string, PaneRef>;
  /** epoch-second → bar index, for the legend's previous close. */
  readonly index: Map<number, number>;
  readonly volumeShown: boolean;
  /** The plate under the candles is delta (buy - sell), not raw volume. */
  deltaShown: boolean;
  data: SeriesData | null;
  /** The packed presentation instants, in ms: the drawing clip's bars. */
  barTimes: number[];
  /** The tape's real instants in ms, parallel to `barTimes`. */
  realTimes: number[];
  /** Real ms by data index, NaN where the engine skipped a duplicate. */
  chartTimes: number[];
  /** Per-bar grain: true only for a daily-grain row behind the tape. */
  dailyFlags: boolean[];
  /**
   * The session rules this tape earns, with the bar each opens on. Null until
   * a tape arrives; a calendar rung's list is empty and paints nothing.
   */
  rules: SessionRules | null;
  /** The liquidity study's bands, already in tape instants and prices. */
  zonePaints: LiquidityZonePaint[];
  /** REHAN3's structure, liquidity and FVG marks, in tape instants. */
  smcPaint: SmcOverlayPaint;
  /** Every study pane's own legend, by the study's id. */
  readonly studies: Map<string, StudyLegend>;
  /** The legend node written under each study, kept across polls. */
  readonly studyNodes: Map<string, HTMLElement>;
}

interface SessionRules {
  readonly list: SessionBreak[];
  /** Bars are packed one per slot, so a rule is found by its instant. */
  indexOf(t: number): number | null;
}

/** The nearest value at or below `value`, or -1 for an empty list. */
function nearestIndex(values: readonly number[], value: number): number {
  if (values.length === 0) {
    return -1;
  }
  let lo = 0;
  let hi = values.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((values[mid] ?? Number.POSITIVE_INFINITY) <= value) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/** A presentation instant back to the tape's own millisecond instant. */
function realFromChartMs(state: EngineState, chartMs: number): number {
  const index = nearestIndex(state.barTimes, chartMs);
  if (index < 0) {
    return chartMs;
  }
  return state.realTimes[index] ?? chartMs;
}

/** A hex colour at an alpha, for the muted volume under the candles. */
function withAlpha(hex: string, alpha: number): string {
  const raw = /^#([0-9a-fA-F]{6})$/.exec(hex);
  const digits = raw?.[1];
  if (digits === undefined) {
    return hex;
  }
  const value = Number.parseInt(digits, 16);
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * The decade axis's year labels, painted on the drawing overlay.
 *
 * A label sits on the session its year opens on, not on whichever engine tick
 * falls inside the year. The engine's ticks are a fixed minute grid - one
 * minute of presentation time per bar - whose phase drifts against the
 * calendar, so its first tick inside 2020 could be February and its first
 * inside 2021 September: the years were still named, but a year apart in
 * places. A label the reader would not fit beside its neighbour is dropped
 * rather than overprinted; the rest keep their exact year opens.
 */
function paintDayAxis(
  context: CanvasRenderingContext2D,
  chart: IChartApi,
  realTimes: readonly number[],
  cssWidth: number,
  cssHeight: number,
  spanDays: number,
): void {
  if (axisSpanRank(spanDays) !== "day" || realTimes.length === 0) {
    return;
  }
  const scale = chart.timeScale();
  const range = scale.getVisibleLogicalRange();
  const axisHeight = Math.max(0, scale.height());
  if (range === null || axisHeight <= 0) {
    return;
  }
  context.save();
  context.font = "11px 'Trebuchet MS', 'Segoe UI', Verdana, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillStyle = "#d1d4dc";
  const mid = Math.max(0, cssHeight - axisHeight) + axisHeight / 2;
  const from = Math.max(0, Math.floor(range.from));
  const to = Math.min(realTimes.length - 1, Math.ceil(range.to));
  let lastRight = Number.NEGATIVE_INFINITY;
  for (let index = from; index <= to; index += 1) {
    if (!opensDay(realTimes, index)) {
      continue;
    }
    const x = scale.logicalToCoordinate(index as Logical);
    if (x === null || x < 0 || x > cssWidth) {
      continue;
    }
    const moment = new Date(realTimes[index] ?? Number.NaN);
    if (Number.isNaN(moment.getTime())) {
      continue;
    }
    const label = karachiDay.format(moment);
    const half = context.measureText(label).width / 2;
    if (x - half < lastRight + 10) {
      continue;
    }
    lastRight = x + half;
    // A session that opens on the last visible bar would hang its date over
    // the price scale, so the label is pulled inside the plot instead.
    const textX = Math.min(x, Math.max(half + 2, cssWidth - half - 2));
    context.fillText(label, textX, mid);
  }
  context.restore();
}

function paintYearAxis(
  context: CanvasRenderingContext2D,
  chart: IChartApi,
  realTimes: readonly number[],
  cssWidth: number,
  cssHeight: number,
  spanDays: number,
): void {
  if (axisSpanRank(spanDays) !== "year" || realTimes.length === 0) {
    return;
  }
  const scale = chart.timeScale();
  const range = scale.getVisibleLogicalRange();
  const axisHeight = Math.max(0, scale.height());
  if (range === null || axisHeight <= 0) {
    return;
  }
  const starts = yearStarts(realTimes);
  if (starts.length === 0) {
    return;
  }
  context.save();
  context.font = "11px 'Trebuchet MS', 'Segoe UI', Verdana, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillStyle = "#d1d4dc";
  const mid = Math.max(0, cssHeight - axisHeight) + axisHeight / 2;
  let lastRight = Number.NEGATIVE_INFINITY;
  for (const index of starts) {
    if (index < range.from - 0.5 || index > range.to + 0.5) {
      continue;
    }
    const x = scale.logicalToCoordinate(index as Logical);
    if (x === null || x > cssWidth) {
      continue;
    }
    const label = karachiYearText(realTimes[index] ?? Number.NaN);
    if (label.length === 0) {
      continue;
    }
    const half = context.measureText(label).width / 2;
    if (x - half < lastRight + 10) {
      continue;
    }
    lastRight = x + half;
    context.fillText(label, x, mid);
  }
  context.restore();
}

/** The month labels, anchored to each month's first Karachi session. */
function paintMonthAxis(
  context: CanvasRenderingContext2D,
  chart: IChartApi,
  realTimes: readonly number[],
  cssWidth: number,
  cssHeight: number,
  spanDays: number,
): void {
  if (axisSpanRank(spanDays) !== "month" || realTimes.length === 0) {
    return;
  }
  const scale = chart.timeScale();
  const range = scale.getVisibleLogicalRange();
  const axisHeight = Math.max(0, scale.height());
  if (range === null || axisHeight <= 0) {
    return;
  }
  const starts = monthStarts(realTimes);
  if (starts.length === 0) {
    return;
  }
  context.save();
  context.font = "11px 'Trebuchet MS', 'Segoe UI', Verdana, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillStyle = "#d1d4dc";
  const mid = Math.max(0, cssHeight - axisHeight) + axisHeight / 2;
  let lastRight = Number.NEGATIVE_INFINITY;
  for (const index of starts) {
    if (index < range.from - 0.5 || index > range.to + 0.5) {
      continue;
    }
    const x = scale.logicalToCoordinate(index as Logical);
    if (x === null || x < 0 || x > cssWidth) {
      continue;
    }
    const moment = new Date(realTimes[index] ?? Number.NaN);
    if (Number.isNaN(moment.getTime())) {
      continue;
    }
    const label = karachiMonth.format(moment);
    const half = context.measureText(label).width / 2;
    if (x - half < lastRight + 10) {
      continue;
    }
    lastRight = x + half;
    const textX = Math.min(x, Math.max(half + 2, cssWidth - half - 2));
    context.fillText(label, textX, mid);
  }
  context.restore();
}

/** decimals the tape's own closes use, so the axis is exact. */
function decimalsFrom(values: readonly number[]): number {
  let best = 0;
  for (const value of values) {
    if (!Number.isFinite(value) || value <= 0) {
      continue;
    }
    const text = value.toString();
    const dot = text.indexOf(".");
    const digits = dot === -1 ? 0 : text.length - dot - 1;
    if (digits > best) {
      best = Math.min(digits, 4);
    }
  }
  return best;
}

const karachiClock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Karachi",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const karachiDay = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Karachi",
  day: "2-digit",
  month: "short",
});

const karachiDayYear = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Karachi",
  day: "2-digit",
  month: "short",
  year: "numeric",
});

const karachiMonth = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Karachi",
  month: "short",
  year: "numeric",
});

/** The real Karachi moment behind a presentation tick or crosshair instant. */
function momentForChart(map: ChartTimeMap, sec: number): Date {
  const index = nearestIndex(map.chartSec, sec);
  const realMs = index >= 0 ? (map.realMs[index] ?? sec * 1000)
    : sec * 1000;
  return new Date(realMs);
}

export function ChartCanvas(props: ChartCanvasProps) {
  const {
    series,
    resolution,
    viewKey,
    version,
    volumeAvailable,
    sessionLabel,
    schedule,
    emptyNote,
    indicators,
    delta,
    heading,
    live,
    tool,
    drawings,
    drawingsHidden,
    onDrawingComplete,
    onDrawingChange,
    onDrawingDelete,
    appearance,
  } = props;
  void live; // the status bar owns liveness; the chart owns candles
  void props.gaps; // the status bar owns the gap ledger; see it there
  void props.theme; // one plate, black; see TV_DARK_THEME

  // A RAF paint must never read a stale closure: the pointer's own commit
  // schedules its repaint before React has handed it the new drawing, and
  // the commit-triggered repaint is then a no-op on the queue flag. Keep
  // the drawing inputs in a ref that every render refreshes; the next
  // frame paints whatever the app holds at frame time.
  const overlayProps = useRef({ drawings, drawingsHidden });
  overlayProps.current = { drawings, drawingsHidden };

  const wrapper = useRef<HTMLDivElement | null>(null);
  const surface = useRef<HTMLDivElement | null>(null);
  const legend = useRef<HTMLDivElement | null>(null);
  /** The price tag that follows the pointer across the price pane. */
  const priceTip = useRef<HTMLDivElement | null>(null);
  /** The bar's date or time, mirrored on the left of the pointer. */
  const timeTip = useRef<HTMLDivElement | null>(null);
  /** The overlay layer the study panes' own legends are written into. */
  const studyLayer = useRef<HTMLDivElement | null>(null);
  /**
   * The caption under the plate: which stretch is daily history and where
   * recorded sessions begin, or null when the whole view is recorded.
   *
   * React state, not a DOM write: the paragraph is remounted when the first
   * data lands, and an imperative `hidden = false` died with the old node.
   */
  const [edgeNote, setEdgeNote] = useState<string | null>(null);
  /** Re-run the boundary caption after a data paint, not only on range events. */
  const refreshHistoryEdge = useRef<(() => void) | null>(null);
  const engine = useRef<EngineState | null>(null);
  const engineView = useRef(viewKey);
  /** A view switch owes the next dataset one fit, whatever the old zoom. */
  const fitPending = useRef(false);
  const fitKey = useRef("");
  const fitCount = useRef(0);
  /** Rides the last opening fit, so a late layout cannot undo it. */
  const fitToken = useRef(0);
  /** True once the reader pans, zooms or drags: no fit after that. */
  const zoomed = useRef(false);
  /** The calendar jump waiting for its bars, and the last one already shown. */
  const focusDayRef = useRef(props.focusDay ?? "");
  focusDayRef.current = props.focusDay ?? "";
  const focusNonceRef = useRef(props.focusNonce ?? 0);
  focusNonceRef.current = props.focusNonce ?? 0;
  const appliedFocus = useRef(focusNonceRef.current);

  /** The drawing overlay: its canvas, the capture in progress and one
   * batched repaint, so a pointer move costs one frame, not a render. */
  const overlay = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<{
    kind: "trend" | "ob" | "flatTop" | "flatBottom" | "fib" | "profile"
      | "measure";
    a: AnchoredPoint;
    b: AnchoredPoint | null;
  } | null>(null);
  const paintQueued = useRef(false);
  /** The drawing the reader picked; it wears handles and its × badge. */
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** The pointer rests on a kept drawing, which can be grabbed. */
  const [hovering, setHovering] = useState(false);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;
  /** A grab in progress on a kept drawing: move, or one end. */
  const editRef = useRef<{
    id: string;
    kind: DrawingKind;
    original: readonly [AnchoredPoint, AnchoredPoint | null];
    grab: AnchoredPoint;
    endpoint: 0 | 1 | null;
    preview: Drawing | null;
  } | null>(null);
  const timeMap = useRef<ChartTimeMap>({ chartSec: [], realMs: [] });
  /** The real span the visible axis covers, which picks the label rank. */
  const axisSpanDays = useRef(0);

  const setAxisSpan = (fromMs: number, toMs: number): void => {
    const span = Math.abs(toMs - fromMs) / 86_400_000;
    if (!Number.isFinite(span)) {
      return;
    }
    axisSpanDays.current = span;
  };

  const showSeconds = resolution === "1s" || resolution === "10s";

  /** The indicator plan: the chart engine rebuilds when the plan changes. */
  const indicatorsKey = useMemo(
    () => indicators
      .map((spec) =>
        `${spec.id}:${spec.type}:${spec.placement ?? ""}:${spec.color}:` +
        `${JSON.stringify(spec.params)}:${spec.visible ? "1" : "0"}`)
      .join("|"),
    [indicators],
  );

  /** A one-token identity of the dialog's appearance, for the engine deps. */
  const appearanceKey = useMemo(
    () => appearance === undefined ? "" : JSON.stringify(appearance),
    [appearance],
  );

  useEffect(() => {
    const surfaceEl = surface.current;
    if (surfaceEl === null) {
      return;
    }
    const sameView = engineView.current === viewKey;
    engineView.current = viewKey;
    if (!sameView) {
      fitPending.current = true;
    }
    // A rebuilt or new chart reopens on the same calendar date when one is
    // still selected, so the jump survives a timeframe or study change.
    appliedFocus.current = focusDayRef.current.length > 0
      ? -1 : focusNonceRef.current;
    const tokens = { ...TV_DARK_THEME };
    if (appearance !== undefined) {
      // The volume bars wear the candles' own colours at TV's muted alpha.
      tokens.up = appearance.up;
      tokens.down = appearance.down;
      tokens.volumeUp = withAlpha(appearance.up, 0.45);
      tokens.volumeDown = withAlpha(appearance.down, 0.45);
    }

    // The decimals come from the tape's own closes, before any axis print.
    const columns = series.columns();
    const decimals = decimalsFrom(Array.from(columns.close));

    const chart = createChart(surfaceEl, {
      width: surfaceEl.clientWidth || MIN_WIDTH,
      height: surfaceEl.clientHeight || MIN_HEIGHT,
      layout: {
        background: { type: ColorType.Solid, color: tokens.background },
        textColor: tokens.text,
        // No TV badge, and no link off this page: the chart is the owner's.
        attributionLogo: false,
        fontFamily: "'Trebuchet MS', 'Segoe UI', Verdana, sans-serif",
        panes: { separatorColor: PANE_SEPARATOR },
      },
      // The owner's plate: candles, and nothing ruling the space behind them.
      grid: { vertLines: { visible: false }, horzLines: { visible: false } },
      // The hover labels are off. The engine draws a crosshair label in the
      // axis gutter UNDER the axis' own tick and price labels, so the two
      // printed on top of each other: "10 Dec 12:32" over the tick "10 Dec",
      // and the price over the last price tag. A hovered candle already says
      // when and at what price in the readout and the tooltip, so the axis
      // keeps one label - its own - instead of two stacked ones.
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: tokens.crosshair,
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: tokens.labelBack,
          labelVisible: false,
        },
        horzLine: {
          color: tokens.crosshair,
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: tokens.labelBack,
          labelVisible: false,
        },
      },
      rightPriceScale: {
        borderColor: tokens.border,
        // Room for the volume bars at the foot of the price pane, so a candle
        // never hides behind them.
        scaleMargins: volumeAvailable
          ? { top: 0.08, bottom: 0.24 }
          : { top: 0.12, bottom: 0.12 },
      },
      timeScale: {
        borderColor: tokens.border,
        rightOffset: RIGHT_OFFSET_BARS,
        barSpacing: 8,
        // The recorder omits non-trading days. A date-proportional axis
        // turns those omissions into large empty slots and makes the same
        // sessions look unrelated at different resolutions. TradingView's
        // continuous tape uses uniform spacing; every real bar gets a slot.
        uniformDistribution: true,
        // A calendar rung's bar is a whole session, so a clock on this axis
        // would invent a trading time the exchange never had.
        timeVisible: !isCalendarRung(resolution),
        secondsVisible: showSeconds,
        // Every axis date is painted on the overlay at its own session start
        // (days, months and years), so the engine's minute-grid ticks stay
        // blank and cannot skip a month or land inside the wrong one.
        tickMarkFormatter: () => "",
      },
      localization: {
        // No chart-wide priceFormatter here: the engine prefers it over every
        // series' own priceFormat, so a shares axis on the delta pane printed
        // as a price. Each series states its own format instead.
        // The axis ticks and the crosshair label are the engine's own
        // formatting paths. Both must translate the packed presentation
        // time back to Karachi; otherwise hover says the first bar's UTC
        // time for every slot.
        timeFormatter: (time: Time) => {
          const moment = momentForChart(timeMap.current, Number(time));
          if (isCalendarRung(resolution)) {
            return karachiDayYear.format(moment);
          }
          return `${karachiDay.format(moment)} ` +
            karachiClock.format(moment);
        },
      },
    });
    // A dev-only handle: a broken pane only shows itself live, so the
    // console needs the engine to name what it built. Production strips it.
    if (import.meta.env.DEV) {
      (window as unknown as Record<string, unknown>).__chartsEngine = chart;
    }

    const candles = chart.addSeries(CandlestickSeries, {
      // Karachi prices carry the tape's own decimal count, and the axis, the
      // last-value label and the crosshair all read it from here.
      priceFormat: {
        type: "price",
        precision: decimals,
        minMove: 10 ** -decimals,
      },
      upColor: tokens.up,
      downColor: tokens.down,
      wickUpColor: tokens.up,
      wickDownColor: tokens.down,
      borderVisible: false,
      priceLineVisible: true,
      priceLineColor: tokens.crosshair,
      priceLineStyle: LineStyle.Dashed,
      lastValueVisible: true,
    });

    let volume: ISeriesApi<"Histogram", Time> | null = null;
    if (volumeAvailable) {
      // Volume rides an overlay scale of the price pane - no axis of its own,
      // no pane of its own - held to the bottom fifth as TV draws it, so the
      // bars sit under the candles and never stretch the price axis.
      const volumeSeries = chart.addSeries(HistogramSeries, {
        priceScaleId: "",
        priceLineVisible: false,
        lastValueVisible: false,
        base: 0,
        priceFormat: { type: "volume", precision: 0, minMove: 1 },
      });
      volumeSeries.priceScale().applyOptions({
        scaleMargins: { top: 0.82, bottom: 0 },
      });
      volume = volumeSeries;
    }

    // The TV watermark: the symbol, then the timeframe, behind the candles.
    if (heading !== undefined && heading.length > 0
        && appearance?.watermarkOn !== false) {
      const parts = heading.split("·");
      const symbolLine = (parts[0] ?? "").trim();
      const restLine = parts.slice(1).join("·").trim();
      const pricePane = chart.panes()[0];
      if (pricePane !== undefined) {
        createTextWatermark(pricePane, {
          horzAlign: "center",
          vertAlign: "center",
          lines: [
            { text: symbolLine, color: tokens.watermark, fontSize: 44 },
            ...(restLine.length > 0
              ? [{ text: restLine, color: tokens.watermark, fontSize: 26 }]
              : []),
          ],
        });
      }
    }

    // The pointer readout: one browser callback, one DOM write, no renders.
    const onCrosshair = (param: MouseEventParams) => {
      const state = engine.current;
      const legendEl = legend.current;
      if (state === null || legendEl === null) {
        return;
      }
      if (param.time === undefined || param.point === undefined) {
        // Left the chart: the legend falls back to the newest bar.
        const last = state.data === null ? undefined
          : state.data.length - 1;
        writeLegend(state, last, legendEl, volumeAvailable,
          isCalendarRung(resolution));
        paintStudyLegends(state, last ?? null, studyLayer.current);
        return;
      }
      const sec = Number(param.time);
      // A crosshair in the sliver between bars has no exact index. Use the
      // nearest bar now that presentation times are spaced, rather than
      // leaving the legend on the previous reading.
      const nearest = nearestIndex(state.barTimes, sec * 1000);
      const at = state.index.get(sec) ?? (nearest >= 0 ? nearest : undefined);
      writeLegend(state, at,
        legendEl, volumeAvailable, isCalendarRung(resolution));
      paintStudyLegends(state, at ?? null, studyLayer.current);
    };
    chart.subscribeCrosshairMove(onCrosshair);

    const resize = () => {
      chart.applyOptions({
        width: Math.max(MIN_WIDTH, surfaceEl.clientWidth),
        height: Math.max(MIN_HEIGHT, surfaceEl.clientHeight),
      });
      // The panes just changed height: their legends move with them.
      const resized = engine.current;
      if (resized !== null) {
        paintStudyLegends(resized, null, studyLayer.current);
      }
      // A resize after the fit used to slide the window sideways while the
      // engine held the old bar spacing, so the bars ended as a squeezed
      // band far from the frame's edges (a 17-bar hour chart drew inside
      // 200px of a 1400px pane). While the window is still the chart's own
      // - the reader has not panned or zoomed - re-assert the same logical
      // range at the new width, which is a pure rescale. A reader's own
      // zoom is never touched.
      if (!zoomed.current && fitCount.current > 0) {
        // Calendar rungs are the history: open them on the whole stored
        // decade instead of the newest 160 sessions, which hid nine of the
        // ten years the daily store actually holds. Coarse intraday rungs
        // count real bars, not the daily backfill, so a 1h day keeps its
        // six candles in the opening window.
        const live = engine.current;
        const open = hasDailyBackfill(resolution) && live !== null
          ? openingRange(live.realTimes, live.dailyFlags)
          : {
            from: Math.max(0, fitCount.current - WINDOW_BARS - 1),
            to: fitCount.current - 1 + RIGHT_OFFSET_BARS,
          };
        const showAll = !hasSessionBreaks(resolution)
          || fitCount.current <= WINDOW_BARS;
        if (showAll) {
          // Every loaded bar fits: open one bar of whitespace before the
          // first candle so its centre is not on the edge, and hold the bars
          // at a readable width rather than stretching a short series over
          // the whole plate.
          const slots = slotsFor(surfaceEl.clientWidth, fitCount.current);
          chart.timeScale().setVisibleLogicalRange({
            from: fitCount.current - slots - 1,
            to: fitCount.current + RIGHT_OFFSET_BARS,
          });
        } else {
          chart.timeScale().setVisibleLogicalRange(open);
        }
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(surfaceEl);
    resize();

    // Any real gesture is the reader taking the window: from then on the
    // chart keeps their zoom, whatever data lands.
    const tookTheWindow = () => {
      zoomed.current = true;
    };
    // Capture, because the engine's own handlers stop short of this div:
    // a wheel zoom must count as the reader taking the window even when the
    // event never bubbles to us.
    surfaceEl.addEventListener("wheel", tookTheWindow,
      { passive: true, capture: true });
    surfaceEl.addEventListener("pointerdown", tookTheWindow, true);

    // Pan or zoom moves the drawings too: repaint once per viewport change.
    // The same callback names the tape's first bar when the viewport is
    // panned into the blank before it, so nothing here has a reason.
    const writeHistoryEdge = () => {
      const state = engine.current;
      if (state === null) {
        return;
      }
      const first = state.realTimes[0];
      const firstIntradayIndex = state.realTimes.findIndex(
        (_stamp, index) => state.dailyFlags[index] !== true);
      const firstIntraday = firstIntradayIndex >= 0
        ? state.realTimes[firstIntradayIndex] : undefined;
      // An intraday tape is shorter than the daily series behind it, and that
      // older stretch carries no session rules because none of those days was
      // recorded as a session. Say so, so panning back reads as history rather
      // than as breaks that vanished.
      //
      // This is a fact about the data, not about the viewport: asking the
      // visible range lost the note whenever the engine had not laid the chart
      // out yet, which is precisely the pan-back case it exists for.
      const intraday = hasSessionBreaks(resolution);
      const dailyInView = firstIntradayIndex > 0;
      if (first === undefined || !intraday || !dailyInView) {
        setEdgeNote(null);
        return;
      }
      const text = firstIntraday === undefined
        ? `Daily candles from ${karachiDayYear.format(new Date(first))}` +
          ". One candle per day."
        : `Daily candles from ${karachiDayYear.format(new Date(first))}` +
          ". One candle per day until " +
          karachiDayYear.format(new Date(firstIntraday)) + ".";
      setEdgeNote((current) => (current === text ? current : text));
    };
    const rangeSub = () => {
      const state = engine.current;
      const range = chart.timeScale().getVisibleRange();
      if (state !== null && range !== null) {
        setAxisSpan(
          realFromChartMs(state, Number(range.from) * 1000),
          realFromChartMs(state, Number(range.to) * 1000),
        );
      }
      scheduleOverlayPaint();
      writeHistoryEdge();
    };
    refreshHistoryEdge.current = writeHistoryEdge;
    chart.timeScale().subscribeVisibleTimeRangeChange(rangeSub);

    engine.current = {
      chart,
      candles,
      volume,
      panes: new Map(),
      index: new Map(),
      volumeShown: volumeAvailable,
      deltaShown: false,
      data: null,
      barTimes: [],
      realTimes: [],
      chartTimes: [],
      dailyFlags: [],
      rules: null,
      zonePaints: [],
      smcPaint: { structure: [], liquidity: [], gaps: [] },
      studies: new Map(),
      studyNodes: new Map(),
    };

    // The price pane is the chart; a study pane beneath it is a detail, so
    // the candles keep the height and the studies share what is left.
    chart.panes()[0]?.setStretchFactor(4);

    // A rebuilt engine draws the bars it already has: a new study must never
    // leave an empty plate waiting for the market to move.
    fitKey.current = "";
    fitCount.current = 0;
    zoomed.current = false;
    // A view switch still has the previous series in the feed for this
    // task. Do not paint it into the new engine and fit its bar count:
    // the incoming series would inherit that stale window. The version
    // bump when the new bars arrive paints and fits them.
    if (sameView) {
      paintData();
    }
    window.setTimeout(writeHistoryEdge, 0);

    return () => {
      refreshHistoryEdge.current = null;
      observer.disconnect();
      surfaceEl.removeEventListener("wheel", tookTheWindow, true);
      surfaceEl.removeEventListener("pointerdown", tookTheWindow, true);
      chart.timeScale().unsubscribeVisibleTimeRangeChange(rangeSub);
      chart.unsubscribeCrosshairMove(onCrosshair);
      chart.remove();
      engine.current = null;
    };
    // The full build is keyed to the chart's identity only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey, indicatorsKey, volumeAvailable, appearanceKey, schedule]);

  /**
   * One pass of the tape into the engine: candles, the volume plate, the
   * study series, the legend, and the single fit a new view gets. It runs
   * when bars arrive and again right after an engine is rebuilt, so a rebuild
   * is never a blank chart waiting for the next tick.
   *
   * Times go in strictly increasing order because the engine asserts it: a
   * repeated instant (two sources, one minute) is drawn once, at the newest
   * reading, rather than throwing the whole series away.
   */
  function paintData(): void {
    const state = engine.current;
    if (state === null) {
      return;
    }
    const timeScale = state.chart.timeScale();
    // A reader's zoom is theirs, and the opening fit is the chart's. The
    // tape repaints on every poll and setData re-anchors the engine's scale
    // to its default bar spacing, so hold the logical window now and hand it
    // straight back once the bars are in. Without this, every poll undid a
    // wheel zoom a second after it happened.
    const base = seriesData(series);
    const length = base.time.length;
    if (length === 0) {
      return;
    }
    // Only a window the reader actually took, or an update of the same bar
    // count, is held. A timeframe switch replaces 2,200 minute bars with 55
    // hourly ones; restoring the minute window then squeezes those 55 into
    // the right quarter of the plate and crowds the session rules into the
    // wrong pixels. A changed count refits to the new rung's own tape.
    const held = zoomed.current || length === fitCount.current
      ? timeScale.getVisibleLogicalRange()
      : null;
    // The tape's own split, folded onto the bars this chart is drawing. Only
    // minute-or-coarser charts take it: a five-second candle cannot borrow a
    // minute's split without inventing detail.
    const flow = delta !== undefined && delta.length > 0
      ? flowColumns(delta, base.time, series.stepMs())
      : null;
    const hasFlow = flow !== null && flow.buy.some(Number.isFinite);
    // The delta study draws on every rung. A calendar rung has no minute tape
    // to split, so the pane falls back to the bar's own session volume, signed
    // by the candle's direction - the same counter the plain volume strip
    // prints, read as one net number per session.
    const wantsDelta = indicators.some((item) =>
      item.type === "volumedelta" && item.visible);
    const data: SeriesData = hasFlow
      ? { ...base, buy: flow.buy, sell: flow.sell }
      : base;
    // The delta study owns its own pane (the registry's placement), so the
    // price pane never draws the split twice: with the study on, the plate
    // shows nothing and the candles keep the full height; with it off, the
    // plain volume overlay is the plate again.
    state.deltaShown = wantsDelta;
    const tokens = TV_DARK_THEME;
    state.data = data;
    state.index.clear();

    // Build the presentation grid from the timeframe's actual session bands.
    // Empty slots stay whitespace, so a missing capture minute is visible as
    // missing data rather than a made-up flat-price candle. Daily context, if
    // an older server still sends it, keeps its legacy one-row spacing.
    const accepted: {
      sourceIndex: number;
      realMs: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      synthetic: boolean;
      daily: boolean;
    }[] = [];
    let previous = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < length; i += 1) {
      const t = data.time[i];
      const open = data.open[i];
      const high = data.high[i];
      const low = data.low[i];
      const close = data.close[i];
      const synthetic = data.synthetic?.[i] === 1;
      if (t === undefined || open === undefined || high === undefined
        || low === undefined || close === undefined) {
        continue;
      }
      if (!Number.isFinite(open) || !Number.isFinite(high)
        || !Number.isFinite(low) || !Number.isFinite(close)) {
        continue; // a bar the tape never priced is not a price of zero
      }
      if (t <= previous) {
        continue;
      }
      previous = t;
      accepted.push({
        sourceIndex: i, realMs: t, open, high, low, close,
        volume: data.volume[i] ?? Number.NaN, synthetic,
        daily: data.daily?.[i] === 1,
      });
    }
    if (accepted.length === 0) {
      state.barTimes = [];
      state.realTimes = [];
      state.chartTimes = [];
      return;
    }
    const baseSec = Math.floor(accepted[0]!.realMs / 1000);
    const chartSec = accepted.map((_bar, index) =>
      baseSec + index * PRESENTATION_STEP_SEC);
    const realTimes = accepted.map((bar) => bar.realMs);
    const dailyFlags = accepted.map((bar) => bar.daily);
    timeMap.current = { chartSec, realMs: realTimes };
    // What the axis is naming is what is on the plate. A poll repaints the
    // same bars, and this used to reset the span to the opening window's
    // month on every answer while the chart still showed a decade: the year
    // labels then belonged to a rank the reader could not see. The visible
    // range is the truth once the chart has one; the opening window is only
    // the first paint's estimate.
    const opening = openingRange(realTimes, dailyFlags);
    const visible = state.chart.timeScale().getVisibleLogicalRange();
    const spanFrom = visible === null
      ? Math.min(opening.from, realTimes.length - 1)
      : Math.max(0, Math.min(Math.floor(visible.from), realTimes.length - 1));
    const spanTo = visible === null
      ? Math.min(opening.to, realTimes.length - 1)
      : Math.max(0, Math.min(Math.ceil(visible.to), realTimes.length - 1));
    setAxisSpan(realTimes[spanFrom] ?? 0, realTimes[spanTo] ?? 0);
    const chartTimes = new Array<number>(length).fill(Number.NaN);
    for (let index = 0; index < accepted.length; index += 1) {
      chartTimes[accepted[index]!.sourceIndex] = (chartSec[index] ?? baseSec) * 1000;
    }
    state.realTimes = realTimes;
    state.dailyFlags = dailyFlags;
    state.chartTimes = chartTimes;
    state.barTimes = chartSec.map((sec) => sec * 1000);
    // The session rules for this rung, decided on the tape's own instants.
    // The presentation grid spaces bars one slot apart, so a rule belongs at
    // the bar its session opens on, found by instant rather than by time.
    state.rules = sessionRuleMap(realTimes, resolution);
    state.zonePaints = zonePaintsFor(indicators, accepted);
    state.smcPaint = smcPaintsFor(indicators, accepted);
    state.index.clear();
    const candlesData: CandlestickData[] = [];
    const volumeData: HistogramData[] = [];
    for (let index = 0; index < accepted.length; index += 1) {
      const bar = accepted[index]!;
      const time = (chartSec[index] ?? baseSec) as UTCTimestamp;
      state.index.set(Number(time), bar.sourceIndex);
      candlesData.push({
        time,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        ...(bar.synthetic
          ? { color: "#787b86", borderColor: "#787b86" }
          : bar.daily
            ? { color: tokens.daily, borderColor: tokens.daily }
            : {}),
      });
      // A daily context row's volume is a whole session; drawing it beside a
      // minute's volume would flatten every real bar in the strip.
      if (!wantsDelta && !bar.daily && Number.isFinite(bar.volume)) {
        volumeData.push({
          time,
          value: bar.volume,
          color: bar.close >= bar.open ? tokens.volumeUp : tokens.volumeDown,
        });
      }
    }
    state.candles.setData(candlesData);
    if (state.volumeShown && state.volume !== null) {
      // An empty plate is cleared, not left with stale bars behind the
      // candles when the reader turns the delta study on.
      state.volume.setData(volumeData);
      state.volume.priceScale().applyOptions({
        scaleMargins: state.deltaShown
          ? { top: 0.12, bottom: 0.12 }
          : { top: 0.82, bottom: 0 },
      });
      // The candles' own scale: with the delta pane carrying the split the
      // price pane need not reserve the plate strip; without it the strip
      // keeps the volume bars from hiding behind price.
      state.chart.priceScale("right").applyOptions({
        scaleMargins: state.deltaShown
          ? { top: 0.08, bottom: 0.12 }
          : { top: 0.08, bottom: 0.24 },
      });
    }

    buildIndicators(state, indicators, data, tokens);
    // A study pane is named from the first paint, never only on a hover.
    paintStudyLegends(state, length - 1, studyLayer.current);

    const legendEl = legend.current;
    if (legendEl !== null) {
      writeLegend(state, length - 1, legendEl, state.volumeShown,
        isCalendarRung(resolution));
    }

    if (held !== null) {
      timeScale.setVisibleLogicalRange(held);
    }

    // Fit in logical bars rather than pixels, so the window is the same
    // whatever width the pane happened to have when the data landed. A view
    // change refits; so does a wider dataset arriving while the reader has
    // not touched the chart (a merged span lands after the live snapshot of
    // one session, and the chart must show the span, not the snapshot). Once
    // the reader pans or zooms, nothing here moves their window again.
    const fit = candlesData.length > fitCount.current
      || candlesData.length < fitCount.current;
    const shouldFit = fitPending.current || fitKey.current !== viewKey
        || (!zoomed.current && fit);
    if (shouldFit) {
      fitPending.current = false;
      fitKey.current = viewKey;
      fitCount.current = candlesData.length;
      // Open on the newest session's own width, not on five days squeezed
      // into a few hundred pixels: at 464 bars a full fit draws one-pixel
      // candles. The earlier sessions are a pan away, which is what a
      // continuous series is for.
      const range = hasDailyBackfill(resolution)
        ? openingRange(realTimes, state.dailyFlags)
        : {
          from: Math.max(0, candlesData.length - WINDOW_BARS - 1),
          to: candlesData.length - 1 + RIGHT_OFFSET_BARS,
        };
      const showAll = !hasSessionBreaks(resolution)
        || candlesData.length <= WINDOW_BARS;
      // The fit decides what the axis can rank: a decade shown whole is named
      // in years, a month of sessions in days. The engine's range event does
      // not fire for this programmatic fit, so the span is stated here -
      // otherwise a full-history daily chart kept the opening window's
      // month rank and printed "Jan 2021" over a decade of candles.
      const shownFrom = showAll ? 0 : Math.max(0, Math.floor(range.from));
      const shownTo = showAll
        ? candlesData.length - 1
        : Math.min(candlesData.length - 1, Math.ceil(range.to));
      setAxisSpan(realTimes[shownFrom] ?? 0, realTimes[shownTo] ?? 0);
      const token = fitToken.current + 1;
      fitToken.current = token;
      const apply = () => {
        // A newer fit, the reader's own gesture, or a rebuilt engine wins.
        if (fitToken.current !== token || zoomed.current
            || engine.current?.chart !== state.chart) {
          return;
        }
        if (showAll) {
          // A logical range with from=0 can be ignored while the chart is
          // still laying out, leaving the oldest sessions cut off at the
          // left edge; the extra slot before the first bar keeps the first
          // and last candles whole. A short series is not stretched: see
          // MIN_BAR_PX.
          const slots = slotsFor(surface.current?.clientWidth ?? MIN_WIDTH,
            candlesData.length);
          timeScale.setVisibleLogicalRange({
            from: candlesData.length - slots - 1,
            to: candlesData.length + RIGHT_OFFSET_BARS,
          });
        } else {
          timeScale.setVisibleLogicalRange(range);
        }
        // The rules are mapped through the scale that just changed; repaint
        // once it has settled instead of keeping the pre-fit coordinates.
        scheduleOverlayPaint();
      };
      apply();
      // The engine lays out its own scale once the first data lands. A second
      // pass on the next task keeps the opening window instead of the default
      // spacing, which otherwise left a 43-bar chart two-thirds empty.
      setTimeout(apply, 0);
      requestAnimationFrame(apply);
    }
    refreshHistoryEdge.current?.();
    applyPendingFocus();
  }

  /**
   * Bring a selected calendar date into view without changing the series.
   *
   * The current visible bar count is kept, so the jump scrolls the chart
   * instead of zooming away the surrounding history. "Latest" restores the
   * normal opening window and lets the live chart follow new bars again.
   */
  function applyPendingFocus(): void {
    const state = engine.current;
    if (state === null) {
      return;
    }
    const nonce = focusNonceRef.current;
    if (nonce <= appliedFocus.current) {
      return;
    }
    const day = focusDayRef.current;
    if (day.length === 0) {
      appliedFocus.current = nonce;
      if (state.realTimes.length === 0) {
        return;
      }
      zoomed.current = false;
      fitPending.current = true;
      fitCount.current = 0;
      paintData();
      return;
    }
    if (state.realTimes.length === 0) {
      return;
    }
    const target = indexForFocusDay(state.realTimes, day);
    if (target < 0) {
      return;
    }
    appliedFocus.current = nonce;
    const timeScale = state.chart.timeScale();
    const current = timeScale.getVisibleLogicalRange();
    const total = state.realTimes.length;
    const fullWidth = total + 1 + RIGHT_OFFSET_BARS;
    // A chart already showing its whole loaded series has no room to scroll
    // into the date, so it opens a readable window around it instead. A
    // reader's own zoom is preserved.
    const width = current !== null && current.to > current.from
      ? (current.to - current.from >= fullWidth * 0.9
        ? WINDOW_BARS + 1 + RIGHT_OFFSET_BARS
        : current.to - current.from)
      : WINDOW_BARS + 1 + RIGHT_OFFSET_BARS;
    const span = Math.max(12, width);
    const minFrom = -1;
    const maxTo = total + RIGHT_OFFSET_BARS;
    let from = target - span / 2;
    let to = from + span;
    if (from < minFrom) {
      from = minFrom;
      to = from + span;
    }
    if (to > maxTo) {
      to = maxTo;
      from = Math.max(minFrom, to - span);
    }
    // Cancel the opening fit scheduled for this paint: the selected date is
    // the window the reader asked for.
    fitToken.current += 1;
    fitPending.current = false;
    fitKey.current = viewKey;
    zoomed.current = true;
    timeScale.setVisibleLogicalRange({ from, to });
    scheduleOverlayPaint();
    refreshHistoryEdge.current?.();
  }

  useEffect(() => {
    paintData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  useEffect(() => {
    applyPendingFocus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focusDay, props.focusNonce]);

  const hasBars = series.length > 0;
  const activeTool = tool ?? "cursor";
  const drawingActive = activeTool !== "cursor";

  useEffect(() => {
    if (!drawingActive) {
      const pressed = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          dragRef.current = null;
          scheduleOverlayPaint();
        }
      };
      window.addEventListener("keydown", pressed, { capture: true });
      return () =>
        window.removeEventListener("keydown", pressed, { capture: true });
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawingActive]);

  useEffect(() => {
    scheduleOverlayPaint();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool, drawings, drawingsHidden, version, viewKey, selectedId]);

  const scheduleOverlayPaint = () => {
    if (paintQueued.current) {
      return;
    }
    paintQueued.current = true;
    const run = () => {
      paintQueued.current = false;
      paintOverlayNow();
    };
    // A hidden tab pauses animation frames, which used to leave the queue
    // stuck and the rules unpainted until the reader came back. Painting now
    // is cheap and only happens on data or tool changes.
    if (document.visibilityState === "hidden") {
      run();
      return;
    }
    requestAnimationFrame(run);
  };

  const paintOverlayNow = () => {
    const canvas = overlay.current;
    const wrapperEl = wrapper.current;
    const state = engine.current;
    if (canvas === null || wrapperEl === null || state === null) {
      return;
    }
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const cssWidth = wrapperEl.clientWidth;
    const cssHeight = wrapperEl.clientHeight;
    if (canvas.width !== Math.round(cssWidth * dpr)
      || canvas.height !== Math.round(cssHeight * dpr)) {
      canvas.width = Math.round(cssWidth * dpr);
      canvas.height = Math.round(cssHeight * dpr);
    }
    const context = canvas.getContext("2d");
    if (context === null) {
      return;
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    const frame = frameFor(state.chart, cssWidth, cssHeight);
    // The drawing positions: built from the tape's own bar list, so a
    // drawing is mapped in bar-index space and never dropped for sitting
    // between bars.
    const positions = makePositions(state.chart, state.candles,
      state.barTimes, state.realTimes);
    const drag = dragRef.current;
    const midDrag: MeasureResult | null = drag !== null
      && drag.kind === "measure" && drag.b !== null
      ? measureBetween(drag.a, drag.b)
      : null;
    // The profile tool's own bars, handed in as the columns the chart is
    // already drawing. Null when nothing has arrived: the tool then says so
    // rather than inventing a distribution.
    const bars: ProfileBarSource | null = state.data === null ? null : {
      time: state.data.time,
      high: state.data.high,
      low: state.data.low,
      volume: state.data.volume,
    };
    // A grab in flight paints its preview; the app only hears the result on
    // release, so a drag costs no renders and no notebook writes.
    const edit = editRef.current;
    const kept = overlayProps.current.drawings ?? [];
    const shown = edit !== null && edit.preview !== null
      ? kept.map((drawing) =>
        (drawing.id === edit.id ? edit.preview! : drawing))
      : kept;
    paintOverlay(context, state.chart, state.candles, frame, {
      drawings: shown,
      hidden: overlayProps.current.drawingsHidden ?? false,
      selectedId: edit !== null ? edit.id : selectedRef.current,
      toolColor: "#2962ff",
      midDrag,
      positions,
      zones: state.zonePaints,
      smc: state.smcPaint,
      bars,
    });
    // Session rules last, so a white dotted line is never hidden under a
    // drawing. They run down every pane but stop at the time axis.
    if (state.rules !== null) {
      const axisHeight = Math.max(0, state.chart.timeScale().height());
      paintSessionBreaks(context, state.chart, frame, state.rules.list, {
        line: "rgba(255, 255, 255, 0.55)",
        label: "rgba(255, 255, 255, 0.75)",
      }, true, Math.max(0, cssHeight - axisHeight), dpr, false,
      state.rules.indexOf);
    }
    if (drag !== null) {
      paintLive(context, state.chart, state.candles, frame, drag, positions,
        bars);
    }
    // Last, so the axis dates are never hidden under a drawing.
    paintDayAxis(context, state.chart, state.realTimes, cssWidth, cssHeight,
      axisSpanDays.current);
    paintMonthAxis(context, state.chart, state.realTimes, cssWidth, cssHeight,
      axisSpanDays.current);
    paintYearAxis(context, state.chart, state.realTimes, cssWidth, cssHeight,
      axisSpanDays.current);
  };

  const paintLive = (
    context: CanvasRenderingContext2D,
    chart: ReturnType<typeof createChart>,
    candles: ISeriesApi<"Candlestick", Time>,
    frame: ReturnType<typeof frameFor>,
    drag: NonNullable<typeof dragRef.current>,
    positions: OverlayPositions,
    bars: ProfileBarSource | null,
  ) => {
    if (drag.b === null) {
      return;
    }
    if (drag.kind === "measure") {
      return; // painted by paintOverlay's measure block
    }
    const points: [AnchoredPoint, AnchoredPoint | null] =
      drag.kind === "flatTop" || drag.kind === "flatBottom"
        // A flat never slants: hold the first anchor's level.
        ? [{ t: drag.a.t, price: drag.a.price },
           { t: drag.b.t, price: drag.a.price }]
        : [drag.a, drag.b];
    paintOne(context, chart, candles, frame, {
      id: "live",
      kind: drag.kind,
      points,
    }, positions, bars);
  };

  /**
   * The pointer back into tape coordinates, margins and all.
   *
   * The overlay paints at a fractional bar index, so the pointer is read the
   * same way: `coordinateToLogical` answers anywhere on the surface,
   * including the empty margin after the newest bar, and `realTimeAt` is the
   * exact inverse of the painter's own `xAt`. Reading the instant through a
   * nearest-bar lookup instead collapsed that margin onto the last candle,
   * which is why a long trend stopped dead at the newest bar.
   */
  const anchorFromPointer = (
    state: EngineState,
    x: number,
    y: number,
  ): AnchoredPoint | null => {
    const logical = state.chart.timeScale().coordinateToLogical(x);
    const price = state.candles.coordinateToPrice(y);
    if (logical === null || price === null || state.realTimes.length === 0) {
      return null;
    }
    const t = realTimeAt(state.realTimes, Number(logical));
    return Number.isFinite(t) ? { t, price } : null;
  };

  /** The overlay's mapping for a pointer, shared by paint and hit-testing. */
  const pointerFrame = (state: EngineState) => {
    const el = wrapper.current;
    const cssWidth = el?.clientWidth ?? 0;
    const cssHeight = el?.clientHeight ?? 0;
    return {
      frame: frameFor(state.chart, cssWidth, cssHeight),
      positions: makePositions(state.chart, state.candles,
        state.barTimes, state.realTimes),
    };
  };

  const drawingAt = (state: EngineState, x: number, y: number) => {
    const list = overlayProps.current.drawings ?? [];
    if (list.length === 0) {
      return null;
    }
    const { frame, positions } = pointerFrame(state);
    return hitDrawing(list, x, y, positions, frame);
  };

  /** Apply a grab in progress: the whole shape, or the end under the pointer. */
  const onEditMove = (event: PointerEvent) => {
    const edit = editRef.current;
    const state = engine.current;
    const el = wrapper.current;
    if (edit === null || state === null || el === null) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const anchor = anchorFromPointer(state, event.clientX - rect.left,
      event.clientY - rect.top);
    if (anchor === null) {
      return;
    }
    const [a, b] = edit.original;
    let points: readonly [AnchoredPoint, AnchoredPoint | null];
    if (edit.endpoint === 0) {
      points = [anchor, b];
    } else if (edit.endpoint === 1) {
      points = [a, anchor];
    } else {
      const dt = anchor.t - edit.grab.t;
      const dp = anchor.price - edit.grab.price;
      points = [
        { t: a.t + dt, price: a.price + dp },
        b === null ? null : { t: b.t + dt, price: b.price + dp },
      ];
    }
    // A flat never slants: hold the first anchor's level.
    if (edit.kind === "flatTop" || edit.kind === "flatBottom") {
      const first = points[0];
      const second = points[1];
      points = [first, second === null ? null : { t: second.t, price: first.price }];
    }
    edit.preview = { id: edit.id, kind: edit.kind, points };
    scheduleOverlayPaint();
  };

  const onEditUp = () => {
    const edit = editRef.current;
    editRef.current = null;
    window.removeEventListener("pointermove", onEditMove);
    window.removeEventListener("pointerup", onEditUp);
    window.removeEventListener("pointercancel", onEditUp);
    if (edit !== null && edit.preview !== null) {
      onDrawingChange?.(edit.preview);
    }
    scheduleOverlayPaint();
  };

  /**
   * A kept drawing is grabbable in cursor mode: pressing it picks it up, and
   * the press is swallowed so the chart does not pan underneath. A press on
   * empty space is left entirely to the chart, so reading still works.
   */
  const onWrapperDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = engine.current;
    const el = wrapper.current;
    if (state === null || el === null || drawingActive || event.button !== 0) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const found = drawingAt(state, x, y);
    if (found === null) {
      if (selectedRef.current !== null) {
        setSelectedId(null);
        scheduleOverlayPaint();
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (found.badge) {
      onDrawingDelete?.(found.drawing.id);
      setSelectedId(null);
      scheduleOverlayPaint();
      return;
    }
    setSelectedId(found.drawing.id);
    const grab = anchorFromPointer(state, x, y) ?? found.drawing.points[0];
    editRef.current = {
      id: found.drawing.id,
      kind: found.drawing.kind,
      original: found.drawing.points,
      grab,
      endpoint: found.endpoint,
      preview: found.drawing,
    };
    window.addEventListener("pointermove", onEditMove);
    window.addEventListener("pointerup", onEditUp);
    window.addEventListener("pointercancel", onEditUp);
    scheduleOverlayPaint();
  };

  /** The pointer over a kept drawing shows the grab cursor. */
  const onWrapperMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = engine.current;
    const el = wrapper.current;
    if (state === null || el === null) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    // The price at the pointer's own height: read from the candle scale so
    // the tag names the exact price under the cursor, not only a bar's close.
    // The hovered bar's date or time sits on the other side of the cursor.
    const tip = priceTip.current;
    const stampTip = timeTip.current;
    if (tip !== null || stampTip !== null) {
      const pane = state.chart.panes()[0];
      const paneHeight = pane === undefined ? rect.height : pane.getHeight();
      const price = y >= 0 && y <= paneHeight
        ? state.candles.coordinateToPrice(y) : null;
      const valid = price !== null && Number.isFinite(price)
        && x >= 0 && x <= rect.width;
      if (!valid) {
        if (tip !== null) {
          tip.hidden = true;
        }
        if (stampTip !== null) {
          stampTip.hidden = true;
        }
      } else {
        if (tip !== null) {
          tip.textContent = formatPrice(price, 2);
          tip.hidden = false;
          const width = tip.offsetWidth;
          const left = x + 14 + width > rect.width ? x - 14 - width : x + 14;
          tip.style.transform =
            `translate(${Math.round(left)}px, ${Math.round(y)}px) translateY(-50%)`;
        }
        if (stampTip !== null) {
          let label = "";
          if (state.realTimes.length > 0) {
            const logical = state.chart.timeScale().coordinateToLogical(x);
            if (logical !== null) {
              const index = Math.max(0, Math.min(state.realTimes.length - 1,
                Math.round(Number(logical))));
              const realMs = state.realTimes[index];
              if (realMs !== undefined && Number.isFinite(realMs)) {
                const moment = new Date(realMs);
                if (!Number.isNaN(moment.getTime())) {
                  label = isCalendarRung(resolution)
                    ? resolution === "1M"
                      ? karachiMonth.format(moment)
                      : karachiDayYear.format(moment)
                    : karachiClock.format(moment);
                }
              }
            }
          }
          if (label.length === 0) {
            stampTip.hidden = true;
          } else {
            stampTip.textContent = label;
            stampTip.hidden = false;
            const width = stampTip.offsetWidth;
            const left = x - 14 - width >= 4 ? x - 14 - width : x + 14;
            stampTip.style.transform =
              `translate(${Math.round(left)}px, ${Math.round(y)}px) translateY(-50%)`;
          }
        }
      }
    }
    if (drawingActive || editRef.current !== null) {
      return;
    }
    const found = drawingAt(state, x, y);
    setHovering(found !== null);
  };

  // Delete or Backspace removes the picked drawing; Escape lets it go. The
  // notebook stays until the reader asks for it, so one line can go alone.
  useEffect(() => {
    if (selectedId === null) {
      return undefined;
    }
    const pressed = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
        || target?.isContentEditable === true) {
        return;
      }
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        onDrawingDelete?.(selectedId);
        setSelectedId(null);
        scheduleOverlayPaint();
        return;
      }
      if (event.key === "Escape") {
        setSelectedId(null);
        scheduleOverlayPaint();
      }
    };
    window.addEventListener("keydown", pressed, { capture: true });
    return () =>
      window.removeEventListener("keydown", pressed, { capture: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, onDrawingDelete]);

  // A drawing the app no longer holds cannot stay picked.
  useEffect(() => {
    if (selectedId !== null
      && !(drawings ?? []).some((drawing) => drawing.id === selectedId)) {
      setSelectedId(null);
    }
  }, [drawings, selectedId]);

  const onOverlayDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const state = engine.current;
    if (state === null || !drawingActive) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const anchor = anchorFromPointer(state, x, y);
    if (anchor === null) {
      return;
    }
    if (activeTool === "hline" || activeTool === "hray") {
      const drawing: Drawing = {
        id: newDrawingId(),
        kind: activeTool,
        points: [anchor, null],
      };
      onDrawingComplete?.(drawing);
      return;
    }
    dragRef.current = {
      kind: activeTool === "measure" ? "measure"
        : activeTool === "trend" ? "trend"
        : activeTool === "ob" ? "ob"
        : activeTool === "flatTop" ? "flatTop"
        : activeTool === "fib" ? "fib"
        : activeTool === "profile" ? "profile"
        : "flatBottom",
      a: anchor,
      b: null,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A synthetic pointer (assistive or test) cannot be captured; keep it.
    }
    scheduleOverlayPaint();
  };

  const onOverlayMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    const state = engine.current;
    if (drag === null || state === null) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const anchor = anchorFromPointer(
      state,
      event.clientX - rect.left,
      event.clientY - rect.top,
    );
    if (anchor !== null) {
      drag.b = anchor;
      scheduleOverlayPaint();
    }
  };

  const onOverlayUp = () => {
    const drag = dragRef.current;
    const state = engine.current;
    if (drag === null || state === null) {
      return;
    }
    dragRef.current = null;
    if (drag.kind === "measure") {
      scheduleOverlayPaint();
      return; // a measure is read, never kept
    }
    const points: [AnchoredPoint, AnchoredPoint | null] =
      drag.kind === "flatTop" || drag.kind === "flatBottom"
        ? [{ t: drag.a.t, price: drag.a.price },
           drag.b === null
             ? null
             : { t: drag.b.t, price: drag.a.price }]
        : [drag.a, drag.b];
    onDrawingComplete?.({
      id: newDrawingId(),
      kind: drag.kind,
      points,
    });
    scheduleOverlayPaint();
  };

  // The note describes the data behind the tape, so derive it again whenever a
  // new dataset lands, not only when the reader pans or zooms.
  useEffect(() => {
    refreshHistoryEdge.current?.();
  }, [series, version, resolution]);

  const grabbable = !drawingActive && hovering;

  return (
    <div
      className="chart tv-chart"
      ref={wrapper}
      onPointerDownCapture={onWrapperDown}
      onPointerMoveCapture={onWrapperMove}
      onPointerLeave={() => {
        setHovering(false);
        if (priceTip.current !== null) {
          priceTip.current.hidden = true;
        }
        if (timeTip.current !== null) {
          timeTip.current.hidden = true;
        }
      }}
    >
      <div
        ref={surface}
        className="chart__canvas chart__tv"
        tabIndex={0}
        aria-label={`Candlestick chart. ${sessionLabel} ${series.length} bars. ` +
          "Drag to pan, wheel to zoom."}
        data-bars={series.length}
      />
      {hasBars ? null : (
        <p className="chart__empty" role="status">
          {emptyNote}
        </p>
      )}
      <p className="chart__edge" hidden={edgeNote === null}>
        {edgeNote ?? ""}
      </p>
      {/* The TV legend: OHLC + change, live under the pointer. */}
      <div className="tv-legend" ref={legend} aria-live="off" />
      {/* The price at the pointer's own point, right beside the cursor. */}
      <div className="tv-price-tip" ref={priceTip} hidden aria-hidden="true" />
      {/* The hovered bar's date or time, on the left of the cursor. */}
      <div className="tv-time-tip" ref={timeTip} hidden aria-hidden="true" />
      {/* Each study pane names itself at its own top-left. */}
      <div className="tv-studies" ref={studyLayer} aria-hidden="true" />
      {/* The drawing overlay: interactive only while a tool is picked, so
          reading (pan, zoom, crosshair) is never blocked by it. */}
      <canvas
        ref={overlay}
        className="tv-overlay"
        style={drawingActive
          ? { pointerEvents: "auto", cursor: "crosshair" }
          : grabbable
            ? { pointerEvents: "auto", cursor: "grab" }
            : { pointerEvents: "none" } as React.CSSProperties}
        onPointerDown={onOverlayDown}
        onPointerMove={onOverlayMove}
        onPointerUp={onOverlayUp}
        onPointerCancel={onOverlayUp}
        aria-hidden={drawingActive ? "false" : "true"}
        aria-label={drawingActive
          ? "Drawing surface: click or drag to place the selected tool."
          : "Drawings"}
      />
    </div>
  );
}

/**
 * The TV legend, written straight into one DOM node. Every field wears the
 * bar's own colour: teal above the prior close, red below, grey when flat.
 * When the series carries a volume counter the readout ends with it.
 */
function writeLegend(
  state: EngineState,
  at: number | undefined,
  legendEl: HTMLElement,
  withVolume: boolean,
  dailyRung = false,
): void {
  if (at === undefined || state.data === null
    || at < 0 || at >= state.data.length) {
    return;
  }
  const i = at;
  const close = state.data.close[i];
  if (close === undefined) {
    return;
  }
  const priorRaw = i > 0 ? state.data.close[i - 1] : close;
  const prior = priorRaw ?? close;
  const change = close - prior;
  const changePct = prior !== 0 ? (change / prior) * 100 : 0;
  const tone = change > 0 ? "var(--tv-up)" : change < 0
    ? "var(--tv-down)" : "var(--tv-muted)";
  const stampMs = state.data.time[i];
  if (stampMs === undefined) {
    return;
  }
  const colour = (value: number): string => {
    const previous = i > 0 ? (state.data!.close[i - 1] ?? value) : value;
    const own = value - previous;
    return own > 0 ? "var(--tv-up)" : own < 0 ? "var(--tv-down)"
      : "var(--tv-muted)";
  };
  const open = state.data.open[i] ?? close;
  const high = state.data.high[i] ?? close;
  const low = state.data.low[i] ?? close;
  const stampedVolume = state.data.volume[i] ?? Number.NaN;
  const bought = state.data.buy?.[i];
  const sold = state.data.sell?.[i];
  const net = bought !== undefined && sold !== undefined
    ? bought - sold : Number.NaN;

  // A daily bar wears the noon stamp that keeps it inside its own date. That
  // stamp is a calendar position, not a trade time, so a calendar rung (and
  // any daily context row behind an intraday chart) names the day only.
  const dailyBar = dailyRung || state.dailyFlags[i] === true;

  // The reader can turn delta on or off; when active the legend labels the
  // measured tape split, otherwise it reports the venue's raw volume counter.
  const volumeHtml = !withVolume || !state.volumeShown
    ? ""
    : state.deltaShown && Number.isFinite(net)
      ? `<span class="tv-legend__field">Δ <b style="color:${
        net >= 0 ? "var(--tv-up)" : "var(--tv-down)"
      }">${formatVolume(net)}</b></span>`
      : `<span class="tv-legend__field">V <b>` +
        `${formatVolume(stampedVolume)}</b></span>`;
  legendEl.innerHTML =
    `<span class="tv-legend__stamp">` +
    `<span class="tv-legend__day">` +
    (dailyBar
      ? karachiDayYear.format(new Date(stampMs))
      : karachiDay.format(new Date(stampMs))) +
    `</span>` +
    (dailyBar ? "" : " " + karachiClock.format(new Date(stampMs))) +
    `</span>` +
    `<span class="tv-legend__field">O <b style="color:${colour(open)}">` +
    `${formatPrice(open, 2)}</b></span>` +
    `<span class="tv-legend__field">H <b style="color:${colour(high)}">` +
    `${formatPrice(high, 2)}</b></span>` +
    `<span class="tv-legend__field">L <b style="color:${colour(low)}">` +
    `${formatPrice(low, 2)}</b></span>` +
    `<span class="tv-legend__field">C <b style="color:${colour(close)}">` +
    `${formatPrice(close, 2)}</b></span>` +
    `<span class="tv-legend__field" style="color:${tone}">` +
    `${change >= 0 ? "+" : ""}${formatPrice(change, 2)} ` +
    `(${change >= 0 ? "+" : ""}${changePct.toFixed(2)}%)</span>` +
    volumeHtml;
}

// ---------------------------------------------------------------------------
// Study pane legends
// ---------------------------------------------------------------------------

/** A study's name: the script's own name when it has one, its type otherwise. */
function studyTitle(spec: IndicatorSpec): string {
  if (spec.type === "formula") {
    const raw = spec.params["name"];
    const named = typeof raw === "string" ? raw.trim() : "";
    if (named.length > 0) {
      return named;
    }
  }
  return definitionFor(spec.type)?.label ?? spec.type;
}

/** One value in a study legend: shares are counted, prices are quoted. */
function legendValue(value: number): string {
  if (!Number.isFinite(value)) {
    return "-";
  }
  if (Math.abs(value) >= 10_000) {
    return formatVolume(value);
  }
  return formatPrice(value, 2);
}

/**
 * The study panes' legends, TradingView's way.
 *
 * Each pane names itself at its top-left with its colour, its name and the
 * value under the crosshair, so a pane is never an unlabelled axis. The nodes
 * live in one overlay layer over the plate and are written - never rendered -
 * so a pointer move costs one innerHTML, not a React pass. The pane index is
 * found by series identity rather than a stored number: removing a study
 * shifts every pane below it, and a stale index would put a legend one pane
 * too high.
 */
function paintStudyLegends(
  state: EngineState,
  at: number | null,
  layer: HTMLElement | null,
): void {
  if (layer === null) {
    return;
  }
  // A rebuilt engine starts with an empty table over the layer the previous
  // one wrote its legends into. Those nodes answer to nobody now - a rung
  // switch would leave a study's name hanging in the price pane - so they go
  // back before this pass names anything.
  for (const child of Array.from(layer.children)) {
    let known = false;
    for (const node of state.studyNodes.values()) {
      if (node === child) {
        known = true;
        break;
      }
    }
    if (!known) {
      child.remove();
    }
  }
  // A study that was switched off or removed gives back its node.
  for (const [id, node] of state.studyNodes) {
    if (!state.studies.has(id)) {
      node.remove();
      state.studyNodes.delete(id);
    }
  }
  if (state.studies.size === 0) {
    return;
  }
  const panes = state.chart.panes();
  // The top of each pane, in the overlay layer's own pixels. Measured off the
  // pane rows themselves: adding up the pane heights misses the separators and
  // leaves the legend floating a row below the pane's own top edge.
  const layerTop = layer.getBoundingClientRect().top;
  const tops = panes.map((pane) => {
    const row = pane.getHTMLElement();
    return row === null ? 0 : row.getBoundingClientRect().top - layerTop;
  });
  // A pane added in this very pass has not been laid out yet: every row
  // measures zero until the engine draws its first frame, and a legend placed
  // from those numbers flashes inside the price pane. Name the study now,
  // then place the names again once the rows have a height.
  if (tops.length > 1 && tops.every((top) => top === 0)
      && layer.dataset.relayout !== "1") {
    layer.dataset.relayout = "1";
    requestAnimationFrame(() => {
      delete layer.dataset.relayout;
      paintStudyLegends(state, null, layer);
    });
  }
  const owns = (study: StudyLegend, series: unknown): boolean =>
    study.ref.lines.some((line) => (line as unknown) === series)
      || (study.ref.histogram !== undefined
        && (study.ref.histogram as unknown) === series);
  for (const [id, study] of state.studies) {
    const index = panes.findIndex((pane) =>
      pane.getSeries().some((series) => owns(study, series)));
    if (index <= 0) {
      // The price pane keeps its own OHLC legend, and a study with no series
      // of its own - a delta study on a calendar rung, say - has no pane to
      // name. Its node goes with the pane, or it would hang inside the price
      // pane still reading the last session's delta.
      const stale = state.studyNodes.get(id);
      if (stale !== undefined) {
        stale.remove();
        state.studyNodes.delete(id);
      }
      continue;
    }
    let node = state.studyNodes.get(id);
    if (node === undefined) {
      node = document.createElement("div");
      node.className = "tv-study";
      node.setAttribute("aria-hidden", "true");
      state.studyNodes.set(id, node);
    }
    if (node.parentElement !== layer) {
      layer.appendChild(node);
    }
    node.style.top = `${tops[index] ?? 0}px`;
    if (!layer.isConnected) {
      continue;
    }
    if (at === null) {
      continue; // a reflow: the values already written are still right
    }
    const i = at;
    const fields: string[] = [];
    if (study.histogram !== null) {
      const net = study.histogram.values[i];
      if (net !== undefined && Number.isFinite(net)) {
        const tone = net >= 0 ? "var(--tv-up)" : "var(--tv-down)";
        fields.push(`<span class="tv-study__field">Δ ` +
          `<b style="color:${tone}">` +
          `${net > 0 ? "+" : ""}${formatVolume(net)}</b></span>`);
      }
      const bought = state.data?.buy?.[i];
      const sold = state.data?.sell?.[i];
      if (bought !== undefined && sold !== undefined
          && Number.isFinite(bought) && Number.isFinite(sold)) {
        fields.push(`<span class="tv-study__field">Buy ` +
          `<b style="color:var(--tv-up)">${formatVolume(bought)}</b></span>`);
        fields.push(`<span class="tv-study__field">Sell ` +
          `<b style="color:var(--tv-down)">${formatVolume(sold)}</b></span>`);
      }
    }
    for (const line of study.lines) {
      const value = line.values[i];
      if (value === undefined || !Number.isFinite(value)) {
        continue;
      }
      fields.push(`<span class="tv-study__field">${line.label} ` +
        `<b style="color:${line.color}">${legendValue(value)}</b></span>`);
    }
    node.innerHTML =
      `<span class="tv-study__tick" style="background:${study.color}">` +
      `</span><span class="tv-study__title">${study.title}</span>` +
      fields.join("");
  }
}

// ---------------------------------------------------------------------------
// Live-shape paint: the mid-drag line, through the kept painter.
// ---------------------------------------------------------------------------

function paintOne(
  context: CanvasRenderingContext2D,
  chart: ReturnType<typeof createChart>,
  candles: ISeriesApi<"Candlestick", Time>,
  frame: ReturnType<typeof frameFor>,
  shape: Drawing,
  positions: OverlayPositions,
  bars: ProfileBarSource | null,
): void {
  // The live shape draws through the same painter as the kept ones.
  paintOverlay(context, chart, candles, frame, {
    drawings: [shape],
    hidden: false,
    toolColor: "#2962ff",
    midDrag: null,
    positions,
    bars,
    clear: false,
  });
}

// ---------------------------------------------------------------------------
// Indicator panes
// ---------------------------------------------------------------------------

/**
 * The indicators, on the chart the TV way: an overlay indicator paints on
 * the price pane, a pane indicator owns its own pane beneath the volume,
 * the first one starting at pane 2 (0 price, 1 volume). This runs on a
 * freshly built engine or on new bars; series then exist once and feed.
 */
/**
 * The chart's own grain, without the daily history behind it.
 *
 * An indicator is a statement about this rung's bars. Feeding it a decade of
 * daily closes and then a week of minute candles calculates a different
 * statistic than the label says, so the study starts at the first recorded
 * bar and the older context carries no line at all.
 */
function intradaySeries(
  data: SeriesData,
): { data: SeriesData; offset: number } {
  if (data.daily === undefined) {
    return { data, offset: 0 };
  }
  let offset = 0;
  while (offset < data.length && data.daily[offset] === 1) {
    offset += 1;
  }
  if (offset === 0) {
    return { data, offset: 0 };
  }
  const length = data.length - offset;
  const slice = (values: Float64Array): Float64Array => values.slice(offset);
  return {
    data: {
      ...data,
      length,
      time: slice(data.time),
      open: slice(data.open),
      high: slice(data.high),
      low: slice(data.low),
      close: slice(data.close),
      volume: slice(data.volume),
      ...(data.synthetic === undefined
        ? {} : { synthetic: data.synthetic.slice(offset) }),
      ...(data.buy === undefined ? {} : { buy: data.buy.slice(offset) }),
      ...(data.sell === undefined ? {} : { sell: data.sell.slice(offset) }),
      daily: new Uint8Array(length),
    },
    offset,
  };
}

/** Put a study's values back on the chart's own bar indices. */
function padOutput(
  output: IndicatorOutput,
  offset: number,
  total: number,
): IndicatorOutput {
  if (offset === 0) {
    return output;
  }
  const pad = (values: Float64Array): Float64Array => {
    const padded = new Float64Array(total);
    padded.fill(Number.NaN);
    padded.set(values, offset);
    return padded;
  };
  return {
    ...output,
    lines: output.lines.map((line) => ({ ...line, values: pad(line.values) })),
    ...(output.histogram === undefined
      ? {} : { histogram: { ...output.histogram, values: pad(output.histogram.values) } }),
  };
}

function buildIndicators(
  state: EngineState,
  specs: readonly IndicatorSpec[],
  data: SeriesData,
  tokens: TvTheme,
): void {
  const view = intradaySeries(data);
  const outputs = computeIndicators(specs, view.data)
    .map((output) => padOutput(output, view.offset, data.length));
  // Pane 0 is the price (volume rides its own overlay scale), so the first
  // study pane is pane 1.
  let nextPane = 1;
  // A study the reader switched off draws no output at all, so the loop
  // below never reaches it: sweep the specs first and take every series
  // their pane still holds back off the chart, then give the pane itself
  // back to the chart.
  const drawn = new Set(outputs
    .filter((output) => output.error === undefined)
    .map((output) => output.id));
  const specById = new Map(specs.map((spec) => [spec.id, spec]));
  for (const spec of specs) {
    if (drawn.has(spec.id) || !state.panes.has(spec.id)) {
      continue;
    }
    const stale = state.panes.get(spec.id)!;
    for (const gone of stale.lines) {
      state.chart.removeSeries(gone);
    }
    if (stale.histogram !== undefined) {
      state.chart.removeSeries(stale.histogram);
    }
    const stalePane = stale.pane;
    if (stalePane !== undefined) {
      state.chart.removePane(stalePane);
    }
    state.panes.delete(spec.id);
  }
  for (const output of outputs) {
    if (output.error !== undefined) {
      continue;
    }
    const isPane = output.placement === "pane";
    const existing = state.panes.get(output.id);
    if (existing !== undefined) {
      for (let li = 0; li < output.lines.length && li < existing.lines.length; li += 1) {
        const priorLine = existing.lines[li];
        const nextLine = output.lines[li];
        if (priorLine !== undefined && nextLine !== undefined) {
          priorLine.setData(lineData(data, nextLine.values, state.chartTimes));
        }
      }
      if (existing.histogram !== undefined && output.histogram !== undefined) {
        existing.histogram.setData(histData(data, output, state.chartTimes));
      }
      continue;
    }

    const paneIndex = isPane ? nextPane : 0;
    if (isPane) {
      // Every study pane shares the height left under the price pane, never
      // the price pane's own share.
      state.chart.addPane().setStretchFactor(1);
      nextPane += 1;
    }
    const lines: ISeriesApi<"Line", Time>[] = [];
    for (const line of output.lines) {
      const points = lineData(data, line.values, state.chartTimes);
      if (points.length === 0) {
        continue;
      }
      const lineSeries = state.chart.addSeries(LineSeries, {
        color: line.color,
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: isPane && output.lines.length === 1,
      }, paneIndex);
      lineSeries.setData(points);
      fixRange(lineSeries, output.range);
      lines.push(lineSeries);
    }
    let histogram: ISeriesApi<"Histogram", Time> | undefined;
    if (output.histogram !== undefined) {
      const bars = histData(data, output, state.chartTimes);
      if (bars.length > 0) {
        // A volume study's axis counts shares, not a price: without this the
        // delta pane printed "20,000,000.00" on every tick.
        const kind = specById.get(output.id)?.type ?? output.type;
        const counted = kind === "volumedelta";
        histogram = state.chart.addSeries(HistogramSeries, {
          priceLineVisible: false,
          lastValueVisible: isPane,
          base: 0,
          ...(counted
            ? {
              priceFormat: {
                type: "custom" as const,
                formatter: (value: number) => countTick(value),
                tickmarksFormatter: (values: number[]) =>
                  values.map((value) => countTick(value)),
              },
            }
            : {}),
        }, paneIndex);
        histogram.setData(bars);
        fixRange(histogram, output.range);
        if (counted && isPane) {
          // A delta pane is read against zero, so its scale is symmetric:
          // the visible bars grow up and down equally from the baseline, and
          // one outsized print cannot squash the pane into a hairline.
          const cap = deltaSpanCap(bars.map((bar) => bar.value));
          histogram.applyOptions({
            autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
              const base = original();
              const range = base?.priceRange;
              if (cap <= 0 || range === undefined || range === null) {
                return base;
              }
              const widest = Math.max(
                Math.abs(range.minValue),
                Math.abs(range.maxValue),
              );
              const span = Math.min(widest, cap);
              if (span <= 0) {
                return base;
              }
              return {
                priceRange: { minValue: -span, maxValue: span },
                margins: base?.margins,
              };
            },
          });
        }
        if (isPane) {
          // Delta is a signed bar: its baseline belongs on the plate.
          histogram.createPriceLine({
            price: 0,
            color: "rgba(209, 212, 220, 0.28)",
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: false,
            title: "",
          });
        }
      }
    }
    if (isPane) {
      // Room above the bars for the pane's own legend, and a little air
      // under them, so a study never reads as clipped at its own frame. A
      // delta pane keeps the two thirds equal instead: its zero line is the
      // thing being read, so it belongs near the middle.
      const counted = output.histogram !== undefined
        && (specById.get(output.id)?.type ?? output.type) === "volumedelta";
      state.chart.priceScale("right", paneIndex).applyOptions({
        scaleMargins: output.histogram === undefined
          ? { top: 0.16, bottom: 0.08 }
          : counted
            ? { top: 0.12, bottom: 0.06 }
            : { top: 0.26, bottom: 0.04 },
      });
    }
    const ref: PaneRef = histogram === undefined
      ? { lines }
      : { lines, histogram };
    state.panes.set(output.id,
      isPane ? { ...ref, pane: paneIndex } : ref);
  }
  // What each study pane has to say about itself, rebuilt with the series:
  // the legend reads the same values the lines carry, so it never drifts.
  state.studies.clear();
  for (const output of outputs) {
    const ref = state.panes.get(output.id);
    if (output.error !== undefined || output.placement !== "pane"
        || ref === undefined || ref.pane === undefined) {
      continue;
    }
    const spec = specById.get(output.id);
    state.studies.set(output.id, {
      title: spec === undefined ? output.label : studyTitle(spec),
      color: spec?.color ?? output.lines[0]?.color ?? tokens.text,
      lines: output.lines.map((line) => ({
        label: line.label,
        color: line.color,
        values: line.values,
      })),
      histogram: output.histogram === undefined ? null : {
        values: output.histogram.values,
        positive: output.histogram.positive,
        negative: output.histogram.negative,
      },
      ref,
    });
  }
  // The pane stretch is what a fresh build loses: with the series attached
  // and measured, the price pane keeps the room, every study pane keeps its
  // share, and a delta pane - which reads two ways from zero - gets a little
  // more of it, so its bars are not a strip under the price.
  const weights = new Map<number, number>();
  for (const ref of state.panes.values()) {
    if (ref.pane !== undefined && ref.histogram !== undefined) {
      weights.set(ref.pane, 2);
    }
  }
  state.chart.panes().forEach((pane, index) => {
    pane.setStretchFactor(index === 0 ? 5 : (weights.get(index) ?? 1));
  });
}

/** A fixed indicator range (RSI 0-100) pins its pane's scale. */
/**
 * The session rules for this rung, plus the bar each one opens on.
 *
 * A break names the session by its first bar's real instant, and the chart
 * draws those bars packed one slot apart; the map is how the painter finds
 * the rule's column without trusting a calendar between sessions.
 *
 * The rule is the date change (see `dayBreaks`), never the exchange's own
 * lunch: the candles between two rules must be exactly one session of this
 * rung, so a 1h block holds six candles from Monday to Thursday and five on
 * Friday, whose lunch is a gap inside one date rather than a second session.
 * Friday was the case that broke the band rule: it drew a rule at the lunch
 * and split one session's five candles into three and two.
 */
function sessionRuleMap(
  times: readonly number[],
  resolution: Resolution,
): SessionRules | null {
  const list = dayBreaks(times, resolution);
  if (list.length === 0) {
    return null;
  }
  const slots = new Map<number, number>();
  for (let i = 0; i < times.length; i += 1) {
    const t = times[i];
    if (t !== undefined && !slots.has(t)) {
      slots.set(t, i);
    }
  }
  return { list, indexOf: (t) => slots.get(t) ?? null };
}

function zoneNumber(
  spec: IndicatorSpec,
  key: string,
  fallback: number,
): number {
  const value = spec.params[key];
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * The liquidity zones to paint, when the study is on the chart.
 *
 * Computed from the accepted tape, so a zone's bar index and its instant are
 * the same index and instant the candles use.
 *
 * The study is the native one, or a pasted script that opens boxes: its own
 * "Rehan1" preset is the reader's name for the QoR source, whose box half the
 * formula engine cannot replay. A script asking for `box.new` therefore gets
 * this module's bands - the same pivots, the same ATR half-widths - while its
 * plot half stays the formula's own line. Its parameters are the script's
 * inputs, which are unavailable here, so the study's defaults, identical to
 * the source's own defaults, apply.
 */
function zonePaintsFor(
  specs: readonly IndicatorSpec[],
  bars: readonly ZoneSourceBar[],
): LiquidityZonePaint[] {
  const paints: LiquidityZonePaint[] = [];
  for (const item of specs) {
    if (!item.visible || item.type !== "liquiditymtf") {
      continue;
    }
    paints.push(...mtfPaintsFor(item, bars));
  }
  const spec = specs.find((item) => {
    if (!item.visible) {
      return false;
    }
    if (item.type === "liquidityzones") {
      return true;
    }
    if (item.type !== "formula") {
      return false;
    }
    const source = item.params["expr"];
    return typeof source === "string" && scriptDrawsZones(source);
  });
  if (spec === undefined || bars.length === 0) {
    return paints;
  }
  const high = new Float64Array(bars.length);
  const low = new Float64Array(bars.length);
  const close = new Float64Array(bars.length);
  const daily = new Uint8Array(bars.length);
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]!;
    high[i] = bar.high;
    low[i] = bar.low;
    close[i] = bar.close;
    daily[i] = bar.daily ? 1 : 0;
  }
  const zones = liquidityZones({ length: bars.length, high, low, close, daily }, {
    pivotLen: zoneNumber(spec, "pivotLen", 5),
    halfAtr: zoneNumber(spec, "halfAtr", 0.15),
    maxDistancePct: zoneNumber(spec, "maxDistancePct", 8),
    zonesPerSide: zoneNumber(spec, "zonesPerSide", 6),
  });
  for (const zone of zones) {
    const from = bars[zone.from]?.realMs;
    const to = bars[zone.to]?.realMs;
    if (from === undefined || to === undefined) {
      continue;
    }
    paints.push({ kind: zone.kind, from, to, top: zone.top, bottom: zone.bottom });
  }
  return paints;
}

/** What the zone studies read from the chart's own bars. */
interface ZoneSourceBar {
  readonly realMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly daily: boolean;
}

/**
 * REHAN2's boxes: the last confirmed swing each way on every requested
 * timeframe, tagged with the timeframe that found it, in the tape's own
 * instants so the overlay maps them like a drawing's anchors.
 *
 * A toggle is stored as 1 or 0; anything but zero shows that timeframe.
 */
function mtfPaintsFor(
  spec: IndicatorSpec,
  bars: readonly ZoneSourceBar[],
): LiquidityZonePaint[] {
  const zones = liquidityMtf(bars, {
    pivotStrength: zoneNumber(spec, "pivotStrength", 3),
    minZoneTicks: zoneNumber(spec, "minZoneTicks", 2),
    timeframes: [
      { label: "5m", minutes: 5, shown: zoneNumber(spec, "show5m", 1) !== 0 },
      { label: "15m", minutes: 15, shown: zoneNumber(spec, "show15m", 1) !== 0 },
      { label: "30m", minutes: 30, shown: zoneNumber(spec, "show30m", 1) !== 0 },
      { label: "1h", minutes: 60, shown: zoneNumber(spec, "show1h", 1) !== 0 },
    ],
  });
  return zones.map((zone) => ({
    // The script's own inverted mapping: BSL bands are its green, drawn under
    // a swing low; SSL bands its red, drawn over a swing high.
    kind: zone.kind === "bsl" ? "demand" : "supply",
    from: zone.from,
    to: zone.to,
    top: zone.top,
    bottom: zone.bottom,
    label: zone.label,
  }));
}

function smcNumber(spec: IndicatorSpec, key: string, fallback: number): number {
  const raw = spec.params[key];
  const parsed = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function smcToggle(spec: IndicatorSpec, key: string, fallback: boolean): boolean {
  const raw = spec.params[key];
  if (raw === undefined) {
    return fallback;
  }
  return Number(raw) !== 0;
}

function smcColor(spec: IndicatorSpec, key: string, fallback: string): string {
  const raw = spec.params[key];
  return typeof raw === "string" && raw.trim().length > 0 ? raw : fallback;
}

/** REHAN3: every visible PSX SMC study, mapped from bars to tape instants. */
function smcPaintsFor(
  specs: readonly IndicatorSpec[],
  bars: readonly ZoneSourceBar[],
): SmcOverlayPaint {
  const empty: SmcOverlayPaint = { structure: [], liquidity: [], gaps: [] };
  const spec = specs.find((item) => item.visible && item.type === "psxsmc");
  if (spec === undefined || bars.length === 0) {
    return empty;
  }
  const intraday = bars.some((bar) => !bar.daily);
  const source: SmcBar[] = [];
  for (const bar of bars) {
    if (intraday && bar.daily) {
      continue;
    }
    source.push({
      realMs: bar.realMs, open: bar.open, high: bar.high,
      low: bar.low, close: bar.close, daily: bar.daily,
    });
  }
  const result = smcStructure(source, {
    pivotLength: smcNumber(spec, "pivotLength", 4),
    mssBodyAtr: smcNumber(spec, "mssBodyAtr", 0.8),
    showStructure: smcToggle(spec, "showStructure", true),
    maxStructureMarks: smcNumber(spec, "maxStructureMarks", 6),
    bullColor: smcColor(spec, "bullColor", "#089981"),
    bearColor: smcColor(spec, "bearColor", "#f23645"),
    showLiquidity: smcToggle(spec, "showLiquidity", true),
    showEqualPools: smcToggle(spec, "showEqualPools", false),
    customBslSll: smcToggle(spec, "customBslSll", true),
    equalToleranceAtr: smcNumber(spec, "equalToleranceAtr", 0.12),
    maxLiquidityMarks: smcNumber(spec, "maxLiquidityMarks", 4),
    showFvgZones: smcToggle(spec, "showFvgZones", true),
    showBullFvg: smcToggle(spec, "showBullFvg", true),
    showBearFvg: smcToggle(spec, "showBearFvg", true),
    showInverseFvg: smcToggle(spec, "showInverseFvg", true),
    keepMitigatedFvg: smcToggle(spec, "keepMitigatedFvg", true),
    maxGapZones: smcNumber(spec, "maxGapZones", 4),
  });
  const at = (index: number): number | null => source[index]?.realMs ?? null;
  const structure = result.structure.flatMap((mark) => {
    const from = at(mark.fromBar);
    const to = at(mark.toBar);
    const labelAt = at(mark.labelBar);
    if (from === null || to === null || labelAt === null) {
      return [];
    }
    return [{
      from, to, level: mark.level, labelAt,
      tag: mark.tag, color: mark.color, bullish: mark.bullish,
    }];
  });
  const liquidity = result.liquidity.flatMap((level) => {
    const pivotAt = at(level.pivotBar);
    if (pivotAt === null) {
      return [];
    }
    if (level.swept) {
      const sweepAt = level.sweepBar === undefined ? null : at(level.sweepBar);
      if (sweepAt === null || level.sweepPrice === undefined) {
        return [];
      }
      return [{
        anchor: sweepAt,
        price: level.sweepPrice,
        label: `${level.tag} sweep`,
        color: level.color,
        isHigh: level.isHigh,
        swept: true,
        extendRight: false,
      }];
    }
    return [{
      anchor: pivotAt,
      price: level.price,
      label: level.tag,
      color: level.color,
      isHigh: level.isHigh,
      swept: false,
      extendRight: true,
    }];
  });
  const gaps = result.gaps.flatMap((gap) => {
    const from = at(gap.fromBar);
    const to = at(gap.toBar);
    if (from === null || to === null) {
      return [];
    }
    return [{
      from, to, top: gap.top, bottom: gap.bottom,
      color: gap.color, inverted: gap.inverted,
      touched: gap.touched,
      label: gap.inverted ? "iFVG" : "FVG",
    }];
  });
  return { structure, liquidity, gaps };
}

/**
 * A shares axis reads "2M / 1M / 0", not "2.00M": the millions and thousands
 * shorten to the scale's own unit, the way a volume axis does on a terminal.
 */
function countTick(value: number): string {
  return formatVolume(value)
    .replace(/\.00(?=[KM]$)/, "")
    .replace(/(\.\d)0(?=[KM]$)/, "$1");
}

/**
 * The ceiling a signed bar pane may scale to. A session's own visible bars
 * set the scale; this only stops a lone auction print - a single bar worth
 * ten of anything else - from flattening the rest of the pane into a hair.
 */
function deltaSpanCap(values: readonly number[]): number {
  const magnitudes = values
    .filter((value) => Number.isFinite(value))
    .map((value) => Math.abs(value))
    .sort((a, b) => a - b);
  if (magnitudes.length === 0) {
    return 0;
  }
  const at = (q: number): number =>
    magnitudes[Math.min(magnitudes.length - 1, Math.floor(q * (magnitudes.length - 1)))] ?? 0;
  return Math.max(at(0.9) * 1.8, 1);
}

/** A fixed indicator range (RSI 0-100) pins its pane's scale. */
function fixRange(
  series: ISeriesApi<"Line", Time> | ISeriesApi<"Histogram", Time>,
  range: readonly [number, number] | null | undefined,
): void {
  if (range === undefined || range === null) {
    return;
  }
  (series as unknown as ISeriesApi<"Line", Time>).applyOptions({
    autoscaleInfoProvider: () => ({
      priceRange: {
        minValue: range[0],
        maxValue: range[1],
      },
    }),
  });
}

function lineData(
  data: SeriesData,
  values: Float64Array,
  chartTimes: readonly number[],
): LineData[] {
  const length = Math.min(data.time.length, values.length);
  const points: LineData[] = [];
  for (let i = 0; i < length; i += 1) {
    const value = values[i];
    const t = chartTimes[i];
    if (value === undefined || t === undefined || !Number.isFinite(value)
        || !Number.isFinite(t)) {
      continue; // the warm-up bars an indicator does not have yet
    }
    points.push({ time: (t / 1000) as UTCTimestamp, value });
  }
  return points;
}

function histData(
  data: SeriesData,
  output: IndicatorOutput,
  chartTimes: readonly number[],
): HistogramData[] {
  const histogram = output.histogram;
  if (histogram === undefined) {
    return [];
  }
  const length = Math.min(data.time.length, histogram.values.length);
  const points: HistogramData[] = [];
  for (let i = 0; i < length; i += 1) {
    const value = histogram.values[i];
    const t = chartTimes[i];
    if (value === undefined || t === undefined || !Number.isFinite(value)
        || !Number.isFinite(t)) {
      continue;
    }
    points.push({
      time: (t / 1000) as UTCTimestamp,
      value,
      color: value >= 0 ? histogram.positive : histogram.negative,
    });
  }
  return points;
}

