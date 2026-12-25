/**
 * The indicator catalogue.
 *
 * A definition describes a calculation and its defaults; a spec is one
 * configured instance. Keeping the two separate is what allows unlimited
 * instances of the same indicator with different periods and colours.
 */

import type {
  IndicatorDefinition,
  IndicatorPlacement,
  IndicatorSpec,
  ParamDef,
} from "./types";

const NUMBER = (
  key: string,
  label: string,
  value: number,
  min: number,
  max: number,
  step = 1,
): ParamDef => ({ key, label, kind: "number", default: value, min, max, step });

/** An on/off input, stored as 1 or 0 so a spec stays plain JSON. */
const TOGGLE = (key: string, label: string, value: boolean): ParamDef =>
  ({ key, label, kind: "toggle", default: value ? 1 : 0 });

const COLOR = (key: string, label: string, value: string): ParamDef =>
  ({ key, label, kind: "color", default: value });

export const COLORS: readonly string[] = [
  "#6ea8fe", "#d9a13b", "#2fbf71", "#e05252", "#b58cff",
  "#4dd0e1", "#f28e2b", "#9ccc65", "#f06292", "#90a4ae",
];

export const DEFINITIONS: readonly IndicatorDefinition[] = [
  {
    type: "ema",
    label: "EMA",
    description: "Exponential moving average of the close.",
    placement: "overlay",
    params: [NUMBER("period", "period", 20, 1, 500)],
    lines: [{ key: "ema", label: "EMA" }],
  },
  {
    type: "sma",
    label: "SMA",
    description: "Simple moving average of the close.",
    placement: "overlay",
    params: [NUMBER("period", "period", 50, 1, 500)],
    lines: [{ key: "sma", label: "SMA" }],
  },
  {
    type: "vwap",
    label: "VWAP",
    description: "Session-anchored volume weighted average price.",
    placement: "overlay",
    params: [],
    lines: [{ key: "vwap", label: "VWAP" }],
  },
  {
    type: "bollinger",
    label: "Bollinger",
    description: "Middle SMA with upper and lower standard-deviation bands.",
    placement: "overlay",
    params: [
      NUMBER("period", "period", 20, 2, 500),
      NUMBER("mult", "deviations", 2, 0.5, 5, 0.1),
    ],
    lines: [
      { key: "middle", label: "middle" },
      { key: "upper", label: "upper", color: "#8b98ab" },
      { key: "lower", label: "lower", color: "#8b98ab" },
    ],
  },
  {
    type: "donchian",
    label: "Donchian",
    description: "Highest high and lowest low over the chosen window.",
    placement: "overlay",
    params: [NUMBER("period", "period", 20, 2, 500)],
    lines: [
      { key: "upper", label: "upper" },
      { key: "lower", label: "lower" },
    ],
  },
  {
    type: "rsi",
    label: "RSI",
    description: "Wilder's relative strength index, 0 to 100.",
    placement: "pane",
    params: [NUMBER("period", "period", 14, 2, 100)],
    lines: [{ key: "rsi", label: "RSI" }],
  },
  {
    type: "macd",
    label: "MACD",
    description: "EMA spread, its signal line and the histogram.",
    placement: "pane",
    params: [
      NUMBER("fast", "fast", 12, 1, 200),
      NUMBER("slow", "slow", 26, 2, 400),
      NUMBER("signal", "signal", 9, 1, 100),
    ],
    lines: [
      { key: "macd", label: "MACD" },
      { key: "signal", label: "signal", color: "#d9a13b" },
    ],
  },
  {
    type: "atr",
    label: "ATR",
    description: "Average true range, the session's own volatility.",
    placement: "pane",
    params: [NUMBER("period", "period", 14, 2, 200)],
    lines: [{ key: "atr", label: "ATR" }],
  },
  {
    type: "stochastic",
    label: "Stochastic",
    description: "Stochastic oscillator with a smoothed signal line.",
    placement: "pane",
    params: [
      NUMBER("period", "period", 14, 2, 100),
      NUMBER("smooth", "smooth", 3, 1, 50),
    ],
    lines: [
      { key: "k", label: "%K" },
      { key: "d", label: "%D", color: "#d9a13b" },
    ],
  },
  {
    type: "roc",
    label: "Rate of change",
    description: "Percentage change over the chosen lookback.",
    placement: "pane",
    params: [NUMBER("period", "period", 10, 1, 200)],
    lines: [{ key: "roc", label: "ROC %" }],
  },
  {
    type: "obv",
    label: "OBV",
    description: "On-balance volume: cumulative signed volume.",
    placement: "pane",
    params: [],
    lines: [{ key: "obv", label: "OBV" }],
  },
  {
    type: "volumedelta",
    // The one volume study on the plate: net volume, read as the tape's own
    // buyer/seller split. A second, raw-total volume pane only printed the
    // same sessions twice, so the catalogue keeps this one.
    label: "Net Volume",
    description: "Buy volume minus sell volume per bar, from the tape's own " +
      "counters, drawn as per-bar green/red bars.",
    placement: "pane",
    params: [],
    lines: [],
  },
  {
    type: "liquidityzones",
    label: "Liquidity zones",
    description: "Confirmed swing highs and lows as supply and demand bands, " +
      "held to the right edge.",
    placement: "overlay",
    params: [
      NUMBER("pivotLen", "pivot bars", 5, 2, 20),
      NUMBER("halfAtr", "half-width (ATR)", 0.15, 0.05, 1, 0.05),
      NUMBER("maxDistancePct", "max distance (%)", 8, 1, 30, 1),
      NUMBER("zonesPerSide", "zones per side", 6, 1, 15),
    ],
    lines: [],
  },
  {
    type: "liquiditymtf",
    label: "REHAN2",
    description: "Multi-timeframe liquidity zones: the latest confirmed 5m, 15m, " +
      "30m and 1h swing highs and lows, as red BSL and green SSL boxes held to " +
      "the right edge until price trades through them.",
    placement: "overlay",
    params: [
      NUMBER("pivotStrength", "swing strength", 3, 2, 20),
      NUMBER("minZoneTicks", "minimum box thickness (ticks)", 2, 1, 100),
      TOGGLE("show5m", "show 5m", true),
      TOGGLE("show15m", "show 15m", true),
      TOGGLE("show30m", "show 30m", true),
      TOGGLE("show1h", "show 1h", true),
    ],
    lines: [],
  },
  {
    type: "psxsmc",
    label: "REHAN3",
    description: "PSX SMC Structure & Liquidity: BOS / CHoCH / MSS breaks, " +
      "swing liquidity labels and sweeps, and FVG / iFVG boxes.",
    placement: "overlay",
    params: [
      NUMBER("pivotLength", "swing pivot length", 4, 2, 20),
      NUMBER("mssBodyAtr", "MSS body threshold (ATR)", 0.8, 0.1, 5, 0.1),
      TOGGLE("showStructure", "show BOS / CHoCH / MSS", true),
      NUMBER("maxStructureMarks", "recent structure breaks", 6, 2, 30),
      COLOR("bullColor", "bullish colour", "#089981"),
      COLOR("bearColor", "bearish colour", "#f23645"),
      TOGGLE("showLiquidity", "show swing liquidity", true),
      TOGGLE("showEqualPools", "show equal highs / lows", false),
      TOGGLE("customBslSll", "custom labels: BSL below / SSL above", true),
      NUMBER("equalToleranceAtr", "equal-level tolerance (ATR)", 0.12, 0.01, 1, 0.01),
      NUMBER("maxLiquidityMarks", "recent liquidity levels", 4, 2, 20),
      TOGGLE("showFvgZones", "show FVG / iFVG zones", true),
      TOGGLE("showBullFvg", "show bullish FVG", true),
      TOGGLE("showBearFvg", "show bearish FVG", true),
      TOGGLE("showInverseFvg", "convert to iFVG on close-through", true),
      TOGGLE("keepMitigatedFvg", "keep touched gaps, dim them", true),
      NUMBER("maxGapZones", "recent FVG / iFVG zones", 4, 1, 20),
    ],
    lines: [],
  },
  {
    type: "formula",
    label: "Custom formula",
    description: "Write an indicator with sma/ema/rsi/atr and arithmetic.",
    // A formula is usually an oscillator or a spread. Opening it in its own
    // pane keeps an arbitrary value from silently rescaling the price axis;
    // the reader can still choose "over price" for a moving-average formula.
    placement: "pane",
    params: [{
      key: "expr",
      label: "formula",
      kind: "text",
      default: "ema(close, 20) - ema(close, 50)",
    }],
    lines: [{ key: "value", label: "value" }],
    formula: true,
  },
];

/**
 * The owner's own studies, kept as named presets.
 *
 * A pasted Pine script is stored as one `formula` instance, so a preset holds
 * nothing but the name, the colour and the source that instance opens with.
 * The catalogue lists it by name, which is how the study survives a Reset and
 * how it can be added back after a reader clears their saved chips - the
 * script itself never lives only in one browser's storage.
 */
const REHAN1_SOURCE = [
  'indicator("Rehan1", overlay=true)',
  "float pivotHigh = ta.pivothigh(high, 5, 5)",
  "box bHigh = box.new(left=bar_index-5, top=pivotHigh+0.5, " +
    "right=bar_index, bottom=pivotHigh-0.5, extend=extend.right)",
  "float pivotLow = ta.pivotlow(low, 5, 5)",
  "box bLow = box.new(left=bar_index-5, top=pivotLow+0.5, " +
    "right=bar_index, bottom=pivotLow-0.5, extend=extend.right)",
  'plot(ema(close, 200), "Trend EMA")',
].join("\n");

export interface IndicatorPreset {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly color: string;
  readonly placement: IndicatorPlacement;
  readonly params: Readonly<Record<string, number | string>>;
}

export const PRESETS: readonly IndicatorPreset[] = [
  {
    id: "rehan1",
    label: "REHAN1",
    description: "Pivot supply and demand boxes held to the right edge, with " +
      "a 200 EMA over price.",
    color: "#d9a13b",
    placement: "overlay",
    // `name` is what the chip and the legend print, so it carries the same
    // capitals as its catalogue label and as REHAN2 beside it.
    params: { name: "REHAN1", expr: REHAN1_SOURCE },
  },
];

const BY_TYPE = new Map(DEFINITIONS.map((item) => [item.type, item]));

export function definitionFor(type: string): IndicatorDefinition | undefined {
  return BY_TYPE.get(type);
}

export function defaultParams(type: string): Record<string, number | string> {
  const definition = definitionFor(type);
  const params: Record<string, number | string> = {};
  for (const param of definition?.params ?? []) {
    params[param.key] = param.default;
  }
  return params;
}

let counter = 0;

function nextId(type: string): string {
  counter += 1;
  const random = typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${type}-${random}-${counter}`;
}

export function createIndicator(
  type: string,
  options: {
    id?: string;
    params?: Record<string, number | string>;
    color?: string;
    placement?: IndicatorPlacement;
  } = {},
): IndicatorSpec | null {
  const definition = definitionFor(type);
  if (definition === undefined) {
    return null;
  }
  return {
    id: options.id ?? nextId(type),
    type,
    params: { ...defaultParams(type), ...(options.params ?? {}) },
    color: options.color ?? COLORS[counter % COLORS.length] ?? "#6ea8fe",
    visible: true,
    placement: options.placement ?? definition.placement,
  };
}

export function presetFor(id: string): IndicatorPreset | undefined {
  return PRESETS.find((preset) => preset.id === id);
}

/**
 * One new instance of a preset study. It is a `formula` spec, so the settings
 * dialog edits its script exactly as it edits a pasted one.
 */
export function createPreset(
  id: string,
  options: { id?: string } = {},
): IndicatorSpec | null {
  const preset = presetFor(id);
  if (preset === undefined) {
    return null;
  }
  return createIndicator("formula", {
    ...(options.id === undefined ? {} : { id: options.id }),
    params: { ...preset.params },
    color: preset.color,
    placement: preset.placement,
  });
}

/**
 * What a fresh chart opens with: the net volume strip, then REHAN1's pivot
 * boxes and REHAN2's multi-timeframe zones - the owner's own studies, asked
 * for by name, so they are on the plate from the first render rather than
 * buried in the catalogue.
 */
export function initialIndicators(): IndicatorSpec[] {
  const delta = createIndicator("volumedelta", {
    id: "initial-volume-delta", color: "#089981",
  });
  const rehan1 = createPreset("rehan1", { id: "initial-rehan1" });
  const liquidity = createIndicator("liquiditymtf", {
    id: "initial-liquidity-mtf", color: "#f23645",
  });
  const smc = createIndicator("psxsmc", {
    id: "initial-psxsmc", color: "#089981",
  });
  return [delta, rehan1, liquidity, smc]
    .filter((spec): spec is IndicatorSpec => spec !== null);
}

export function placementOf(spec: IndicatorSpec): IndicatorPlacement {
  if (spec.type === "formula") {
    return spec.placement === "pane" ? "pane" : "overlay";
  }
  return definitionFor(spec.type)?.placement ?? "overlay";
}

export function numericParam(
  spec: IndicatorSpec,
  key: string,
  fallback: number,
): number {
  const raw = spec.params[key];
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

export function textParam(
  spec: IndicatorSpec,
  key: string,
  fallback: string,
): string {
  const raw = spec.params[key];
  return typeof raw === "string" && raw.trim().length > 0 ? raw : fallback;
}
