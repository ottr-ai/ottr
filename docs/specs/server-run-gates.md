# Server-run gates: a card never needs an operator to run a gate

Status: proposed (OTTR-1362). Extends docs/specs/agent-data-sync-gate.md.

## Problem

OTTR-1267 added the `sync_gate` tool. On 2026-11-29 the operator still ran
gates by hand for 13 agent-data cards (AGEN-156, 168, 170, 174, 178, 180,
181, 183, 185, 186, 190, 191, 192), after earlier batches of 8, 14 and 22
cards. Those cards asked for checks that the tool did not run:

- `sync-projects.mjs` for one project, with the source and installed sha256
  pair.
- The agent-data-sync step of ottr's `bun run check`
  (`scripts/agent-data-sync.ts`).
- A run on a rebased head.
- A run against `main` after an ff-merge.

Several cards were retro proposals whose acceptance text names
`/workspace/alate` or `/workspace/ottr`. The agent-data uid cannot read
those checkouts by design (OTTR-994), so the card could never pass without
the operator.

## Measurement

The per-card reasons come from the 13 card logs. Those logs are in the
agent-data project's task data, and the ottr turn uid cannot read them
(OTTR-994: `/workspace/agent-data` is mode 700 for the agent-data uid, and
the board token opens only POST routes). The OTTR-1362 work turn therefore
filed the measurement as agent-data card AGEN-199: that card reads its own
project's logs, writes the table below, and files the ottr card that puts
the table in this section.

| Card | What the acceptance asked | Why `sync_gate` did not close it | Gate that answers it |
|---|---|---|---|
| (13 rows: written by the measurement card) | | | |

Classes known from the retro facts before the per-card read:

| Class | Why the OTTR-1267 tool did not close it | Gate that answers it |
|---|---|---|
| sync-projects pair for one project | the tool runs `sync.mjs` only and hashes only changed or named files | `sync-projects` |
| agent-data-sync step of ottr's check | not covered: the tool never reads `/workspace/ottr/AGENTS.md` | `agent-data-sync` |
| run on a rebased head | the tool runs on the card's HEAD; the merge turn's HEAD is the rebased head, so the merge turn calls the same gate | any gate, `ref: "head"` in the merge turn |
| run against `main` after the ff-merge | not covered: the tool reads only the card's HEAD, and the server's fast-forward runs after the merge turn ends | the post-merge check (section "Post-merge check") |
| acceptance names `/workspace/alate` or `/workspace/ottr` | not a tool gap: the check is outside the card's reach, and nothing refused the card when it was filed | refused at filing (section "Acceptance reach") |

## Behavior

### Gate list

The tool `sync_gate` (extension/tracker.ts) gets three optional
parameters. The board route `POST /api/projects/:project/sync-gate` keeps
all OTTR-1267 auth and eligibility checks (boot token, run token bound to
the calling run's own agent-data card, task kind `work`, worktree exists).

- `gate`: `"sync"` (default, the OTTR-1267 install gate),
  `"sync-projects"`, or `"agent-data-sync"`.
- `ref`: `"head"` (default) or `"main"`. `head` is the card worktree's
  committed HEAD; in a merge turn that is the rebased head. `main` is
  `refs/heads/main` of the agent-data repo (the worktree shares the object
  store and refs with the main checkout). In a turn, `main` is the main
  before this card's merge: the server fast-forwards main only after the
  merge turn reports integrated. The `sync` gate accepts only `head`: the
  route answers 400 for `ref: "main"`.
- `project`: required for `sync-projects`, refused (400) for the other
  gates. It must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`.

With `ref: "head"`, every gate keeps the clean-worktree guard: the
evidence must describe a commit. With `ref: "main"`, the gate reads no
worktree state, so no guard applies.

#### `sync-projects`

The source and installed sha256 pair for every file of one project.

1. Resolve the ref to a commit sha (`git rev-parse HEAD` or
   `git rev-parse refs/heads/main` in the worktree, pinned git env).
2. Extract `git archive <sha>` into a fresh 0700 temp dir (the OTTR-1267
   snapshot step).
3. For each file below `projects/<project>/` in the snapshot, hash the
   source and the installed twin (`<workspace>/<project>/<rest>`, the
   OTTR-1267 install contract).
4. Record. `code` is 0 when every file matches and 1 otherwise. `output`
   holds one line per file, `<status> <path> source=<sha256>
   installed=<sha256|missing>`, where `<status>` is `match`, `differ` or
   `missing`, and a last line `sync-projects <project> at <ref> <sha>:
   <n> files, <m> differ`. `files` holds the per-file pairs.

The gate writes nothing outside its temp dir: no live copy changes. When
`projects/<project>/` holds no file at the sha, the record is an error
record (`code: null`, `error: "no files under projects/<project>/ at
<ref> <sha>"`).

The gates never follow a symlink in the commit. When `projects` or
`projects/<project>` is a symlink at the sha, the record is an error
record that names the link. The walk skips linked files and linked
directories below the project directory. A requested source path through
a link hashes as null. Thus the record never shows bytes from outside the
commit as committed source.

#### `agent-data-sync`

The check that ottr's `bun run check` runs (`scripts/agent-data-sync.ts`),
with the source bytes taken from the ref instead of the live checkout.

- Branch: `git branch --show-current` in the agent-data main checkout (the
  registered project path). The step fails when it is not `main`.
- Source: `projects/ottr/AGENTS.md` at the ref sha (`git show
  <sha>:projects/ottr/AGENTS.md`).
- Machine copy: `AGENTS.md` in the registered ottr project's main checkout.
- The problem lines and the ok line are the script's own lines: the script
  and the gate call one shared function (`src/agentDataSync.ts`). `code`
  is 0 with the ok line, 1 with the problems. `files` holds one pair:
  `projects/ottr/AGENTS.md`, source sha256, machine-copy sha256, match.
- The ottr project must be registered; else an error record.

The gate only reads. It changes no live copy.

### Record

`SyncGateRun` gains three optional fields: `gate` (absent means `sync`,
so old records parse unchanged), `ref`, and `project` (the
`sync-projects` target). The record lands in the task's `syncGateLog`
before the route answers, as in OTTR-1267. The log is a JSON column, so
the change needs no schema migration. All gates of one project serialize
on the OTTR-1267 per-project chain, so a read gate never sees a half
install.

### Post-merge check

The server fast-forwards agent-data main after the merge turn reports
`integrated` (src/prompts.ts mergePrompt, src/turn.ts serverPush). No turn
runs after that point, so the board runs the check itself.

1. Before the settle's first server push, it reads the diff base
   (`before`) once: origin's tip as the board last recorded it
   (`refs/remotes/origin/<branch>`), else the local target tip. The
   automatic rebase rewrites the local target before its retry push, and
   a queued rebase turn rewrites it before the settle. A base read after
   that would equal the merged tip, so the settle keeps the first read.
2. When the push succeeds and the fast-forward recorded the merged tip
   (`mainTip`), the settle calls `runPostMergeGates` (src/syncGate.ts).
   The automatic rebase retry push does the same.
3. The check lists the files that `before..tip` changed. It runs
   `sync-projects` with `ref: "main"` for each project below `projects/`
   that changed, and `agent-data-sync` when `projects/ottr/AGENTS.md`
   changed. Each gate reads the pinned merged tip (`at`), not the live
   ref, so a later move of main cannot change the record.
4. Each record goes into the card's `syncGateLog`. The card log gets one
   line for each record: `- post-merge gate <gate> [<project>] at main
   <sha>: exit 0`, or a line that starts with `!` for a non-zero exit or
   an error.
5. Main is already pushed, so a failed gate does not park the card. The
   record and the log line are the evidence. When the check cannot list
   the changed files, it records an error run, never an empty pass.

Only the agent-data project runs the check. A merge that changes no
project file logs `- post-merge gates: the merge changed no project
file`.

### Acceptance reach

A card's turn must be able to run every check its acceptance names. The
board refuses a prompt whose acceptance section names a path under another
project's checkout or task data dir. No wording on the line covers such a
path: an agent-data card cites the stored `sync_gate` record instead, for
example `the sync_gate gate "sync-projects" project "ottr" record shows
code 0`.

- Acceptance section: the OTTR-850 grammar (`#`-`###### Acceptance`
  heading or a bold `**Acceptance**` line, up to the next heading). One
  shared module (`src/acceptanceReach.ts`) holds the grammar; the
  extension's `hasAcceptanceSection` uses it.
- Foreign roots: for the target project `T` (the project the card lands
  in), every other registered project's checkout path and its task data
  dir (`store.tasksDir`).
- A path is an absolute path token on an acceptance line. The check
  resolves `.` and `..` before it compares, so
  `/workspace/agent-data/../ottr/AGENTS.md` counts as a path in the ottr
  checkout. A path is foreign when it equals a foreign root or starts
  with that root plus `/`.
- Every foreign path refuses, whatever else the line names.
- The refusal text gives the fix:
  - On an agent-data card, for a path that a gate reads, it names the
    gate record to cite without the path:
    - the `alate` checkout root or `sync.mjs` in it: gate `sync`;
    - `AGENTS.md` at the `ottr` checkout root: gate `agent-data-sync`;
    - another file below another project's checkout: gate
      `sync-projects` with project `<P>`.
  - For every other foreign path (a checkout root, an alate file other
    than `sync.mjs`, a task data dir, or any foreign path on a card whose
    target is not `agent-data`): no gate covers it; file that check as a
    card in project `<P>` with `create_task`.
- Paths that apply the refusal:
  - `POST /api/projects/:project/tasks` (create_task and the New task
    form): HTTP 400 with the refusal text. The extension shows it to the
    agent, which fixes the prompt in the same turn.
  - Retro `propose_task`: the extension refuses the call with the text, so
    the retro fixes the proposal before its run ends. The retro run env
    carries the roots in `OTTR_PROJECT_ROOTS` (JSON: `[{project, roots}]`,
    `roots[0]` the checkout, later roots the task data dir) next to
    `OTTR_PROJECTS`. A retro run has no `OTTR_PROJECT`, so the env also
    carries `OTTR_RETRO_PROJECT`, the project of the retro card. A
    proposal without a `project` files in that project, and the extension
    checks it against that project. `fileRetroProposal` (src/turn.ts)
    applies the same check to every proposal as a backstop and drops a
    refused proposal with a log line.

### Moved to OTTR-1386

The operator moved one part to card OTTR-1386 on 2026-11-30, after five
pre-merge send-backs that did not converge (blockers per check: 1, 2, 1,
2, 3):

- The coverage exemption: a foreign path passed when the same acceptance
  line named the gate that reads it.

All five attempts shared one premise: the words on an acceptance line can
prove that the line's check is only what a gate records. The blockers
disproved it. One line can name a gate and also run another command on
the same path, for example `Run sync_gate gate "sync-projects" project
"ottr" and bun test --timeout=20000 in /workspace/ottr/src`. OTTR-1386
holds the blocker texts and decides if a structured form, not free text,
is needed.

## Prompt wording (approved by the operator on 2026-11-30)

AGENTS.md hard stop 3: no wording change in src/prompts.ts without the
operator's approval. The operator approved this text. `SYNC_GATE_RULE` in
src/prompts.ts holds it, and the work prompt and the merge prompt add it
only when the project is `agent-data`:

> Checks outside this card's reach run on the board, never by the
> operator: call sync_gate. gate "sync" installs this card's HEAD with
> alate's sync.mjs; gate "sync-projects" with project "<name>" records the
> source and installed sha256 pair for each file of that project; gate
> "agent-data-sync" runs the agent-data-sync step of ottr's check. Pass ref
> "main" to check main instead of this card's HEAD. Cite the stored record
> in report_outcome. Do not ask the operator to run a gate.

## Alternatives considered

- Run alate's `sync-projects.mjs` in the snapshot: rejected. The script
  copies the installed bytes into the data dir, so a hash pair after the
  run is equal by construction and proves nothing. Its CLI also lives in
  the mode-700 alate checkout, which this repo can neither read nor test.
- A separate gate for the rebased head: rejected. The merge turn's HEAD
  already is the rebased head, so `ref: "head"` covers it.
- `ref: "main"` in the merge turn for the run after the ff-merge:
  rejected. The fast-forward runs after the turn ends, so the turn reads
  the old main. The board runs the post-merge check instead.
- Read access for the agent-data uid to the alate or ottr checkout:
  rejected (out of scope; it weakens OTTR-994).
- Let an agent-data acceptance line name a foreign path when it also
  names the gate that reads it: moved to OTTR-1386 (section "Moved to
  OTTR-1386"). Free text cannot prove coverage.

## Risks

- An agent-data card that wants a check on another project's file must
  cite the gate record, not the path. This is stricter than the earlier
  design. OTTR-1386 decides if a structured exemption is needed.
- Relative paths (`../alate`) and `~` paths are not detected. The retro
  cases named absolute paths.
- The refusal also applies to the operator's New task form. The operator
  rephrases the acceptance or files the check in the owning project.

## Non-goals

- No read access for a turn uid to another project's checkout.
- No new npm dependency and no schema change.
- No other src/prompts.ts wording change.

## Acceptance checks

- For each gate (`sync-projects`, `agent-data-sync`, each with `ref`
  `head` and `main`), a test runs the gate through the real route with a
  fixture repo and checks the exact recorded fields.
- A test files a retro proposal with `/workspace/alate` in its acceptance
  text and gets the refusal. A test files a card through the tasks route
  with a foreign path and gets HTTP 400 with the gate name.
- Replay: for each of the 13 cards, the gate that answers its question
  (the measurement table).
- `bun run check` and `bun test` pass.
