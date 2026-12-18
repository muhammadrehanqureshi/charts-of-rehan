"""The rolling read window, not just the maintenance prune.

The store can still hold an old file in the minutes before a maintenance
pass. A chart read must already obey the ten-year anniversary rule, so on
2 Nov 2026 the first served row is 2 Nov 2016 even if a 1 Nov 2016 file is
still on disk.
"""

from __future__ import annotations

import tempfile
import unittest
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from charts.adapters.tape import TapeSource
from charts.contract import Bar
from charts.deep_history import DeepHistory
from charts.eod import EodStore, decade_start

KARACHI = ZoneInfo("Asia/Karachi")


class RollingReadWindowTest(unittest.TestCase):
    def test_the_first_row_moves_from_one_november_to_two_november(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            eod = EodStore(root / "eod")
            eod.save(date(2016, 11, 1), [
                {"symbol": "AAA", "o": 100, "h": 101, "l": 99,
                 "c": 100, "v": 10},
            ])
            eod.save(date(2016, 11, 2), [
                {"symbol": "AAA", "o": 101, "h": 102, "l": 100,
                 "c": 101, "v": 11},
            ])
            now = [datetime(2026, 11, 1, 12, 0, tzinfo=KARACHI)]
            source = TapeSource(
                clock=lambda: now[0],
                capture_dirs=(),
                archive_dir=root / "archive",
                eod_dir=root / "eod",
                indices_dir=root / "indices",
            )
            before = source.history("AAA", "1D", limit=0)
            self.assertEqual([bar.t[:10] for bar in before],
                             ["2016-11-01", "2016-11-02"])

            now[0] = datetime(2026, 11, 2, 12, 0, tzinfo=KARACHI)
            after = source.history("AAA", "1D", limit=0)
            self.assertEqual([bar.t[:10] for bar in after], ["2016-11-02"])

    def test_the_first_day_is_the_anniversary_and_moves_each_day(self):
        self.assertEqual(decade_start(date(2026, 11, 28)), date(2016, 11, 28))
        self.assertEqual(decade_start(date(2026, 11, 29)), date(2016, 11, 29))
        self.assertEqual(decade_start(date(2026, 12, 21)), date(2016, 12, 21))
        # A leap anniversary falls back to the last day that exists.
        self.assertEqual(decade_start(date(2028, 2, 29)), date(2018, 2, 28))

    def test_deep_history_never_answers_before_the_window(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            deep = DeepHistory(root / "deep")
            deep.write("1h", "AAA", [
                Bar.build(t="2016-11-20T11:00:00+05:00", o=1, h=2, l=1, c=2, v=5),
                Bar.build(t="2016-11-28T11:00:00+05:00", o=2, h=3, l=2, c=3, v=5),
                Bar.build(t="2024-05-02T11:00:00+05:00", o=3, h=4, l=3, c=4, v=5),
            ])
            now = [datetime(2026, 11, 28, 12, 0, tzinfo=KARACHI)]
            source = TapeSource(
                clock=lambda: now[0],
                capture_dirs=(),
                archive_dir=root / "archive",
                eod_dir=root / "eod",
                indices_dir=root / "indices",
                deep_dir=root / "deep",
            )
            bars = source.deep_history("AAA", "1h",
                                       before=date(2026, 10, 2), limit=0)
            self.assertEqual([bar.t[:10] for bar in bars],
                             ["2016-11-28", "2024-05-02"])


if __name__ == "__main__":
    unittest.main()
