# Maintainer rules for this checkout

These are standing owner rules. They apply to every change, and the repository
checks them rather than relying on memory.

**The owner's PC is the production host.** Lightweight is a release gate, not a
tuning preference. If a change cannot fit the machine budget in rule 8, it does
not ship.

## The permanent repository laws

1. **One path to master.** Every change goes through a pull request opened and
   merged by `scripts/land.sh`: feature branch, guarded repository identity,
   green CI, squash merge, branch deleted. Nobody writes to master directly,
   and master accepts no merge commit or rebase merge.
2. **The owner is the only contributor.** Every commit is authored by
   `Mr. Rehan <muhammadrehanqureshi@users.noreply.github.com>`, or by the
   ID-scoped form of that address that GitHub uses for the owner's own merge
   commits. No other person, bot or tool may appear as an author or co-author.
   `.mailmap` maps both owner spellings and every historical variant onto the
   canonical author.
3. **PR #N leaves exactly N commits.** The repository settings allow squash
   merges only, the ruleset refuses every other merge method, and a pull request
   must add exactly one commit. The `commits match pull requests` CI job fails
   a master whose commit count differs from the latest merged PR number, and a
   pull request check fails a branch that would land more than one. Never open
   a pull request you will not merge: GitHub assigns it a number even when it
   is closed unmerged, which breaks the count.
4. **Everything published reads as the owner's own work.** Commit subjects,
   pull request titles and bodies, documentation, changelog entries, code
   comments and the words on the screen are the owner's writing: plain prose,
   his spelling, his voice. They never name an AI assistant, a coding tool or a
   generation pipeline, and they carry no `Co-authored-by`, `Signed-off-by`,
   `Generated with`, `Generated-by`, `Assisted-by`, robot emoji or "as an AI"
   line. A comment explains the reason for a change, not the tool that typed
   it. `scripts/check_sole_author.py` rejects those markers in history, in pull
   request text, in the landing message and in the lines a branch adds, so the
   rule is checked before publication, not remembered.

## Working rules

5. **Never idle and never sleep while working.** A step that must wait (CI, a
   service boot) waits through the flow's own blocking mechanism
   (`gh pr checks --watch` or land.sh's internal wait) while useful work
   continues in parallel; bare `sleep` re-check loops are forbidden. If nothing
   useful can be done in parallel, gather verification that does not depend on
   the wait (read logs, run the local gates) instead of sleeping.
6. **The owner is never handed manual steps.** Run the launcher, the restart
   and the verification with real tool calls; a message that says "close that
   window and run X" is a failure to comply. The single legitimate ask is
   opening `start-charts.cmd` from the Desktop shortcut when the console that
   owns the service was genuinely closed.
7. **Verify before claiming.** Tests, typecheck, health endpoints and HTTP
   answers come before any "done"; a green exit code alone is not verification.
8. **Never hammer the owner's PC; lightweight is a release gate.** Charts of
   Rehan is a guest on the same machine the owner is working on. This rule
   outranks convenience, live-feel and feature scope.
   - One foreground service plus the existing recorder. No extra daemon,
     worker, schedule, watcher, autostart entry or duplicate service; a second
     click reuses the running listener.
   - Every repeating job is visibility-gated and has a stop condition. On hide
     or unmount, cancel the timer or stream. Schedule the next request only
     after the previous answer completes; never overlap requests.
   - While the tab is visible, the open chart stream may tick at most once per
     second. Ancillary polls are at least 5 seconds; catalogue and health polls
     are at least 10 seconds; source polling defaults to 15 seconds with a
     5-second floor; EOD maintenance runs every 15 minutes. These are rate
     ceilings, not targets. Do not preload the universe; fetch only the open
     symbol, the two indices and what a visible panel actually shows.
   - Cache heavy reads by capture identity; use bounded queues and bounded
     caches; do not re-walk a whole capture per request or hold the whole
     market in memory.
   - Do not start duplicate servers, run broad or full local suites when CI is
     about to run them, repeat verification on unchanged files, or issue
     short-interval re-check loops. Use one focused check for the changed code;
     CI owns the full suite. No screenshots or browser tours unless asked.
   - If a feature cannot fit this budget, stop and report the constraint. Do
     not ship it and do not trade the owner's machine for a demo.
