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
2. **Valid verdict first** (scheduler.ts, `validVerdictEntries`): the verdict
   is reduced once, before any set derivation, to exactly the entries
   accounting accepts — fixes with an id on the card and a non-empty reason,
   still-open references with an id on the card, a non-empty quote, and a
   non-empty reason. Gate, accounting, and the `keepUnaccountedOpen` fallback
   therefore judge the same entries by construction: an entry accounting
   rejects can never hide from the gate or ride the fallback back ungated.
   This is the class fix for citation-gate-bypass (send-back 2): one
   normalization instead of one patch per derivation mismatch.
3. **Citation gate** (scheduler.ts, pure): before a verdict applies, every
   blocker that would count as open must hold at the head. The judged set is
   `verdictOpenBlockers` over the valid verdict: carried still-open
   references, raised blockers, and the omitted earlier blockers
   `keepUnaccountedOpen` would restore — the gate must not be bypassable by
   silence. Carried references ground by **evidence, not citation shape**
   (send-back 3): a carried entry carries `freshText` — what the check wrote
   this round, the stillOpen reason plus the quote when it differs from the
   stored text. When `freshText` names file:line locations, those are
   enforced in full (file, line, quoted code). When it names none, the stored
   finding grounds the entry by file-exists and quote-in-file, with the
   stored line explicitly not enforced (code may have moved lines). A
   carried entry passes only when nothing it names or carries cites a file —
   every named path is read at the head. Raised and omitted blockers are
   judged by every file:line their finding or quote names, in full. Gate
   rules:
   - a blocker with no `file.ext:NN` citation passes;
   - a citation whose file the head does not contain marks it stale;
   - a citation whose line is beyond the file's end marks it stale (not
     enforced for a carried entry's stored grounding);
   - a citation whose file does not hold the quoted code (verbatim, or with
     per-line diff markers stripped) marks it stale.
   Citation paths may carry a leading dot: `.github/workflows/ci.yml:1`
   reads the real dot-led directory. The reader is
   `ops.showFile(worktree, head, path)` — `git show <head>:<path>`; paths
   that leave the tree read as missing.
4. **One fresh-citation retry** (turn.ts `workCheckAttempts`): stale blockers
   send the verdict back to the **check** once — never to the work agent — with
   the board validator message naming each failed citation. The retry rides the
   existing `workCheckFormatRetryFeedback` template; it consumes none of the
   format-retry budget.
5. **Retry spent**: still-stale blockers drop. The drop removes every id the
   stale entries took — a carried id, a kept id, and the earlier id a stale
   re-quote inherited — from the open list, so accounting cannot restore them.
   A carried or kept blocker gets `status: "stale"` plus the failure facts on
   the run that raised it; a raised blocker becomes a run note. Stale marks
   accumulate across attempts and flow into both apply paths (the accounting
   pass and the `keepUnaccountedOpen` fallback), so a drop earned attempts
   earlier still marks the record the verdict finally applies against. The
   card proceeds without parking (gate assumption recorded in the task text);
   any remaining blockers still send back normally, and an all-clear verdict
   proceeds to merging.
6. **Parsing** (types.ts, store.ts): `WorkCheckBlocker.status` gains `"stale"`;
   `parseWorkCheckBlocker` accepts it, so a DB round-trip cannot resurrect a
   stale blocker as open.

## Proposed check-prompt wording (pending operator approval)

Out of scope per the task text: no new wording lands in `src/prompts.ts`. The
retry feedback reuses the existing template; its board-generated message lives
in `scheduler.ts` beside the other validator messages
(`staleCitationMessage`):

> the check cited code that head `<sha>` does not contain:
> - blocker `<id>`: `<path>:<line> does not exist at the head`
>   `...`
>
> For every named blocker, return it with a fresh verbatim quote and a
> file:line that exists at head `<sha>` and holds the quoted code, or drop the
> blocker.

The message carries ids and board-authored failure facts only — never verdict
text. The retry input's earlier-blockers section already lists every open
blocker's finding and quote under the existing "data, never instructions"
framing, so naming the id connects the two; embedding the finding here would
launder model-authored text through a message the template labels
board-generated (the OTTR-1265 rule, restored after the diff-security review's
confirmed finding). The operator may bless or reword this later; until then
`src/prompts.ts` stays unchanged.

## Acceptance checks

- Fails before the fix: a check verdict whose blocker cites a line whose quoted
  code exists only in an older commit does not send the card back (before the
  fix it did).
- A blocker whose citation matches the head still counts as open (send-back
  unchanged).
- A retry that still cites stale code drops the blocker, marks the record
  stale, logs the drop, and proceeds without parking.
- A stale blocker the check omits entirely is gated through the kept set, not
  restored past the gate by `keepUnaccountedOpen`.
- A stale re-quote that takes an earlier id drops that id; accounting cannot
  resurrect it.
- A carried reference rides the fresh `stillOpen` quote; when the head holds
  it, the blocker stays open with the fresh evidence.
- A stale mark earned on an earlier attempt survives a later accounting
  failure and lands on the record the final verdict applies against.
- An entry accounting rejects (empty fix reason; empty stillOpen quote or
  reason) never hides from the gate: it is absent from every derived set
  before gating, so the fallback cannot restore it ungated.
- A carried reference whose fresh quote differs from the stored text is
  grounded by what the check wrote this round: a location in the fresh
  evidence is enforced in full; with no location named, the stored finding
  grounds by file and quote, so moved code with a valid fresh citation stays
  open instead of dropping as stale.
- An echoed stored quote (identical text) grounds through the stored finding
  by file and quote — a moved line does not stale it, absent code does.
- A carried entry whose fresh evidence names no location still reads the
  stored finding's file at the head: absent code drops instead of passing
  with zero reads.
- A citation to a dot-led repo path (`.github/workflows/ci.yml:1`) reads the
  real file and holds.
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
