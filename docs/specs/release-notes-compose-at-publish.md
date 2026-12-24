# Compose the release notes once from the final range

Velvarr v0.47.0 (VELV-405) was published with "Bug fixes" three times and "Other changes" twice. Each delta round appended late-commit sections to the stored notes (`lateNotes` in `settledDelta`), and the publish appended one more time. The notes also held internal items (test, docs, prettier, refactor) and a bullet that a later commit superseded. The operator rewrote the GitHub release body by hand.

## Behavior

### The composer (`src/release.ts`)

- `computeRelease` stays the one composer. Internal commit types get no bullet: `test`, `docs`, `chore`, `style`, `refactor`, `ci`, `build`. `refactor` leaves the `LISTED` set. A breaking commit of an internal type keeps its bullet, as before.
- `composeRangeNotes({ mainPath, sha, version, nonProductPaths })` composes the notes of the full range since the previous release: `from` is the highest `vX.Y.Z` tag merged into `sha`, the tag `version` excluded (a publish retry finds its own tag already there). It reads the range with `collectCommits` and composes with `computeRelease`, so `Supersedes:`/`Reverts:`/`Fixes:` drops apply over the full range. It returns `{ notes, releasable }`, or `null` when no previous tag exists (the first release keeps "First release.") or git fails.
- `releaseNotesFor({ mainPath, reviewed, sha, version, notes, marked, rangeReviewed, nonProductPaths })` decides the notes for the range up to `sha`. `notes` are the stored notes, which cover the range up to `reviewed`. `marked` are the late commits `reviewed..sha`. `rangeReviewed` is true only for the settled delta round: the round reviewed the whole `reviewed..sha` range, so no commit in it takes the mark, whether the round filed findings or ran clean.
  - The stored notes are the board's own composition when `composeRangeNotes(reviewed)` is releasable and its notes equal the stored notes (both trimmed). When `composeRangeNotes(sha)` is also releasable, the answer is its notes with the ` (not reviewed)` mark after the bullet of every marked commit whose `reviewed` is false, `diff: null`. The mark matches the composer's own bullet text, so a commit the composer gives no bullet (an internal type, non-product paths) takes no mark. A full range that is not releasable (a failed `git log`, or a late revert that cancels every commit) takes the kept-notes path below, so the publish never sends empty notes.
  - In every other case (an operator edit in the Create release dialog or the drawer, an accepted model summary, fix-forward carried notes, the first release, a changed `nonProductPaths` setting), the stored notes stay: the answer is `lateNotes(notes, marked)`. When `composeRangeNotes(sha)` is releasable and its notes differ from that answer, `diff` holds a line diff: `- <line>` for each line only in the kept notes, `+ <line>` for each line only in the marked composed notes. Otherwise `diff` is `null`.
- `lateNotes` (the kept-notes path) merges each late section into the same-name section of the notes when one exists, and appends it otherwise. It uses the composer's section names (`## New features`, `## Bug fixes`, `## Changes`) and skips internal types unless breaking. Late bullets keep the raw subject and the ` (not reviewed)` mark.

### The callers (`src/turn.ts`)

- `settledDelta` writes `releaseNotesFor({ reviewed: base before the move, sha: deltaReviewHead, ... })` with `rangeReviewed: true` instead of `lateNotes(...)`. A non-null diff goes to the card log.
- `publishRelease` (the tagged path) takes `nonProductPaths` and an optional `log`, and publishes `releaseNotesFor({ reviewed, sha, ... }).notes`. A non-null diff goes to `log` with the line `release notes keep the stored text; the composed notes of the full range differ:` before the diff lines. `publishTaggedRelease` passes the project's `nonProductPaths` and the card log.
- The release-command path keeps its contract: it passes the stored (or settled) notes file unchanged. After this change those notes are the clean composition for an unedited card.

## Boundaries and error cases

- No schema change: "edited" is derived. The stored notes of an unedited card always equal the composition of `from..base`: creation stores `plan.notes` with `base = plan.sha`, and each settle writes the composition of `from..newBase` while it moves the base to the same head.
- A card created before this change with delta rounds already appended reads as edited and keeps today's append behavior, now without duplicate sections.
- A `git` failure in `composeRangeNotes` falls back to the kept-notes path. The publish never fails only because the composition failed.
- A stored answer that carries a ` (not reviewed)` mark reads as an edit at the next settle or publish, so the mark stays: the settled and published ranges never lose a mark a previous range wrote.
- The project has no release-notes rules setting today. `nonProductPaths` is the existing project rule, and the composer applies it. This change adds no new setting.

## Acceptance

- `src/release.test.ts`, written first, fails on origin/main: a real git range after tag `v1.0.0` with two delta rounds (each settled with `releaseNotesFor`), internal commits (`test`, `docs`, `chore`, `refactor`, `style`, `ci`, `build`) and a `Supersedes:` commit, then a publish with late commits. The published notes (fake `gh`) have one section per type, no internal bullet, and no superseded bullet.
- `src/release.test.ts`: edited stored notes are published with the late commits merged into the same-name sections, and the `log` receives the diff.
- `src/release.test.ts`: `lateNotes` merges into an existing same-name section and skips internal types.
- `src/release.test.ts`: an unedited card publishes the unreviewed late commits with the ` (not reviewed)` mark on the composed bullets, and a settled delta round stores the range it reviewed without the mark. Both fail on origin/main.
- `bun run check` and `bun test --timeout=20000` exit 0.

## Non-goals

- A new project setting for release-notes rules.
- A model call at publish.
- Changes to `src/prompts.ts`.
- Changes to the release-command contract.
