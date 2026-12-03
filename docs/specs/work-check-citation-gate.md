# Work-check citation gate (OTTR-1415)

## Problem

OTTR-1408 parked four times on one blocker — "src/turn.ts:3909 checks a target
without a fetch" — that cites code the judged head does not contain. Four fix
approaches left the finding byte-identical; the operator had to override with
Merge anyway. The check therefore judged something other than the branch head:
it re-raised stored evidence instead of re-reading the tree.

## Where the check's inputs come from

All paths live in `src/turn.ts` (`workCheckInput`, `attemptWorkCheck`) and
`src/scheduler.ts` (`demoteUnquoted`, `workCheckAccountingError`).

- **Diff**: `ops.diffText(worktree, checkBase, "HEAD")` builds the prompt's diff
  at check-input time; a re-check after new commits reads only
  `workCheckHead..HEAD`. The diff itself is fresh.
- **Quote grounding**: `demoteUnquoted` keeps only blockers whose quote appears
  verbatim in that diff, in the ready report, or in the transcript text.
- **Line citations**: never checked. The finding text is free-form, so a stale
  "file.ts:NN" in it never invalidates a blocker.
- **Earlier blockers**: the prompt re-lists every open blocker with its stored
  quote. A verdict re-raises them three ways: a re-quote in "blockers", a
  "stillOpen" entry (its quote is never grounded against anything), or silence
  (`keepUnaccountedOpen` keeps the stored quote). The transcript embeds the
  board's send-back texts, and those carry the stored quotes — so an echoed
  stored quote passes `demoteUnquoted` while the code it quotes exists only in
  an older commit.

## Which input went stale (proven by test)

The stored earlier-blocker record, never the fresh diff: the finding stayed
byte-identical across four rounds while the head moved, which only carried or
re-echoed stored text does. `turn.test.ts` proves it: an echoed `stillOpen`
quote that the head does not contain kept the card parked before the fix
(fail-before-fix test), and `staleCitedBlockers` marks a quote that exists only
in an older commit stale (unit test).

## Change

1. **One head** (turn.ts): the sha resolved at check-prepare flows into the
   prompt (`branch <base>..<head>`), both `diffText` calls, the citation gate,
   and the `workCheckHead` stamp. No call re-reads a relative `HEAD`.
2. **Citation gate** (scheduler.ts, pure): before a verdict applies, every
   prospective open blocker (carried and raised) must hold at the head:
   - a blocker with no `file.ext:NN` citation passes;
   - a citation whose file the head does not contain marks it stale;
   - a citation whose line is beyond the file's end marks it stale;
   - a citation whose file does not hold the quoted code (verbatim, or with
     per-line diff markers stripped) marks it stale.
   The reader is `ops.showFile(worktree, head, path)` — `git show
   <head>:<path>`; paths that leave the tree read as missing.
3. **One fresh-citation retry** (turn.ts `workCheckAttempts`): stale blockers
   send the verdict back to the **check** once — never to the work agent — with
   the board validator message naming each failed citation. The retry rides the
   existing `workCheckFormatRetryFeedback` template; it consumes none of the
   format-retry budget.
4. **Retry spent**: still-stale blockers drop. A carried blocker gets
   `status: "stale"` plus the failure facts on the run that raised it; a raised
   blocker becomes a run note. The card proceeds without parking (gate
   assumption recorded in the task text); any remaining blockers still send
   back normally, and an all-clear verdict proceeds to merging.
5. **Parsing** (types.ts, store.ts): `WorkCheckBlocker.status` gains `"stale"`;
   `parseWorkCheckBlocker` accepts it, so a DB round-trip cannot resurrect a
   stale blocker as open.

## Proposed check-prompt wording (pending operator approval)

Out of scope per the task text: no new wording lands in `src/prompts.ts`. The
retry feedback reuses the existing template; its board-generated message lives
in `scheduler.ts` beside the other validator messages
(`staleCitationMessage`):

> the check cited code that head `<sha>` does not contain:
> - `<finding>`  
>   `<path>:<line> does not exist at the head`  
>   `...`
>
> For every named blocker, return it with a fresh verbatim quote and a
> file:line that exists at head `<sha>` and holds the quoted code, or drop the
> blocker.

The operator may bless or reword this later; until then
`src/prompts.ts` stays unchanged.

## Acceptance checks

- Fails before the fix: a check verdict whose blocker cites a line whose quoted
  code exists only in an older commit does not send the card back (before the
  fix it did).
- A blocker whose citation matches the head still counts as open (send-back
  unchanged).
- A retry that still cites stale code drops the blocker, marks the record
  stale, logs the drop, and proceeds without parking.
- A `stale` status survives the store round-trip.
- `bun run check` and the full `bun test` suite pass.

## Non-goals

- No change to the send-back cap.
- No new npm dependency.
- No wording change in `src/prompts.ts`.
- No gate on blockers that name no `file.ext:NN` citation.
- No re-gating of records already `fixed` or `overridden`.

## Risks

- A legitimate finding whose quote is report prose that the cited file does not
  contain costs one retry, then drops with the failure facts on the card log;
  the operator sees the drop.
- URL-shaped citations (`example.com/a.ts:12`) read as missing files, so they
  cost the same retry. Accepted: a fresh citation names real tree paths.
