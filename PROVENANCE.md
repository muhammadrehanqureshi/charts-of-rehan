# Provenance

This repository is the source of truth for Charts of Rehan. The chart service
(`charts/`), the data layer it reads (`src/`), the web front end (`web/`), the
tests and the documentation are all developed here, in this history.

- repository: `charts-of-rehan`
- licence: proprietary, all rights reserved (see `LICENSE`)
- author: Muhammad Rehan Qureshi

## Code

All Python and TypeScript in this tree is the owner's own work. `src/` holds the
data layer the chart service reads: the session law, the tape-bar builder, the
data registry and the recorder helpers they depend on. It is part of this
project, not a copy of another one, and it is maintained here.

`docs/ARCHITECTURE.md` describes how the service, the data layer and the front
end fit together. `docs/DATA_PROVENANCE.md` records what each market-data
source is allowed to claim.

## Market data

Market recordings and archived sessions are local runtime data and are never
committed. `.gitignore` excludes the archive, the capture directories, the daily
store and the local logs. To chart stored history, keep it outside the checkout
and point the service at it with `--archive-dir PATH`.

No recording, archive file, credential or private path is part of this public
repository.

## Assets

The official mark and its derived sizes are the owner's own work. The front end
uses system fonts and ships no font binaries. Third-party library licences are
listed in `docs/LICENSE_AND_ASSETS.md`.
