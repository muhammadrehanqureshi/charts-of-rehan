# Contributing

This project is proprietary and is not accepting outside contributions. If you
have been given access, these are the rules that keep it honest.

## One contributor

Muhammad Rehan Qureshi is the only contributor. Every commit is authored by
`Mr. Rehan <muhammadrehanqureshi@users.noreply.github.com>`, or by the ID-scoped
form of that same address that GitHub uses for the owner's merge commits;
`.mailmap` maps both spellings and the historical variants onto the canonical
one. `scripts/check_sole_author.py` refuses a foreign author, a co-author or
signed-off trailer, and any message that credits an AI assistant, bot or
coding tool. Both CI and `scripts/land.sh` run it, and CI also scans the pull
request title and body. GitHub reads a `Co-authored-by` trailer as shared
authorship, so the trailer is banned even when it names the owner: the author
field is the only place authorship is recorded. The same check reads the lines
a branch adds (`--diff`), so a comment, a doc line or a string that credits a
tool is refused as well: the files are the owner's work, not only the
messages around them.

## The four laws

1. **Never invent market data.** No placeholder price, no filled gap, no synthetic
   bar outside the `replay` source, and no zero standing in for "no data". If a
   source has nothing, the payload says so.
2. **Never weaken a test to make it pass.** A failing test is information. Fix the
   cause, or replace an obsolete test with a stronger one and say why.
3. **Never commit a secret or a private path.** `python tools/sanitize.py` is the
   publish gate and it runs in CI. It exits non-zero on a finding, and it will not
   rewrite a credential for you.
4. **State every clock in tests.** No test may depend on the wall clock. Pass the
   moment in, so the suite passes at 03:00 and at noon alike.

## Before you push

```bash
python scripts/check_sole_author.py # must pass: the owner authored every commit
python tools/sanitize.py            # must print PASS and exit 0
python -m unittest discover -s tests -v  # 384 tests
cd web && npm run typecheck && npm test && npm run build
```

## Landing a change

Every change lands on `master` through a pull request opened and merged with
the guarded landing script, never a direct push:

```bash
scripts/land.sh -m "Explain what changed and why"
```

The script refuses to run when the checkout is not the repository it claims to
be. `.repo-identity` must contain exactly `charts-of-rehan`, and `origin` must
name the same repository. Running this checkout's script against a checkout of
another repository therefore aborts before it stages anything. The script
also asks `gh` which repository it is pointed at before opening the pull
request, so a stray `GH_REPO` cannot redirect the PR either. Before staging,
it runs the sole-contributor check over the branch history and validates the
landing message against the public-text rule, so a foreign author or an
attribution marker stops the landing before a commit is made. The branch must
add exactly one commit; a second commit is refused before publication.

Validation runs in the pull request's CI by default. Add `--local-checks` only
when the owner asks for a local run; it executes the sanitize gate, the Python
suite and the web typecheck and tests. `--until commit`, `--until sync` and
`--until validate` stop before publishing, and `--dry-run` previews the staged
set without changing anything.

`master` is protected by the `Owner-only master: PR and CI` ruleset: a pull
request is required, both CI checks must pass on a branch that is up to date,
only squash merges are allowed, and force pushes and branch deletion are
refused. The repository settings also disable merge and rebase merges and
delete the head branch after a merge, so the squash rule is not only a
convention. A squash merge adds one commit per pull request, so PR #N always
leaves exactly N commits on `master`; a pull request check proves the branch
adds one commit, and the `commits match pull requests` job checks that the
merged commit count equals the latest merged PR number. Never open a pull
request you do not intend to merge: GitHub numbers pull requests even when one
is closed unmerged, which would break the count. The ruleset has no bypass
actors, so the owner lands changes through the same flow as everyone else. CI
also refuses a pull request opened by anyone other than the owner, and the
commit check refuses any author or attribution marker other than the owner's.

## Public text

Commit subjects, pull request text and documentation are written in the
owner's voice. Do not credit an AI assistant, a coding tool or a generation
pipeline, and do not add co-author, signed-off, generated-with, generated-by
or assisted-by lines. The same marker check covers commit history, pull
request text and the landing message. Mentioning a real library or service by
name is fine; crediting a tool for authoring the work is not.

## Changing the wire contract

`schema_version` is bumped for any change a client can observe: a new required
field, a renamed field, a changed type, a changed meaning. Additive optional
fields do not require a bump. Update `docs/API.md` and the tests in
`tests/test_charts_contract.py` in the same change, because the contract is
validated in both directions and a client that does not understand a payload
must refuse it rather than guess.

## Adding a source

Implement the four methods of the adapter protocol in `charts/adapters/base.py`:
`capabilities`, `catalog`, `history`, `latest`. Declare the resolutions you serve,
the measured delay, and a sentence naming your limits. Then:

* register it in `charts/adapters/__init__.py`;
* add a test that proves the capability declaration matches what the source
  actually returns;
* extend `docs/DATA_PROVENANCE.md` with what the source is allowed to claim.

A source that cannot state its delay is not ready to be a source.
