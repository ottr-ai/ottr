# Weekly batch cards for retro rule proposals

Card: OTTR-1368. Extends `docs/specs/retro-auto-start.md`.

## Problem

A retro files one proposal card for each finding. Most findings add one sentence to a `projects/<name>/AGENTS.md` file in the data repo (agent-data). On 2026-11-29, 25 of 86 open cards were such agent-data cards (AGEN-148 to AGEN-197). They rebased against each other on the same file, each one needed its own gate runs and Accept, and one card (AGEN-181) moved a clause that another change (ac94567) had replaced with the opposite rule.

## Behavior

### Which proposals go into a batch

A retro proposal goes into a batch when its `propose_task` call names the data-repo project as its `project`. The data-repo project is the project named `agent-data` (`SYNC_GATE_PROJECT` in `src/syncGate.ts`). A retro sends a change to a rules, skill or AGENTS.md source to that project by name (`fileRetroProposal` in `src/turn.ts`, OTTR-787), so the named project is the signal.

A proposal that omits `project` is a code proposal of the retro's own project. This is also true for a retro of a card in the data-repo project: that proposal files as a single card, and only a call that names `agent-data` joins a batch.

All other retro proposals (code proposals) do not change. They file as single cards, as `docs/specs/retro-auto-start.md` says.

### The batch key

One batch card exists for each pair of:

- the source project: the project of the retro card that filed the proposal (`st.store.name`), and
- the ISO week of the filing time, in UTC (Monday to Sunday), written as `YYYY-Www`, for example `2026-W48`.

The batch card lives in the data-repo project. A retro of a card in the data-repo project uses `agent-data` as its source project.

### Open batch card

A batch card is open when all of these are true:

- `retroBatch` is set, with the same source project and week,
- `cancelledAt` is null,
- `state` is `needs_you` with a retro proposal reason (`isRetroProposalReason`),
- the card has no turns.

When the operator accepts, edits and starts, or cancels the batch card, the card is not open any more. The next rule proposal of the same project and week then opens a new batch card (gate assumption, 2026-11-29).

### Filing

In one transaction on the data-repo store:

1. Find the open batch card for the key.
2. If one exists, append the entry to it:
   - Add the entry to `retroBatch.entries`.
   - Append the entry block to the current prompt text. The board appends and does not rebuild the prompt, so an operator edit of the held card stays.
   - Change no other field.
3. If none exists, create a new batch card:
   - The prompt is the batch header plus the first entry block.
   - `state: "needs_you"`, `needsReason: proposedReason(<retro parent or retro>)`, as for a held proposal.
   - `followUpOf`: the first retro, `followUpOfProject` as for a single proposal, `promptAuthor: "board"`.
   - `model`: the recorded proposal's model (the retro's last valid call).
   - `proposalSummary: null`. A batch has no single summary. Each entry keeps its proposal prompt, its decision and its handoff file. The five summary fields of an entry are not kept. The decision panel shows the first paragraph of the prompt.
   - The cap of 3 open proposals applies only here. When the cap is full, the proposal is dropped with today's log line.

A batch card always waits for Accept, also when the project has `retroAutoStart` on: the operator accepts the batch once. An entry with a `decision` puts the decision text in its entry block. The batch work turn reads it there.

Each entry writes its handoff file under the data-repo store: `handoffs/<batch id>.md` for entry 1, `handoffs/<batch id>-<n>.md` for entry n. A failed handoff write logs `! handoff write failed: …` and keeps the entry. The entry block then has no handoff line.

Log lines on the retro card:

- New batch: `- filed proposal <id> in project agent-data (held for approval, batch <project> <week>)`.
- Append: `retro: proposal added to batch <id> in project agent-data (entry <n>)`.

### Stored state

A new nullable task column `retro_batch` (TEXT, JSON) holds `Task.retroBatch`:

```ts
interface RetroBatch {
	project: string; // source project
	week: string; // "2026-W48"
	entries: { source: string; sourceProject: string }[]; // retro card ids, in filing order
}
```

Null on every other card. The board finds the open batch by this column, never by parsing prompt text. The change ships both migration paths: a SQLite `addColumn` in `ProjectStore.open` and a numbered PostgreSQL step. The schema parity test covers the column.

### Size check in the batch turn

The line limit for `projects/<name>/AGENTS.md` is 200 lines (gate assumption, 2026-11-29). The constant is `RULES_FILE_LINE_LIMIT`.

The settle of a batch card's work turn runs the size check. It runs when all of these are true:

- The task has `retroBatch` set and the turn is a work turn.
- The settle has no other park reason and the turn was not steered.

The check reads the card's changed files (`ops.changedFiles`). For each changed path that matches `projects/<name>/AGENTS.md`, it counts the lines of the file in the worktree. A file above the limit fails the check. A deleted file passes. When `ops.changedFiles` fails, the check passes, as the UI-shot check does.

When a changed rules file cannot be read (a symlink, not a regular file, or above the read cap), the board logs the marker with the error and parks the card at `needs_you` with the reason `AGENTS.md size check could not read a changed file: <error>. Reply to resume the session, or cancel the card.` This reason is board text in `src/turn.ts`. It is not agent prompt text.

- First fail: the board resumes the session with the size reprompt (state `queued`, `pendingBy: "supervisor"`), and logs the marker `! AGENTS.md size check failed`.
- Second fail (the marker is in the task log): the card parks at `needs_you` with the size park reason.

The prompt tells the agent to condense before it adds. The check makes sure that the result holds.

## Drafted wording (hard stop 3: needs operator approval)

New functions in `src/prompts.ts`. No existing wording changes.

`retroBatchPrompt(project, week)` — the batch header:

> Apply the retro rule proposals for project {project}, week {week}.
>
> Each entry below is one retro proposal for a rules, skill or AGENTS.md source in this repo, with its source card and its evidence. Do these steps:
> - Apply the entries in one commit series on this card's branch.
> - Drop an entry that contradicts another entry. Drop an entry that a newer rule in the repo already covers. Keep the newer rule.
> - Before you add text to a projects/<name>/AGENTS.md file, count its lines. When the file has more than 200 lines, condense it to 200 lines or fewer first, then add. At the end, the file must have 200 lines or fewer.
> - In the report details, list each dropped entry with its number and the reason.

`retroBatchEntry(n, entry)` — one entry block:

> ## Entry {n}: from {sourceProject} card {retroId} ("{retro title}")
>
> {proposal prompt}
>
> Decision to make before you apply it: {decision}   ← only when the proposal has a decision
>
> Evidence: read the handoff file first: @{handoffPath}   ← only when the handoff write succeeded

`rulesSizeReprompt(files)` — the first-fail resume:

> Your last turn left these files above the limit of 200 lines: {path (N lines), …}. Condense each file to 200 lines or fewer, commit, and call report_outcome again. Keep each rule that an entry of this batch added, unless a newer rule covers it.

`rulesSizeParkReason(files)` — the second-fail park:

> AGENTS.md size check: {path (N lines), …} still above 200 lines after the automatic resume. Reply to resume the session and have it condense the files, or cancel the card.

## Acceptance checks

- Sequence test with the real store: three retros of project `p` in one week file rule proposals. The data-repo store holds one batch card with three entries, in order, and each entry's text is in the prompt.
- A fourth rule proposal of `p` in the next week opens a second batch card.
- A code proposal (target is the retro's own project) in the same week stays its own card.
- A retro of an agent-data card whose proposal omits `project` files a single card. The same retro with `project: "agent-data"` joins a batch.
- When the batch card is accepted (queued), the next rule proposal of the same week opens a new batch card.
- With `retroAutoStart` on, the batch card is still held.
- Size check: a batch turn that leaves a changed `projects/x/AGENTS.md` with 201 lines resumes with the reprompt; the second fail parks. 200 lines settles. A non-batch card with the same file does not run the check.
- Migration: an old database without `retro_batch` opens and reads `retroBatch` as null, on SQLite and on PostgreSQL.

## Non-goals

- The content of existing rules.
- Code proposals, fork proposals and inbox sweep proposals.
- A UI change. The batch card shows as a normal proposal.
- A setting for the line limit or the week boundary.

## Alternatives considered

- Parse the batch key from the prompt text. Rejected: the prompt quotes agent output, so a quoted marker could forge the key (AGENTS.md, tracked state rule).
- Keep the key in `proposal_summary`. Rejected: that JSON is the decision panel summary, and the batch has no single summary.
- One batch per week for all projects. Rejected: the card asks for one batch per project and week, and each project has its own AGENTS.md file.
- Only a prompt sentence for the size limit. Rejected: no test can check that an agent obeys a sentence, so the settle checks the result.

## Risks

- A batch card waits for one Accept. Rule proposals stop at that card until the operator accepts it. This is the goal: the operator gives one review per project and week, not one per finding.
- A cancelled batch card declines all of its entries.
- The size check counts lines only in changed AGENTS.md files. A file above the limit that the batch does not touch stays above the limit.
