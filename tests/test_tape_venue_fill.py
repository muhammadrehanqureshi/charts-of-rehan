"""The venue's own minute history closes a session's holes.

One promise is under test: a session this service draws holds a candle for
every minute the session law expects, and the day's high and low are the
venue's own numbers rather than the lowest price the recording happened to
see. Both rules are pure functions here, so they are checked without a feed.
"""

from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from charts.adapters.tape import TapeSource, merge_venue_minutes
from charts.contract import Bar
from charts.ratelimit import UpstreamError
from src.data.sessions import KARACHI

DAY = date(2026, 12, 11)
FORMING_DAY = date(2026, 10, 12)
FORMING_MOMENT = datetime(2026, 10, 12, 11, 0, tzinfo=KARACHI)


def bar(minute: int, o: float, h: float, l: float, c: float,  # noqa: E741
        v: float = 0.0) -> Bar:
    return Bar.build(t=datetime(2026, 12, 11, 11, minute, tzinfo=KARACHI),
                     o=o, h=h, l=l, c=c, v=v)


class MergeVenueMinutesTest(unittest.TestCase):
    def test_a_minute_no_observation_reached_is_taken_from_the_venue(self):
        # PPL on 2026-12-11: the tape held 10:43 and 10:45 and never saw a row
        # at 10:44, so the built session had a hole there. The venue holds a
        # flat, zero-volume bar for that minute: nothing traded, and the price
        # stayed where the last print left it.
        bars = [bar(43, 207.0, 207.0, 206.86, 207.0, 140),
                bar(45, 207.0, 207.0, 206.9, 206.9, 61)]
        venue = [bar(43, 206.86, 207.0, 206.86, 207.0, 140),
                 bar(44, 207.0, 207.0, 207.0, 207.0),
                 bar(45, 207.0, 207.0, 206.9, 206.9, 61)]
        merged, added, widened = merge_venue_minutes(bars, venue)
        self.assertEqual([row.t[11:16] for row in merged],
                         ["11:43", "11:44", "11:45"])
        self.assertEqual(added, 1)
        self.assertEqual(widened, 0)
        self.assertEqual(merged[1].v, 0.0)

    def test_a_print_the_tape_never_carried_widens_its_own_minute(self):
        # PRL on 2026-12-11 printed 79.95 in the 11:48 minute; no observation
        # of the tape carried it, so the bar read 79.96 and the day low with
        # it. The venue's own minute bar holds the print.
        bars = [bar(48, 80.0, 80.0, 79.96, 80.0, 23451)]
        venue = [bar(48, 80.0, 80.1, 79.95, 80.0, 5601)]
        merged, added, widened = merge_venue_minutes(bars, venue)
        self.assertEqual(added, 0)
        self.assertEqual(widened, 1)
        self.assertEqual((merged[0].o, merged[0].h, merged[0].l, merged[0].c),
                         (80.0, 80.1, 79.95, 80.0))
        # The tape's own close and volume stay: those are its measured prints.
        self.assertEqual(merged[0].v, 23451)

    def test_the_recording_minute_is_not_replaced_by_a_quiet_venue_row(self):
        bars = [bar(44, 80.4, 80.43, 80.4, 80.4, 426)]
        venue = [bar(44, 80.4, 80.4, 80.4, 80.4)]
        merged, added, widened = merge_venue_minutes(bars, venue)
        self.assertEqual((added, widened), (0, 0))
        self.assertEqual(merged[0], bars[0])

    def test_a_full_venue_grid_leaves_no_hole(self):
        bars = [bar(43, 1, 1, 1, 1)]
        venue = [bar(minute, 1, 1, 1, 1) for minute in (43, 44, 45, 46)]
        merged, added, _ = merge_venue_minutes(bars, venue)
        self.assertEqual([row.t[11:16] for row in merged],
                         ["11:43", "11:44", "11:45", "11:46"])
        self.assertEqual(added, 3)


class ExchangeFillGateTest(unittest.TestCase):
    """A source that was not asked to serve live charts stays offline."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="charts-venue-gate-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.capture = self.tmp / "capture_20261012.ndjson"
        self.universe = self.tmp / "universe.json"
        self.universe.write_text(json.dumps(["OGDC"]), encoding="utf-8")
        opened = datetime(2026, 10, 12, 9, 33, tzinfo=KARACHI)
        rows = []
        for index in range(4):
            moment = opened + timedelta(minutes=index)
            rows.append({
                "kind": "MKT-FEED*x",
                "ts": moment.isoformat(),
                "ticks": [{
                    "scrip": "OGDC:REG",
                    "last": str(200.0 + index),
                    "volume": str(1000 * (index + 1)),
                    "tick_time": moment.strftime("%H:%M:%S"),
                }],
            })
        self.capture.write_text(
            "\n".join(json.dumps(row) for row in rows) + "\n",
            encoding="utf-8")

    def source(self, *, venue_fill: bool) -> TapeSource:
        return TapeSource(
            clock=lambda: FORMING_MOMENT,
            universe_path=self.universe,
            capture_dirs=(self.tmp,),
            archive_dir=self.tmp / "archive",
            eod_dir=self.tmp / "eod",
            indices_dir=self.tmp / "indices",
            venue_fill=venue_fill,
        )

    def read(self, source: TapeSource) -> list[Bar]:
        with mock.patch("charts.adapters.tape.tape_bars.capture_path",
                        return_value=self.capture):
            return source.history("OGDC", "1m", limit=0,
                                  day=FORMING_DAY)

    def test_a_default_source_never_requests_the_exchange_print_series(self):
        with mock.patch("charts.psx_intraday.bars_for",
                        side_effect=AssertionError(
                            "a default source touched the network")) as fetched:
            bars = self.read(self.source(venue_fill=False))
        fetched.assert_not_called()
        self.assertEqual(len(bars), 4)

    def test_a_serving_source_still_asks_the_exchange_for_missing_minutes(self):
        with mock.patch("charts.scstrade.fetch_minutes",
                        return_value=[]) as venue_fetched, \
             mock.patch("charts.psx_intraday.bars_for",
                        return_value=[]) as exchange_fetched:
            bars = self.read(self.source(venue_fill=True))
        venue_fetched.assert_called_once()
        exchange_fetched.assert_called_once()
        self.assertEqual(len(bars), 4)


class VenueExtremesTest(unittest.TestCase):
    def test_the_venue_low_and_high_win_over_the_tape_bars(self):
        source = SimpleNamespace(_day=lambda session: SimpleNamespace(
            day_high={"PRL": 81.29}, day_low={"PRL": 79.95}))
        facts = {"high": 81.29, "low": 79.96, "close": 80.16}
        out = TapeSource._with_venue_extremes(source, facts, DAY, "PRL")
        self.assertEqual((out["high"], out["low"], out["close"]),
                         (81.29, 79.95, 80.16))

    def test_facts_the_venue_agrees_with_are_not_rewritten(self):
        source = SimpleNamespace(_day=lambda session: SimpleNamespace(
            day_high={}, day_low={}))
        facts = {"high": 81.29, "low": 79.95}
        self.assertIs(TapeSource._with_venue_extremes(source, facts, DAY,
                                                      "PRL"), facts)

    def test_a_day_with_no_capture_keeps_the_facts_it_had(self):
        def missing(session):
            raise UpstreamError(UpstreamError.EMPTY_ACK, "no tape")

        source = SimpleNamespace(_day=missing)
        facts = {"high": 81.29, "low": 79.96}
        self.assertEqual(
            TapeSource._with_venue_extremes(source, dict(facts), DAY, "PRL"),
            facts)


if __name__ == "__main__":
    unittest.main()
