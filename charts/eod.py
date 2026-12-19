"""The PSX historical-data endpoint: one day of the whole market's EOD rows.

The data portal's per-symbol ``/timeseries/eod`` route is dead (404 with or
without a signed header, measured 2026-10-29), but its own Historical Data
page still answers one request per date with the full market's daily table:
``SYMBOL, LDCP, OPEN, HIGH, LOW, CLOSE, CHANGE, CHANGE (%), VOLUME`` for
every scrip that traded that day. The picker's own UI reaches five years
back, so a year of daily history for every symbol costs one paced POST per
trading day.

Two facts make that honest instead of dangerous:

* The table carries no date of its own. A closed day is answered with an
  *empty* ``tbody`` (verified against a Saturday: HTTP 200, zero rows), so
  an empty answer is stored as "no session", never as the previous day's
  rows. A day that returns rows is stored under the day that was asked for.
* Every call to the portal must carry the ``X-Req-Id`` header the page's own
  JavaScript attaches (``window.__ps._k``); without it the server answers
  404. The key is read off a company page and refreshed when a call stops
  being honoured.

The store is ``data/eod/YYYY-MM-DD.ndjson``, one JSON row per line, sorted
by symbol, written once and never edited: the same shape the session
archive uses, at daily grain. ``data/`` is gitignored; compressed backups of
the store live in ``data-backup/`` so a lost checkout can be restored from the
repository.

Command line::

    python -m charts.eod backfill            # the last 370 days
    python -m charts.eod backfill --from 2025-11-01 --to 2026-10-28
    python -m charts.eod day 2026-10-28      # one day, for a rebuild    python -m charts.eod import-csv FILE      # a dataset of day rows
"""
from __future__ import annotations

import argparse
import gzip
import json
import os
import csv
import re
import sys
import tempfile
import threading
from datetime import date, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from charts import fetch  # noqa: E402
from charts.contract import Bar, ContractError  # noqa: E402
from src.data import sessions as law  # noqa: E402
from charts.ratelimit import (  # noqa: E402
    CircuitBreaker, Ledger, TokenBucket, UpstreamError, retry_call,
)


#: How far back this system may look, hardcoded: ten years, counted as an
#: anniversary. On 28 Nov 2026 the first day of data is 28 Nov 2016; on
#: 29 Nov 2026 it is 29 Nov 2016. Every rung obeys it - the daily store, the
#: minute archive and the deep history - so no chart can show a row older
#: than the day ten years before today.
HISTORY_YEARS = 10


def decade_start(today: date) -> date:
    """The same calendar day ten years earlier, leap day included.

    The window is an anniversary, not a fixed 3,653-day count: on 28 Nov
    2026 it begins on 28 Nov 2016 and the next day on 29 Nov 2016, so the
    oldest visible row moves forward with the market's own clock instead of
    leaving a stale session behind.
    """
    try:
        return today.replace(year=today.year - HISTORY_YEARS)
    except ValueError:
        # 29 February in a non-leap target year: the window starts on the
        # 28th, the last day that exists in that month.
        return today.replace(year=today.year - HISTORY_YEARS, day=28)


COMPANY_URL = "https://dps.psx.com.pk/company/{symbol}"
HISTORICAL_URL = "https://dps.psx.com.pk/historical"

#: The portal pages say data is delayed five minutes unless indicated
#: otherwise; a history table is a finished session, so this delay does not
#: touch it, but the note keeps the source's facts in one place.
HISTORY_DELAY_SECONDS = 300

#: One request every few seconds: a year's backfill is a background job,
#: and the portal's own memo asks for politeness.
BUCKET = TokenBucket(rate_per_second=0.33, burst=1)
BREAKER = CircuitBreaker(fail_threshold=3, reset_after_seconds=90.0)

#: The columns the history table promised on 2026-10-29. A table without
#: them is a shape change, not a quiet mis-parse.
_REQUIRED_COLUMNS = ("symbol", "ldcp", "open", "high", "low", "close", "volume")

_KEY = re.compile(r'window\.__ps\s*=\s*\{[^}]*?"_k":"([^"]+)"')
_ROW = re.compile(r"<tr[^>]*>(.*?)</tr>", re.S)
_CELL = re.compile(r"<t[dh][^>]*>(.*?)</t[dh]>", re.S)
_TAG = re.compile(r"<[^>]+>")


def _number(text: str | None) -> float | None:
    if text is None:
        return None
    cleaned = text.strip().replace(",", "").replace("%", "")
    if not cleaned or cleaned in {"-", "--"}:
        return None
    try:
        return float(cleaned)
    except ValueError:
        return None


def parse_history_table(html: str) -> list[dict]:
    """Every scrip row of one day's history table, in the page's own order.

    Returns an empty list for a closed day (the server answers the POST with
    an empty ``tbody``, HTTP 200). Rows carry ``symbol``, the OHLC prices,
    ``volume`` and the named-change/percent fields when present; a column
    set that does not contain the required names is refused as a schema
    change rather than parsed by position and mis-banked.
    """
    rows: list[dict] = []
    header: list[str] | None = None
    for match in _ROW.finditer(html):
        cells = [_TAG.sub("", cell).strip()
                 for cell in _CELL.findall(match.group(1))]
        if not cells:
            continue
        lowered = [name.lower().replace(" ", "") for name in cells]
        if header is None:
            names = ([name.lower() for name in lowered])
            missing = [name for name in _REQUIRED_COLUMNS if name not in names]
            if missing:
                # Refused, not row-by-position: no file this store holds is
                # ever a mis-columned day table.
                raise UpstreamError(
                    UpstreamError.SCHEMA_CHANGE,
                    f"the history table lost {', '.join(missing)}")
            header = names
            continue
        row = dict(zip(header, cells))
        symbol = str(row.get("symbol", "")).strip().upper()
        if not symbol:
            continue
        rows.append({
            "symbol": symbol,
            "ldcp": _number(row.get("ldcp")),
            "o": _number(row.get("open")),
            "h": _number(row.get("high")),
            "l": _number(row.get("low")),
            "c": _number(row.get("close")),
            "change": _number(row.get("change")),
            "percent_change": _number(row.get("percentchange")),
            "v": _number(row.get("volume")),
        })
    return rows


def request_key(session=None, *, symbol: str = "OGDC") -> str:
    """Read the page's own request key, without which the portal 404s.

    The company page is fetched live; its ``window.__ps._k`` is the signed
    key the portal's script attaches to every call. A page that carries no
    key is an upstream change, not a retry.
    """
    if session is None:
        session = fetch.Session(headers={
            "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                           "AppleWebKit/537.36 (KHTML, like Gecko) "
                           "Chrome/124.0 Safari/537.36"),
        })
    response = session.get(COMPANY_URL.format(symbol=symbol), timeout=(5, 20))
    if response.status_code != 200:
        raise UpstreamError(
            UpstreamError.HTTP_ERROR,
            f"the portal company page answered {response.status_code}",
            status=response.status_code)
    found = _KEY.search(response.text)
    if not found:
        raise UpstreamError(
            UpstreamError.SCHEMA_CHANGE,
            "the portal company page carriesno signed request key "
            "(window.__ps._k is gone)")
    return found.group(1)


def fetch_day(day: date, *, session=None, key: str | None = None,
              key_fetcher=None) -> tuple[str | None, list[dict]]:
    """One day's table, with the signed header, using a str key.

    Returns ``(key_used, rows)``; ``rows`` is empty for a closed day. A 404
    is retried exactly once with a freshly read key, because the signed key
    is the one credential that can silently expire.
    """
    if session is None:
        session = fetch.Session(headers={
            "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                           "AppleWebKit/537.36 (KHTML, like Gecko) "
                           "Chrome/124.0 Safari/537.36"),
        })
    fetch_key = key_fetcher or (lambda: request_key(session))
    if key is None:
        key = fetch_key()

    def call():
        nonlocal key
        wait_day = BUCKET.acquire()
        if wait_day:
            # The caller's own sleep turns a paced call into a polite one.
            import time as _time
            _time.sleep(wait_day)
        # Request key and form body travel together.
        response = session.post(
            HISTORICAL_URL,
            data={"date": day.isoformat()},
            headers={
                "X-Req-Id": key,
                "X-Requested-With": "XMLHttpRequest",
                "Accept": "text/html, */*; q=0.01",
                "Referer": f"{HISTORICAL_URL}",
            },
            timeout=(5, 30))
        if response.status_code == 404:
            # The key may have expired: a fresh page, a fresh key, once.
            new_key = fetch_key()
            response = session.post(
                HISTORICAL_URL,
                data={"date": day.isoformat()},
                headers={
                    "X-Req-Id": new_key,
                    "X-Requested-With": "XMLHttpRequest",
                    "Accept": "text/html, */*; q=0.01",
                    "Referer": f"{HISTORICAL_URL}",
                },
                timeout=(5, 30))
            key = new_key
        if response.status_code >= 400:
            raise UpstreamError(
                UpstreamError.HTTP_ERROR,
                f"{day.isoformat()}: HTTP {response.status_code}",
                status=response.status_code)
        return response

    response = retry_call(
        call, attempts=3, base_delay=1.5, max_delay=12.0,
        breaker=BREAKER,
        on_retry=lambda attempt, exc, delay: None)
    rows = parse_history_table(response.text)
    return key, rows


class EodStore:
    """The per-day daily-grain store: ``data/eod/YYYY-MM-DD.ndjson``."""

    def __init__(self, root: Path | str = ROOT / "data" / "eod") -> None:
        self.root = Path(root)
        #: Banked day reads. A stored day is immutable, so one
        #: symbol -> row map per day is safe to keep for the process
        #: lifetime, and ~250 trading days is a few megabytes at most.
        self._read_cache: dict[str, dict[str, dict]] = {}
        #: The last directory listing, with the stamp it was taken at. One
        #: bars request asks for the day list several times, and on a decade
        #: store that is thousands of stats per chart; the directory's own
        #: mtime answers "did anything appear or go" without them.
        self._day_list: tuple[tuple[int, int], list[str]] | None = None
        #: Packed per-symbol series, by symbol. The day files answer for the
        #: whole market, so folding them into a daily chart parsed a decade of
        #: every scrip to draw one - ten seconds on a cold start. The pack is
        #: that symbol's rows alone, written beside the days it came from.
        self._series: dict[str, list[Bar]] = {}
        self._series_lock = threading.RLock()
        #: A disposable side folder inside the store. Its files are not
        #: `YYYY-MM-DD.ndjson`, so they are never mistaken for a day.
        self._series_dir = self.root / ".series"

    # ------------------------------------------------------------ addresses
    def day_path(self, day: date | str) -> Path:
        text = day.isoformat() if isinstance(day, date) else str(day)
        return self.root / f"{text}.ndjson"

    # -------------------------------------------------------------- reading
    def days(self) -> list[str]:
        """Every stored day, oldest first."""
        if not self.root.is_dir():
            return []
        try:
            stamp = self.root.stat()
        except OSError:
            return []
        key = (stamp.st_mtime_ns, stamp.st_size)
        cached = self._day_list
        if cached is not None and cached[0] == key:
            return list(cached[1])
        found = []
        for entry in self.root.iterdir():
            if entry.is_file() and entry.suffix == ".ndjson" \
                    and len(entry.stem) == 10:
                try:
                    date.fromisoformat(entry.stem)
                except ValueError:
                    continue
                found.append(entry.stem)
        found.sort()
        self._day_list = (key, found)
        return list(found)

    def read(self, day: date | str, *, cache: bool = True) -> dict[str, dict]:
        """The day's rows as a symbol -> row map, or {} when never stored.

        A whole-store walk such as the long daily index proxy passes
        ``cache=False``: it needs every day once, and keeping every day's
        rows would hold the whole decade in memory for no later reader.
        """
        text = day.isoformat() if isinstance(day, date) else str(day)
        found = self._read_cache.get(text)
        if found is not None:
            return found
        path = self.day_path(text)
        rows = self._read_file(path)
        if cache:
            self._read_cache[text] = rows
        return rows

    def prune(self, before: date) -> list[str]:
        """Drop every day older than ``before``, oldest side of the window.

        The store is a rolling ten-year window, so its first day moves forward
        as the market's clock does: a store that begins 2016-10-30 on 30 Oct
        2026 begins 2016-10-31 the next day. The removed day files are gone,
        not archived, because a window that keeps one day longer every day
        would never forget anything again; the owner's decade dataset stays
        in its import source if this ever has to be re-read.
        """
        cut = before.isoformat()
        removed: list[str] = []
        for text in self.days():
            if text >= cut:
                break
            try:
                self.day_path(text).unlink()
            except OSError:
                continue
            self._read_cache.pop(text, None)
            removed.append(text)
        if removed:
            self._day_list = None
            self._series.clear()
        return removed

    def _read_file(self, path: Path) -> dict[str, dict]:
        if not path.is_file():
            return {}
        rows: dict[str, dict] = {}
        for number, line in enumerate(path.open("r", encoding="utf-8"), 1):
            text = line.strip()
            if not text:
                continue
            try:
                row = json.loads(text)
            except ValueError as exc:
                raise ValueError(
                    f"{path.name} line {number} is not a stored EOD row: {exc}"
                ) from exc
            symbol = str(row.get("symbol", "")).upper()
            if symbol:
                rows[symbol] = row
        return rows

    def series(self, symbol: str) -> list[Bar]:
        """Every banked daily bar for one symbol, oldest first.

        A daily chart is one scrip's decade; the day files hold the whole
        market. This folds the symbol once, keeps the result in memory, and
        writes it beside the days so the first request after a restart reads
        one small file instead of parsing every scrip's row for every day.
        """
        key = symbol.strip().upper()
        with self._series_lock:
            found = self._series.get(key)
            if found is not None:
                return found
            bars = self._read_pack(key)
            if bars is None:
                bars = self._fold_series(key)
                self._write_pack(key, bars)
            self._series[key] = bars
            return bars

    def _ready_marker(self) -> Path | None:
        days = self.days()
        if not days:
            return None
        return self._series_dir / f"ready.{days[-1]}.{len(days)}"

    def pack_ready(self) -> bool:
        """True when every banked day is already folded into packs.

        The service warms this store on a background thread at startup. Once
        the whole store has been packed there is nothing to warm: the daily
        rung reads a symbol's own pack, and re-parsing every day behind it
        would only take the CPU the first chart is waiting for.
        """
        marker = self._ready_marker()
        if marker is None:
            return False
        try:
            return marker.is_file()
        except OSError:
            return False

    def write_packs(self) -> int:
        """Fold every symbol in the newest day into its own pack.

        Called by the service's warm pass, which has just read every day into
        memory anyway: writing the packs there is what makes the next start
        skip that read entirely. Returns how many packs were written.
        """
        days = self.days()
        if not days:
            return 0
        try:
            newest = self.read(days[-1])
        except (OSError, ValueError):
            return 0
        written = 0
        for symbol in newest:
            key = symbol.strip().upper()
            # Written straight to its pack, never memoised: a whole market's
            # series held for a warm pass would cost hundreds of megabytes to
            # save a read that has already happened.
            bars = self._read_pack(key)
            if bars is None:
                bars = self._fold_series(key)
                self._write_pack(key, bars)
            if bars:
                written += 1
        marker = self._ready_marker()
        if marker is not None:
            try:
                marker.parent.mkdir(parents=True, exist_ok=True)
                marker.write_text(f"{days[-1]} {len(days)}\n", encoding="utf-8")
            except OSError:
                return written
            # A marker for an older day list names a pack set that is gone.
            try:
                for old in marker.parent.glob("ready.*"):
                    if old != marker:
                        old.unlink(missing_ok=True)
            except OSError:
                return written
        return written

    def _pack_path(self, symbol: str) -> Path | None:
        days = self.days()
        if not days:
            return None
        return self._series_dir / f"{symbol}.{days[-1]}.{len(days)}.json"

    def _read_pack(self, symbol: str) -> list[Bar] | None:
        path = self._pack_path(symbol)
        if path is None or not path.is_file():
            return None
        try:
            stored = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(stored, list):
            return None
        bars: list[Bar] = []
        for item in stored:
            try:
                day, o, h, l, c, v = item
                bar = eod_bar(date.fromisoformat(str(day)),
                              {"o": o, "h": h, "l": l, "c": c, "v": v})
            except (TypeError, ValueError):
                return None
            if bar is not None:
                bars.append(bar)
        return bars

    def _fold_series(self, symbol: str) -> list[Bar]:
        bars: list[Bar] = []
        for day_text in self.days():
            try:
                day = date.fromisoformat(day_text)
            except ValueError:
                continue
            banked = self.bar(day, symbol)
            if banked is not None:
                bars.append(banked)
        return bars

    def _write_pack(self, symbol: str, bars: list[Bar]) -> None:
        path = self._pack_path(symbol)
        if path is None:
            return
        payload = [[bar.t[:10], bar.o, bar.h, bar.l, bar.c, bar.v]
                   for bar in bars]
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            _atomic_write_text(path,
                               json.dumps(payload, separators=(",", ":")))
        except OSError:
            return
        # A pack named for an older day list is dead weight: the reader only
        # opens the one that matches today's days, so drop the rest.
        try:
            for old in path.parent.glob(f"{symbol}.*.json"):
                if old != path:
                    old.unlink(missing_ok=True)
        except OSError:
            return

    def bar(self, day: date, symbol: str) -> Bar | None:
        """The day's own daily bar for one symbol, or None without a row.

        The minute is the day at noon Karachi, a calendar position rather
        than a trading moment: calendar bars group by the Karachi date, so
        noon keeps the bar inside its own day whatever the session clock.
        """
        row = self.read(day).get(symbol.strip().upper())
        if row is None:
            return None
        return eod_bar(day, row)

    # -------------------------------------------------------------- writing
    def save(self, day: date, rows: list[dict]) -> int:
        """Write the day whole, atomically, sorted by symbol."""
        kept = [row for row in rows if row.get("o") is not None
                and row.get("h") is not None and row.get("l") is not None
                and row.get("c") is not None]
        if not kept:
            return 0
        lines = [
            json.dumps({
                "symbol": row["symbol"],
                "o": row.get("o"), "h": row.get("h"),
                "l": row.get("l"), "c": row.get("c"),
                "v": row.get("v"),
            }, separators=(",", ":"))
            for row in sorted(kept, key=lambda row: row["symbol"])
        ]
        path = self.day_path(day)
        path.parent.mkdir(parents=True, exist_ok=True)
        _atomic_write_text(path, "\n".join(lines) + "\n")
        stamp = day.isoformat() if isinstance(day, date) else str(day)
        self._read_cache.pop(stamp, None)
        # The day list and every packed series are stale the moment a day is
        # written: a new day is one more bar in every symbol's series.
        self._day_list = None
        self._series.clear()
        return len(kept)


def _atomic_write_text(path: Path, text: str) -> None:
    handle, temporary = tempfile.mkstemp(
        dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def eod_bar(day: date, row: dict) -> Bar | None:
    """One stored row back into the contract's own Bar, at calendar noon.

    The exchange's history table occasionally publishes a row whose high is
    below its own open or close. The contract refuses such a bar rather than
    drawing one, and refusing the whole catalogue over it would hide every
    other scrip in the session. The malformed row is therefore skipped for
    that symbol and day; the absence is honest, and the rest of the market
    still charts.
    """
    moment = law._at(day, (12, 0))
    try:
        return Bar.build(t=moment.isoformat(timespec="milliseconds"),
                         o=row["o"], h=row["h"], l=row["l"], c=row["c"],
                         v=row.get("v") or 0.0)
    except ContractError:
        return None


def import_csv(store: EodStore, file: Path) -> dict:
    """Fold an ``eod_dataset`` CSV into the store, one day whole.

    The columns are the dataset's own ``date,symbol,open,high,low,close,
    volume``. A file named ``.gz`` is read decoded; anything else is read
    plain. A day the store already holds is skipped untouched - the store is
    written once-and-never-edited, so an exchange-fetched day beats the
    dataset's copy of the same day, and no stored day is rewritten here.
    A row whose OHLC is absent is dropped by ``save`` (its own law), so a
    day of nothing but absent rows is counted as empty rather than stored.

    Returns a small summary: day groups seen, groups stored, skipped.
    """
    opener = gzip.open if file.suffix == ".gz" else open  # type: ignore[assignment]
    days: dict[str, list[dict]] = {}
    with opener(file, "rt", encoding="utf-8", newline="") as stream:
        rows = csv.DictReader(stream)
        for row in rows:
            day_text = (row.get("date") or "").strip()
            symbol = (row.get("symbol") or "").strip().upper()
            if not day_text or not symbol:
                continue
            try:
                date.fromisoformat(day_text)
            except ValueError:
                continue
            numbers: list[float] = []
            for name in ("open", "high", "low", "close"):
                value = (row.get(name) or "").strip()
                numbers.append(float(value) if value else float("nan"))
            volume_text = (row.get("volume") or "").strip()
            volume = float(volume_text) if volume_text else 0.0
            days.setdefault(day_text, []).append({
                "symbol": symbol,
                "o": numbers[0], "h": numbers[1], "l": numbers[2],
                "c": numbers[3], "v": volume,
            })
    stored = 0
    skipped = 0
    empty = 0
    for day_text in sorted(days):
        if store.read(day_text):
            skipped += 1
            continue
        if store.save(date.fromisoformat(day_text), days[day_text]) == 0:
            empty += 1
            continue
        stored += 1
    return {"groups": len(days), "stored": stored,
            "skipped": skipped, "empty": empty}


def weekday_range(start: date, end: date) -> list[date]:
    """Inclusive calendar range, oldest first, Saturdays removed.

    Pakistan trades Monday-Friday (and, rarely, a shifted session the
    exchange itself announces); a Sunday cannot be skipped in code because a
    shifted session can land on almost any day, so the honest rule is: ask
    the server, keep what it answers, skip empty answers. Saturday is the
    one day the exchange never opens, so it is the one day the loop saves.
    """
    days: list[date] = []
    step = start
    while step <= end:
        if step.weekday() != 5:  # 5 is Saturday.
            days.append(step)
        step = step + timedelta(days=1)
    return days


def backfill(store: EodStore, *, session=None, key: str | None = None,
             key_fetcher=None, first: date, last: date,
             ledger: Ledger | None = None, progress=None) -> dict:
    """Backfill a range of days, newest last, skipping stored days.

    Returns a small summary dict: fetched, skipped-closed, already-stored,
    failed. Each fetched day is banked before the next request, so an
    interrupted run resumes without re-reading anything it got.
    """
    if session is None:
        session = fetch.Session(headers={
            "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                           "AppleWebKit/537.36 (KHTML, like Gecko) "
                           "Chrome/124.0 Safari/537.36"),
        })
    ledger = ledger or Ledger()
    stored = 0
    closed = 0
    failed = 0
    already = 0
    key_fetcher = key_fetcher or (lambda: request_key(session))
    for day in weekday_range(first, last):
        if store.read(day):
            already += 1
            continue
        try:
            key, rows = fetch_day(day, session=session, key=key,
                                  key_fetcher=key_fetcher)
            ledger.record_attempt()
        except UpstreamError as exc:
            failed += 1
            if progress:
                progress(f"{day.isoformat()}: {exc}")
            continue
        if not rows:
            closed += 1
            continue
        kept = store.save(day, rows)
        stored += 1
        if progress:
            progress(f"{day.isoformat()}: {kept} scrips")
    return {"stored": stored, "closed": closed, "already": already,
            "failed": failed, "ledger": ledger}


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="charts.eod",
        description="Backfill the PSX historical-data day tables into the "
                    "per-day EOD store.")
    commands = parser.add_subparsers(dest="command", required=True)
    fill = commands.add_parser("backfill", help="a range of days, politely")
    fill.add_argument("--from", dest="first", type=date.fromisoformat,
                      default=None,
                      help="first day (default: 370 days back from last)")
    fill.add_argument("--to", dest="last", type=date.fromisoformat,
                      default=None,
                      help="last day (default: yesterday)")
    fill.add_argument("--root", default=None,
                      help="store root (default: data/eod)")
    day_cmd = commands.add_parser("day", help="one day")
    day_cmd.add_argument("day", type=date.fromisoformat)
    day_cmd.add_argument("--root", default=None)
    import_cmd = commands.add_parser(
        "import-csv",
        help="fold a dataset CSV (date,symbol,o,h,l,c,v) into the store")
    import_cmd.add_argument("file", type=Path)
    import_cmd.add_argument("--root", default=None)
    args = parser.parse_args()

    store = EodStore(args.root or (ROOT / "data" / "eod"))
    if args.command == "import-csv":
        summary = import_csv(store, args.file)
        print(f"import {args.file}: {summary['stored']} days stored, "
              f"{summary['skipped']} already, {summary['empty']} empty, "
              f"of {summary['groups']} day groups")
        return 0
    if args.command == "day":
        rows = fetch_day(args.day)[1]
        kept = store.save(args.day, rows)
        print(f"{args.day.isoformat()}: {kept} scrips"
              if kept else f"{args.day.isoformat()}: closed (no rows)")
        return 0

    last = args.last or law.now_karachi().date() - timedelta(days=1)
    first = args.first or last - timedelta(days=370)
    print(f"backfill {first.isoformat()} .. {last.isoformat()} "
          f"into {store.root}")
    summary = backfill(
        store, first=first, last=last,
        progress=lambda line: print(line, flush=True))
    print(f"done: {summary['stored']} days stored, "
          f"{summary['closed']} closed, {summary['already']} already, "
          f"{summary['failed']} failed")
    return 0 if summary["failed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
