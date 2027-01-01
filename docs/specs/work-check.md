# Work check: a fresh check of the work result

Decided 2026-11-09 (OTTR-728). The work check is the second-model gate between a card's
`ready` report and the merge queue (`src/turn.ts`, `workCheckPrompt` in `src/prompts.ts`).

## Behavior

- Each check is one new model session with zero context (never `--resume`), `read,grep,glob`
  only, in the card's worktree. Its input is the work result of the card.
- The check run carries no GitHub credentials: it starts without the board's `GH_TOKEN` and
  `GITHUB_TOKEN` (`stripGithubToken`, OTTR-988). The check reads the worktree and the run log
  and needs no GitHub access.
- A ready report at stage `merging` starts a check run when at least one holds:
  - no completed check has seen this head (`workCheckHead` differs from HEAD or is null), or
  - open blockers exist (the last check sent the card back).
- No path resends stored blockers without a check run. A ready report after a send-back always
  gets a fresh check, even with no new commit and no new report text: the update may be new
  evidence (a run the transcript now shows) or a corrected claim, and only a fresh session
  judges it.
- A re-ready after a passing check at an unchanged head starts no check: the last check passed
  and nothing changed.

## Check inputs

The work result is the card's ready report (the `report_outcome` summary and details, else the
run's final message) plus the branch diff.

First check (no completed check yet):

- the card prompt,
- the ready report of the run being checked,
- the full branch diff (`base..HEAD`): the read merge-bases the card's target branch, so
  a rebase it pulled in stays out; only the branch's own work and uncommitted edits are in.
  A git fault on the read (null) fails the check: no check run starts, the card parks
  needs_you with an error run, and the user can re-run it. An empty diff (`""`, nothing
  changed) still checks: with no diff and no transcript, every quoted blocker demotes.
- the transcript path only as evidence to verify claims of runs (the `fabricated-actions`
  class). It is never a source of claims to judge.

Re-check (a completed check exists, `workCheckHead` is set):

- the same original result: the card prompt and the ready report the first completed check
  judged, stored on the task (`work_check_report`, captured once, never overwritten),
- the blockers the last check sent back (numbered, as today),
- the new ready report of the run being checked,
- the diff since the last checked head (`workCheckHead..HEAD`), empty when no commit was
  added, but only when that range is still the card's own work (OTTR-1637): `workCheckHead`
  is an ancestor of HEAD and the merge-base with the target branch is the one the check
  stamped it against. After a rebase, or a merge that pulled the moved target in, the
  range would hold other cards' commits, so the re-check runs on the full branch diff
  with its label. The full branch diff is still read once for quote grounding
  (`demoteUnquoted`), together with the uncapped since-diff (OTTR-1662): a line the
  branch added before the last check and deleted after it shows only in the since-diff,
  so a blocker quoting the deletion grounds there. A guard fault, or a since-read that
  fails while the full read works, also falls back to the full branch diff; the check
  parks only when the full branch diff fails. The prompt's diff copy (either range) is
  cut at 200,000 characters with a visible truncation line; the grounding text (the
  full branch diff plus the uncapped since-diff) still grounds every blocker quote.

The check judges the card's current state. The prompt labels the original report as historical:
a claim that the new report corrects or takes back is not a blocker.

## Quote grounding

A blocker must quote a verbatim part of the ready report or of the diff. `demoteUnquoted`
keeps only quotes that the diff, the ready report, or the transcript contains (the transcript
still grounds a `fabricated-actions` quote; on a re-check that shows a since-diff, the diff
text is the full branch diff plus the uncapped since-diff); anything else demotes to a note.
Severities
and classes are unchanged; the verdict JSON gains the blocker `consequence` field (below).

## Consequence of a blocker

Decided 2026-12-30 (OTTR-1688). Every blocker carries a `consequence`, exactly one value
from a fixed list. The field rides the verdict JSON, the stored `workCheckLog`, and every
card text that lists blockers:

- `security`: an attacker can use the flaw.
- `data-loss`: the code loses or corrupts data.
- `regression`: something that works on the target branch today breaks.
- `missing-behavior`: the card asks for it, and the branch does not do it in normal use.
- `small`: a weak test, a rare edge case, the wording or the proof of a claim, or more
  change than the card asks for.

- A blocker without a `consequence`, or with an unknown or padded one, counts as
  serious. The stored value stays verbatim: the board never trims or normalizes it, so
  `" small "` is not `"small"` and stops the merge. No format problem can let a real
  problem pass.
- The check prompt asks for the consequence and gives the list. It does not say which
  consequences stop the merge, so the model cannot sort findings into `small` to slip
  them past.
- A carried `stillOpen` reference keeps the stored consequence. A new or re-quoted
  blocker takes the consequence its verdict entry gives; the board never inherits a
  consequence the verdict did not state. The re-check prompt lists every earlier
  blocker's stored consequence, so the check can restate it.
- A re-quote claims an earlier blocker's id only when the two consequences agree (equal
  values, or one side has none). A `small` entry quoting an earlier serious finding's
  line claims nothing: the earlier finding stays active, and the small entry gets its own
  id. The same rule decides whether a re-quote accounts for an earlier blocker in the
  format-retry validator and in the board's kept-open fallback, so one repeated quote
  can never silence a serious finding.
- A `small` blocker behaves like every other blocker in the quote grounding, the
  citation gate, and the earlier-blocker accounting: the check must account for it as
  today, so a fixed small finding clears and an open one rides forward.
- The board UI stays unchanged: the drawer renders `workCheckLog` as data.

## Earlier blocker accounts

- A re-check must account for every earlier open blocker before the board accepts its verdict.
- An explicit `fixed` entry must name the stable ID of an open blocker and give a non-empty reason.
- A blocker stays unresolved when the new grounded blockers repeat its exact quote.
- A `stillOpen` entry also leaves the blocker unresolved: it must name a valid blocker ID
  and give a non-empty fresh quote and a non-empty reason. The carried blocker keeps its
  `bugClass` and its stable `id` (`docs/specs/work-check-auto-sendback.md`).
- An omitted blocker is not fixed. Notes, malformed fixes, and demoted quotes do not resolve it.
- An incomplete account uses the retry path of `docs/specs/work-check-format-retry.md`
  (OTTR-1265): a verdict the board's validators reject for its format re-runs with the
  validator message as feedback, at most two automatic retries. When the account is still
  incomplete after the retries, the board keeps every unaccounted blocker open and sends
  the card back (OTTR-1363). A verdict with no parseable JSON after the retries parks the
  card at `needs_you`; a provider-side failure keeps the two plain attempts and today's park.
- An incomplete verdict that the board rejects changes no earlier blocker status, completed
  head, original report, or send-back count. Earlier completed statuses stay unchanged.
- Repeated check errors must not evict the latest open blockers from the 20-run history.
- The existing **Merge anyway** action still overrides open blockers with the user's reason.
- Cancellation and takeover guards still control all check state changes.

## Send-backs and the limit

### From the second check on, only serious blockers stop the merge

Decided 2026-12-30 (OTTR-1688). "The second check" means a check that runs after a
completed check: the card holds a stamped `workCheckHead`. The first check keeps today's
rule: every blocker stops the merge.

- From the second check on, a blocker stops the merge only when its consequence is not
  `small`. The rule covers the check's new blockers and the open blockers of earlier
  checks.
- When the check finds only `small` blockers on a second check, the run records outcome
  `pass`: the card goes to the merge queue, exactly as after a clean pass. The run keeps
  the small findings as data, stamps the head, and logs the pass-through. No send-back
  goes out, and the small findings never sit open in the merge queue.
- At that pass, the board marks the small findings — in the pass run and in the blocking
  run before it — with status `overridden` and a fixed ride-along reason. `Merge anyway`
  offers itself only while the newest blocking run still has an open blocker, so it can
  never offer itself on a card that is merging, and it can never bypass a merge-approval
  hold through ride-along findings.
- When serious blockers stay open, the send-back lists the serious blockers as its fix
  list and carries the small ones as marked context ("they do not stop the merge; a
  follow-up card holds them when the card merges"). The work prompt's open-blockers data
  block still lists every open blocker on turns that follow (OTTR-1363). The limit
  question's send-back action uses the same split.
- Each blocking run stamps how many of its blockers stopped the merge under the rule in
  force when it was recorded (`stoppedMerge`): all of them on a first check, the
  non-`small` ones from the second check on. A pass run — clean or small-only — stamps
  nothing and never enters the flat-count rule, so a zero count cannot read as a rising
  trend.
- The limit question keeps its three send-backs and its four answers, and now says how
  many open findings are serious.
- While a send-back lists serious blockers, it first asks the agent to remove the code
  the card did not ask for, and to prefer a smaller design over a new guard.
- Each project has one collecting card in Backlog. When a card merges, the board adds every
  rode-marked `small` finding of the card to it, deduped by blocker id, in a part that names
  the merged card, and re-stamps those markers with a reason that names the collecting
  card's id. The board files the collecting card when none is open: a card that left the
  backlog, runs, is cancelled, or has no room left below 20,000 characters gets a
  successor. It starts only when the user starts it, and no release waits for it (no
  `followUpOf`). User decision of 2027-01-01: one card for each merge gave 69 cards in
  three days. The filing runs in the same store
  transaction as the done write on every path that writes done after a merge: the turn
  settle, the PR supervisor's done write (`prPinDone`, skipped for a superseded close
  whose merge commit is null), the boot finisher of a push that landed before the
  restart, the supervisor's git-proof reclassify, the landed-husk settle, and the kept
  worktree finish. The markers empty the rode set, so a second settle and a server
  restart file no second card. A superseded close files nothing: its branch merged
  nothing. A work-kind turn that reaches done without a merge files nothing.

`docs/specs/work-check-auto-sendback.md` (OTTR-1363) owns this section's rules:

- A blocked check sends the card back to the work agent with the blockers, numbered by
  their stable ids; `workCheckSendbacks` counts the send-backs since the last user
  decision.
- After `WORK_CHECK_MAX_SENDBACKS` (3) send-backs, or when the blocker count did not fall
  for 2 rounds, the board asks the user once: **Send back with a new approach**,
  **Split**, **Merge anyway**, or **Cancel**. A repeated bug class alone does not park;
  the send-back names it.
- From round 2, each send-back directs the agent to name the shared bug class across rounds and cite the shared files.
  The pattern can share a file, symbol, or derived state.
  The directive requires one fail-safe design change and one regression test per blocker, not per-instance fixes.
- Round 1 directs the agent to name each blocker's bug class and search for its sibling
  instances before it fixes one: a sibling is the same operation on another path
  (write, delete, rename, chmod, copy) or the same call in another caller. All siblings
  are fixed in the same turn, with one regression test per blocker that fails before
  the fix (OTTR-1421, from the OTTR-1406 retro).
- A send-back that reports a repeated bug class also directs the agent to replay each
  repeated blocker's own probe at HEAD and quote the output, or to name the test that
  fails without the fix. A quoted line that moved or no longer exists is not evidence.
- Every check input holds every typed direction of the card, oldest first (OTTR-1697,
  operator design of 2027-01-01): the stored direction of each run with blockers in
  `workCheckLog`, then the turn inputs since the last check, selected exactly as before
  the card. A decision holds until the card ends, so the check after a later send-back
  still sees the earlier directions. Both check paths build the same list: the normal
  route and the requeued rerun of a provider-failed check. The rerun cuts at the last
  run whose outcome is not `error` (OTTR-1718): a provider-failed attempt appends its
  own error run, and the rerun keeps the replies that the attempt saw. After a
  steer during a provider hold, the rerun can also hold an older message; it never
  loses one. The normal
  route keeps its cut at the newest run. A plain click stores the
  board's own rethink text as direction; that is no human decision and stays out. A
  send-back text is supervisor-authored, so the since-the-last-check selection never
  holds one, and the check never reads a decision out of the sent-back text. The plain
  click's exclusion compares the complete board text (OTTR-1704), so a typed note that
  starts with the same first words still rides as a decision.
- The messages share one budget of 60,000 characters (OTTR-1704): the prompt fills it
  from the newest message to the oldest one. A message that fits rides complete, and a
  message that does not fit is cut after 2,000 characters with an ellipsis, as before
  the budget. The order in the prompt stays oldest first.

## Accepted limits (operator decision, 2027-01-01)
- A plain reply or steer reaches only the next check, as today.
- Mixed queued texts since the last check are selected as today.
- A direction older than the 20 stored runs is gone.
- The order of directions is the order of the runs.

## Provider limits (operator decision, 2027-01-01)

A provider's limit for parallel requests (z.ai 429, type 1302) stopped four cards on
2027-01-01. The measurements from the session files, 10-minute windows in UTC:

| Window      | Sessions active | z.ai answers | of them 429 | useful |
| ----------- | --------------- | ------------ | ----------- | ------ |
| 12-31 21:30 | 10              | 154          | 0           | 154    |
| 12-31 17:30 | 17              | 114          | 1           | 113    |
| 12-31 16:50 | 22              | 153          | 25          | 128    |
| 01-01 01:10 | 20              | 235          | 123         | 112    |
| 01-01 01:20 | 19              | 186          | 90          | 96     |
| 01-01 01:30 | 27              | 282          | 147         | 135    |
| 01-01 01:40 | 27              | 232          | 114         | 118    |

Each stopped turn saw exactly 11 refusals in a row about 48 s apart: about 18 s until
the refusal, then omp's 30 s retry wait. That is omp's own cap: `retry.maxRetries`
defaults to 10, so omp gives up after about 8 minutes. omp already waits correctly for
this error; it only stops too early.

The overlays `extension/run.yml` and `extension/check.yml` therefore set
`retry.maxRetries: 40`; the work check and the review check load only
`extension/check.yml`. The check's 30-minute limit still ends a longer row of refusals.
The operator caps parallel cards with the existing `maxTotal` setting (16 since 04:00
UTC: no refusals in the three hours after). The two check roles are each other's
fallback in the agent settings (AGEN-348), so a check model at its limit or refusal
moves to the other model inside the run.

## Error cases

- A provider-side check failure that names an environmental cause — a usage limit, a
  rate limit, or a check model the runner's catalog does not list — requeues the check
  instead of parking (`src/turn.ts` `requeueWorkCheck`, OTTR-1463): the card waits out a
  backoff in the queue (`holdUntil`), the dispatch reruns the check on the stored ready
  report with no work turn, and after three reruns the flow parks as before. A failure
  without an environmental cause still parks the card at `needs_you` after two plain
  attempts.
- A format-rejected verdict (no valid verdict JSON, or an accounting rejection) runs up
  to two automatic retries with the board's validator message as feedback
  (`docs/specs/work-check-format-retry.md`). When they also end in a format rejection:
  no valid JSON parks the card at `needs_you` with a reason that names the validator
  message and the attempt count; an accounting rejection keeps the unaccounted blockers
  open and sends the card back (`docs/specs/work-check-auto-sendback.md`).
- No transcript file on disk: the check works from the report and the diff.
- `workCheckHead` is null (checks ran but none completed): the run is treated as a first check
  with the full branch diff.
- `workCheckHead` names a commit git cannot resolve (a history rewrite plus a prune): the
  re-check's guard fails, and the run uses the full branch diff instead of parking.

## Non-goals

- No change to blocker classes or severities. The verdict JSON gains the blocker
  `consequence` field (see "Consequence of a blocker").
- No change to the post-cap ask route (`src/app.ts`) or the send-back cap.
- No board UI change: the drawer renders `workCheckLog` as data.
- OTTR-726 (park a byte-identical replay) targets the resend path this card removes. At the
  time of writing, OTTR-726 has not merged; its replay park must adapt or drop when it lands.

## Acceptance checks

- A ready report at an unchanged head after a send-back starts a check run (no resend).
- The re-check input holds the original report, the sent-back blockers, the new report, and
  only the new diff (empty at an unchanged head; the full branch diff with its label when
  the stored head is off the branch line — OTTR-1637).
- A huge committed diff is cut in the prompt at 200,000 characters; a quote from past the
  cut still grounds against the full diff.
- The first check input holds no earlier blockers and no original report.
- The cap still asks the user after `WORK_CHECK_MAX_SENDBACKS` send-backs.
- Round 1 keeps its full message. Later rounds require shared-file citations, one class-level design fix, and one regression test per blocker.
- A retracted claim in an earlier report is not part of the re-check input as a current claim.
- A sequence creates a blocker through a work-check event, then returns empty `fixed` and
  `blockers` arrays. The card stays outside the merge queue, and the blocker stays unresolved.
- A partial omission among several earlier blockers rejects the whole verdict.
- A valid explicit fix records its reason. A grounded repeated blocker stays unresolved.
- Malformed and incomplete verdict properties use the fixed-seed test setup. An accepted pass
  accounts for every earlier blocker.
- The human override still records its reason and queues the merge.
- Repeated incomplete re-checks keep the open blockers after the history reaches its 20-run cap.
- A first check with only `small` blockers sends the card back, as today.
- A second check with only `small` blockers, new ones and open earlier ones, sends the
  card to the merge queue; the merge files exactly one follow-up card with all of them;
  a second settle and a store reopen file no second card.
- A second check with one blocker of each serious consequence (`security`, `data-loss`,
  `regression`, `missing-behavior`) sends the card back.
- A second check with a blocker that has no consequence, or an unknown one, sends the
  card back.
- The send-back limit still asks after three send-backs, and the question names the
  serious count.
- A card with three checks holds the direction the operator gave after the first check
  in the third check's input.
- A requeued work check (a provider-failed rerun) holds the card's directions in its input.
- A send-back text that quotes a false decision, and the rethink text of a plain click,
  are not in the list.
- Two directions ride in the order of the runs, oldest first.
- A 28,689-character message rides complete; past the 60,000-character budget the
  newest messages ride complete and the older ones are cut after 2,000 characters.
- A typed note that starts with the board rethink's first words rides as a decision;
  only the complete board rethink text stays out.
- The check prompt names the replies "Human messages to the work agent, oldest first"
  with the operator-approved wording of 2026-12-31, and `src/prompts.test.ts` expects it.
