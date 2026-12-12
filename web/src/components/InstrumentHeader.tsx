/**
 * The instrument header: what is being charted, at what price, on what day.
 *
 * A terminal states the instrument before it draws anything. This strip sits
 * above the candles and reads left to right in the order a trader asks:
 * which scrip, then the last price and its move against the previous close,
 * then the session's own open, high, low, close, previous close and volume.
 * The day's range lives in the detail card, which has the room to draw it.
 *
 * The owner asked for one thing only on this line: the scrip name, the price
 * and the move. The exchange badge and the session label are gone, so the
 * board market is named nowhere above the candles.
 *
 * The price carries the direction as a sign, and the percent carries it as an
 * arrow: a rising session prints "+80.16 ▲1.52%", a falling one prints
 * "−80.16 ▼1.47%". The move's own size stands beside the price, signed the
 * same way. One red, the same red the falling candle uses, is the only red in
 * the strip.
 *
 * Every number here is measured output: the prices are the tape's, the change
 * base is the previous session's close from the daily store, and the volume is
 * the venue's overall counter when the tape has one. A fact the service did
 * not answer prints as an en dash rather than a zero, because an absent
 * observation is not a price of nothing.
 */

import type { SymbolFlow, SymbolRow } from "../api/types";
import { formatPrice, formatVolume } from "../chart/format";
import { dayTotal, sessionChange } from "./Watchlist";

export interface InstrumentHeaderProps {
  readonly symbol: string;
  readonly row: SymbolRow | undefined;
  /** This symbol's buy/sell split for the session, when the tape has one. */
  readonly flow?: SymbolFlow | undefined;
  /** True while the chart is drawing a running session. */
  readonly live: boolean;
  readonly loading: boolean;
}

function shown(value: number | null | undefined, format = formatPrice):
string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? "–" : format(value);
}

export function InstrumentHeader(props: InstrumentHeaderProps) {
  const { symbol, row, flow, loading } = props;
  const change = sessionChange(row);
  const close = row?.close ?? null;
  const low = row?.low ?? null;
  const high = row?.high ?? null;
  const volume = dayTotal(flow) ?? row?.volume ?? null;
    const tone = change === null || change.change === 0
    ? "iq__chg--flat"
    : change.change > 0 ? "iq__chg--up" : "iq__chg--down";
  // The sign states which way the session went: "+" after a rise, "−" after a
  // fall, and none when there is no base to measure against. The pull request
  // that removed it from the price was wrong; the owner wants it there.
  const sign = change === null || change.change === 0
    ? "" : change.change > 0 ? "+" : "−";

  return (
    <section className="iq" aria-label="Instrument">
      <div className="iq__id">
        <h1 className="iq__sym">{symbol.length > 0 ? symbol : "—"}</h1>
      </div>

      <div className="iq__quote">
        <span className="iq__price">
          {close === null
            ? (loading ? "…" : "–")
            : `${sign}${formatPrice(close)}`}
        </span>
        {change === null ? (
          <span className="iq__chg iq__chg--flat">No change base</span>
        ) : (
          <span className={`iq__chg ${tone}`}>
            {sign}{shown(Math.abs(change.change))}
            <span className="iq__pct">
              <span className="iq__arrow" aria-hidden="true">
                {change.change > 0 ? "▲" : change.change < 0 ? "▼" : "•"}
              </span>
              {Math.abs(change.percent).toFixed(2)}%
            </span>
          </span>
        )}
      </div>

      <dl className="iq__stats">
        <div>
          <dt>Prev</dt>
          <dd>{shown(row?.prev_close)}</dd>
        </div>
        <div>
          <dt>Open</dt>
          <dd>{shown(row?.open)}</dd>
        </div>
        <div>
          <dt>High</dt>
          <dd>{shown(high)}</dd>
        </div>
        <div>
          <dt>Low</dt>
          <dd>{shown(low)}</dd>
        </div>
        <div>
          <dt>Close</dt>
          <dd>{shown(close)}</dd>
        </div>
        <div>
          <dt>Volume</dt>
          <dd>{shown(volume, formatVolume)}</dd>
        </div>
      </dl>
    </section>
  );
}
