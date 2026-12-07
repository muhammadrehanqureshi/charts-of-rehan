/**
 * One hook owns everything a chart needs from the network.
 *
 * It keeps the series in a ref, because the canvas reads it imperatively and
 * a new array per poll is exactly the waste this design avoids. What React
 * needs to re-render is the *metadata* (market state, session, notes,
 * provenance, status) and a version counter; the pixels are drawn from the ref.
 *
 * Two behaviours are deliberate:
 *
 *  * **A named session is a finished thing, so it is not streamed.** Asking
 *    for 2026-10-14 is a question with one answer, and opening a live stream
 *    for it would be an invitation to show a stale price as a moving one. The
 *    hook fetches it, labels the status "snapshot" and stops.
 *  * **A session span is one chart, not several.** With ``days`` above one
 *    the service merges the newest sessions into one payload, and the chart
 *    keeps reading it as the chart whose newest session happens to be live:
 *    the stream still moves it, but a stream snapshot only ever *adds or
 *    refreshes* bars (and the live market phase); it never deletes the stored
 *    days that preceded it, and it does not overwrite the merged answer's own
 *    session facts with one session's.
 *  * **A switch is a switch.** On a symbol, day or resolution change the
 *    series is cleared, the stream is torn down and the in-flight fetch is
 *    aborted before the next one starts, so one symbol's candles can never be
 *    drawn under another symbol's name.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, type ChartClient, type StreamState } from "../api/client";
import type {
  Bar,
  ChartPayload,
  ChartSession,
  ErrorCategory,
  Gap,
  Resolution,
  SourceInfo,
} from "../api/types";
import { ColumnSeries } from "../chart/series";
import { useVisibility } from "./useVisibility";

export interface FeedMeta {
  readonly symbol: string;
  readonly resolution: string;
  readonly market: ChartPayload["market"] | null;
  readonly session: ChartSession | null;
  readonly source: SourceInfo | null;
  readonly notes: readonly string[];
  readonly gaps: readonly Gap[];
  readonly payload: ChartPayload | null;
}

/** The status the UI shows. "snapshot" is a finished session, not a stream. */
export type FeedStatus = StreamState | "loading" | "snapshot";

export interface FeedState {
  readonly series: ColumnSeries;
  readonly meta: FeedMeta;
  readonly status: FeedStatus;
  readonly error: { category: ErrorCategory; detail: string } | null;
  readonly version: number;
  readonly refresh: () => void;
}

/**
 * Fold a stream snapshot into the payload the chart already holds.
 *
 * A stream snapshot carries only the newest 1,500 bars, while a daily rung's
 * REST answer can be seven years deeper (2,476 rows). Replacing the deeper
 * list with the snapshot made the status bar and the day table claim a decade
 * was 1,500 sessions. The union keeps the older rows and lets a newer day,
 * or a refreshed forming bar, overwrite its own stamp.
 */
function mergeBars(
  existing: readonly Bar[],
  incoming: readonly Bar[],
  cap: number,
): Bar[] {
  const byTime = new Map<string, Bar>();
  for (const bar of existing) {
    byTime.set(bar.t, bar);
  }
  for (const bar of incoming) {
    byTime.set(bar.t, bar);
  }
  const times = [...byTime.keys()].sort();
  const kept = times.length > cap ? times.slice(times.length - cap) : times;
  return kept.map((t) => byTime.get(t) as Bar);
}

const EMPTY_META: FeedMeta = {
  symbol: "",
  resolution: "",
  market: null,
  session: null,
  source: null,
  notes: [],
  gaps: [],
  payload: null,
};

export function useChartFeed(
  client: ChartClient,
  symbol: string,
  resolution: Resolution,
  options: {
    day?: string;
    days?: number | undefined;
    limit?: number;
    /** Daily-grain rows the service may attach behind the captured tape. */
    backfillDays?: number | undefined;
    /** Marked flat buckets for missing no-trade session buckets. */
    fill?: "flat" | undefined;
    /**
     * Hold the fetch back until the caller knows what to ask for.
     *
     * The boot reads the service's facts first (which rungs it offers, which
     * session is live). Asking before that answer lands used to fire a
     * fifteen-thousand-bar minute request for a chart that was about to become
     * a daily one, and every cancelled request still cost a full payload.
     */
    enabled?: boolean;
  } = {},
): FeedState {
  const enabled = options.enabled ?? true;
  const day = options.day ?? "";
  const days = Math.max(0, Math.floor(options.days ?? 0));
  const backfill = Math.max(0, Math.floor(options.backfillDays ?? 0));
  const fill = options.fill;
  // A merge of one day is no merge: that is the ordinary live chart.
  const merged = days > 1 && day.length === 0;
  const limit = options.limit ?? 2000;
  // Merged payloads carry the intraday cap plus a separately bounded daily
  // backfill. The series must hold both populations or older EOD context is
  // dropped again on the client after the server preserves it.
  const seriesCap = merged ? limit + backfill : limit;
  const series = useMemo(() => new ColumnSeries(seriesCap), [seriesCap]);
  const [meta, setMeta] = useState<FeedMeta>(EMPTY_META);
  const [status, setStatus] = useState<FeedStatus>("loading");
  const [error, setError] = useState<FeedState["error"]>(null);
  const [version, setVersion] = useState(0);
  const [manual, setManual] = useState(0);
  // A stream kept open for a tab nobody is looking at is work for its own
  // sake: closing it on hide and reopening on return costs one snapshot.
  const visible = useVisibility();
  // What series the chart currently holds. A re-run of the fetch effect for
  // anything but a new identity - a visibility flip, a manual refresh - must
  // not throw those bars away: the plate would blank and the reader would be
  // left looking at an empty frame after switching tabs for a second.
  const identity = `${symbol}|${resolution}|${day}|${days}|${limit}|`
    + `${backfill}|${fill ?? ""}`;
  const loadedIdentity = useRef("");

  const bump = useCallback(() => setVersion((value) => value + 1), []);

  useEffect(() => {
    if (!enabled || symbol.length === 0) {
      return;
    }
    let cancelled = false;
    let historyReady = false;
    const controller = new AbortController();
    // Only a new chart clears what is on screen. Staying on the same chart
    // keeps its bars painted while the next answer is in flight.
    const fresh = loadedIdentity.current !== identity;
    loadedIdentity.current = identity;
    if (fresh) {
      series.clear();
      setMeta(EMPTY_META);
      setStatus("loading");
      setError(null);
      bump();
    }

    const adopt = (payload: ChartPayload, spanFacts = false) => {
      series.upsertMany(payload.bars);
      setMeta((current) => {
        const bars = current.payload === null
          ? payload.bars
          : mergeBars(current.payload.bars, payload.bars, seriesCap);
        const gaps = current.payload === null
          ? payload.gaps : current.payload.gaps;
        const notes = current.payload === null
          ? payload.notes : current.payload.notes;
        if (!spanFacts || current.payload === null) {
          return {
            symbol: payload.symbol,
            resolution: payload.resolution,
            market: payload.market,
            session: payload.session,
            source: payload.source,
            notes,
            gaps,
            payload: { ...payload, bars, bar_count: bars.length, gaps, notes },
          };
        }
        // A span's identity is the merged answer: which sessions it spans,
        // how they are stored, what is missing between them. A live snapshot
        // refreshes the bars and the market phase under that identity and
        // replaces nothing about it.
        return {
          ...current,
          market: payload.market,
          payload: { ...payload, bars, bar_count: bars.length, gaps, notes },
        };
      });
      bump();
    };

    void client
      .bars(symbol, resolution, {
        limit,
        day,
        days: merged ? days : undefined,
        // The decade is a backfill behind the captured sessions, never a
        // replacement for them. Asking in the same request keeps the chart
        // from jumping when a second payload prepends older bars.
        backfill: merged ? backfill : undefined,
        fill,
        signal: controller.signal,
        timeoutMs: 20_000,
      })
      .then((payload) => {
        if (!cancelled) {
          adopt(payload);
          historyReady = true;
          // A live chart's status belongs to the stream, which reports it as
          // it happens. Only a named session states its own, because nothing
          // is going to update it.
          if (day.length > 0) {
            setStatus("snapshot");
          }
        }
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          // A failed first pass must not leave the chart blank while the
          // stream is alive: the full answer is still worth asking for, and
          // the live snapshot is a true (if short) last resort.
          historyReady = true;
          setError(categoryOf(failure));
          if (day.length > 0) {
            setStatus("snapshot");
          } else {
            setStatus("closed");
          }
        }
      });

    if (day.length > 0 || !visible) {
      // A finished session does not move, and a hidden tab is not watching
      // anything: no stream, and nothing to clean up beyond the fetch.
      return () => {
        cancelled = true;
        controller.abort();
        // The bars stay: this teardown is a hidden tab coming back, not a
        // different chart.
      };
    }

    const handle = client.stream(symbol, resolution, {
      onSnapshot: (payload) => {
        // A live snapshot contains only the current session. Until the real
        // merged sessions have arrived it is not the chart, and showing it
        // would make the chart shrink to two bars.
        if (!cancelled && (!merged || historyReady)) {
          adopt(payload, merged);
        }
      },
      onBars: (event) => {
        if (cancelled || (merged && !historyReady)) {
          return;
        }
        series.upsertMany(event.bars);
        bump();
      },
      onState: (state, detail) => {
        if (cancelled) {
          return;
        }
        setStatus(state);
        setError(
          state === "reconnecting" && detail !== undefined
            ? { category: "NETWORK", detail }
            : null,
        );
      },
    }, { fill });

    return () => {
      cancelled = true;
      controller.abort();
      handle.close();
    };
  }, [client, symbol, resolution, limit, day, days, backfill, fill, series,
    bump, manual, visible, enabled]);

  const refresh = useCallback(() => setManual((value) => value + 1), []);

  return { series, meta, status, error, version, refresh };
}

function categoryOf(error: unknown): { category: ErrorCategory; detail: string } {
  if (error instanceof ApiError) {
    return { category: error.category, detail: error.detail };
  }
  if (error instanceof Error) {
    return { category: "INTERNAL", detail: error.message };
  }
  return { category: "INTERNAL", detail: String(error) };
}
