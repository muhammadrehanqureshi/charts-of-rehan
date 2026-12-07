/**
 * Liquidity zones, as a study of the tape rather than of a replayable formula.
 *
 * The pasted "QoR" script asks the formula engine for `box.new(..., extend =
 * extend.right)`, `array.new_box()` and `ta.pivothigh/pivotlow`. The engine
 * replays numeric plots only - its expression language drops the box and
 * array namespaces - so a script of that shape arrives as its one trend line
 * and nothing else. This module is the native equivalent of the box half:
 *
 *  - a swing is confirmed `pivotLen` bars after it prints, so no zone exists
 *    until the market has left it alone for that many bars, exactly like
 *    `ta.pivothigh(high, len, len)`;
 *  - the band is the ATR at the confirming bar times `halfAtr`, never thinner
 *    than one tick (0.01 on a KSE scrip), so a quiet tape still shows an edge;
 *  - a zone that has drifted more than `maxDistancePct` from the current price
 *    has been traded through and is dropped, the script's own removal rule;
 *  - only the last `zonesPerSide` swings each way survive, so the plate stays
 *    a handful of nearby references rather than a history of every pivot.
 *
 * Daily-grain backfill rows are excluded: one candle per day across a decade
 * would seed hundreds of swings that never traded in this rung, and they would
 * bury the intraday zones the reader is looking at.
 */

/** The price columns a zone needs; `SeriesData` satisfies this shape. */
export interface ZoneBars {
  readonly length: number;
  readonly high: ArrayLike<number>;
  readonly low: ArrayLike<number>;
  readonly close: ArrayLike<number>;
  /** 1 marks a daily-grain history row, which the study ignores. */
  readonly daily?: ArrayLike<number | boolean> | undefined;
}

export interface LiquidityZone {
  readonly kind: "supply" | "demand";
  /** Bar index the swing printed at: the zone's left edge. */
  readonly from: number;
  /** Bar index that confirmed it: the zone's right edge, then extended. */
  readonly to: number;
  readonly top: number;
  readonly bottom: number;
}

export interface ZoneParams {
  /** Bars on each side a swing must beat before it counts. */
  readonly pivotLen: number;
  /** Half-width of the band, in ATRs at the confirming bar. */
  readonly halfAtr: number;
  /** Hide a zone whose midpoint is further than this from the last close. */
  readonly maxDistancePct: number;
  /** Keep at most this many swings on each side. */
  readonly zonesPerSide: number;
}

export const ZONE_DEFAULTS: ZoneParams = {
  pivotLen: 5,
  halfAtr: 0.15,
  maxDistancePct: 8,
  zonesPerSide: 6,
};

/** The thinnest band a KSE tape can print: one paisa, the quote's tick. */
const MIN_TICK = 0.01;

function finite(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? value : Number.NaN;
}

/**
 * Wilder's average true range over `period`, seeded by an expanding mean.
 *
 * The expanding seed matters here: a swing near the left edge of the tape is
 * still a swing, and an ATR that begins only at bar fourteen would give the
 * first sessions of a chart no bands at all.
 */
function trueRangeAtr(bars: ZoneBars, period: number): Float64Array {
  const out = new Float64Array(bars.length).fill(Number.NaN);
  const window = Math.max(1, Math.floor(period));
  const ranges = new Float64Array(bars.length);
  for (let i = 0; i < bars.length; i += 1) {
    const high = finite(bars.high[i] as number);
    const low = finite(bars.low[i] as number);
    const priorClose = i > 0 ? finite(bars.close[i - 1] as number) : Number.NaN;
    if (!Number.isFinite(high) || !Number.isFinite(low)) {
      ranges[i] = Number.NaN;
      continue;
    }
    const span = high - low;
    const gap = Number.isFinite(priorClose)
      ? Math.max(Math.abs(high - priorClose), Math.abs(low - priorClose))
      : 0;
    ranges[i] = Math.max(span, gap);
  }
  let seen = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const value = ranges[i] as number;
    const prior = i > 0 ? out[i - 1] as number : Number.NaN;
    if (!Number.isFinite(value)) {
      out[i] = prior;
      continue;
    }
    seen += 1;
    if (!Number.isFinite(prior)) {
      out[i] = value;
    } else if (seen < window) {
      out[i] = (prior * (seen - 1) + value) / seen;
    } else {
      out[i] = (prior * (window - 1) + value) / window;
    }
  }
  return out;
}

/**
 * Whether a pasted script asks for the boxes this module draws.
 *
 * The formula engine replays numeric plots only, so a study named after its
 * author - the reader's own "Rehan1" preset of the pasted QoR script - arrives
 * as its trend line and nothing else, however often its source opens boxes.
 * This is the handshake between the two halves: a script that calls
 * `box.new`/`array.new_box` is drawing liquidity bands, and the chart paints
 * them from the tape with this module. A mere mention of a box in a comment
 * is not a call, so the opening parenthesis is part of the test.
 */
export function scriptDrawsZones(source: string): boolean {
  return /\bbox\s*\.\s*(?:new|copy|set_top|set_bottom)\s*\(/
    .test(source) || /\barray\s*\.\s*new_box\s*\(/.test(source);
}

function isHistory(bars: ZoneBars, index: number): boolean {
  const flag = bars.daily?.[index];
  return flag === true || flag === 1;
}

/**
 * Confirmed swings as supply (above) and demand (below) bands, oldest first.
 *
 * `bars` must be the chart's own rung in tape order; the result indexes into
 * that same array, so a caller maps an index to a coordinate however it maps
 * the candles themselves.
 */
export function liquidityZones(
  bars: ZoneBars,
  params: Partial<ZoneParams> = {},
): LiquidityZone[] {
  const { pivotLen, halfAtr, maxDistancePct, zonesPerSide } = {
    ...ZONE_DEFAULTS,
    ...params,
  };
  const lookback = Math.max(2, Math.round(pivotLen));
  const perSide = Math.max(1, Math.round(zonesPerSide));
  const limit = Math.max(1, maxDistancePct) / 100;
  const reach = Math.min(1, Math.max(0.01, halfAtr));
  const length = Math.floor(bars.length);
  if (length < lookback * 2 + 1) {
    return [];
  }
  const atrValues = trueRangeAtr(bars, 14);
  // The price every filter measures against: the newest bar that is this
  // rung's own, so a daily row behind the tape cannot name the market.
  let lastClose = Number.NaN;
  for (let i = length - 1; i >= 0; i -= 1) {
    if (isHistory(bars, i)) {
      continue;
    }
    const close = finite(bars.close[i] as number);
    if (Number.isFinite(close) && close > 0) {
      lastClose = close;
      break;
    }
  }
  if (!Number.isFinite(lastClose)) {
    return [];
  }

  const supply: LiquidityZone[] = [];
  const demand: LiquidityZone[] = [];
  const nearEnough = (mid: number): boolean =>
    Math.abs(mid / lastClose - 1) <= limit;

  for (let i = 0; i < length; i += 1) {
    const confirm = i + lookback;
    if (i < lookback || confirm >= length) {
      continue;
    }
    if (isHistory(bars, i) || isHistory(bars, confirm)) {
      continue;
    }
    const atrValue = atrValues[confirm];
    if (atrValue === undefined || !Number.isFinite(atrValue)) {
      continue;
    }
    const half = Math.max(MIN_TICK, atrValue * reach);
    const high = finite(bars.high[i] as number);
    const low = finite(bars.low[i] as number);

    if (Number.isFinite(high)) {
      let isPivot = true;
      for (let at = i - lookback; at <= i + lookback && isPivot; at += 1) {
        if (at === i) {
          continue;
        }
        const other = finite(bars.high[at] as number);
        if (Number.isFinite(other) && other >= high) {
          isPivot = false;
        }
      }
      if (isPivot && nearEnough(high)) {
        supply.push({
          kind: "supply", from: i, to: confirm,
          top: high + half, bottom: high - half,
        });
      }
    }

    if (Number.isFinite(low)) {
      let isPivot = true;
      for (let at = i - lookback; at <= i + lookback && isPivot; at += 1) {
        if (at === i) {
          continue;
        }
        const other = finite(bars.low[at] as number);
        if (Number.isFinite(other) && other <= low) {
          isPivot = false;
        }
      }
      if (isPivot && nearEnough(low)) {
        demand.push({
          kind: "demand", from: i, to: confirm,
          top: low + half, bottom: low - half,
        });
      }
    }
  }

  return [...supply.slice(-perSide), ...demand.slice(-perSide)]
    .sort((a, b) => a.from - b.from);
}
