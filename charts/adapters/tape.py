"""The broker tape adapter: this project's own one-minute bars, for any day.

The tape is the only source in this system with genuine intraday prices: the
read-only MKT-FEED recorder banks the venue's prints, and
``src/data/tape_bars.py`` turns them into one-minute open/high/low/close bars
with the venue's own running volume counter differenced per minute. Nothing
here re-implements any of that. The adapter wraps it, caches the built day,
and reports the tape's own honesty notes (a symbol that started late, a
minute the tape could not price, a counter reset) straight into the chart
payload.

A quiet minute leaves no print, so the recording can hold a hole where the
venue's chart holds a flat candle. The service closes that hole from the
venue's own one-minute history (``charts/scstrade.py``) for the chart it is
drawing, and takes the venue's published day high and low for the day's
range, so a session is drawn complete and its low is the broker's own low.

Three things make this adapter usable at any hour of any day, which is what a
charting service is actually for:

* **Any session, not just today.** ``history`` takes a day. A finished session
  is served from the durable archive (``charts/archive.py``) when it has been
  written, and otherwise is built from that day's own capture file and then
  archived, so the second look at a session costs nothing and needs no
  recorder running.
* **Today is served live.** Today's capture is fresher than anything written
  to disk earlier, so today is always built from the file, and the archive is
  only consulted for today when the capture is unreadable (a moved recording,
  a fresh checkout, a machine that was reinstalled). That fallback is the
  difference between an empty chart at 02:00 and yesterday's real prices.
* **Where the data lives is configurable, and named in the answer.** The
  capture directory, the archive directory and the universe file are all
  resolved in a documented order, and whichever one answered is reported, so
  a chart never shows bars without saying which file they came from.

Caching matters: building a day is a pass over a capture file that has
measured 44 MB in a real session, and a live chart polls. The cache key is
the file's identity (path, size, modification time in nanoseconds), so a
recorder appending rows invalidates it exactly when the file changes and not
on a timer.
"""

from __future__ import annotations

import json
import math
import sys
import threading
import time
from collections.abc import Sequence
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from src.data import index_feed  # noqa: E402
from src.data import tape_bars  # noqa: E402
from src.data import tick_volume  # noqa: E402
from src.data.sessions import (  # noqa: E402
    now_karachi, session_bands, session_finished as clock_session_finished,
)

from charts import resolutions as ladder
from charts.indices import IndexStore  # noqa: E402

from charts.archive import (  # noqa: E402
    DEFAULT_ARCHIVE_DIR, DEFAULT_CAPTURE_DIRS, SessionArchive,
    capture_candidates, identify,
)
from charts.adapters.base import Capabilities  # noqa: E402
from charts.candle_cache import CandleCache, CacheError  # noqa: E402
from charts.pane_cache import PaneCache, PaneCacheError  # noqa: E402
from charts.contract import (  # noqa: E402
    RESOLUTION_MINUTE, SOURCE_TAPE, Bar, ContractError, SourceInfo,
)
from charts import psx_intraday  # noqa: E402
from charts import scstrade  # noqa: E402
from charts.eod import EodStore, decade_start  # noqa: E402
from charts.deep_history import DeepHistory  # noqa: E402
from charts.ratelimit import UpstreamError  # noqa: E402

#: The KMIALL universe shipped with this repository. A deployment without it
#: can still be read, because the tape itself names the symbols it carries;
#: see `symbols_in_capture`.
UNIVERSE_CANDIDATES = (ROOT / "src" / "data" / "universe_kmiall.json",)

#: The historical alias, kept because the entry point and the tests name it.
UNIVERSE = UNIVERSE_CANDIDATES[0]

SOURCE = SourceInfo(
    id=SOURCE_TAPE,
    label="broker MKT-FEED tape (prints for open, high, low, close; the "
          "venue's own running volume counter)",
    delay_seconds=0,
    note="read-only subscription; the venue's own counter for volume",
)

SOURCE_ARCHIVE = SourceInfo(
    id=SOURCE_TAPE,
    label="broker MKT-FEED tape, archived session (this project's own file)",
    delay_seconds=0,
    note="read from the durable session archive on disk; the session is "
         "closed, so nothing in it can change",
)

#: The two index names the owner asked for. The exchange's own levels come
#: from the capture's EXS-FEED index frames (src/data/index_feed.py): the
#: same read-only recording the tape reads banks the real published KSE100
#: and all-shares index several times a minute. When a session's capture
#: holds no index frames, the service falls back to computing an equal-weight
#: proxy from the session's own constituents and says so in every payload.
INDEX_KSE100 = "KSE100"
INDEX_KMIALLSHR = "KMIALLSHR"
INDEX_SYMBOLS = (INDEX_KSE100, INDEX_KMIALLSHR)

#: Which stored deep rung answers each chart rung. The deep store keeps the
#: feed's own 5, 15 and 60 minute series; 30m and 4h are folded from the rung
#: directly beneath them, by the same rule every other fold uses.
DEEP_SOURCE_RUNGS: dict[str, str] = {
    "5m": "5m", "10m": "5m", "15m": "15m", "30m": "15m",
    "1h": "1h", "4h": "1h",
}
#: The indexes this service exposes as charts. The all-shares index is the
#: universe, not a chart: its member scrips are the charts, and the index row
#: only duplicated the catalogue. The parser still understands ALLSHR frames
#: for an older capture, but the served catalogue, the warmer and the health
#: answer name KSE100 alone.
SERVED_INDEX_SYMBOLS = (INDEX_KSE100,)
INDEX_WEIGHT_LIMIT = 100

#: Owner order 2026-12-12: the catalogue lists no scrip that trades above
#: 1200 PKR and none that trades below 17 PKR. The band is hardcoded, not a
#: setting: this is the owner's own reading list, so a scrip outside it is not
#: shown at all, and the watchlist, the screener and every count built from
#: the catalogue never mention that scrip. The two ends stay listed, because
#: the order names "above" and "below".
PRICE_BAND_PKR = (17.0, 1200.0)


def in_price_band(price: float | None) -> bool:
    """Whether a scrip's session price sits inside the owner's band.

    A scrip with no measured price stays listed: the band hides a price the
    reader can see, and a name that printed nothing this session has no price
    to judge. The price is the session's own close, which is the number the
    reader compares against the venue's screen.
    """
    if price is None:
        return True
    low, high = PRICE_BAND_PKR
    return low <= price <= high


SOURCE_INDEX = SourceInfo(
    id="exchange_index",
    label="the exchange's own published index, banked from the broker "
          "feed's EXS-FEED frames or the chart datafeed's index minutes",
    delay_seconds=0,
    note="the level is the exchange's own: value, session high and low and "
         "the day's change come from the published index minutes the "
         "recorder or the chart datafeed delivered",
)

SOURCE_INDEX_PROXY = SourceInfo(
    id="computed_index",
    label="computed index proxy from this session's tape constituents "
          "(not the exchange's official index)",
    delay_seconds=0,
    note="no index frame was banked for this session, so KSE100 is the "
         "equal-weight return of the session's 100 largest constituents by "
         "traded value; KMIALLSHR is the equal-weight return of every symbol "
         "the tape printed. The level starts at 1000 at the first bucket of "
         "each session; this is a chart of the session's own breadth, never "
         "an official index level.",
)


def _bar_in_session(bar: Bar) -> bool:
    """True when this bar's stamp sits inside one of the day's bands."""
    try:
        return ladder.in_session(datetime.fromisoformat(bar.t))
    except ValueError:
        return False

#: A guard against a corrupt file that would otherwise name millions of
#: symbols: a capture cannot honestly carry more than this.
MAX_DERIVED_SYMBOLS = 5000


#: The key names a symbol catalogue is written under, lowercased for
#: comparison. The tracked KMIALL snapshot writes ``symbol``; a hand-made list
#: may write ``SYMBOL`` or ``scrip``; a research export may write ``ticker``.
#: All of them are the same fact, and reading only one of them is how a chart
#: silently finds nothing in a file that was right there.
SYMBOL_KEYS = ("symbol", "scrip", "ticker", "code")


def _symbols_from(raw) -> list[str]:
    """Symbols out of any shape a catalogue file is actually written in.

    A list of names, a list of records (any of ``SYMBOL_KEYS``, in any case),
    or a mapping of name to anything. It never invents a symbol and never
    stringifies a record: a record with no recognisable key contributes
    nothing, which is the honest reading of a file this service cannot use.
    """
    if isinstance(raw, dict):
        if any(key in raw for key in ("symbols", "universe", "members")):
            for key in ("symbols", "universe", "members"):
                if key in raw:
                    return _symbols_from(raw[key])
        items = list(raw.items())
    elif isinstance(raw, (list, tuple, set)):
        items = [(None, item) for item in raw]
    else:
        return []

    seen: list[str] = []
    for key, item in items:
        symbol = ""
        if isinstance(item, dict):
            lowered = {str(name).lower(): value for name, value in item.items()}
            for candidate in SYMBOL_KEYS:
                value = lowered.get(candidate)
                if isinstance(value, str) and value.strip():
                    symbol = value
                    break
        elif isinstance(item, str):
            symbol = item
        if not symbol and isinstance(key, str):
            # A catalogue written as ``{symbol: record}`` names the symbol in
            # its key, which is just as much a symbol list as a list of rows.
            symbol = key
        # A catalogue may spell a symbol the way the feed does, ``OGDC:REG``;
        # the market suffix is not part of the symbol.
        symbol = symbol.strip().upper().split(":", 1)[0].strip()
        if symbol and symbol.isalnum() and symbol not in seen:
            seen.append(symbol)
    return seen


def read_universe(path: Path | None = None,
                  candidates: tuple[Path, ...] | list[Path] | None = None,
                  ) -> list[str]:
    """The symbols this deployment knows about, tolerantly read.

    ``path`` pins one file. With no argument, the documented candidates are
    tried in order and the first file that yields symbols wins. An empty answer
    is a real answer: the caller falls back to the symbols the tape itself
    carried, which is the honest list for a session.
    """
    tried = [path] if path is not None else list(candidates or UNIVERSE_CANDIDATES)
    for candidate in tried:
        symbols = _symbols_from(_read_json(candidate))
        if symbols:
            return symbols
    return []


def _read_json(path: Path | None):
    if path is None:
        return None
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def symbols_in_capture(path: Path,
                       limit: int = MAX_DERIVED_SYMBOLS) -> list[str]:
    """The symbols a capture file actually carries, from its own rows.

    This is the last resort when no universe file can be read, and it is
    honest rather than clever: the symbols it returns are exactly the ones the
    tape printed, parsed by the one module that already knows the capture
    format (``src/data/tick_volume.py``), so the bar builder and this listing
    can never disagree about what a row means.
    """
    found: set[str] = set()
    try:
        for row in tick_volume.iter_ticks(path):
            symbol = str(row.get("scrip", "")).split(":", 1)[0].strip().upper()
            if symbol:
                found.add(symbol)
            if len(found) >= limit:
                break
    except Exception:  # noqa: BLE001 - a listing may not kill a chart
        return sorted(found)
    return sorted(found)


def eod_index_daily(store: EodStore, symbol: str, *,
                    start: date | None = None) -> list[Bar]:
    """A decade-length, transparent daily index proxy from the EOD rows.

    The exchange's daily table carries stocks, not index levels. The real
    published KSE100 level is read from the EXS-FEED frames while a capture
    still holds them; this function is the only honest way to extend the
    calendar back before that recording began. It is an equal-weight return
    series, not a back-calculation of the exchange's own weighting:

    * KMIALLSHR uses every scrip with a previous close in the day's rows;
    * KSE100 uses the ``INDEX_WEIGHT_LIMIT`` scrips with the largest traded
      value that day, matching the intraday proxy's own rule;
    * a scrip enters on the day after its first banked row, so a new listing
      cannot contribute a return it never had;
    * the first banked day sets the level to 1000, and each later day compounds
      the selected members' equal-weight close-to-close return.

    The caller splices the exchange's own banked chain over the recent end.
    Nothing here labels the result official; the chart payload and the symbol
    notes carry that distinction.
    """
    wanted = symbol.strip().upper()
    if wanted not in INDEX_SYMBOLS:
        return []
    floor = start.isoformat() if start is not None else ""
    days = [text for text in sorted(store.days())
            if not floor or text >= floor]
    if not days:
        return []
    previous: dict[str, float] = {}
    level = 1000.0
    out: list[Bar] = []
    for text in days:
        try:
            rows = store.read(text, cache=False)
        except (OSError, ValueError):
            continue
        priced: list[tuple[str, dict[str, float]]] = []
        for name, row in rows.items():
            try:
                opened = float(row.get("o"))
                high = float(row.get("h"))
                low = float(row.get("l"))
                close = float(row.get("c"))
                volume = max(0.0, float(row.get("v") or 0.0))
            except (TypeError, ValueError):
                continue
            if min(opened, high, low, close) <= 0:
                continue
            priced.append((name, {
                "o": opened, "h": high, "l": low, "c": close, "v": volume,
            }))
        if not priced:
            continue
        first = not previous
        members: list[tuple[str, dict[str, float], float]] = []
        for name, row in priced:
            base = row["c"] if first else previous.get(name)
            if base is None or base <= 0:
                # A first banked row has no return today; it enters tomorrow.
                previous[name] = row["c"]
                continue
            members.append((name, row, base))
        if not members:
            continue
        if wanted == INDEX_KSE100:
            members.sort(
                key=lambda item: item[1]["c"] * item[1]["v"], reverse=True)
            members = members[:INDEX_WEIGHT_LIMIT]
        count = len(members)
        open_ratio = sum(row["o"] / base for _, row, base in members) / count
        high_ratio = sum(row["h"] / base for _, row, base in members) / count
        low_ratio = sum(row["l"] / base for _, row, base in members) / count
        close_ratio = sum(row["c"] / base for _, row, base in members) / count
        opened = level * open_ratio
        closed = level * close_ratio
        high = max(level * high_ratio, opened, closed, level * low_ratio)
        low = min(level * low_ratio, opened, closed, level * high_ratio)
        if not all(math.isfinite(value) for value in
                   (opened, high, low, closed)) or low <= 0:
            continue
        volume = sum(row["v"] for _, row, _ in members)
        out.append(Bar.build(
            t=f"{text}T12:00:00+05:00",
            o=round(opened, 4), h=round(high, 4),
            l=round(low, 4), c=round(closed, 4),
            v=round(volume, 4)))
        for name, row in priced:
            previous[name] = row["c"]
        level = closed
    return out


def _previous_close(rows: dict[str, dict], symbol: str) -> float | None:
    """One symbol's previous close from a stored daily table, or None."""
    row = rows.get(symbol.strip().upper())
    if row is None:
        return None
    close = row.get("c")
    if close is None:
        return None
    try:
        value = float(close)
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def merge_venue_minutes(bars: list[Bar],
                        venue: list[Bar]) -> tuple[list[Bar], int, int]:
    """Fill a session's missing minutes from the venue's own minute series.

    The recording holds only the minutes the tape observed, and the venue
    prints nothing at all in a quiet minute, so the same minute can be absent
    from both: PPL on 2026-12-11 had no row at 10:44 and no bar either. The
    venue's own one-minute history holds a bar for every minute of its
    session - a flat one with zero volume when nothing traded - and it is the
    series the broker's own chart draws, so it is the honest filler.

    A minute the recording already holds keeps its open, close and volume:
    those are the tape's measured prints. It takes the venue's high or low
    only when the venue recorded a wider one, so the candle shows the print
    the tape never carried (PRL printed 79.95 in the 11:48 minute and no
    observation of the tape held it) and the day's range is the venue's.

    Returns the merged series, the minutes added and the minutes widened.
    """
    held = {bar.t: bar for bar in bars}
    added = widened = 0
    for bar in venue:
        found = held.get(bar.t)
        if found is None:
            held[bar.t] = bar
            added += 1
            continue
        high = max(found.h, bar.h)
        low = min(found.l, bar.l)
        if high > found.h + 1e-9 or low < found.l - 1e-9:
            held[bar.t] = Bar.build(t=found.t, o=found.o, h=high, l=low,
                                    c=found.c, v=found.v,
                                    synthetic=found.synthetic)
            widened += 1
    return sorted(held.values(), key=lambda bar: bar.t), added, widened


class TapeSource:
    """One session's broker tape, exposed as minute bars, by day."""

    name = SOURCE_TAPE

    def __init__(self, *, clock=now_karachi, universe_path: Path | None = None,
                 capture_dirs=None, archive_dir: Path | str | None = None,
                 eod_dir: Path | str | None = None,
                 indices_dir: Path | str | None = None,
                 cache_path: Path | str | None = None,
                 pane_cache_path: Path | str | None = None,
                 deep_dir: Path | str | None = None,
                 day: date | str | None = None,
                 venue_fill: bool = False) -> None:
        self._clock = clock
        #: Off by default, like the cache: a test or an embedder must never
        #: discover a request to the exchange's print series or the venue's
        #: chart datafeed that it did not ask for. The long-running service
        #: turns it on.
        self._venue_fill_enabled = bool(venue_fill)
        self._universe_path = Path(universe_path) if universe_path else None
        self._capture_dirs = tuple(Path(item) for item in
                                   (capture_dirs or DEFAULT_CAPTURE_DIRS))
        self._archive = SessionArchive(archive_dir or DEFAULT_ARCHIVE_DIR)
        self._eod = EodStore(eod_dir or EodStore().root)
        self._indices = IndexStore(indices_dir)
        #: The years of coarse bars behind the minute archive. One file per
        #: scrip per rung, because a per-session archive cannot hold years of
        #: history for the whole universe.
        self._deep = DeepHistory(deep_dir)
        #: The disposable candle cache, or None when the caller did not ask
        #: for one. Off is the library default on purpose: a test or an
        #: embedder must never discover a cache file it did not name, and the
        #: command line turns it on only for the long-running service, where
        #: not re-walking a capture is the whole point.
        self._candle_cache = (CandleCache(cache_path)
                              if cache_path is not None else None)
        #: The side panels' finished-session folds. Same off-by-default rule
        #: as the candle cache: never discover a runtime file a caller did not
        #: name. Only the long-running service turns it on.
        self._pane_cache = (PaneCache(pane_cache_path)
                            if pane_cache_path is not None else None)
        # A calendar rung reads every banked EOD day, and a decade's worth is
        # a few seconds of first-request file reads on the machine running
        # this. Warming the store as the service wakes costs one background
        # pass, so the owner's first daily chart is not the one that pays it.
        eod_warm = self._eod
        threading.Thread(
            target=self._warm_eod,
            args=(eod_warm, self._candle_cache is not None),
            daemon=True, name="eod-warmup").start()
        self._day_override = _as_date(day)
        self._cache: dict[str, tuple[tuple, "tape_bars.TapeBars"]] = {}
        #: Concurrent API workers can ask for the same newly appended file at
        #: once; only one of them should pay the full parse cost.
        self._cache_lock = threading.RLock()
        #: The last catalogue-with-facts answer, with the key and moment it was
        #: measured at. See ``_facts_answer``.
        self._facts_cache: tuple[tuple, float, list[dict]] | None = None
        #: The owner's band judge: the newest stored daily closes per symbol
        #: and the day before's, kept with the day they came from. See
        #: ``band_prices``.
        self._band_cache: tuple[str, dict[str, float], dict[str, float]] | None = None
        #: The index-only decade build reads every EOD day. Keep it per
        #: symbol, keyed by the store's day identity, so opening KSE100 and
        #: then KMIALLSHR does not re-read the same files.
        self._eod_index_cache: dict[str, tuple[tuple, list[Bar]]] = {}
        #: Rolling book-only observations from the current snapshot cycle.
        #: Kept separate from the full OHLCV day build: refreshing one order
        #: book must not rebuild every symbol's minute bars from a 50 MB file.
        self._book_cache: dict[str, tuple[tuple, dict[str, dict]]] = {}
        #: In-progress scanners for each live capture; serializes incremental
        #: reads without making requests for unrelated days wait on each other.
        self._book_locks: dict[str, threading.Lock] = {}
        self._derived: dict[str, list[str]] = {}
        #: Immutable archive rows, cached per (day, symbol, manifest stamp).
        #: A finished session never changes, but a rebuilt archive does: the
        #: stamp in the key is what makes a rebuild visible to this process.
        self._bars_cache: dict[tuple[str, str, int, int], list[Bar]] = {}
        #: Sub-minute bars, built incrementally per capture identity and
        #: resolution. The value is a state dict, not a plain pair: a live
        #: capture grows every minute, and re-reading only the appended bytes
        #: (plus the per-symbol volume counters carried across parses) is
        #: what keeps a one-second chart cheap on the machine running this.
        self._ticks: dict[str, dict] = {}
        #: The filled one-second/ten-second ladder per (day, resolution,
        #: symbol), keyed by the tape's own last observed moment: a second the
        #: tape lived but the symbol never printed shows the last price flat
        #: with no volume, exactly the way a second-based chart reads.
        self._filled: dict[tuple[str, str, str], tuple[datetime | None, list[Bar]]] = {}
        #: The exchange's own index minutes, cached per capture identity.
        #: Keyed like the tape cache: a growing live file has a new
        #: (day, path, size, mtime), so today's newest frames arrive.
        self._index_cache: dict[str, tuple[tuple, dict[str, list[Bar]]]] = {}
        #: Which rail answered each session's index minutes: the capture's
        #: EXS-FEED frames or the stored chart datafeed day. The notes use it
        #: so the words always name the file the chart really read.
        self._index_origin: dict[tuple[str, str], str] = {}
        #: Order-print reports, cached per (day, symbol) file identity, the
        #: same identity rule the bar and index caches use.
        self._prints_cache: dict[tuple[str, str], tuple[tuple, dict]] = {}
        #: The whole session's buy/sell split per symbol, cached per day on
        #: the capture's identity so a growing live file is re-read.
        self._flow_cache: dict[str, tuple[tuple, list[dict]]] = {}
        #: Streaming folds behind the print ledger, the whole-session flow
        #: and the per-minute delta. Each keeps its own byte offset and the
        #: per-symbol walk state, so a one-second cadence costs one appended
        #: tail read - the same law the book scanner and the sub-minute bar
        #: cache already obey. Keyed by day (and symbol); a replaced or
        #: truncated capture rebuilds from zero.
        self._flow_state: dict[str, dict] = {}
        self._prints_state: dict[tuple[str, str], dict] = {}
        self._delta_state: dict[tuple[str, str], dict] = {}
        #: Per-minute buy/sell volume for one symbol, cached like the prints.
        self._delta_cache: dict[tuple[str, str], tuple[tuple, list[dict]]] = {}
        #: The exchange's own print bars for the current session, per symbol.
        #: Keyed by (day, symbol); the value carries the moment it was read so
        #: a live chart refreshes at most once a minute and a chart that is
        #: not being looked at never fetches at all.
        self._exchange_minutes: dict[tuple[str, str], tuple[float, list[Bar]]] = {}
        self._exchange_lock = threading.Lock()
        #: Minutes the exchange's print series contributed for a session and
        #: symbol. The recording's own "it started late" caveats are stale
        #: for that symbol once its morning has been filled, so the notes
        #: consult this map before repeating them.
        self._exchange_fill: dict[tuple[str, str], int] = {}
        #: The venue's own one-minute history for a session, per symbol. The
        #: print series holds a bar only where something printed; this one
        #: holds a row for every minute of its session, which is what closes a
        #: hole no observation can close.
        self._venue_minutes: dict[tuple[str, str], tuple[float, list[Bar]]] = {}
        self._venue_lock = threading.Lock()
        #: Minutes the venue's minute history added, and minutes it widened to
        #: its own high or low, per session and symbol. The notes consult this
        #: before repeating a caveat the fill has already answered.
        self._venue_fill: dict[tuple[str, str], tuple[int, int]] = {}
        #: The chart datafeed's own index minutes for a session, per index.
        #: A chart opened on a session the recorder joined late holds the
        #: venue's complete morning here, refreshed at most once a minute.
        self._index_venue: dict[tuple[str, str], tuple[float, list[Bar]]] = {}
    # ------------------------------------------------------- configuration
    @property
    def archive(self) -> SessionArchive:
        return self._archive

    @property
    def capture_dirs(self) -> tuple[Path, ...]:
        return self._capture_dirs

    def session_day(self) -> date:
        """The session this adapter describes by default."""
        return self._day_override or self._clock().date()

    def today(self) -> date:
        return self._clock().date()

    def session_finished(self, day: date | str) -> bool:
        """True when this day's session, including post-market, is over."""
        session = _as_date(day)
        if session is None:
            return False
        today = self.today()
        if session < today:
            return True
        if session > today:
            return False
        return clock_session_finished(self._clock())

    def _window_start(self) -> date:
        """The oldest calendar day a read may still serve."""
        return decade_start(self.today())

    def capture_for(self, day: date | str) -> Path | None:
        """The capture file for a day, searched in the documented order."""
        session = _as_date(day)
        if session is None:
            return None
        found = capture_candidates(session, self._capture_dirs)
        return found[0] if found else None

    def live_capture_name(self, day: date | str | None = None) -> str:
        """The capture file name behind a live session, for the payload."""
        path = self.capture_for(day or self.session_day())
        return path.name if path is not None else ""

    def has_day(self, day: date | str) -> bool:
        session = _as_date(day)
        if session is None:
            return False
        return (self.capture_for(session) is not None
                or self._archive.manifest(session) is not None)

    # -------------------------------------------------------- capabilities
    def capabilities(self) -> Capabilities:
        # The tape is the one source that can answer every rung: ticks for
        # seconds, minutes for every intraday fold, and its archive for
        # daily, weekly and monthly groups.
        return Capabilities(
            source=SOURCE,
            resolutions=(RESOLUTION_MINUTE,) + tuple(
                item for item in ladder.RESOLUTION_IDS if item != "1m"),
            live=True, local=True)

    def catalog(self, day: date | str | None = None,
                facts: bool = False) -> list[dict]:
        """The universe, plus whatever the session actually saw.

        With ``facts`` each row also carries what the session itself holds for
        that symbol: how many bars, the first and last minute it printed, and
        its last close. That is what lets a watchlist say "this symbol has no
        bars in the session you are looking at" instead of showing a blank
        price, and it costs one cached pass over the tape, not one call per
        symbol.
        """
        session = _as_date(day) or self.session_day()
        # A live catalogue with no recording yet would report zero bars for
        # every symbol while the chart itself falls back to the newest stored
        # session. Facts follow the same fallback, so the watchlist and the
        # chart describe one session instead of two.
        facts_session = session
        # The universe follows the same fallback whether or not facts were
        # asked for: a bar request for a symbol the daily store knows must not
        # be refused because its row came from the calendar store rather than
        # a today capture.
        if (self.capture_for(session) is None
                and self._archive.manifest(session) is None):
            stored = [day for day in self._available_days()
                      if self._archive.symbols(day)]
            if stored:
                facts_session = stored[-1]
            elif self._eod.days():
                # No recording at all (a fresh checkout, or a weekend after
                # the archive was deleted): the daily store still holds the
                # market's own rows, and its newest day is the session the
                # watchlist can honestly describe.
                try:
                    facts_session = date.fromisoformat(self._eod.days()[-1])
                except ValueError:
                    pass
        live = (facts_session == self.session_day()
                and self.capture_for(facts_session) is not None
                and not self.session_finished(facts_session))
        if facts:
            cached = self._facts_answer(session, facts_session, live)
            if cached is not None:
                return cached
        index_rows = []
        for symbol in SERVED_INDEX_SYMBOLS:
            rail = self.source_info(symbol, day=session)
            index_rows.append({"symbol": symbol, "source": rail.id,
                               "listed": True, "index": True})
        # Every branch below is filtered by the KMIALLSHR membership: a
        # capture can carry a bond, an ETF or the month's future, and the
        # daily table carries all three, but only the member scrips are
        # charts. An explicit ``universe_path`` is the caller's own list.
        members = self._members()
        universe, _notes = self._universe_for(
            session, self.capture_for(session))
        rows = [{"symbol": symbol, "source": SOURCE_TAPE, "listed": True}
                for symbol in universe
                if not members or symbol in members]
        known = {row["symbol"] for row in rows}
        for symbol in self._archive.symbols(session):
            if members and symbol not in members:
                continue
            if symbol not in known:
                rows.append({"symbol": symbol, "source": SOURCE_TAPE,
                             "listed": False})
                known.add(symbol)
        # The daily store names every scrip that traded in its session. A
        # weekend checkout with no capture still has a market to list, so the
        # catalogue must not collapse to the index alone while hundreds of
        # real daily rows sit on disk. The rows are narrowed to the
        # KMIALLSHR membership, because the table also holds ETFs, T-bills
        # and the month's futures, none of which is a chart.
        for symbol in self._eod.read(facts_session):
            if members and symbol not in members:
                continue
            if symbol not in known:
                rows.append({"symbol": symbol, "source": "psx_eod",
                             "listed": False})
                known.add(symbol)
        try:
            tape = self._day(session)
        except UpstreamError:
            tape = None
        if tape is not None:
            for symbol in sorted(tape.bars):
                if members and symbol not in members:
                    continue
                if symbol not in known:
                    rows.append({"symbol": symbol, "source": SOURCE_TAPE,
                                 "listed": False})
                    known.add(symbol)
        if not facts:
            return [row for row in rows
                    if not self.band_excludes(row["symbol"])] + index_rows
        # The change a watchlist prints is measured against the previous
        # session's close, not this session's first print: one directory read
        # for the whole catalogue, then the daily store's own per-day cache
        # answers every symbol in it.
        previous = self._previous_eod_rows(facts_session)
        for row in rows:
            row.update(self._facts_for(facts_session, row["symbol"]))
            row["prev_close"] = _previous_close(previous, row["symbol"])
        # Owner order 2026-12-12: a scrip outside the price band is not listed
        # in the answer at all, so no surface built from the catalogue shows
        # it and no count includes it.
        rows = [row for row in rows if not self.band_excludes(row["symbol"])]
        rows.sort(key=lambda row: (not row.get("bars", 0), row["symbol"]))
        for row in index_rows:
            row.update(self._facts_for(facts_session, row["symbol"]))
            # An index has no row in the daily table: its change base is the
            # exchange's own last level of the newest day banked before this
            # session, never the equal-weight proxy, whose scale differs.
            row["prev_close"] = (_previous_close(previous, row["symbol"])
                                 or self._previous_index_close(
                                     row["symbol"], facts_session))
        # The indexes stay at the end in the wire catalogue; the UI lifts them
        # to the top where a reader expects them. Keeping the traded symbols
        # first here preserves the documented ordering for existing clients.
        answer = rows + index_rows
        self._facts_cache = (
            (session, facts_session, live, len(self._eod.days())),
            time.monotonic(), answer)
        return [dict(row) for row in answer]

    #: Seconds a live session's catalogue answer is reused. The watchlist asks
    #: every fifteen seconds, and rebuilding a whole session's facts - its
    #: tape, the breadth proxy, a fact for every scrip - costs over a second
    #: on the one CPU the chart's own request is also waiting for. A stored
    #: session never changes, so its answer is kept until the store does.
    FACTS_TTL_SECONDS = 12

    def _facts_answer(self, session: date, facts_session: date,
                      live: bool) -> list[dict] | None:
        """The last catalogue-with-facts answer, when it is still the answer."""
        cached = self._facts_cache
        if cached is None:
            return None
        key = (session, facts_session, live, len(self._eod.days()))
        if cached[0] != key:
            return None
        if live and time.monotonic() - cached[1] >= self.FACTS_TTL_SECONDS:
            return None
        return [dict(row) for row in cached[2]]

    def _eod_closes(self, day: str) -> dict[str, float]:
        """One stored day's close per symbol."""
        if not day:
            return {}
        try:
            stored = self._eod.read(day)
        except (OSError, ValueError):
            return {}
        closes: dict[str, float] = {}
        for symbol, row in stored.items():
            close = row.get("c") if isinstance(row, dict) else None
            if close is None:
                continue
            closes[symbol.strip().upper()] = float(close)
        return closes

    def _band_maps(self) -> tuple[dict[str, float], dict[str, float]]:
        """The newest stored close per symbol, and the day before's.

        Both maps come from one directory listing and are kept with the day
        they came from, so every chart on the portal is judged from the same
        two files.
        """
        try:
            days = self._eod.days()
        except OSError:
            return {}, {}
        if not days:
            return {}, {}
        newest = days[-1]
        cached = self._band_cache
        if cached is not None and cached[0] == newest:
            return cached[1], cached[2]
        closes = self._eod_closes(newest)
        previous = self._eod_closes(days[-2]) if len(days) > 1 else {}
        self._band_cache = (newest, closes, previous)
        return closes, previous

    def band_prices(self) -> dict[str, float]:
        """The newest stored daily close per symbol, for the owner's band.

        The daily store is the one place every scrip has a price without a
        tape, and its newest day is the market's last word. The band is judged
        on it, so the answer follows the prices and the membership as they
        change and no name list has to be kept by hand.
        """
        return self._band_maps()[0]

    def band_price(self, symbol: str) -> float | None:
        """The price the owner's band judges one scrip on, when it is known.

        The newest stored daily close wins. A scrip that has no row there did
        not print on the market's last word: its own last print in the newest
        session answers while that session is forming, and otherwise the
        close of the stored day before, which is the LDCP a portal prints for
        a scrip that sat out the session. A scrip with no price at all is not
        removed: there is nothing to judge.
        """
        symbol = symbol.strip().upper()
        closes, previous = self._band_maps()
        known = closes.get(symbol)
        if known is not None:
            return known
        try:
            session = self.session_day()
        except (OSError, ValueError):
            session = None
        if session is not None and self.capture_for(session) is not None:
            try:
                rows = self._minute_history(symbol, session)
            except UpstreamError:
                rows = []
            if rows:
                return rows[-1].c
        return previous.get(symbol)

    def band_excludes(self, symbol: str) -> bool:
        """Whether the owner's band removes this scrip from every surface.

        Owner order 2026-12-12: a scrip trading above 1200 PKR or below 17 PKR
        is not on this portal at all, neither in a list nor as a chart. The
        two ends themselves stay, and an index is never a scrip.
        """
        symbol = symbol.strip().upper()
        if symbol in INDEX_SYMBOLS:
            return False
        return not in_price_band(self.band_price(symbol))

    def _members(self) -> set[str]:
        """The KMIALLSHR names the catalogue is allowed to list.

        A caller that pinned ``universe_path`` owns its list (tests and a
        deliberately pinned deployment), so no second filter is applied.
        The default deployment uses the exchange's cached membership, with
        the tracked recorder universe as the offline fallback; either way a
        bond, ETF or month future from a tape or the daily table is not a
        chart.
        """
        if self._universe_path is not None:
            return set()
        from charts.universe import cached_members

        members = cached_members()
        if members:
            return members
        return set(read_universe())

    def _facts_for(self, session: date, symbol: str) -> dict:
        """What the chartable session holds for one symbol, measured.

        The catalogue used to report the raw capture's rows here, including a
        Friday's post-close prints; the chart itself filters those through the
        session law. A watchlist then said 128 bars to 12:34 while the chart
        drew 93 bars to 11:59. Facts now go through the same reader the chart
        uses, so the count, the last minute and the close are the series the
        reader will actually see.
        """
        symbol = symbol.strip().upper()
        if symbol in INDEX_SYMBOLS:
            # The chart serves the exchange's own level first (see history);
            # the watchlist must report the series the chart will actually
            # draw, so the facts go through the same reader. The computed
            # proxy is the fallback only when no index frame was banked.
            try:
                real = self._exchange_index(symbol, session, "1m")
            except UpstreamError:
                real = None
            rows = real
            if rows is None:
                try:
                    rows = self._index_intraday(symbol, session, "1m")
                except UpstreamError:
                    rows = []
            if not rows:
                # No capture and no index frame: the daily store's own rows
                # still give the index a measured calendar bar, the same one
                # a 1D chart draws from its breadth proxy.
                try:
                    daily = self._eod_index_calendar(symbol)
                except UpstreamError:
                    daily = []
                rows = [bar for bar in daily
                        if bar.t[:10] == session.isoformat()]
                return self._facts_from_rows(rows, session, daily_only=bool(rows))
            return self._facts_from_rows(rows, session)
        try:
            rows = self._minute_history(symbol, session)
        except UpstreamError:
            rows = []
        if not rows:
            # No minute tape for this day: the exchange's daily row is still
            # a measured session and gives the watchlist its open, range,
            # close and volume instead of a blank row.
            banked = (self._eod.bar(session, symbol)
                      if self.session_finished(session) else None)
            if banked is not None:
                rows = [banked]
                return self._with_venue_extremes(
                    self._facts_from_rows(rows, session, daily_only=True),
                    session, symbol)
        return self._with_exchange_day(
            self._with_venue_extremes(
                self._facts_from_rows(rows, session), session, symbol),
            session, symbol)

    def _with_exchange_day(self, facts: dict, session: date,
                           symbol: str) -> dict:
        """Put the exchange's own daily row on a finished session's facts.

        A finished intraday series can stop before the closing auction: the
        recorder died at 14:50 on 2026-12-11 and the venue's own print series
        ends at 16:29, while the exchange's daily row carries the price the
        venue calls the close (PRL 79.15, not the last minute's 79.48). The
        strip, the tile and the watchlist must print that price, so the daily
        row wins for open, high, low, close and volume; the bar count and the
        two times stay the series the chart actually draws. A session still
        forming has no closed row and keeps the tape's own price.
        """
        if not self.session_finished(session):
            return facts
        try:
            banked = self._eod.bar(session, symbol)
        except (OSError, ValueError):
            return facts
        if banked is None:
            return facts
        official = dict(facts)
        official.update(open=banked.o, high=banked.h, low=banked.l,
                        close=banked.c, volume=round(banked.v, 4))
        return official

    def _with_venue_extremes(self, facts: dict, session: date,
                             symbol: str) -> dict:
        """Put the venue's published day high and low on a symbol's facts.

        The tape carries the venue's own day high and low on every row it
        prints. The bar path can only reach a price it saw, so a scrip whose
        day low printed in a minute the recorder missed read one paisa high
        against the broker's screen (PRL 79.96 against 79.95 on 2026-12-11).
        The venue's numbers win, because they are the numbers the owner is
        comparing against; the candle that holds that print arrives with the
        venue's minute fill (see ``_with_venue_minutes``).
        """
        high = facts.get("high")
        low = facts.get("low")
        if high is None or low is None:
            return facts
        try:
            tape = self._day(session)
        except UpstreamError:
            return facts
        venue_high = getattr(tape, "day_high", {}).get(symbol)
        venue_low = getattr(tape, "day_low", {}).get(symbol)
        if venue_high is None and venue_low is None:
            return facts
        widened = dict(facts)
        if venue_high is not None and venue_high > high:
            widened["high"] = round(venue_high, 4)
        if venue_low is not None and venue_low < low:
            widened["low"] = round(venue_low, 4)
        return widened

    def _previous_eod_rows(self, session: date) -> dict[str, dict]:
        """The newest stored daily table before ``session``.

        The venue's own law is that a session's change is measured against
        the previous session's close (the LDCP a portal prints), never against
        the same session's first print. A scrip that opened higher and then
        drifted down is still up on the day, so measuring against its own open
        printed the opposite sign: PRL on 2026-12-01 opened 80.14 and traded
        79.74, which read as -0.50% beside a venue that called it +0.33%.
        An empty answer is honest and leaves the client on its open fallback.
        """
        floor = session.isoformat()
        try:
            days = self._eod.days()
        except OSError:
            return {}
        for text in reversed(days):
            if text >= floor:
                continue
            try:
                return self._eod.read(text)
            except (OSError, ValueError):
                return {}
        return {}

    @staticmethod
    def _facts_from_rows(rows: Sequence[Bar], session: date,
                         *, daily_only: bool = False) -> dict:
        """One measured report from the bars the chart will draw.

        The catalogue used to carry only the count, the two minutes and the
        last close. A TradingView-style watchlist also shows the day's change
        and its range, so the open, the measured high and low and the session's
        own volume sum ride along: the reader's previous close is the
        session's first stamp, which is exactly what this tape saw.
        """
        if not rows:
            return {"bars": 0, "first": None, "last": None, "open": None,
                    "high": None, "low": None, "close": None, "volume": None,
                    "day": session.isoformat()}
        # A daily row carries the exchange's close, not a print time. Its
        # stamp is calendar noon, so reporting it as the session's first or
        # last trade would invent a midday print the tape never carried.
        if daily_only:
            return {"bars": len(rows), "first": None, "last": None,
                    "open": rows[0].o,
                    "high": round(max(row.h for row in rows), 4),
                    "low": round(min(row.l for row in rows), 4),
                    "close": rows[-1].c,
                    "volume": round(sum(row.v for row in rows), 4),
                    "day": session.isoformat()}
        return {"bars": len(rows), "first": rows[0].t, "last": rows[-1].t,
                "open": rows[0].o,
                "high": round(max(row.h for row in rows), 4),
                "low": round(min(row.l for row in rows), 4),
                "close": rows[-1].c,
                "volume": round(sum(row.v for row in rows), 4),
                "day": session.isoformat()}

    # ---------------------------------------------------------- the universe
    def _universe_for(self, day: date, capture: Path | None) -> tuple[list[str], list[str]]:
        """The symbol list to read a capture against, and why.

        Returns ``(symbols, notes)``. The universe file wins when it can be
        read; otherwise the capture's own rows are used, with the reason
        written down, because refusing to chart a session over a missing
        symbol list would hide real prices behind a configuration detail.
        """
        symbols = read_universe(self._universe_path)
        if symbols:
            return symbols, []
        if capture is None:
            return [], []
        cached = self._derived_symbols(capture)
        if not cached:
            raise UpstreamError(
                UpstreamError.EMPTY_ACK,
                f"the KMIALL universe is missing or empty and {capture.name} "
                f"carries no readable symbol, so there is no symbol list to "
                f"read this tape against and no honest way to guess one "
                f"(SO-3; the recorder itself refuses to subscribe in this "
                f"state)")
        note = (f"no KMIALL universe file could be read, so this session's "
                f"symbols are the {len(cached)} the tape itself carried "
                f"({capture.name})")
        return cached, [note]

    # ------------------------------------------------------------ prints
    def prints_for(self, symbol: str, day: date | str | None = None,
                   limit: int = 3000, *, days: int = 0) -> dict:
        """The tape's own order prints for one symbol, by day.

        The events and the totals are the venue's own facts (the same capture
        the candle bars are built from), so a chart can draw the orders as
        they came and name how many there were.

        The ledger is streamed through :class:`tape_bars.PrintsFold`, kept
        per (day, symbol) with its own byte offset: a one-second cadence
        from a chart reads only the capture's appended tail and merges it
        into the fold's running state, the same law the book scanner obeys.
        A replaced or truncated capture resets the fold; a stored capture
        that never grows costs one stat call per ask after its first read.

        With ``days`` above one the report carries ``days``: the newest
        sessions with a tape on disk, each with its own
        totals, so the tape box can show every day's buy/sell/total the way
        the venue's own counter does.
        """
        wanted = symbol.strip().upper()
        # The same fallback the catalogue and the order flow use: an unnamed
        # print question is about the session the chart is drawing, so on a
        # Sunday it reads Friday's tape instead of failing on today's empty
        # one.
        session = self.flow_day(day)
        primary = self._prints_report(wanted, session, limit)
        span = max(0, int(days))
        if span <= 1:
            return primary
        # Per-day totals: read each candidate's ledger through the same
        # folds, totals only (one kept event is enough to ask for). A day
        # without a tape is left out, not an error: the box names the days
        # it has. A named session stays in the table even when the newest
        # window has moved past it, because the box highlights the session
        # the chart is drawing.
        per_day: list[dict] = []
        for candidate in reversed(self._available_days()):
            if len(per_day) >= span:
                break
            try:
                one = self._prints_day(wanted, candidate)
            except UpstreamError:
                continue
            totals = one["totals"]
            if totals["volume"] is None and totals["prints"] == 0:
                continue
            per_day.append({"day": one["day"], "totals": totals,
                            "events_total": one["events_total"]})
        if day:
            if not any(str(row["day"]) == session.isoformat()
                       for row in per_day):
                try:
                    one = self._prints_report(wanted, session, 1)
                    totals = one["totals"]
                    if not (totals["volume"] is None and totals["prints"] == 0):
                        per_day.append({"day": one["day"], "totals": totals,
                                        "events_total": one["events_total"]})
                except UpstreamError:
                    pass
                per_day.sort(key=lambda row: row["day"])
        primary["days"] = per_day
        if not per_day:
            primary["notes"] = [
                "No broker tape is banked for the newest sessions, so there "
                "are no per-day totals to list."]
        return primary

    def _prints_report(self, wanted: str, session: date,
                       limit: int) -> dict:
        """One session's ledger, streamed through the fold's own state."""
        path = self.capture_for(session)
        if path is None:
            raise UpstreamError(
                UpstreamError.EMPTY_ACK,
                f"no broker tape is banked for {session.isoformat()}, so "
                f"there are no order prints to show; the chart for this "
                f"session is served from the archive, which keeps bars, "
                f"not the print tape")
        try:
            stat = path.stat()
        except OSError as exc:
            raise UpstreamError(UpstreamError.CONNECTION,
                                f"cannot stat {path.name}: {exc}") from exc
        key = (session.isoformat(), wanted)
        fold = self._prints_state.get(key)
        if fold is not None and fold["path"] != str(path):
            fold = None                      # a different file answered
        if fold is None or stat.st_size < fold["offset"]:
            fold = {"fold": tape_bars.PrintsFold(wanted, session),
                    "path": str(path), "offset": 0}
            self._prints_state[key] = fold
        with self._cache_lock:
            rows, end = tick_volume.next_appended(path, fold["offset"])
            fold["fold"].feed(rows, self._clock())
            fold["offset"] = max(end, fold["offset"])
        return fold["fold"].report(limit)

    def _prints_day(self, wanted: str, session: date) -> dict:
        """One finished session's daily totals, cached under its capture.

        The tape box asks for a whole span of days on every load, and each day
        used to cost a full capture fold just to read one number. Only the
        totals are cached: the events belong to the one session the panel is
        drawing, and a finished session's counters never move again.
        """
        path = self.capture_for(session)
        if path is None:
            raise UpstreamError(
                UpstreamError.EMPTY_ACK,
                f"no broker tape is banked for {session.isoformat()}, so "
                f"there are no order prints to show")
        try:
            stat = path.stat()
        except OSError as exc:
            raise UpstreamError(UpstreamError.CONNECTION,
                                f"cannot stat {path.name}: {exc}") from exc
        identity = f"capture:{path.name}:{stat.st_size}:{stat.st_mtime_ns}"
        finished = self.session_finished(session)
        if self._pane_cache is not None and finished:
            try:
                cached = self._pane_cache.get_prints(wanted, session, identity)
            except PaneCacheError:
                cached = None
            if cached is not None:
                totals, events_total = cached
                return {"day": session.isoformat(), "totals": totals,
                        "events_total": events_total}
        one = self._prints_report(wanted, session, 1)
        if self._pane_cache is not None and finished:
            try:
                self._pane_cache.put_prints(
                    wanted, session, identity, one["totals"],
                    one["events_total"])
            except PaneCacheError:
                pass
        return one

    # ------------------------------------------------------- session order flow
    def flow_day(self, day: date | str | None = None, *,
                 live: bool = False) -> date:
        """Which session a flow question is about.

        A **live** question is always about today. That is what the watchlist
        asks, and a Sunday or a holiday must answer with an empty live tape,
        never with Friday's buy/sell totals relabelled as today's. An
        unnamed non-live question keeps the chart's historical fallback: the
        newest session that actually kept a tape.
        """
        named = _as_date(day)
        if named is not None:
            return named
        today = self.session_day()
        if live:
            return today
        if self.capture_for(today) is not None:
            return today
        for row in self.sessions(hashes=False):
            candidate = _as_date(row.get("day"))
            if candidate is not None and self.capture_for(candidate) is not None:
                return candidate
        return today

    def flow_for(self, day: date | str | None = None, *,
                 live: bool = False) -> list[dict]:
        """Every symbol's own buy/sell split for one session.

        One row per symbol the tape printed, measured from the venue's own
        counters. The split is streamed through :class:`tape_bars.FlowFold`,
        kept per day with its own byte offset: the watchlist's one-second
        cadence reads only the capture's appended tail and merges it into
        the fold's running state - a stat call and a small parse per ask,
        never a re-read of the day. A replaced or truncated capture resets
        the fold.
        """
        session = self.flow_day(day, live=live)
        path = self.capture_for(session)
        if path is None:
            return []
        try:
            stat = path.stat()
        except OSError:
            return []
        key = session.isoformat()
        fold = self._flow_state.get(key)
        if fold is not None and fold["path"] != str(path):
            fold = None                      # a different file answered
        if fold is None or stat.st_size < fold["offset"]:
            fold = {"fold": tape_bars.FlowFold(session), "path": str(path),
                    "offset": 0}
            self._flow_state[key] = fold
        with self._cache_lock:
            rows, end = tick_volume.next_appended(path, fold["offset"])
            fold["fold"].feed(rows, self._clock())
            fold["offset"] = max(end, fold["offset"])
        return sorted(fold["fold"].rows(), key=lambda item: item["symbol"])

    def delta_for(self, symbol: str, day: date | str | None = None,
                  *, days: int = 0) -> dict:
        """One symbol's per-minute buy/sell volume for a session.

        With ``days`` above one (and no ``day`` named) the newest sessions
        with a capture on disk are merged, oldest first, the way the merged
        chart itself merges them: a volume-delta pane on a multi-day chart
        reads every session whose tape is still on the disk, and reports the
        sessions it had to leave out.

        The split comes from the venue's own running counter, classified by
        the same law the order ledger uses, so a volume-delta pane and the
        order tape can never disagree about a minute. The split is streamed
        through :class:`tape_bars.DeltaFold`, kept per (day, symbol) with
        its own byte offset: the pane's cadence reads only the capture's
        appended tail and merges it into the buckets already built. A
        capture that is not banked answers an empty series with the reason,
        not an error.
        """
        wanted = symbol.strip().upper()
        span = max(0, int(days))
        if day:
            return self._delta_one(wanted, self.flow_day(day))
        # A merged chart's delta: the newest sessions that still have a
        # capture on disk, oldest first - the same days the chart itself
        # would read. Sessions only in the archive lack a capture to fold,
        # so they are named in the answer rather than silently missing.
        rows: list[dict] = []
        days_served: list[str] = []
        days_missing: list[str] = []
        for candidate in reversed(self._available_days()):
            if len(days_served) >= max(1, span):
                break
            report = self._delta_one(wanted, candidate)
            if report["minutes"]:
                rows = [*report["minutes"], *rows]
                days_served.append(candidate.isoformat())
            elif "no broker tape" not in report["note"]:
                days_missing.append(candidate.isoformat())
        note = ("" if days_served else "There is no broker tape banked for any "
                "of the newest sessions, so there is no per-minute buy/sell "
                "split to read.")
        if days_missing:
            note = (f"{note} " if note else "") + (
                f"Sessions without a capture on disk "
                f"({', '.join(days_missing)}) are absent.")
        return {"symbol": wanted,
                "day": (days_served[0] if days_served
                        else self.flow_day().isoformat()),
                "minutes": rows, "note": note}

    def _delta_one(self, wanted: str, session: date) -> dict:
        """One session's per-minute split, folded on its capture."""
        path = self.capture_for(session)
        if path is None:
            return {"symbol": wanted, "day": session.isoformat(),
                    "minutes": [],
                    "note": f"There is no broker tape banked for "
                            f"{session.isoformat()}, so there is no "
                            f"per-minute buy/sell split to read."}
        try:
            stat = path.stat()
        except OSError:
            return {"symbol": wanted, "day": session.isoformat(),
                    "minutes": [], "note": "The capture could not be read."}
        identity = f"capture:{path.name}:{stat.st_size}:{stat.st_mtime_ns}"
        finished = self.session_finished(session)
        if self._pane_cache is not None and finished:
            try:
                cached = self._pane_cache.get_delta(wanted, session, identity)
            except PaneCacheError:
                cached = None
            if cached is not None:
                return {"symbol": wanted, "day": session.isoformat(),
                        "minutes": cached, "note": ""}
        key = (session.isoformat(), wanted)
        fold = self._delta_state.get(key)
        if fold is not None and fold["path"] != str(path):
            fold = None                      # a different file answered
        if fold is None or stat.st_size < fold["offset"]:
            fold = {"fold": tape_bars.DeltaFold(wanted, session),
                    "path": str(path), "offset": 0}
            self._delta_state[key] = fold
        with self._cache_lock:
            rows, end = tick_volume.next_appended(path, fold["offset"])
            fold["fold"].feed(rows, self._clock())
            fold["offset"] = max(end, fold["offset"])
        minutes = fold["fold"].minutes()
        if self._pane_cache is not None and finished:
            try:
                self._pane_cache.put_delta(wanted, session, identity, minutes)
            except PaneCacheError:
                pass  # a cache that cannot store is never a failed read
        return {"symbol": wanted, "day": session.isoformat(),
                "minutes": minutes, "note": ""}

    def book_for(self, symbol: str, day: date | str | None = None) -> dict:
        """One symbol's top of the venue's own book, as the tape last saw it.

        The best bid and ask, with their resting sizes, are read from the
        capture's latest complete rows using an incremental per-file scan.
        """
        wanted = symbol.strip().upper()
        if wanted in INDEX_SYMBOLS:
            return {"symbol": wanted,
                    "note": f"{wanted} is an index: the venue prices it "
                            f"from its members' prints and does not publish "
                            f"a bid and ask, so there is no order book."}
        session = self.flow_day(day)
        path = self.capture_for(session)
        if path is None:
            return {"symbol": wanted, "day": session.isoformat(),
                    "bid": None, "bid_size": None, "ask": None,
                    "ask_size": None, "last": None, "at": None,
                    "note": f"No broker tape is banked for "
                            f"{session.isoformat()}, so the book has no "
                            f"observation to show."}
        try:
            observed = self._latest_book(session).get(wanted)
        except UpstreamError as exc:
            return {"symbol": wanted, "day": session.isoformat(),
                    "bid": None, "bid_size": None, "ask": None,
                    "ask_size": None, "last": None, "at": None,
                    "note": exc.detail}
        if observed is None:
            return {"symbol": wanted, "day": session.isoformat(),
                    "bid": None, "bid_size": None, "ask": None,
                    "ask_size": None, "last": None, "at": None,
                    "note": f"{wanted}'s book has not been observed in this "
                            f"session's tape yet; a thin scrip may sit "
                            f"without a resting quote."}
        last = observed["last"]
        finished = self.session_finished(session)
        if finished:
            # A finished session's tape can stop before the closing print, so
            # the exchange's own daily close is the final price to show.
            try:
                official = self._eod.bar(session, wanted)
            except (OSError, ValueError):
                official = None
            if official is not None:
                last = official.c
        sized = {"bid": observed["bid"], "bid_size": observed["bid_size"],
                 "ask": observed["ask"], "ask_size": observed["ask_size"],
                 "last": last, "at": observed["at"],
                 "symbol": wanted, "day": session.isoformat(),
                 "note": ("A stored session's book is its final "
                          "observation; it does not move."
                          if finished else "")}
        if isinstance(sized["bid_size"], float):
            sized["bid_size"] = int(sized["bid_size"])
        if isinstance(sized["ask_size"], float):
            sized["ask_size"] = int(sized["ask_size"])
        return sized

    # ------------------------------------------------------------- reading
    def _latest_book(self, day: date) -> dict[str, dict]:
        """Return current book observations without rebuilding all day bars.

        Book requests arrive every few seconds while the capture can already
        contain tens of megabytes. The chart cache is keyed by capture
        identity, but its full build is deliberately expensive; order-book
        freshness has its own short-cadence reader that only scans the
        relevant snapshot fields and remembers the last valid quote per
        symbol. The cache updates only when the append-only capture grows.
        """
        path = self.capture_for(day)
        if path is None:
            raise UpstreamError(UpstreamError.EMPTY_ACK,
                                f"No broker tape is banked for {day.isoformat()}.")
        with self._cache_lock:
            return self._latest_book_locked(day, path)

    def _latest_book_locked(self, day: date, path: Path) -> dict[str, dict]:
        try:
            stat = path.stat()
        except OSError as exc:
            raise UpstreamError(UpstreamError.CONNECTION,
                                f"cannot stat {path.name}: {exc}") from exc
        cached = self._book_cache.get(day.isoformat())
        previous_identity = cached[0] if cached is not None else None
        identity = (str(path), stat.st_size, stat.st_mtime_ns)
        # The recorder appends with buffering. When its last chunk has no
        # newline yet, leave the cache keyed to the last complete byte so a
        # later partial write is retried instead of skipped forever.
        if (cached is not None and cached[0][0] == identity[0]
                and stat.st_size == int(cached[0][1])):
            return cached[1]
        books = dict(cached[1]) if cached is not None else {}
        offset = (int(previous_identity[1])
                  if previous_identity is not None
                  and previous_identity[0] == identity[0]
                  and stat.st_size >= int(previous_identity[1])
                  else 0)

        try:
            with path.open("rb") as capture:
                capture.seek(offset)
                while line := capture.readline():
                    if not line.endswith(b"\n"):
                        break
                    for row in tick_volume.parse_tick_line(
                            line.decode("utf-8", "replace")):
                        symbol = str(row.get("scrip", "")).split(":", 1)[0]
                        moment = tape_bars._moment(row, day)
                        if (not symbol or moment is None
                                or moment.date() != day
                                or not ladder.in_session(moment)):
                            continue
                        bid = tape_bars._number(row.get("bid"))
                        ask = tape_bars._number(row.get("ask"))
                        if ((bid is None or bid <= 0)
                                and (ask is None or ask <= 0)):
                            continue
                        books[symbol.strip().upper()] = {
                            "bid": bid,
                            "bid_size": tape_bars._number(row.get("bid_size")),
                            "ask": ask,
                            "ask_size": tape_bars._number(row.get("ask_size")),
                            "last": tape_bars._number(row.get("last")),
                            "at": moment.isoformat(timespec="seconds"),
                        }
                end = capture.tell()
        except (OSError, ValueError) as exc:
            raise UpstreamError(UpstreamError.CONNECTION,
                                f"could not read book from {path.name}: "
                                f"{type(exc).__name__}") from exc
        self._book_cache[day.isoformat()] = (
            (str(path), end, stat.st_mtime_ns), books)
        return books

    def _day(self, day: date) -> "tape_bars.TapeBars":
        """The built tape for `day`, cached on the capture file's identity."""
        path = self.capture_for(day)
        if path is None:
            searched = ", ".join(str(item) for item in self._capture_dirs)
            archived = self._archive.manifest(day) is not None
            raise UpstreamError(
                UpstreamError.EMPTY_ACK,
                f"no broker tape is banked for {day.isoformat()} "
                f"({tape_bars.capture_path(day).name} was not found in "
                f"{searched})"
                + ("; that session is in the archive and is served from "
                   "there" if archived else
                   "; start the read-only recorder to fill it, or archive a "
                   "session you already have"))
        with self._cache_lock:
            try:
                stat = path.stat()
            except OSError as exc:
                raise UpstreamError(UpstreamError.CONNECTION,
                                    f"cannot stat {path.name}: {exc}") from exc
            key = (day.isoformat(), str(path), stat.st_size, stat.st_mtime_ns)
            cached = self._cache.get(day.isoformat())
            if cached is not None and cached[0] == key:
                return cached[1]
            universe, notes = self._universe_for(day, path)
            if not universe:
                raise UpstreamError(
                    UpstreamError.EMPTY_ACK,
                    f"the KMIALL universe is missing and {path.name} carries no "
                    f"readable symbol, so there is no symbol list to read the "
                    f"tape against and no honest way to guess one (SO-3; the "
                    f"recorder itself refuses to subscribe in this state)")
            tape = tape_bars.build(path, universe, self._clock(), day=day)
            if not tape.rows_seen:
                # The catalogue named none of the symbols this tape printed, which
                # means the file that answered is not this session's list (a
                # different market, a different exchange's export, a catalogue
                # whose keys changed shape). Showing an empty chart here would be
                # a lie about a tape that holds real prints, so the tape's own
                # symbols are used instead and the swap is written down. Measured
                # rather than assumed: the second build only happens when the
                # first one read no row at all.
                derived = self._derived_symbols(path)
                if derived:
                    tape = tape_bars.build(path, derived, self._clock(), day=day)
                    notes.append(
                        f"the symbol list at {self._universe_path_text()} was the "
                        f"file that answered, but none of its symbols appear in "
                        f"{path.name}, so this session is read against the "
                        f"{len(derived)} symbol(s) the tape itself carried")
            for line in notes:
                if line not in tape.notes:
                    tape.notes.append(line)
            self._cache[day.isoformat()] = (key, tape)
            return tape

    def _universe_path_text(self) -> str:
        """Which file answered the universe question, for a note."""
        if self._universe_path is not None:
            return str(self._universe_path)
        for candidate in UNIVERSE_CANDIDATES:
            if candidate.is_file():
                return str(candidate)
        return "the documented candidates"

    def _derived_symbols(self, capture: Path) -> list[str]:
        """The symbols a capture carries, derived once and remembered."""
        cached = self._derived.get(str(capture))
        if cached is None:
            cached = symbols_in_capture(capture)
            self._derived[str(capture)] = cached
        return cached

    @staticmethod
    def _bars_for(tape: "tape_bars.TapeBars", symbol: str) -> list[Bar]:
        rows = tape.bars.get(symbol.strip().upper(), [])
        return [Bar.build(t=row.timestamp, o=row.open, h=row.high,
                          l=row.low, c=row.close, v=row.volume)
                for row in rows]

    def _notes(self, tape: "tape_bars.TapeBars", symbol: str) -> list[str]:
        """The tape's measured caveats, narrowed to this symbol.

        A caveat that names a symbol belongs to that symbol. A caveat that
        names no symbol at all is about the whole session (which catalogue
        was read, which file answered, what the tape's first observation
        was), so it belongs to every chart drawn from that session: dropping
        it would hide the reason a series looks the way it does.

        The one exception is the recording's own "started late" caveat: once
        the exchange's print series has filled this symbol's missing minutes,
        the earliest minutes *are* in the series, and repeating that they are
        not would be a false statement about the chart on screen.
        """
        symbol = symbol.strip().upper()
        key = (tape.day.isoformat(), symbol)
        filled = self._exchange_fill.get(key, 0)
        venue_added = self._venue_fill.get(key, (0, 0))[0]
        opened = not filled and not venue_added
        stale = ("start after the session open",
                 "printed its first tape row after the session opened",
                 "shares traded before the tape first saw",
                 "had already traded before the tape first observed",
                 "so this series is what the tape saw")
        lines = [line for line in tape.notes
                 if (symbol in line or not _names_a_symbol(line, tape))
                 and not (not opened and any(mark in line for mark in stale))]
        if symbol in tape.started_after_open and opened:
            lines.append(
                f"{symbol} printed its first tape row after the session "
                f"opened, so the earliest minutes of the day are not in this "
                f"series")
        pre = tape.pre_tape_volume.get(symbol)
        if pre and not filled:
            lines.append(
                f"{pre:,} shares traded before the tape first saw {symbol}; "
                f"they are not attributed to any minute bar")
        return lines

    @property
    def eod(self) -> EodStore:
        """The exchange's own daily-history store, for the maintenance loop.

        The service's rolling-window thread prunes and banks through this
        directly, so the store's address and caches stay owned by the source
        that built them.
        """
        return self._eod

    def archive_summary(self, day: date | str):
        return self._archive.summary(day)

    def sessions(self, *, hashes: bool = False,
                 calendar: bool = False) -> list[dict]:
        """Every session this service can draw, newest first.

        A session is listed when a capture file exists for it (today, or a
        day whose recording is still on disk) or when it is in the archive,
        so the answer is exactly "what can be charted right now", not a
        guess about what might have been recorded. With ``calendar`` the
        exchange's own daily store is listed too: those days can be drawn on
        the daily, weekly and monthly rungs even when no intraday recording
        exists for them, and the ten-year calendar must let the reader pick
        every one of them.
        """
        rows: dict[str, dict] = {}
        for directory in self._capture_dirs:
            if not directory.is_dir():
                continue
            for path in sorted(directory.glob("capture_*.ndjson")):
                day = _day_from_capture_name(path.name)
                if day is None:
                    continue
                entry = rows.setdefault(day, {"day": day, "captures": [],
                                              "archived": False})
                entry["captures"].append(path)

        for summary in self._archive.sessions():
            entry = rows.setdefault(summary["day"], {"day": summary["day"],
                                                     "captures": [],
                                                     "archived": False})
            entry["archived"] = True
            entry["archive"] = summary

        today_day = self.today()
        today = today_day.isoformat()
        if calendar:
            window_start = self._window_start()
            try:
                stored_days = self._eod.days()
            except OSError:
                stored_days = []
            for day_text in stored_days:
                if day_text in rows:
                    continue
                try:
                    banked = date.fromisoformat(day_text)
                except ValueError:
                    continue
                if banked < window_start or banked > today_day:
                    continue
                rows[day_text] = {"day": day_text, "captures": [],
                                  "archived": False, "eod": True}
        out: list[dict] = []
        for day in sorted(rows, reverse=True):
            entry = rows[day]
            newest = entry["captures"][-1] if entry["captures"] else None
            row: dict = {
                "day": day,
                "current": day == today,
                "archived": bool(entry.get("archived")),
                "capture": None,
                "archive": entry.get("archive"),
                "sources": [str(path) for path in entry["captures"]] or
                           ([str(self._archive.day_dir(day))]
                            if entry.get("archived") else []),
                # The browser draws a break at the exchange's actual band
                # edges. Sending the bands with each session stops the client
                # from having to carry a second copy of the hours (and from
                # guessing, which is how an early start was anchored wrong).
                "bands": [
                    {"open": f"{opened[0]:02d}:{opened[1]:02d}",
                     "close": f"{closed[0]:02d}:{closed[1]:02d}"}
                    for opened, closed in session_bands(
                        date.fromisoformat(day))
                ],
            }
            if entry.get("eod"):
                row["eod"] = True
            if newest is not None:
                facts = identify(newest, hash_file=hashes)
                row["capture"] = facts
            out.append(row)
        return out

    def archive_session(self, day: date | str, *, force: bool = False) -> dict:
        """Build one session from its capture and store it durably.

        This is the command the owner runs to keep a recording: it reads the
        capture exactly as a chart would, writes every symbol to the archive
        with the capture's own hash, and reports what it stored. Nothing about
        it is scheduled.
        """
        session = _as_date(day)
        if session is None:
            raise UpstreamError(UpstreamError.SCHEMA_CHANGE,
                                f"{day!r} is not a calendar day")
        capture = self.capture_for(session)
        tape = self._day(session)
        facts = identify(capture) if capture is not None else None
        summary = self._archive.write(
            tape, capture=facts, force=force,
            built_at=self._clock().isoformat(timespec="seconds"))
        # An archived session carries its index frames too. Bank them in the
        # index store, where they survive the capture this build read.
        try:
            if self.session_finished(session):
                self._exchange_index_minutes(session)
        except Exception:  # noqa: BLE001 - a missing index may not fail an archive
            pass
        return summary.as_dict()

    def bank_index_days(self, days: int = 30, *,
                        since: date | None = None) -> int:
        """Bank the newest finished sessions' index minutes, once each.

        The maintenance pass calls this every quarter hour; a day already in
        the store costs one ``is_file`` check, so the sweep is cheap and a day
        is never rewritten. ``since`` keeps the sweep inside the decade
        window. Returns how many days were newly banked.
        """
        banked = 0
        considered = 0
        for day in sorted(self._available_days(), reverse=True):
            if considered >= max(1, days):
                break
            if not self.session_finished(day) or self._indices.has(day):
                continue
            if since is not None and day < since:
                continue
            considered += 1
            try:
                bars = self._exchange_index_minutes(day)
            except Exception:  # noqa: BLE001 - one bad capture is not the sweep
                continue
            if bars and self._indices.has(day):
                banked += 1
        return banked

    def prune_index_days(self, before: date) -> list[str]:
        """Drop banked index days behind the rolling decade window."""
        return self._indices.prune(before)

    # ------------------------------------------------------------- the wire
    def deep_history(self, symbol: str, resolution: str, *,
                     before: date, limit: int = 0) -> list[Bar]:
        """The coarse series behind the archive, oldest first.

        Only the rungs this store keeps can answer; a rung it does not hold
        returns nothing and the chart keeps the sessions it has. Nothing at
        or after ``before`` is returned, so the deep stretch and the archived
        sessions can never carry the same day twice.
        """
        spec = ladder.spec_for(resolution)
        rung = DEEP_SOURCE_RUNGS.get(spec.id)
        if rung is None:
            return []
        try:
            bars = self._deep.read(symbol.strip().upper(), rung)
        except (OSError, ValueError):
            return []
        if not bars:
            return []
        if rung != spec.id:
            bars = ladder.aggregate(bars, spec.id)
        edge = before.isoformat()
        # The ten-year rule holds here too: a store that still holds an older
        # row must not answer with it, exactly as the daily store refuses one.
        floor = self._window_start().isoformat()
        bars = [bar for bar in bars if floor <= bar.t[:10] < edge]
        return self._cal_tail(bars, limit)

    def history(self, symbol: str, resolution: str = RESOLUTION_MINUTE, *,
                limit: int = 500, day: date | str | None = None) -> list[Bar]:
        """Bars at any rung of the timeframe ladder.

        Minutes and coarser rungs are folds of the tape's own minute bars.
        Seconds are built from the capture's tick rows and therefore exist
        only while that session's recording file is on disk: an archived day
        that kept minutes cannot honestly produce a one-second candle, and
        this method returns no bars rather than an invented one.
        """
        canonical = ladder.normalise(resolution)
        spec = ladder.spec_for(canonical)
        symbol = symbol.strip().upper()
        session = _as_date(day) or self.session_day()
        if symbol not in INDEX_SYMBOLS and self.band_excludes(symbol):
            # Owner order 2026-12-12: a scrip outside the price band is not on
            # this portal at all, so the chart itself refuses it even when the
            # client asks for it by name. Raising here covers every reader of
            # this method, not only the HTTP routes.
            raise UpstreamError(
                UpstreamError.NOT_LISTED,
                f"{symbol} trades outside the 17 to 1200 PKR band the owner "
                f"reads, so it is not a chart on this portal")
        if symbol in INDEX_SYMBOLS:
            # The exchange's own published level first: the EXS-FEED frames
            # the recorder banks carry the real index. A session whose
            # capture holds no index frames falls back to the computed
            # proxy, and the facts say which one answered.
            real = self._exchange_index(symbol, session, canonical)
            if real is not None and (not spec.calendar or day is not None):
                return self._cal_tail(real, limit)
            # On a calendar rung with no day asked for, the EOD decade and
            # the banked exchange chain are one continuous series. A named
            # day still filters that series to its own calendar key.
            if spec.calendar:
                rows = self._index_calendar(symbol, canonical)
                if day is not None:
                    wanted = ladder.calendar_key(
                        datetime(session.year, session.month, session.day, 12,
                                 tzinfo=ladder.law.KARACHI), canonical)
                    rows = [bar for bar in rows if ladder.calendar_key(
                        datetime.fromisoformat(bar.t), canonical) == wanted]
                if rows:
                    return self._cal_tail(rows, limit)
                chain = self._exchange_index_calendar(symbol, canonical)
                if chain:
                    return self._cal_tail(chain, limit)
                return []
            return self._cal_tail(
                self._index_intraday(symbol, session, canonical), limit)
        if spec.calendar:
            bars = self._calendar_history(symbol, canonical, session, day)
            return self._cal_tail(bars, limit)
        if spec.subminute:
            return self._cal_tail(
                self.filled_symbol_bars(session, canonical, symbol), limit)
        if self.session_finished(session):
            # A finished session is immutable, so its folded rungs can be
            # cached by identity. A forming session is still moving: caching
            # it would serve a candle that has already moved, so it always
            # takes the live path below.
            return self._cached_intraday_history(symbol, canonical, session,
                                                 limit)
        bars = self._minute_history(symbol, session, exchange=True)
        return self._cal_tail(ladder.aggregate(bars, canonical), limit)

    @staticmethod
    def _cal_tail(bars: list[Bar], limit: int) -> list[Bar]:
        return bars[-limit:] if limit and limit > 0 else bars

    def _session_identity(self, session: date) -> str | None:
        """A stable identity for the bytes behind one finished session.

        The archive's manifest wins: it records the capture's own SHA-256 at
        the moment the day was built, which is the identity the archive
        itself proves. A day that has not been archived yet falls back to the
        capture file's (name, size, mtime) - the same cheap identity the
        in-memory day cache uses, and one that changes exactly when the
        recorder appends. None means nothing on disk identifies this session,
        and the caller then neither reads nor writes a cache.
        """
        summary = self._archive.summary(session)
        if summary is not None:
            if summary.capture:
                capture = summary.capture
                digest = str(capture.get("sha256") or "")
                if digest:
                    return f"archive:{digest}:{capture.get('bytes', 0)}"
            # A day banked from the venue's own prints, or imported from the
            # chart datafeed, has no capture file to hash. Its identity is
            # the manifest's own build then, which changes exactly when the
            # stored day changes - without it, every folded rung of every
            # imported session would be rebuilt on every request.
            if summary.built_at:
                return (f"archive:{session.isoformat()}:{summary.bars}:"
                        f"{summary.symbols}:{summary.built_at}")
        path = self.capture_for(session)
        if path is None:
            return None
        try:
            stat = path.stat()
        except OSError:
            return None
        return f"capture:{path.name}:{stat.st_size}:{stat.st_mtime_ns}"

    def _cached_intraday_history(self, symbol: str, resolution: str,
                                 session: date, limit: int) -> list[Bar]:
        """One finished session's rung, from the cache when it still matches.

        The cache is a convenience, never an authority: a missing entry, a
        stale identity or a store that cannot be read all fall through to the
        builder below, which is the path this adapter has always taken. A
        cache failure is therefore never a chart failure.
        """
        cache = self._candle_cache
        identity = (self._session_identity(session)
                    if cache is not None else None)
        if cache is not None and identity is not None:
            try:
                if cache.session_capture(symbol, resolution,
                                         session) == identity:
                    rows = cache.read(symbol, resolution, day=session)
                    if rows:
                        return self._cal_tail(rows, limit)
            except CacheError:
                pass  # a cache that cannot answer is a cache miss

        bars = ladder.aggregate(self._minute_history(symbol, session),
                                resolution)
        if cache is not None and bars:
            # The identity is taken *after* the build: building a finished
            # day archives it best-effort, and the archive's own hash is the
            # identity a later run will compare against.
            final = self._session_identity(session)
            if final is not None:
                try:
                    cache.put_session(symbol, resolution, bars, day=session,
                                      capture=final)
                except (CacheError, ContractError):
                    pass  # refusing to store is never a reason to fail a read
        return self._cal_tail(bars, limit)

    #: How long one symbol's exchange print series may be reused. A chart
    #: polls once a second; the series is only asked for again after this.
    EXCHANGE_REFRESH_SECONDS = 60.0

    def _minute_history(self, symbol: str, session: date,
                        *, exchange: bool = False) -> list[Bar]:
        """One session's one-minute bars, from the archive or the capture.

        ``exchange`` allows one request to the venue's own one-minute
        history, which is the only series that holds a bar for a minute in
        which nothing printed. The bulk catalogue passes it as False, so a
        watchlist refresh can never fire a request per scrip; a chart of one
        symbol pays one request, reused for a minute.
        """
        symbol = symbol.strip().upper()
        if self.session_finished(session):
            # A finished session: the archive is the durable answer. A day
            # whose manifest exists but holds no file for this symbol is an
            # honest empty series, not an error. A day banked from the
            # exchange's prints while the recording was thin is completed
            # with the recording's own minutes, so a partial archive can
            # never hide the afternoon the recorder did see.
            if self._archive.manifest(session) is not None:
                return self._with_live_minutes(
                    symbol, session, self._cached_archive(session, symbol))
            # A build from that day's capture is the fallback (and then it is
            # stored, so this cost is paid once).
            bars = [bar for bar in self._bars_for(self._day(session), symbol)
                    if _bar_in_session(bar)]
            self._archive_session_best_effort(session)
            return bars
        try:
            tape = self._day(session)
        except UpstreamError:
            # Today's recording is missing: the archive is the only honest
            # answer left, and the payload says which session it is showing.
            if self._archive.manifest(session) is None:
                raise
            return self._with_venue_minutes(
                symbol, session,
                self._with_exchange_minutes(
                    symbol, session, self._cached_archive(session, symbol),
                    fetch=exchange),
                fetch=exchange)
        bars = [bar for bar in self._bars_for(tape, symbol)
                if _bar_in_session(bar)]
        bars = self._with_venue_minutes(symbol, session, bars,
                                        fetch=exchange, tape=tape)
        if self._grid_complete(session, bars):
            # Every minute the session law expects is held, so the venue's
            # print series has nothing left to add: one request a minute is
            # saved on the machine this runs on.
            return bars
        return self._with_exchange_minutes(symbol, session, bars,
                                          fetch=exchange, tape=tape)

    def _with_exchange_minutes(self, symbol: str, session: date,
                               bars: list[Bar], *, fetch: bool,
                               tape=None) -> list[Bar]:
        """Add the exchange's own minutes this recording does not hold.

        The portal's print series starts at the opening auction (09:30) and
        runs to now, so a recorder that started late still charts the whole
        session. Only minutes the recording genuinely lacks are added: a
        minute the broker tape saw is the fresher, live bar and always wins.
        A failed fetch leaves the recording's bars exactly as they were.
        """
        exchange = self._exchange_bars(symbol, session, fetch=fetch)
        if not exchange:
            return bars
        have = {bar.t for bar in bars}
        added = [bar for bar in exchange if bar.t not in have]
        if not added:
            return bars
        self._exchange_fill[(session.isoformat(), symbol)] = len(added)
        if tape is not None:
            # One note, kept current: the fill is refreshed as the session
            # grows, and appending a sentence per refresh would stack a dozen
            # of them after a minute of polling.
            mark = "minute(s) this recording does not hold were filled"
            note = (f"{len(added)} {mark} from the exchange's own intraday "
                    f"print series; the recording's first row is "
                    f"{(bars[0].t[11:16] if bars else 'missing')}")
            tape.notes[:] = [line for line in tape.notes if mark not in line]
            tape.notes.append(note)
        return sorted(list(bars) + added, key=lambda bar: bar.t)

    def _exchange_bars(self, symbol: str, session: date, *, fetch: bool
                       ) -> list[Bar]:
        """The exchange's print bars for today, cached for a minute."""
        key = (session.isoformat(), symbol)
        now = time.monotonic()
        with self._exchange_lock:
            cached = self._exchange_minutes.get(key)
            if cached is not None and (
                    not fetch
                    or now - cached[0] < self.EXCHANGE_REFRESH_SECONDS):
                return list(cached[1])
        if not fetch or not self._venue_fill_enabled:
            return []
        try:
            bars = psx_intraday.bars_for(symbol, session)
        except UpstreamError:
            return []
        with self._exchange_lock:
            self._exchange_minutes[key] = (time.monotonic(), list(bars))
        return bars

    #: How long one symbol's venue minute history may be reused. The venue
    #: publishes a minute when that minute closes, so a live chart needs one
    #: read a minute at most, the same cadence the print series uses.
    VENUE_REFRESH_SECONDS = 60.0

    def _venue_grid(self, symbol: str, session: date, *, fetch: bool
                    ) -> list[Bar]:
        """The venue's own one-minute history for one session, cached.

        This is the chart datafeed behind the broker's own portal, not the
        recording: it holds every minute of the session, including the quiet
        ones that printed nothing. One read a minute per open chart, and none
        at all for a request that did not ask for the repair.
        """
        key = (session.isoformat(), symbol)
        now = time.monotonic()
        with self._venue_lock:
            cached = self._venue_minutes.get(key)
            if cached is not None and (
                    not fetch or now - cached[0] < self.VENUE_REFRESH_SECONDS):
                return list(cached[1])
        if not fetch or not self._venue_fill_enabled:
            return []
        try:
            rows = scstrade.fetch_minutes(symbol, session, session)
            bars = scstrade.session_bars(rows, session)
        except (UpstreamError, OSError, ValueError):
            # A feed that cannot answer leaves the recording's series exactly
            # as it was: a failed repair is never a failed chart.
            return []
        with self._venue_lock:
            self._venue_minutes[key] = (time.monotonic(), list(bars))
        return bars

    def _with_venue_minutes(self, symbol: str, session: date,
                            bars: list[Bar], *, fetch: bool,
                            tape=None) -> list[Bar]:
        """Close this session's holes from the venue's own minute history.

        The recording keeps a hole where the venue printed nothing and the
        tape never observed the symbol, which is exactly one or two minutes of
        a quiet name. The venue holds a bar for those minutes, so the session
        is drawn complete and every candle on it is the venue's own: nothing
        here is invented, and a minute added or widened is named in the notes.
        """
        if self._grid_complete(session, bars):
            # Every closed minute is held: nothing to ask for.
            return bars
        venue = self._venue_grid(symbol, session, fetch=fetch)
        if not venue:
            return bars
        merged, added, widened = merge_venue_minutes(bars, venue)
        if not added and not widened:
            return bars
        self._venue_fill[(session.isoformat(), symbol)] = (added, widened)
        if tape is not None:
            mark = "the venue's own minute history"
            tape.notes[:] = [line for line in tape.notes if mark not in line]
            said = []
            if added:
                said.append(f"for {symbol}, {added} minute(s) this recording "
                            f"does not hold were taken from {mark}, so the "
                            f"session has no hole")
            if widened:
                said.append(f"for {symbol}, {widened} minute(s) took the "
                            f"venue's own high or low, so the day's range is "
                            f"the venue's")
            tape.notes.append("; ".join(said))
        return merged

    def _grid_complete(self, session: date, bars: list[Bar]) -> bool:
        """True when every minute that has already closed holds a bar.

        A session runs in bands - an opening band and an afternoon band - so
        the law's grid for today runs past the minutes that have happened.
        Only closed minutes are expected, and each one is looked for by name:
        a count cannot tell a minute that is held from one that was skipped.
        """
        try:
            grid = ladder.expected_minutes_for(session)
        except (ValueError, TypeError):
            return False
        if not grid:
            return False
        now = self._clock()
        closed = [moment for moment in grid
                  if moment + timedelta(minutes=1) <= now]
        if not closed:
            return False
        try:
            held = {datetime.fromisoformat(bar.t) for bar in bars}
        except ValueError:
            return False
        return all(moment in held for moment in closed)

    def _with_live_minutes(self, symbol: str, session: date,
                           archived: list[Bar]) -> list[Bar]:
        """Complete a thin archived day with the recording's own minutes.

        A session banked from the exchange's prints before it closed holds
        the morning but not the afternoon the recorder captured. The archive
        stays the first answer; the capture only adds the minutes it is
        missing. A day whose archive already covers its grid is untouched, so
        the usual case pays nothing.
        """
        if not archived:
            return archived
        try:
            expected = len(ladder.expected_minutes_for(session))
        except (ValueError, TypeError):
            expected = 0
        if expected and len(archived) >= expected * 0.9:
            return archived
        try:
            tape = self._day(session)
        except UpstreamError:
            return archived
        live = [bar for bar in self._bars_for(tape, symbol)
                if _bar_in_session(bar)]
        if not live:
            return archived
        have = {bar.t for bar in archived}
        added = [bar for bar in live if bar.t not in have]
        if not added:
            return archived
        return sorted(list(archived) + added, key=lambda bar: bar.t)

    def _cached_archive(self, session: date, symbol: str) -> list[Bar]:
        key = (session.isoformat(), symbol, *self._archive_stamp(session))
        found = self._bars_cache.get(key)
        if found is not None:
            return list(found)
        rows = [bar for bar in self._archive.read(session, symbol)
                if _bar_in_session(bar)]
        self._bars_cache[key] = list(rows)
        return rows

    def _archive_stamp(self, session: date) -> tuple[int, int]:
        """The day's manifest file as (mtime, size), for the cache key.

        A banked day never changes by itself, but the archive can be rebuilt
        from a better source while this process runs: 2026-12-11 was rebuilt
        at 10:52 from the exchange's own print series after the recorder
        stopped at 14:50, and a cache keyed only by (day, symbol) kept the
        thin 86-bar build for the process's lifetime - which is how PRL read
        79.40 while its archive held the afternoon and its daily row said
        79.15. A rebuilt manifest is a different key, so the rows are read
        again.
        """
        try:
            stat = self._archive.manifest_path(session).stat()
        except OSError:
            return (0, 0)
        return (stat.st_mtime_ns, stat.st_size)

    @staticmethod
    def _warm_eod(store: "EodStore", pack: bool = False) -> None:
        """Read every banked EOD day once, off the request path.

        The store's own per-day cache keys on ISO day strings and is safe to
        fill and read concurrently, so the warm pass only ever populates the
        same cache a live request would, just earlier. A read that raises is
        caught here: a corrupt day file must surface when a chart actually
        asks for it, not kill the warm thread.

        ``pack`` is the long-running service's own switch: when the caller
        asked for a persistent cache it also wants the store folded into
        per-symbol packs, so the next start opens a chart without reading the
        decade. A test or an embedder never asked for a runtime file and
        never gets one written behind its back.
        """
        if store.pack_ready():
            # Every day is already folded into a pack, so the daily rung reads
            # one small file per symbol. Parsing the whole store again behind
            # it would take the CPU the first chart is waiting for.
            return
        try:
            for day_text in store.days():
                try:
                    store.read(day_text)
                except (OSError, ValueError):
                    continue
        except OSError:
            return
        if not pack:
            return
        # The store is in memory anyway: fold it into per-symbol packs now, so
        # the next start opens a chart without reading the decade at all.
        try:
            store.write_packs()
        except (OSError, ValueError):
            return

    def _available_days(self) -> list[date]:
        """Every day this deployment can draw, oldest first."""
        found: set[date] = set()
        for text in self._archive.days():
            try:
                found.add(date.fromisoformat(text))
            except ValueError:
                continue
        for directory in self._capture_dirs:
            if not directory.is_dir():
                continue
            for path in directory.glob("capture_*.ndjson"):
                text = _day_from_capture_name(path.name)
                if text is None:
                    continue
                try:
                    found.add(date.fromisoformat(text))
                except ValueError:
                    continue
        today = self.today()
        if self.capture_for(today) is not None:
            found.add(today)
        return sorted(day for day in found if day <= today)

    def _calendar_days(self, session: date, resolution: str,
                       explicit: bool) -> list[date]:
        window_start = self._window_start()
        if explicit and session < window_start:
            return []
        available = [day for day in self._available_days()
                     if day >= window_start]
        known = set(available)
        # The exchange's own historical day table: every day the
        # service banked rows for can be drawn on a calendar rung even
        # though no recording holds intraday bars for it. A daily
        # chart is the history, so the banked days belong on the map.
        for day_text in self._eod.days():
            try:
                banked = date.fromisoformat(day_text)
            except ValueError:
                continue
            if banked < window_start:
                continue
            if banked > self.today():
                break
            if banked not in known:
                known.add(banked)
                available.append(banked)
        available.sort()
        if session not in available and session >= window_start \
                and self._archive.manifest(session) is not None:
            available.append(session)
            available.sort()
        if resolution == "1D":
            # A named day is one daily bar. Without a day, the chart is a
            # daily *series*: returning only today's session would make the
            # history disappear the moment the recorder started working.
            return [session] if explicit else available
        if not explicit:
            return available
        wanted = ladder.calendar_key(
            datetime(session.year, session.month, session.day, 12,
                     tzinfo=ladder.law.KARACHI), resolution)
        selected = [day for day in available if ladder.calendar_key(
            datetime(day.year, day.month, day.day, 12,
                     tzinfo=ladder.law.KARACHI), resolution) == wanted]
        if session not in selected:
            selected.append(session)
            selected.sort()
        return selected

    def _calendar_history(self, symbol: str, resolution: str,
                          session: date, day) -> list[Bar]:
        days = self._calendar_days(session, resolution, explicit=day is not None)
        # The symbol's own banked series answers every day in one read. The
        # per-day lookup that used to stand here asked the store for one row
        # at a time, and on a cold store that folded a decade of the whole
        # market to draw one scrip's chart.
        by_day = {bar.t[:10]: bar for bar in self._eod.series(symbol)}
        rows: list[Bar] = []
        missing: UpstreamError | None = None
        minute_backed = False
        for item in days:
            # The exchange's own daily row is the session's authoritative
            # OHLCV: it carries the opening auction and every print, while a
            # minute fold can only add the minutes the capture saw. The row
            # wins whenever it exists; minutes are the fallback for a day the
            # store has not banked yet (today's forming session, or a day
            # outside its rolling window).
            banked = by_day.get(item.isoformat())
            if banked is not None:
                rows.append(banked)
                continue
            try:
                # Today's forming row is the one a calendar rung reads from
                # minutes: it must open where the session really opened, not
                # where the recorder happened to connect, or the 1D bar and
                # the 1h bar of the same session disagree on the open.
                part = self._minute_history(symbol, item,
                                            exchange=(item == self.today()))
            except UpstreamError as exc:
                if item == session:
                    missing = exc
                continue
            minute_backed = True
            rows.extend(part)
        if not rows and missing is not None:
            raise missing
        if resolution == "1D" and not minute_backed:
            # One banked row per day, already at its own noon and already in
            # day order: there is nothing left to fold.
            return rows
        folded = ladder.aggregate(rows, resolution)
        if resolution == "1D":
            # The exchange's daily row sits at Karachi noon. A fallback fold
            # would otherwise wear its first minute's stamp, so a mixed
            # series would shift on the axis from one day to the next.
            folded = [self._at_noon(bar) for bar in folded]
        return folded

    @staticmethod
    def _at_noon(bar: Bar) -> Bar:
        """The same bar stamped at its own Karachi calendar noon."""
        noon = f"{bar.t[:10]}T12:00:00+05:00"
        if bar.t == noon:
            return bar
        return Bar.build(t=noon, o=bar.o, h=bar.h, l=bar.l,
                         c=bar.c, v=bar.v)

    # ------------------------------------------------------------ sub-minute
    def _tick_state(self, session: date, resolution: str) -> dict | None:
        """The rebuild state for one session's tick read, or None without a
        capture.

        The capture is an append-only file, so the honest cache is the byte
        offset the last parse stopped at: a burst arrives, the appended rows
        merge into the buckets already built, and a full file re-read happens
        only when the file is replaced rather than grown. The per-symbol
        running-volume counters carry across parses, because a split volume
        needs the counter value the row before it ended at, which the first
        parse banked.
        """
        path = self.capture_for(session)
        if path is None:
            return None
        try:
            stat = path.stat()
        except OSError:
            return None
        key = f"{session.isoformat()}|{resolution}"
        state = self._ticks.get(key)
        if state is None or state["path"] != path:
            state = {
                "path": path, "mtime_ns": stat.st_mtime_ns,
                "size": stat.st_size, "offset": 0,
                "buckets": {}, "previous_total": {}, "last_moment": None,
            }
        # The file grew: parse only what has not been read yet. A full re-read
        # happens when the parsed offset is somehow ahead of the file (a
        # replaced file that kept its name) - the honest answer then is a
        # fresh build from zero.
        if stat.st_size < state["offset"]:
            state.update({"offset": 0, "buckets": {}, "previous_total": {},
                          "last_moment": None, "built": None})
        if stat.st_size > state["offset"]:
            self._merge_new_ticks(state, session, resolution)
            # New bytes change the bucket map and the tape clock: the memo
            # of the folded bars beneath may be stale.
            state["built"] = None
        state["size"] = stat.st_size
        state["mtime_ns"] = stat.st_mtime_ns
        self._ticks[key] = state
        return state

    def _merge_new_ticks(self, state: dict, session: date,
                         resolution: str) -> None:
        """Read the capture's unbanked tail and merge it into the buckets."""
        with state["path"].open("rb") as handle:
            handle.seek(state["offset"])
            blob = handle.read()
        lines = blob.split(b"\n")
        # The trailing fragment may be half a line: the next parse starts
        # there, once the recorder has written its remainder.
        tail = lines.pop()
        state["offset"] += len(blob) - len(tail)
        buckets = state["buckets"]
        previous_total = state["previous_total"]
        for line in lines:
            if not line:
                continue
            for row in tick_volume.parse_tick_line(
                    line.decode("utf-8", "replace")):
                symbol = (
                    str(row.get("scrip", "")).split(":", 1)[0].strip().upper()
                )
                if not symbol:
                    continue
                moment = tape_bars._moment(row, session)
                if moment is None:
                    continue
                if moment.tzinfo is None:
                    moment = moment.replace(tzinfo=ladder.law.KARACHI)
                held = state["last_moment"]
                if held is None or moment > held:
                    state["last_moment"] = moment
                if not ladder.in_session(moment):
                    continue
                price = tape_bars._number(row.get("last"))
                if price is None or price <= 0:
                    continue
                start = ladder.bucket_start(moment, resolution)
                if start is None:
                    continue
                total = tape_bars._number(row.get("volume"))
                delta = 0.0
                if total is not None and total > 0:
                    prior = previous_total.get(symbol)
                    if prior is not None and total >= prior:
                        delta = float(int(total) - int(prior))
                    previous_total[symbol] = total
                bucket = buckets.setdefault(symbol, {}).get(start)
                if bucket is None:
                    buckets[symbol][start] = {
                        "o": price, "h": price, "l": price, "c": price,
                        "v": delta,
                    }
                else:
                    bucket["h"] = max(bucket["h"], price)
                    bucket["l"] = min(bucket["l"], price)
                    bucket["c"] = price
                    bucket["v"] += delta

    def _tick_day(self, session: date, resolution: str) -> dict[str, list[Bar]]:
        """Second or ten-second bars for every symbol the tick file printed.

        Built incrementally per capture identity: the appended tail of a
        live file merges into buckets that already exist, volume comes from
        the venue's own running counter differenced across buckets, and a
        row outside the session bands is dropped. A row with no price
        contributes nothing rather than a guessed one.

        The fold of buckets into bars is memoised on the merge's own dirty
        flag, so a read that arrives between bursts answers from the last
        fold: polling this method once a second costs one append-only parse
        of the minutes that grew, never a re-read of the whole day.
        """
        state = self._tick_state(session, resolution)
        if state is None:
            return {}
        built = state.get("built")
        if built is None:
            built = {}
            for symbol, series in state["buckets"].items():
                built[symbol] = [
                    Bar.build(t=start, o=d["o"], h=d["h"], l=d["l"],
                              c=d["c"], v=d["v"])
                    for start, d in sorted(series.items())
                ]
            state["built"] = built
        return built

    def filled_symbol_bars(self, session: date, resolution: str,
                           symbol: str) -> list[Bar]:
        """One symbol's second/ten-second chart, dense on the tape, as it
        trades.

        The ticks themselves only exist where prints happened, and a bar
        chart drawn straight from them shows dots surrounded by holes -
        unreadable. A real seconds chart carries the *last quote* forward:
        every bucket between prints is a doji at the previous close, volume
        zero, exactly the shape standing tape questions draw. The carry
        runs from the symbol's first print to the newest instant the tape
        observed, which is the capture's own clock, not the wall clock - so
        a stalled recorder stops the chart at the night it stopped, instead
        of lying flat bars into the dark.
        """
        state = self._tick_state(session, resolution)
        if state is None:
            return []
        spec = ladder.spec_for(resolution)
        if spec.seconds is None:
            return []
        step = timedelta(seconds=spec.seconds)
        ordered = sorted(state["buckets"].get(symbol, {}).items())
        if not ordered:
            return []
        till = state["last_moment"]
        out: list[Bar] = []
        carry: float | None = None
        moment = ordered[0][0]
        for start, dictionary in ordered:
            while moment < start and carry is not None:
                out.append(Bar.build(t=moment, o=carry, h=carry, l=carry,
                                     c=carry, v=0))
                moment += step
            out.append(Bar.build(t=start, o=dictionary["o"],
                                 h=dictionary["h"], l=dictionary["l"],
                                 c=dictionary["c"], v=dictionary["v"]))
            carry = dictionary["c"]
            moment = start + step
        # The tape's own tail: buckets after the last print, until the
        # capture observed its newest instant.
        if carry is not None and till is not None:
            while moment <= till:
                out.append(Bar.build(t=moment, o=carry, h=carry, l=carry,
                                     c=carry, v=0))
                moment += step
        return out

    # ------------------------------------------------------------- indexes
    def _previous_index_close(self, symbol: str, session: date) -> float | None:
        """The exchange's own last index level before ``session``, if banked.

        The durable index store keeps one day's exchange minutes per date, so
        the previous session's closing level is its last minute. A day the
        store does not hold is an honest None: the watchlist then has no
        previous close to measure against and says so instead of borrowing a
        level from a different scale.
        """
        try:
            days = self._indices.days()
        except OSError:
            return None
        floor = session.isoformat()
        for text in reversed(days):
            if text >= floor:
                continue
            try:
                rows = self._indices.read(text).get(symbol) or []
            except (OSError, ValueError):
                return None
            if rows:
                return rows[-1].c
        return None

    def _index_venue_grid(self, name: str, session: date, *, fetch: bool
                          ) -> list[Bar]:
        """The chart datafeed's own index minutes for one session, cached.

        Read only by a chart that asks for the index and only while the
        session's grid has a closed minute missing. A forming session asks
        again at most once a minute; a finished day is kept once.
        """
        key = (session.isoformat(), name)
        now = time.monotonic()
        with self._venue_lock:
            cached = self._index_venue.get(key)
            if cached is not None and (
                    not fetch or self.session_finished(session)
                    or now - cached[0] < self.VENUE_REFRESH_SECONDS):
                return list(cached[1])
        if not fetch or not self._venue_fill_enabled:
            return []
        feed_symbol = scstrade.INDEX_FEED_SYMBOLS.get(name)
        if not feed_symbol:
            return []
        try:
            rows = scstrade.fetch_index_minutes(feed_symbol, session, session)
            bars = scstrade.session_bars(rows, session)
        except (UpstreamError, OSError, ValueError):
            return []
        with self._venue_lock:
            self._index_venue[key] = (time.monotonic(), list(bars))
        return bars

    def _merge_index_venue(self, venue: list[Bar], capture: list[Bar],
                           stored: list[Bar]) -> tuple[list[Bar], bool]:
        """Use the datafeed's minutes and keep any newer live capture bar."""
        held = {bar.t: bar for bar in venue}
        venue_times = set(held)
        for bar in tuple(stored) + tuple(capture):
            if bar.t not in held:
                held[bar.t] = bar
        used_capture = any(bar.t not in venue_times for bar in capture)
        return sorted(held.values(), key=lambda bar: bar.t), used_capture

    def _exchange_index_minutes(self, session: date, *, fetch: bool = False,
                                names: Sequence[str] | None = None
                                ) -> dict[str, list[Bar]]:
        """The exchange's own index minutes for a session.

        Built from the EXS-FEED frames the recorder banked and cached per
        capture identity, so a live file re-reads as it grows and a finished
        session reads once. A stored day that holds more minutes than the
        capture's frames - the chart datafeed's complete day - wins over the
        capture, because a thin capture series is not the complete session.
        When a chart asks for an index session whose closed minutes are not
        all held, the datafeed's own minutes fill the gap and the live
        capture keeps its newest forming minute.
        """
        day = session.isoformat()
        stored = self._indices.read(session)
        path = self.capture_for(session)
        built: dict[str, list[Bar]] = {}
        if path is not None:
            try:
                stat = path.stat()
            except OSError:
                stat = None
            if stat is not None:
                key = (day, str(path), stat.st_size, stat.st_mtime_ns)
                cached = self._index_cache.get(day)
                if cached is not None and cached[0] == key:
                    built = cached[1]
                else:
                    for name, rows in ((INDEX_KSE100,
                                        index_feed.minute_bars(path, session, INDEX_KSE100)),
                                       (INDEX_KMIALLSHR,
                                        index_feed.minute_bars(path, session, INDEX_KMIALLSHR))):
                        bars: list[Bar] = []
                        for row in rows:
                            start = row["t"]
                            if not ladder.in_session(start):
                                continue
                            bars.append(Bar.build(
                                t=start, o=row["o"], h=row["h"], l=row["l"],
                                c=row["c"], v=row["v"] or 0.0))
                        if bars:
                            built[name] = bars
                    self._index_cache[day] = (key, built)
                    # A finished session is banked whole, once. Today's file
                    # is still growing, so its partial day is never written.
                    if built and self.session_finished(session):
                        try:
                            self._indices.write(session, built)
                        except OSError:
                            pass
        fetch_names = set(names or ()) if fetch else set()
        answer: dict[str, list[Bar]] = {}
        for name in sorted(set(built) | set(stored) | fetch_names):
            from_capture = built.get(name) or []
            from_store = stored.get(name) or []
            if len(from_store) > len(from_capture):
                base = from_store
                origin = "datafeed"
            elif from_capture:
                base = from_capture
                origin = "capture"
            else:
                base = from_store
                origin = "datafeed"
            if fetch and name in fetch_names and (
                    not base or not self._grid_complete(session, base)):
                venue = self._index_venue_grid(name, session, fetch=True)
                if venue:
                    base, used_capture = self._merge_index_venue(
                        venue, from_capture, from_store)
                    origin = "mixed" if used_capture else "datafeed"
            if base:
                answer[name] = base
                self._index_origin[(day, name)] = origin
        return answer

    def _exchange_index(self, symbol: str, session: date,
                        resolution: str) -> list[Bar] | None:
        """The exchange's own index bars at `resolution`, or None to fall back.

        Minutes are the read path's own grain; every coarser intraday rung is
        folded through the one `ladder.aggregate` rule; calendar rungs chain
        the sessions the captures hold. None means "this session's capture
        holds no index frames": the caller then says so and serves the
        computed proxy instead, labelled as a proxy.
        """
        minutes = self._exchange_index_minutes(session, fetch=True,
                                               names=(symbol,))
        base = minutes.get(symbol)
        if not base:
            return None
        spec = ladder.spec_for(resolution)
        if spec.id == "1m" or minutes is None:
            return base
        if spec.calendar:
            chain = self._exchange_index_calendar(symbol, resolution)
            if not chain:
                return base
            wanted = ladder.calendar_key(
                datetime(session.year, session.month, session.day, 12,
                         tzinfo=ladder.law.KARACHI), resolution)
            day_rows = [bar for bar in chain
                        if ladder.calendar_key(
                            datetime.fromisoformat(bar.t), resolution) == wanted]
            return day_rows or base
        return ladder.aggregate(base, resolution)

    def _exchange_index_calendar(self, symbol: str,
                                 resolution: str) -> list[Bar]:
        """Chain every capture's real index minute into calendar bars."""
        window_start = self._window_start()
        days = {day for day in self._available_days()
                if day >= window_start and self.capture_for(day) is not None}
        for text in self._indices.days():
            try:
                banked = date.fromisoformat(text)
            except ValueError:
                continue
            if banked >= window_start:
                days.add(banked)
        parts: list[Bar] = []
        for day in sorted(days):
            minutes = self._exchange_index_minutes(
                day, fetch=True, names=(symbol,)).get(symbol, [])
            if minutes:
                parts.extend(minutes)
        return ladder.aggregate(parts, resolution)

    def _index_intraday(self, symbol: str, session: date,
                        resolution: str) -> list[Bar]:
        """One session of the proxy, cached by the session's own identity.

        A proxy reads every member's minutes for its session, so a merged
        chart of twenty sessions used to walk three hundred scrips twenty
        times on every request. The answer is a function of the stored
        session alone, so it is cached exactly like a folded rung: keyed by
        that session's archive identity, and never kept for the session that
        is still forming.
        """
        cache = self._candle_cache
        identity = (self._session_identity(session)
                    if cache is not None and self.session_finished(session)
                    else None)
        if cache is not None and identity is not None:
            try:
                if cache.session_capture(symbol, resolution,
                                         session) == identity:
                    rows = cache.read(symbol, resolution, day=session)
                    if rows:
                        return rows
            except CacheError:
                pass  # a cache that cannot answer is a cache miss
        bars = self._index_proxy(symbol, session, resolution)
        if cache is not None and bars and identity is not None:
            try:
                cache.put_session(symbol, resolution, bars, day=session,
                                  capture=identity)
            except (CacheError, ContractError):
                pass  # refusing to store is never a reason to fail a read
        return bars

    def _index_proxy(self, symbol: str, session: date,
                     resolution: str) -> list[Bar]:
        """One session of a transparent equal-weight index proxy."""
        spec = ladder.spec_for(resolution)
        if spec.subminute:
            base = self._tick_day(session, resolution)
        else:
            base = {}
            for name in self._index_universe(session):
                try:
                    rows = self._minute_history(name, session)
                except UpstreamError:
                    continue
                folded = ladder.aggregate(rows, resolution)
                if folded:
                    base[name] = folded
        if not base:
            return []
        names = self._index_members(symbol, base)
        if not names:
            return []
        times: set[datetime] = set()
        for name in names:
            for bar in base[name]:
                times.add(datetime.fromisoformat(bar.t))
        rows = {name: {datetime.fromisoformat(bar.t): bar
                       for bar in base[name]} for name in names}
        level = 1000.0
        previous: dict[str, float] = {}
        out: list[Bar] = []
        for moment in sorted(times):
            present = [(name, rows[name][moment]) for name in names
                       if moment in rows[name]]
            if not present:
                continue
            if not previous:
                previous = {name: bar.o for name, bar in present}
            ratios: list[float] = []
            values = {"o": [], "h": [], "l": [], "c": []}
            volume = 0.0
            for name, bar in present:
                base_price = previous.get(name, bar.o)
                if base_price <= 0:
                    continue
                values["o"].append(bar.o / base_price)
                values["h"].append(bar.h / base_price)
                values["l"].append(bar.l / base_price)
                values["c"].append(bar.c / base_price)
                volume += bar.v
            if not values["c"]:
                continue
            mean = {key: sum(items) / len(items)
                    for key, items in values.items()}
            opened = level * mean["o"]
            high = level * max(mean["h"], mean["o"], mean["c"], mean["l"])
            low = level * min(mean["l"], mean["o"], mean["c"], mean["h"])
            close = level * mean["c"]
            out.append(Bar.build(t=moment, o=round(opened, 4),
                                 h=round(max(high, opened, close), 4),
                                 l=round(min(low, opened, close), 4),
                                 c=round(close, 4), v=round(volume, 4)))
            for name, bar in present:
                previous[name] = bar.c
            level = close
        return out

    def _index_members(self, symbol: str, base: dict[str, list[Bar]]) -> list[str]:
        names = sorted(base)
        if symbol == INDEX_KMIALLSHR:
            return names
        ranked = sorted(
            names,
            key=lambda name: sum(bar.v * bar.c for bar in base[name]),
            reverse=True,
        )
        return ranked[:INDEX_WEIGHT_LIMIT]

    def _index_universe(self, session: date) -> list[str]:
        """The symbols to read for an index, derived from what the day holds."""
        if self._archive.manifest(session) is not None:
            return self._archive.symbols(session)
        try:
            return self._universe_for(session, self.capture_for(session))[0]
        except UpstreamError:
            return []

    def _eod_index_calendar(self, symbol: str) -> list[Bar]:
        """The EOD window, cached until the store or window changes."""
        window_start = self._window_start()
        floor = window_start.isoformat()
        days = [text for text in self._eod.days() if text >= floor]
        if not days:
            return []
        key = (floor, len(days), days[0], days[-1])
        with self._cache_lock:
            found = self._eod_index_cache.get(symbol)
            if found is not None and found[0] == key:
                return list(found[1])
            bars = eod_index_daily(self._eod, symbol, start=window_start)
            self._eod_index_cache[symbol] = (key, bars)
            return list(bars)

    def _index_calendar(self, symbol: str, resolution: str) -> list[Bar]:
        """A calendar index: the EOD decade, with the real recent chain on top.

        The exchange's own EXS-FEED frames only exist for the sessions the
        recorder captured. The daily EOD store reaches back a decade, so its
        equal-weight proxy is the only continuous history available; the
        recent official chain is spliced at its first open, which keeps the
        reader from seeing a jump between the proxy and the real level.
        """
        daily = self._eod_index_calendar(symbol)
        official = self._exchange_index_calendar(symbol, "1D")
        if official:
            # The exchange's minute frames are stamped at the minute they
            # arrived, not at calendar noon. A daily rung with a 09:17 stamp
            # is not a close, so normalise the official chain before it can
            # replace any EOD row.
            official = [self._at_noon(bar) for bar in official]
            if daily:
                first_day = official[0].t[:10]
                # Anchor the proxy on the newest day before the official
                # chain, so the two series meet at the splice. Anchoring on
                # the first proxy day multiplies the whole decade by the
                # decade's total return and prints millions beside the index.
                anchor_bar = None
                for bar in daily:
                    if bar.t[:10] >= first_day:
                        break
                    anchor_bar = bar
                anchor = anchor_bar.c if anchor_bar is not None else 0.0
                scale = (official[0].o / anchor
                         if anchor > 0 and official[0].o > 0 else 1.0)

                def scaled(bar: Bar) -> Bar:
                    return Bar.build(
                        t=bar.t, o=bar.o * scale, h=bar.h * scale,
                        l=bar.l * scale, c=bar.c * scale, v=bar.v)

                by_day: dict[str, Bar] = {
                    bar.t[:10]: scaled(bar)
                    for bar in daily if bar.t[:10] < first_day
                }
                # The exchange chain is authoritative on every day it has a
                # bar. Some captured days have no index frame, though, and the
                # EOD proxy does; keep that day instead of dropping it between
                # two official sessions.
                for bar in daily:
                    if bar.t[:10] >= first_day:
                        by_day.setdefault(bar.t[:10], scaled(bar))
                for bar in official:
                    by_day[bar.t[:10]] = bar
                daily = [by_day[key] for key in sorted(by_day)]
            else:
                daily = official
        if daily:
            return ladder.aggregate(daily, resolution)
        # No EOD store and no exchange chain: retain the old intraday-only
        # fallback for a deployment that still has captures but no daily rows.
        days = [day for day in self._available_days()
                if day >= self._window_start()]
        if not days:
            return []
        level = 1000.0
        fallback: list[Bar] = []
        for day in days:
            intraday = self._index_intraday(symbol, day, "1m")
            if not intraday:
                continue
            scale = level / 1000.0
            scaled = [Bar.build(t=bar.t, o=bar.o * scale, h=bar.h * scale,
                                l=bar.l * scale, c=bar.c * scale, v=bar.v)
                      for bar in intraday]
            day_bar = ladder.aggregate(scaled, "1D")
            if not day_bar:
                continue
            fallback.append(day_bar[0])
            level = day_bar[0].c
        return ladder.aggregate(fallback, resolution)

    def latest(self, symbol: str, resolution: str = RESOLUTION_MINUTE, *,
               since: str | None = None, day: date | str | None = None,
               ) -> list[Bar]:
        """The newest bars, filtered to those at or after `since` when given."""
        bars = self.history(symbol, resolution, day=day)
        if since:
            bars = [bar for bar in bars if bar.t >= since]
        return bars

    def notes(self, symbol: str, *, day: date | str | None = None) -> list[str]:
        session = _as_date(day)
        symbol = symbol.strip().upper()
        if session is None:
            session = self.session_day()
            if (symbol in INDEX_SYMBOLS
                    and self.capture_for(session) is None
                    and not self._indices.has(session)):
                # A calendar chart on a closed day draws the newest banked
                # index session, so describe that day rather than today's
                # empty capture.
                banked = [date.fromisoformat(text)
                          for text in self._indices.days()]
                older = [item for item in banked if item <= self.today()]
                if older:
                    session = older[0]
        if symbol in INDEX_SYMBOLS:
            exchange = self._exchange_index(symbol, session, "1m")
            if exchange:
                first, last = exchange[0], exchange[-1]
                origin = self._index_origin.get((session.isoformat(), symbol))
                if origin == "capture":
                    source_line = (
                        "the exchange's own published "
                        f"{symbol} level, read from the broker feed's "
                        "EXS-FEED index frames the recorder banked")
                    tail_line = (
                        "the level, the session high and low and the day's "
                        "change are the index frames' own numbers, at the "
                        "minute each frame arrived; frames stop when the "
                        "recorder stopped")
                elif origin == "mixed":
                    source_line = (
                        f"the exchange's own published {symbol} level, from "
                        "the chart datafeed's index minutes with the "
                        "recorder's newest EXS-FEED frame")
                    tail_line = (
                        "the earlier minutes are the published index minutes, "
                        "and the live tail is the frame the recorder banked")
                else:
                    source_line = (
                        f"the exchange's own published {symbol} level, "
                        "banked from the chart datafeed's index minutes")
                    tail_line = (
                        "the level, the session high and low are the "
                        "published index minutes, folded on the session "
                        "law's own grid")
                return [
                    f"{source_line} ({len(exchange)} minute(s), "
                    f"{first.t[11:16]} to {last.t[11:16]} Karachi)",
                    tail_line,
                    "older calendar history is an EOD-based equal-weight "
                    "proxy, not the exchange's official history",
                ]
            capture = self.capture_for(session)
            if capture is None and self._archive.manifest(session) is not None:
                lines = [f"the index frames live in the capture files, and the "
                         f"archive keeps no index series, so {session.isoformat()} "
                         f"has no exchange index to serve"]
            else:
                lines = [f"no EXS-FEED index frame was banked for "
                         f"{session.isoformat()} in "
                         f"{capture.name if capture else 'any capture'}"]
            members = len(self._index_universe(session))
            lines.append(
                f"no exchange level is available, so {symbol} is a computed "
                f"proxy from this session's tape and the EOD store")
            if self._eod.days():
                lines.append(
                    "the decade-long calendar history is an equal-weight "
                    "proxy from the banked EOD rows, scaled to the first "
                    "banked exchange level; it is not the official index")
            if symbol == INDEX_KSE100:
                return lines + [
                    f"{INDEX_KSE100} is the equal-weight "
                    f"return of the {min(INDEX_WEIGHT_LIMIT, members)} "
                    f"constituents with the largest traded value in this "
                    f"session, selected from the {members} symbols the tape "
                    f"printed",
                    "this is not the exchange's official KSE100 level; it is "
                    "a transparent breadth chart of the session's own tape, "
                    "with the level set to 1000 at its first bucket",
                ]
            return lines + [
                f"{INDEX_KMIALLSHR} is a computed proxy: the equal-weight "
                f"return of every one of the {members} symbols the tape "
                f"printed in this session",
                "this is not the exchange's official KMIALLSHR level; it is "
                "a transparent breadth chart of the session's own tape, "
                "with the level set to 1000 at its first bucket",
            ]
        summary = self._archive.summary(session)
        archived_session = self.session_finished(session) and summary is not None
        if archived_session and self._archive.has(session, symbol):
            lines = [f"this is the archived {session.isoformat()} session "
                     f"({summary.bars:,} bars over {summary.symbols} symbols, "
                     f"stored {summary.built_at or 'earlier'})"]
            capture = summary.capture or {}
            if capture.get("sha256"):
                lines.append(f"built from {capture.get('name')}, "
                             f"sha256 {capture['sha256'][:16]}...")
            return lines
        try:
            tape = self._day(session)
        except UpstreamError:
            return []
        return self._notes(tape, symbol)

    def served_from_archive(self, symbol: str, *,
                            day: date | str | None = None) -> bool:
        """Did this symbol's series for this day come from the archive?

        True exactly when the read path reads the archive: a day whose
        post-market window has closed that the archive holds this symbol in.
        A forming session is never served from the archive unless its
        capture is unreadable, so its chart is not labelled a stored one.
        """
        session = _as_date(day) or self.session_day()
        symbol = symbol.strip().upper()
        finished = self.session_finished(session)
        if symbol in INDEX_SYMBOLS:
            if self._exchange_index(symbol, session, "1m") is not None:
                return self.capture_for(session) is not None and finished
            return finished and self._archive.manifest(session) is not None
        return finished and self._archive.has(session, symbol)

    def source_info(self, symbol: str, *, day: date | str | None = None) -> SourceInfo:
        """Which source answers for this symbol on this day, and its words."""
        if symbol.strip().upper() in INDEX_SYMBOLS:
            session = _as_date(day) or self.session_day()
            if self._exchange_index(symbol, session, "1m") is not None:
                return SOURCE_INDEX
            return SOURCE_INDEX_PROXY
        return (SOURCE_ARCHIVE if self.served_from_archive(symbol, day=day)
                else SOURCE)

    def capture_health(self) -> dict:
        """Fresh capture-file identity without parsing its complete history."""
        session = self.session_day()
        capture = self.capture_for(session)
        try:
            stat = capture.stat() if capture is not None else None
        except OSError:
            stat = None
        if stat is None:
            return {"available": False, "day": session.isoformat(),
                    "capture": None,
                    "detail": "no readable live capture is available"}
        return {
            "available": True,
            "day": session.isoformat(),
            "capture": {
                "available": True,
                "capture_age_seconds": round(max(
                    0.0, self._clock().timestamp() - stat.st_mtime), 2),
                "capture_bytes": stat.st_size,
                "path": capture.name,
            },
        }

    def session_effect(self) -> dict:
        """What the tape says about the session as a whole, for /api/health.

        Health is a frequent, lightweight probe: it reports capture and archive
        identity without rebuilding the entire universe's OHLC bars.
        """
        session = self.session_day()
        capture = self.capture_for(session)
        try:
            capture_stat = capture.stat() if capture is not None else None
        except OSError:
            capture_stat = None
        archived = self._archive.summary(session)
        capture_health = None
        if capture_stat is None:
            capture_health = {"available": False,
                              "detail": (f"no broker tape is banked for {session.isoformat()}"
                                         if capture is None else "the capture cannot be read"),
                              "capture_age_seconds": None,
                              "capture_bytes": 0,
                              "path": capture.name if capture is not None else None}
        else:
            capture_health = {"available": True,
                              "capture_age_seconds": max(
                                  0.0, (self._clock().timestamp() - capture_stat.st_mtime).real),
                              "capture_bytes": capture_stat.st_size,
                              "path": capture.name}
        try:
            tape = self._day(session)
        except UpstreamError as exc:
            return {"available": False, "detail": exc.detail,
                    "day": session.isoformat(),
                    "capture": capture_health,
                    "archive": archived.as_dict() if archived else None,
                    "archive_days": len(self._archive.days()),
                    "capture_dirs": [str(item) for item in self._capture_dirs]}
        return {"available": True,
                "day": session.isoformat(),
                "symbols_with_bars": tape.symbols_with_bars,
                "priced_bars": tape.priced_bars,
                "carried_bars": tape.carried_bars,
                "rows_seen": tape.rows_seen,
                "volume_available": tape.volume_available,
                "capture": capture_health,
                "path": tape.path.name if tape.path else None,
                "archive_days": len(self._archive.days()),
                "capture_dirs": [str(item) for item in self._capture_dirs],
                "first_observation": (
                    tape.first_observation.isoformat(timespec="seconds")
                    if tape.first_observation else None)}

    # ---------------------------------------------------------- internals
    def _archive_session_best_effort(self, day: date) -> None:
        """Store a finished session on the way past, and never fail a chart."""
        capture = self.capture_for(day)
        try:
            tape = self._day(day)
            self._archive.write(
                tape, capture=identify(capture) if capture else None,
                built_at=self._clock().isoformat(timespec="seconds"))
            if self.session_finished(day):
                self._exchange_index_minutes(day)
        except Exception:  # noqa: BLE001 - an archive write may not break a read
            return


def _names_a_symbol(line: str, tape: "tape_bars.TapeBars") -> bool:
    """Does this sentence name any symbol the tape carried?"""
    return any(symbol in line for symbol in tape.bars)


def _day_from_capture_name(name: str) -> str | None:
    """``capture_20261016.ndjson`` to ``2026-10-16``, or None."""
    stem = name
    if stem.startswith("capture_"):
        stem = stem[len("capture_"):]
    if stem.endswith(".ndjson"):
        stem = stem[: -len(".ndjson")]
    digits = "".join(character for character in stem if character.isdigit())
    if len(digits) != 8:
        return None
    return f"{digits[0:4]}-{digits[4:6]}-{digits[6:8]}"


def _as_date(value: date | str | None) -> date | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value).strip()
    if not text:
        return None
    try:
        return date.fromisoformat(text)
    except ValueError as exc:
        raise UpstreamError(UpstreamError.SCHEMA_CHANGE,
                            f"{text!r} is not a YYYY-MM-DD day") from exc
