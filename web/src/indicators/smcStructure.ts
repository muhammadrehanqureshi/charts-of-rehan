/**
 * REHAN3: the "PSX SMC Structure & Liquidity" study.
 *
 * The source is a Pine v6 overlay script that draws structure breaks
 * (BOS/CHoCH/MSS), swing liquidity levels and sweeps, and FVG/iFVG boxes.
 * The formula engine replays numeric plots only, so the study is ported here
 * against the chart's own bars, in bar-index space; the chart maps each result
 * to its tape instants for the overlay.
 */

export interface SmcBar {
  readonly realMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly daily?: boolean;
}

export interface SmcParams {
  pivotLength: number;
  mssBodyAtr: number;
  showStructure: boolean;
  maxStructureMarks: number;
  bullColor: string;
  bearColor: string;
  showLiquidity: boolean;
  showEqualPools: boolean;
  customBslSll: boolean;
  equalToleranceAtr: number;
  maxLiquidityMarks: number;
  showFvgZones: boolean;
  showBullFvg: boolean;
  showBearFvg: boolean;
  showInverseFvg: boolean;
  keepMitigatedFvg: boolean;
  maxGapZones: number;
}

export const SMC_DEFAULTS: SmcParams = {
  pivotLength: 4,
  mssBodyAtr: 0.8,
  showStructure: true,
  maxStructureMarks: 6,
  bullColor: "#089981",
  bearColor: "#f23645",
  showLiquidity: true,
  showEqualPools: false,
  customBslSll: true,
  equalToleranceAtr: 0.12,
  maxLiquidityMarks: 4,
  showFvgZones: true,
  showBullFvg: true,
  showBearFvg: true,
  showInverseFvg: true,
  keepMitigatedFvg: true,
  maxGapZones: 4,
};

export interface SmcStructureMark {
  readonly fromBar: number;
  readonly toBar: number;
  readonly level: number;
  readonly labelBar: number;
  readonly tag: "BOS" | "CHoCH" | "MSS";
  readonly bullish: boolean;
  readonly color: string;
}

export interface SmcLiquidityMark {
  readonly pivotBar: number;
  readonly price: number;
  readonly isHigh: boolean;
  readonly color: string;
  readonly tag: string;
  readonly swept: boolean;
  readonly sweepBar?: number;
  readonly sweepPrice?: number;
}

export interface SmcGapZone {
  readonly fromBar: number;
  readonly toBar: number;
  readonly top: number;
  readonly bottom: number;
  readonly color: string;
  readonly bullish: boolean;
  readonly inverted: boolean;
  readonly touched: boolean;
}

export interface SmcResult {
  readonly structure: SmcStructureMark[];
  readonly liquidity: SmcLiquidityMark[];
  readonly gaps: SmcGapZone[];
}

/** Wilder's ATR, the smoothing Pine's `ta.atr` uses. */
function atrSeries(bars: readonly SmcBar[], period = 14): number[] {
  const out = new Array<number>(bars.length).fill(Number.NaN);
  const ranges = new Array<number>(bars.length).fill(Number.NaN);
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]!;
    const prev = i > 0 ? bars[i - 1]!.close : bar.close;
    ranges[i] = Math.max(
      bar.high - bar.low,
      Math.abs(bar.high - prev),
      Math.abs(bar.low - prev),
    );
  }
  if (bars.length < period) {
    return out;
  }
  let seed = 0;
  for (let i = 0; i < period; i += 1) {
    seed += ranges[i]!;
  }
  let value = seed / period;
  out[period - 1] = value;
  for (let i = period; i < bars.length; i += 1) {
    value = (value * (period - 1) + ranges[i]!) / period;
    out[i] = value;
  }
  return out;
}

function pivotAt(
  bars: readonly SmcBar[],
  barIndex: number,
  length: number,
  side: "high" | "low",
): number {
  const pivot = bars[barIndex];
  if (pivot === undefined) {
    return Number.NaN;
  }
  const value = side === "high" ? pivot.high : pivot.low;
  if (!Number.isFinite(value)) {
    return Number.NaN;
  }
  for (let at = barIndex - length; at <= barIndex + length; at += 1) {
    if (at === barIndex) {
      continue;
    }
    const other = bars[at];
    if (other === undefined) {
      return Number.NaN;
    }
    const otherValue = side === "high" ? other.high : other.low;
    if (!Number.isFinite(otherValue)) {
      return Number.NaN;
    }
    if (side === "high" ? otherValue >= value : otherValue <= value) {
      return Number.NaN;
    }
  }
  return value;
}

interface GapState {
  fromBar: number;
  top: number;
  bottom: number;
  bullish: boolean;
  inverted: boolean;
  touched: boolean;
  color: string;
  active: boolean;
}

interface LiquidityState {
  pivotBar: number;
  price: number;
  isHigh: boolean;
  color: string;
  tag: string;
  lineAlive: boolean;
  swept: boolean;
  sweepBar?: number;
  sweepPrice?: number;
}

function poolTag(isHigh: boolean, custom: boolean): string {
  const isBsl = custom ? !isHigh : isHigh;
  return isBsl ? "BSL" : "SSL";
}

function poolColor(isHigh: boolean, custom: boolean, bull: string, bear: string): string {
  const isBsl = custom ? !isHigh : isHigh;
  return isBsl ? bull : bear;
}

function averageBar(from: number, to: number): number {
  return Math.trunc((from + to) / 2);
}

export function smcStructure(
  bars: readonly SmcBar[],
  params: Partial<SmcParams> = {},
): SmcResult {
  const p: SmcParams = { ...SMC_DEFAULTS, ...params };
  const pivotLength = Math.min(20, Math.max(2, Math.round(p.pivotLength)));
  const mssBody = Math.max(0.1, p.mssBodyAtr);
  const maxStructure = Math.max(2, Math.min(30, Math.round(p.maxStructureMarks)));
  const equalTolerance = Math.max(0.01, Math.min(1, p.equalToleranceAtr));
  const maxLiquidity = Math.max(2, Math.min(20, Math.round(p.maxLiquidityMarks)));
  const maxGaps = Math.max(1, Math.min(20, Math.round(p.maxGapZones)));
  const atr = atrSeries(bars, 14);

  let lastSwingHigh = Number.NaN;
  let lastSwingLow = Number.NaN;
  let lastSwingHighBar = -1;
  let lastSwingLowBar = -1;
  let swingHighBroken = false;
  let swingLowBroken = false;
  let structureTrend = 0;

  const structure: SmcStructureMark[] = [];
  const liquidity: LiquidityState[] = [];
  const gaps: GapState[] = [];
  let priorPivotHigh = Number.NaN;
  let priorPivotLow = Number.NaN;
  let priorPivotHighBar = -1;
  let priorPivotLowBar = -1;

  const addLiquidity = (
    pivotBar: number,
    price: number,
    label: string,
    color: string,
    isHigh: boolean,
  ): void => {
    liquidity.push({
      pivotBar, price, isHigh, color, tag: label,
      lineAlive: true, swept: false,
    });
    if (liquidity.length > maxLiquidity) {
      liquidity.shift();
    }
  };

  for (let bar = 0; bar < bars.length; bar += 1) {
    const current = bars[bar]!;
    const atrValue = atr[bar] ?? Number.NaN;
    const pivotBar = bar - pivotLength;
    const pivotHigh = pivotBar >= pivotLength
      ? pivotAt(bars, pivotBar, pivotLength, "high") : Number.NaN;
    const pivotLow = pivotBar >= pivotLength
      ? pivotAt(bars, pivotBar, pivotLength, "low") : Number.NaN;

    if (Number.isFinite(pivotHigh)) {
      lastSwingHigh = pivotHigh;
      lastSwingHighBar = pivotBar;
      swingHighBroken = false;
    }
    if (Number.isFinite(pivotLow)) {
      lastSwingLow = pivotLow;
      lastSwingLowBar = pivotBar;
      swingLowBroken = false;
    }

    const bullishBreak = Number.isFinite(lastSwingHigh)
      && !swingHighBroken && current.close > lastSwingHigh;
    const bearishBreak = Number.isFinite(lastSwingLow)
      && !swingLowBroken && current.close < lastSwingLow;
    const bullishDisplacement = current.close > current.open
      && Number.isFinite(atrValue) && current.close - current.open >= atrValue * mssBody;
    const bearishDisplacement = current.close < current.open
      && Number.isFinite(atrValue) && current.open - current.close >= atrValue * mssBody;

    if (bullishBreak) {
      const isReversal = structureTrend === -1;
      const tag = isReversal ? (bullishDisplacement ? "MSS" : "CHoCH") : "BOS";
      if (p.showStructure && lastSwingHighBar >= 0) {
        structure.push({
          fromBar: lastSwingHighBar,
          toBar: bar,
          level: lastSwingHigh,
          labelBar: averageBar(lastSwingHighBar, bar),
          tag,
          bullish: true,
          color: p.bullColor,
        });
        if (structure.length > maxStructure) {
          structure.shift();
        }
      }
      swingHighBroken = true;
      structureTrend = 1;
    }
    if (bearishBreak) {
      const isReversal = structureTrend === 1;
      const tag = isReversal ? (bearishDisplacement ? "MSS" : "CHoCH") : "BOS";
      if (p.showStructure && lastSwingLowBar >= 0) {
        structure.push({
          fromBar: lastSwingLowBar,
          toBar: bar,
          level: lastSwingLow,
          labelBar: averageBar(lastSwingLowBar, bar),
          tag,
          bullish: false,
          color: p.bearColor,
        });
        if (structure.length > maxStructure) {
          structure.shift();
        }
      }
      swingLowBroken = true;
      structureTrend = -1;
    }

    if (Number.isFinite(pivotHigh)) {
      if (p.showLiquidity) {
        addLiquidity(pivotBar, pivotHigh, poolTag(true, p.customBslSll),
          poolColor(true, p.customBslSll, p.bullColor, p.bearColor), true);
        const equalHigh = Number.isFinite(priorPivotHigh)
          && Number.isFinite(atrValue)
          && Math.abs(pivotHigh - priorPivotHigh) <= atrValue * equalTolerance;
        if (p.showEqualPools && equalHigh && priorPivotHighBar >= 0) {
          addLiquidity(priorPivotHighBar, (pivotHigh + priorPivotHigh) / 2,
            "EQH", poolColor(true, p.customBslSll, p.bullColor, p.bearColor), true);
        }
      }
      priorPivotHigh = pivotHigh;
      priorPivotHighBar = pivotBar;
    }
    if (Number.isFinite(pivotLow)) {
      if (p.showLiquidity) {
        addLiquidity(pivotBar, pivotLow, poolTag(false, p.customBslSll),
          poolColor(false, p.customBslSll, p.bullColor, p.bearColor), false);
        const equalLow = Number.isFinite(priorPivotLow)
          && Number.isFinite(atrValue)
          && Math.abs(pivotLow - priorPivotLow) <= atrValue * equalTolerance;
        if (p.showEqualPools && equalLow && priorPivotLowBar >= 0) {
          addLiquidity(priorPivotLowBar, (pivotLow + priorPivotLow) / 2,
            "EQL", poolColor(false, p.customBslSll, p.bullColor, p.bearColor), false);
        }
      }
      priorPivotLow = pivotLow;
      priorPivotLowBar = pivotBar;
    }

    if (p.showLiquidity) {
      for (const level of liquidity) {
        if (!level.lineAlive) {
          continue;
        }
        const swept = level.isHigh
          ? current.high > level.price && current.close < level.price
          : current.low < level.price && current.close > level.price;
        if (swept) {
          level.lineAlive = false;
          level.swept = true;
          level.sweepBar = bar;
          level.sweepPrice = level.isHigh ? current.high : current.low;
        }
      }
    }

    const newBullish = bar >= 2 && current.low > bars[bar - 2]!.high;
    const newBearish = bar >= 2 && current.high < bars[bar - 2]!.low;
    if (newBullish && p.showFvgZones && p.showBullFvg) {
      gaps.push({
        fromBar: bar - 2, top: current.low, bottom: bars[bar - 2]!.high,
        bullish: true, inverted: false, touched: false,
        color: p.bullColor, active: true,
      });
    }
    if (newBearish && p.showFvgZones && p.showBearFvg) {
      gaps.push({
        fromBar: bar - 2, top: bars[bar - 2]!.low, bottom: current.high,
        bullish: false, inverted: false, touched: false,
        color: p.bearColor, active: true,
      });
    }

    for (const gap of gaps) {
      if (!gap.active) {
        continue;
      }
      const firstTouch = bar > gap.fromBar + 2
        && current.low <= gap.top && current.high >= gap.bottom;
      const closedThrough = gap.bullish
        ? current.close < gap.bottom : current.close > gap.top;
      const invalidatedInverse = gap.inverted && closedThrough;
      if (firstTouch && !gap.touched) {
        gap.touched = true;
        if (!p.keepMitigatedFvg) {
          gap.active = false;
        }
      }
      if (gap.active && !gap.inverted && closedThrough) {
        if (p.showInverseFvg) {
          gap.bullish = !gap.bullish;
          gap.inverted = true;
          gap.color = gap.bullish ? p.bullColor : p.bearColor;
        } else {
          gap.active = false;
        }
      } else if (gap.active && invalidatedInverse) {
        gap.active = false;
      }
    }
    while (gaps.length > maxGaps) {
      gaps.shift();
    }
  }

  return {
    structure,
    liquidity: liquidity.map((level) => ({
      pivotBar: level.pivotBar,
      price: level.price,
      isHigh: level.isHigh,
      color: level.color,
      tag: level.tag,
      swept: level.swept,
      ...(level.sweepBar === undefined ? {} : { sweepBar: level.sweepBar }),
      ...(level.sweepPrice === undefined ? {} : { sweepPrice: level.sweepPrice }),
    })),
    gaps: gaps.filter((gap) => gap.active).map((gap) => ({
      fromBar: gap.fromBar,
      toBar: gap.fromBar + 2,
      top: gap.top,
      bottom: gap.bottom,
      color: gap.color,
      bullish: gap.bullish,
      inverted: gap.inverted,
      touched: gap.touched,
    })),
  };
}
