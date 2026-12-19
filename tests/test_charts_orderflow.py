"""The session's order flow: every scrip's buy/sell split and per-minute delta.

These are the numbers a watchlist column and a volume-delta pane draw, so the
tests pin the classification: a rising print's shares belong to the buyer, a
falling one's to the seller, a flat one is unclassified rather than guessed,
and the split is measured from the venue's own running counter.
"""

from __future__ import annotations

import http.client
import json
import shutil
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from charts.adapters.tape import TapeSource  # noqa: E402
from charts.http import ChartServer  # noqa: E402
from charts.ingest import Ingestor  # noqa: E402
from charts.store import BarStore  # noqa: E402
from src.data import sessions as session_law  # noqa: E402
from src.data import tape_bars  # noqa: E402
from src.data import tick_volume  # noqa: E402

MONDAY = datetime.fromisoformat("2026-10-12T09:33:00+05:00")
DAY = MONDAY.date()


def tick(symbol: str, price: float, volume: int, at: datetime,
         bid: str | None = None, bid_size: str | None = None,
         ask: str | None = None, ask_size: str | None = None) -> dict:
    row = {
        "scrip": f"{symbol}:REG",
        "last": str(price),
        "volume": str(volume),
        "tick_time": f"{at:%H:%M:%S}",
    }
    if bid is not None:
        row["bid"] = bid
        row["bid_size"] = bid_size or "0"
        row["ask"] = ask or ""
        row["ask_size"] = ask_size or "0"
    return row


def frame(at: datetime, *rows: dict) -> dict:
    return {"kind": "MKT-FEED*x", "ts": at.isoformat(), "ticks": list(rows)}


def sample_records() -> list[dict]:
    return [
        frame(MONDAY, tick("OGDC", 100.0, 1000, MONDAY,
                           bid="99.9", bid_size="5000",
                           ask="100.1", ask_size="7000")),
        frame(MONDAY + timedelta(seconds=30),
              tick("OGDC", 101.0, 1600, MONDAY + timedelta(seconds=30),
                   bid="100.9", bid_size="6100",
                   ask="101.1", ask_size="8200")),
        frame(MONDAY + timedelta(minutes=1),
              tick("OGDC", 100.5, 1900, MONDAY + timedelta(minutes=1))),
        # A flat print carries no evidence of a side: the print and its own
        # quote hold still, so the split stays unclassified.
        frame(MONDAY, tick("PPL", 50.0, 500, MONDAY,
                           bid="49.9", bid_size="1200",
                           ask="50.1", ask_size="900")),
        frame(MONDAY + timedelta(seconds=30),
              tick("PPL", 50.0, 700, MONDAY + timedelta(seconds=30),
                   bid="49.9", bid_size="2500",
                   ask="50.1", ask_size="1500")),
    ]


class FlowCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="charts-flow-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.capture = self.tmp / "capture_20261012.ndjson"
        self.capture.write_text(
            "\n".join(json.dumps(record) for record in sample_records()) + "\n",
            encoding="utf-8")
        self.universe = self.tmp / "universe.json"
        self.universe.write_text(json.dumps(["OGDC", "PPL"]), encoding="utf-8")

    def source(self) -> TapeSource:
        clock = lambda: MONDAY + timedelta(minutes=5)  # noqa: E731
        return TapeSource(clock=clock, universe_path=self.universe,
                          capture_dirs=(self.tmp,),
                          archive_dir=self.tmp / "archive",
                          eod_dir=self.tmp / "eod")

    def test_every_symbol_gets_its_own_split_in_one_pass(self):
        with mock.patch("charts.adapters.tape.tape_bars.capture_path",
                        return_value=self.capture):
            rows = {row["symbol"]: row
                    for row in self.source().flow_for(DAY)}
        self.assertEqual(set(rows), {"OGDC", "PPL"})
        o = rows["OGDC"]
        self.assertEqual((o["buy_volume"], o["sell_volume"]), (600, 300))
        self.assertEqual(o["delta"], 300)
        self.assertEqual(o["classified_volume"], 900)
        self.assertEqual(o["volume"], 1900)
        self.assertEqual(o["orders"], 0)  # the fixture never sent a counter
        # A flat print is not a buyer and not a seller.
        p = rows["PPL"]
        self.assertEqual((p["buy_volume"], p["sell_volume"]), (0, 0))
        self.assertEqual(p["unclassified_volume"], 700)
        self.assertEqual(p["delta"], 0)

    def test_per_minute_delta_credits_the_minute_the_window_landed_in(self):
        with mock.patch("charts.adapters.tape.tape_bars.capture_path",
                        return_value=self.capture):
            minutes = tape_bars.delta_minutes(self.capture, "OGDC", DAY,
                                              MONDAY + timedelta(minutes=5))
        self.assertEqual(len(minutes), 2)
        first, second = minutes
        self.assertEqual((first["buy"], first["sell"]), (600, 0))
        self.assertEqual((second["buy"], second["sell"]), (0, 300))

    def test_a_session_with_no_capture_answers_empty_with_a_reason(self):
        empty = self.tmp / "empty"
        empty.mkdir()
        source = TapeSource(clock=lambda: MONDAY + timedelta(minutes=5),
                            universe_path=self.universe,
                            capture_dirs=(empty,),
                            archive_dir=self.tmp / "archive",
                          eod_dir=self.tmp / "eod")
        report = source.delta_for("OGDC", DAY)
        self.assertEqual(report["minutes"], [])
        self.assertIn("no broker tape", report["note"])


class StreamingFoldEquivalence(unittest.TestCase):
    """The once-per-second cadence must read the same tape as a whole walk.

    /api/orderflow, /api/prints and /api/delta are served by streaming folds
    that merge an appended tail per ask. A capture fed in growing pieces has
    to land in exactly the buckets each batch form builds in one pass - a
    watchlist ticking once per second and a stored-session read can never
    disagree about a scrip.
    """

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="charts-fold-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.capture = self.tmp / "capture_20261012.ndjson"
        self.as_of = MONDAY + timedelta(minutes=5)

    def write_frame(self, record: dict) -> None:
        with self.capture.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record) + "\n")

    def test_a_growing_capture_lands_in_the_same_buckets(self):
        stream = {"flow": tape_bars.FlowFold(DAY),
                  "prints": tape_bars.PrintsFold("OGDC", DAY),
                  "delta": tape_bars.DeltaFold("OGDC", DAY)}
        offset = 0
        for record in sample_records():
            self.write_frame(record)
            rows, offset = tick_volume.next_appended(self.capture, offset)
            for fold in stream.values():
                fold.feed(rows, self.as_of)

        batch = tape_bars.flow_by_symbol(self.capture, DAY, self.as_of)
        self.assertEqual(
            {row["symbol"]: row for row in stream["flow"].rows()}, batch)
        self.assertEqual(
            stream["prints"].report(0),
            tape_bars.prints(self.capture, "OGDC", DAY, self.as_of, limit=0))
        self.assertEqual(
            stream["delta"].minutes(),
            tape_bars.delta_minutes(self.capture, "OGDC", DAY, self.as_of))

    def test_a_partially_written_line_is_never_parsed_early(self):
        line = json.dumps(sample_records()[0]) + "\n"
        split = len(line.encode("utf-8")) // 2
        self.capture.write_bytes(line.encode("utf-8")[:split])
        rows, offset = tick_volume.next_appended(self.capture, 0)
        self.assertEqual(rows, [])
        self.assertEqual(offset, 0)
        with self.capture.open("ab") as handle:
            handle.write(line.encode("utf-8")[split:])
        rows, offset = tick_volume.next_appended(self.capture, 0)
        self.assertEqual(len(rows), 1)
        self.assertEqual(offset, len(line.encode("utf-8")))


class FlowHttpCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="charts-flow-http-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.capture = self.tmp / "capture_20261012.ndjson"
        self.capture.write_text(
            "\n".join(json.dumps(record) for record in sample_records()) + "\n",
            encoding="utf-8")
        universe = self.tmp / "universe.json"
        universe.write_text(json.dumps(["OGDC", "PPL"]), encoding="utf-8")
        self.clock = lambda: MONDAY + timedelta(minutes=5)  # noqa: E731
        source = TapeSource(clock=self.clock, universe_path=universe,
                            capture_dirs=(self.tmp,),
                            archive_dir=self.tmp / "archive",
                          eod_dir=self.tmp / "eod")
        store = BarStore()
        ingestor = Ingestor(store, source, resolution="1m",
                            interval_seconds=5.0)
        for symbol in ("OGDC", "PPL"):
            store.register_symbol(symbol, source=source.name)
        self.patch = mock.patch(
            "charts.adapters.tape.tape_bars.capture_path",
            return_value=self.capture)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.server = ChartServer(("127.0.0.1", 0), store=store,
                                  ingestor=ingestor, source=source,
                                  static_dir=None, clock=self.clock)
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop)

    def _stop(self) -> None:
        self.server.shutdown()
        self.server.shutdown_sources()
        self.server.server_close()

    def get(self, path: str) -> dict:
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.server_address[1], timeout=5)
        connection.request("GET", path)
        response = connection.getresponse()
        body = response.read()
        connection.close()
        return {"status": response.status, "body": json.loads(body)}

    def test_the_orderflow_route_reports_every_symbol(self):
        answer = self.get("/api/orderflow?day=2026-10-12")
        self.assertEqual(answer["status"], 200)
        rows = {row["symbol"]: row for row in answer["body"]["symbols"]}
        self.assertEqual(set(rows), {"OGDC", "PPL"})
        self.assertEqual(rows["OGDC"]["buy_volume"], 600)
        self.assertEqual(answer["body"]["timezone"], "Asia/Karachi")

    def test_the_prints_route_carries_per_day_totals_for_a_named_day(self):
        # A live chart always names the session it draws (today), so the
        # span must be honoured even with a ``day`` in the query; otherwise
        # the tape box's per-day table would never exist on screen.
        answer = self.get(
            "/api/prints?symbol=OGDC&day=2026-10-12&days=3&limit=5")
        self.assertEqual(answer["status"], 200)
        days = answer["body"]["days"]
        self.assertEqual([row["day"] for row in days], ["2026-10-12"])
        self.assertEqual(days[0]["totals"]["buy_volume"], 600)

    def test_the_prints_route_carries_per_day_totals_unnamed(self):
        answer = self.get("/api/prints?symbol=OGDC&days=3&limit=5")
        self.assertEqual(answer["status"], 200)
        self.assertEqual([row["day"] for row in answer["body"]["days"]],
                         ["2026-10-12"])

    def test_the_delta_route_reports_the_minutes_for_one_symbol(self):
        answer = self.get("/api/delta?symbol=OGDC&day=2026-10-12")
        self.assertEqual(answer["status"], 200)
        minutes = answer["body"]["minutes"]
        self.assertEqual(len(minutes), 2)
        self.assertEqual(minutes[0]["buy"], 600)
        self.assertEqual(minutes[1]["sell"], 300)

    def test_the_delta_route_still_names_a_missing_symbol(self):
        answer = self.get("/api/delta?day=2026-10-12")
        self.assertEqual(answer["status"], 400)
        self.assertEqual(answer["body"]["error"]["code"], "MISSING_SYMBOL")


class BookCase(unittest.TestCase):
    """The venue's own top of book, served from the bars' own day build."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="charts-book-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.capture = self.tmp / "capture_20261012.ndjson"
        self.capture.write_text(
            "\n".join(json.dumps(record) for record in sample_records()) + "\n",
            encoding="utf-8")
        self.universe = self.tmp / "universe.json"
        self.universe.write_text(json.dumps(["OGDC", "PPL"]), encoding="utf-8")

    def source(self) -> TapeSource:
        return TapeSource(clock=lambda: MONDAY + timedelta(minutes=5),
                          universe_path=self.universe,
                          capture_dirs=(self.tmp,),
                          archive_dir=self.tmp / "archive",
                          eod_dir=self.tmp / "eod")

    def test_the_last_observed_book_wins(self):
        source = TapeSource(clock=lambda: MONDAY + timedelta(days=1),
                            universe_path=self.universe,
                            capture_dirs=(self.tmp,),
                            archive_dir=self.tmp / "archive",
                            eod_dir=self.tmp / "eod")
        with mock.patch("charts.adapters.tape.tape_bars.capture_path",
                        return_value=self.capture):
            book = source.book_for("OGDC", DAY)
        self.assertEqual(book["bid"], 100.9)
        self.assertEqual(book["bid_size"], 6100)
        self.assertEqual(book["ask"], 101.1)
        self.assertEqual(book["ask_size"], 8200)
        self.assertNotEqual(book["at"], "")
        # A past session's book is its final observation, and it says so.
        self.assertEqual(
            book["note"],
            "A stored session's book is its final observation; "
            "it does not move.")

    def test_a_stored_session_last_price_comes_from_the_daily_close(self):
        eod = self.tmp / "eod"
        eod.mkdir()
        (eod / f"{DAY.isoformat()}.ndjson").write_text(
            json.dumps({"symbol": "OGDC", "o": 100.0, "h": 102.0,
                        "l": 98.0, "c": 99.25, "v": 1000}) + "\n",
            encoding="utf-8")
        source = TapeSource(
            clock=lambda: datetime.fromisoformat(
                "2026-10-13T09:33:00+05:00"),
            universe_path=self.universe,
            capture_dirs=(self.tmp,),
            archive_dir=self.tmp / "archive",
            eod_dir=eod)
        with mock.patch("charts.adapters.tape.tape_bars.capture_path",
                        return_value=self.capture):
            book = source.book_for("OGDC", DAY)
        self.assertEqual(book["last"], 99.25)
        self.assertEqual(book["bid"], 100.9)
        self.assertEqual(book["ask"], 101.1)

    def test_a_row_without_a_quote_leaves_the_last_book_standing(self):
        # The 09:34 frame carried no bid or ask; the 09:33 book is the answer.
        with mock.patch("charts.adapters.tape.tape_bars.capture_path",
                        return_value=self.capture):
            flow = self.source()
            self.assertEqual(flow.book_for("OGDC", DAY)["bid"], 100.9)

    def test_a_symbol_the_book_never_saw_answers_with_a_reason(self):
        with mock.patch("charts.adapters.tape.tape_bars.capture_path",
                        return_value=self.capture):
            book = self.source().book_for("ENGRO", DAY)
        self.assertEqual(book["bid"], None)
        self.assertIn("not been observed", book["note"])

    def test_an_index_answers_that_it_has_no_book(self):
        book = self.source().book_for("KSE100", DAY)
        self.assertIn("index", book["note"])


class BookHttpCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="charts-book-http-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.capture = self.tmp / "capture_20261012.ndjson"
        self.capture.write_text(
            "\n".join(json.dumps(record) for record in sample_records()) + "\n",
            encoding="utf-8")
        universe = self.tmp / "universe.json"
        universe.write_text(json.dumps(["OGDC", "PPL"]), encoding="utf-8")
        clock = lambda: MONDAY + timedelta(minutes=5)  # noqa: E731
        source = TapeSource(clock=clock, universe_path=universe,
                            capture_dirs=(self.tmp,),
                            archive_dir=self.tmp / "archive",
                          eod_dir=self.tmp / "eod")
        store = BarStore()
        ingestor = Ingestor(store, source, resolution="1m",
                            interval_seconds=5.0)
        for symbol in ("OGDC", "PPL"):
            store.register_symbol(symbol, source=source.name)
        self.patch = mock.patch(
            "charts.adapters.tape.tape_bars.capture_path",
            return_value=self.capture)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.server = ChartServer(("127.0.0.1", 0), store=store,
                                  ingestor=ingestor, source=source,
                                  static_dir=None, clock=clock)
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop)

    def _stop(self) -> None:
        self.server.shutdown()
        self.server.shutdown_sources()
        self.server.server_close()

    def get(self, path: str) -> dict:
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.server_address[1], timeout=5)
        connection.request("GET", path)
        response = connection.getresponse()
        body = response.read()
        connection.close()
        return {"status": response.status, "body": json.loads(body)}

    def test_the_book_route_serves_the_taped_quote(self):
        answer = self.get("/api/book?symbol=OGDC&day=2026-10-12")
        self.assertEqual(answer["status"], 200)
        self.assertEqual(answer["body"]["bid"], 100.9)
        self.assertEqual(answer["body"]["ask_size"], 8200)

    def test_the_older_flow_route_aliases_orderflow(self):
        answer = self.get("/api/flow?day=2026-10-12")
        self.assertEqual(answer["status"], 200)
        rows = {row["symbol"]: row for row in answer["body"]["symbols"]}
        self.assertEqual(rows["OGDC"]["buy_volume"], 600)
        self.assertEqual(answer["body"]["day"], "2026-10-12")

    def test_recorder_status_is_in_lightweight_health(self):
        status = self.tmp / "feed_capture" / "status.json"
        status.parent.mkdir()
        now = datetime.now(timezone(timedelta(hours=5)))
        status.write_text(json.dumps({
            "pid": 123, "running": True, "capturing": True,
            "updated_at": now.isoformat(),
            "last_frame_at": now.isoformat(),
            "last_error": None,
            "counters": {"messages": 7, "ticks": 12},
            "feed_hosts": ["feed.example"],
        }), encoding="utf-8")
        source = self.server.source
        source._capture_dirs = (status.parent,)
        answer = self.get("/api/health")
        self.assertEqual(answer["status"], 200)
        recorder = answer["body"]["recorder"]
        self.assertEqual(recorder["state"], "RUNNING")
        self.assertEqual(recorder["counters"]["ticks"], 12)
        # The chip needs both facts: whether capture is open, and when the next
        # window opens if it is not. The session law owns those stamps (09:15
        # Mon-Thu, 08:55 Friday), so the law answers what the test expects
        # instead of a weekday constant that fails every Friday.
        self.assertIs(recorder["capturing"], True)
        self.assertIsNotNone(recorder["window"])
        opened, closed = session_law.next_capture_window(now)
        self.assertEqual(recorder["window"]["opens"],
                         opened.isoformat(timespec="seconds"))
        self.assertEqual(recorder["window"]["closes"],
                         closed.isoformat(timespec="seconds"))
        self.assertEqual(answer["body"]["tape"]["symbols_with_bars"], 2)


if __name__ == "__main__":
    unittest.main()
