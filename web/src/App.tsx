/**
 * The application shell, in TradingView's shape for the PSX tape.
 *
 * A thin rail on the left for the working toggles, the chart taking every
 * pixel between it and the watchlist, and the watchlist pane on the right
 * holding exactly the symbols the reader put on it. The heavy status text
 * lives behind a single "data detail" fold, and the chart's own state bar
 * stays where a reader reads it: under the candles.
 *
 * What lives here is only what a human chooses (symbol, resolution, session,
 * theme, watchlist) and what the service says about itself. The series
 * belongs to the feed hook and the pixels belong to the canvas.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, ChartClient } from "./api/client";
import {
  type DeltaMinute,
  type Resolution,
  type SessionRow,
  type SymbolFlow,
  type SymbolRow,
  parseHealth,
} from "./api/types";
import { ChartCanvas } from "./components/ChartCanvas";
import { Screener } from "./components/Screener";
import {
  ChartSettingsDialog,
  IndicatorSettingsDialog,
} from "./components/SettingsDialog";
import { DrawToolRail } from "./components/DrawToolRail";
import { IndicatorsPanel } from "./components/IndicatorsPanel";
import { InstrumentHeader } from "./components/InstrumentHeader";
import { StatusBar } from "./components/StatusBar";
import { Toolbar } from "./components/Toolbar";
import { Watchlist } from "./components/Watchlist";
import { useBook } from "./hooks/useBook";
import { useChartFeed } from "./hooks/useChartFeed";
import { useAppearance } from "./hooks/useAppearance";
import { useIndicators } from "./hooks/useIndicators";
import { useDelta } from "./hooks/useDelta";
import { usePrints } from "./hooks/usePrints";
import { useVisibility } from "./hooks/useVisibility";
import {
  AUXILIARY_POLL_MS,
  CATALOGUE_REFRESH_MS,
  FEED_HEALTH_REFRESH_MS,
  FLOW_REFRESH_MS,
} from "./lightweight";

import { scheduleFrom } from "./chart/sessions";
import { isOffered, timeframeShort } from "./chart/timeframes";
import { definitionFor } from "./indicators/registry";
import {
  clearDrawings,
  loadChartDrawings,
  saveDrawings,
  type Drawing,
  type DrawTool,
} from "./chart/drawings";

const FALLBACK_RESOLUTIONS: readonly Resolution[] = ["1m"];

/**
 * Sessions the merged chart spans, by rung.
 *
 * A fixed five sessions starves the coarse rungs: a 1h chart of five
 * trading days is barely a dozen bars, drawn as wide plates rather than a
 * chart. The span grows with the rung so every merged chart carries a
 * few hundred bars - a minute chart a week, an hour chart a quarter,
 * and the daily rung a full year of Karachi sessions.
 */
/**
 * Calendar rungs read their own stored history, not a merged run of sessions.
 *
 * Asking a daily chart for "the newest 260 sessions" answered with one year of
 * daily bars no matter how deep the store went, which is why the decade only
 * appeared if the request omitted `days`. These rungs carry their depth in the
 * limit, and every bar in it is the rung's own grain.
 */
function isCalendarRung(resolution: Resolution): boolean {
  return resolution === "1D" || resolution === "1W" || resolution === "1M"
    || resolution === "1d" || resolution === "session";
}

/**
 * Every intraday rung reads the same recorded session span.
 *
 * These used to shrink as the bar interval shrank, so switching from 15m to
 * 1m silently cut the chart back from twelve sessions to seven. The reader
 * sees time, not a target bar count: the same symbol and the same sessions
 * must be behind every rung. The service's own limit still caps the payload.
 */
const INTRADAY_SESSIONS = 40;

function spanFor(resolution: Resolution): number {
  switch (resolution) {
    case "1s": case "10s": case "1m": case "5m":
    case "10m": case "15m": case "30m": case "1h":
      return INTRADAY_SESSIONS;
    case "4h": return 70;
    case "1D": return 260;   // a year of trading days
    case "1W": return 160;   // three years of weeks
    case "1M": return 160;   // over a decade of months
    // Legacy spellings a pre-v3 deployment still answers behind aliases.
    case "1d": return 260;
    case "session": return 260;
  }
}

/**
 * An intraday rung draws only its own grain.
 *
 * The coarse rungs used to append 2,600 daily candles behind their sessions,
 * which is not a longer history but a chart where the same looking candle
 * means a day in one stretch and an hour in another - and where a decade of
 * days squeezes the recorded sessions into the last two percent of the axis.
 * The daily rung already carries that decade; the panes read the whole chart
 * span because their finished-session folds now live in a bounded disk cache.
 */

/**
 * How many bars a rung's merged span may draw, end to end.
 *
 * The decade the backfill asks for is 2,600 daily bars, so a limit smaller
 * than that plus the span's own bars would silently cut the oldest years off
 * the chart - the cap has to ride the rung, not a one-size default. Each
 * number fits its spanFor with room to spare while staying a payload the
 * browser parses in one frame.
 */
export function limitFor(resolution: Resolution): number {
  switch (resolution) {
    // The minute and five-minute rungs carry the decade too (some 2,460
    // daily rows behind 4,700 recorded minutes), so their cap has to hold
    // both or the oldest years are cut off the left of the chart.
    // Forty sessions of a liquid scrip is some 14,000 minutes, so the minute
    // rung's cap has to hold them or the oldest sessions are cut off the left
    // of the chart the moment the span widened.
    case "1s": case "10s": case "1m": return 15_000;
    // The coarse rungs carry the deep store's years behind the archived
    // sessions too, so their caps have to hold a year or more of history.
    case "5m": return 9_000;
    case "10m": case "15m": case "30m": return 8_000;
    case "1h": case "4h": return 8_000;
    case "1D": return 2_800;
    case "1W": case "1M":
    // Legacy spellings a pre-v3 deployment still answers behind aliases.
    case "1d": case "session": return 4_500;
  }
}

const WATCHLIST_KEY = "charts-watchlist";

/**
 * The chart this browser last opened.
 *
 * Opening the app used to land on whatever the catalogue listed first, which
 * is an index: every visit began on KSE100 no matter what the reader was
 * charting last night. The last symbol you charted is the one you meant to
 * see again, so it is kept beside the watchlist and reopened on the next
 * visit. A first visit has no last symbol and falls back to the session's
 * own most traded name.
 */
const LAST_SYMBOL_KEY = "charts-symbol";

/** The same, for a tape with no per-minute split. */
const EMPTY_DELTA: readonly DeltaMinute[] = [];

/** The list a reader starts with: the exchange's own KSE100 level. */
const DEFAULT_WATCHLIST: readonly string[] = ["KSE100"];

function readWatchlist(): string[] {
  try {
    const raw = window.localStorage.getItem(WATCHLIST_KEY);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const kept = parsed.filter((item): item is string =>
          typeof item === "string" && item.length > 0
          && item.trim().toUpperCase() !== "KMIALLSHR").slice(0, 64);
        if (kept.length > 0) {
          return kept;
        }
      }
    }
  } catch {
    // A corrupt note is still a note, not a crash: the default returns.
  }
  return [...DEFAULT_WATCHLIST];
}

function readLastSymbol(): string {
  try {
    const stored = window.localStorage.getItem(LAST_SYMBOL_KEY);
    return stored === null ? "" : stored.trim().toUpperCase();
  } catch {
    return ""; // a disabled storage is a first visit, not a crash
  }
}

/**
 * The name a first visit opens.
 *
 * The most traded scrip of the session, never a computed index: a reader who
 * has never chosen anything is better served by the tape's busiest symbol
 * than by a breadth gauge. An index answers only when nothing in the
 * catalogue traded at all.
 */
export function openingSymbol(
  items: readonly SymbolRow[],
): SymbolRow | undefined {
  const traded = items.filter((row) => (row.bars ?? 0) > 0);
  const named = traded.filter((row) => row.index !== true);
  const pool = named.length > 0 ? named : traded;
  if (pool.length === 0) {
    return items[0];
  }
  let best = pool[0];
  for (const row of pool) {
    if ((row.volume ?? 0) > (best?.volume ?? 0)) {
      best = row;
    }
  }
  return best;
}

function hash(): { symbol: string; day: string } {
  const raw = window.location.hash.replace(/^#/, "");
  const [symbol = "", day = ""] = raw.split("/");
  return { symbol: symbol.trim().toUpperCase(), day: day.trim() };
}

function useVisibleRefresh(
  refresh: () => void | Promise<void>,
  intervalMs: number,
): void {
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  const visible = useVisibility();

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let timer: number | undefined;
    const schedule = () => {
      timer = window.setTimeout(() => {
        void (async () => {
          try {
            await latestRefresh.current();
          } finally {
            if (!cancelled && document.visibilityState === "visible") {
              schedule();
            }
          }
        })();
      }, intervalMs);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [intervalMs, visible]);
}

/**
 * Opening a fresh app always means opening the live session: a day named in
 * the URL is the day a review left behind, and reopening it days later is
 * how a chart showed Friday's last bar while Monday was printing - the
 * answer read as "the data is not updating". History stays one picker
 * click away; the boot itself never chooses a stored day.
 */
const JUST_LIVE = "";

export function App() {
  const client = useMemo(() => new ChartClient(), []);
  const initial = useMemo(hash, []);
  // A weekend or a holiday has no session of its own. The stored sessions
  // are the work, so the first closed boot opens the newest one instead of an
  // empty live chart. One pick only: choosing "this session (live)" later is
  // the reader's decision and is never overridden.
  const bootDayPicked = useRef(false);
  const [symbol, setSymbol] = useState(
    () => initial.symbol.length > 0 ? initial.symbol : readLastSymbol(),
  );
  // The chart always loads its full series. The calendar only chooses the
  // date the viewport jumps to, so one pick cannot remove the other bars.
  const day = JUST_LIVE;
  const [focus, setFocus] = useState({ day: "", nonce: 0 });
  const [resolution, setResolution] = useState<Resolution>("1m");
  const [resolutions, setResolutions] =
    useState<readonly Resolution[]>(FALLBACK_RESOLUTIONS);
  const [rows, setRows] = useState<readonly SymbolRow[]>([]);
  const [flow, setFlow] = useState<ReadonlyMap<string, SymbolFlow>>(
    () => new Map(),
  );
  // The session the flow answer describes: the chart's own day when one is
  // named, otherwise whichever session the tape actually kept.
  const [flowDay, setFlowDay] = useState("");
  const [sessions, setSessions] = useState<readonly SessionRow[]>([]);
  /** The exchange's current day, as the service reports it; the calendar's
   * anchor and its ten-year floor both come from here. */
  const [today, setToday] = useState("");
  const [bootError, setBootError] = useState<string | null>(null);
  /** The service's session list has answered (or failed): the boot may pick. */
  const [sessionsReady, setSessionsReady] = useState(false);
  /**
   * The boot has decided which chart to open.
   *
   * Until this is true the chart asks the service for nothing. Opening at the
   * minute rung and then switching to the stored daily session used to cost a
   * full fifteen-thousand-bar minute span that was thrown away before it could
   * be drawn, which is most of the wait between clicking the app and seeing a
   * candle.
   */
  const [bootSettled, setBootSettled] = useState(false);
  const [catalogueLoading, setCatalogueLoading] = useState(true);
  const [indicatorsOpen, setIndicatorsOpen] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [screenerOpen, setScreenerOpen] = useState(false);
  const [watch, setWatch] = useState<readonly string[]>(readWatchlist);
  const indicators = useIndicators();
  const [appearance, setAppearance, resetAppearance] = useAppearance();
  const [chartSettingsOpen, setChartSettingsOpen] = useState(false);
  const [indicatorTarget, setIndicatorTarget] = useState<string | null>(null);

  // The drawings the reader keeps on this chart, one tool at a time.
  const [tool, setTool] = useState<DrawTool>("cursor");
  const [drawingsHidden, setDrawingsHidden] = useState(false);
  // The notebook lives per chart (symbol|session), not per timeframe: a
  // trend line is a drawing on the tape behind every rung, so switching
  // 1m -> 30m keeps it exactly where it was drawn.
  const drawingKey = `${symbol}|${day}`;
  const [drawings, setDrawings] = useState<readonly Drawing[]>(
    () => loadChartDrawings(`${initial.symbol}|${JUST_LIVE}`),
  );
  useEffect(() => {
    setDrawings(loadChartDrawings(drawingKey));
  }, [drawingKey]);
  const onDrawingComplete = useCallback((drawing: Drawing) => {
    setDrawings((current) => {
      const next = [...current, drawing];
      saveDrawings(drawingKey, next);
      return next;
    });
  }, [drawingKey]);
  // One kept drawing moved or reshaped: the notebook keeps its id and order.
  const onDrawingChange = useCallback((drawing: Drawing) => {
    setDrawings((current) => {
      const next = current.map((item) =>
        (item.id === drawing.id ? drawing : item));
      saveDrawings(drawingKey, next);
      return next;
    });
  }, [drawingKey]);
  // One line deleted, not the page.
  const onDrawingDelete = useCallback((id: string) => {
    setDrawings((current) => {
      const next = current.filter((item) => item.id !== id);
      saveDrawings(drawingKey, next);
      return next;
    });
  }, [drawingKey]);
  const onClearDrawings = useCallback(() => {
    clearDrawings(drawingKey, window.localStorage);
    setDrawings([]);
  }, [drawingKey]);
  // The rail's Save button: the notebook already writes on every commit,
  // so this is the explicit flush the rail offers - the same bytes, now,
  // for a reader who wants the assurance.
  const onSaveDrawings = useCallback(() => {
    saveDrawings(drawingKey, drawings);
  }, [drawingKey, drawings]);

  useEffect(() => {
    window.localStorage.setItem(WATCHLIST_KEY, JSON.stringify(watch));
  }, [watch]);

  // The URL keeps the symbol and drops the day a previous review wrote:
  // the boot above opens live regardless, and a hash naming Friday should
  // not outlive its session in the address bar.
  useEffect(() => {
    if (initial.day.length > 0) {
      window.location.hash = initial.symbol.length > 0
        ? initial.symbol
        : "";
    }
    // Run once at boot, when the stale hash is known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The chart you were reading is the chart you get back.
  useEffect(() => {
    if (symbol.length > 0) {
      try {
        window.localStorage.setItem(LAST_SYMBOL_KEY, symbol);
      } catch {
        // A full storage must never stop the chart from opening.
      }
    }
  }, [symbol]);

  const [feedHealth, setFeedHealth] = useState<ReturnType<typeof parseHealth> | null>(null);

  // The service's own facts, read once per mount and again after a refresh.
  useEffect(() => {
    let cancelled = false;
    client
      .health()
      .then((raw) => {
        if (cancelled) {
          return;
        }
        try {
          const health = parseHealth(raw);
          setFeedHealth(health);
          // The service still answers 1s and 10s; the ladder no longer offers
          // them, so they are dropped here once instead of in every control.
          const offered = health.resolutions.filter(isOffered);
          setResolutions(
            offered.length > 0 ? offered : FALLBACK_RESOLUTIONS,
          );
          setResolution((current) =>
            offered.includes(current) ? current : (offered[0] ?? "1m"),
          );
        } catch (error) {
          setBootError(error instanceof Error ? error.message : String(error));
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setBootError(
            error instanceof ApiError
              ? `${error.category}: ${error.detail}`
              : String(error),
          );
          // A service that cannot answer at all must not leave the chart
          // waiting for a decision that will never come: try the fetch, and
          // let the chart itself show the failure.
          setBootSettled(true);
        }
      });
    client
      .sessions()
      .then((report) => {
        if (!cancelled) {
          setSessions(report.sessions);
          setToday(report.today);
          setSessionsReady(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSessionsReady(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client]);
  useVisibleRefresh(() => client.feedHealth().then((raw) => {
    try {
      const snapshot = raw as {
        tape?: ReturnType<typeof parseHealth>["tape"];
        recorder?: ReturnType<typeof parseHealth>["recorder"];
      };
      setFeedHealth((current) => current === null ? null : {
        ...current,
        ...(snapshot.tape === undefined ? {} : { tape: snapshot.tape }),
        ...(snapshot.recorder === undefined
          ? {} : { recorder: snapshot.recorder }),
      });
    } catch {
      // Keep the latest valid diagnostic if an older service returns a shape
      // this UI version does not understand.
    }
  }), FEED_HEALTH_REFRESH_MS);

  // A closed exchange has no live session to open: on a weekend or a holiday
  // the newest stored session is the only answer the data can give. Pick the
  // chart once, from the service's own facts, so the first request is the one
  // that gets drawn; a live weekday is untouched because today has a session
  // row of its own.
  useEffect(() => {
    if (bootDayPicked.current || day.length > 0) {
      return;
    }
    if (feedHealth === null || !sessionsReady) {
      return;
    }
    if (feedHealth.market.trading_day || sessions.some((row) => row.current)) {
      // A live weekday keeps the rung it booted on; there is nothing to pick.
      setBootSettled(true);
      return;
    }
    // Nothing to open: a weekend, a holiday, or a store that keeps only
    // sessions it has already banked. The daily rung is the only one that can
    // show the whole record, so the boot lands on the decade rather than
    // asking for a minute span of a session that has finished. Read the
    // offered rungs from the health answer itself: the `resolutions` state is
    // set in the same batch and can still hold the fallback here.
    if (feedHealth.resolutions.includes("1D")) {
      setResolution("1D");
    }
    bootDayPicked.current = true;
    setBootSettled(true);
  }, [day, feedHealth, sessions, sessionsReady, symbol]);

  // The catalogue with the chosen session's own facts, for the watchlist.
  useEffect(() => {
    let cancelled = false;
    setCatalogueLoading(true);
    client
      .symbolRows(day)
      .then((items) => {
        if (!cancelled) {
          setRows(items);
          setCatalogueLoading(false);
          // Opening on a chart the reader put in the list is the point of a
          // watchlist; only when there is none does the session's own most
          // traded symbol answer.
          const first = openingSymbol(items);
          // A remembered symbol can leave the catalogue (an index row removed,
          // a bond the daily table used to name). Never strand the chart on a
          // name the service no longer answers for.
          setSymbol((current) =>
            current.length > 0
              && items.some((row) => row.symbol === current)
              ? current
              : (first?.symbol ?? ""));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRows([]);
          setCatalogueLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, day]);
  useVisibleRefresh(
    () => client.symbolRows(day).then(setRows).then(() => undefined)
      .catch(() => undefined),
    CATALOGUE_REFRESH_MS,
  );

  // The tape's own buy/sell split for every symbol: one call per session, so
  // a watchlist row costs no extra request. A source with no print tape
  // answers an empty map, and the columns say so rather than showing zero.
  useEffect(() => {
    let cancelled = false;
    client
      .orderFlow(day)
      .then((report) => {
        if (cancelled) {
          return;
        }
        const next = new Map<string, SymbolFlow>();
        for (const row of report.symbols) {
          next.set(row.symbol, row);
        }
        setFlow(next);
        setFlowDay(report.day);
      })
      .catch(() => {
        if (!cancelled) {
          setFlow(new Map());
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, day]);
  useVisibleRefresh(() => client.orderFlow(day).then((report) => {
    const next = new Map<string, SymbolFlow>();
    for (const row of report.symbols) next.set(row.symbol, row);
    setFlow(next);
    setFlowDay(report.day);
  }).then(() => undefined).catch(() => undefined), FLOW_REFRESH_MS);

  const sessionSchedule = useMemo(() => scheduleFrom(
    sessions.map((row) => ({ day: row.day, bands: row.bands ?? [] })),
  ), [sessions]);

  const feed = useChartFeed(client, symbol, resolution, {
    day,
    limit: limitFor(resolution),
    days: day.length === 0 && !isCalendarRung(resolution)
      ? spanFor(resolution) : undefined,
    enabled: bootSettled,
  });
  // The tape's own per-minute buy/sell split, for the volume-delta pane. A
  // live multi-day chart reads the merged span (days, unnamed), so every
  // pane's session is drawn from its own tape; a stored session reads only
  // its own capture. A wide span ships its whole ledger in one answer, so
  // its cadence is five seconds - the folds on the server are incremental
  // and always current, this only spaces out how often the browser redraws
  // a history the pane is not scrolling through.
  // The panes wait for the chart's own first answer and then read the whole
  // chart span: a side panel must never be the reason the candles are late,
  // and finished sessions come from the bounded pane cache instead of being
  // re-folded on every load.
  const panesReady = feed.meta.payload !== null;
  const paneSpan = day.length === 0 ? spanFor(resolution) : 0;
  // One session first, the whole span immediately after. A symbol with no
  // pane cache pays the capture folds once; the boxes are usable after the
  // first quick answer instead of staying blank for the whole merge.
  const paneIdentity = `${symbol}|${day}|${resolution}`;
  const [paneFullKey, setPaneFullKey] = useState("");
  const paneFull = paneFullKey === paneIdentity;
  const paneDays = paneFull ? paneSpan : (paneSpan > 1 ? 1 : paneSpan);
  // A calendar rung has no minute tape to split: asking for its delta would
  // only produce an empty answer and a failed request on the console.
  const intradayRung = !isCalendarRung(resolution);
  const delta = useDelta(client, symbol,
    day.length === 0 ? "" : (feed.meta.session?.day ?? day),
    symbol.length > 0 && panesReady && intradayRung,
    AUXILIARY_POLL_MS, paneDays);

  // The venue's own book, for the plate under the volume split: a cadence
  // read only while the chart's own session is today's running one. A
  // stored or daily-only session has a final observation, so it is fetched
  // once instead of being polled forever for a book that cannot move.
  const book = useBook(client, symbol, feed.meta.session?.day ?? day,
    day.length === 0 && (feed.meta.session?.current ?? false));

  // The tape's own print ledger: every order as it came, on the five-second
  // machine budget. A stored drawn-from-archive session never grows, so
  // asking for its ledger would only read a file that is gone.
  const prints = usePrints(client, symbol, feed.meta.session?.day ?? day,
    symbol.length > 0 && panesReady && intradayRung
      && !(feed.meta.session?.archived ?? false),
    AUXILIARY_POLL_MS, paneDays);

  // Both quick answers decided the first paint; ask for the full span only
  // after they have landed, so the two requests never overlap.
  const printsApplicable = intradayRung
    && !(feed.meta.session?.archived ?? false);
  useEffect(() => {
    if (!paneFull && paneSpan > 1 && delta.report !== null
        && (prints.report !== null || prints.error !== null
          || !printsApplicable)) {
      setPaneFullKey(paneIdentity);
    }
  }, [paneFull, paneSpan, delta.report, prints.report, prints.error,
    printsApplicable, paneIdentity]);

  const chooseSymbol = useCallback((next: string) => {
    setSymbol(next);
    setSearchOpen(false);
    window.location.hash = day.length > 0 ? `${next}/${day}` : next;
  }, [day]);

  /**
   * Put a symbol on the watchlist and open it.
   *
   * Adding used to mean nothing more than switching the chart, so the list
   * only ever showed the base rows plus whichever symbol was charted last -
   * a fourth add silently replaced the third. An add is an append now, kept
   * in the reader's own order and saved with the rest of the list.
   */
  const addToWatch = useCallback((next: string) => {
    setWatch((current) =>
      current.includes(next) ? current : [...current, next]);
    setSymbol(next);
    setSearchOpen(false);
    window.location.hash = day.length > 0 ? `${next}/${day}` : next;
  }, [day]);

  const chooseDay = useCallback((next: string) => {
    // A day the daily store alone holds has no minute tape behind it. Move
    // the chart to the daily rung so that date exists in the loaded series;
    // the series itself stays whole in either case.
    const row = sessions.find((item) => item.day === next);
    if (row?.eod === true && !isCalendarRung(resolution)) {
      setResolution("1D");
    }
    setFocus((current) => ({ day: next, nonce: current.nonce + 1 }));
    window.location.hash = symbol;
  }, [symbol, sessions, resolution]);


  const session = feed.meta.session;

  const emptyNote = useMemo(() => {
    if (symbol.length === 0) {
      return "Choose a scrip to draw.";
    }
    if (feed.meta.payload === null) {
      return "Waiting for the service to answer…";
    }
    if (session !== null && session.note.length > 0) {
      return session.note;
    }
    return `No bar exists for ${symbol} in this session yet. That is an absence ` +
      `of data, not a price of zero.`;
  }, [feed.meta.payload, session, symbol]);

  const sessionLabel = session === null || session.day.length === 0
    ? "No session reported."
    : `${session.day}${session.archived ? ", Stored session" : ""}.`;

  return (
    <div className="app app--with-watchlist">
      <Toolbar
        symbol={symbol}
        resolution={resolution}
        onResolution={setResolution}
        resolutions={resolutions}
        onDay={chooseDay}
        sessions={sessions}
        today={today}
        drawnDay={focus.day.length > 0 ? focus.day : (session?.day ?? day)}
        onRefresh={feed.refresh}
        busy={feed.status === "loading"}
        indicatorsOpen={indicatorsOpen}
        onToggleIndicators={() => setIndicatorsOpen((open) => !open)}
        onSearch={() => setSearchOpen(true)}
        onOpenSettings={() => setChartSettingsOpen(true)}
        screenerOpen={screenerOpen}
        onToggleScreener={() => setScreenerOpen((open) => !open)}
      />

      {/* The studies sit in a strip above the chart, not in a side column:
          the candles keep every pixel of width. */}
      {indicatorsOpen ? (
        <IndicatorsPanel controller={indicators} onOpen={setIndicatorTarget} />
      ) : null}

      <div className="app__body">
        <DrawToolRail
          tool={tool}
          onTool={setTool}
          hidden={drawingsHidden}
          onHideToggle={() => setDrawingsHidden((hidden) => !hidden)}
          count={drawings.length}
          onClear={onClearDrawings}
          onSave={onSaveDrawings}
        />

        <main className="app__main">
          {/* The instrument states itself before the candles do: the scrip,
              its last price, the move against the previous close, and the
              session's own open, high, low, prior close and volume. */}
          <InstrumentHeader
            symbol={symbol}
            row={rows.find((item) => item.symbol === symbol)}
            flow={flow.get(symbol)}
            live={day.length === 0 && !(feed.meta.session?.archived ?? false)}
            loading={catalogueLoading}
          />
          <ChartCanvas
            series={feed.series}
            gaps={feed.meta.gaps}
            resolution={resolution}
            viewKey={`${symbol}|${day}|${resolution}`}
            focusDay={focus.day}
            focusNonce={focus.nonce}
            version={feed.version}
            volumeAvailable={session?.volume_available ?? false}
            sessionLabel={sessionLabel}
            emptyNote={emptyNote}
            schedule={sessionSchedule}
            indicators={indicators.specs}
            delta={delta.report?.minutes ?? EMPTY_DELTA}
            heading={symbol.length > 0
              ? `${symbol} · ${timeframeShort(resolution)} · PSX`
              : ""}
            live={feed.status === "live"}
            tool={tool}
            drawings={drawings as readonly Drawing[]}
            drawingsHidden={drawingsHidden}
            onDrawingComplete={onDrawingComplete}
            onDrawingChange={onDrawingChange}
            onDrawingDelete={onDrawingDelete}
            appearance={appearance}
          />
          <StatusBar
            market={feed.meta.market}
            error={feed.error ?? (bootError === null ? null
              : { category: "INTERNAL", detail: bootError })}
          />
          {screenerOpen ? (
            <Screener
              rows={rows}
              loading={catalogueLoading}
              day={day}
            flow={flow}
            onSymbol={(next) => {
              chooseSymbol(next);
              setScreenerOpen(false);
            }}
            onClose={() => setScreenerOpen(false)}
          />
          ) : null}
        </main>

        <Watchlist
          rows={rows}
          watch={watch}
          symbol={symbol}
          day={day.length > 0 ? day : flowDay}
          storedDay={day}
          loading={catalogueLoading}
          onSymbol={(next) => {
            chooseSymbol(next);
          }}
          onAdd={addToWatch}
          onWatchChange={setWatch}
          flow={flow}
          book={book}
          tape={prints.report}
          searchOpen={searchOpen}
          onSearchOpen={() => setSearchOpen(true)}
          onSearchClose={() => setSearchOpen(false)}
        />
      </div>

      {chartSettingsOpen ? (
        <ChartSettingsDialog
          appearance={appearance}
          onAppearance={setAppearance}
          onReset={resetAppearance}
          onClose={() => setChartSettingsOpen(false)}
        />
      ) : null}
      {indicatorTarget !== null ? (() => {
        const spec = indicators.specs.find((item) => item.id === indicatorTarget);
        if (spec === undefined) {
          return null;
        }
        return (
          <IndicatorSettingsDialog
            spec={spec}
            definition={definitionFor(spec.type)}
            controller={indicators}
            onClose={() => setIndicatorTarget(null)}
          />
        );
      })() : null}
    </div>
  );
}
