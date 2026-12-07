"""The exchange's own intraday print series, turned into one-minute bars.

The data portal keeps intraday prints for the **current session only**:
``/timeseries/int/SYMBOL`` answers every print of the day so far as
``[epoch_seconds, price, volume]``, oldest last. The route answers 404 unless
the page's signed ``X-Req-Id`` header travels with it, which is the same key
``charts.eod`` already reads off a company page.

Measured on 23 November 2026, 12:35 Asia/Karachi, against the recorder's own
running volume counter for the same window: PRL 1,499 prints from the 09:30
opening price, summing to 1,852,827 shares while the broker tape's counter
stood at 2,001,770 five minutes later; KEL 364 prints summing to 3,844,771
against 3,850,614. The series is the venue's own prints, not a sample: the
count is whatever the scrip actually printed that day. It resets at the next
open, so there is no historical intraday source on this venue and a session
is complete only when this module swept it while it was the current session.

Two uses, both the exchange's own data and never an estimate:

* **Fill minutes a recording missed.** A recorder started late, a feed
  reconnect, or a symbol the tape never printed: one print series, one
  request per symbol on demand (see ``TapeSource._minute_history``).
* **Sweep a whole session into the durable archive** after the close, so
  every later 1m/5m/15m/30m/1h/4h chart of that day opens at the exchange's
  own opening price instead of the recorder's first row.

The opening auction is printed at 09:30, before the continuous band opens at
09:32. Its price is the day's open, so those prints are bucketed into the
session's first minute rather than dropped as "outside the session".

Usage::

    python -m charts.psx_intraday show PRL
    python -m charts.psx_intraday sweep            # today, every KMIALL scrip
    python -m charts.psx_intraday sweep --limit 20
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
import time
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from charts import fetch  # noqa: E402
from charts.archive import DEFAULT_ARCHIVE_DIR, SessionArchive  # noqa: E402
from charts.contract import Bar  # noqa: E402
from charts.eod import request_key  # noqa: E402
from charts.ratelimit import (  # noqa: E402
    CircuitBreaker, TokenBucket, UpstreamError, retry_call,
)
from charts.resolutions import bucket_start  # noqa: E402
from src.data import sessions as law  # noqa: E402

KARACHI = timezone(timedelta(hours=5), name="Asia/Karachi")

PRINTS_URL = "https://dps.psx.com.pk/timeseries/int/{symbol}"
COMPANY_URL = "https://dps.psx.com.pk/company/{symbol}"

#: The archive names the source of every day it stores.
SOURCE = ("the exchange's own intraday print series "
          "(dps.psx.com.pk/timeseries/int), current session only")

#: Half a request a second: a whole KMIALL session is 313 scrips, and the
#: portal's own memo asks for politeness. A single chart fill costs one call.
BUCKET = TokenBucket(rate_per_second=0.5, burst=2)
BREAKER = CircuitBreaker(fail_threshold=4, reset_after_seconds=60.0)

_PRINTS = threading.Lock()
_SESSION = None


def _http() -> fetch.Session:
    """One standard-library reader for the process, so the pool is reused."""
    global _SESSION
    with _PRINTS:
        if _SESSION is None:
            _SESSION = fetch.Session(headers={
                "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                               "AppleWebKit/537.36 (KHTML, like Gecko) "
                               "Chrome/124.0 Safari/537.36"),
            })
        return _SESSION


def _signed_key(http) -> str:
    """The portal's signed request key, read as one upstream read.

    The company page is a source like any other: when it cannot be reached
    that is a connection failure the caller retries and reports, not an
    ``OSError`` escaping the chart as a server error.
    """
    try:
        return request_key(http)
    except fetch.Transport as exc:
        raise UpstreamError(
            UpstreamError.CONNECTION,
            f"the portal company page did not answer ({exc})") from exc


def _number(value) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number and abs(number) != float("inf") else None


def _moment(value) -> datetime | None:
    """An epoch stamp from the wire as a Karachi moment, or None."""
    try:
        stamp = float(value)
    except (TypeError, ValueError):
        return None
    if stamp > 1_000_000_000_000:      # milliseconds, should the wire change
        stamp /= 1000.0
    if not 946684800 <= stamp <= 4102444800:   # 2000 .. 2100
        return None
    return datetime.fromtimestamp(stamp, KARACHI)


def fetch_prints(symbol: str, *, key: str | None = None,
                 ) -> tuple[str, list[dict]]:
    """Every print the exchange holds for this session, oldest first.

    Returns ``(key_used, prints)``; a print is ``{"t": datetime, "price":
    float, "volume": float}``. A 404 is retried once with a freshly read
    signed key, because that key is the one credential that can expire
    silently. Anything that is not JSON with a ``data`` list is refused as a
    shape change rather than parsed by position.
    """
    wanted = symbol.strip().upper()
    if not wanted:
        raise UpstreamError(UpstreamError.EMPTY_ACK, "no symbol asked for")
    http = _http()
    if key is None:
        key = _signed_key(http)
    url = PRINTS_URL.format(symbol=wanted)
    headers = {
        "X-Req-Id": key,
        "X-Requested-With": "XMLHttpRequest",
        "Accept": "application/json, text/plain, */*",
        "Referer": COMPANY_URL.format(symbol=wanted),
    }

    def read():
        """One GET, with an unreachable source named as the source's fault."""
        try:
            return http.get(url, headers=headers, timeout=(5, 25))
        except fetch.Transport as exc:
            raise UpstreamError(
                UpstreamError.CONNECTION,
                f"{wanted}: the intraday route did not answer ({exc})") from exc

    def call():
        nonlocal key
        wait = BUCKET.acquire()
        if wait:
            time.sleep(wait)
        response = read()
        if response.status_code == 404:
            key = _signed_key(http)
            headers["X-Req-Id"] = key
            response = read()
        if response.status_code >= 400:
            raise UpstreamError(
                UpstreamError.HTTP_ERROR,
                f"{wanted}: the intraday route answered "
                f"{response.status_code}", status=response.status_code)
        return response

    response = retry_call(call, attempts=3, base_delay=1.0, max_delay=8.0,
                          breaker=BREAKER)
    try:
        payload = response.json()
    except ValueError as exc:
        raise UpstreamError(
            UpstreamError.SCHEMA_CHANGE,
            f"{wanted}: the intraday route answered no JSON") from exc
    rows = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        raise UpstreamError(
            UpstreamError.SCHEMA_CHANGE,
            f"{wanted}: the intraday answer carries no data list")
    prints: list[dict] = []
    for row in rows:
        if not isinstance(row, (list, tuple)) or len(row) < 3:
            continue
        moment = _moment(row[0])
        price = _number(row[1])
        volume = _number(row[2])
        if moment is None or price is None or price <= 0:
            continue
        prints.append({"t": moment, "price": price,
                       "volume": max(0.0, volume or 0.0)})
    prints.sort(key=lambda item: item["t"])
    return key, prints


def first_open(day: date) -> datetime | None:
    """The day's first continuous band opening, in Karachi time."""
    bands = law.session_bands(day)
    if not bands:
        return None
    opened, _closed = law.band_bounds(day, bands[0])
    return opened


def session_of(prints: list[dict]) -> date | None:
    """The session the venue's print series is holding, if it holds one.

    The route is documented as current-session-only, and it is: at every open
    the previous series is replaced. But "current" means the last session the
    venue printed, not the calendar day of the reader, so on a Saturday, a
    holiday or a pre-open morning the series still carries the whole previous
    trading session. Reading that date from the prints is what lets a closed
    market's last session be banked instead of being thrown away because the
    clock has moved on.
    """
    days = [print["t"].date() for print in prints
            if isinstance(print.get("t"), datetime)]
    return max(days) if days else None


def minute_bars(prints: list[dict], day: date) -> list[Bar]:
    """One-minute bars from prints, bucketed on the session's own grid.

    Prints that arrived in the 20 minutes before the first band (the opening
    auction, printed at 09:30 on a normal day) belong to the session's first
    minute: that price is the day's open, and dropping it would make the
    first candle open at the first continuous print instead. Prints outside
    every band are not this session's and are dropped, never clipped in.
    """
    opened = first_open(day)
    if opened is None:
        return []
    slots: "OrderedDict[datetime, dict]" = OrderedDict()
    for print in prints:
        moment = print["t"]
        if moment.date() != day:
            continue
        slot = bucket_start(moment, "1m")
        if slot is None:
            if opened - timedelta(minutes=20) <= moment < opened:
                slot = opened
            else:
                continue
        price = print["price"]
        volume = print["volume"]
        row = slots.get(slot)
        if row is None:
            slots[slot] = {"o": price, "h": price, "l": price, "c": price,
                           "v": volume}
            continue
        row["h"] = max(row["h"], price)
        row["l"] = min(row["l"], price)
        row["c"] = price
        row["v"] += volume
    bars: list[Bar] = []
    for slot in sorted(slots):
        row = slots[slot]
        bars.append(Bar.build(t=slot, o=row["o"], h=row["h"], l=row["l"],
                              c=row["c"], v=row["v"]))
    return bars


def bars_for(symbol: str, day: date | None = None, *,
             key: str | None = None) -> list[Bar]:
    """The session's one-minute bars for one symbol, from the exchange.

    A day the portal no longer holds cannot be answered: the series is
    replaced at every open, so a date older than the one the prints belong to
    is refused rather than answered with the wrong day's prices. The session
    the series holds is read from the prints themselves, so the most recent
    session stays readable after the close instead of becoming invisible the
    moment the calendar day changes.
    """
    _key, prints = fetch_prints(symbol, key=key)
    held = session_of(prints)
    if held is None:
        return []
    if day is not None and held != day:
        raise UpstreamError(
            UpstreamError.EMPTY_ACK,
            f"the exchange keeps only its most recent session's intraday "
            f"prints, so {day.isoformat()} cannot be read from it (the "
            f"series holds {held.isoformat()})")
    return minute_bars(prints, held)


def _universe() -> list[str]:
    """The KMIALL scrips the sweep covers, from the project's own catalogue."""
    for path in (ROOT / "src" / "data" / "universe_kmiall.json",
                 ROOT / "data" / "universe" / "kmiall-members.json"):
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        items = raw
        if isinstance(raw, dict):
            items = raw.get("symbols") or raw.get("members") or raw
        names: list[str] = []
        if isinstance(items, dict):
            items = list(items.keys())
        if isinstance(items, list):
            for item in items:
                name = ""
                if isinstance(item, str):
                    name = item
                elif isinstance(item, dict):
                    for field in ("symbol", "scrip", "ticker", "code"):
                        value = item.get(field)
                        if isinstance(value, str) and value.strip():
                            name = value
                            break
                name = name.strip().upper().split(":", 1)[0]
                if name and name.isalnum() and name not in names:
                    names.append(name)
        if names:
            return names
    return []


def sweep(day: date | None = None, symbols: list[str] | None = None,
          *, archive_dir: Path | str | None = None, limit: int = 0,
          progress=None) -> dict:
    """Bank a whole session from the exchange's own prints, once.

    Every symbol is fetched, folded to minutes and written through the
    archive's own writer, so the stored day carries the same manifest, hashes
    and notes a recorder build does. A symbol the exchange holds no print for
    is named rather than stored empty.
    """
    # Without a named day the session is taken from the prints themselves.
    # That is the closed-market case: on a Saturday the venue still holds
    # Friday's series, and defaulting to the calendar day would fold every
    # print away and report a whole session as "no prints".
    wanted = [item.strip().upper() for item in (symbols or _universe())
              if item and item.strip()]
    if limit > 0:
        wanted = wanted[:limit]
    if not wanted:
        raise UpstreamError(UpstreamError.EMPTY_ACK,
                            "no symbol list to sweep: the KMIALL catalogue "
                            "could not be read")
    archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
    rows: dict[str, list] = {}
    empty: list[str] = []
    key: str | None = None
    for index, symbol in enumerate(wanted, 1):
        try:
            key, prints = fetch_prints(symbol, key=key)
        except UpstreamError as exc:
            if progress:
                progress(f"{symbol}: {exc}")
            empty.append(symbol)
            continue
        held = session_of(prints)
        if held is None:
            empty.append(symbol)
            continue
        if day is None:
            day = held
        if held != day:
            # The series has moved on to a later session: this scrip printed
            # nothing in the one being banked, which is an absence, not a bar.
            empty.append(symbol)
            continue
        bars = minute_bars(prints, day)
        if not bars:
            empty.append(symbol)
            continue
        rows[symbol] = [
            SimpleNamespace(
                timestamp=datetime.fromisoformat(bar.t),
                open=bar.o, high=bar.h, low=bar.l, close=bar.c,
                volume=bar.v, prints=0, carried=False)
            for bar in bars
        ]
        if progress and (index % 25 == 0 or index == len(wanted)):
            progress(f"{index}/{len(wanted)} scrips swept, "
                     f"{len(rows)} with prints")
    if not rows:
        raise UpstreamError(
            UpstreamError.EMPTY_ACK,
            f"the exchange returned no print for any of {len(wanted)} "
            f"scrips on {day.isoformat() if day else 'the session it holds'}")
    first = min(row.timestamp for bars in rows.values() for row in bars)
    notes = [
        f"banked from the exchange's own intraday print series while "
        f"{day.isoformat()} was the current session; its volumes are the "
        f"sum of the prints in each minute",
    ]
    if empty:
        notes.append(
            f"{len(empty)} scrip(s) the exchange printed nothing for this "
            f"session are not in this archive: {', '.join(empty[:12])}"
            + (" …" if len(empty) > 12 else ""))
    tape = SimpleNamespace(
        day=day,
        bars=rows,
        source=SOURCE,
        capture=None,
        volume_available=True,
        notes=notes,
        first_observation=first,
        as_dict=lambda: {"day": day.isoformat(), "source": SOURCE,
                         "symbols": len(rows)},
    )
    summary = archive.write(
        tape, capture=None, force=True,
        built_at=datetime.now(KARACHI).isoformat(timespec="seconds"))
    return {"day": day.isoformat(), "symbols": len(rows),
            "bars": summary.bars, "empty": len(empty)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m charts.psx_intraday",
        description="the exchange's current-session intraday prints as "
                    "one-minute bars")
    commands = parser.add_subparsers(dest="command", required=True)
    show = commands.add_parser("show", help="one symbol's bars for today")
    show.add_argument("symbol")
    fill = commands.add_parser("sweep", help="bank today's whole session")
    fill.add_argument("--date", type=date.fromisoformat, default=None)
    fill.add_argument("--archive-dir", type=Path, default=None)
    fill.add_argument("--limit", type=int, default=0)
    fill.add_argument("--symbols", nargs="*", default=None)
    args = parser.parse_args(argv)

    if args.command == "show":
        # The session is whatever the venue's series holds, so the last
        # session stays readable on a weekend and after the close.
        bars = bars_for(args.symbol)
        for bar in bars:
            print(f"{bar.t}  o {bar.o}  h {bar.h}  l {bar.l}  c {bar.c}  "
                  f"v {bar.v:g}")
        held = bars[-1].t[:10] if bars else "the session it holds"
        print(f"{len(bars)} minute(s) for {args.symbol.upper()} on {held}")
        return 0
    try:
        summary = sweep(args.date, args.symbols,
                        archive_dir=args.archive_dir, limit=args.limit,
                        progress=lambda line: print(line, flush=True))
    except UpstreamError as exc:
        print(f"sweep refused: {exc}", file=sys.stderr)
        return 1
    print(f"swept {summary['day']}: {summary['symbols']} scrip(s), "
          f"{summary['bars']} bar(s), {summary['empty']} without prints")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
