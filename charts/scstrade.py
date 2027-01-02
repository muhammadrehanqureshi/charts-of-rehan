"""Historical intraday bars for every scrip, from the chart datafeed.

The venue's own portal keeps only its most recent session's prints, so the
recorder is the only way this project used to acquire intraday history, and a
morning the recorder was off was a session lost for good. The chart datafeed
behind ``scstrade.com`` -- free, unauthenticated, read only -- keeps years of
minute bars for every PSX scrip, and is what this module banks into the
project's own durable archive:

    GET https://chart.scstrade.com/history
        ?symbol=OGDC&resolution=1&from=<epoch>&to=<epoch>
    {"t":[...], "o":[...], "h":[...], "l":[...], "c":[...], "v":[...],
     "s":"ok"}

Measured 2026-11-28: OGDC's last ten sessions are 2,818 one-minute bars, which
is every minute of every session including the pre-open auction. Prices are
the venue's as-traded prices with the venue's own traded volume; no split or
bonus adjustment is applied here, and the archive's manifest says so.

Two rules are kept exactly as the rest of the service keeps them:

* **The session law decides the grid.** A bar is stored only in a minute the
  Karachi session law expects. The feed also carries the post-close prints,
  which are not part of a trading band and are therefore dropped rather than
  folded into the last candle. The pre-open auction is the day's open, so its
  prices and volume join the session's first minute instead of being lost.
* **A day is written whole, once.** Every scrip is fetched first and staged on
  disk; each session is then written through the archive's own writer with
  every symbol it holds, so the manifest's hashes describe the day that is on
  disk and a symbol can never be dropped by a partially fetched pass.

Usage::

    python -m charts.scstrade import --days 20
    python -m charts.scstrade import --days 60 --symbols PRL OGDC
    python -m charts.scstrade catchup --days 20
    python -m charts.scstrade repair --days 30
    python -m charts.scstrade show PRL

The archive is local runtime data, gitignored; compressed backups live in
``data-backup/``.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import threading
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from charts.archive import DEFAULT_ARCHIVE_DIR, SessionArchive  # noqa: E402
from charts.contract import Bar  # noqa: E402
from charts.eod import EodStore, decade_start  # noqa: E402
from charts import fetch  # noqa: E402
from charts.indices import IndexStore  # noqa: E402
from charts.resolutions import expected_minutes_for  # noqa: E402
from src.data import sessions as law  # noqa: E402

BASE_URL = "https://chart.scstrade.com"
HISTORY_PATH = "/history"
CHART_PAGE = "https://www.scstrade.com/TechnicalAnalysis/TA_RealTimeCharting.aspx"
USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/139.0 Safari/537.36")

#: The archive's grain. The feed also offers 5, 15, 30, 60 and 240 minutes,
#: but every one of those is a fold of the minute bars the service already
#: folds itself, so only the base grain is ever fetched.
RESOLUTION = 1

#: Finished sessions the maintenance pass looks back through for a day the
#: archive never received. A machine that was off for a few days catches up
#: on its own; a longer gap is still bounded by the EOD window.
CATCHUP_WINDOW_SESSIONS = 20

#: Half a request a second: a whole universe pass is paced rather than fired.
PACING_SECONDS = 0.35
TIMEOUT_SECONDS = 45.0
RETRIES = 3
BACKOFF_SECONDS = (1.0, 2.0, 4.0)

SOURCE = ("the SCS Trade chart datafeed (chart.scstrade.com/history), the "
          "venue's own traded prices and volume, one-minute grain")

#: The datafeed's names for the exchange's published index minutes. The feed
#: spells KSE100 with a space; ALLSHR is the all-shares index the service
#: stores under its chart name KMIALLSHR.
INDEX_FEED_SYMBOLS: dict[str, str] = {
    "KSE100": "KSE 100",
    "KMIALLSHR": "ALLSHR",
}

#: Short calendar windows: the datafeed returns no_data for a long index
#: request even when every day in it is available in smaller windows.
INDEX_FEED_WINDOW_DAYS = 4

_SESSION = None
_LOCK = threading.Lock()


def _http() -> fetch.Session:
    """One standard-library reader for the process, in the page's own shape."""
    global _SESSION
    with _LOCK:
        if _SESSION is None:
            _SESSION = fetch.Session(headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/json,text/plain,*/*",
                "Accept-Language": "en-US,en;q=0.9",
                "Referer": CHART_PAGE,
            })
        return _SESSION


def _get(symbol: str, start: int, end: int,
         resolution: int = RESOLUTION) -> dict:
    """One window's payload, retried on transport, 429 and 5xx."""
    http = _http()
    url = BASE_URL + HISTORY_PATH
    last = ""
    for attempt in range(RETRIES):
        try:
            answer = http.get(url, params={
                "symbol": symbol, "resolution": str(resolution),
                "from": int(start), "to": int(end),
            }, timeout=TIMEOUT_SECONDS)
        except fetch.Transport as exc:
            last = f"{type(exc).__name__}: {exc}"
        else:
            if answer.status_code == 200:
                try:
                    payload = answer.json()
                except ValueError:
                    raise ValueError(
                        f"{symbol}: the feed answered no JSON") from None
                if not isinstance(payload, dict):
                    raise ValueError(f"{symbol}: the answer is not an object")
                return payload
            if answer.status_code == 429 or 500 <= answer.status_code < 600:
                last = f"HTTP {answer.status_code}"
            else:
                raise ValueError(
                    f"{symbol}: the feed answered HTTP {answer.status_code}")
        if attempt + 1 < RETRIES:
            time.sleep(BACKOFF_SECONDS[min(attempt, len(BACKOFF_SECONDS) - 1)])
    raise ValueError(f"{symbol}: the feed failed after {RETRIES} attempts "
                     f"({last})")


def _arrays(payload: dict, symbol: str) -> list[tuple]:
    """The payload's parallel arrays as rows, refused when malformed."""
    if str(payload.get("s") or "") == "no_data":
        return []
    if str(payload.get("s") or "") != "ok":
        raise ValueError(f"{symbol}: the feed said {payload.get('s')!r}")
    try:
        rows = list(zip(payload["t"], payload["o"], payload["h"],
                        payload["l"], payload["c"], payload["v"]))
    except (KeyError, TypeError) as exc:
        raise ValueError(f"{symbol}: malformed arrays ({exc})") from exc
    return rows


def fetch_minutes(symbol: str, first: date, last: date) -> list[tuple]:
    """Every one-minute row the feed holds for a symbol in a day window."""
    start = int(datetime(first.year, first.month, first.day,
                         tzinfo=law.KARACHI).timestamp())
    end = int(datetime(last.year, last.month, last.day, 23, 59, 59,
                       tzinfo=law.KARACHI).timestamp())
    if end <= start:
        return []
    return _fetch_window(symbol, start, end)


def fetch_index_minutes(feed_symbol: str, first: date, last: date) -> list[tuple]:
    """Every index minute the feed holds in a day window.

    A long index range comes back as ``no_data`` even when each day in it is
    present, so the request is made in bounded calendar windows and the rows
    are merged by their own stamp. Nothing is invented for a missing day.
    """
    if last < first:
        return []
    merged: dict[int, tuple] = {}
    cursor = first
    while cursor <= last:
        stop = min(last, cursor + timedelta(days=INDEX_FEED_WINDOW_DAYS - 1))
        for row in fetch_minutes(feed_symbol, cursor, stop):
            merged[int(row[0])] = row
        cursor = stop + timedelta(days=1)
    return [merged[stamp] for stamp in sorted(merged)]


#: A window longer than this that does not reach its own end is split in
#: half; the feed answers a long request completely at the start and short at
#: the end, and guessing its cap is worse than bisecting it.
MIN_SPLIT_SPAN_DAYS = 15
SPLIT_DEPTH = 4


def _fetch_window(symbol: str, start: int, end: int,
                  depth: int = 0,
                  resolution: int = RESOLUTION) -> list[tuple]:
    """One window, split until the answer reaches both of its edges."""
    rows = _arrays(_get(symbol, start, end, resolution), symbol)
    time.sleep(PACING_SECONDS)
    if len(rows) < 2:
        return rows
    span = end - start
    tolerance = min(10 * 86400, max(86400, span // 8))
    reached_start = int(rows[0][0]) <= start + tolerance
    reached_end = int(rows[-1][0]) >= end - tolerance
    if (reached_start and reached_end) or depth >= SPLIT_DEPTH \
            or span <= MIN_SPLIT_SPAN_DAYS * 86400:
        return rows
    middle = start + span // 2
    left = _fetch_window(symbol, start, middle, depth + 1, resolution)
    right = _fetch_window(symbol, middle, end, depth + 1, resolution)
    merged: dict[int, tuple] = {}
    for row in [*left, *right]:
        merged[int(row[0])] = row
    return [merged[stamp] for stamp in sorted(merged)]


def session_bars(rows: list[tuple], day: date) -> list[Bar]:
    """One session's minute bars, on the session law's own grid.

    A row outside every trading band is the post-close print series, which no
    candle in this service ever carries, so it is dropped. A row before the
    first band is the opening auction: its open, its extremes and its volume
    join the session's first minute, because that price is the day's open and
    a chart that starts at the first continuous print would be wrong.
    """
    expected = expected_minutes_for(day)
    if not expected:
        return []
    grid = set(expected)
    opened = expected[0]
    slots: dict[datetime, dict] = {}
    for stamp, open_, high, low, close, volume in rows:
        moment = datetime.fromtimestamp(int(stamp), law.KARACHI)
        if moment.date() != day:
            continue
        slot = moment if moment in grid else None
        if slot is None:
            if moment < opened:
                slot = opened
            else:
                continue
        price_open = float(open_)
        price_high = float(high)
        price_low = float(low)
        price_close = float(close)
        traded = float(volume or 0)
        if price_open <= 0 or price_close <= 0:
            continue
        row = slots.get(slot)
        if row is None:
            slots[slot] = {"o": price_open, "h": price_high, "l": price_low,
                           "c": price_close, "v": traded}
            continue
        row["h"] = max(row["h"], price_high)
        row["l"] = min(row["l"], price_low)
        row["c"] = price_close
        row["v"] += traded
    return [Bar.build(t=slot, o=row["o"], h=row["h"], l=row["l"],
                      c=row["c"], v=row["v"])
            for slot, row in sorted(slots.items())]


# --------------------------------------------------------------- deep history

#: Which native feed resolution feeds each coarse rung, and how many years of
#: it to bank. Minute history for years is not what this store is for; the
#: minute archive owns the recent sessions and the two are joined by date.
DEEP_FEED: dict[str, tuple[int, int]] = {
    # Ordered by what each rung buys: five years of hourly bars for every
    # scrip costs the fewest requests and answers the longest chart, so it is
    # banked first. The finer rungs are bounded by the payload they can draw.
    "1h": (60, 5),
    "15m": (15, 1),
    "5m": (5, 0.25),
}

#: The first bar the feed holds, measured when the reader was written. Asking
#: for earlier years would report coverage against days it never had.
FIRST_BAR_DATE = date(2021, 11, 15)


def _fold_native(rows: list[tuple], resolution: str) -> list[Bar]:
    """Native feed bars, re-bucketed onto the service's own session grid.

    The feed's buckets sit on the clock (09:35, 09:40) and the service's sit
    on the session band (09:32, 09:37), so a native bar is placed in the band
    aligned bucket that contains it. A bar before the first band is the
    opening auction and joins the session's first bucket, exactly as the
    minute importer places it.
    """
    from charts.resolutions import bucket_start, expected_bucket_starts

    slots: dict[datetime, dict] = {}
    openings: dict[date, list[datetime]] = {}
    for stamp, open_, high, low, close, volume in rows:
        moment = datetime.fromtimestamp(int(stamp), law.KARACHI)
        day = moment.date()
        slot = bucket_start(moment, resolution)
        if slot is None:
            if day not in openings:
                openings[day] = expected_bucket_starts(day, resolution)
            buckets = openings[day]
            if buckets and moment < buckets[0]:
                slot = buckets[0]
            else:
                continue
        price_open = float(open_)
        price_high = float(high)
        price_low = float(low)
        price_close = float(close)
        traded = float(volume or 0)
        if price_open <= 0 or price_close <= 0:
            continue
        row = slots.get(slot)
        if row is None:
            slots[slot] = {"o": price_open, "h": price_high, "l": price_low,
                           "c": price_close, "v": traded}
            continue
        row["h"] = max(row["h"], price_high)
        row["l"] = min(row["l"], price_low)
        row["c"] = price_close
        row["v"] += traded
    return [Bar.build(t=slot, o=row["o"], h=row["h"], l=row["l"],
                      c=row["c"], v=row["v"])
            for slot, row in sorted(slots.items())]


def import_deep(symbols: list[str] | None = None, *, before: date | None = None,
                deep_dir: Path | str | None = None, today: date | None = None,
                feed: dict[str, tuple[int, int]] | None = None,
                progress=None) -> dict:
    """Bank years of coarse bars per scrip, behind the minute archive.

    ``before`` is the archive's own first session: nothing at or after it is
    stored, so the deep series and the archived sessions join without ever
    overlapping a day. A scrip whose series cannot be read keeps whatever it
    already has, and a failed rung is named rather than silently skipped.
    """
    from charts.deep_history import DeepHistory

    wanted = [item.strip().upper() for item in
              (symbols if symbols is not None else universe())
              if item and item.strip()]
    if not wanted:
        raise ValueError("no symbol list to import: the KMIALL catalogue "
                         "could not be read")
    end_day = today or law.now_karachi().date()
    cut = before.isoformat() if before is not None else ""
    store = DeepHistory(deep_dir)
    written: dict[str, int] = {}
    empty: dict[str, int] = {}
    for rung, (native, years) in (feed or DEEP_FEED).items():
        # Never behind the ten-year rule the whole system obeys, even when a
        # rung's own asking window is longer than that.
        first = max(FIRST_BAR_DATE, decade_start(end_day),
                    end_day - timedelta(days=365 * years))
        start = int(datetime(first.year, first.month, first.day,
                             tzinfo=law.KARACHI).timestamp())
        stop = int(datetime(end_day.year, end_day.month, end_day.day, 23, 59,
                            tzinfo=law.KARACHI).timestamp())
        kept = 0
        missed = 0
        for index, symbol in enumerate(wanted, 1):
            try:
                rows = _fetch_window(symbol, start, stop, resolution=native)
            except Exception as exc:  # noqa: BLE001 - one scrip is not the pass
                missed += 1
                if progress:
                    progress(f"{rung} {symbol}: {type(exc).__name__}: {exc}")
                continue
            bars = _fold_native(rows, rung)
            if cut:
                bars = [bar for bar in bars if bar.t[:10] < cut]
            if not bars:
                missed += 1
                continue
            try:
                store.write(rung, symbol, bars)
            except OSError as exc:
                missed += 1
                if progress:
                    progress(f"{rung} {symbol}: {type(exc).__name__}: {exc}")
                continue
            kept += 1
            if progress and index % 25 == 0:
                progress(f"{rung}: {index}/{len(wanted)} scrips read, "
                         f"{kept} stored")
        written[rung] = kept
        empty[rung] = missed
        if progress:
            progress(f"{rung}: banked {kept} scrip(s), {missed} with nothing "
                     f"from {first.isoformat()} to "
                     f"{(before or end_day).isoformat()}")
    return {"written": written, "empty": empty,
            "cut": (before or end_day).isoformat()}


def universe() -> list[str]:
    """The KMIALL scrips, from the project's own catalogue."""
    from charts.psx_intraday import _universe

    return _universe()


def _stage(root: Path, symbol: str, day: date, bars: list[Bar]) -> None:
    folder = root / symbol
    folder.mkdir(parents=True, exist_ok=True)
    lines = [json.dumps({"t": bar.t, "o": bar.o, "h": bar.h, "l": bar.l,
                         "c": bar.c, "v": bar.v}, separators=(",", ":"))
             for bar in bars]
    (folder / f"{day.isoformat()}.jsonl").write_text(
        "\n".join(lines) + "\n", encoding="utf-8")


def _assemble(day: date, stage: Path, archive: SessionArchive) -> dict:
    """Write one staged session through the archive's own writer, whole."""
    rows: dict[str, list] = {}
    stamps: list[datetime] = []
    for path in sorted(stage.glob(f"*/{day.isoformat()}.jsonl")):
        symbol = path.parent.name
        bars: list[Bar] = []
        for line in path.read_text(encoding="utf-8").splitlines():
            text = line.strip()
            if not text:
                continue
            row = json.loads(text)
            bars.append(Bar.build(t=row["t"], o=row["o"], h=row["h"],
                                  l=row["l"], c=row["c"], v=row.get("v", 0)))
        if not bars:
            continue
        rows[symbol] = [
            SimpleNamespace(
                timestamp=datetime.fromisoformat(bar.t),
                open=bar.o, high=bar.h, low=bar.l, close=bar.c,
                volume=bar.v, prints=0, carried=False)
            for bar in bars
        ]
        stamps.append(datetime.fromisoformat(bars[0].t))
    if not rows:
        return {"day": day.isoformat(), "symbols": 0, "bars": 0}
    tape = SimpleNamespace(
        day=day,
        bars=rows,
        source=SOURCE,
        capture=None,
        volume_available=True,
        notes=[
            f"imported from the chart datafeed's own one-minute series: "
            f"{len(rows)} scrip(s), every minute the exchange's session law "
            f"expects, the pre-open auction folded into the first minute and "
            f"the post-close prints dropped",
            "prices are as traded; no split or bonus adjustment is applied",
        ],
        first_observation=min(stamps),
        as_dict=lambda: {"day": day.isoformat(), "source": SOURCE,
                         "symbols": len(rows)},
    )
    summary = archive.write(
        tape, capture=None, force=True,
        built_at=datetime.now(law.KARACHI).isoformat(timespec="seconds"))
    return {"day": day.isoformat(), "symbols": len(rows),
            "bars": summary.bars}


#: A finished session counts as whole when its best-covered scrip holds this
#: share of the minutes the session law expects. A recorder dropout stops
#: every scrip in the same minute, so the best-covered scrip measures the day;
#: a scrip that simply did not trade stays its own affair.
WHOLE_SESSION_SHARE = 0.95


def session_share(archive: SessionArchive, day: date) -> float:
    """The best-covered scrip's share of the minutes this session expects."""
    expected = len(expected_minutes_for(day))
    if not expected:
        return 0.0
    manifest = archive.manifest(day) or {}
    files = manifest.get("symbol_files") or {}
    best = 0
    if isinstance(files, dict) and files:
        for facts in files.values():
            try:
                held = int(facts.get("bars", 0))
            except (AttributeError, TypeError, ValueError):
                held = 0
            if held > best:
                best = held
        return best / expected
    folder = archive.day_dir(day)
    if not folder.is_dir():
        return 0.0
    for path in folder.glob("*.ndjson"):
        try:
            with path.open("r", encoding="utf-8") as handle:
                held = sum(1 for line in handle if line.strip())
        except OSError:
            continue
        if held > best:
            best = held
    return best / expected


def thin_sessions(days: int = 30, *, archive_dir: Path | str | None = None,
                  share: float = WHOLE_SESSION_SHARE,
                  today: date | None = None) -> list[date]:
    """The archived sessions whose capture stopped before the close."""
    archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
    now = today or law.now_karachi().date()
    held: list[date] = []
    for text in sorted(archive.days())[-max(1, days):]:
        day = date.fromisoformat(text)
        if day < now and session_share(archive, day) < share:
            held.append(day)
    return held


def print_sessions(days: int = 30, *, archive_dir: Path | str | None = None,
                   today: date | None = None) -> list[date]:
    """Archived sessions built from the exchange's sparse print series.

    That series carries only minutes with a trade, so a quiet scrip is thin
    even when the day's busiest scrip filled every expected minute. The
    datafeed carries carried zero-volume minutes, so these days are re-banked
    whole when that series is available.
    """
    from charts import psx_intraday

    archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
    now = today or law.now_karachi().date()
    held: list[date] = []
    for text in sorted(archive.days())[-max(1, days):]:
        day = date.fromisoformat(text)
        if day >= now:
            continue
        manifest = archive.manifest(day) or {}
        if manifest.get("source") == psx_intraday.SOURCE:
            held.append(day)
    return held


def missing_sessions(days: int = CATCHUP_WINDOW_SESSIONS, *,
                     archive_dir: Path | str | None = None,
                     today: date | None = None) -> list[date]:
    """The finished trading sessions in the window with no archive day.

    ``today`` is the exclusive upper bound: a service that starts after a
    gap passes the day after the newest finished session so that session is
    included. Weekends and holidays are not sessions and are skipped, and a
    day behind the rolling decade floor is never asked for.
    """
    archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
    current = today or law.now_karachi().date()
    archived = set(archive.days())
    floor = decade_start(current)
    missing: list[date] = []
    checked = 0
    cursor = current - timedelta(days=1)
    limit = max(1, days) * 4 + 30
    while checked < max(1, days) and (current - cursor).days <= limit:
        if cursor < floor:
            break
        if law.session_bands(cursor):
            checked += 1
            if cursor.isoformat() not in archived:
                missing.append(cursor)
        cursor -= timedelta(days=1)
    return sorted(missing)


def catch_up_history(symbols: list[str] | None = None, *,
                     days: int = CATCHUP_WINDOW_SESSIONS,
                     archive_dir: Path | str | None = None,
                     stage_dir: Path | str | None = None,
                     today: date | None = None,
                     progress=None) -> dict:
    """Bank every finished session the archive is missing in the window.

    The recorder can be off while the machine is off, and the venue portal
    keeps only its newest session. The datafeed still holds the whole series,
    so the sessions that never reached the archive are fetched and written
    whole. A window with nothing missing fetches nothing, so the maintenance
    pass can call this every quarter hour at no network cost.
    """
    missing = missing_sessions(days, archive_dir=archive_dir, today=today)
    if not missing:
        return {"missing": [], "written": []}
    if progress:
        progress("missing session(s): "
                 + ", ".join(day.isoformat() for day in missing))
    summary = import_history(symbols, days=len(missing), only=missing,
                             archive_dir=archive_dir, stage_dir=stage_dir,
                             today=today, progress=progress)
    return {"missing": [day.isoformat() for day in missing],
            "written": summary["written"]}


def repair_history(*, days: int = 30, symbols: list[str] | None = None,
                   archive_dir: Path | str | None = None,
                   stage_dir: Path | str | None = None,
                   today: date | None = None,
                   share: float = WHOLE_SESSION_SHARE,
                   progress=None) -> dict:
    """Re-bank the finished sessions a recorder dropout left partly captured.

    The venue's portal cannot be read after the next open, and the recorder's
    own capture is missing the minutes it never saw, so the datafeed's whole
    series is the only complete copy of such a day left. A day that is
    already whole is never touched, and a run with nothing thin fetches
    nothing.
    """
    thin = sorted(set(thin_sessions(days, archive_dir=archive_dir, share=share,
                                    today=today))
                  | set(print_sessions(days, archive_dir=archive_dir,
                                      today=today)))
    if not thin:
        if progress:
            progress(f"no thin session in the newest {days}")
        return {"thin": [], "written": []}
    if progress:
        progress("thin session(s): "
                 + ", ".join(day.isoformat() for day in thin))
    summary = import_history(symbols, days=len(thin), only=thin,
                             archive_dir=archive_dir, stage_dir=stage_dir,
                             today=today, progress=progress)
    return {"thin": [day.isoformat() for day in thin],
            "written": summary["written"]}


def missing_traded_symbols(days: int = 30, *,
                           archive_dir: Path | str | None = None,
                           eod_dir: Path | str | None = None,
                           today: date | None = None) -> dict[str, list[date]]:
    """Traded symbol-days that are absent from an archived session.

    The daily rows are the exchange's own record that a scrip traded with
    volume above zero. When an archived day exists but has no file for such
    a scrip, that scrip's chart is missing a session the exchange held. Days
    built from the sparse print series are left to the whole-day repair,
    because re-banking them replaces every scrip at once.
    """
    from charts import psx_intraday

    archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
    eod = EodStore(eod_dir or (ROOT / "data" / "eod"))
    now = today or law.now_karachi().date()
    wanted = set(universe())
    days_list: list[date] = []
    for text in sorted(archive.days()):
        day = date.fromisoformat(text)
        if day < now and law.session_bands(day):
            days_list.append(day)
    days_list = days_list[-max(1, days):]
    missing: dict[str, list[date]] = {}
    for day in days_list:
        manifest = archive.manifest(day) or {}
        if manifest.get("source") == psx_intraday.SOURCE:
            continue
        held = set(archive.symbols(day))
        for symbol, row in eod.read(day).items():
            name = str(symbol).strip().upper()
            if name not in wanted or name in held:
                continue
            try:
                volume = float(row.get("v") or 0)
            except (TypeError, ValueError):
                volume = 0.0
            if volume > 0:
                missing.setdefault(name, []).append(day)
    return {name: sorted(items) for name, items in sorted(missing.items())}


def repair_missing_symbols(days: int = 30, *,
                           symbols: list[str] | None = None,
                           archive_dir: Path | str | None = None,
                           stage_dir: Path | str | None = None,
                           eod_dir: Path | str | None = None,
                           today: date | None = None,
                           progress=None) -> dict:
    """Fill traded symbol-days absent from already archived sessions.

    Only the missing scrips are fetched, grouped per symbol across their
    missing days, then merged into each existing day. The other symbols
    already in that day are left untouched. A feed that holds no rows for a
    requested scrip-day leaves the day honestly absent and is reported.
    """
    missing = missing_traded_symbols(days, archive_dir=archive_dir,
                                     eod_dir=eod_dir, today=today)
    if symbols is not None:
        wanted = {item.strip().upper() for item in symbols
                  if item and item.strip()}
        missing = {name: items for name, items in missing.items()
                   if name in wanted}
    if not missing:
        if progress:
            progress(f"no missing traded symbol in the newest {days}")
        return {"missing": {}, "written": [], "empty": [], "failed": []}
    if progress:
        progress(f"missing traded symbol(s): {len(missing)}")
    archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
    stage = Path(stage_dir or (ROOT / "data" / "import_stage")) / "missing_symbols"
    if stage.exists():
        shutil.rmtree(stage)
    stage.mkdir(parents=True, exist_ok=True)
    empty: list[str] = []
    failed: list[str] = []
    staged: dict[date, list[str]] = {}
    try:
        for index, name in enumerate(sorted(missing), 1):
            wanted_days = missing[name]
            try:
                rows = fetch_minutes(name, wanted_days[0], wanted_days[-1])
            except Exception as exc:  # noqa: BLE001 - one scrip is not the pass
                failed.append(name)
                if progress:
                    progress(f"{name}: {type(exc).__name__}: {exc}")
                continue
            stored = 0
            for day in wanted_days:
                bars = session_bars(rows, day)
                if bars:
                    _stage(stage, name, day, bars)
                    staged.setdefault(day, []).append(name)
                    stored += len(bars)
            if not stored:
                empty.append(name)
            if progress and (index % 25 == 0 or index == len(missing)):
                progress(f"{index}/{len(missing)} missing scrips checked")
        written: list[dict] = []
        for day in sorted(staged):
            new_bars: dict[str, list[Bar]] = {}
            for name in staged[day]:
                path = stage / name / f"{day.isoformat()}.jsonl"
                bars: list[Bar] = []
                for line in path.read_text(encoding="utf-8").splitlines():
                    text = line.strip()
                    if not text:
                        continue
                    row = json.loads(text)
                    bars.append(Bar.build(t=row["t"], o=row["o"], h=row["h"],
                                          l=row["l"], c=row["c"],
                                          v=row.get("v", 0)))
                new_bars[name] = bars
            note = (f"filled {len(new_bars)} traded scrip(s) the earlier "
                    f"import omitted: {', '.join(sorted(new_bars))}")
            result = archive.add_symbols(
                day, new_bars,
                notes=["supplemented from the chart datafeed", note])
            added = sum(len(bars) for bars in new_bars.values())
            written.append({"day": day.isoformat(),
                            "symbols": len(new_bars), "bars": added})
            if progress:
                progress(f"filled {result.day}: {len(new_bars)} scrip(s), "
                         f"{added} bar(s)")
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    return {
        "missing": {name: [day.isoformat() for day in items]
                    for name, items in missing.items()},
        "written": written,
        "empty": empty,
        "failed": failed,
    }


def import_history(symbols: list[str] | None = None, *, days: int = 20,
                   archive_dir: Path | str | None = None,
                   stage_dir: Path | str | None = None,
                   today: date | None = None,
                   only: list[date] | None = None,
                   progress=None) -> dict:
    """Bank the newest finished sessions' minute bars into the archive.

    ``days`` counts sessions back from the newest finished one, not calendar
    days: a weekend is not a session and must not shrink the history. Every
    symbol is fetched once for the whole window and staged, then each session
    is written whole. ``only`` names the sessions instead: the repair pass
    hands over exactly the days a dropout left thin, and no other day is
    rewritten.
    """
    wanted = [item.strip().upper() for item in
              (symbols if symbols is not None else universe())
              if item and item.strip()]
    if not wanted:
        raise ValueError("no symbol list to import: the KMIALL catalogue "
                         "could not be read")
    now = law.now_karachi()
    newest = today or now.date()
    # Only finished sessions: a day still trading would be stored as a
    # half-session that the archive is then never allowed to correct.
    if newest == now.date() and law.session_bands(newest):
        newest -= timedelta(days=1)
    sessions: list[date] = []
    if only is not None:
        sessions = sorted({day for day in only
                           if law.session_bands(day) and day < now.date()})
    else:
        cursor = newest
        while len(sessions) < max(1, days):
            if law.session_bands(cursor) and cursor < now.date():
                sessions.append(cursor)
            cursor -= timedelta(days=1)
            if (newest - cursor).days > days * 4 + 30:
                break
    # The archive is part of the same ten-year window: a day older than the
    # anniversary is never banked, so it can never be served either.
    floor = decade_start(newest)
    sessions = [day for day in sessions if day >= floor]
    if not sessions:
        raise ValueError("no finished session to import")
    sessions.sort()
    first, last = sessions[0], sessions[-1]

    stage = Path(stage_dir or (ROOT / "data" / "import_stage"))
    if stage.exists():
        shutil.rmtree(stage)
    stage.mkdir(parents=True, exist_ok=True)
    empty: list[str] = []
    failed: list[str] = []
    try:
        for index, symbol in enumerate(wanted, 1):
            try:
                rows = fetch_minutes(symbol, first, last)
            except Exception as exc:  # noqa: BLE001 - one scrip is not the pass
                failed.append(symbol)
                if progress:
                    progress(f"{symbol}: {type(exc).__name__}: {exc}")
                continue
            stored = 0
            for day in sessions:
                bars = session_bars(rows, day)
                if bars:
                    _stage(stage, symbol, day, bars)
                    stored += len(bars)
            if not stored:
                empty.append(symbol)
            if progress and (index % 25 == 0 or index == len(wanted)):
                progress(f"{index}/{len(wanted)} scrips fetched")
        archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
        written: list[dict] = []
        for day in sessions:
            result = _assemble(day, stage, archive)
            if result["symbols"]:
                written.append(result)
                if progress:
                    progress(f"wrote {result['day']}: {result['symbols']} "
                             f"scrip(s), {result['bars']} bar(s)")
    finally:
        shutil.rmtree(stage, ignore_errors=True)
    return {
        "sessions": [day.isoformat() for day in sessions],
        "written": written,
        "symbols_asked": len(wanted),
        "empty": len(empty),
        "failed": failed,
    }


def _index_day_incomplete(store: IndexStore, day: date) -> bool:
    """True when the day is not stored whole for both published indexes.

    A recorder that started late or stopped early banked only the minutes its
    frames covered. The datafeed holds almost every minute of the session, so
    a day below the whole-session share is filled again and replaced whole;
    a day at or above it stays as banked, even when the feed itself has a
    minute hole.
    """
    expected = len(expected_minutes_for(day))
    if not expected:
        return False
    try:
        held = store.read(day)
    except (OSError, ValueError):
        return True
    if not held:
        return True
    floor = expected * WHOLE_SESSION_SHARE
    return any(len(held.get(name, [])) < floor
               for name in INDEX_FEED_SYMBOLS)


def import_index_history(days: int = 20, *, archive_dir: Path | str | None = None,
                         indices_dir: Path | str | None = None,
                         only: list[date] | None = None,
                         today: date | None = None,
                         progress=None) -> dict:
    """Bank the exchange's index minutes for archived sessions that lack them.

    The index store used to grow only when the recorder's capture held the
    broker's EXS-FEED index frames. An archived session caught up from this
    datafeed has no capture, so its official index minutes would stay missing
    and the chart would show the labelled computed proxy instead. A capture
    can also bank a thin day when its frames stop early. Fetch the feed's own
    KSE100 and all-shares minutes for every missing or thin archived day,
    fold them on the session law's grid, and write each whole day once.
    """
    archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
    store = IndexStore(indices_dir)
    if only is not None:
        sessions = sorted({day for day in only if law.session_bands(day)})
    else:
        sessions = [date.fromisoformat(text)
                    for text in sorted(archive.days())[-max(1, days):]]
        sessions = [day for day in sessions if law.session_bands(day)]
    floor = decade_start(today or law.now_karachi().date())
    sessions = [day for day in sessions if day >= floor]
    missing = [day for day in sessions if _index_day_incomplete(store, day)]
    if not missing:
        return {"missing": [], "written": [], "failed": []}
    if progress:
        progress("missing or thin index day(s): "
                 + ", ".join(day.isoformat() for day in missing))
    first, last = missing[0], missing[-1]
    per_day: dict[date, dict[str, list[Bar]]] = {day: {} for day in missing}
    failed: list[str] = []
    for name, feed_symbol in INDEX_FEED_SYMBOLS.items():
        try:
            rows = fetch_index_minutes(feed_symbol, first, last)
        except Exception as exc:  # noqa: BLE001 - one index is not the pass
            failed.append(name)
            if progress:
                progress(f"{name}: {type(exc).__name__}: {exc}")
            continue
        for day in missing:
            bars = session_bars(rows, day)
            if bars:
                per_day[day][name] = bars
    written: list[dict] = []
    for day in missing:
        series = per_day[day]
        if set(series) != set(INDEX_FEED_SYMBOLS):
            failed.append(day.isoformat())
            if progress:
                progress(f"{day.isoformat()}: index minutes incomplete, "
                         f"not banked")
            continue
        try:
            if store.has(day):
                held = store.read(day)
                if (sum(len(bars) for bars in series.values())
                        <= sum(len(bars) for bars in held.values())):
                    failed.append(day.isoformat())
                    if progress:
                        progress(f"{day.isoformat()}: the feed holds no more "
                                 f"minutes than the stored day, kept as is")
                    continue
                rows_written = store.replace(day, series)
            else:
                rows_written = store.write(day, series)
        except OSError as exc:
            failed.append(day.isoformat())
            if progress:
                progress(f"{day.isoformat()}: {type(exc).__name__}: {exc}")
            continue
        if rows_written:
            written.append({"day": day.isoformat(),
                            "symbols": len(series),
                            "bars": rows_written})
            if progress:
                progress(f"wrote index day {day.isoformat()}: "
                         f"{len(series)} index(es), {rows_written} bar(s)")
    return {
        "missing": [day.isoformat() for day in missing],
        "written": written,
        "failed": failed,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m charts.scstrade",
        description="historical one-minute bars from the chart datafeed, "
                    "banked into the durable archive")
    commands = parser.add_subparsers(dest="command", required=True)
    take = commands.add_parser("import", help="bank the newest sessions")
    take.add_argument("--days", type=int, default=20,
                      help="sessions to bank, counting back (default: 20)")
    take.add_argument("--symbols", nargs="*", default=None,
                      help="scrips to import (default: the KMIALL universe)")
    take.add_argument("--archive-dir", type=Path, default=None)
    catch = commands.add_parser("catchup", help="bank the sessions the "
                               "archive is missing")
    catch.add_argument("--days", type=int, default=CATCHUP_WINDOW_SESSIONS,
                       help="finished sessions to check (default: 20)")
    catch.add_argument("--symbols", nargs="*", default=None,
                       help="scrips to import (default: the KMIALL universe)")
    catch.add_argument("--archive-dir", type=Path, default=None)
    mend = commands.add_parser("repair", help="re-bank the sessions a "
                               "recorder dropout left thin")
    mend.add_argument("--days", type=int, default=30,
                      help="newest archived sessions to check (default: 30)")
    mend.add_argument("--symbols", nargs="*", default=None,
                      help="scrips to import (default: the KMIALL universe)")
    mend.add_argument("--share", type=float, default=WHOLE_SESSION_SHARE,
                      help="share of the session's minutes a whole day "
                           "holds (default: 0.95)")
    mend.add_argument("--archive-dir", type=Path, default=None)
    bank = commands.add_parser("indices", help="bank the exchange's index "
                               "minutes for archived sessions")
    bank.add_argument("--days", type=int, default=20,
                      help="newest archived sessions to check (default: 20)")
    bank.add_argument("--archive-dir", type=Path, default=None)
    bank.add_argument("--indices-dir", type=Path, default=None)
    show = commands.add_parser("show", help="one scrip's staged minutes")
    show.add_argument("symbol")
    show.add_argument("--days", type=int, default=1)
    deep = commands.add_parser("deep", help="bank years of coarse history")
    deep.add_argument("--symbols", nargs="*", default=None)
    deep.add_argument("--before", type=date.fromisoformat, default=None,
                      help="bank sessions older than this day (default: the "
                           "minute archive's own oldest session)")
    deep.add_argument("--deep-dir", type=Path, default=None)
    args = parser.parse_args(argv)

    if args.command == "show":
        now = law.now_karachi().date()
        first = now - timedelta(days=max(1, args.days))
        rows = fetch_minutes(args.symbol, first, now)
        for day in sorted({datetime.fromtimestamp(int(row[0]),
                                                 law.KARACHI).date()
                           for row in rows}):
            bars = session_bars(rows, day)
            if bars:
                print(f"{day} {len(bars)} minute(s) "
                      f"{bars[0].t[11:16]}..{bars[-1].t[11:16]}")
        return 0

    if args.command == "indices":
        try:
            summary = import_index_history(
                days=args.days, archive_dir=args.archive_dir,
                indices_dir=args.indices_dir,
                progress=lambda line: print(line, flush=True))
        except (OSError, ValueError) as exc:
            print(f"index import refused: {exc}", file=sys.stderr)
            return 1
        if not summary["missing"]:
            print("no missing index day")
            return 0
        print(f"banked {len(summary['written'])} of "
              f"{len(summary['missing'])} index day(s)")
        return 0 if not summary["failed"] else 1

    if args.command == "catchup":
        try:
            summary = catch_up_history(args.symbols, days=args.days,
                                       archive_dir=args.archive_dir,
                                       today=law.now_karachi().date(),
                                       progress=lambda line: print(line,
                                                                   flush=True))
        except (OSError, ValueError) as exc:
            print(f"catch-up refused: {exc}", file=sys.stderr)
            return 1
        if not summary["missing"]:
            return 0
        print(f"caught up {len(summary['written'])} of "
              f"{len(summary['missing'])} missing session(s)")
        return 0

    if args.command == "repair":
        try:
            summary = repair_history(days=args.days, symbols=args.symbols,
                                     archive_dir=args.archive_dir,
                                     share=args.share,
                                     progress=lambda line: print(line,
                                                                 flush=True))
        except (OSError, ValueError) as exc:
            print(f"repair refused: {exc}", file=sys.stderr)
            return 1
        if not summary["thin"]:
            return 0
        print(f"repaired {len(summary['written'])} of "
              f"{len(summary['thin'])} thin session(s)")
        return 0

    if args.command == "deep":
        before = args.before
        if before is None:
            from charts.archive import DEFAULT_ARCHIVE_DIR, SessionArchive

            archived = sorted(SessionArchive(DEFAULT_ARCHIVE_DIR).days())
            before = date.fromisoformat(archived[0]) if archived else None
        try:
            summary = import_deep(args.symbols, before=before,
                                  deep_dir=args.deep_dir,
                                  progress=lambda line: print(line, flush=True))
        except (OSError, ValueError) as exc:
            print(f"deep import refused: {exc}", file=sys.stderr)
            return 1
        print(f"deep history banked {summary['written']} behind "
              f"{summary['cut']}")
        return 0

    try:
        summary = import_history(args.symbols, days=args.days,
                                 archive_dir=args.archive_dir,
                                 progress=lambda line: print(line, flush=True))
    except (OSError, ValueError) as exc:
        print(f"import refused: {exc}", file=sys.stderr)
        return 1
    print(f"imported {len(summary['written'])} session(s) of "
          f"{summary['symbols_asked']} scrip(s); "
          f"{summary['empty']} held no bar, {len(summary['failed'])} failed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
