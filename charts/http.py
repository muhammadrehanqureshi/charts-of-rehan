"""The chart service's HTTP surface: REST, Server-Sent Events, static files.

The standard library only, on purpose. The service has to run on the owner's
machine and inside CI without a package install, and the whole API is four
routes and one event stream, so a framework would add a dependency without
adding a capability. What a framework would have given us is handled here
explicitly instead:

* **Routing** is a small table of (method, path) to handler, so an unknown
  path is a 404 with a JSON body rather than a stack trace.
* **Errors** are classified: a bad request is 400 with the contract's own
  sentence, an unknown symbol is 404, a source failure is 502/503/504 keyed
  to the upstream error category, and an unexpected exception is a 500 whose
  detail is logged and never leaked as HTML.
* **Caching** is explicit: every ``/api`` response carries
  ``Cache-Control: no-store``, because a chart that is served stale is worse
  than a chart that is slow.
* **CORS** is an allow list, never a wildcard. The development UI runs on
  Vite's own port, so that origin is allowed by default and anything else
  must be named on the command line.
* **SSE** is used instead of WebSocket because the traffic is one way:
  prices go to the browser, and the browser's questions are ordinary GETs.
  It costs no handshake protocol, no framing library, and it reconnects by
  itself in every browser.
"""

from __future__ import annotations

import json
import logging
import mimetypes
import queue
import sys
import threading
from datetime import date, datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable
from urllib.parse import parse_qs, unquote, urlparse

from charts import resolutions as ladder
from charts import sessions
from charts.contract import RESOLUTION_MINUTE, SCHEMA_VERSION, ContractError
from charts.ingest import Ingestor
from charts.ratelimit import UpstreamError
from charts import service
from charts.service import build_payload
from charts.store import BarStore

LOGGER = logging.getLogger("charts.http")

#: JSON bodies are small by construction: a series, a catalog, a health line.
MAX_QUERY_LENGTH = 2048


def error_body(code: str, detail: str) -> dict:
    return {"ok": False, "error": {"code": code, "detail": detail}}


class ChartHandler(BaseHTTPRequestHandler):
    """One request. The server instance carries the state it needs."""

    server_version = "charts-of-rehan/1"
    protocol_version = "HTTP/1.1"

    # ------------------------------------------------------------ plumbing
    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        LOGGER.info("%s - %s", self.address_string(), fmt % args)

    @property
    def state(self) -> "ChartServer":
        return self.server  # type: ignore[return-value]

    def _cors(self) -> None:
        origin = self.headers.get("Origin", "")
        if origin and origin in self.state.allow_origins:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type")

    def _send_json(self, body: dict, status: int = 200,
                   extra: dict | None = None) -> None:
        payload = json.dumps(body, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        # A stream never uses this finite-body helper; every JSON response
        # closes its socket so EventSource retries cannot accumulate idle
        # handler threads across browser restarts.
        self.send_header("Connection", "close")
        self._cors()
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(payload)
        self.close_connection = True

    def _send_error_json(self, status: int, code: str, detail: str) -> None:
        self._send_json(error_body(code, detail), status=status)

    # ------------------------------------------------------------- methods
    def do_OPTIONS(self) -> None:  # noqa: N802 - the base class's own naming
        self.send_response(HTTPStatus.NO_CONTENT)
        self._cors()
        self.send_header("Connection", "close")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        if len(self.path) > MAX_QUERY_LENGTH:
            self._send_error_json(414, "URI_TOO_LONG",
                                  "the query string is too long")
            return
        query = {key: values[-1] for key, values in
                 parse_qs(parsed.query).items()}
        try:
            if parsed.path.startswith("/api/"):
                self._route_api(parsed.path, query)
            else:
                self._serve_static(parsed.path)
        except ContractError as exc:
            self._send_error_json(400, "CONTRACT", str(exc))
        except UpstreamError as exc:
            status = {
                UpstreamError.TIMEOUT: 504,
                UpstreamError.EMPTY_ACK: 502,
                UpstreamError.SCHEMA_CHANGE: 502,
                UpstreamError.RATE_LIMITED: 503,
                UpstreamError.HTTP_ERROR: 502,
                UpstreamError.NOT_LISTED: 404,
                "CIRCUIT_OPEN": 503,
            }.get(exc.category, 502)
            self._send_json(error_body(exc.category, exc.detail), status=status,
                            extra={"Retry-After": "30"})
        except ConnectionError:
            # A browser that closes a stream, a phone that loses Wi-Fi and a
            # health probe that times out all look the same here. The request
            # is already over, so there is no response to send and no error
            # worth a traceback: trying to answer a disconnected client is
            # what turns one closed tab into a log full of noise.
            LOGGER.debug("client disconnected while serving %s", self.path)
        except Exception as exc:  # noqa: BLE001 - logged, never leaked
            LOGGER.exception("unhandled error serving %s", self.path)
            try:
                self._send_error_json(500, "INTERNAL", type(exc).__name__)
            except ConnectionError:
                LOGGER.debug("client disconnected before the 500 for %s",
                             self.path)

    # ----------------------------------------------------------------- API
    def _route_api(self, path: str, query: dict) -> None:
        if path == "/api/health":
            self._send_json(self.state.health())
            return
        if path == "/api/symbols":
            self._symbols(query)
            return
        if path == "/api/bars":
            self._bars(query)
            return
        if path == "/api/sessions":
            self._sessions()
            return
        if path == "/api/prints":
            self._prints(query)
            return
        if path == "/api/orderflow":
            self._orderflow(query)
            return
        if path == "/api/flow":
            # Older UI bundles used /api/flow; keep this harmless alias so a
            # stale open tab still reaches the current order-flow endpoint.
            self._orderflow(query)
            return
        if path == "/api/feed-health":
            # The fast probe never builds the whole session's OHLC bars. The
            # ordinary health route remains a detailed diagnostic endpoint.
            tape = (self.state.source.capture_health()
                    if callable(getattr(self.state.source, "capture_health", None))
                    else None)
            self._send_json({"ok": True, "tape": tape,
                             "recorder": self.state.recorder_health()})
            return
        if path == "/api/delta":
            self._delta(query)
            return
        if path == "/api/book":
            self._book(query)
            return
        if path == "/api/stream":
            self._stream(query)
            return
        self._send_error_json(404, "NO_ROUTE", f"no route for {path}")

    def _symbol_or_error(self, query: dict) -> str | None:
        symbol = (query.get("symbol") or "").strip().upper()
        if not symbol:
            self._send_error_json(400, "MISSING_SYMBOL",
                                  "add ?symbol=SYMBOL to the request")
            return None
        # The catalogue is the one answer for what this deployment carries:
        # it is already narrowed to the owner's price band and to the
        # exchange's current membership. A symbol the store happens to hold a
        # cached bar for is not enough, or a scrip that left the band would
        # still serve its old chart.
        if symbol not in {row["symbol"] for row in
                          self.state.source.catalog()}:
            self._send_error_json(
                404, "UNKNOWN_SYMBOL",
                f"{symbol} is not in this service's universe")
            return None
        return symbol

    def _payload(self, symbol: str, resolution: str, limit: int,
                 day: str | None = None, days: int = 0,
                 backfill: int = 0, fill: str = "") -> dict:
        """The chart payload for one symbol, via the shared builder.

        ``day`` names one session; without it the builder describes today and
        falls back to the newest stored session when today has nothing, which
        is what makes the chart useful at 02:00 on a Sunday. ``days`` bigger
        than one merges the newest sessions into one intraday chart, and
        ``backfill`` extends that merged chart with daily-grain history
        behind the intraday sessions it spans.
        """
        body = build_payload(self.state.store, self.state.source, symbol,
                             resolution, limit=limit,
                             moment=self.state.moment(), day=day,
                             days=days, backfill=backfill, fill=fill).as_dict()
        body["ok"] = True
        body["ingest"] = self.state.ingestor.health()
        return body

    def _symbols(self, query: dict) -> None:
        """The catalogue: names always, per-session facts when asked for.

        ``?day=YYYY-MM-DD`` (or ``?facts=1`` for the source's own session)
        asks the source what it actually holds for each symbol, which is what
        a watchlist needs to avoid printing an empty price. The plain call is
        unchanged, so an existing consumer keeps working.
        """
        day = self._day_or_error(query)
        if day is None:
            return
        wants_facts = bool(day) or query.get("facts") not in (None, "", "0")
        source = self.state.source
        catalog = getattr(source, "catalog", None)
        rows = None
        if callable(catalog):
            try:
                rows = catalog(day=day or None, facts=wants_facts)
            except TypeError:
                rows = catalog()
        if rows is None:
            rows = [{"symbol": name} for name in
                    (self.state.store.symbols() or source.catalog())]
        if not wants_facts:
            rows = [{"symbol": row["symbol"]} for row in rows]
        self._send_json({"ok": True, "day": day or None, "symbols": rows})

    def _prints(self, query: dict) -> None:
        """The tape's own order prints for one symbol, the live paper trail.

        ``?symbol=SYMBOL&day=YYYY-MM-DD&limit=N``. The events are the venue's
        prints as the capture held them and the totals are its own running
        counters, so a chart can draw the orders as they came and name how
        many there were. A source with no tape behind it (a snapshot source,
        say) answers a documented empty report rather than an error, because
        "no print ledger" is a fact about the source, not a failure.
        """
        symbol = self._symbol_or_error(query)
        if symbol is None:
            return
        day = self._day_or_error(query)
        if day is None:
            return
        try:
            limit = max(1, min(8000, int(query.get("limit", "3000"))))
        except ValueError:
            self._send_error_json(400, "BAD_LIMIT",
                                  "limit must be a whole number")
            return
        prints_for = getattr(self.state.source, "prints_for", None)
        if not callable(prints_for):
            self._send_json({
                "ok": True,
                "symbol": symbol,
                "day": day or None,
                "totals": None,
                "events": [],
                "events_total": 0,
                "days": [],
                "notes": [f"This source ({self.state.source.name}) serves "
                          f"bars without a print tape, so no order ledger "
                          f"exists to show."],
            })
            return
        try:
            span = max(0, min(30, int(query.get("days", "0"))))
        except ValueError:
            self._send_error_json(400, "BAD_DAYS",
                                  "days must be a whole number")
            return
        report = prints_for(symbol, day or None, limit=limit, days=span)
        self._send_json({"ok": True, **report})

    def _orderflow(self, query: dict) -> None:
        """Every symbol's own buy/sell split for one session.

        ``?day=YYYY-MM-DD`` (or the session the service's clock calls current)
        answers one row per symbol the tape printed, measured from the
        venue's own running counters with the same classification the order
        ledger uses. This is what a watchlist needs to show buy and sell for
        every scrip without a request per row.
        """
        day = self._day_or_error(query)
        if day is None:
            return
        flow_for = getattr(self.state.source, "flow_for", None)
        if not callable(flow_for):
            self._send_json({
                "ok": True,
                "day": day or None,
                "timezone": str(sessions.law.KARACHI),
                "symbols": [],
                "notes": [f"This source ({self.state.source.name}) serves "
                          f"bars without a print tape, so it has no "
                          f"buy/sell split to report."],
            })
            return
        # The watchlist's unnamed question is about the live day, not the
        # newest stored session. On a holiday it must answer with today's
        # empty tape, never with Friday's totals relabelled as today's.
        try:
            rows = flow_for(day or None, live=not day)
        except TypeError:
            rows = flow_for(day or None)
        session_for = getattr(self.state.source, "flow_day", None)
        if callable(session_for):
            try:
                session_day = session_for(day or None,
                                          live=not day).isoformat()
            except TypeError:
                session_day = session_for(day or None).isoformat()
        else:
            session_day = day or None
        notes: list[str] = []
        if not rows:
            notes.append(
                "No order prints are banked for this session, so no "
                "buy/sell split exists to report.")
        self._send_json({
            "ok": True,
            "day": session_day,
            "timezone": str(sessions.law.KARACHI),
            "symbols": rows,
            "notes": notes,
        })

    def _delta(self, query: dict) -> None:
        """One symbol's per-minute buy/sell volume for a session.

        ``?symbol=SYMBOL&day=YYYY-MM-DD``. Every minute carries the share
        count the venue's own counter assigned to the buyer and to the seller,
        so a volume-delta pane is measured, not inferred from candle colour.
        """
        symbol = self._symbol_or_error(query)
        if symbol is None:
            return
        day = self._day_or_error(query)
        if day is None:
            return
        delta_for = getattr(self.state.source, "delta_for", None)
        if not callable(delta_for):
            self._send_json({
                "ok": True, "symbol": symbol, "day": day or None,
                "timezone": str(sessions.law.KARACHI),
                "minutes": [],
                "note": f"This source ({self.state.source.name}) serves "
                        f"bars without a print tape, so it has no buy/sell "
                        f"split to report.",
            })
            return
        try:
            days = max(0, min(60, int(query.get("days", "0"))))
        except ValueError:
            self._send_error_json(400, "BAD_DAYS",
                                  "days must be a whole number")
            return
        report = delta_for(symbol, day or None, days=days)
        self._send_json({"ok": True,
                         "timezone": str(sessions.law.KARACHI),
                         **report})

    def _book(self, query: dict) -> None:
        """One symbol's top of the venue's own book.

        The read rides the day build the bars already cache, so a book call
        costs one dictionary lookup; it is a cadence read, not a scan.
        """
        symbol = self._symbol_or_error(query)
        if symbol is None:
            return
        day = self._day_or_error(query)
        if day is None:
            return
        book_for = getattr(self.state.source, "book_for", None)
        if not callable(book_for):
            self._send_json({
                "ok": True, "symbol": symbol, "day": day or None,
                "bid": None, "bid_size": None, "ask": None,
                "ask_size": None, "last": None, "at": None,
                "note": f"This source ({self.state.source.name}) serves bars "
                        f"without the venue's book fields, so there is no "
                        f"order book to show.",
            })
            return
        report = book_for(symbol, day or None)
        self._send_json({"ok": True, **report})

    def _sessions(self) -> None:
        """Every session this service can draw, newest first.

        This is the 24/7 answer in one call: the recorder does not have to be
        running, the market does not have to be open, and the client can see
        exactly which days exist and which of them are stored durably.
        """
        lister = getattr(self.state.source, "sessions", None)
        rows = []
        if callable(lister):
            try:
                rows = lister(hashes=False, calendar=True)
            except TypeError:
                rows = lister(hashes=False)
        self._send_json({
            "ok": True,
            "today": sessions.law.as_karachi(self.state.moment()).date().isoformat(),
            "timezone": str(sessions.law.KARACHI),
            "sessions": rows,
        })

    def _day_or_error(self, query: dict) -> str | None:
        """The ``day`` query value, validated, or None when it was unusable."""
        text = (query.get("day") or "").strip()
        if not text:
            return ""
        try:
            return date.fromisoformat(text).isoformat()
        except ValueError:
            self._send_error_json(
                400, "BAD_DAY",
                f"day must be a YYYY-MM-DD session date, not {text!r}")
            return None

    def _bars(self, query: dict) -> None:
        symbol = self._symbol_or_error(query)
        if symbol is None:
            return
        try:
            resolution = ladder.normalise(
                query.get("resolution", self.state.default_resolution))
        except ValueError as exc:
            self._send_error_json(400, "UNSUPPORTED_RESOLUTION", str(exc))
            return
        if resolution not in self.state.source.capabilities().resolutions:
            self._send_error_json(
                400, "UNSUPPORTED_RESOLUTION",
                f"this source serves "
                f"{', '.join(self.state.source.capabilities().resolutions)}")
            return
        try:
            # The tail is the part a live intraday chart reads, but a calendar
            # rung is history itself: ten years of Karachi sessions are two and
            # a half thousand daily bars, so a calendar request whose caller
            # left the default in place is answered deeper, with the decade
            # the store actually holds rather than its newest two years.
            limit_raw = query.get("limit")
            default = 4500 if resolution in ("1D", "1W", "1M") else 1500
            # The cap is the widest tail one chart may ask for. A minute rung
            # spanning the forty sessions the archive holds is some fourteen
            # thousand bars, so the ceiling has to hold that or the oldest
            # sessions are silently cut off the left of the chart.
            limit = max(1, min(15000, int(limit_raw or default)))
        except ValueError:
            self._send_error_json(400, "BAD_LIMIT",
                                  "limit must be a whole number")
            return
        try:
            days = max(0, min(400, int(query.get("days", "0"))))
        except ValueError:
            self._send_error_json(400, "BAD_DAYS",
                                  "days must be a whole number")
            return
        if days < 2:
            # A merge of one day is not a merge: it is the ordinary chart.
            days = 0
        try:
            backfill = max(0, min(service.DAILY_BACKFILL_CAP,
                                  int(query.get("backfill", "0"))))
        except ValueError:
            self._send_error_json(400, "BAD_BACKFILL",
                                  "backfill must be a whole number")
            return
        day = self._day_or_error(query)
        if day is None:
            return
        if (day or days) and not callable(getattr(self.state.source, "sessions", None)):
            # Asking a source for a named session it cannot list is the
            # caller's mistake, not a server fault, so it is a 400 and not a
            # 500: the source in play has no session store to read.
            wanted = "that day from" if day else "several days from"
            self._send_error_json(
                400, "UNSUPPORTED_DAY",
                f"source {self.state.source.name} serves the running session "
                f"only; it keeps no session archive to read {wanted}")
            return
        try:
            fill = service.normalise_fill(query.get("fill"))
        except ContractError as exc:
            self._send_error_json(400, "BAD_FILL", str(exc))
            return
        if not day:
            # Today's live route: a symbol nobody has asked for yet is worth
            # warming, because the next poll of this chart will want it.
            self.state.ingestor.watch(symbol)
        self._send_json(self._payload(symbol, resolution, limit, day or None,
                                      days, backfill, fill))

    # ----------------------------------------------------------------- SSE
    def _stream(self, query: dict) -> None:
        symbol = self._symbol_or_error(query)
        if symbol is None:
            return
        try:
            resolution = ladder.normalise(
                query.get("resolution", self.state.default_resolution))
        except ValueError as exc:
            self._send_error_json(400, "UNSUPPORTED_RESOLUTION", str(exc))
            return
        try:
            fill = service.normalise_fill(query.get("fill"))
        except ContractError as exc:
            self._send_error_json(400, "BAD_FILL", str(exc))
            return
        # The first payload is built before any header is written, so a
        # failure here is still an ordinary JSON error rather than half a
        # stream. Only after it exists does the response become an event
        # stream.
        initial = self._payload(symbol, resolution, 1500, fill=fill)
        subscription = self.state.ingestor.subscribe(symbol)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "keep-alive")
        self._cors()
        self.end_headers()
        try:
            self._write_event("snapshot", initial)
            idle = 0.0
            spec = ladder.spec_for(resolution)
            # Every intraday rung is priced tick by tick, not once a minute:
            # the tape's append-only tail is re-read each second, so the
            # forming candle moves with the last print. Calendar rungs cannot
            # change intraday and keep the slower cadence.
            intraday = not spec.calendar
            cadence = 1.0 if intraday else 5.0
            last_bars = initial["bars"]
            while True:
                try:
                    event = subscription.inbox.get(timeout=cadence)
                except queue.Empty:
                    event = None
                if event is None:
                    if intraday:
                        # The tape's own clock, not the ingestor's interval,
                        # is the cadence the reader is watching for. The build
                        # is incremental (append-only parse of what grew), so a
                        # silent second costs one stat call - the computer is
                        # not being polled to death, and the browser a hidden
                        # tab owns closes its stream entirely.
                        try:
                            fresh = self._payload(symbol, resolution, 1500,
                                                  fill=fill)
                        except Exception:
                            fresh = None
                        if fresh is not None and fresh["bars"] != last_bars:
                            last_bars = fresh["bars"]
                            self._write_event("bars", {
                                "event": "bars",
                                "symbol": symbol,
                                "resolution": resolution,
                                "as_of": fresh["as_of"],
                                "bars": fresh["bars"],
                                "bar_count": fresh["bar_count"],
                                "gaps": fresh["gaps"],
                                "session": fresh["session"],
                            })
                            idle = 0.0
                            continue
                    idle += cadence
                    # A comment every few seconds keeps the connection warm
                    # through proxies and proves to the reader that the
                    # stream is alive even when the market is quiet.
                    self._write_raw(": keep-alive\n\n")
                    if idle >= self.state.stream_idle_seconds:
                        self._write_event("idle", {"seconds": int(idle)})
                        break
                    continue
                idle = 0.0
                # The ingestor's event can lag the tape by its own interval.
                # Every intraday rung rebuilds from the source even when the
                # event is this resolution, so a forming candle is never
                # replaced by an older copy of itself between ticks. A coarser
                # rung must be rebuilt too rather than forwarding minute bars
                # under a coarser label: a client that folded them itself
                # would double-fold, and one that did not would draw the wrong
                # candle width.
                if (resolution == self.state.default_resolution
                        and not intraday):
                    self._write_event("bars", event)
                    last_bars = [dict(bar) for bar in event["bars"]]
                else:
                    fresh = self._payload(symbol, resolution, 1500)
                    last_bars = fresh["bars"]
                    self._write_event("bars", {
                        "event": "bars",
                        "symbol": symbol,
                        "resolution": resolution,
                        "as_of": fresh["as_of"],
                        "bars": fresh["bars"],
                        "bar_count": fresh["bar_count"],
                        "gaps": fresh["gaps"],
                        "session": fresh["session"],
                    })
        except ConnectionError:
            # BrokenPipe, ConnectionReset and ConnectionAborted are all the
            # same fact: the reader went away. The subscription is cleaned up
            # below and the server keeps serving everyone else.
            pass
        finally:
            self.state.ingestor.unsubscribe(subscription)

    def _write_raw(self, text: str) -> None:
        self.wfile.write(text.encode("utf-8"))
        self.wfile.flush()

    def _write_event(self, name: str, body: dict) -> None:
        data = json.dumps(body, separators=(",", ":"))
        self._write_raw(f"event: {name}\ndata: {data}\n\n")

    # -------------------------------------------------------------- static
    def _serve_static(self, path: str) -> None:
        root = self.state.static_dir
        if root is None:
            self._send_error_json(
                404, "NO_UI",
                "the chart UI is not built in this deployment; run the "
                "development server or build the web app")
            return
        # Decode first, then resolve, then prove the result is inside the
        # build directory. `%2e%2e` and a symlink are both attempts to read a
        # file this server was never asked to publish, so neither may become
        # a path under the document root by accident.
        relative = unquote(path).lstrip("/")
        try:
            root_resolved = root.resolve()
            wanted = (root / relative).resolve() if relative else root_resolved
            if wanted.is_dir():
                wanted = (wanted / "index.html").resolve()
            wanted.relative_to(root_resolved)
        except (OSError, ValueError):
            self._send_error_json(404, "NOT_FOUND", f"{path} not found")
            return
        if not wanted.is_file():
            # A single page app: unknown paths render the app shell. The
            # shell itself is resolved and checked above, so the fallback
            # cannot leave the build directory either.
            wanted = root_resolved / "index.html"
            if not wanted.is_file():
                self._send_error_json(404, "NOT_FOUND", f"{path} not found")
                return
        body = wanted.read_bytes()
        kind = mimetypes.guess_type(wanted.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.close_connection = True
        # Hashed asset names may be cached; the shell must not be.
        if "assets/" in wanted.as_posix() or wanted.suffix == ".js":
            self.send_header("Cache-Control", "public, max-age=31536000, "
                                              "immutable")
        else:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


class ChartServer(ThreadingHTTPServer):
    """The server object carries shared state and bounded request workers."""

    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 32
    # One worker per in-flight request or live stream. A browser opens
    # several streams and a burst of snapshots at once, and an abandoned
    # stream can hold its worker until the next heartbeat fails; a budget of
    # 32 was small enough that a few tabs exhausted it and every further
    # request got BUSY. 96 keeps the process bounded while leaving room for
    # the reconnect storms a page reload actually produces.
    max_handler_threads = 96

    def process_request(self, request, client_address) -> None:
        """Bound idle and streaming clients instead of spawning forever.

        A stream gets one worker for its lifetime. Reconnecting tabs and
        abandoned keep-alive sockets used to create an unbounded thread per
        request; each one could also race into a full tape build. A fixed
        worker budget keeps the desktop process bounded, and overload is
        explicit to the client rather than silently consuming the machine.
        """
        if not self._request_slots.acquire(blocking=False):
            body = (b'{"ok":false,"error":{"code":"BUSY",'
                    b'"detail":"chart service is at its local connection limit"}}')
            response = (
                b"HTTP/1.1 503 Service Unavailable\r\n"
                b"Content-Type: application/json; charset=utf-8\r\n"
                b"Cache-Control: no-store\r\n"
                b"Retry-After: 2\r\n"
                b"Connection: close\r\n"
                + f"Content-Length: {len(body)}\r\n\r\n".encode("ascii")
                + body
            )
            try:
                request.sendall(response)
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self._request_slots.release()
            raise

    def process_request_thread(self, request, client_address) -> None:
        try:
            # REST clients never pool sockets. Keep a finite bound anyway, as
            # a third-party HTTP client may ignore Connection: close; an SSE
            # stream writes heartbeats on its own shorter cadence.
            request.settimeout(30.0)
            super().process_request_thread(request, client_address)
        finally:
            self._request_slots.release()

    def handle_error(self, request, client_address) -> None:
        """A disconnected client is normal, not an incident.

        ``socketserver`` prints a full traceback for every exception that
        escapes a handler, including the ``ConnectionAbortedError`` Windows
        raises when a browser closes a keep-alive socket between requests.
        Those tracebacks are noise: the request is gone and there is nobody
        to answer. Every other exception keeps the standard loud treatment,
        because a real bug must not be hidden by this override.
        """
        if isinstance(sys.exc_info()[1], ConnectionError):
            LOGGER.debug("client %s disconnected: %s", client_address,
                         sys.exc_info()[1])
            return
        super().handle_error(request, client_address)

    def __init__(self, address: tuple[str, int], *, store: BarStore,
                 ingestor: Ingestor, source, static_dir: Path | None,
                 allow_origins: tuple[str, ...] = ("http://localhost:5173",
                                                   "http://127.0.0.1:5173"),
                 default_resolution: str = RESOLUTION_MINUTE,
                 stream_idle_seconds: float = 240.0,
                 clock: Callable[[], datetime] | None = None):
        self._request_slots = threading.BoundedSemaphore(self.max_handler_threads)
        super().__init__(address, ChartHandler)
        self.store = store
        self.ingestor = ingestor
        self.source = source
        self.static_dir = static_dir
        self.allow_origins = set(allow_origins)
        self.default_resolution = default_resolution
        self.stream_idle_seconds = stream_idle_seconds
        # The one clock this server reads. None is the live Karachi now, which
        # is what a running service wants; a caller that holds a series
        # ingested on a fixed clock (tests, the offline demo) hands the same
        # clock here so the market context describes the session the bars are
        # actually from, not an unrelated day.
        self.clock = clock
        self.started_at = sessions.law.as_karachi().isoformat(timespec="seconds")

    def moment(self) -> datetime | None:
        """The session moment this server describes, or None for the now."""
        return self.clock() if self.clock is not None else None

    def health(self) -> dict:
        tape = (self.source.session_effect()
                if hasattr(self.source, "session_effect") else None)
        moment = self.moment()
        return {
            "ok": True,
            "service": "charts-of-rehan",
            "schema_version": SCHEMA_VERSION,
            "started_at": self.started_at,
            "karachi_now": (moment or sessions.law.now_karachi()).isoformat(
                timespec="seconds"),
            "market": sessions.market_context(moment).as_dict(),
            "source": self.source.capabilities().source.as_dict(),
            "resolutions": list(self.source.capabilities().resolutions),
            "timeframes": ladder.all_specs(),
            "indices": ["KSE100"],
            "tape": tape,
            "recorder": self.recorder_health(),
            "ingest": self.ingestor.health(),
            "symbols": len(self.store.symbols()),
            "series": {f"{symbol}/{resolution}": len(
                self.store.snapshot(symbol, resolution))
                for symbol in self.ingestor.watched()
                for resolution in self.source.capabilities().resolutions},
        }

    def recorder_health(self) -> dict | None:
        """Read the collector heartbeat without opening the large tape file."""
        if (self.source.capabilities().source.id != "broker_tape"
                or not hasattr(self.source, "capture_dirs")):
            return None
        for directory in self.source.capture_dirs:
            status_path = Path(directory) / "status.json"
            try:
                status = json.loads(status_path.read_text(encoding="utf-8"))
                updated = datetime.fromisoformat(str(status.get("updated_at", "")))
                frame_text = status.get("last_frame_at")
                frame_at = (datetime.fromisoformat(str(frame_text))
                            if frame_text else None)
                now = sessions.law.now_karachi()
                age = max(0.0, (now -
                                sessions.law.as_karachi(updated)).total_seconds())
                frame_age = (max(0.0, (now - sessions.law.as_karachi(frame_at)).total_seconds())
                             if frame_at is not None else None)
                state = "RUNNING" if status.get("running") and age <= 90 else \
                    "STALE" if status.get("running") else "STOPPED"
                return {"state": state,
                        "feed_connected": bool(status.get("running") and
                                                frame_age is not None and frame_age <= 90),
                        # Inside the owner's window the recorder is capturing;
                        # outside it the believer waits, and the window's own
                        # open and close are what the status bar names.
                        "capturing": bool(status.get("capturing")),
                        "window": sessions.capture_window(now),
                        "last_frame_age_seconds": (None if frame_age is None
                                                   else round(frame_age, 1)),
                        "heartbeat_age_seconds": round(age, 1),
                        "last_frame_at": status.get("last_frame_at"),
                        "last_error": status.get("last_error"),
                        "counters": status.get("counters", {}),
                        "feed_hosts": status.get("feed_hosts", []),
                        "pid": status.get("pid")}
            except (OSError, ValueError, TypeError):
                continue
        return {"state": "UNKNOWN", "feed_connected": False,
                "detail": "no recorder status file was found"}

    def shutdown_sources(self) -> None:
        self.ingestor.stop()
