/**
 * The footer chip must describe the venue, not the socket.
 *
 * A live stream stays connected after the exchange closes; the chip used to
 * read LIVE beside MARKET CLOSED on the same row, and the row around it grew
 * to a dozen columns of provenance nobody reads at a glance. The footer now
 * carries the one state a trader looks down for: open, or closed.
 */

import { describe, expect, it } from "vitest";

import type { MarketContext } from "../api/types";
import { marketChip } from "./StatusBar";

function market(phase: string, tradingDay: boolean): MarketContext {
  return {
    phase,
    state: phase,
    trading_day: tradingDay,
    timezone: "Asia/Karachi",
    band: null,
    next_event: null,
    as_of: "2026-11-08T12:32:00+05:00",
  } as MarketContext;
}

describe("the footer market chip", () => {
  it("says the market is closed, not live, on a closed Sunday", () => {
    expect(marketChip(market("CLOSED", false)))
      .toEqual({ text: "Market closed", tone: "closed" });
  });

  it("says so through the whole band while the venue is open", () => {
    expect(marketChip(market("OPEN", true)))
      .toEqual({ text: "Market open", tone: "live" });
    expect(marketChip(market("trading", true)))
      .toEqual({ text: "Market open", tone: "live" });
  });

  it("does not call a pre-open band an open market", () => {
    expect(marketChip(market("PRE_OPEN", true)).text).toBe("Market closed");
  });

  it("says unknown before the service has answered", () => {
    expect(marketChip(null)).toEqual({ text: "Market unknown", tone: "loading" });
  });
});
