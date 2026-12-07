"""The exchange's intraday print series, folded to one-minute bars."""

import unittest
from datetime import date, datetime, timedelta, timezone

from charts import psx_intraday

KARACHI = timezone(timedelta(hours=5), name="Asia/Karachi")


def moment(hour: int, minute: int, second: int = 0) -> datetime:
    return datetime(2026, 11, 23, hour, minute, second, tzinfo=KARACHI)


class MinuteBarsTest(unittest.TestCase):
    day = date(2026, 11, 23)   # a Monday: bands 09:32-15:30

    def test_opening_auction_joins_the_first_minute(self):
        bars = psx_intraday.minute_bars(
            [{"t": moment(9, 30), "price": 81.01, "volume": 5295.0},
             {"t": moment(9, 32), "price": 80.33, "volume": 100.0}],
            self.day)
        self.assertEqual(len(bars), 1)
        self.assertEqual(bars[0].t, "2026-11-23T09:32:00+05:00")
        self.assertEqual(bars[0].o, 81.01)
        self.assertEqual(bars[0].c, 80.33)
        self.assertEqual(bars[0].v, 5395.0)

    def test_minute_ohlcv_and_volume_are_the_prints(self):
        bars = psx_intraday.minute_bars(
            [{"t": moment(10, 1, 5), "price": 10.0, "volume": 5.0},
             {"t": moment(10, 1, 20), "price": 10.4, "volume": 7.0},
             {"t": moment(10, 1, 50), "price": 9.8, "volume": 3.0},
             {"t": moment(10, 2, 1), "price": 10.1, "volume": 2.0}],
            self.day)
        self.assertEqual([bar.t[11:16] for bar in bars], ["10:01", "10:02"])
        first, second = bars
        self.assertEqual((first.o, first.h, first.l, first.c, first.v),
                         (10.0, 10.4, 9.8, 9.8, 15.0))
        self.assertEqual((second.o, second.h, second.l, second.c, second.v),
                         (10.1, 10.1, 10.1, 10.1, 2.0))

    def test_prints_outside_the_session_are_dropped(self):
        bars = psx_intraday.minute_bars(
            [{"t": moment(8, 0), "price": 10.0, "volume": 1.0},
             {"t": moment(16, 15), "price": 10.0, "volume": 1.0},
             {"t": moment(12, 0), "price": 10.0, "volume": 1.0}],
            self.day)
        self.assertEqual([bar.t[11:16] for bar in bars], ["12:00"])

    def test_another_day_is_not_folded_into_this_one(self):
        bars = psx_intraday.minute_bars(
            [{"t": moment(11, 0) - timedelta(days=1), "price": 10.0,
              "volume": 1.0}],
            self.day)
        self.assertEqual(bars, [])

    def test_no_prints_is_no_bars(self):
        self.assertEqual(psx_intraday.minute_bars([], self.day), [])


class MomentTest(unittest.TestCase):
    def test_the_series_holds_the_last_session_it_printed(self):
        # The route is replaced at every open but keeps the *previous*
        # session until then, which is what makes a Saturday afternoon able
        # to bank Friday instead of reporting that the market is closed.
        prints = [{"t": moment(9, 30)}, {"t": moment(16, 29)},
                  {"t": moment(11, 0) - timedelta(days=1)}]
        self.assertEqual(psx_intraday.session_of(prints), date(2026, 11, 23))

    def test_an_empty_series_holds_no_session(self):
        self.assertIsNone(psx_intraday.session_of([]))

    def test_epoch_seconds_become_karachi_moments(self):
        found = psx_intraday._moment(1795408200)
        self.assertEqual(found.strftime("%Y-%m-%d %H:%M:%S"),
                         "2026-11-23 09:30:00")

    def test_junk_is_not_a_moment(self):
        for value in (None, "", "abc", "0", 1):
            self.assertIsNone(psx_intraday._moment(value))


if __name__ == "__main__":
    unittest.main()
