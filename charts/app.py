"""The command line entry point: a foreground chart service, nothing else.

This process is the whole runtime. It is started by a human, it serves until
it is stopped, and it leaves nothing behind: no schedule, no daemon, no
watcher, no autostart entry. That is deliberate, because it is the shape the
project's machine rule asks for (AGENTS.md: the owner's PC runs what he asks
for, and only while he asks for it).

It refuses two situations outright rather than being clever about them:

* **GitHub Actions.** The Actions minutes are reserved for the market-hours
  scans, so the chart service declines to start there (``GITHUB_ACTIONS`` is
  set on every runner). Tests import the modules directly; they never start
  ``main``.
* **A public bind without saying so.** The default host is loopback. Binding
  to anything else needs ``--allow-public-bind`` on the command line, because
  a chart service opened to a network is a decision, not a default.

Usage::

    python -m charts --source replay --symbols REPLAY1 --once   # one pass
    python -m charts --source tape --port 8787                  # the real one
    python -m charts --sessions                    # what can be charted
    python -m charts --build-archive latest        # store a session for good

The last two are the 24/7 pair: a session is stored once, precisely, and every
later look at it (a Saturday, a week later, a research pass) reads the archive
instead of a recorder that is not running.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
import threading
import time as _time
from datetime import date, datetime, timedelta
from pathlib import Path

from charts import __version__, sessions
from charts import resolutions as ladder
from charts.adapters import SOURCES
from charts.adapters.replay import ReplaySource
from charts.adapters.tape import TapeSource, read_universe
from charts.archive import discover_capture_dirs
from charts.candle_cache import DEFAULT_CACHE_PATH
from charts.contract import RESOLUTION_MINUTE
from charts.eod import decade_start
from charts.lightweight import (
    DEFAULT_INGEST_SECONDS,
    EOD_MAINTENANCE_SECONDS,
    MIN_INGEST_SECONDS,
)
from charts.http import ChartServer
from charts.ingest import Ingestor
from charts.store import BarStore

LOGGER = logging.getLogger("charts.app")

#: The service's own defaults. The port is high and uncommon so it does not
#: collide with a development server or another tool on this machine.
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8788
DEFAULT_INTERVAL = DEFAULT_INGEST_SECONDS

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_STATIC = ROOT / "web" / "dist"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m charts",
        description="Charts of Rehan: serve chart bars and the built web app.",
    )
    parser.add_argument("--source", choices=sorted(SOURCES), default="tape",
                        help="where bars come from (default: tape)")
    parser.add_argument("--symbols", default="",
                        help="comma separated symbols to keep warm; empty "
                             "means serve exactly what a chart asks for")
    parser.add_argument("--resolution", default="",
                        help="force one resolution (default: the source's "
                             "finest)")
    parser.add_argument("--interval", type=float, default=DEFAULT_INTERVAL,
                        help="seconds between polls per watched symbol "
                             f"(default: {DEFAULT_INTERVAL:g})")
    parser.add_argument("--host", default=DEFAULT_HOST,
                        help=f"bind address (default: {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT,
                        help=f"port (default: {DEFAULT_PORT})")
    parser.add_argument("--static", default=str(DEFAULT_STATIC),
                        help="directory of the built web app to serve")
    parser.add_argument("--cors", default="",
                        help="comma separated extra origins allowed to call "
                             "the API (the Vite dev server is always allowed)")
    parser.add_argument("--tape-dir", action="append", default=[],
                        metavar="DIR", dest="tape_dir",
                        help="where to look for capture_YYYYMMDD.ndjson "
                             "recording files (repeatable; default: this "
                             "project's own data directories, plus the parent "
                             "recorder directory when it holds captures)")
    parser.add_argument("--archive-dir", default="",
                        help="where the durable session archive lives "
                             "(default: data/archive)")
    parser.add_argument("--cache-dir", default="",
                        help="where the disposable candle and pane caches "
                             "live (default: data/cache/candles.sqlite3)")
    parser.add_argument("--no-cache", action="store_true",
                        help="neither read nor write the local candle or "
                             "pane caches")
    parser.add_argument("--day", default="",
                        help="serve this session (YYYY-MM-DD) instead of the "
                             "Karachi day of the clock")
    parser.add_argument("--sessions", action="store_true",
                        help="list every session this service can draw, with "
                             "its identity, then exit")
    parser.add_argument("--build-archive", default="", metavar="DAY",
                        help="read one session from its capture and store it "
                             "in the durable archive (YYYY-MM-DD, or 'today' "
                             "or 'latest'), then exit")
    parser.add_argument("--allow-public-bind", action="store_true",
                        help="required when --host is not a loopback address")
    parser.add_argument("--once", action="store_true",
                        help="poll once, print the health report as JSON, "
                             "and exit (the runnable example mode)")
    parser.add_argument("--log-level", default="INFO",
                        help="logging level (default: INFO)")
    parser.add_argument("--version", action="version",
                        version=f"charts-of-rehan {__version__}")
    return parser


def _symbols(text: str) -> list[str]:
    seen: list[str] = []
    for chunk in text.replace(";", ",").split(","):
        symbol = chunk.strip().upper()
        if symbol and symbol not in seen:
            seen.append(symbol)
    return seen


def _tape_dirs(args) -> tuple[Path, ...]:
    """Where the capture files are, explicitly or by discovery.

    An explicit ``--tape-dir`` replaces discovery entirely, so an operator who
    names a directory gets exactly that directory and nothing else. With no
    flag, discovery is the documented order in ``charts/archive.py``: the
    environment, this project's own directories, then the parent recorder
    directory only if it actually holds captures. Discovery lives here and not
    in the library, so the library's search is predictable to a test.
    """
    explicit = tuple(Path(item) for item in (args.tape_dir or []))
    return explicit or discover_capture_dirs()


def _serving(args) -> bool:
    """True when this process will listen, rather than run one command."""
    return not (args.sessions or args.build_archive or args.once)


def _cache_path(args) -> Path | None:
    """Where the disposable candle cache lives for this run, or None.

    A one-shot command gains nothing from a persistent cache and must not
    create runtime files it will never read again, so the cache is on only
    for the long-running service. ``--no-cache`` exists for the day a chart
    has to be explained without a stored answer in the way.
    """
    if not _serving(args) or getattr(args, "no_cache", False):
        return None
    return Path(getattr(args, "cache_dir", "") or DEFAULT_CACHE_PATH)


def _source_for(args, clock=None):
    # The clock is resolved at call time, never captured at import: a caller
    # that patches the session law (a test, the offline demo) must get the
    # clock it patched rather than the one that was bound when this module
    # was first imported.
    clock = clock or sessions.law.now_karachi
    if args.source == "tape":
        cache_path = _cache_path(args)
        return TapeSource(
            clock=clock, capture_dirs=_tape_dirs(args),
            archive_dir=args.archive_dir or None,
            cache_path=cache_path,
            pane_cache_path=(cache_path.parent / "panes.sqlite3"
                             if cache_path is not None else None),
            day=args.day or None,
            # A quiet minute leaves no print, so the recording can hold a
            # hole the venue's own minute history closes. Only the service
            # asks for it: a one-shot command reads what is on disk.
            venue_fill=_serving(args))
    if args.source == "portal":
        return SOURCES["portal"](clock=clock)
    return ReplaySource(symbols=_symbols(args.symbols) or ["REPLAY1", "REPLAY2"],
                        clock=clock)


# The rolling ten-year anniversary rule lives in charts.eod so the read
# path and the maintenance pass cannot disagree about the oldest day.
#: Recent days a maintenance pass re-checks, so a shortfall the window edge
#: caused catches up politely instead of on every startup once.
EOD_CATCHUP_DAYS = 20
#: Sessions a repair pass re-checks for a capture that stopped before the
#: close. A day that is whole is never rewritten, so a wider window costs a
#: few file reads and no network read at all.
REPAIR_WINDOW_SESSIONS = 5
#: Finished sessions a catch-up pass looks back through for a day the
#: archive never received (for example while the machine was off).
ARCHIVE_CATCHUP_SESSIONS = 20
#: Maintenance cadence lives in charts.lightweight; see that file for the
#: machine budget.


class Refused(Exception):
    """A command that cannot run, carrying the sentence to print."""


def _fail(message: str) -> int:
    """One sentence on stderr and a failure exit code, never a traceback."""
    print(f"charts: {message}", file=sys.stderr)
    return 2


def _resolve_day(source: TapeSource, text: str):
    """``today``, ``latest`` or a date, as a day the archive understands."""
    wanted = (text or "").strip().lower()
    if wanted in ("today", "current"):
        return source.today()
    if wanted in ("latest", "last"):
        sessions_seen = source.sessions()
        if not sessions_seen:
            raise Refused(
                "no capture file and no archived session exists yet, so "
                "there is no latest session to store")
        return sessions_seen[0]["day"]
    return wanted


def _warm_symbols(args) -> list[str]:
    wanted = _symbols(args.symbols)
    if not wanted and args.source == "tape":
        # Start with just the indices. A scrip is watched as its chart opens,
        # and expires after the reader leaves: eager universe ingestion polls
        # hundreds of names on the owner's PC even when nobody is viewing them.
        wanted = ["KSE100"]
    return wanted


def check_environment(args) -> str | None:
    """Return the sentence that stops this process, or None to continue.

    The GitHub Actions refusal covers the service itself. Serving is the
    cloud-minute spend SO-12 reserves for the market-hours scans, so a runner
    never starts the listener. The bounded commands (--sessions,
    --build-archive, --once) answer from local files and exit, and CI has to
    run them to prove them.
    """
    serving = _serving(args)
    if serving and os.environ.get("GITHUB_ACTIONS"):
        return ("this is a foreground chart service and GitHub Actions "
                "minutes belong to the market-hours scans; run it on the "
                "owner's machine instead")
    host = args.host.strip().lower()
    loopback = (host in ("127.0.0.1", "::1", "localhost")
                or host.startswith("127."))
    if not loopback and not args.allow_public_bind:
        return (f"refusing to bind {args.host}: that is not a loopback "
                f"address; add --allow-public-bind if you mean it")
    if not 1 <= args.port <= 65535:
        return f"port {args.port} is outside 1 to 65535"
    if args.source not in SOURCES:
        return f"unknown source {args.source}"
    return None


def build(args) -> tuple[BarStore, Ingestor, ChartServer]:
    """Assemble the service. Pure wiring, so a test can call it directly."""
    source = _source_for(args)
    capabilities = source.capabilities()
    resolution = args.resolution or (
        RESOLUTION_MINUTE if RESOLUTION_MINUTE in capabilities.resolutions
        else capabilities.resolutions[0])
    try:
        resolution = ladder.normalise(resolution)
    except ValueError:
        raise SystemExit(
            f"source {source.name} does not serve {resolution}; it serves "
            f"{', '.join(capabilities.resolutions)}")
    if resolution not in capabilities.resolutions:
        raise SystemExit(
            f"source {source.name} does not serve {resolution}; it serves "
            f"{', '.join(capabilities.resolutions)}")
    store = BarStore()
    ingestor = Ingestor(store, source, resolution=resolution,
                        interval_seconds=max(MIN_INGEST_SECONDS, args.interval))
    static = Path(args.static) if args.static else None
    when = sessions.market_context()
    cors = tuple(_symbols(args.cors)) + ("http://localhost:5173",
                                         "http://127.0.0.1:5173")
    server = ChartServer((args.host, args.port), store=store,
                         ingestor=ingestor, source=source,
                         static_dir=static, allow_origins=cors,
                         default_resolution=resolution)
    for symbol in _warm_symbols(args):
        store.register_symbol(symbol, source=source.name)
        ingestor.watch(symbol)
    LOGGER.info("source %s serves %s at %s", source.name, resolution,
                capabilities.source.label)
    LOGGER.info("market %s (%s) on the Karachi clock, trading day: %s",
                when.phase, when.state, when.trading_day)
    return store, ingestor, server


def summary(server: ChartServer, store: BarStore) -> dict:
    """The one screen report: what this process is and what it has."""
    return {"health": server.health(),
            "symbols": [row.get("symbol") for row in store.symbols()]}


def _require_tape(args, source) -> TapeSource:
    if not isinstance(source, TapeSource):
        raise Refused(
            f"--sessions and --build-archive belong to the tape source, "
            f"which owns the durable session archive; --source is "
            f"{args.source}")
    return source


def _roll_eod_window(source: TapeSource, logger: logging.Logger) -> str:
    """One maintenance pass over the decade store: what it did, in a sentence.

    The store is a rolling ten-year window and the market does not pause for
    it: each new day the window's first day advances, and each new session
    the store is owed its day rows. The pass is bounded and cheap when
    nothing changed - a directory listing, two dict reads - and opens the
    network only for days that are genuinely missing and finished.
    """
    from charts.eod import backfill as eod_backfill, weekday_range
    from charts.universe import refresh_members

    store = source.eod
    now = sessions.law.now_karachi()
    today = sessions.law.as_karachi(now).date()
    window_start = decade_start(today)
    removed = store.prune(window_start)

    # The exchange's daily row is final only after the post-market window
    # closes (15:49 Mon-Thu, 16:49 Fri). The store writes a day once, so a
    # fetch during the regular close or post-market would freeze a partial
    # price for the whole day. The newest finished session is fetched first,
    # before membership refresh, index banking, sweep or older catch-up rows:
    # the closing price is the priority and the website shows it as soon as
    # the exchange publishes it.
    phase = sessions.law.market_phase(now)
    session_running = phase in (sessions.law.MarketPhase.OPEN,
                                sessions.law.MarketPhase.WARMUP,
                                sessions.law.MarketPhase.BREAK)
    finished_day = sessions.law.last_finished_trading_day(now)
    gather_through = today if sessions.law.session_finished(now) \
        else today - timedelta(days=1)
    start = today - timedelta(days=EOD_CATCHUP_DAYS)
    fetch_from = max(start, window_start)
    missing = [day for day in weekday_range(fetch_from, gather_through)
               if not store.read(day)]
    priority = None
    if (finished_day is not None and fetch_from <= finished_day <= gather_through
            and not store.read(finished_day)):
        priority = finished_day
        eod_backfill(store, first=priority, last=priority,
                     progress=logger.info)
    banked = 1 if priority is not None and store.read(priority) else 0
    if priority is not None:
        missing = [day for day in missing if day != priority]

    # The catalogue's stock list is the exchange's KMIALLSHR membership. It
    # changes on a rebalance, not per request, so the weekly cache is
    # refreshed from this pass and a failed fetch keeps the old list.
    try:
        refresh_members()
    except Exception as exc:  # noqa: BLE001 - cached membership is the fallback
        logger.warning("universe: %s: %s", type(exc).__name__, exc)

    # The exchange's index minutes are a separate durable series: bank every
    # finished session, and prune its oldest days on the same anniversary as
    # the scrip store. A failure here is logged, never fatal to the pass.
    removed_indices = 0
    banked_indices = 0
    try:
        removed_indices = len(source.prune_index_days(window_start))
        banked_indices = source.bank_index_days(since=window_start)
    except Exception as exc:  # noqa: BLE001 - logged, never fatal
        logger.warning("index store: %s: %s", type(exc).__name__, exc)

    # The portal keeps the current session's intraday prints only, so after
    # the close is the last moment a whole day can be banked with its opening
    # auction and every minute the recorder missed. One sweep per session, in
    # its own thread: the maintenance cadence must never wait on hundreds of
    # paced reads.
    if finished_day is not None:
        if not session_running:
            _sweep_session_prints(source, finished_day, logger)
        # Repair and catch-up read finished days from the datafeed, so they
        # may run while today's session is still trading without touching it.
        _repair_session(source, finished_day, logger)

    # Older gaps are caught up last; the newest finished day is never left
    # waiting behind them.
    if missing:
        banked += eod_backfill(store, first=missing[0], last=missing[-1],
                               progress=logger.info)["stored"]
    if removed or banked or removed_indices or banked_indices:
        sentence = (f"eod window: pruned {len(removed)} day(s) behind "
                    f"{window_start.isoformat()}, banked {banked} day(s), "
                    f"{banked_indices} index day(s) banked / "
                    f"{removed_indices} pruned")
        logger.info(sentence)
        return sentence
    return ""


#: Sessions this process has already swept or tried to sweep.
_SWEPT_SESSIONS: set[str] = set()
#: Sessions this process has already repaired or tried to repair.
_REPAIRED_SESSIONS: set[str] = set()
#: Missing-session sets this process has already tried to bank.
_CAUGHT_SESSIONS: set[tuple[str, ...]] = set()
#: The sweep thread of this process, so the repair pass can wait for it.
_SWEEP_THREAD: threading.Thread | None = None
#: The repair/catch-up thread of this process, so passes cannot overlap.
_REPAIR_THREAD: threading.Thread | None = None


def _sweep_session_prints(source, today, logger) -> None:
    """Bank one finished session from the exchange's own intraday prints.

    The exchange's print series cannot be read after the next open, so this
    is a one-shot pass: it runs once per session, in the background, in its
    own thread.

    The session it banks is the newest *finished trading session*, not the
    calendar day. On a Saturday, a holiday or a pre-open morning the venue
    still holds the previous session's prints, and that is exactly the
    session a reader opens the chart to see. It is also banked when the
    recorder has no capture for that session: a day the machine was off is
    the case this pass exists for, and the venue's own series is the only
    copy of it left. A day already banked from the print series is left
    alone, so a restart after the close does not repeat a whole sweep.
    """
    from charts import psx_intraday

    day = today
    while not sessions.law.is_trading_day(day):
        day -= timedelta(days=1)
        if (today - day).days > 14:
            return  # a fortnight of holidays: nothing to bank, and no loop
    stamp = day.isoformat()
    if stamp in _SWEPT_SESSIONS:
        return
    try:
        manifest = source.archive.manifest(day) or {}
    except Exception:  # noqa: BLE001 - an unreadable archive means "sweep it"
        manifest = {}
    if manifest.get("source") == psx_intraday.SOURCE:
        _SWEPT_SESSIONS.add(stamp)
        return
    _SWEPT_SESSIONS.add(stamp)

    def run():
        try:
            summary = psx_intraday.sweep(day)
            LOGGER.info("intraday sweep %s: %s", stamp, summary)
        except Exception as exc:  # noqa: BLE001 - logged, never fatal
            LOGGER.warning("intraday sweep %s: %s: %s", stamp,
                           type(exc).__name__, exc)

    global _SWEEP_THREAD
    _SWEEP_THREAD = threading.Thread(target=run, daemon=True,
                                     name="intraday-sweep")
    _SWEEP_THREAD.start()


def _repair_session(source, today, logger) -> None:
    """Re-bank a partly captured session and any finished session missing.

    The sweep above banks the newest finished day from the venue portal.
    This pass covers the two cases the portal cannot: a day the recorder
    only partly captured (thin against the session law), and a day that
    never reached the archive because the machine was off. The datafeed's
    whole series is the copy both are rebuilt from; a day that is already
    whole or a window with nothing missing fetches nothing. It runs in its
    own thread once per finished day / missing set: the maintenance cadence
    never waits on a whole universe of paced reads.
    """
    if not isinstance(source, TapeSource):
        return
    day = today
    while not sessions.law.is_trading_day(day):
        day -= timedelta(days=1)
        if (today - day).days > 14:
            return  # a fortnight of holidays: nothing to repair, and no loop
    stamp = day.isoformat()
    need_repair = stamp not in _REPAIRED_SESSIONS

    cutoff = min(day + timedelta(days=1),
                 sessions.law.now_karachi().date())
    missing: list[date] = []
    try:
        from charts import scstrade

        missing = scstrade.missing_sessions(
            days=ARCHIVE_CATCHUP_SESSIONS,
            archive_dir=source.archive.root, today=cutoff)
    except Exception as exc:  # noqa: BLE001 - retried on the next pass
        LOGGER.warning("archive catch-up: %s: %s",
                       type(exc).__name__, exc)
    key = tuple(item.isoformat() for item in missing)
    need_catchup = bool(key) and key not in _CAUGHT_SESSIONS

    global _REPAIR_THREAD
    if _REPAIR_THREAD is not None and _REPAIR_THREAD.is_alive():
        return
    if not need_repair and not need_catchup:
        return
    if need_repair:
        _REPAIRED_SESSIONS.add(stamp)
    if need_catchup:
        _CAUGHT_SESSIONS.add(key)

    def run():
        sweep = _SWEEP_THREAD
        if sweep is not None and sweep.is_alive():
            sweep.join(timeout=1800)
        from charts import scstrade

        if need_repair:
            try:
                summary = scstrade.repair_history(
                    days=REPAIR_WINDOW_SESSIONS,
                    archive_dir=source.archive.root,
                    today=today, progress=LOGGER.info)
            except Exception as exc:  # noqa: BLE001 - logged, never fatal
                LOGGER.warning("session repair: %s: %s",
                               type(exc).__name__, exc)
            else:
                for item in summary["written"]:
                    LOGGER.info("session repair: re-banked %s, %s scrip(s), "
                                "%s bar(s)", item["day"], item["symbols"],
                                item["bars"])
        if need_catchup:
            try:
                summary = scstrade.catch_up_history(
                    days=ARCHIVE_CATCHUP_SESSIONS,
                    archive_dir=source.archive.root, today=cutoff,
                    progress=LOGGER.info)
            except Exception as exc:  # noqa: BLE001 - retry next pass
                _CAUGHT_SESSIONS.discard(key)
                LOGGER.warning("archive catch-up: %s: %s",
                               type(exc).__name__, exc)
            else:
                for item in summary["written"]:
                    LOGGER.info("archive catch-up: banked %s, %s scrip(s), "
                                "%s bar(s)", item["day"], item["symbols"],
                                item["bars"])
        try:
            index_summary = scstrade.import_index_history(
                days=REPAIR_WINDOW_SESSIONS,
                archive_dir=source.archive.root,
                indices_dir=source._indices.root,
                progress=LOGGER.info)
        except Exception as exc:  # noqa: BLE001 - logged, never fatal
            LOGGER.warning("index bank: %s: %s", type(exc).__name__, exc)
        else:
            for item in index_summary["written"]:
                LOGGER.info("index bank: wrote %s, %s index(es), "
                            "%s bar(s)", item["day"], item["symbols"],
                            item["bars"])

    _REPAIR_THREAD = threading.Thread(target=run, daemon=True,
                                      name="session-repair")
    _REPAIR_THREAD.start()


def _eod_next_wait(now: datetime) -> float:
    """Seconds until the next pass, waking at post-market close.

    The regular cadence is 15 minutes. When the day's post-market window
    closes inside that wait, wake two seconds after it so the final closing
    prices are banked at once instead of up to 15 minutes late. Never faster
    than one second, and never longer than the normal cadence.
    """
    delay = EOD_MAINTENANCE_SECONDS
    bounds = sessions.law.post_market_bounds(now.date())
    if bounds is not None:
        closes = bounds[1]
        remaining = (closes - now).total_seconds()
        if 0 < remaining < delay:
            delay = remaining + 2.0
    return max(1.0, min(delay, EOD_MAINTENANCE_SECONDS))


def _start_eod_maintenance(source) -> None:
    """The background thread that keeps the decade store inside its window.

    Only the tape source has an EOD store, so anything else starts nothing:
    a replay source's decade store is the caller's own affair. A pass that
    raises is logged at warning level and the cadence continues; the thread
    is daemon so it cannot outlive the service it serves.
    """
    if not isinstance(source, TapeSource):
        return

    def loop():
        while True:
            started = sessions.law.now_karachi()
            try:
                _roll_eod_window(source, LOGGER)
            except Exception as exc:  # noqa: BLE001 - logged, never fatal
                LOGGER.warning("eod maintenance: %s: %s",
                               type(exc).__name__, exc)
            elapsed = max(0.0, (sessions.law.now_karachi()
                                - started).total_seconds())
            _time.sleep(max(1.0, _eod_next_wait(started) - elapsed))

    thread = threading.Thread(target=loop, daemon=True, name="eod-window")
    thread.start()
    LOGGER.info("eod rolling window: maintained at a %0.0f-minute cadence",
                EOD_MAINTENANCE_SECONDS / 60.0)


def _maintenance(args) -> int:
    """``--sessions`` and ``--build-archive``: two commands, no server.

    Both exist so the 24/7 promise is a thing the owner does once, on demand,
    rather than a background process. Neither starts a listener, neither
    registers anything, and both print JSON a shell can read.
    """
    try:
        source = _require_tape(args, _source_for(args))
        if args.sessions:
            print(json.dumps({"capture_dirs": [str(item)
                                              for item in source.capture_dirs],
                              "archive_dir": str(source.archive.root),
                              "sessions": source.sessions(hashes=bool(
                                  args.build_archive))},
                             indent=2, sort_keys=True))
            if not args.build_archive:
                return 0
        wanted = _resolve_day(source, args.build_archive)
    except Refused as refusal:
        return _fail(str(refusal))
    try:
        summary = source.archive_session(wanted)
    except Exception as exc:  # noqa: BLE001 - reported, never a traceback
        return _fail(f"cannot archive {wanted}: {exc}")
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    logging.basicConfig(
        level=getattr(logging, args.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    refusal = check_environment(args)
    if refusal:
        print(f"charts: {refusal}", file=sys.stderr)
        return 2
    if args.sessions or args.build_archive:
        return _maintenance(args)
    store, ingestor, server = build(args)
    if args.once:
        ingestor.step()
        print(json.dumps(summary(server, store), indent=2, sort_keys=True))
        ingestor.stop()
        server.server_close()
        return 0
    ingestor.start()
    _start_eod_maintenance(server.source)
    host, port = server.server_address[:2]
    LOGGER.info("serving on http://%s:%s (API at /api, UI at /)", host, port)
    LOGGER.info("this process is the whole runtime; stop it with Ctrl+C")
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        LOGGER.info("stopping on request")
    finally:
        server.shutdown_sources()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
