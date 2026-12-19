"""Payload assembly: one code path from data to a wire ready chart.

Every consumer of a series (the HTTP API, the SSE snapshot, the runnable
example and the tests) builds its payload here. That is the point: there is
exactly one place where notes, gaps and provenance are attached, so a chart
cannot be honest through one door and quiet through another.

The rules this module implements, in order:

1. Bars come from the store for the session that is running, and from the
   durable archive for a session that is finished. Neither path makes a
   network call while a chart is being drawn, so a slow upstream cannot become
   a slow page.
2. A missing series is an empty payload with a measured sentence, not a row of
   zeroes (SO-3).
3. Gaps are computed against the session law's own expected minutes, so the
   Friday midday break and a holiday are never reported as missing data. For a
   finished session the whole day is expected, not the part of it that had
   already happened.
4. Provenance travels with the bars: which source, which session, which file,
   whether that session is archived, how delayed the source is, how many bars
   were revised, and what the source itself says about its limits.
5. **The chart works at any hour.** When the clock says today is a trading day
   but nothing has been ingested (the recorder is off, the machine was asleep,
   it is the middle of the night before a session), the newest archived
   session that holds this symbol is served instead, and the payload says so in
   one sentence and in its ``session`` block. An empty frame is never dressed
   up as a price, and a real previous session is never hidden behind one.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import date, datetime, timedelta
from itertools import islice

from charts import resolutions as ladder
from charts import sessions
from charts.adapters.base import BarSource
from charts.contract import Bar, ChartPayload, ChartSession, ContractError
from charts.ratelimit import UpstreamError
from charts.store import BarStore, Series


def _stamp(moment) -> str:
    """A session minute as the store's own bar timestamps spell it."""
    return moment.replace(second=0, microsecond=0).isoformat(timespec="seconds")

#: Below this many missing minutes a hole is a print artefact, not a gap: a
#: single absent minute inside a live tape is normal, and calling every one of
#: them a data gap would train a reader to ignore the list.
GAP_FLOOR_MINUTES = 2

#: The only fill mode the API accepts. It is deliberately not the default:
#: a synthetic bucket must be requested, and every one of them is marked.
FILL_MODES = ("flat",)


def normalise_fill(value: str | None) -> str:
    """The requested fill mode, or an empty string for the honest default."""
    text = (value or "").strip().lower()
    if not text:
        return ""
    if text not in FILL_MODES:
        raise ContractError(
            f"fill must be one of {', '.join(FILL_MODES)} or omitted, not "
            f"{value!r}")
    return text


def fill_flat_bars(bars: list[Bar], expected: list[datetime],
                   resolution: str) -> tuple[list[Bar], int]:
    """Mark a no-trade bucket, but only inside what was actually recorded.

    The recorded window runs from the first real bar to the last. A bucket
    before the first print or after the last one was not recorded at all - a
    late recorder or a capture that ended early - and a flat candle there
    would invent a session that never happened. That is exactly how a day
    whose recording began at 15:09 grew five flat morning hours at the
    afternoon's opening price. Interior holes are genuine no-trade buckets;
    each generated bar carries the previous close, a zero range, zero volume
    and ``synthetic=True``. The real bars are returned unchanged; with no
    real bar there is no window to fill.
    """
    if not bars or not expected:
        return list(bars), 0
    known = {bar.t: bar for bar in bars}
    first = min(known)
    last = max(known)
    output: list[Bar] = []
    added = 0
    price = min(bars, key=lambda bar: bar.t).o
    for bucket in expected:
        stamp = _stamp(bucket)
        if stamp < first or stamp > last:
            continue
        found = known.get(stamp)
        if found is not None:
            output.append(found)
            price = found.c
            continue
        flat = Bar.build(
            t=bucket, o=price, h=price, l=price, c=price, v=0,
            synthetic=True)
        output.append(flat)
        added += 1
    # A source may keep a real bar outside the expected grid (a deliberately
    # late print, for example). Fill mode adds buckets; it never deletes one.
    placed = {bar.t for bar in output}
    output.extend(bar for bar in bars if bar.t not in placed)
    output.sort(key=lambda bar: bar.t)
    return output, added


def _fill_note(added: int, resolution: str, *, forming: bool = False) -> str:
    if added <= 0:
        return ""
    return (f"{added} flat no-trade {spec_of(resolution)} bucket(s) were "
            f"added by fill=flat; each carries zero volume and zero range "
            f"and is marked synthetic=true, so it is not a trade"
            + (" and the session is still forming" if forming else ""))

#: Resolutions whose buckets are the tape's own minute grid. Everything else
#: is either finer (ticks, where a missing second is not a session gap) or
#: calendar (where a missing day is reported as an absent session, not a
#: stretch of missing minutes).
_MINUTE_RUNGS = ("1m",)


def _expected_for(day: date, resolution: str) -> list[datetime]:
    """The session's expected bucket starts at this resolution."""
    spec = ladder.spec_for(resolution)
    if spec.calendar or spec.subminute:
        return []
    if spec.id in _MINUTE_RUNGS:
        return sessions.session_minutes(day)
    return ladder.expected_bucket_starts(day, resolution)


def _gap_step(resolution: str) -> int:
    spec = ladder.spec_for(resolution)
    return max(1, spec.minutes or 1)


#: A stored daily series is allowed its weekends and the exchange's own
#: closures: an Eid week shuts the market for five sessions running, and the
#: weekend around it makes eleven calendar days. This many weekday sessions
#: missing in a row is history the store never held, not a market closure.
CALENDAR_HOLE_SESSIONS = 8


def _calendar_hole(bars: list[Bar]) -> tuple[str, str, int] | None:
    """The widest run of dates between two stored daily bars, when real.

    The daily chart packs its bars, so a missing stretch costs no width and
    the move across it is drawn as one ordinary step. Naming the hole keeps
    that step from being read as a price move the market never made.
    """
    widest: tuple[str, str, int] | None = None
    for before, after in zip(bars, bars[1:]):
        try:
            start = date.fromisoformat(before.t[:10])
            stop = date.fromisoformat(after.t[:10])
        except ValueError:
            continue
        # Only a weekday can have been a session: counting calendar days
        # would turn every exchange holiday week into a reported hole.
        missing = 0
        step = start + timedelta(days=1)
        while step < stop:
            if step.weekday() < 5:
                missing += 1
            step += timedelta(days=1)
        if missing > CALENDAR_HOLE_SESSIONS \
                and (widest is None or missing > widest[2]):
            widest = (before.t[:10], after.t[:10], missing)
    return widest


def _build_note(resolution: str) -> str:
    try:
        return ladder.BUILD_NOTES[ladder.normalise(resolution)]
    except (KeyError, ValueError):
        return ""


def series_notes(series: Series | None, *, expected_minutes: int,
                 bars: int) -> list[str]:
    lines: list[str] = []
    if series is not None:
        lines.extend(series.notes)
        if series.revisions:
            lines.append(f"{series.revisions} bar(s) were revised after they "
                         f"first appeared, which is normal for the minute "
                         f"still forming")
        if series.updated_at:
            lines.append(f"last updated {series.updated_at}")
    if bars and expected_minutes:
        lines.append(f"{bars} bar(s) held against {expected_minutes} expected "
                     f"session minute(s)")
    return lines


def _current_session(moment: datetime | None) -> date:
    return sessions.law.as_karachi(moment).date()


def _is_forming_day(day: date, moment: datetime | None) -> bool:
    """True only while this Karachi date's session, post-market included,
    is still running."""
    now = sessions.law.as_karachi(moment)
    return day == now.date() and not sessions.law.session_finished(now)


def _live_source_name(source: BarSource) -> str:
    """The file behind a live series, when the source can name one.

    A chart should be able to say which recording it is drawing, and the tape
    adapter is the only source that can: the portal reads a page and the
    replay source is synthetic, so both honestly report no file.
    """
    namer = getattr(source, "live_capture_name", None)
    if not callable(namer):
        return ""
    try:
        return str(namer() or "")
    except Exception:  # noqa: BLE001 - naming a file may never break a chart
        return ""


def newest_archived_day(source: BarSource, symbol: str,
                        before: date | None = None) -> str | None:
    """The newest session the source has bars for this symbol in, or None.

    Asked of the source itself rather than guessed from the clock: a symbol
    that only ever traded last Tuesday must fall back to last Tuesday, and a
    source that cannot list its sessions simply returns None and gets an empty
    chart with a sentence instead of a wrong one.
    """
    lister = getattr(source, "sessions", None)
    if not callable(lister):
        return None
    try:
        rows = lister() or []
    except Exception:  # noqa: BLE001 - a listing may never break a chart
        return None
    for row in rows:
        day = str(row.get("day", ""))
        if not day or (before is not None and day >= before.isoformat()):
            continue
        has = getattr(source, "history", None)
        if not callable(has):
            return day
        try:
            if has(symbol, "1m", limit=1, day=day):
                return day
        except Exception:  # noqa: BLE001 - try the next session
            continue
    return None


def _served_from_archive(source: BarSource, symbol: str, day) -> bool:
    """Did the source read this series from its durable archive?

    Asked of the source, because only the source knows: a finished day it has
    stored is served from the archive, and a session read from a recording
    file is not. A source that cannot answer is treated as live, which is the
    honest reading of a series this service did not store itself.
    """
    ask = getattr(source, "served_from_archive", None)
    if not callable(ask):
        return False
    try:
        return bool(ask(symbol, day=day))
    except Exception:  # noqa: BLE001 - labelling may never break a chart
        return False


#: The deepest daily context a coarse rung may be handed, when the caller
#: asks for one: a daily bar behind an intraday chart is coarser grain than
#: that chart's own candles, so it is only ever added on request, and the
#: payload's note always says exactly that. Nothing is added by default.
DAILY_BACKFILL_DEPTH = {
    "10m": 2_600,  # the whole decade the store holds
    "15m": 2_600,
    "30m": 2_600,
    "1h": 2_600,
    "4h": 2_600,
}
#: The widest parameter the HTTP route accepts: one request can never ask the
#: store to fold more than the decade it holds anyway.
DAILY_BACKFILL_CAP = 2_600


def _daily_backfill(source: BarSource, symbol: str, backfill: int,
                    seen: dict[str, Bar], resolution: str) -> list[str]:
    """Extend a merged intraday span with the decade store's daily bars.

    The intraday part is already in ``seen``; the bars that are added here are
    strictly older than its first bar's own Karachi day, so a day the tape
    recorded can never also carry a daily bar beside its candles. The feed is
    the source's own calendar history, the same one a 1D chart reads, so the
    bars came from wherever the daily chart's bars come from. A source that
    cannot serve the calendar rung (or fails) changes nothing: the merged
    chart keeps its intraday sessions and the caller reads no back history -
    an honest absence, and a note that says what was not added and why.
    """
    wanted = min(int(backfill or 0), DAILY_BACKFILL_CAP)
    if wanted <= 0 or not seen:
        return []
    # A day that already has an intraday bar must never also receive a daily
    # bar beside it. A day without one - the recorder was off, or the market
    # was open before this capture existed - is the case the backfill fills.
    # This includes the days after the last intraday capture, which is how a
    # chart of 3 Nov can still show the exchange's own 4-6 Nov daily rows and
    # cannot look three days stale.
    seen_days = {stamp[:10] for stamp in seen}
    history = getattr(source, "history", None)
    if not callable(history):
        return []  # pragma: no cover - a source without history is unusable
    try:
        daily = list(history(symbol, "1D", limit=wanted))
    except Exception as exc:  # noqa: BLE001 - a failed backfill is an absence
        return [
            f"the daily history behind the oldest intraday session could not "
            f"be read ({type(exc).__name__}: {exc}), so the chart carries "
            f"the intraday sessions only"]
    added = 0
    earliest = ""
    latest = ""
    for bar in daily:
        # The store answers oldest first, but the caller's order is not part
        # of the contract: skip a day the span already holds instead of
        # breaking, so an unordered feed cannot silently drop older years.
        day_text = bar.t[:10]
        if day_text in seen_days:
            continue
        if bar.t in seen:
            continue
        # The row is real stored history, but its grain is a whole session.
        # Mark it so the chart never draws it as one interval of this rung.
        seen[bar.t] = replace(bar, daily=True)
        seen_days.add(day_text)
        added += 1
        if not earliest or day_text < earliest:
            earliest = day_text
        if not latest or day_text > latest:
            latest = day_text
    if added == 0 or not earliest:
        return []
    return [
        f"the daily backfill added {added} daily-grain bar(s) where the "
        f"tape holds no intraday session, from {earliest} to {latest}, from "
        f"the same feed a 1D chart reads; a candle in that stretch covers a "
        f"whole Karachi day, not {spec_of(resolution)}",
    ]


#: A one-sentence grain reminder per rung, so the note above does not need to
#: import the ladder's labels.
def spec_of(resolution: str) -> str:
    return ladder.spec_for(resolution).label


def _cap_merged_bars(seen: dict[str, Bar], limit: int,
                     backfill: int) -> list[Bar]:
    """Keep the requested intraday window and daily context independently.

    A merged payload has two grains. Applying ``limit`` to their combined
    timestamp order lets a busy intraday rung evict the decade of daily rows
    that was explicitly requested as backfill.
    """
    intraday = sorted((bar for bar in seen.values() if not bar.daily),
                      key=lambda bar: bar.t)
    daily = sorted((bar for bar in seen.values() if bar.daily),
                   key=lambda bar: bar.t)
    if limit > 0:
        intraday = intraday[-limit:]
    if backfill > 0:
        daily = daily[-min(backfill, DAILY_BACKFILL_CAP):]
    else:
        daily = []
    return sorted([*intraday, *daily], key=lambda bar: bar.t)


def _daily_only_payload(source: BarSource, symbol: str, resolution: str, *,
                        limit: int, backfill: int,
                        context) -> ChartPayload:
    """A coarse rung with no stored intraday session to merge at all.

    This is the weekend and first-run case: nothing has ever been recorded for
    this source, so there is no session list to merge and the rung used to
    answer with an empty frame and no explanation. The daily store still holds
    real sessions, so they are served as daily-grain context and the payload
    says exactly what they are. Each bar is flagged ``daily``: the browser
    dates it and leaves its whole-session volume out of the intraday strip.
    """
    # Only a caller that asked for daily context gets it. The web app draws an
    # intraday rung at its own grain, and a decade of daily candles on a
    # one-hour chart is a chart where the same candle means a day in one
    # stretch and an hour in another. With no request there is no backfill,
    # and the rung says plainly that it has nothing of its own to draw.
    depth = min(int(backfill or 0), DAILY_BACKFILL_CAP)
    history = getattr(source, "history", None)
    if depth <= 0 or not callable(history):
        return _empty_capture_payload(source, symbol, resolution,
                                      context=context)
    try:
        daily = [replace(bar, daily=True)
                 for bar in history(symbol, "1D", limit=depth)]
    except Exception as exc:  # noqa: BLE001 - an unreadable store is an absence
        raise ContractError(
            f"the session store holds no day to merge and the daily history "
            f"could not be read ({type(exc).__name__})") from exc
    bars = sorted(daily, key=lambda bar: bar.t)
    if limit > 0 and len(bars) > limit:
        bars = bars[-limit:]
    if not bars:
        raise ContractError("the session store holds no day to merge")
    first, last = bars[0].t[:10], bars[-1].t[:10]
    info = getattr(source, "source_info", None)
    day = date.fromisoformat(last)
    source_info = (info(symbol, day=day) if callable(info)
                   else source.capabilities().source)
    note = ("No intraday session is stored for this chart, so it carries the "
            "daily store's rows as daily-grain context.")
    return ChartPayload(
        symbol=symbol, resolution=resolution, source=source_info,
        market=context, as_of=context.as_of, bars=bars, gaps=[],
        notes=[
            f"no intraday session is stored, so this chart carries "
            f"{len(bars)} daily-grain bar(s) from {first} to {last}; a candle "
            f"in that stretch covers a whole Karachi session, not "
            f"{spec_of(resolution)}, and its volume belongs to that session",
        ],
        session=ChartSession(
            day=last, current=False, archived=False, source="",
            capture=None, built_at="", volume_available=False,
            note=note))


def _empty_capture_payload(source: BarSource, symbol: str, resolution: str,
                           *, context) -> ChartPayload:
    """A rung with no captured session yet: an empty frame that says why.

    The recorder banks a session from the minute it connects, so a rung with
    no bars here has simply never had a session of its own to fold: a first
    run, a holiday, or a recorder that was not running while the market was
    open. An empty series with that sentence is the honest answer. Lending it
    the daily store instead would draw whole-day candles as if they were this
    rung's own bars, which is the chart the owner read as wrong.
    """
    day = str(context.as_of or "")[:10]
    info = getattr(source, "source_info", None)
    source_info = source.capabilities().source
    if callable(info):
        try:
            source_info = info(symbol, day=date.fromisoformat(day))
        except (TypeError, ValueError):  # noqa: BLE001 - labelling is a nicety
            source_info = source.capabilities().source
    return ChartPayload(
        symbol=symbol, resolution=resolution, source=source_info,
        market=context, as_of=context.as_of, bars=[], gaps=[],
        notes=[
            f"no captured intraday session is stored for {symbol} yet, so "
            f"this chart holds no {spec_of(resolution)} bar to draw; the "
            f"recorder banks a session from the minute it connects, and this "
            f"rung draws only its own grain rather than whole-day candles",
        ],
        session=ChartSession(day=day, current=False, archived=False,
                             source="", capture=None, built_at="",
                             volume_available=False,
                             note="No captured session is stored for this "
                                  "rung."))


def _with_deep_history(payload: ChartPayload, source: BarSource, symbol: str,
                       resolution: str, limit: int) -> ChartPayload:
    """Put the years behind the archive under a merged intraday chart.

    The archive holds months of minutes; the deep store holds years of coarse
    bars. They are joined here, oldest first, and never overlap: the deep
    series stops on the day before the archive's first bar, because the
    source drops anything at or after it. Each stretch keeps its own grain and
    the note says which one is which; a source with no deep rung adds nothing.
    """
    ask = getattr(source, "deep_history", None)
    if not callable(ask) or not payload.bars:
        return payload
    try:
        before = date.fromisoformat(payload.bars[0].t[:10])
    except ValueError:
        return payload
    try:
        deeper = ask(symbol, resolution, before=before, limit=limit)
    except Exception:  # noqa: BLE001 - a missing store is an absence
        return payload
    older = [bar for bar in (deeper or []) if bar.t < payload.bars[0].t]
    if not older:
        return payload
    combined = [*older, *payload.bars]
    if limit > 0 and len(combined) > limit:
        combined = combined[-limit:]
    note = (f"{len(older)} older {spec_of(resolution)} bar(s) come from the "
            f"deep history store, {older[0].t[:10]} to {older[-1].t[:10]}, at "
            f"this rung's own grain from the chart datafeed")
    return replace(payload, bars=combined, notes=[*payload.notes, note])


def _stamp_session_closes(payload: ChartPayload, source: BarSource,
                          symbol: str) -> ChartPayload:
    """End every finished session on the exchange's own closing price.

    A captured intraday series stops short of the day's last print: the tape's
    final minute is 15:29 (16:29 on a Friday), the archive folds what it saw,
    and the deep history's vendor series ends a bucket or two before the bell.
    The closing auction print therefore never reaches an intraday rung, and a
    1h candle's close could differ from the 1D candle of the same day by
    anything the auction moved.

    The exchange's daily row is the day's authoritative OHLC: it carries the
    opening and closing auctions and every print between them, and it is what
    a 1D/1W/1M chart already draws. So the last intraday candle of each
    finished session takes that row's close, and widens its own range just
    enough to contain it. No other price moves, no candle is added, and a
    session still forming keeps the live tape's price: a day whose row does
    not exist yet is untouched.

    Only intraday rungs need this. A calendar rung reads the daily row itself,
    and sub-minute rungs are built from the capture's ticks, whose grain is
    finer than a daily row can describe; both are left exactly as they were.
    """
    spec = ladder.spec_for(payload.resolution)
    if spec.calendar or spec.subminute or not payload.bars:
        return payload
    store = getattr(source, "eod", None)
    if store is None or not callable(getattr(store, "bar", None)):
        return payload
    # The day's own last candle, and the days that carry a daily-grain row:
    # such a row is already the session's official bar, so it needs no stamp.
    last: dict[str, int] = {}
    daily_days: set[str] = set()
    for index, bar in enumerate(payload.bars):
        if bar.daily:
            daily_days.add(bar.t[:10])
            continue
        last[bar.t[:10]] = index
    forming = payload.session.day if payload.session.current else ""
    bars = list(payload.bars)
    changed = 0
    for day, index in last.items():
        if day in daily_days or day == forming:
            continue
        try:
            official = store.bar(date.fromisoformat(day), symbol)
        except (OSError, ValueError):
            continue
        if official is None:
            continue
        bar = bars[index]
        if abs(bar.c - official.c) < 1e-9:
            continue
        bars[index] = replace(bar, c=official.c, h=max(bar.h, official.c),
                              l=min(bar.l, official.c))
        changed += 1
    if changed == 0:
        return payload
    note = (f"{changed} finished session(s) end on the exchange's own daily "
            f"close, stamped on each session's last candle: the captured "
            f"series stops short of the closing print")
    return replace(payload, bars=bars, notes=[*payload.notes, note])


def build_payload(store: BarStore, source: BarSource, symbol: str,
                  resolution: str, *, limit: int = 1500,
                  moment: datetime | None = None,
                  day: date | str | None = None, days: int = 0,
                  backfill: int = 0, fill: str = "") -> ChartPayload:
    """The chart's payload, with each finished session closed properly.

    The frame itself is built by ``_build_payload``; this is the one seam
    every rung passes through, so the closing-price stamp cannot be forgotten
    by a branch that returns its own payload. See ``_stamp_session_closes``
    for why an intraday rung needs it at all.
    """
    payload = _build_payload(store, source, symbol, resolution, limit=limit,
                             moment=moment, day=day, days=days,
                             backfill=backfill, fill=fill)
    return _stamp_session_closes(payload, source, symbol)


def _merged_days_payload(store: BarStore, source: BarSource, symbol: str,
                         resolution: str, *, limit: int, context,
                         moment: datetime | None, today: date,
                         days: int, backfill: int = 0,
                         fill: str = "") -> ChartPayload:
    """The newest ``days`` sessions, concatenated into one contiguous chart.

    This is the TradingView habit the owner asked for: an intraday chart that
    keeps more of the market's history than one session. The sessions are the
    source's own list, newest first, so the merge can only ever read sessions
    that exist; each one is read through the same per-session path a named-day
    chart uses, so an archived day contributes exactly the bars and gaps it
    would alone.

    Sessions are packed, not stretched: the hours between one session's close
    and the next open are drawn as a session break, not as elapsed time on a
    clock axis. The payload says so, because a reader who expects 24 hours of
    market deserves to know why Sunday night is missing from the screen.
    """
    lister = getattr(source, "sessions", None)
    if not callable(lister):
        raise ContractError(
            f"source {getattr(source, 'name', source)} serves the running "
            f"session only; it keeps no store to merge several from")
    try:
        rows = lister() or []
    except Exception as exc:  # noqa: BLE001 - a listing failure is a 502 door
        raise ContractError(
            f"the session store could not be listed: {type(exc).__name__}") from exc
    wanted_days = [str(row.get("day", "")) for row in rows]
    wanted_days = [day for day in wanted_days if day][:max(1, int(days))]
    if not wanted_days:
        # Nothing has been recorded yet: serve the daily store rather than an
        # empty frame that says nothing about why it is empty.
        return _daily_only_payload(source, symbol, resolution, limit=limit,
                                   backfill=backfill, context=context)
    payloads: list[ChartPayload] = []
    for name in wanted_days:
        try:
            payloads.append(_session_payload(
                source, symbol, resolution, day=name, limit=0,
                context=context, moment=moment, fill=fill))
        except ContractError:
            raise
        except Exception as exc:  # noqa: BLE001 - one session may not undo all
            payloads.append(ChartPayload(
                symbol=symbol, resolution=resolution,
                source=source.capabilities().source, market=context,
                as_of=context.as_of, bars=[], gaps=[],
                notes=[f"session {name} could not be read ({type(exc).__name__}), "
                       f"so it is absent from this chart rather than invented"],
                session=ChartSession(day=name, current=False, archived=False,
                                     note="session unread")))
    payloads.reverse()  # oldest first
    bars: list[Bar] = []
    seen: dict[str, Bar] = {}
    held = 0
    held_payloads: list[ChartPayload] = []
    empty_days: list[str] = []
    for payload in payloads:
        if not payload.bars:
            empty_days.append(payload.session.day)
            continue
        held += 1
        held_payloads.append(payload)
        for bar in payload.bars:
            seen[bar.t] = bar
    daily_notes: list[str] = []
    if backfill > 0 and payloads:
        # The decade store is the only history behind the intraday capture.
        # It is added as daily-grain bars, never silently relabelled as the
        # chart's own rung; _daily_backfill adds the grain note that keeps
        # that distinction visible in the payload.
        daily_notes.extend(
            _daily_backfill(source, symbol, backfill, seen, resolution))
    # The API limit belongs to the requested intraday grain. Daily context is
    # separately bounded by backfill so recent fine-grain bars cannot silently
    # push older EOD history out of the response.
    bars = _cap_merged_bars(seen, limit, backfill)
    gaps: list = []
    for payload in payloads:
        gaps.extend(payload.gaps)
    gaps.sort(key=lambda gap: gap.start)
    filled = sum(1 for bar in bars if bar.synthetic)
    notes: list[str] = []
    if filled:
        notes.append(_fill_note(filled, resolution))
    if held:
        notes.append(
            f"merged {held} session(s) with bars for {symbol} of "
            f"{len(wanted_days)} session(s) requested, from "
            f"{held_payloads[0].session.day} to "
            f"{held_payloads[-1].session.day}")
    notes.extend(daily_notes)
    if empty_days:
        notes.append(
            f"{len(empty_days)} of these session(s) held no bar for {symbol} "
            f"(holiday or no trades), which is an absence, not a flat zero")
    notes.append(
        "sessions are packed edge to edge: the hours between one session's "
        "close and the next open are a session break on the chart, not "
        "elapsed time")
    if backfill <= 0:
        notes.append(
            "this intraday chart contains captured intraday bars only; older "
            "EOD history is available on the 1D chart and is not reconstructed "
            "as intraday candles")
    # The newest requested date may be a weekend, a holiday, or a session
    # where this symbol did not trade. Status and provenance must name the
    # latest session that actually contributed candles, not that empty tail.
    newest = held_payloads[-1] if held_payloads else payloads[-1]
    if held_payloads:
        notes.append(
            f"the newest candle is the {newest.session.day} session's latest "
            "bar" + (", still forming" if newest.session.current
                     else ", finished"))
    else:
        notes.insert(
            0, f"no bar exists for {symbol} in any of the {len(wanted_days)} "
               f"session(s) read, which is not a price of zero")
    session_day = newest.session.day if held_payloads else wanted_days[0]
    info = getattr(source, "source_info", None)
    source_info = (info(symbol, day=session_day) if callable(info)
                   else source.capabilities().source)
    return ChartPayload(
        symbol=symbol, resolution=resolution, source=source_info,
        market=context, as_of=context.as_of, bars=bars, gaps=gaps,
        notes=notes,
        session=ChartSession(
            day=session_day,
            current=newest.session.current,
            archived=bool(newest.session.archived),
            source=newest.session.source, capture=newest.session.capture,
            built_at=newest.session.built_at,
            volume_available=any(bar.v > 0 for bar in bars),
            note=(f"merged chart over {len(wanted_days)} session(s); newest "
                  f"session {newest.session.day}. {newest.session.note}")))


def _session_payload(source: BarSource, symbol: str, resolution: str, *,
                     day: str, limit: int, context, moment: datetime | None,
                     fill: str = "") -> ChartPayload:
    """One named session, read from the source's own store for that day."""
    day_date = date.fromisoformat(day)
    spec = ladder.spec_for(resolution)
    bars = list(source.history(symbol, resolution, limit=limit or 1500,
                               day=day_date))
    expected = _expected_for(day_date, resolution)
    # Law above: a finished session expects the whole day; the session still
    # running expects only the minutes that have elapsed, because the hours
    # ahead of the clock have not had their chance to print yet, and calling
    # them missing would accuse the tape of a crime it has not had the time
    # to commit.
    now = sessions.law.as_karachi(moment)
    forming = _is_forming_day(day_date, moment)
    if forming:
        expected = [bucket for bucket in expected
                    if _stamp(bucket) <= _stamp(now)]
    filled = 0
    if fill == "flat":
        bars, filled = fill_flat_bars(bars, expected, resolution)
    step = _gap_step(resolution)
    gap_floor = max(GAP_FLOOR_MINUTES, step)
    gaps = ([gap for gap in BarStore.gaps(bars, expected, step_minutes=step)
             if gap.minutes >= gap_floor] if bars and expected else [])
    notes = list(_source_notes(source, symbol, day=day_date))
    build_note = _build_note(resolution)
    if build_note:
        notes.append(build_note)
    fill_note = _fill_note(filled, resolution, forming=forming)
    if fill_note:
        notes.append(fill_note)
    if bars:
        if expected:
            first = bars[0].t
            window = [bucket for bucket in expected if _stamp(bucket) >= first]
            late_start = len(expected) - len(window)
            tail = ("in a session still forming" if forming
                    else "in a finished session")
            notes.append(f"{len(bars)} bar(s) held against {len(expected)} "
                         f"expected {spec.label} bucket(s) {tail}")
            if late_start and not spec.calendar:
                notes.append(
                    f"this series starts at {bars[0].t[11:16]} Karachi, "
                    f"{late_start} bucket(s) after the session opened; the "
                    f"earlier buckets are not in it")
        elif spec.calendar:
            notes.append(f"{len(bars)} {spec.label} bar(s) folded from the "
                         f"sessions this service holds for {symbol}")
        else:
            notes.append(f"{len(bars)} {spec.label} bar(s) built from the "
                         f"capture's own tick rows; missing seconds are absent "
                         f"ticks, not a measured session gap")
    else:
        if spec.subminute:
            notes.append(
                f"no {spec.label} bars exist for {symbol} on {day}: the "
                f"durable archive keeps minute bars, and second bars can only "
                f"be built while that session's capture file is on disk")
        elif spec.calendar:
            notes.append(
                f"no {spec.label} bar exists for {symbol} in the sessions "
                f"this service holds, which is not the same as a price of "
                f"zero")
        else:
            notes.append(
                f"no {resolution} bar exists for {symbol} on {day}: the "
                f"session is stored and this symbol printed nothing in it, "
                f"which is not the same as a price of zero")
    summary = getattr(source, "archive_summary", lambda _day: None)(day)
    capture = None
    built_at = ""
    volume_available = any(bar.v > 0 for bar in bars)
    if summary is not None:
        capture = summary.capture
        built_at = summary.built_at
        volume_available = volume_available or summary.volume_available
    info = getattr(source, "source_info", None)
    source_info = (info(symbol, day=day_date) if callable(info)
                   else source.capabilities().source)
    archived = _served_from_archive(source, symbol, day_date)
    current = forming
    # The recording behind this series is named either by the archive's own
    # manifest (a stored session) or by the source's live capture (a session
    # read from the file the recorder is still writing).
    file_name = (capture or {}).get("name", "") or _live_source_name(source)
    if archived:
        note = (f"This is the archived {day} session, so nothing in it is a "
                f"live price.")
    elif current:
        note = (f"This is today's {day} session read from its recording file"
                + (f" ({file_name})" if file_name else "")
                + ", so the newest candle may still be forming.")
    else:
        note = (f"This is the finished {day} session, read from its recording "
                f"file" + (f" ({file_name})" if file_name else "")
                + ", so nothing in it is a live price.")
    return ChartPayload(
        symbol=symbol, resolution=resolution, source=source_info,
        market=context, as_of=context.as_of, bars=bars, gaps=gaps, notes=notes,
        session=ChartSession(
            day=day, current=current, archived=archived,
            source=file_name, capture=capture,
            built_at=built_at, volume_available=volume_available,
            note=note))


def _source_notes(source: BarSource, symbol: str, *, day=None) -> list[str]:
    """The source's own caveats for a symbol, when it can report them."""
    if day is None:
        reporter = getattr(source, "notes", None)
        if not callable(reporter):
            return []
        try:
            return list(reporter(symbol))
        except TypeError:
            return []
    reporter = getattr(source, "notes", None)
    if not callable(reporter):
        return []
    try:
        return list(reporter(symbol, day=day))
    except TypeError:
        try:
            return list(reporter(symbol))
        except Exception:  # noqa: BLE001
            return []
    except Exception:  # noqa: BLE001
        return []


def _live_multi_payload(store: BarStore, source: BarSource, symbol: str,
                        resolution: str, *, limit: int, context,
                        moment: datetime | None, today: date,
                        fill: str = "") -> ChartPayload:
    """A live payload for any rung other than the store's own minute grain.

    The store only ever holds the tape's minute bars. Everything else is asked
    of the source, which folds minutes (or builds seconds from ticks) for the
    session the clock calls today. A source that cannot answer produces an
    empty series with the source's own sentence, never an invented candle.
    """
    spec = ladder.spec_for(resolution)
    bars: list[Bar] = []
    failure = ""
    fallback_day: str | None = None
    history = getattr(source, "history", None)
    if not callable(history):
        failure = (f"source {getattr(source, 'name', source)} cannot serve "
                   f"{spec.label} bars")
    else:
        try:
            bars = list(history(symbol, resolution,
                                limit=limit or 1500))
        except UpstreamError as exc:
            failure = exc.detail
        except Exception as exc:  # noqa: BLE001 - named, never silent
            failure = f"{type(exc).__name__}: {exc}"
        if not bars:
            # The 24/7 rule applies to every rung, not just minutes. A live
            # 5-minute chart at 02:00 would otherwise be an empty frame while
            # the archive holds the whole previous session.
            fallback = newest_archived_day(source, symbol, before=today)
            if fallback:
                try:
                    rows = list(history(symbol, resolution,
                                        limit=limit or 1500,
                                        day=date.fromisoformat(fallback)))
                except Exception:  # noqa: BLE001 - reported below
                    rows = []
                if rows:
                    bars = rows
                    fallback_day = fallback
                    failure = ""
    if limit > 0 and len(bars) > limit:
        bars = bars[-limit:]

    notes = list(_source_notes(source, symbol,
                               day=(date.fromisoformat(fallback_day)
                                    if fallback_day else None)))
    build_note = _build_note(resolution)
    if build_note:
        notes.append(build_note)
    if fallback_day:
        notes.insert(
            0, f"today ({today.isoformat()}) has no bar for {symbol} yet, so "
               f"this is the newest stored session, {fallback_day}; the "
               f"newest candle is that session's last price, not a live one")
    if failure:
        notes.insert(0, failure)
    if bars:
        notes.append(f"{len(bars)} {spec.label} bar(s) on this chart")
        if spec.id == "1D":
            notes.append(
                f"these daily bars end at the {bars[-1].t[:10]} session; a "
                f"daily chart is built from every session this service holds")
            if bars[-1].t[:10] != context.as_of[:10]:
                notes.append(
                    f"these bars end on the {bars[-1].t[:10]} session, not "
                    f"today: the newest candle is that session's close, not "
                    f"a live price")
            hole = _calendar_hole(bars)
            if hole is not None:
                notes.append(
                    f"the stored daily history jumps from {hole[0]} to "
                    f"{hole[1]} ({hole[2]} weekday sessions with no stored "
                    f"data), so that stretch is missing history, not a "
                    f"price move")
        elif spec.calendar:
            # A week or month bar is stamped where its group opens, at the
            # first session in it. Comparing that stamp with today would call
            # a bar that does hold today's price stale, and print a date the
            # series never ended on.
            notes.append(
                f"each {spec.label} bar is stamped at the first session in "
                f"its {'week' if spec.id == '1W' else 'month'}, so the newest "
                f"bar's stamp is where that period opens, not where the "
                f"series ends")
    else:
        notes.append(
            f"no {spec.label} bar exists for {symbol} yet: nothing has been "
            f"ingested at this resolution, which is not the same as a price "
            f"of zero")

    expected: list[datetime] = []
    gap_day = date.fromisoformat(fallback_day) if fallback_day else today
    if not spec.calendar and not spec.subminute:
        expected = [bucket for bucket in
                    ladder.expected_bucket_starts(gap_day, resolution)
                    if fallback_day is not None
                    or bucket <= sessions.law.as_karachi(moment)]
    filled = 0
    if fill == "flat":
        bars, filled = fill_flat_bars(bars, expected, resolution)
        if filled:
            notes.append(_fill_note(filled, resolution,
                                    forming=fallback_day is None))
    gaps = []
    if bars and expected and bars[-1].t[:10] == gap_day.isoformat():
        first = bars[0].t
        window = [bucket for bucket in expected if _stamp(bucket) >= first]
        step = _gap_step(resolution)
        gaps = [gap for gap in
                BarStore.gaps(bars, window, step_minutes=step)
                if gap.minutes >= max(GAP_FLOOR_MINUTES, step)]
    delayed = source.capabilities().source.delay_seconds
    if delayed:
        notes.append(
            f"this source publishes with a delay of about "
            f"{delayed // 60} minute(s), so the newest bar is not the "
            f"newest trade")

    session_day = bars[-1].t[:10] if bars else (fallback_day or
                                                today.isoformat())
    info = getattr(source, "source_info", None)
    day_date = date.fromisoformat(session_day)
    source_info = (info(symbol, day=day_date) if callable(info)
                   else source.capabilities().source)
    archived = (fallback_day is not None
                or _served_from_archive(source, symbol, day_date))
    volume_available = any(bar.v > 0 for bar in bars)
    note = ""
    if fallback_day:
        note = (f"Fallback to the newest stored session ({fallback_day}) "
                f"because {today.isoformat()} holds no bar for {symbol}.")
    elif archived:
        note = (f"This is the archived {session_day} session, so nothing "
                f"in it is a live price.")
    return ChartPayload(
        symbol=symbol, resolution=spec.id, source=source_info,
        market=context, as_of=context.as_of, bars=bars, gaps=gaps,
        notes=notes,
        session=ChartSession(
            day=session_day,
            current=_is_forming_day(date.fromisoformat(session_day), moment),
            archived=archived, source=_live_source_name(source),
            note=note,
            volume_available=volume_available))


def _build_payload(store: BarStore, source: BarSource, symbol: str,
                   resolution: str, *, limit: int = 1500,
                   moment: datetime | None = None,
                   day: date | str | None = None, days: int = 0,
                   backfill: int = 0, fill: str = "") -> ChartPayload:
    """One symbol's chart payload, ready for the wire.

    ``limit`` keeps a long session from shipping thousands of bars to a screen
    that can show a few hundred candles: the tail is the part a live chart
    reads, and the full series is on disk (live series in the store, finished
    sessions in the archive).

    ``moment`` is the session moment the payload describes, for the market
    context and the expected minutes the gaps are measured against. The
    default is the Karachi now, which is what a live service wants; a caller
    rendering a series that was ingested for another moment (a fixed replay
    clock, the offline demo) passes its own clock so the bars and the context
    describe the same session instead of two different days.

    ``day`` asks for one specific session by name. Without it, the payload
    describes the session the clock calls today, and falls back to the newest
    archived session that holds this symbol when today has nothing to show.

    ``days`` bigger than one (and no ``day`` named) asks for the newest
    sessions merged into one contiguous intraday chart. A calendar rung
    ignores it: its whole point is that the bars already span the sessions.

    ``backfill`` funds a merged intraday chart's own past: the tape only began
    recording intraday sessions in late 2026, but the store holds a decade of
    daily rows for every scrip, so a rung coarse enough to read them (ten
    minutes and up) extends its merged span with daily-grain bars behind the
    newest sessions. The chart says which stretch is which grain, because a
    reader who opens a one-hour chart on 2019 deserves to know what a candle
    there actually covers.
    """
    symbol = symbol.strip().upper()
    try:
        canonical = ladder.normalise(resolution)
    except ValueError as exc:
        raise ContractError(str(exc)) from exc
    resolution = canonical
    fill = normalise_fill(fill)
    context = sessions.market_context(moment)
    today = _current_session(moment)
    wanted = day.isoformat() if isinstance(day, date) else (
        str(day).strip() if day else None)
    if wanted:
        # A caller that names a session gets that session, including today: a
        # chart that says "2026-10-16" must show 2026-10-16 rather than
        # whichever series the live store happens to hold. Only a source with
        # a session store can answer, so anything else is the caller's 400.
        if not callable(getattr(source, "sessions", None)):
            raise ContractError(
                f"source {getattr(source, 'name', source)} serves the running "
                f"session only; it keeps no store to read {wanted} from")
        return _session_payload(source, symbol, resolution, day=wanted,
                                limit=limit, context=context, moment=moment,
                                fill=fill)

    spec = ladder.spec_for(resolution)
    if days > 1 and not spec.calendar:
        merged = _merged_days_payload(store, source, symbol, resolution,
                                      limit=limit, context=context,
                                      moment=moment, today=today, days=days,
                                      backfill=backfill, fill=fill)
        return _with_deep_history(merged, source, symbol, resolution, limit)

    if resolution != "1m":
        return _live_multi_payload(store, source, symbol, resolution,
                                   limit=limit, context=context,
                                   moment=moment, today=today, fill=fill)

    series = store.series(symbol, resolution)
    bars = list(series.bars) if series else []
    if limit > 0 and len(bars) > limit:
        bars = bars[-limit:]

    if not bars:
        # Nothing has been ingested for today. Before showing an empty frame,
        # ask whether a finished session holds this symbol: a chart service
        # that only works during exchange hours is a chart service that is
        # useless when the owner actually has time to look at it.
        fallback = newest_archived_day(source, symbol, before=today)
        if fallback:
            payload = _session_payload(source, symbol, resolution,
                                       day=fallback, limit=limit,
                                       context=context, moment=moment,
                                       fill=fill)
            payload.notes.insert(
                0, f"today ({today.isoformat()}) has no bar for {symbol} yet, "
                   f"so this is the newest stored session, "
                   f"{fallback}; the newest candle is that session's last "
                   f"price, not a live one")
            payload.session = ChartSession(
                day=payload.session.day, current=False, archived=True,
                source=payload.session.source, capture=payload.session.capture,
                built_at=payload.session.built_at,
                volume_available=payload.session.volume_available,
                note=f"Fallback to the newest stored session ({fallback}) "
                     f"because {today.isoformat()} holds no bar for {symbol}.")
            return payload

    expected = sessions.expected_minutes(moment)
    # A series that begins mid-session is not a series with a morning long
    # gap: it is a series that begins mid-session. Gaps are only counted from
    # the first bar onward, and the late start gets its own sentence instead,
    # because the two are different facts about the day.
    window = expected
    late_start = 0
    if bars:
        first = bars[0].t
        window = [moment for moment in expected if _stamp(moment) >= first]
        late_start = len(expected) - len(window)
    # Gaps are only meaningful against bars that exist: with nothing at all
    # there is no series to be missing minutes from, and a list of 300
    # "gaps" would bury the one sentence that actually explains the chart.
    gaps = ([gap for gap in BarStore.gaps(bars, window)
             if gap.minutes >= GAP_FLOOR_MINUTES] if bars else [])
    if series is None:
        notes = [f"no {resolution} series exists yet for {symbol}: nothing "
                 f"has been ingested, which is not the same as a price of "
                 f"zero"]
    else:
        notes = series_notes(series, expected_minutes=len(expected),
                             bars=len(bars))
        if not bars and context.trading_day:
            notes.append(
                f"{symbol} is a known symbol but the source has published "
                f"no bar for it this session yet; it will appear when it "
                f"prints rather than being drawn as zero")
        if late_start:
            notes.append(
                f"this series starts at {bars[0].t[11:16]} Karachi, "
                f"{late_start} session minute(s) after the session opened; "
                f"the earlier minutes are not in it")
        # A series can belong to another day than the market context: at
        # 09:00 the tape is still yesterday's, and the offline replay
        # deliberately serves the last session rather than an empty frame.
        # Without this sentence a reader would take that day's close for
        # today's price, which is precisely the mistake the notes exist to
        # prevent.
        if bars and bars[-1].t[:10] != context.as_of[:10]:
            notes.append(
                f"these bars are the {bars[-1].t[:10]} session, and today "
                f"has no bar in this series yet: the newest candle is that "
                f"day's close, not today's price")
        delayed = source.capabilities().source.delay_seconds
        if delayed:
            notes.append(
                f"this source publishes with a delay of about "
                f"{delayed // 60} minute(s), so the newest bar is not the "
                f"newest trade")
    session_day = (bars[-1].t[:10] if bars else
                   (series.updated_at[:10] if series and series.updated_at
                    else today.isoformat()))
    return ChartPayload(symbol=symbol, resolution=resolution,
                        source=(series.source if series else
                                source.capabilities().source),
                        market=context, as_of=context.as_of, bars=bars,
                        gaps=gaps, notes=notes,
                        session=ChartSession(
                            day=session_day,
                            current=_is_forming_day(
                                date.fromisoformat(session_day), moment),
                            archived=False, source=_live_source_name(source),
                            note="",
                            volume_available=any(bar.v > 0 for bar in bars)))


def build_many(store: BarStore, source: BarSource, symbols: list[str],
               resolution: str, *, limit: int = 1500,
               moment: datetime | None = None) -> dict[str, dict]:
    """Payloads for several symbols, keyed by symbol."""
    return {symbol: build_payload(store, source, symbol, resolution,
                                  limit=limit, moment=moment).as_dict()
            for symbol in islice(symbols, 0, 200)}
