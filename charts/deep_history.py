"""A compact per-symbol store for grain the minute archive cannot hold.

The durable archive is one file per symbol per session. That shape is right
for the months of minute bars this service records and imports, and wrong for
years: five years of one-minute bars for the KMIALL universe would be some
375,000 files and more than ten gigabytes, which is not something to put on the
owner's disk.

The coarse rungs do not need that resolution. Five years of hourly bars for
every scrip is one file per scrip and a few hundred megabytes, so this store
keeps a deep coarse series per scrip, one file per rung per scrip, and the
source serves it *behind* the bars the archive holds. Nothing is relabelled:
each rung is folded onto the same band-aligned bucket the rest of the service
uses, so a four-hour bar here means the same thing as a four-hour bar folded
from minutes.

The store never fills a hole: a rung with no file is a rung with no deep
history, and the payload says nothing rather than inventing a bar.
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path

from charts.contract import Bar

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DEEP_DIR = ROOT / "data" / "deep"

#: Rungs this store can hold, finest first.
RUNGS: tuple[str, ...] = ("5m", "15m", "1h")


class DeepHistory:
    """``data/deep/<rung>/<SYMBOL>.ndjson``: one sorted bar per line."""

    def __init__(self, root: Path | str | None = None) -> None:
        self.root = Path(root or DEFAULT_DEEP_DIR)

    def directory(self, resolution: str) -> Path:
        return self.root / resolution

    def path(self, resolution: str, symbol: str) -> Path:
        return self.directory(resolution) / f"{symbol.strip().upper()}.ndjson"

    def resolutions(self) -> list[str]:
        """The rungs this store actually holds, finest first."""
        if not self.root.is_dir():
            return []
        held = {entry.name for entry in self.root.iterdir() if entry.is_dir()}
        return [rung for rung in RUNGS if rung in held]

    def symbols(self, resolution: str) -> list[str]:
        folder = self.directory(resolution)
        if not folder.is_dir():
            return []
        return sorted(entry.stem for entry in folder.glob("*.ndjson"))

    def read(self, symbol: str, resolution: str) -> list[Bar]:
        """Every stored bar for one scrip at one rung, oldest first."""
        path = self.path(resolution, symbol)
        if not path.is_file():
            return []
        bars: list[Bar] = []
        with path.open("r", encoding="utf-8") as stream:
            for number, line in enumerate(stream, start=1):
                text = line.strip()
                if not text:
                    continue
                try:
                    row = json.loads(text)
                    bars.append(Bar.build(t=row["t"], o=row["o"], h=row["h"],
                                          l=row["l"], c=row["c"],
                                          v=row.get("v", 0)))
                except (ValueError, KeyError, TypeError) as exc:
                    raise ValueError(
                        f"{path.name} line {number} is not a stored bar: "
                        f"{exc}") from exc
        return bars

    def write(self, resolution: str, symbol: str,
              bars: list[Bar]) -> None:
        """Replace one scrip's series at one rung, whole and atomically."""
        ordered = sorted(bars, key=lambda bar: bar.t)
        if not ordered:
            return
        folder = self.directory(resolution)
        folder.mkdir(parents=True, exist_ok=True)
        text = "\n".join(
            json.dumps({"t": bar.t, "o": bar.o, "h": bar.h, "l": bar.l,
                        "c": bar.c, "v": bar.v}, separators=(",", ":"))
            for bar in ordered) + "\n"
        target = self.path(resolution, symbol)
        handle, temp = tempfile.mkstemp(prefix=".deep-", dir=str(folder))
        try:
            with os.fdopen(handle, "w", encoding="utf-8") as stream:
                stream.write(text)
            os.replace(temp, target)
        except BaseException:
            try:
                os.unlink(temp)
            except OSError:
                pass
            raise
