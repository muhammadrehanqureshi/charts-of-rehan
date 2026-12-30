<p align="center">
  <img src="assets/charts-of-rehan-official.png" alt="Charts of Rehan" width="340" />
</p>

<h1 align="center">Charts of Rehan</h1>

<p align="center">
  An honest charting terminal for the exchange's own session: one-second to
  one-month candles, volume, measured delta, drawing tools and the Karachi
  session clock.
</p>

A charting service for the exchange's own session, built from this project's own
market data. It serves candles at twelve resolutions from one second to one
month, volume, the Karachi session clock, the exchange's own `KSE100` level,
every stock in the all-shares universe with its day's buying, selling, unclear
and total shares, the venue's own order book, and a measured list of the
minutes that are missing, over a plain HTTP API plus a React front end.

`KMIALLSHR` is the universe, not a chart: the all-shares index row was removed,
so the toolbar and the catalogue carry `KSE100` and the member scrips. The
catalogue lists no scrip that trades above 1200 PKR and none that trades below
17 PKR: that band is hardcoded in `charts/adapters/tape.py`, because it is the
owner's own reading list, so a scrip outside it is not shown anywhere, and a
chart asked for by name is refused. The price judged is the newest price the
deployment holds, so the band follows the market and the membership as they
change. The
tracked `src/data/universe_kmiall.json` is the recorder's subscription list
and the offline membership fallback, so a live capture, an archive or the
daily table can only add member scrips. The daily store keeps a rolling ten
years of sessions, and both the intraday archive and the daily rows live on
disk, so a Saturday review reads exactly what Friday banked without a
recorder and without the exchange.

Two ideas carry the whole design.

**The chart cannot know more than the data does.** Every payload states which
source the bars came from, how delayed that source is, how many bars were revised
after they first appeared, and which minutes the session expected but no bar
filled. A symbol with nothing to show is an empty series with a sentence
explaining it, never a row of zeroes.

**One authority per question.** Session facts are asked of a single session law
(`src/data/sessions.py`), minute bars are built by `src/data/tape_bars.py`, and
what data the project genuinely has is declared in `src/data/registry.py`. This
package wraps them. It never restates a session table, never re-derives a holiday
list, and never invents a bar.

- Status: working, standard library Python only, no runtime dependencies.
- This project generates **no orders and no signals**. It is a read-only viewer.
- Every timestamp is Asia/Karachi (UTC+5), produced server side.

## Contents

| Path | What it is |
|---|---|
| `charts/` | the service: contract, adapters, rate limiting, store, ingest, service, HTTP |
| `web/` | the front end: React and strict TypeScript, built by Vite |
| `src/data/` | the data layer this project reads (see PROVENANCE.md) |
| `tests/` | deterministic Python tests, no live network calls |
| `examples/charts_demo.py` | the whole pipeline offline: replay bars, one gap, one revision |
| `assets/` | the official mark (`charts-of-rehan-official.png`), shared by the README, the browser tab, the toolbar and the Desktop shortcut; its 128 px preview and the multi-size `.ico` |
| `docs/` | architecture, API, deployment, data provenance |
| `scripts/` | the guarded landing flow: repository identity, PR creation, merge |
| `update-charts.cmd` | the one-click updater: fast-forward master, rebuild `web/dist` |
| `tools/sanitize.py` | the exposure scan that must pass before this tree is published |

## Quick start

Nothing to install for the backend. The tape source stores finished sessions
in a local, full-precision archive under `data/archive/`; raw working data is
gitignored, and compressed backups live under `data-backup/`. Archived
sessions remain chartable when PSX is closed and the recorder is stopped. To
build a finished session before later research, run the one-shot archive
command with a capture available:

```bash
python examples/charts_demo.py                 # offline, deterministic, no network
python -m charts --source replay --once        # one pass, prints health JSON, exits
python -m charts --source tape --port 8788     # real service, loopback, foreground
python -m charts --source tape --build-archive latest  # store the latest session
python -m charts --source tape --sessions       # list chartable sessions
```

### Where the data lives

Six local, gitignored stores make the charts readable when the exchange is
closed:

| Path | Holds |
|---|---|
| `data/feed_capture/capture_YYYYMMDD.ndjson` | the live read-only recorder's tape, banked while the market trades |
| `data/archive/YYYY-MM-DD/` | one finished intraday session, symbol by symbol, with its capture's SHA-256 in the manifest |
| `data/indices/YYYY-MM-DD.ndjson` | the exchange's published KSE100 and all-shares index minutes for one finished session |
| `data/eod/YYYY-MM-DD.ndjson` | the whole market's daily row for one session; the store keeps a rolling ten-year window |
| `data/universe/kmiall-members.json` | the exchange's KMIALLSHR membership, refreshed weekly so the catalogue lists the 297 scrips rather than the day table's bonds and futures |
| `data/deep/<rung>/<SYMBOL>.ndjson` | years of coarse bars (5m, 15m, 1h) behind the minute archive, read together with it |

Compressed backups of the daily store, the session archive and the deep history
live in `data-backup/` so a lost local folder can be restored from the
repository. Restore and refresh them with:

```bash
mkdir -p data
tar -xzf data-backup/eod.tar.gz -C data
tar -xzf data-backup/archive.tar.gz -C data
tar -xzf data-backup/deep.tar.gz -C data

# Refresh after new sessions are banked:
python scripts/backup_data.py
```

**The ten-year rule.** This system holds and serves ten years of history and no
more, counted as an anniversary (`charts/eod.py: HISTORY_YEARS`): on 21 Dec 2026
the first day of data is 21 Dec 2016, and on 22 Dec 2026 it is 22 Dec 2016. Every
rung obeys it - the daily store is pruned to that floor and refuses older rows on
read, the minute archive banks nothing older, and the deep history store is
filtered at the same floor - so no chart can show a candle from before the day
ten years before today.

The service prefers the live capture, reads the archive for finished sessions,
and reads `data/eod` for calendar rungs. On a weekend or a holiday, when today
has no capture, the app opens the newest stored session by itself, and when no
intraday session exists at all it opens the `1D` rung so the banked daily rows
are what the reader sees. A daily-only session still shows each stock's own
close, range and **total volume**; buy, sell and unclear stay dashes until the
session tape exists, because a daily row carries no side counts.

To bank a finished session, or to restore the daily history:

```bash
python -m charts --source tape --build-archive latest  # store the newest session
python -m charts --source tape --sessions              # what can be charted now
python -m charts.eod backfill --from 2026-10-01 --to 2026-11-20
python -m charts.eod import-csv eod_history.csv.gz     # a decade already exported
```

The venue publishes intraday prints for its most recent session only, so the
recorder and the after-close sweep are the whole of the minute history a fresh
install has. The chart datafeed keeps years of one-minute bars for every
scrip, and a window of them can be banked into the same archive, which is what
makes every intraday rung - not just `1D`, `1W` and `1M` - carry real bars:

```bash
python -m charts.scstrade import --days 20      # bank 20 finished sessions
python -m charts.scstrade import --days 60 --symbols PRL OGDC
python -m charts.scstrade catchup --days 20     # bank finished sessions the
                                                # archive is missing
python -m charts.scstrade repair --days 30      # re-bank a session the
                                                # recorder only part saw
python -m charts.scstrade indices --days 20     # bank index minutes for
                                                # archived days that lack them
```

Each imported session is written whole, on the session law's own minute grid,
with the pre-open auction folded into the first minute and the post-close
prints dropped. The archive's manifest names the feed as the source of every
day it holds, and prices stay as traded. The same feed carries the exchange's
published `KSE 100` and `ALLSHR` index minutes. When an archived session has no
recorder capture, or its capture banked only part of the session's minutes,
the maintenance pass and the `indices` command fill or replace `data/indices/`
from that series, so the index chart shows every minute on the exchange's own
level instead of the labelled computed proxy.

The service runs the same check on startup and every 15 minutes. A session
whose capture stopped before the close is thin against the session law, and it
is re-banked on its own; a finished session missing from the archive (for
example after the machine was off) is banked from the datafeed in the same
pass. A day built from the exchange's sparse print series is replaced whole
from the datafeed, and a traded scrip left out of a stored day is filled in
without touching the other scrips. A day that is already whole is never
rewritten, and a window with nothing missing makes no network request.

The portal backfill is paced and stops honestly when the portal refuses. The
exchange's history endpoint answered a 2016 date during this review, so a
decade can be filled directly with the backfill command above; an existing
export (`date,symbol,open,high,low,close,volume`) can also be folded in with
`import-csv`. A private recorder archive can be copied into `data/archive/`
or named with an archive directory as documented in `docs/DEPLOYMENT.md`.
Keep raw recordings, archive files and the daily store out of commits; update the
compressed backups in `data-backup/` instead.

The front end needs Node for its development server and its build:

```bash
cd web
npm install
npm run dev        # http://localhost:5173, proxying /api to the service
npm test           # 330 unit tests
npm run build      # writes web/dist, which the service then serves
```

Then `python -m charts --source tape --static web/dist` serves the API and the
built UI on one loopback port.

To take the latest master in one pass, run `update-charts.cmd` (or its
Desktop shortcut): it fast-forwards only, refuses a dirty tree or a
feature branch, reinstalls dependencies only when the lockfile moved, and
rebuilds `web/dist` for the service to serve.

## API

| Route | Answer |
|---|---|
| `GET /api/health` | the service, the Karachi clock, the resolved market phase, the source's own claims, ingest counters, per-symbol failures |
| `GET /api/symbols` | the symbols this deployment can serve |
| `GET /api/bars?symbol=..&resolution=..&limit=..` | one chart payload |
| `GET /api/stream?symbol=..&resolution=..` | Server-Sent Events: `snapshot` once, then `bars` per poll, plus `idle` and a keep-alive comment |
| `GET /api/orderflow?day=..` | every traded symbol's bought, sold, unclear and total shares for the session |
| `GET /api/book?symbol=..` | the venue's top of book - bid, ask, sizes - as the tape last saw it |
| everything else | the built web app from `--static`, with single page app fallback |

See [docs/API.md](docs/API.md) for the payload contract, the error taxonomy and
the event stream.

## Sources, and what each one may claim

| Source | Serves | Honest limits |
|---|---|---|
| `tape` | `1s` and `10s` from the recording's own ticks, `1m` from its prints, and `5m` through `1M` folded server-side under the session law | only what the recorder banked; a symbol that started late says so |
| `portal` | `session`: one bar per trading day from the exchange portal's company page | about five minutes delayed; not an intraday series; a cleared panel is a named failure, not a zero bar |
| `replay` | `1m` synthetic bars | labelled synthetic and refused unless named on the command line; it exists to test the pipeline offline |

## The trading day, per stock

Every stock in the all-shares universe is a chart, and every traded stock also
carries its own session totals in the watchlist and the session table: **buy**,
**sell**, **unclear** (visible shares the tape could not attribute to a side)
and **total** (the venue's own volume). The detail card adds the venue's top of
book - best bid, best ask and their resting sizes - from the last observation
the recorder banked. An index has no book and says so; a thin scrip with no
resting quote says that too instead of drawing a zero.

## Failure behaviour

| Situation | Answer |
|---|---|
| source timeout | retried with backoff, then `504 TIMEOUT` with `Retry-After` |
| source 429 | retried once within the token bucket, then `503 RATE_LIMITED` |
| source 404 | not retried, `502 HTTP_ERROR` |
| source answers with no usable data | `EMPTY_ACK` recorded against the symbol, visible in `/api/health` and the payload notes |
| repeated failures | circuit breaker opens, `503 CIRCUIT_OPEN`, one probe per window |
| missing `?symbol=` | `400 MISSING_SYMBOL` |
| symbol outside the catalogue | `404 UNKNOWN_SYMBOL` |
| resolution the source does not serve | `400 UNSUPPORTED_RESOLUTION`, naming what it does serve |
| malformed or inconsistent payload | `400 CONTRACT` with the sentence that says why |

## Testing

```bash
python -m unittest discover -s tests -v     # 384 tests
cd web && npm run typecheck && npm test
python tools/sanitize.py      # must report zero findings before publishing
```

Every clock in the Python suite is stated rather than read, so it passes at 03:00
and at noon alike. The HTTP tests run a real server on an ephemeral port over a
real socket, including the event stream. The front-end tests use fake transports
and a fake clock, so none of them waits a real second or touches an exchange.

## Rules this project obeys

- **Foreground only.** It registers no schedule, no daemon, no watcher and no
  autostart entry.
- **Lightweight machine contract.** One foreground service plus the existing
  recorder; no extra daemons. Hidden tabs stop. The open chart stream may tick
  at most once per second; all ancillary polls are at least five seconds;
  source polling defaults to fifteen seconds with a five-second floor; EOD
  maintenance runs every fifteen minutes. Heavy reads are cached.
- **It refuses GitHub Actions.** Runner minutes belong to the market-hours scans,
  so `python -m charts` declines to start there.
- **Loopback by default.** Binding to any other address needs
  `--allow-public-bind`, because a chart service opened to a network is a
  decision, not a default.
- **No synthetic session fill.** A missing bucket stays whitespace; the chart
  never bridges a session break with a flat zero-volume candle.
- **No secrets or personal history.** The service reads local capture files and
  public pages. Credentials are not required. Raw session archives stay local and
  are gitignored; compressed backups live in `data-backup/`.

## License and data

Proprietary, all rights reserved. See [LICENSE](LICENSE) and
[docs/LICENSE_AND_ASSETS.md](docs/LICENSE_AND_ASSETS.md). This repository
contains no bundled font binaries. Compressed market-data backups in
`data-backup/` are the owner's own snapshots; raw working archives are restored
from them and may have separate venue redistribution restrictions.
