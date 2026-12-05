"""The all-shares membership, cached so the catalogue lists stocks.

The exchange's daily history table names every instrument that traded: the
equities this terminal charts, but also ETFs, government securities and the
month's futures contracts (``WTL-NOV``, ``P03GHS210127``). A weekend built
purely from that store would otherwise open a T-bill as if it were a stock.

The authoritative list is the exchange's own KMIALLSHR constituent table, the
same page the recorder's universe comes from. Reading it once a week is
enough: membership changes when the exchange rebalances, not per request. The list lives in ``data/universe/kmiall-members.json`` (gitignored, like every
other runtime store), and an unreachable portal keeps the last good cache
rather than inventing a universe. A missing cache falls back to the tracked
recorder universe (``src/data/universe_kmiall.json``), so a first run still
lists member scrips rather than the day table's bonds and futures.
"""

from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CACHE_PATH = ROOT / "data" / "universe" / "kmiall-members.json"

#: How long a membership list stays authoritative. A week is longer than any
#: exchange rebalance cycle and shorter than a quarter's drift.
MAX_AGE = timedelta(days=7)


def _read() -> tuple[set[str], datetime | None]:
    """The cached symbols and when they were fetched, or empty on failure."""
    try:
        raw = json.loads(CACHE_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return set(), None
    symbols = {
        str(item).strip().upper()
        for item in raw.get("symbols", [])
        if str(item).strip()
    }
    fetched = raw.get("fetched_at")
    try:
        moment = datetime.fromisoformat(str(fetched)) if fetched else None
    except ValueError:
        moment = None
    return symbols, moment


def _write(symbols: set[str]) -> None:
    """Write the cache whole or not at all."""
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "fetched_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "symbols": sorted(symbols),
    }
    handle, temporary = tempfile.mkstemp(
        dir=str(CACHE_PATH.parent), prefix=".kmiall-members.", suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8", newline="\n") as stream:
            json.dump(payload, stream, separators=(",", ":"))
        os.replace(temporary, CACHE_PATH)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def cached_members() -> set[str]:
    """The membership this deployment already knows; never touches the network."""
    return _read()[0]


def refresh_members(*, force: bool = False) -> set[str]:
    """Read the exchange's list when the cache is stale; never raises.

    Called from the service's own background maintenance pass, so a failed
    portal is one log line and yesterday's cache, not a broken catalogue.
    """
    cached, fetched = _read()
    if not force and cached and fetched is not None:
        try:
            age = datetime.now().astimezone() - fetched
            if age <= MAX_AGE:
                return cached
        except (TypeError, ValueError):
            pass  # a naive stamp is stale by definition
    try:
        from src.data.market_snapshot import fetch_constituents

        rows = fetch_constituents()
        symbols = {
            str(row.get("symbol", "")).strip().upper()
            for row in rows
            if str(row.get("symbol", "")).strip()
        }
        if not symbols:
            return cached
        _write(symbols)
        return symbols
    except Exception:  # noqa: BLE001 - the cache is the fallback, never a crash
        return cached


def main() -> int:
    """Print the membership this deployment will use, and cache it."""
    symbols = refresh_members(force=True)
    if not symbols:
        print("membership unavailable: the portal did not answer and no cache exists")
        return 1
    print(f"{len(symbols)} KMIALLSHR member(s) cached at {CACHE_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
