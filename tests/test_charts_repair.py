"""Re-banking a session the recorder only partly captured."""

from __future__ import annotations

import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from charts import scstrade  # noqa: E402
from charts.archive import SessionArchive  # noqa: E402
from charts.contract import Bar  # noqa: E402
from charts.resolutions import expected_minutes_for  # noqa: E402

DAY = date(2026, 12, 7)


def _bar(stamp, price: float = 100.0) -> Bar:
    return Bar.build(t=stamp, o=price, h=price, l=price, c=price, v=1)


def _rows(day: date) -> list[tuple]:
    """The datafeed's answer for a whole session, one row per minute."""
    return [(str(int(moment.timestamp())), 100, 100, 100, 100, 1)
            for moment in expected_minutes_for(day)]


def _thin_day(root: Path) -> SessionArchive:
    """A day whose capture stopped two minutes into the session."""
    archive = SessionArchive(root)
    minutes = expected_minutes_for(DAY)
    archive.write_import(DAY, "PRL", [_bar(minutes[0]), _bar(minutes[1])])
    archive.write_import(DAY, "OGDC", [_bar(minutes[0])])
    return archive


class RepairTest(unittest.TestCase):

    def test_a_capture_that_stopped_early_is_named_thin(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = _thin_day(Path(directory) / "archive")
            self.assertEqual(scstrade.thin_sessions(1,
                                                    archive_dir=archive.root),
                             [DAY])
            self.assertLess(scstrade.session_share(archive, DAY), 0.5)

    def test_repair_re_banks_the_whole_session(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = _thin_day(Path(directory) / "archive")
            with mock.patch.object(scstrade, "fetch_minutes",
                                   return_value=_rows(DAY)):
                summary = scstrade.repair_history(
                    days=1, symbols=["PRL"], archive_dir=archive.root,
                    stage_dir=Path(directory) / "stage", today=DATE_AFTER)
            self.assertEqual(summary["thin"], [DAY.isoformat()])
            self.assertEqual([item["day"] for item in summary["written"]],
                             [DAY.isoformat()])
            self.assertEqual(len(archive.read(DAY, "PRL")),
                             len(expected_minutes_for(DAY)))
            self.assertEqual(scstrade.session_share(archive, DAY), 1.0)

    def test_a_whole_session_is_never_fetched_again(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = SessionArchive(Path(directory) / "archive")
            for symbol in ("PRL", "OGDC"):
                archive.write_import(
                    DAY, symbol,
                    [_bar(stamp) for stamp in expected_minutes_for(DAY)])
            self.assertEqual(scstrade.thin_sessions(1,
                                                    archive_dir=archive.root),
                             [])
            with mock.patch.object(scstrade, "fetch_minutes",
                                   side_effect=AssertionError("no fetch")):
                summary = scstrade.repair_history(
                    days=1, archive_dir=archive.root,
                    stage_dir=Path(directory) / "stage", today=DATE_AFTER)
            self.assertEqual(summary, {"thin": [], "written": []})


DATE_AFTER = date(2026, 12, 11)


if __name__ == "__main__":
    unittest.main()
