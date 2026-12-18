#!/usr/bin/env python3
"""Repack the durable market stores into data-backup/.

Run this after new sessions are banked to refresh the compressed backups in
the repository:

    python scripts/backup_data.py

The three archives keep the same names and layout the restore commands in the
README expect: eod.tar.gz, archive.tar.gz and deep.tar.gz. The derived
eod/.series cache is left out, because it is rebuilt on demand.
"""

from __future__ import annotations

import gzip
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
BACKUP = ROOT / "data-backup"
FOLDERS = ("eod", "archive", "deep")
EXCLUDED = {".series"}


def pack(source: Path, dest: Path) -> int:
    """Write one folder as a compressed tar, atomically, oldest names first."""
    temporary = dest.with_name(dest.name + ".tmp")
    try:
        with temporary.open("wb") as raw:
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw,
                               mtime=0, compresslevel=6) as gz:
                with tarfile.open(fileobj=gz, mode="w") as tar:
                    entries = [source, *source.rglob("*")]
                    entries.sort(key=lambda path: path.relative_to(
                        source.parent).as_posix())
                    for path in entries:
                        relative = path.relative_to(source.parent)
                        if any(part in EXCLUDED for part in relative.parts):
                            continue
                        info = tar.gettarinfo(str(path),
                                              arcname=relative.as_posix())
                        info.uid = 0
                        info.gid = 0
                        info.uname = ""
                        info.gname = ""
                        if info.isfile():
                            with path.open("rb") as stream:
                                tar.addfile(info, stream)
                        else:
                            tar.addfile(info)
        temporary.replace(dest)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
    return dest.stat().st_size


def main() -> int:
    missing = [name for name in FOLDERS if not (DATA / name).is_dir()]
    if missing:
        print("missing data folder(s): " + ", ".join(missing),
              file=sys.stderr)
        return 1
    BACKUP.mkdir(parents=True, exist_ok=True)
    total = 0
    for name in FOLDERS:
        dest = BACKUP / f"{name}.tar.gz"
        size = pack(DATA / name, dest)
        total += size
        print(f"wrote data-backup/{name}.tar.gz ({size / 1048576:.1f} MB)")
    print(f"backup refreshed ({total / 1048576:.1f} MB total)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
