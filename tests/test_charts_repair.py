"""Re-banking a session the recorder only partly captured."""

from __future__ import annotations

import logging
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from charts import app as charts_app  # noqa: E402
from charts import psx_intraday, scstrade  # noqa: E402
from charts.archive import SessionArchive  # noqa: E402
from charts.contract import Bar  # noqa: E402
from charts.eod import EodStore  # noqa: E402
from charts.indices import IndexStore  # noqa: E402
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

    def test_a_print_series_day_is_repaired_whole_from_the_datafeed(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = SessionArchive(Path(directory) / "archive")
            minutes = expected_minutes_for(DAY)
            archive.write_import(
                DAY, "PRL", [_bar(stamp) for stamp in minutes],
                source=psx_intraday.SOURCE)
            self.assertEqual(scstrade.session_share(archive, DAY), 1.0)
            self.assertEqual(scstrade.print_sessions(
                1, archive_dir=archive.root, today=DATE_AFTER), [DAY])
            rows = _rows(DAY)
            with mock.patch.object(scstrade, "fetch_minutes",
                                   return_value=rows):
                summary = scstrade.repair_history(
                    days=1, symbols=["PRL", "OGDC"],
                    archive_dir=archive.root,
                    stage_dir=Path(directory) / "stage", today=DATE_AFTER)
            self.assertEqual(summary["thin"], [DAY.isoformat()])
            self.assertEqual([item["day"] for item in summary["written"]],
                             [DAY.isoformat()])
            self.assertEqual(archive.manifest(DAY).get("source"),
                             scstrade.SOURCE)
            self.assertEqual(len(archive.read(DAY, "OGDC")), len(minutes))

    def test_a_missing_traded_scrip_is_merged_without_dropping_others(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = SessionArchive(root / "archive")
            archive.write_import(DAY, "PRL", [_bar(stamp)
                                              for stamp in expected_minutes_for(DAY)])
            eod = EodStore(root / "eod")
            eod.save(DAY, [
                {"symbol": "PRL", "o": 100.0, "h": 100.0,
                 "l": 100.0, "c": 100.0, "v": 100.0},
                {"symbol": "OGDC", "o": 100.0, "h": 100.0,
                 "l": 100.0, "c": 100.0, "v": 200.0},
                {"symbol": "QUIET", "o": 100.0, "h": 100.0,
                 "l": 100.0, "c": 100.0, "v": 0.0},
            ])
            missing = scstrade.missing_traded_symbols(
                1, archive_dir=archive.root, eod_dir=eod.root,
                today=DATE_AFTER)
            self.assertEqual(missing, {"OGDC": [DAY]})
            rows = _rows(DAY)
            with mock.patch.object(scstrade, "fetch_minutes",
                                   return_value=rows) as fetch:
                summary = scstrade.repair_missing_symbols(
                    1, archive_dir=archive.root,
                    stage_dir=root / "stage", eod_dir=eod.root,
                    today=DATE_AFTER, symbols=["OGDC", "QUIET"])
            fetch.assert_called_once_with("OGDC", DAY, DAY)
            self.assertEqual([item["day"] for item in summary["written"]],
                             [DAY.isoformat()])
            self.assertEqual(set(archive.symbols(DAY)), {"OGDC", "PRL"})
            self.assertEqual(archive.verify(DAY), [])


class CatchUpTest(unittest.TestCase):

    def test_missing_finished_sessions_are_named(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = SessionArchive(Path(directory) / "archive")
            missing = scstrade.missing_sessions(
                4, archive_dir=archive.root, today=DATE_AFTER)
            self.assertEqual(missing, [date(2026, 12, 7), date(2026, 12, 8),
                                       date(2026, 12, 9), date(2026, 12, 10)])

    def test_catch_up_banks_only_the_missing_sessions(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = SessionArchive(Path(directory) / "archive")
            archive.write_import(
                date(2026, 12, 7), "PRL",
                [_bar(stamp)
                 for stamp in expected_minutes_for(date(2026, 12, 7))])
            first, last = date(2026, 12, 8), date(2026, 12, 10)
            rows = []
            for day in (first, date(2026, 12, 9), last):
                rows.extend(_rows(day))
            with mock.patch.object(scstrade, "fetch_minutes",
                                   return_value=rows) as fetch:
                summary = scstrade.catch_up_history(
                    ["PRL"], days=4, archive_dir=archive.root,
                    stage_dir=Path(directory) / "stage", today=DATE_AFTER)
            self.assertEqual(summary["missing"],
                             ["2026-12-08", "2026-12-09", "2026-12-10"])
            self.assertEqual([item["day"] for item in summary["written"]],
                             ["2026-12-08", "2026-12-09", "2026-12-10"])
            fetch.assert_called_once_with("PRL", first, last)
            self.assertEqual(len(archive.read(last, "PRL")),
                             len(expected_minutes_for(last)))

    def test_missing_index_day_is_banked_from_the_datafeed(self):
        rows = _rows(DAY)
        with tempfile.TemporaryDirectory() as directory:
            indices = Path(directory) / "indices"
            with mock.patch.object(scstrade, "fetch_index_minutes",
                                   return_value=rows) as fetch:
                summary = scstrade.import_index_history(
                    only=[DAY], indices_dir=indices, today=DATE_AFTER)
                self.assertEqual([item["day"] for item in summary["written"]],
                                 [DAY.isoformat()])
                self.assertEqual(fetch.call_count, 2)
                held = IndexStore(indices).read(DAY)
                self.assertEqual(set(held), {"KSE100", "KMIALLSHR"})
                self.assertEqual(len(held["KSE100"]),
                                 len(expected_minutes_for(DAY)))
                again = scstrade.import_index_history(
                    only=[DAY], indices_dir=indices, today=DATE_AFTER)
                self.assertEqual(again, {"missing": [], "written": [],
                                         "failed": []})
                self.assertEqual(fetch.call_count, 2)

    def test_a_thin_banked_index_day_is_replaced_from_the_datafeed(self):
        rows = _rows(DAY)
        with tempfile.TemporaryDirectory() as directory:
            indices = Path(directory) / "indices"
            store = IndexStore(indices)
            minutes = expected_minutes_for(DAY)
            thin = [_bar(moment.isoformat()) for moment in minutes[:2]]
            store.write(DAY, {"KSE100": thin, "KMIALLSHR": thin})
            with mock.patch.object(scstrade, "fetch_index_minutes",
                                   return_value=rows) as fetch:
                summary = scstrade.import_index_history(
                    only=[DAY], indices_dir=indices, today=DATE_AFTER)
                self.assertEqual(fetch.call_count, 2)
                self.assertEqual([item["day"] for item in summary["written"]],
                                 [DAY.isoformat()])
                held = store.read(DAY)
                self.assertEqual(len(held["KSE100"]), len(minutes))
                self.assertEqual(len(held["KMIALLSHR"]), len(minutes))
                again = scstrade.import_index_history(
                    only=[DAY], indices_dir=indices, today=DATE_AFTER)
                self.assertEqual(again, {"missing": [], "written": [],
                                         "failed": []})
                self.assertEqual(fetch.call_count, 2)

    def test_a_full_archive_fetches_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = SessionArchive(Path(directory) / "archive")
            for day in (date(2026, 12, 7), date(2026, 12, 8),
                        date(2026, 12, 9), date(2026, 12, 10)):
                archive.write_import(
                    day, "PRL",
                    [_bar(stamp) for stamp in expected_minutes_for(day)])
            with mock.patch.object(scstrade, "fetch_minutes",
                                   side_effect=AssertionError("no fetch")):
                summary = scstrade.catch_up_history(
                    days=4, archive_dir=archive.root,
                    stage_dir=Path(directory) / "stage", today=DATE_AFTER)
            self.assertEqual(summary, {"missing": [], "written": []})


DATE_AFTER = date(2026, 12, 11)


class AutomaticRepairTest(unittest.TestCase):

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(__import__("shutil").rmtree, self.tmp,
                        ignore_errors=True)
        self.archive = SessionArchive(self.tmp / "archive")
        self.archive.write_import(DAY, "PRL", [_bar(
            expected_minutes_for(DAY)[0].isoformat())])
        self.eod = EodStore(self.tmp / "eod")
        self.indices = SimpleNamespace(root=self.tmp / "indices")
        self.source = SimpleNamespace(
            archive=self.archive, eod=self.eod, _indices=self.indices)
        self.addCleanup(charts_app._REPAIRED_SESSIONS.clear)
        self.addCleanup(charts_app._CAUGHT_SESSIONS.clear)
        self.addCleanup(setattr, charts_app, "_REPAIR_THREAD", None)
        charts_app._REPAIRED_SESSIONS.clear()
        charts_app._CAUGHT_SESSIONS.clear()
        charts_app._REPAIR_THREAD = None

    def test_late_capture_archive_is_retried_while_still_thin(self):
        with mock.patch.object(
                charts_app, "TapeSource", type(self.source)), \
                mock.patch.object(scstrade, "thin_sessions",
                                  side_effect=[[], [DAY]]) as thin, \
                mock.patch.object(scstrade, "print_sessions",
                                  return_value=[]), \
                mock.patch.object(scstrade, "missing_sessions",
                                  return_value=[]), \
                mock.patch.object(scstrade, "repair_history",
                                  return_value={"thin": [], "written": []}) \
                as repair, \
                mock.patch.object(scstrade, "repair_missing_symbols",
                                  return_value={"written": [], "failed": [],
                                                "empty": []}), \
                mock.patch.object(scstrade, "import_index_history",
                                  return_value={"written": [], "failed": []}):
            logger = logging.getLogger("test")
            charts_app._repair_session(self.source, DAY, logger)
            charts_app._REPAIR_THREAD.join(timeout=5)
            self.assertEqual(repair.call_count, 1)
            charts_app._repair_session(self.source, DAY, logger)
            charts_app._REPAIR_THREAD.join(timeout=5)
            self.assertEqual(thin.call_count, 2)
            self.assertEqual(repair.call_count, 2)

    def test_catch_up_runs_before_the_thin_day_repair(self):
        order: list[str] = []
        with mock.patch.object(charts_app, "TapeSource",
                               type(self.source)), \
                mock.patch.object(scstrade, "thin_sessions",
                                  return_value=[]), \
                mock.patch.object(scstrade, "print_sessions",
                                  return_value=[]), \
                mock.patch.object(scstrade, "missing_sessions",
                                  return_value=[DAY]), \
                mock.patch.object(scstrade, "catch_up_history",
                                  side_effect=lambda **_: (order.append("catch_up"),
                                  {"missing": [], "written": []})[1]), \
                mock.patch.object(scstrade, "repair_history",
                                  side_effect=lambda **_: (order.append("repair"),
                                  {"thin": [], "written": []})[1]), \
                mock.patch.object(scstrade, "repair_missing_symbols",
                                  return_value={"written": [], "failed": [],
                                                "empty": []}), \
                mock.patch.object(scstrade, "import_index_history",
                                  return_value={"written": [], "failed": []}):
            charts_app._repair_session(self.source, DAY,
                                       logging.getLogger("test"))
            charts_app._REPAIR_THREAD.join(timeout=5)
        self.assertEqual(order, ["catch_up", "repair"])


if __name__ == "__main__":
    unittest.main()
