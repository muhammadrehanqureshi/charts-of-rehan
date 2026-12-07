import { describe, expect, it } from "vitest";
import { liquidityMtf, type MtfBar, MTF_DEFAULTS } from "./liquidityMtf";

const MINUTE = 60_000;
/** A Monday open, 09:32, the way the exchange's first candle prints. */
const OPEN = Date.parse("2026-11-24T09:32:00+05:00");

function flat(count: number, stepMinutes = 60): MtfBar[] {
  const bars: MtfBar[] = [];
  for (let i = 0; i < count; i += 1) {
    bars.push({
      realMs: OPEN + i * stepMinutes * MINUTE,
      open: 100, high: 101, low: 99, close: 100,
    });
  }
  return bars;
}

function oneHour() {
  return [{ label: "1h", minutes: 60, shown: true }];
}

describe("REHAN2 liquidity zones", () => {
  it("hangs the BSL band under the low and the SSL band over the high", () => {
    const bars = flat(15);
    bars[7] = { ...bars[7]!, open: 110, high: 120, low: 108, close: 112 };
    bars[3] = { ...bars[3]!, open: 85, high: 87, low: 80, close: 84 };
    const zones = liquidityMtf(bars, { timeframes: oneHour() });
    const bsl = zones.find((zone) => zone.kind === "bsl");
    const ssl = zones.find((zone) => zone.kind === "ssl");
    // The source's inverted mapping: the low's band is the buy-side one.
    expect(bsl?.label).toBe("1h BSL");
    expect(bsl?.top).toBe(80);
    expect(bsl?.bottom).toBeCloseTo(79.98, 6);
    expect(ssl?.label).toBe("1h SSL");
    expect(ssl?.bottom).toBe(120);
    expect(ssl?.top).toBeCloseTo(120.02, 6);
  });

  it("keeps a box at least the requested ticks thick", () => {
    // A pivot whose body closes at the extreme leaves no wick to hold: the
    // band is the minimum thickness, not a zero-height line.
    const bars = flat(15);
    bars[7] = { ...bars[7]!, open: 119, high: 120, low: 118, close: 120 };
    const zones = liquidityMtf(bars, {
      timeframes: oneHour(), minZoneTicks: 5, tick: 0.01,
    });
    const ssl = zones.find((zone) => zone.kind === "ssl");
    expect(ssl?.bottom).toBe(120);
    expect(ssl?.top).toBeCloseTo(120.05, 6);
  });

  it("drops a box once a later candle trades through its far edge", () => {
    const bars = flat(15);
    bars[7] = { ...bars[7]!, open: 110, high: 120, low: 108, close: 112 };
    bars[3] = { ...bars[3]!, open: 85, high: 87, low: 80, close: 84 };
    const alive = liquidityMtf(bars, { timeframes: oneHour() });
    expect(alive.map((zone) => zone.kind).sort()).toEqual(["bsl", "ssl"]);
    // A high through the SSL band's top kills that band, not the BSL one.
    const above = [...bars, {
      ...bars[14]!, realMs: OPEN + 15 * 60 * MINUTE, high: 121,
    }];
    expect(liquidityMtf(above, { timeframes: oneHour() })
      .map((zone) => zone.kind)).toEqual(["bsl"]);
    // And a low under the BSL band's bottom is what sweeps that one.
    const below = [...bars, {
      ...bars[14]!, realMs: OPEN + 15 * 60 * MINUTE, low: 79,
    }];
    expect(liquidityMtf(below, { timeframes: oneHour() })
      .map((zone) => zone.kind)).toEqual(["ssl"]);
  });
});

describe("REHAN2 timeframes", () => {
  it("folds the chart's own bars up and anchors on the bucket's open", () => {
    // Twelve hours of 5m candles with one spike: the folded 1h series holds
    // it at 14:00, and the box starts there, not at the 14:32 candle.
    const bars = flat(144, 5);
    const spike = 60;
    bars[spike] = { ...bars[spike]!, open: 110, high: 130, low: 109, close: 112 };
    const pivotMs = bars[spike]!.realMs;
    const fiveMinute = liquidityMtf(bars, {
      timeframes: [
        { label: "5m", minutes: 5, shown: true },
        { label: "1h", minutes: 60, shown: false },
      ],
    });
    expect(fiveMinute.find((zone) => zone.label === "5m SSL")?.from)
      .toBe(Math.floor(pivotMs / (5 * MINUTE)) * 5 * MINUTE);
    const hourly = liquidityMtf(bars, {
      timeframes: [
        { label: "5m", minutes: 5, shown: false },
        { label: "1h", minutes: 60, shown: true },
      ],
    });
    expect(hourly.find((zone) => zone.label === "1h SSL")?.from)
      .toBe(Math.floor(pivotMs / (60 * MINUTE)) * 60 * MINUTE);
    // Both rungs find this one swing, so its single band carries the coarser tag.
    const both = liquidityMtf(bars, {
      timeframes: [
        { label: "5m", minutes: 5, shown: true },
        { label: "1h", minutes: 60, shown: true },
      ],
    });
    expect(both.map((zone) => zone.label)).toEqual(["1h SSL"]);
  });

  it("shows only the timeframes the reader left on", () => {
    const bars = flat(144, 5);
    bars[60] = { ...bars[60]!, open: 110, high: 130, low: 109, close: 112 };
    const onlyFive = liquidityMtf(bars, {
      timeframes: [
        { label: "5m", minutes: 5, shown: true },
        { label: "15m", minutes: 15, shown: false },
        { label: "30m", minutes: 30, shown: false },
        { label: "1h", minutes: 60, shown: false },
      ],
    });
    expect(onlyFive.length).toBeGreaterThan(0);
    expect(onlyFive.every((zone) => zone.label.startsWith("5m "))).toBe(true);
  });

  it("reads a daily chart's own candles when there is nothing finer", () => {
    const bars: MtfBar[] = [];
    for (let i = 0; i < 12; i += 1) {
      bars.push({
        realMs: Date.parse("2026-11-02T00:00:00+05:00") + i * 86_400_000,
        open: 100, high: 101, low: 99, close: 100, daily: true,
      });
    }
    bars[6] = { ...bars[6]!, open: 105, high: 110, low: 104, close: 106 };
    const zones = liquidityMtf(bars, { timeframes: oneHour() });
    expect(zones.find((zone) => zone.kind === "ssl")?.bottom).toBe(110);
  });

  it("leaves a tape too short to confirm a swing alone", () => {
    expect(liquidityMtf(flat(5), MTF_DEFAULTS)).toEqual([]);
  });

  it("draws a band once when every rung folds to the same series", () => {
    // A daily chart cannot be subdivided, so the four folds are one series and
    // all of them find the same swing: the box is drawn once, not four times
    // with four tags stacked on one line.
    const bars = flat(15);
    bars[7] = { ...bars[7]!, open: 110, high: 120, low: 108, close: 112 };
    const zones = liquidityMtf(bars, MTF_DEFAULTS);
    expect(zones.map((zone) => zone.label)).toEqual(["1h SSL"]);
  });
});
