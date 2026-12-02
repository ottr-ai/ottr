# Fix-forward release after a failed release (OTTR-1410)

A release whose tag went public but whose publish failed leaves the board unable to
release the fix: `planRelease` answers `Nothing to release since <tag>` when only
`ci:`/`chore:` commits follow the tag, because those types get no notes bullet
(src/release.ts `buildNotes`/`LISTED`). The release script tells the operator to fix
forward with a new release; the board refuses to plan one. This spec owns the
fix-forward path through `planRelease` and the release routes.

## Behavior

`planRelease` gains an optional async input `carryNotes: (from: string) => Promise<string | null>`.
`planRelease` calls it only when the range since `from` has no releasable commit and
`from !== null`. A non-null answer carries the release:

- `notes` is the carried text, verbatim, under its own sections. No extra wording.
- `version` stays the computed semver bump. A range with no listed commit bumps the patch
  (`bumpVersion`), so `v0.46.0` plans `v0.46.1`.
- `blocked` stays null for the carry itself; the existing tag-collision check still runs
  against the planned version.

A null answer, no `carryNotes` input, `from === null`, or a releasable range: the rule is
unchanged. A normal release never consults the carry.

## The carry decision (carriedReleaseNotes)

New pure export `carriedReleaseNotes` in src/release.ts decides what the carry carries.
Inputs: the project's tasks, `from`, and the repo's latest GitHub release
(`LatestGhRelease | null`). It returns the notes to carry, else null.

The carry fires when the newest tag's release failed after the tag became public:

- A release card exists with `releaseVersion === from` and `stage !== "done"` — the
  publish attempt left the card parked (`state "needs_you"`) or cancelled after failing.
- No done release card exists for `from`: a done card means the release completed.
- A live card that is still claimed (`cancelledAt === null` with `state "running"` or
  `"preparing"`) is not a failure yet and does not fire the carry.
- The release did not complete publicly: the repo has no GitHub release on the tag
  (`latest === null`, or `latest.tag !== from`). A published release — the board's own,
  the post-release step after a good publish, or the operator publishing by hand — ends
  the fix-forward need.
- The newest failed card's `releaseNotes` (newest by `createdAt`) is the carried text;
  when every failed card's notes are empty or null, nothing carries.

## Route wiring (src/app.ts)

`planFromRepo` passes a `carryNotes` callback that reads the store's tasks and the
repo's latest GitHub release through the same `latestReleaseOf` seam the GET route
already uses for the semver gate. The release-summary route plans through `planFromRepo`
instead of repeating the resolve-plus-plan block, so the dialog's summary consolidates
the carried notes with the window cards' ready reports.

The card-creation guards keep the normal rule: `releaseBlocked` still refuses while a
failed release card is parked ("A release is already in progress." — one release lane at
a time; the stalled-release warning already tells the operator to cancel the card and
create the release again). After the cancel, the carry finds the cancelled card's notes
and the patch plans. No change to `blockingReview`, to prompts wording, or to any
project release script.

## Acceptance checks

- A tag whose release card failed, followed by only a `ci:` commit, plans the patch
  version with the failed release's notes and no "Nothing to release" (route-level test
  over a real repo and store; fails before the fix).
- A tag whose release card is done and only `ci:` commits follow still answers
  "Nothing to release".
- A failed card plus a GitHub release already on the tag (published by hand) still
  answers "Nothing to release".
- `planRelease` without `carryNotes` behaves byte-for-byte as before.

## Alternatives considered

- A tag-specific `gh api repos/<repo>/releases/tags/<tag>` probe for the "no GitHub
  release" check. Rejected: new gh plumbing in hosted and token modes, when the board
  already reads `releases/latest` for this same dialog's semver gate. Known limit: a
  release on the tag that exists while a newer release is "latest" reads as missing.
  The operator sees the planned notes before approving, so a wrong carry is visible.
- Relaxing `blockingReview` so a parked failed release card does not block. Rejected:
  out of scope; the one-release-lane rule protects every release, and the cancel-then-
  re-create flow is the board's documented recovery.
- Carrying the tag annotation message when no release card exists. Rejected: a tag with
  no card carries no failed release notes; nothing user-visible to carry. The normal
  rule stands there.

## Risks

- `latestReleaseOf` is a cached probe (15 min TTL): a release published moments ago may
  read as missing until the cache turns over. The dialog shows the notes before
  approval, and a duplicate patch release is recoverable by cancelling its card.
- The carried notes can duplicate onto a second release if the operator releases twice.
  The card's own release history on the board shows both; no guard added beyond the
  GitHub-release check.
