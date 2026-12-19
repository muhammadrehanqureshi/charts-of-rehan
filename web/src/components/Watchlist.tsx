/**
 * The watchlist, on the right, in the terminal's own shape.
 *
 * Four facts and a name per row - the session's last price, its change in
 * percent, and the tape's own buy and sell share counts - right aligned and
 * tabular, in a list that is nothing but rows: a hairline under the header,
 * no grid, no badges shouting. The row being charted sits in a lighter plate
 * with a teal edge, so the eye finds it without reading. Removing a symbol is
 * the small x that appears while the pointer is on its row (or on keyboard
 * focus), not furniture on every line.
 *
 * The list is the reader's own: adding a symbol appends it and keeps it,
 * whatever the chart is showing. There is no ceiling on how many rows a
 * watchlist may hold - the panel scrolls.
 *
 * Under the list, the detail card: the symbol's last price, the change
 * against the session's first print, the session range, and the tape's own
 * volume split (buy, sell, delta) exactly as the venue's counters measured
 * them, never an estimate.
 */

import { useMemo } from "react";

import type {
  BookReport, PrintEvent, PrintReport, SymbolFlow, SymbolRow,
} from "../api/types";
import {
  formatClock,
  formatClockSeconds,
  formatPrice,
  formatVolume,
} from "../chart/format";
import { SymbolSearch } from "./SymbolSearch";

export interface WatchlistProps {
  readonly rows: readonly SymbolRow[];
  /** The user's own symbols, in their order. */
  readonly watch: readonly string[];
  readonly symbol: string;
  readonly day: string;
  /** The session itself the reader chose, "" for the live one; the note is
   * the only place the two must be told apart. */
  readonly storedDay?: string;
  readonly loading: boolean;
  readonly onSymbol: (symbol: string) => void;
  /** Append one symbol to the list and open it. */
  readonly onAdd: (symbol: string) => void;
  readonly onWatchChange: (next: readonly string[]) => void;
  /** The quick-add dialog is owned by the parent so the toolbar shares it. */
  readonly searchOpen: boolean;
  readonly onSearchOpen: () => void;
  readonly onSearchClose: () => void;
  /** Every symbol's buy/sell split for this session, when the tape has one. */
  readonly flow?: ReadonlyMap<string, SymbolFlow>;
  /** The active symbol's top of the venue's own book, as the tape saw it. */
  readonly book?: BookReport | null;
  /** The active symbol's own print ledger: the orders as they came. */
  readonly tape?: PrintReport | null;
}

/**
 * The change of the session so far, against the previous session's close.
 *
 * The venue measures a day's change against the previous day's close (the
 * LDCP its own page prints), and a terminal must agree with it. Measuring
 * against this session's first print reads the opposite sign whenever a scrip
 * opened strong and eased: PRL opened 80.14, traded 79.74 on 2026-12-01 and is
 * up 0.33% on the day, while the open-based figure called it -0.50%. The
 * first print is kept only as the fallback for a series whose previous day the
 * daily store does not hold.
 */
export function sessionChange(
  row: SymbolRow | undefined,
): { change: number; percent: number } | null {
  if (row === undefined || row.close == null) {
    return null;
  }
  const base = row.prev_close ?? row.open;
  if (base == null || base === 0) {
    return null;
  }
  const change = row.close - base;
  return { change, percent: change / base * 100 };
}

function tone(percent: number | null | undefined): string {
  if (percent === null || percent === undefined || percent === 0) {
    return "";
  }
  return percent > 0 ? " wrow__cell--up" : " wrow__cell--down";
}

/**
 * The session's overall traded volume.
 *
 * Buy and sell are the classified split; the venue's overall volume also
 * contains prints the window classifier could not attribute. The TOTAL column
 * is the venue's total, so it never understates a session whose coverage is
 * low. Falls back to rated volume when an older service sends no total.
 */
export function totalVolume(
  volume: number | null | undefined,
  classified: number | null | undefined,
  buy: number | null | undefined,
  sell: number | null | undefined,
): number | null {
  if (volume != null) {
    return volume;
  }
  if (classified != null) {
    return classified;
  }
  if (buy == null && sell == null) {
    return null;
  }
  return (buy ?? 0) + (sell ?? 0);
}

export function dayTotal(flow: SymbolFlow | null | undefined,
): number | null {
  if (flow === undefined || flow === null) {
    return null;
  }
  return totalVolume(flow.volume, flow.classified_volume,
    flow.buy_volume, flow.sell_volume);
}

function side(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)
      || value <= 0) {
    // An en dash, not a hyphen: an absent figure must never be mistaken for
    // a minus sign sitting in front of the number in the next column.
    return "–";
  }
  return formatVolume(value);
}

/** The session's net delta: buy minus sell, signed, never a bare magnitude. */
function netDelta(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)
      || value === 0) {
    return "–";
  }
  return `${value > 0 ? "+" : "−"}${formatVolume(Math.abs(value))}`;
}

function deltaTone(value: number | null | undefined): string {
  if (value === null || value === undefined || value === 0) {
    return "";
  }
  return value > 0 ? " wrow__cell--up" : " wrow__cell--down";
}

/**
 * One side of the tape, on its own: the latest prints that a buyer took.
 *
 * The reader asked for buying and selling as separate columns, never one
 * interleaved list with a side letter to decode, so each side reads top-down
 * newest first and the column header states the side and the shares those
 * prints add up to. Nothing here is inferred: a print is in this column
 * because the classification law put it there.
 */
function SideColumn(props: {
  readonly kind: "buy" | "sell";
  readonly label: string;
  readonly events: readonly PrintEvent[];
}) {
  const { kind, label, events } = props;
  const shares = events.reduce((total, event) => total + (event.size ?? 0), 0);
  return (
    <div className={`sides__col sides__col--${kind}`}>
      <div className="sides__colhead">
        <span className="sides__label">{label}</span>
        <span className="sides__shares">
          {events.length > 0 ? formatVolume(shares) : "–"}
        </span>
      </div>
      <div className="sides__cols" aria-hidden="true">
        <span>Time</span>
        <span>Price</span>
        <span>Vol</span>
      </div>
      {events.length === 0 ? (
        <p className="sides__empty">No prints yet.</p>
      ) : (
        <ol className="sides__list">
          {events.map((event, at) => (
            <li key={`${kind}-${event.t}-${at}`} className="sides__row">
              <span className="sides__time">
                {formatClockSeconds(event.t)}
              </span>
              <span className="sides__price">{formatPrice(event.price)}</span>
              <span className="sides__size">
                {event.size == null ? "–" : formatVolume(event.size)}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * The session's own split as one bar: how much of the classified tape the
 * buyers took. The label carries the exact shares, so the bar is a reading
 * aid and never the only statement of the number.
 */
function SplitBar(props: {
  readonly buy: number;
  readonly sell: number;
}) {
  const { buy, sell } = props;
  const total = buy + sell;
  const share = total > 0 ? buy / total * 100 : 50;
  return (
    <div className="split" aria-hidden="true"
         title={`${formatVolume(buy)} bought, ${formatVolume(sell)} sold`}>
      <span className="split__buy" style={{ width: `${share}%` }} />
      <span className="split__sell" style={{ width: `${100 - share}%` }} />
    </div>
  );
}

export function Watchlist(props: WatchlistProps) {
  const {
    rows, watch, symbol, day, loading, onSymbol, onAdd, onWatchChange,
    searchOpen, onSearchOpen, onSearchClose, flow, book, tape, storedDay,
  } = props;
  const bySymbol = useMemo(() => {
    const map = new Map<string, SymbolRow>();
    for (const row of rows) {
      map.set(row.symbol, row);
    }
    return map;
  }, [rows]);

  // The catalogue is the KMIALLSHR membership plus the KSE100 index. A count
  // of scrips must not include the index, or the list reads 298 against a
  // membership of 297. A member that did not trade is still a member: it is
  // counted here and its row says "No bars" rather than showing a price.
  const scrips = rows.filter((row) => row.index !== true);
  const traded = scrips.filter((row) => (row.bars ?? 0) > 0).length;
  const detail = bySymbol.get(symbol);
  const detailFlow = flow?.get(symbol);
  const detailChange = sessionChange(detail);
  const live = (storedDay ?? "").length === 0;
  // The session the catalogue actually describes. On a weekend the live day
  // has no rows, and the newest banked session is the honest date to print.
  const factsDay = rows.find((row) => (row.day ?? "").length > 0)?.day ?? day;

  const remove = (name: string) => {
    onWatchChange(watch.filter((item) => item !== name));
  };

  /**
   * The live order columns: the newest classified prints split apart.
   *
   * The reader asked for the buys and the sells in their own columns,
   * not one interleaved list, so each side reads top-down the way it
   * arrives - newest first, the price and the size of every print, the
   * side letter itself redundant inside its own column. A print the
   * ledger could not attribute belongs to neither column; the day
   * table above always carries the full measured split.
   */
  const buys = tape === null || tape === undefined
    ? [] : tape.events.filter((event) => event.side === "B").slice(-12).reverse();
  const sells = tape === null || tape === undefined
    ? [] : tape.events.filter((event) => event.side === "S").slice(-12).reverse();

  /**
   * The order book's own tape: the last twelve transactions, newest first.
   *
   * Read with the quotes above it, the book answers what is resting and this
   * answers what actually crossed, in the order it crossed. A print the
   * ledger could not attribute still belongs on the tape - the reader sees
   * the transaction, and the side letter only says who was charged. Twelve
   * is the count the reader asked to hold, so the list never grows into a
   * second order-flow pane.
   */
  // The book's own two sides, for the depth plate: the resting sizes decide
  // how far each bar reaches, so the reader sees which side is heavier
  // before reading a number.
  const bidSize = book?.bid_size ?? 0;
  const askSize = book?.ask_size ?? 0;
  const bookTotal = bidSize + askSize;
  const bidShare = bookTotal > 0 ? bidSize / bookTotal * 100 : 50;
  const spread = book?.bid != null && book?.ask != null
    ? book.ask - book.bid : null;
  // The day's gain or loss carries the sign, and the percent carries the
  // arrow, the same law the strip above the chart follows. A price is a
  // level, so it never carries a sign.
  const detailSign = detailChange === null || detailChange.change === 0
    ? "" : detailChange.change > 0 ? "+" : "−";
  return (
    <div className="watchpane">
      <SymbolSearch
        open={searchOpen}
        rows={rows}
        loading={loading}
        action="add"
        onPick={onAdd}
        onClose={onSearchClose}
      />

      <section className="watchlist" aria-label="Watchlist">
        <header className="watchlist__head">
          <h2 className="watchlist__title">Watchlist</h2>
          <div className="watchlist__tools">
            <button
              type="button"
              className="watchlist__tool"
              aria-label="Search the catalogue"
              title="Search the catalogue"
              onClick={onSearchOpen}
            >
              ⌕
            </button>
            <button
              type="button"
              className="watchlist__tool"
              aria-label="Add scrip to the watchlist"
              title="Add a scrip"
              onClick={onSearchOpen}
            >
              +
            </button>
          </div>
        </header>

        <div className="watchlist__body">
          <table className="watchlist__table">
            <thead>
              <tr>
                <th scope="col" className="watchlist__th watchlist__th--symb">
                  Scrip
                </th>
                <th scope="col" className="watchlist__th">Last</th>
                <th scope="col" className="watchlist__th">Chg%</th>
                <th scope="col" className="watchlist__th" title="Live buy volume this session">Buy</th>
                <th scope="col" className="watchlist__th" title="Live sell volume this session">Sell</th>
                <th scope="col" className="watchlist__th watchlist__th--unclear" title="Shares the tape could not attribute to a side">Unclear</th>
                <th scope="col" className="watchlist__th watchlist__th--delta" title="Buy minus sell: the session's own net delta">Net Δ</th>
                <th scope="col" className="watchlist__th watchlist__th--total" title="All traded shares this session">Total</th>
              </tr>
            </thead>
            <tbody>
              {watch.length === 0 ? (
                <tr>
                  <td colSpan={8} className="watchlist__quiet">
                    {loading
                      ? "Reading the catalogue…"
                      : "Your list is empty. Use + to put scrips on it."}
                  </td>
                </tr>
              ) : watch.map((name) => {
                const row = bySymbol.get(name);
                const change = sessionChange(row);
                const active = name === symbol;
                const bars = row?.bars ?? 0;
                const own = tone(change?.percent);
                const money = flow?.get(name);
                return (
                  <tr
                    key={name}
                    className={active ? "wrow wrow--active" : "wrow"}
                    aria-current={active ? "true" : undefined}
                    onClick={() => onSymbol(name)}
                  >
                    <th scope="row" className="wrow__cell wrow__cell--symb">
                      <button
                        type="button"
                        className="wrow__open"
                        onClick={(event) => {
                          event.stopPropagation();
                          onSymbol(name);
                        }}
                        title={`Open ${name} on the chart`}
                      >
                        {name}
                      </button>
                      {row?.index === true
                        ? <span className="wrow__tag">IDX</span>
                        : null}
                      {watch.includes(name) ? (
                        <button
                          type="button"
                          className="wrow__remove"
                          aria-label={`Remove ${name} from the watchlist`}
                          title={`Remove ${name}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            remove(name);
                          }}
                        >
                          ✕
                        </button>
                      ) : null}
                    </th>
                    <td className="wrow__cell">
                      {row?.close === null || row === undefined
                        ? <span className="wrow__absent">
                            {loading ? "…" : bars > 0 ? "No price" : "No bars"}
                          </span>
                        : formatPrice(row.close)}
                    </td>
                    <td className={"wrow__cell" + own}>
                      {change === null
                        ? "-"
                        : `${change.percent >= 0 ? "+" : ""}` +
                          `${change.percent.toFixed(2)}%`}
                    </td>
                    <td className="wrow__cell wrow__cell--buy">
                      {side(money?.buy_volume)}
                    </td>
                    <td className="wrow__cell wrow__cell--sell">
                      {side(money?.sell_volume)}
                    </td>
                    <td className="wrow__cell wrow__cell--unclear">
                      {side(money?.unclassified_volume)}
                    </td>
                    <td className={`wrow__cell wrow__cell--delta${deltaTone(money?.delta)}`}>
                      {netDelta(money?.delta)}
                    </td>
                    <td className="wrow__cell wrow__cell--total">
                      {side(dayTotal(money) ?? row?.volume ?? null)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <p className="watchlist__note">
          {traded} of {scrips.length} scrips traded.{" "}
          {live
            ? (flow === undefined || flow.size === 0
              ? `Day ${factsDay || "not banked"}. Daily rows only. Buy, sell and unclear volume need the session's tape.`
              : `Live day ${day || "(waiting for today's tape)"}. Buy, sell and unclear volume come from the venue's counters.`)
            : `Stored session ${storedDay ?? day}.`}{" "}
          Change against previous close.
        </p>
      </section>

      <section className="detail" aria-label="Scrip detail">
        {detail === undefined ? (
          <p className="detail__quiet">
            {symbol.length === 0
              ? "No scrip chosen."
              : `${symbol} has no row in this session's catalogue.`}
          </p>
        ) : (
          <>
            <div className="detail__who">
              <span className="detail__symbol">{detail.symbol}</span>
            </div>
            <p className="detail__price">
              {detail.close === null
                ? <span className="detail__absent">No price this session.</span>
                : formatPrice(detail.close)}
              {detailChange !== null && detail.close !== null ? (
                <span className={detailChange.change < 0
                  ? "detail__chg detail__chg--down"
                  : "detail__chg detail__chg--up"}>
                  {detailSign}{Math.abs(detailChange.change).toFixed(2)}{" "}
                  (<span className="detail__arrow" aria-hidden="true">
                    {detailChange.change > 0
                      ? "▲" : detailChange.change < 0 ? "▼" : "•"}
                  </span>
                  {Math.abs(detailChange.percent).toFixed(2)}%)
                </span>
              ) : null}
            </p>
            {typeof detail.high === "number" && typeof detail.low === "number"
              && detail.close !== null
              ? (
                <div className="detail__range">
                  <span className="detail__rangelow">{formatPrice(detail.low)}</span>
                  <span className="detail__rangebar" aria-hidden="true">
                    <span className={detailChange === null
                      || detailChange.change === 0
                      ? "detail__rangepoint"
                      : detailChange.change < 0
                        ? "detail__rangepoint detail__rangepoint--down"
                        : "detail__rangepoint detail__rangepoint--up"} style={{
                      left: `${Math.min(100, Math.max(0,
                        (detail.close - detail.low)
                        / Math.max(1e-9, detail.high - detail.low) * 100))}%`,
                    }} />
                  </span>
                  <span className="detail__rangehigh">{formatPrice(detail.high)}</span>
                </div>
              )
              : null}
            <dl className="detail__stats detail__stats--flow">
              <div>
                <dt>Buy</dt>
                <dd className="detail__buy">
                  {detailFlow?.buy_volume == null
                    ? "-" : formatVolume(detailFlow.buy_volume)}
                </dd>
              </div>
              <div>
                <dt>Sell</dt>
                <dd className="detail__sell">
                  {detailFlow?.sell_volume == null
                    ? "-" : formatVolume(detailFlow.sell_volume)}
                </dd>
              </div>
              <div>
                <dt>Unclear</dt>
                <dd className="detail__unclear">
                  {detailFlow?.unclassified_volume == null
                    ? "-" : formatVolume(detailFlow.unclassified_volume)}
                </dd>
              </div>
              <div>
                <dt>Total</dt>
                <dd className="detail__total">
                  {dayTotal(detailFlow) == null
                    ? (detail.volume == null ? "-" : formatVolume(detail.volume))
                    : formatVolume(dayTotal(detailFlow) as number)}
                </dd>
              </div>
              <div>
                <dt>Delta</dt>
                <dd className={(detailFlow?.delta ?? 0) < 0
                  ? "detail__sell" : "detail__buy"}>
                  {detailFlow?.delta == null
                    ? "-"
                    : `${detailFlow.delta > 0 ? "+" : ""}` +
                      formatVolume(detailFlow.delta)}
                </dd>
              </div>
            </dl>
            {detailFlow?.buy_volume != null || detailFlow?.sell_volume != null
              ? (
                <SplitBar buy={detailFlow?.buy_volume ?? 0}
                          sell={detailFlow?.sell_volume ?? 0} />
              )
              : null}
            <dl className="detail__stats">
              <div>
                <dt>Volume</dt>
                <dd>{detail.volume == null
                  ? "-" : formatVolume(detail.volume)}</dd>
              </div>
              <div>
                <dt>Bars</dt>
                <dd>{detail.bars ?? 0}</dd>
              </div>
              <div>
                <dt>First</dt>
                <dd>{detail.first === null ? "-" : formatClock(detail.first)}</dd>
              </div>
              <div>
                <dt>Last</dt>
                <dd>{detail.last === null ? "-" : formatClock(detail.last)}</dd>
              </div>
            </dl>
            {book !== undefined && book !== null
              ? (
                <section className="detail__bookwrap" aria-label="Live order book">
                  <div className="detail__bookhead">
                    <h3 className="tape__title">Order book</h3>
                    {book.last === null ? null : (
                      <span className="tape__count">
                        Last {formatPrice(book.last)}
                      </span>
                    )}
                  </div>
                  {/* The depth plate reads the way the book sits: the offer
                      on top, the spread between, the bid under it, each with
                      the shares resting there and a bar whose length is that
                      side's share of the two. */}
                  <div className="depth">
                    {/* The book names its own columns: a price with no time
                        and no size resting behind it is not a quote, so the
                        three are stated once and each row fills them. */}
                    <div className="depth__head" aria-hidden="true">
                      <span>Side</span>
                      <span>Time</span>
                      <span>Price</span>
                      <span>Volume</span>
                      <span />
                    </div>
                    <div className="depth__row depth__row--ask">
                      <span className="depth__side">Ask</span>
                      <span className="depth__time">
                        {book.at === null ? "–" : formatClock(book.at)}
                      </span>
                      <span className="depth__price">
                        {book.ask === null ? "–" : formatPrice(book.ask)}
                      </span>
                      <span className="depth__size">
                        {book.ask_size == null ? "–" : formatVolume(book.ask_size)}
                      </span>
                      <span className="depth__track" aria-hidden="true">
                        <span className="depth__fill" style={{
                          width: `${100 - bidShare}%`,
                        }} />
                      </span>
                    </div>
                    <div className="depth__mid">
                      <span>Spread</span>
                      <span className="depth__spread">
                        {spread === null ? "–" : formatPrice(spread)}
                      </span>
                    </div>
                    <div className="depth__row depth__row--bid">
                      <span className="depth__side">Bid</span>
                      <span className="depth__time">
                        {book.at === null ? "–" : formatClock(book.at)}
                      </span>
                      <span className="depth__price">
                        {book.bid === null ? "–" : formatPrice(book.bid)}
                      </span>
                      <span className="depth__size">
                        {book.bid_size == null ? "–" : formatVolume(book.bid_size)}
                      </span>
                      <span className="depth__track" aria-hidden="true">
                        <span className="depth__fill" style={{
                          width: `${bidShare}%`,
                        }} />
                      </span>
                    </div>
                  </div>
                  <p className="watchlist__note">
                    {book.note.length > 0
                      ? book.note
                      : book.at === null
                        ? "The tape has not observed this book yet."
                        : `The broker's own quote, as observed ${formatClock(book.at)}.`}
                  </p>
                </section>
              )
              : null}
            {tape !== undefined && tape !== null
              ? (
                <section className="sides"
                  aria-label="Recent buy and sell prints">
                  <div className="sides__head">
                    <h4 className="tape__title">Recent transactions</h4>
                    <span className="sides__count">
                      {tape.totals?.prints ?? tape.events_total} prints · Newest first
                    </span>
                  </div>
                  <div className="sides__grid">
                    <SideColumn kind="buy" label="Buy" events={buys} />
                    <SideColumn kind="sell" label="Sell" events={sells} />
                  </div>
                </section>
              )
              : null}
            {tape !== undefined && tape !== null
              ? (
                <section className="tape" aria-label="Live tape">
                  <div className="tape__head">
                    <h3 className="tape__title">Live prints</h3>
                    <span className="tape__count">
                      {tape.totals?.prints ?? tape.events_total} prints
                    </span>
                  </div>
                  {tape.days.length > 0 ? (
                    <table className="tape__days" aria-label="volume totals by day">
                      <thead>
                        <tr>
                          <th scope="col">Day</th>
                          <th scope="col">Buy</th>
                          <th scope="col">Sell</th>
                          <th scope="col" title="Shares the tape could not attribute to a side">Unclear</th>
                          <th scope="col" title="All traded shares">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {tape.days.map((row) => (
                          <tr key={row.day}
                            className={row.day === tape.day
                              ? "tape__day tape__day--now" : "tape__day"}>
                            <td>
                              {row.day === tape.day ? "Today" : row.day}
                            </td>
                            <td className="detail__buy">
                              {row.totals.buy_volume == null
                                ? "-" : formatVolume(row.totals.buy_volume)}
                            </td>
                            <td className="detail__sell">
                              {row.totals.sell_volume == null
                                ? "-" : formatVolume(row.totals.sell_volume)}
                            </td>
                            <td className="detail__unclear">
                              {row.totals.unclassified_volume == null
                                ? "-" : formatVolume(row.totals.unclassified_volume)}
                            </td>
                            <td className="detail__total">
                              {(() => {
                                const total = totalVolume(
                                  row.totals.volume,
                                  row.totals.classified_volume,
                                  row.totals.buy_volume,
                                  row.totals.sell_volume,
                                );
                                return total == null ? "-" : formatVolume(total);
                              })()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    // No day table came back with the ledger: build the
                    // same column plate for the day this ledger covers,
                    // because the totals below it are that day's buy, sell
                    // and buy+sell exactly as the by-day table reads them.
                    <table className="tape__days" aria-label="volume totals by day">
                      <thead>
                        <tr>
                          <th scope="col">Day</th>
                          <th scope="col">Buy</th>
                          <th scope="col">Sell</th>
                          <th scope="col" title="Shares the tape could not attribute to a side">Unclear</th>
                          <th scope="col" title="All traded shares">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr className="tape__day tape__day--now">
                          <td>{tape.day === day ? "Today" : tape.day}</td>
                          <td className="detail__buy">
                            {tape.totals?.buy_volume == null
                              ? "-" : formatVolume(tape.totals.buy_volume)}
                          </td>
                          <td className="detail__sell">
                            {tape.totals?.sell_volume == null
                              ? "-" : formatVolume(tape.totals.sell_volume)}
                          </td>
                          <td className="detail__unclear">
                            {tape.totals?.unclassified_volume == null
                              ? "-" : formatVolume(tape.totals.unclassified_volume)}
                          </td>
                          <td className="detail__total">
                            {(() => {
                              const total = totalVolume(
                                tape.totals?.volume,
                                tape.totals?.classified_volume,
                                tape.totals?.buy_volume,
                                tape.totals?.sell_volume,
                              );
                              return total == null ? "-" : formatVolume(total);
                            })()}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  )}
                  {tape.notes.length > 0
                    ? <p className="watchlist__note">{tape.notes.join(" ")}</p>
                    : null}
                </section>
              )
              : null}
          </>
        )}
      </section>
    </div>
  );
}
