/**
 * The overlay's own math, detached from the canvas: the frame the price
 * pane gets from the engine's sizes, the labels a measure carries, and the
 * bar-index mapping a drawing rides - the one that must never drop a line
 * just because it ends between bars or in the margin.
 */

import { describe, expect, it } from "vitest";
import {
  anchorAt, breakPlan, deleteBadgeAt, fibLevels, frameFor, hitDrawing,
  makePositions,
  paintOverlay,
  realTimeAt, paintSessionBreaks, profileLevels, volumeProfile,
  type OverlayPositions,
} from "./overlay";
import type { Drawing } from "./drawings";
import type { SessionBreak } from "./sessions";

type Chartish = Parameters<typeof frameFor>[0];

function fakeChart(sizes: { axis?: number } = {}): Chartish {
  return {
    priceScale: () => ({
      width: () => sizes.axis ?? 60,
    }),
    panes: () => [],
  } as unknown as Chartish;
}

describe("overlay frame", () => {
  it("subtracts the price axis from the plot width", () => {
    const frame = frameFor(fakeChart({ axis: 60 }), 800, 500);
    expect(frame.plotWidth).toBe(740);
    expect(frame.plotHeight).toBe(500);
  });

  it("a chart that hides its sizes still yields a sane frame", () => {
    const broken = {
      priceScale: () => {
        throw new Error("no scale yet");
      },
      panes: () => [],
    } as unknown as Chartish;
    const frame = frameFor(broken, 800, 500);
    expect(frame.plotWidth).toBe(740);
  });

  it("pane 0 never borrows from the panes below it", () => {
    const paged = {
      priceScale: () => ({ width: () => 58 }),
      panes: () => [
        { getHeight: () => 360 },
        { getHeight: () => 110 },
      ],
    } as unknown as Chartish;
    const frame = frameFor(paged, 900, 520);
    expect(frame.plotHeight).toBe(360);
    expect(frame.plotWidth).toBe(842);
  });
});

describe("break plan", () => {
  /** A mapped chart: each Karachi day owns one pixel position. */
  function mappedChart(
    entries: readonly (readonly [day: string, x: number, first?: boolean])[],
  ): { breaks: SessionBreak[]; xOf: (t: number) => number | null } {
    const xByTime = new Map<number, number | null>();
    const breaks: SessionBreak[] = [];
    for (const [day, x, first = false] of entries) {
      const t = Date.parse(`${day}T09:30:00+05:00`);
      xByTime.set(t, x < 0 ? null : x);
      breaks.push({
        t,
        day,
        label: first || x < 0 ? day : day.slice(8, 10) + " Oct",
        first,
      });
    }
    return { breaks, xOf: (t: number) => xByTime.get(t) ?? null };
  }

  it("a roomy chart lines every day join it can see", () => {
    const { breaks, xOf } = mappedChart([
      ["2026-10-19", 100, true],
      ["2026-10-20", 300],
      ["2026-10-21", 500],
    ]);
    const plan = breakPlan(breaks, xOf, 800);
    expect(plan.map((item) => item.x)).toEqual([300, 500]);
  });

  it("puts the rule between the two sessions' candles, not through one", () => {
    const previous = Date.parse("2026-10-14T11:47:00+05:00");
    const first = Date.parse("2026-10-21T09:47:00+05:00");
    const breaks: SessionBreak[] = [{
      t: first, day: "2026-10-21", label: "21 Oct", first: false, previous,
    }];
    // Uniform spacing makes the two sessions adjacent on screen; the rule
    // belongs in the half-slot between their candles.
    const x = new Map([[previous, 100], [first, 120]]);
    const plan = breakPlan(breaks, (t) => x.get(t) ?? null, 700);
    expect(plan[0]?.x).toBe(110);
  });

  it("paints a live shape without clearing the kept drawings", () => {
    // The live line is drawn over the committed layer. Clearing here used to
    // erase every earlier drawing the moment a second one started.
    let clears = 0;
    const context = {
      canvas: { width: 40, height: 30 },
      clearRect: () => { clears += 1; },
    } as unknown as CanvasRenderingContext2D;
    const frame = frameFor(fakeChart(), 800, 500);
    const base = {
      drawings: [], hidden: false, toolColor: "#2962ff",
      midDrag: null, positions: {} as OverlayPositions,
    };
    paintOverlay(context, fakeChart() as never, null as never, frame, base);
    expect(clears).toBe(1);
    paintOverlay(context, fakeChart() as never, null as never, frame,
      { ...base, clear: false });
    expect(clears).toBe(1);
  });

  it("names the day each session rule opens when labels are asked for", () => {
    const { breaks, xOf } = mappedChart([
      ["2026-10-19", 100, true],
      ["2026-10-20", 300],
      ["2026-10-21", 500],
    ]);
    const plan = breakPlan(breaks, xOf, 800, true, true);
    expect(plan.map((item) => item.label)).toEqual(["20 Oct", "21 Oct"]);
  });

  it("a daily-grain dense chart says months, not one date per day", () => {
    // A year of month starts at one pixel each: the dashed forest.
    const entries: [string, number, boolean?][] = [];
    for (let i = 0; i < 12; i += 1) {
      entries.push([`2025-${String(i + 1).padStart(2, "0")}-01`, i, i === 0]);
    }
    const { breaks, xOf } = mappedChart(entries);
    const plan = breakPlan(breaks, xOf, 700);
    // One pixel a month: only the first join that has room earns a rule.
    expect(plan).toHaveLength(1);
    expect(plan[0]?.x).toBe(1);
  });

  it("keeps the sessions' rules under a packed daily decade", () => {
    // 200 daily rows at one pixel each would declare the whole viewport
    // dense if the two grains were pooled. The recorded sessions are roomy
    // and must keep every rule they earned.
    const xByTime = new Map<number, number>();
    const breaks: SessionBreak[] = [];
    const base = Date.parse("2024-01-01T12:00:00+05:00");
    for (let i = 0; i < 200; i += 1) {
      const t = base + i * 86_400_000;
      xByTime.set(t, i);
      breaks.push({
        t, day: new Date(t).toISOString().slice(0, 10),
        label: "history", first: i === 0, daily: true,
      });
    }
    const sessionXs = [500, 560, 620, 680, 740, 800];
    for (let i = 0; i < sessionXs.length; i += 1) {
      const t = Date.parse(`2026-10-${String(12 + i).padStart(2, "0")}T09:32:00+05:00`);
      xByTime.set(t, sessionXs[i]!);
      breaks.push({
        t, day: `2026-10-${String(12 + i).padStart(2, "0")}`,
        label: `${12 + i} Oct`, first: false, daily: false,
      });
    }
    const plan = breakPlan(breaks, (t) => xByTime.get(t) ?? null, 900);
    const xs = plan.map((item) => item.x);
    for (const x of sessionXs.slice(1)) {
      expect(xs).toContain(x);
    }
  });

  it("a crowded span falls to the month's rule, intraday or not", () => {
    const entries: [string, number, boolean?][] = [];
    for (let i = 0; i < 6; i += 1) {
      entries.push([
        `2026-10-${String(12 + i).padStart(2, "0")}`, 100 + i * 3, i === 0,
      ]);
    }
    const { breaks, xOf } = mappedChart(entries);
    // Three pixels a session is a candle of a pixel and a half: no two-candle
    // block can read there, so the plan keeps the month's rule, the same
    // culling daily rows have always obeyed.
    expect(breakPlan(breaks, xOf, 700, false)).toHaveLength(1);
  });

  it("a month of 4h bars keeps every two-candle block ruled", () => {
    // 105 sessions of two candles across 1300 px is about 12 px a session -
    // exactly where the old twelve-pixel floor cut the plate down to month
    // starts. The owner counts the candles between rules, so every session
    // keeps its rule at this width and only a decade gives it up.
    const entries: [string, number, boolean?][] = [];
    const start = Date.UTC(2026, 6, 1);
    for (let i = 0; i < 105; i += 1) {
      const day = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
      entries.push([day, 20 + i * 12, i === 0]);
    }
    const { breaks, xOf } = mappedChart(entries);
    expect(breakPlan(breaks, xOf, 1300)).toHaveLength(104);
  });

  it("a roomy intraday window keeps every session rule", () => {
    const entries: [string, number, boolean?][] = [];
    for (let i = 0; i < 6; i += 1) {
      entries.push([
        `2026-10-${String(12 + i).padStart(2, "0")}`, 100 + i * 60, i === 0,
      ]);
    }
    const { breaks, xOf } = mappedChart(entries);
    expect(breakPlan(breaks, xOf, 700, false)).toHaveLength(5);
  });

  it("keeps a day rule at a six-candle 1h rhythm", () => {
    // 36 px is a full 1h session at the default window: six candles, then
    // the next day's rule. That is readable and must not fall to a month.
    const { breaks, xOf } = mappedChart([
      ["2026-10-19", 100, true],
      ["2026-10-20", 136],
      ["2026-10-21", 172],
    ]);
    expect(breakPlan(breaks, xOf, 800).map((item) => item.x))
      .toEqual([136, 172]);
  });

  it("keeps a 4h session's rule at a two-candle rhythm", () => {
    // A 4h plate is two candles, about 16 px: the finest rule the tape is
    // asked for, and still a session the reader must be able to see.
    const { breaks, xOf } = mappedChart([
      ["2026-10-19", 100, true],
      ["2026-10-20", 116],
      ["2026-10-21", 132],
    ]);
    expect(breakPlan(breaks, xOf, 800).map((item) => item.x))
      .toEqual([116, 132]);
  });

  it("paints only the intraday rule; the axis owns the dates", () => {
    const { breaks } = mappedChart([
      ["2026-10-19", 100, true],
      ["2026-10-20", 300],
      ["2026-10-21", 500],
    ]);
    const ops: string[] = [];
    const context = {
      save: () => ops.push("save"),
      restore: () => ops.push("restore"),
      setLineDash: (dash: number[]) => ops.push(`dash:${dash.join(",")}`),
      beginPath: () => ops.push("begin"),
      moveTo: (x: number, y: number) => ops.push(`move:${x},${y}`),
      lineTo: (x: number, y: number) => ops.push(`line:${x},${y}`),
      stroke: () => ops.push("stroke"),
      fillText: (text: string) => ops.push(`text:${text}`),
      font: "", textBaseline: "", strokeStyle: "", lineWidth: 1,
      fillStyle: "",
    } as unknown as CanvasRenderingContext2D;
    const x = new Map(breaks.map((item, index) => [item.t, 100 + index * 200]));
    const chart = {
      timeScale: () => ({
        timeToCoordinate: (t: number) => x.get(t * 1000) ?? null,
      }),
    } as unknown as Parameters<typeof paintSessionBreaks>[1];
    paintSessionBreaks(context, chart,
      { plotWidth: 700, plotHeight: 400 }, breaks,
      { line: "#2962ff", label: "#8f9bb3" }, false, 520);
    expect(ops).toContain("dash:2,4");
    expect(ops.filter((op) => op === "stroke")).toHaveLength(2);
    expect(ops).not.toContain("text:20 Oct");
    // The rule runs the full stack, not only the price pane.
    expect(ops).toContain("line:300.5,520");
  });

  it("breaks off the drawn panel are decided away entirely", () => {
    const { breaks, xOf } = mappedChart([
      ["2026-10-19", 50, true],
      ["2026-10-20", 300],
      ["2026-10-21", 900],
    ]);
    const plan = breakPlan(breaks, xOf, 700);
    expect(plan).toHaveLength(1);
  });

  it("nothing visible is an empty plan", () => {
    const { breaks, xOf } = mappedChart([
      ["2026-10-19", -50, true],
      ["2026-10-20", -10],
    ]);
    expect(breakPlan(breaks, xOf, 700)).toEqual([]);
  });
});

describe("anchor mapping", () => {
  const chart = {
    timeScale: () => ({
      coordinateToTime: (x: number) =>
        x >= 0 && x <= 100 ? Math.floor(x * 1000) : null,
      coordinateToLogical: (x: number) =>
        x >= 0 && x <= 100 ? Math.floor(x / 100) : null,
      // The engine's own second-scale: only seconds 0..100 are on screen.
      timeToCoordinate: (t: number) =>
        (t >= 0 && t <= 100 ? t : null),
    }),
  } as unknown as Parameters<typeof anchorAt>[0];
  const candles = {
    coordinateToPrice: (y: number) => (y >= 0 && y <= 200 ? 1000 - y / 2 : null),
    priceToCoordinate: (price: number) => (price >= 900 && price <= 1000
      ? (1000 - price) * 2
      : null),
  } as unknown as Parameters<typeof anchorAt>[1];

  /** The engine's screen holds exactly two bars: seconds 0 and 100. */
  const positions = makePositions(chart, candles, [0, 100_000]);

  it("a click anchors onto the tape's own instant and price", () => {
    expect(anchorAt(chart, candles, 40, 120))
      .toEqual({ t: 40_000_000, price: 940 });
  });

  it("a point outside the drawn panel anchors to nothing", () => {
    expect(anchorAt(chart, candles, -5, 10)).toBe(null);
    expect(anchorAt(chart, candles, 40, 900)).toBe(null);
  });

  it("an instant between two bars still maps to its pixel", () => {
    // Second 40 is 40% of the way from bar 0 (x 0) to bar 1 (x 100).
    expect(positions.xAt(40_000)).toBeCloseTo(40, 6);
  });

  it("an instant past the newest bar extends at the bars' own pace", () => {
    // The margin: one bar's worth past the end lands at x 200, where the
    // click happened, not snapped back onto the newest candle.
    expect(positions.xAt(200_000)).toBeCloseTo(200, 6);
  });

  it("an instant before the first bar extends the other way", () => {
    expect(positions.xAt(-100_000)).toBeCloseTo(-100, 6);
  });

  it("a price maps through the candle pane's own scale", () => {
    expect(positions.yAt(950)).toBe(100);
  });

  it("a series with no bars maps nothing", () => {
    const blank = makePositions(chart, candles, []);
    expect(blank.xAt(40_000)).toBe(null);
  });

  it("a series of one bar pins every instant to that bar's pixel", () => {
    const single = makePositions(chart, candles, [0]);
    expect(single.xAt(40_000)).toBe(0);
  });
});

describe("fib retracement", () => {
  it("places the classic levels between the two anchors", () => {
    const levels = fibLevels({ t: 0, price: 100 }, { t: 1000, price: 200 });
    expect(levels.map((level) => level.ratio))
      .toEqual([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]);
    expect(levels[0]?.price).toBe(100);
    expect(levels[3]?.price).toBe(150);
    expect(levels[6]?.price).toBe(200);
  });

  it("measures a down swing from its own first anchor", () => {
    const levels = fibLevels({ t: 0, price: 200 }, { t: 10, price: 100 });
    expect(levels[3]?.price).toBe(150);
    expect(levels[6]?.price).toBe(100);
  });
});

describe("fixed range volume profile", () => {
  it("spreads a bar's volume across the prices it traded", () => {
    const bars = {
      time: [0, 60_000],
      high: [110, 110],
      low: [90, 90],
      volume: [100, 100],
    };
    const profile = volumeProfile(bars,
      { t: -1, price: 90 }, { t: 120_000, price: 110 }, 10);
    expect(profile).not.toBeNull();
    expect(profile?.total).toBeCloseTo(200, 5);
    // A 20-point range in ten bins: each bin holds a tenth of the volume.
    expect(profile?.bins[0]?.volume).toBeCloseTo(20, 5);
    expect(profile?.poc).toBeCloseTo(91, 5);
  });

  it("counts only the bars inside the selected time range", () => {
    const bars = {
      time: [0, 600_000],
      high: [105, 105],
      low: [95, 95],
      volume: [50, 50],
    };
    const profile = volumeProfile(bars,
      { t: -1, price: 90 }, { t: 60_000, price: 110 }, 4);
    expect(profile?.total).toBeCloseTo(50, 5);
  });

  it("names the value area's edges and the point of control", () => {
    const bars = { time: [0], high: [110], low: [90], volume: [100] };
    const profile = volumeProfile(bars,
      { t: -1, price: 90 }, { t: 1, price: 110 }, 10);
    expect(profile).not.toBeNull();
    const levels = profileLevels(profile!);
    expect(levels.map((level) => level.key)).toEqual(["VAH", "POC", "VAL"]);
    const vah = levels[0]!.price;
    const poc = levels[1]!.price;
    const val = levels[2]!.price;
    expect(vah).toBeGreaterThanOrEqual(poc);
    expect(poc).toBeGreaterThanOrEqual(val);
  });

  it("is null when the range holds no bar or no price span", () => {
    const bars = { time: [0], high: [100], low: [90], volume: [5] };
    expect(volumeProfile(bars,
      { t: 5_000, price: 90 }, { t: 9_000, price: 100 })).toBeNull();
    expect(volumeProfile(bars,
      { t: 0, price: 100 }, { t: 1_000, price: 100 })).toBeNull();
  });
});

describe("drawing hit-testing", () => {
  const frame = { plotWidth: 700, plotHeight: 400 };
  // x = t / 1000, y = 1000 - price / 2: the trend below runs (0, 100) to
  // (300, 300), the older flat line sits on y 160 from x 0 to x 320.
  const positions = {
    xAt: (t: number) => t / 1_000,
    yAt: (price: number) => 1_000 - price / 2,
  } as unknown as OverlayPositions;
  const trend: Drawing = {
    id: "a",
    kind: "trend",
    points: [{ t: 0, price: 1_800 }, { t: 300_000, price: 1_400 }],
  };
  const older: Drawing = {
    id: "b",
    kind: "trend",
    points: [{ t: 0, price: 1_680 }, { t: 320_000, price: 1_680 }],
  };

  it("grabs a trend line along its body, not beside it", () => {
    expect(hitDrawing([trend], 150, 200, positions, frame)?.drawing.id).toBe("a");
    expect(hitDrawing([trend], 150, 320, positions, frame)).toBeNull();
    expect(hitDrawing([trend], 150, 200, positions, frame)?.endpoint).toBeNull();
  });

  it("offers the near end when the pointer is on an anchor", () => {
    expect(hitDrawing([trend], 2, 101, positions, frame)?.endpoint).toBe(0);
    expect(hitDrawing([trend], 302, 301, positions, frame)?.endpoint).toBe(1);
  });

  it("hits the newest drawing first so a fresh line is the one grabbed", () => {
    const hit = hitDrawing([older, trend], 150, 200, positions, frame);
    expect(hit?.drawing.id).toBe("a");
    expect(hitDrawing([trend, older], 160, 160, positions, frame)?.drawing.id)
      .toBe("b");
  });

  it("answers the delete badge with the badge, not the body", () => {
    const badge = deleteBadgeAt(trend, positions, frame);
    expect(badge).not.toBeNull();
    const hit = hitDrawing([trend], badge!.x, badge!.y, positions, frame);
    expect(hit?.badge).toBe(true);
    expect(hit?.drawing.id).toBe("a");
  });

  it("keeps an off-tape drawing out of the way", () => {
    const blank = {
      xAt: () => null,
      yAt: (price: number) => 1_000 - price / 2,
    } as unknown as OverlayPositions;
    expect(hitDrawing([trend], 0, 100, blank, frame)).toBeNull();
  });

  it("reads a horizontal line anywhere along its own price", () => {
    const flat: Drawing = {
      id: "c",
      kind: "hline",
      points: [{ t: 0, price: 950 }, null],
    };
    expect(hitDrawing([flat], 640, 525, positions, frame)?.drawing.id).toBe("c");
    expect(hitDrawing([flat], 640, 160, positions, frame)).toBeNull();
  });
});

describe("liquidity zone tags", () => {
  /** A context that records only where each tag's plate was started. */
  function recording(): { context: CanvasRenderingContext2D; tags: string[]; ys: number[] } {
    const tags: string[] = [];
    const ys: number[] = [];
    let pen = 0;
    const context = {
      canvas: { width: 40, height: 30 },
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      rect: () => {},
      fill: () => {},
      stroke: () => {},
      moveTo: (_x: number, y: number) => { pen = y; },
      lineTo: () => {},
      quadraticCurveTo: () => {},
      closePath: () => {},
      measureText: (text: string) => ({ width: text.length * 5 }),
      fillText: (text: string) => { tags.push(text); ys.push(pen); },
      font: "", textAlign: "", textBaseline: "", fillStyle: "",
      strokeStyle: "", lineWidth: 1,
    } as unknown as CanvasRenderingContext2D;
    return { context, tags, ys };
  }

  function taggedBoxes(
    zones: NonNullable<Parameters<typeof paintOverlay>[4]["zones"]>,
  ) {
    const positions = {
      xAt: (t: number) => t / 1000,
      yAt: (price: number) => 500 - price * 2,
    } as unknown as OverlayPositions;
    return { positions, zones };
  }

  it("names the timeframe at the boundary, in the strong ink", () => {
    const { context, tags } = recording();
    const frame = { plotWidth: 700, plotHeight: 500 } as ReturnType<typeof frameFor>;
    const box = { kind: "supply" as const, from: 0, to: 1000, top: 120, bottom: 118 };
    const { positions, zones } = taggedBoxes([
      { ...box, label: "15m BSL" },
      { kind: "demand", from: 0, to: 1000, top: 90, bottom: 88, label: "1h SSL" },
    ]);
    paintOverlay(context, fakeChart() as never, null as never, frame, {
      drawings: [], hidden: false, toolColor: "#2962ff", midDrag: null,
      positions, zones,
    });
    expect(tags).toEqual(["15m BSL", "1h SSL"]);
  });

  it("stacks two tags at one price instead of overprinting them", () => {
    const { context, tags, ys } = recording();
    const frame = { plotWidth: 700, plotHeight: 500 } as ReturnType<typeof frameFor>;
    const box = { kind: "supply" as const, from: 0, to: 1000, top: 120, bottom: 118 };
    const { positions, zones } = taggedBoxes([
      { ...box, label: "5m BSL" },
      { ...box, label: "1h BSL" },
    ]);
    paintOverlay(context, fakeChart() as never, null as never, frame, {
      drawings: [], hidden: false, toolColor: "#2962ff", midDrag: null,
      positions, zones,
    });
    expect(tags).toHaveLength(2);
    expect(Math.abs(ys[0]! - ys[1]!)).toBeGreaterThanOrEqual(14);
  });
});

describe("index back to the tape", () => {
  // Five bars one minute apart on the tape's own clock.
  const realTimes = [0, 60_000, 120_000, 180_000, 240_000];

  it("returns the exact instant of a whole bar", () => {
    expect(realTimeAt(realTimes, 0)).toBe(0);
    expect(realTimeAt(realTimes, 4)).toBe(240_000);
  });

  it("interpolates between two bars", () => {
    expect(realTimeAt(realTimes, 1.5)).toBe(90_000);
    expect(realTimeAt(realTimes, 0.25)).toBe(15_000);
  });

  it("extends past the newest bar instead of pinning to it", () => {
    // Index 9 is five bars past the end, so five minutes of tape later. The
    // old nearest-index lookup answered 240_000 here, which is why a trend
    // line dragged into the margin stopped one candle from the last bar.
    expect(realTimeAt(realTimes, 9)).toBe(540_000);
    expect(realTimeAt(realTimes, 4.5)).toBe(270_000);
    expect(realTimeAt(realTimes, 9)).toBeGreaterThan(realTimes[4]!);
  });

  it("extends before the oldest bar the same way", () => {
    expect(realTimeAt(realTimes, -2)).toBe(-120_000);
    expect(realTimeAt(realTimes, -0.5)).toBe(-30_000);
  });

  it("survives an empty or single-bar tape", () => {
    expect(realTimeAt([], 3)).toBeNaN();
    expect(realTimeAt([7_000], 3)).toBe(7_000);
  });
});
