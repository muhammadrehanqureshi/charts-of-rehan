# Changelog

All notable changes to this project are recorded here. Versions follow
`MAJOR.MINOR.PATCH`; the wire contract has its own `schema_version`, which is
versioned separately and only moves when a client can observe a difference.

## Unreleased

**Added**

- REHAN3 is the native port of the PSX SMC Structure & Liquidity study:
  BOS / CHoCH / MSS structure lines and labels, swing liquidity levels with
  BSL / SSL mapping and sweep marks, equal-high/low pools, and FVG / iFVG
  zones with the script's thresholds, colours and counts in its settings.

**Fixed**

- A capture day archived on demand after the startup repair check could stay
  thin until the next session, as 30 December did when a chart read built it
  while the repair thread was already running. The pass now catches up missing
  sessions before repairing thin days, checks the archive manifests every 15
  minutes for a new thin or print day without rereading every scrip file, and
  retries a failed repair on the next pass.
- The maintenance pass now re-banks archived days built from the exchange's
  sparse intraday print series from the chart datafeed, because only the
  datafeed carries the quiet minutes as zero-volume bars. It also fills a
  traded scrip that an earlier import left out of an otherwise stored day,
  without rewriting the day's other scrip files. The repair window covers 30
  sessions, and the portal print sweep is now a fallback only when the
  datafeed cannot bank the newest finished day before the next open.
- The index minute store now fills archived sessions that have no recorder
  capture from the chart datafeed's own KSE100 and all-shares minutes. Before,
  only the broker feed's EXS-FEED frames filled `data/indices/`, so the 21 to
  24 December archives had no index file and the KSE100 chart fell back to the
  labelled computed proxy. The missing archived days are now banked, and the
  maintenance pass and `python -m charts.scstrade indices` fill future gaps.
  A thin day banked from a capture that held only part of its minutes, such as
  18 December, is replaced whole by the datafeed day, and the chart serves the
  fuller stored series over the sparse capture frames.
- The chart's month labels are anchored to each month's first session on the
  axis, so no month disappears between two sparse ticks. Hovering over the
  price pane now also shows the bar's date on the left of the pointer for the
  daily, weekly and monthly rungs, and the exact time on intraday rungs.
- Picking a date in the session calendar now moves the chart view to that
  date instead of filtering the series to one session. Every loaded bar
  stays on the chart, the live feed keeps running, and the calendar button
  names the date the viewport is showing; "Latest session" returns to the
  newest bars.

**Changed**

- The `data-backup/` snapshots now include the repaired 2026-12-18 and
  2026-12-24 sessions and the scrips filled into the November archive days.
- The `data-backup/` snapshots now include the 2026-12-21 to 2026-12-24
  sessions, with the exchange's daily rows and the datafeed's minute archive.
- The maintenance pass now banks finished sessions the archive is missing,
  not only sessions whose capture stopped early. When the machine is off for
  several sessions, the service catches those days up from the chart datafeed
  on startup and checks again every 15 minutes; a window with no missing day
  fetches nothing. The repair pass also runs while the day's session is still
  trading, because it only reads finished days.
- A default `TapeSource` no longer calls the exchange's print series. The
  `venue_fill` switch guarded the broker minute grid but not the print fill,
  so tests and one-shot commands made live HTTPS requests and could block for
  seconds. The running service still turns the fill on, and the HTTP test now
  stays offline instead of timing out in CI.
- The `data-backup/` snapshots now include the final 2026-12-18 session,
  with the exchange's closing prices and archive rows, so a restore starts
  from Friday's close.
- The long daily index proxy walk no longer leaves every daily file in
  memory. It reads each day without filling the daily read cache, so a KSE100
  daily chart does not grow the service by hundreds of megabytes; the proxy's
  own result is still cached.
- The KSE100 daily chart now scales its long proxy history from the last
  proxy day before the exchange's official chain instead of the first day.
  Before, the old days printed millions beside the official 169,258.94 close;
  now the proxy meets the official chain at the splice without that jump.
- Daily prices now become the site's closing prices as soon as each session's
  post-market window closes (15:49 Monday-Thursday, 16:49 Friday), not at
  midnight. A same-day session counts as finished only after that window, so
  the watchlist, the instrument header, books and intraday candles use the
  exchange's final daily close instead of the last intraday print. The
  maintenance pass fetches the newest finished session's exchange rows before
  membership refresh, index banking, sweep and older catch-up rows, and wakes
  at the post-market close when it falls inside its 15-minute wait. The pass
  banks a day only after that close, so an early partial price is not frozen
  for the day in the write-once store.
- The watchlist's `SCRIP` header now aligns with the ticker text in its rows,
  and the remove cross is centered in its circular hover target. Notes, empty
  states, tooltips and server messages shown in the UI now use sentence case,
  start every sentence with a capital letter and end every sentence with a full
  stop; the watchlist note also says "Daily rows only." and "Buy, sell and
  unclear volume need the session's tape."
- The tracked `src/data/universe_kmiall.json` now carries the exchange's current
  297 KMIALLSHR members, matching the weekly portal refresh: the 26 departed
  names are gone and the 10 new members are subscribed.
- The catalogue lists no scrip that trades above 1200 PKR and none that trades
  below 17 PKR. The band is hardcoded in `charts/adapters/tape.py`
  (`PRICE_BAND_PKR`) rather than configured, because it is the owner's own
  reading list: the watchlist, the screener and every count built from the
  catalogue leave those scrips out instead of showing a price the owner does
  not want to read, and a chart asked for by name is refused with
  `404 UNKNOWN_SYMBOL` even when the store still holds bars for it. The price
  judged is the newest price the deployment holds: the newest stored daily
  close, the scrip's own last print while that day is still forming, or, for a
  scrip that sat out the newest day, the close of the stored day before (the
  LDCP a portal prints). The answer follows the prices and the KMIALLSHR
  membership as they change, so no name list is kept by hand. The two ends
  themselves stay listed, and a scrip with no measured price stays too,
  because there is no price to judge.
- The one-contributor rule now covers the words inside the files, not only the
  messages around them. `scripts/check_sole_author.py --diff` reads the lines a
  branch adds and fails on a comment, a doc line or a string that credits a
  tool, a model or a co-author; CI runs it against the pull request's base and
  `scripts/land.sh` runs it against `origin/master` before anything is
  published. The marker list also names the current coding tools, so a message
  that mentions one is refused before the merge.
- Charts of Rehan has one contributor, and the repository enforces it at every
  layer. Every commit is authored by `Mr. Rehan
  <muhammadrehanqureshi@users.noreply.github.com>`, or by the ID-scoped form of
  that address that GitHub uses for the owner's merge commits;
  `scripts/check_sole_author.py` fails on any other author or on a message
  that credits a co-author, a bot, a coding tool or a generation pipeline, and
  it runs in CI, over the pull request title and body, and in
  `scripts/land.sh` before anything is published. `.mailmap` maps both owner
  spellings and the historical variants onto the canonical author. CI also
  refuses a pull request opened by anyone other than the owner. `master`
  accepts squash merges only, at the ruleset and repository level, with merge
  and rebase merges disabled and merged branches deleted; each pull request
  must add one commit, so PR #N leaves N commits, and the master history job
  compares the commit count with the latest merged PR number.
- `master`'s commit subjects are the pull request titles, with no artificial
  `PR #N:` prefix, and squash merges append the number in GitHub's usual form,
  so the history reads like an ordinary pull-request repository.
- The strip under the chart is the market state and the clock, nothing else.
  The recorder id, next open, symbol, timeframe, session, bar count, stored
  history, day count, gap count and newest stamp are gone from it, and so is
  the button that unfolded them; a `MARKET CLOSED` chip with the time is the
  whole footer, apart from a fetch failure, which still has to be visible.
- `PREV` reads before `OPEN` in the instrument header, so the row runs
  previous close, open, high, low, volume.
- The old canvas renderer (`web/src/chart/render.ts`), the per-day candle
  counter (`chart/dayCounts.ts` and its test) and `tools/warm_index_cache.py`
  had no caller left and are deleted, along with `SymbolPicker.tsx`,
  `NotesPanel.tsx` and their `.picker__field` and `.notes` rules; the web
  README no longer documents a renderer that is not there.
- The instrument header carries no day-range bar of its own any more; the one
  in the detail card is the only place a day's range is drawn, so the chart
  keeps its vertical room.
- The top bar and the body share one 8px gutter, the brand cell has no side
  padding so the divider sits 10px from the mark and 10px from the scrip pill,
  and the calendar and the two icon buttons are one 32px tile with one radius.
- An indicator capsule is one flat line - swatch, name, `Pane`, the on/off
  word and the x - instead of a bordered switch and a filled x inside it, and
  an off study is the same capsule at lower contrast rather than a dashed one.
- The catalogue has one volume study: `Net volume` (buy volume minus sell
  volume). The plain `Volume` pane is gone, and a saved `volume` chip is
  dropped on read rather than listed as unknown.
- `REHAN1` and `REHAN2` sit at the foot of the indicator dropdown, after every
  general study, instead of one at each end of it.

- The official mark is the new `CoR.png`; the README, browser tab, toolbar and
  Desktop shortcut all derive from that one image. The README loads it from
  `assets/charts-of-rehan-official.png`, a fresh path, so a cached copy of the
  old picture cannot survive.
- `KMIALLSHR` is no longer a chart. Its member scrips remain the universe and
  `KSE100` is the only index the catalogue, the warmer and the toolbar serve.
- The tracked 313-name `src/data/universe_kmiall.json` is restored, and the
  live tape, archive and daily-store branches all filter against it, so a
  bond, ETF or month future can no longer appear as a chart. Restoring the
  file also lets the recorder subscribe on a fresh checkout.
- The session-break fill is gone from the toolbar, and the chart never asks for
  synthetic flat buckets; a missing bucket stays whitespace.
- A weekend or holiday boot opens the newest stored session, so the archive is
  usable without picking a day by hand.
- The day chip beside the reload and settings icons is one rounded tile. Its
  wrapper was still in the list of frosted controls, so it painted a blue
  wash and a hairline ring with square corners around the rounded button:
  two boxes, two corners. The wrapper now draws nothing, and the chip, the
  two icons, the two menus and the scrip pill are the same 32px tile with
  the same 8px radius.
- The price and its move in the instrument header sit on the PSX chip's
  line rather than level with the ticker above it. The strip's columns end
  at one line, so the scrip, its chip, the quote and the session's own
  numbers share a baseline.

**Fixed**

- The order book now shows a finished session's own close as its last price:
  when the broker tape stops before the closing print, the exchange's daily
  close supplies it, so PRL reads 78.97 after the 18 Dec close instead of the
  tape's last 79.40 observation. Its note is capitalized and ends with a full
  stop, and the stray rule above the order book tile is gone.
- The scrip and Indicators dropdowns now use the same clear caret as the
  session calendar instead of a tiny character.
- The decade store's refresh works again. The historical-day fetch posts a
  form, but the shared HTTP session only implemented `get()`, so every
  15-minute EOD pass raised `AttributeError: 'Session' object has no
  attribute 'post'` and stored nothing. The session now has a form-encoding
  `post()`, and a real day read returns its rows.
- A chart no longer takes seconds to draw after a reload. Boot fetched a
  40-session `1m` span it then threw away, and the client retried that
  abandoned request, so the first real series queued behind a second one.
  The span is gone, an aborted request is no longer retried, and the first
  bars request waits until boot has settled the rung and the day.
- The instrument strip is one baseline: the scrip, its PSX chip, the session
  state, the price, the move badge and all five session numbers stand on the
  same line, and each session number's caption sits beside it instead of
  stacked above it. The grid aligns the columns' last baselines, so a 27px
  price and an 8px caption line up exactly rather than at their box bottoms.
- A decade's year labels sit on the session each year opens on, so the gaps
  between `2020` and `2021` match the gap between `2023` and `2024`. The
  engine's own ticks are a one-minute-per-bar grid whose phase drifts against
  the calendar, which had named 2020 in February and 2021 in September.
- `MARKET CLOSED` in the footer is red, the colour of a venue not taking
  orders, instead of the neutral grey it had drifted to.
- `Volume Delta` draws on daily, weekly and monthly charts instead of only on
  intraday ones: the per-bar signed-volume fallback already existed, but a
  calendar-rung guard removed the pane before it could use it.
- A `1D` chart no longer reports an exchange closure week as missing data. The
  hole note counted calendar days, so the eleven days around the 2021 Eid
  closures (six sessions the market never held) were announced as a stretch
  of missing history while a real hole spanned months. It now counts weekday
  sessions with no stored row and needs more than eight of them in a row, so a
  holiday reads as a closure and a genuine gap is still named with its own
  dates.
- An intraday rung no longer opens at whatever minute the recorder happened to
  connect. The exchange's own intraday print series
  (`/timeseries/int/SYMBOL`, read with the page's signed key) holds the whole
  current session from the 09:30 opening auction, so a chart of one symbol
  fills every minute its recording does not hold: `1m` through `4h` now start
  at the real 09:32 open (PRL 23 Nov: open 81.01, not the recorder's 10:43
  price), and the tape's "started late" caveats are dropped for a symbol
  whose morning has been filled because they would no longer be true. The
  bulk catalogue never triggers a request per scrip; a chart of one symbol
  pays one read, reused for a minute.
- A `1D`/`1W`/`1M` chart no longer draws the volume-delta study. The split is
  minutes inside one session, and asking for it on a decade handed the study
  an empty pane with a meaningless `+100,000,000 / -100,000,000` axis under
  the candles. The study is now intraday only.
- The watch pane no longer prints every traded scrip's buy, sell, unclear,
  delta and total in a second table under the reader's own watchlist. A chart
  is one symbol: the detail card, the order book and the live prints already
  describe it, and the market-wide table put fifteen other names' volume on
  screen that nobody asked to watch.
- An intraday rung no longer borrows the daily store on its own. With no
  captured session stored, `1m` through `4h` used to answer with up to 2,600
  daily candles labelled as that rung's bars, so every timeframe drew the same
  decade and one candle meant a day in one stretch and an hour in another. The
  daily history is now added only when the caller asks for it with `backfill`;
  without it the rung returns an empty series whose note says the recorder
  banks a session from the minute it connects.
- A `1W` or `1M` chart no longer claims its series ends at the newest bar's
  stamp. A calendar bar is stamped where its group opens, at the first session
  in it, so a November bar stamped `2026-11-02` was reported as data that
  stopped on 2 November while it actually carried today's price. The weekly
  and monthly notes now say what that stamp is.
- A hidden tab no longer throws the chart away. The fetch effect cleared the
  series and the metadata on every re-run, so a brief switch to another tab
  left the plate empty and the status reading `BARS 0` / `MARKET unknown`
  with no way back but a reload. Bars are now cleared only when the symbol,
  session or resolution actually changes.
- A short series is no longer stretched across the whole plate. One `1h`
  candle was drawn a hundred pixels wide with a matching volume block, which
  reads as a broken chart rather than as one hour; bars keep a readable
  width and the hours the recorder never saw stay empty.
- A `1D`/`1W`/`1M` chart names the session's date and nothing else. The daily
  store stamps a row at Karachi noon so it sorts inside its own date, and the
  readouts were printing that noon as a trading time: the crosshair legend,
  the crosshair axis label and the status bar now say `20 Nov 2026` instead of
  `20 Nov 12:00`. A daily-grain context row behind an intraday rung keeps its
  clock only where the bar is that rung's own interval.
- A session served only from the daily store no longer reports the noon stamp
  as its first and last print, so the watchlist detail shows `-` there instead
  of a midday trade that never happened.
- A daily chart that is missing stored sessions names the widest hole in its
  notes (`the stored daily history jumps from … to …`), so a step across
  unrecorded years is not read as a price move the market made.
- The Desktop shortcut's target, working directory and icon now name the
  nested repository instead of its outer folder. Windows had drawn a generic
  page icon because both the launcher and the `.ico` path were missing, and
  the shortcut could not find `start-charts.cmd`.
- A changed symbol or session clears the order-book plate immediately, so one
  stock's bid and ask can never sit under another name while the next answer
  loads.
- The daily store's catalogue is narrowed to the exchange's KMIALLSHR
  membership (cached in `data/universe/`), so a weekend list is 313 stocks
  rather than bonds and month futures.
- A daily-only session now carries each stock's total volume in the watchlist
  and the session table; the side counts stay dashes because a daily row has
  no buy/sell split.
- An exchange daily row with an inconsistent high is skipped for that symbol
  and day instead of taking the whole catalogue down.
- The KSE100 and KMIALLSHR charts served an equal-weight proxy rebased to
  1000 where the exchange's own level was banked in every capture. The
  index frames the read-only recorder banks (EXS-FEED, measured on the real
  2026-10-12..10-16 captures: KSE100 166,231.18 → 166,532.86) are now parsed
  and served as the index's own minute bars, foldable to every intraday and
  calendar rung, each session chained. A session whose capture holds no
  index frames falls back to the labelled proxy and the payload's facts say
  which one answered.
- `tools/sanitize.py --fix` crashed on its own Windows-user-path rewrite
  (a `\U` escape in the replacement template); it rewrites through a lambda
  now.
- A daily chart no longer folds a decade of the whole market to draw one
  scrip. The day files answer for every symbol at once, so the daily rung
  parsed 1.55 million rows to hand back 2,478 of them: 10 to 17 seconds on a
  cold start, and about a second for every scrip it had not drawn yet. Each
  symbol's series is now folded once into a pack beside the days it came
  from, the service's warm pass writes the whole set once per session, and a
  chart reads one small file: 44 ms warm, 44 ms on the first request after a
  restart. A pack is named for the day list it was built from, so a new day
  rebuilds it and a stale one is never read. The day list itself is
  remembered against the directory's own stamp instead of being stat'd a few
  thousand times per chart.
- The watchlist's catalogue no longer costs the chart its CPU. Every fifteen
  seconds the page asked for every scrip's session facts, and the service
  rebuilt the whole answer each time - a whole session's tape, the breadth
  proxy, a fact per symbol, about 1.5 seconds of the one core the chart's own
  request shares. A stored session's answer is now kept until the store
  changes and a live one for twelve seconds, which takes a repeat ask to
  186 ms.
- Every read the chart makes now goes out through `charts/fetch.py`, a reader
  built on the standard library alone. The new intraday, scrip-trade and
  portal modules had reached for `requests`, which this backend installs
  nothing for on purpose: on a machine with only Python the first read raised
  `ModuleNotFoundError` and a session answered with no bars at all. A source
  that cannot be reached is now its own refusal (`UpstreamError.CONNECTION`),
  so a retry and a note carry it instead of a 500.
- Sub-minute charts used the median spacing of sparse ticks as the candle
  width; the chosen resolution is now the width, so a sparse `1s` series is no
  longer drawn as 23-second candles.
- The watchlist now counts the same session-filtered bars the chart draws, so a
  post-close print cannot make the list disagree with the canvas.
- The canvas is cleared while a new series loads instead of leaving old
  candles under the loading notice.
- React registered `wheel` passively, so zooming logged a preventDefault
  warning and scrolled the page. The chart now owns a non-passive listener.
- Below 900px the chart leads the column and both panels have real heights;
  the watchlist no longer collapses to a one-pixel border.
- The URL hash keeps the selected session when switching symbols.

**Added**

- Compressed backups of the daily store, the finished-session archive and the
  deep history live in `data-backup/` (`eod.tar.gz`, `archive.tar.gz`,
  `deep.tar.gz`). The raw working files stay gitignored under `data/`; a fresh
  checkout restores them by extracting each archive into `data/`.
- `python scripts/backup_data.py` repacks `data/eod`, `data/archive` and
  `data/deep` into the three compressed archives in `data-backup/`, skipping
  the derived `.series` cache, so the repository backup is one command to
  refresh.
- `charts.psx_intraday`, the exchange's current-session print series as
  one-minute bars, with a `sweep` command that banks a whole session into the
  archive. The service runs that sweep once per session, after the close, in
  the existing maintenance pass; the portal resets its intraday series at
  every open, so this is the only moment a day can be stored with its opening
  auction and every minute the recorder did not see.
- The full charting ladder: `1s`, `10s`, `1m`, `5m`, `10m`, `15m`, `30m`, `1h`,
  `4h`, `1D`, `1W`, `1M`, measured and folded under the PSX session law.
- `KSE100` and `KMIALLSHR` as computed, clearly labelled session-breadth
  proxies, available from the toolbar and the API.
- Pan, anchored wheel and pinch zoom, fit/newest, keyboard control and a
  following/paused readout in the canvas.
- An indicator studio with unlimited overlays, stacked panes, per-instance
  colour/parameters, persisted state and a safe custom-formula editor.
- A runnable custom-indicator example at `web/src/examples/CustomChart.tsx`.
- Tests for the complete timeframe ladder and for validating a formula against
  a synthetic series rather than its syntax alone.

## 0.1.0

Initial release.

**Added**

- The chart service: `charts/contract.py` (wire contract, validated both ways),
  `charts/adapters/` (tape, portal, replay behind one protocol),
  `charts/ratelimit.py` (token bucket, bounded retries with jitter, circuit
  breaker), `charts/store.py` (upserts, revision counts, measured gaps),
  `charts/ingest.py` (one polling thread, bounded subscriber queues),
  `charts/service.py` (the single payload builder), `charts/http.py` (REST, SSE,
  static files), `charts/app.py` (foreground entry point).
- The web front end: React and strict TypeScript, built by Vite, with its own
  unit suite. Bars live in parallel typed arrays, and a pointer move repaints
  the chart without re-rendering the React tree.
- `tools/sanitize.py`, the exposure scanner and publish gate: it reports
  secret-shaped and private-data-shaped strings without ever printing a value,
  rewrites local user paths on `--fix`, and exits non-zero on a secret.
- Documentation: architecture, API, deployment, data provenance, licence and
  assets, security policy.

**Known limits**

- The service is foreground only and refuses to start under GitHub Actions.
- The `portal` source serves one session bar per trading day, about five minutes
  delayed; it does not serve an intraday series.
- The data layer under `src/` (session law, tape-bar builder, registry and the
  recorder helpers they depend on) is part of this repository. See
  `docs/ARCHITECTURE.md` for its module boundaries.

**Verified at release**

- 189 Python tests pass in this tree in under two seconds, with no network.
- 64 web unit tests pass; both TypeScript projects typecheck clean.
- `tools/sanitize.py` reports 0 secrets and 0 private-data findings across 71
  scanned files.
