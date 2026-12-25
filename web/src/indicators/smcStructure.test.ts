import { describe, expect, it } from "vitest";
import { smcStructure, type SmcBar } from "./smcStructure";

function bar(
  open: number, high: number, low: number, close: number, index: number,
): SmcBar {
  return { realMs: index * 60_000, open, high, low, close };
}

function series(rows: [number, number, number, number][]): SmcBar[] {
  return rows.map(([open, high, low, close], index) =>
    bar(open, high, low, close, index));
}

describe("REHAN3 PSX SMC structure", () => {
  it("marks a bullish BOS when a confirmed close breaks the swing high", () => {
    const bars = series([
      [100, 101, 95, 100],
      [100, 102, 95, 100],
      [100, 110, 95, 100],
      [100, 103, 95, 100],
      [100, 104, 95, 100],
      [105, 116, 104, 115],
    ]);
    const result = smcStructure(bars, { pivotLength: 2 });
    const mark = result.structure.find((item) => item.tag === "BOS");
    expect(mark).toBeDefined();
    expect(mark?.fromBar).toBe(2);
    expect(mark?.toBar).toBe(5);
    expect(mark?.level).toBe(110);
    expect(mark?.labelBar).toBe(3);
    expect(mark?.bullish).toBe(true);
    expect(mark?.color).toBe("#089981");
  });

  it("labels swing liquidity by the custom BSL/SSL mapping and sweeps it", () => {
    const bars = series([
      [100, 101, 95, 100],
      [100, 102, 93, 100],
      [100, 103, 80, 100],
      [100, 104, 90, 100],
      [100, 105, 91, 100],
      [95, 102, 79, 100],
    ]);
    const result = smcStructure(bars, { pivotLength: 2 });
    const low = result.liquidity.find((item) => item.pivotBar === 2);
    expect(low?.tag).toBe("BSL");
    expect(low?.color).toBe("#089981");
    expect(low?.swept).toBe(true);
    expect(low?.sweepBar).toBe(5);
    expect(low?.sweepPrice).toBe(79);

    const standard = smcStructure(bars, {
      pivotLength: 2, customBslSll: false,
    });
    expect(standard.liquidity.find((item) => item.pivotBar === 2)?.tag)
      .toBe("SSL");
  });

  it("creates a bullish FVG, dims it on touch, then inverts it on close-through", () => {
    const bars = series([
      [99, 100, 98, 99],
      [101, 102, 100, 101],
      [103, 105, 103, 104],
      [102, 104, 102, 102],
      [99, 100, 97.5, 98],
    ]);
    const touched = smcStructure(bars.slice(0, 4));
    const gap = touched.gaps.find((item) => item.inverted === false);
    expect(gap?.top).toBe(103);
    expect(gap?.bottom).toBe(100);
    expect(gap?.touched).toBe(true);

    const inverted = smcStructure(bars);
    const inverse = inverted.gaps.find((item) => item.inverted);
    expect(inverse?.bullish).toBe(false);
    expect(inverse?.color).toBe("#f23645");
  });
});
