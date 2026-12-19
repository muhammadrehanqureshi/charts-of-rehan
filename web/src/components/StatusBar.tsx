/**
 * The footer: is the exchange open, and what time is it there.
 *
 * It used to carry the whole provenance of the chart - symbol, rung, session
 * day, bar counts, history span, gaps, the age of the newest bar, the source
 * file and its hash, the recorder's window, a staleness banner and a toggle
 * that revealed more of the same. Read on every glance, that row was a wall of
 * grey next to a chart whose header already names the scrip and the rung; the
 * two things a trader actually looks down for are whether the venue is open
 * and what the clock on the wall there says.
 *
 * The rest of it is not lost: the session, its source and the gaps are in the
 * data detail panel, and a failed fetch still says so here, because a footer
 * that hides an error is worse than a noisy one.
 */

import { useEffect, useState } from "react";
import { useVisibility } from "../hooks/useVisibility";

import type { MarketContext } from "../api/types";

export interface StatusBarProps {
  /** The session facts the server resolved, never computed in the browser. */
  readonly market: MarketContext | null;
  readonly error: { category: string; detail: string } | null;
}

/**
 * The row's copy is sentence case: only a phrase's first letter rises.
 *
 * The bar used to capitalise every word after a break (·, —, :, .), which
 * turned "idle · no window scheduled" into "Idle · No Window Scheduled".
 * Sentence case is one capital at the start of a phrase, nothing more.
 */
export function sentenceStart(text: string): string {
  return text.length === 0 ? text : text.charAt(0).toUpperCase() + text.slice(1);
}


export function StatusBar(props: StatusBarProps) {
  const { market, error } = props;

  // Only tick the visible clock while this chart has focus. Once per second
  // while watched; no idle timer jobs behind other windows.
  const visible = useVisibility();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!visible) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [visible]);

  const chip = marketChip(market);

  return (
    <section className="status" aria-label="Market status">
      <div className="status__row">
        <span
          className={`status__state status__state--${chip.tone}`}
          title={marketTitle(market)}
        >
          {chip.text}
        </span>
        <span className="status__item status__item--clock">
          {clockState(now)} UTC+5
        </span>
      </div>

      {error !== null ? (
        <p className="status__error" role="status">
          {error.category}: {error.detail}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Open or closed, from the venue's own phase.
 *
 * A connected stream is not an open market: the tape keeps streaming after the
 * close, and the chip used to read LIVE beside MARKET CLOSED on the same row.
 * The phase comes from the service, so a laptop in another timezone cannot
 * change the reading.
 */
export function marketChip(
  market: MarketContext | null,
): { text: string; tone: string } {
  if (market === null) {
    return { text: "Market unknown", tone: "loading" };
  }
  const phase = market.phase.trim().toLowerCase().replace(/_/g, "-");
  if (market.trading_day && (phase === "open" || phase === "trading")) {
    return { text: "Market open", tone: "live" };
  }
  return { text: "Market closed", tone: "closed" };
}

/** What the chip says on hover: the band it is inside, or what comes next. */
function marketTitle(market: MarketContext | null): string {
  if (market === null) {
    return "The service has not answered yet.";
  }
  const parts: string[] = [`${sentenceStart(market.phase)} · ${market.timezone}`];
  if (market.band !== null) {
    parts.push(`Band ${market.band.open} to ${market.band.close}`);
  }
  if (market.next_event !== null) {
    parts.push(
      `${sentenceStart(market.next_event.event.replace(/_/g, " "))} at ` +
        `${market.next_event.at}`,
    );
  }
  return parts.join(" · ") + ".";
}

/** The reader's clock, on Karachi time, as a chart terminal shows it. */
function clockState(now: number): string {
  return new Date(now).toLocaleTimeString("en-GB", {
    timeZone: "Asia/Karachi",
    hour12: false,
  });
}
