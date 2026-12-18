# Licence and asset position

This project is proprietary (see LICENSE). This public source tree contains no
font binaries. Market recordings and archived sessions are local runtime data;
compressed snapshots are kept in `data-backup/` for backup, and must not be
redistributed without written permission from the relevant data provider.

## The typefaces

The front end uses system fonts only: `web/src/styles.css` declares a
`"Trebuchet MS"` stack that falls back to the operating system's UI and
sans-serif faces, and `ChartCanvas` passes the same family to the chart engine.
No web font is downloaded and no font file ships with this repository.

A future bundled typeface must have its source, terms and use recorded here
before it is added.

## Source code

All Python and TypeScript in this tree is the owner's own work. The data layer
under `src/` is part of this project and is maintained in this repository.

## Front end dependencies

`web/package.json` lists React, React DOM, `lightweight-charts` (Apache-2.0),
Vite, Vitest and TypeScript, all under permissive licences (MIT for React, React
DOM, Vite, Vitest and TypeScript; Apache-2.0 for `lightweight-charts`).
`web/package-lock.json` pins them, and no dependency is vendored into this
repository.

## Market data

Market data is not licensed for redistribution by this repository. Raw
recordings and archived sessions are gitignored; compressed snapshots in
`data-backup/` exist only to restore the owner's local copy. Anyone running this
service must obtain and retain data under their own agreement with their venue.
