import { describe, expect, it } from "vitest";
import { liquidityZones, scriptDrawsZones } from "./zones";

/** A tape built from closes, with a fixed two-point span unless given. */
function tape(closes: readonly number[], daily: readonly boolean[] = []) {
  const length = closes.length;
  const close = Float64Array.from(closes);
  const high = Float64Array.from(closes.map((value) => value + 1));
  const low = Float64Array.from(closes.map((value) => value - 1));
  const flags = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    flags[i] = daily[i] === true ? 1 : 0;
  }
  return { length, high, low, close, daily: flags };
}

describe("liquidityZones", () => {
  it("confirms a swing only after the lookback has passed it", () => {
    // One spike high at bar 6, flat either side, and a long tail after it.
    const closes = [100, 100, 100, 100, 100, 100, 120, 100, 100, 100, 100,
      100, 100, 100, 100, 100, 100, 100, 100, 100];
    // A spike a fifth above the last price needs the filter opened up.
    const zones = liquidityZones(tape(closes), { pivotLen: 3, maxDistancePct: 30 });
    const supply = zones.filter((zone) => zone.kind === "supply");
    expect(supply).toHaveLength(1);
    expect(supply[0]?.from).toBe(6);
    expect(supply[0]?.to).toBe(9); // six plus the three confirming bars
  });

  it("drops a zone the market has left more than the limit behind", () => {
    const closes = [100, 100, 100, 100, 100, 100, 120, 100, 100, 100, 100,
      200, 200, 200, 200, 200, 200, 200, 200, 200];
    const zones = liquidityZones(tape(closes), {
      pivotLen: 3, maxDistancePct: 8,
    });
    // 120 against a last price of 200 is forty percent away: gone.
    expect(zones.some((zone) => zone.kind === "supply")).toBe(false);
  });

  it("keeps only the requested number of recent swings a side", () => {
    // Ten confirmed highs spaced apart, so every one is a pivot.
    const closes: number[] = [];
    for (let k = 0; k < 10; k += 1) {
      closes.push(100, 100, 100, 100 + k, 100, 100, 100);
    }
    const zones = liquidityZones(tape(closes), {
      pivotLen: 2, zonesPerSide: 3, maxDistancePct: 30,
    });
    const supply = zones.filter((zone) => zone.kind === "supply");
    expect(supply).toHaveLength(3);
    expect(supply[2]?.from).toBeGreaterThan(supply[0]?.from ?? 0);
  });

  it("leaves the daily-grain backfill out of the study", () => {
    const closes = [100, 100, 100, 100, 120, 100, 100, 100, 100, 100, 100];
    const daily = closes.map((_value, index) => index < 5);
    const zones = liquidityZones(tape(closes, daily), { pivotLen: 2 });
    // The spike sits inside the daily rows, so it never traded in this rung.
    expect(zones.some((zone) => zone.kind === "supply")).toBe(false);
  });

  it("claims the box half of a pasted script", () => {
    // The reader's own preset is the QoR source under another name: its plot
    // half is the formula's line, and these calls are what asks for the bands.
    const source = 'box.new(left=bar_index-5, top=px, right=bar_index, ' +
      'bottom=py, bgcolor=color.new(color.red, 90))\n' +
      'array.push(array.new_box(), b)\nplot(ema(close, 200))';
    expect(scriptDrawsZones(source)).toBe(true);
    // A script that only names a box in prose, or plots, draws no bands.
    expect(scriptDrawsZones("// a box would go here\nplot(close)")).toBe(false);
    expect(scriptDrawsZones("plot(ema(close, 200))")).toBe(false);
  });

  it("bands each swing by the ATR's width, never thinner than a tick", () => {
    const closes = [100, 100, 100, 100, 120, 100, 100, 100, 100, 100, 100,
      100, 100, 100, 100, 100, 100, 100];
    const zones = liquidityZones(tape(closes), { pivotLen: 2, maxDistancePct: 50 });
    const supply = zones.find((zone) => zone.kind === "supply");
    expect(supply).toBeDefined();
    expect((supply?.top ?? 0) - (supply?.bottom ?? 0)).toBeGreaterThan(0.02);
    // Centred on the swing's high, which is the close plus the tape's span.
    expect((supply?.top ?? 0) + (supply?.bottom ?? 0)).toBeCloseTo(242, 5);
  });
});
