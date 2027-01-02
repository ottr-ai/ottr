# Timed resume for a primary turn's provider rate limit (OTTR-1452)

A primary turn (work or merge) that dies at a provider rate limit parks
`needs_you` today and waits for an operator reply, even when the provider's
own error names the wait: VELV-354, VELV-357, VELV-359, and CLIP-216 each
parked after HTTP 429 on two providers, and CLIP-216's final error carried
`retry-after-ms=5851000`. No tracked wait released those cards. This spec
gives the death park a board-authored tracked resume wait
(docs/specs/resume-waits.md): the board parks the card on the provider's
stated delay and queues it itself once the delay ends.

## Behavior

1. `rateLimitParkRule` (src/runner.ts) runs inside `deathRule`, after
   `usageLimitRule`. It fires when all hold:
   - the run died the death shape: `exitCode !== 0` or no terminal end, and
     the outcome is null or `needs_you`;
   - the agent asked no outstanding ask (`result.asked === null`): a real
     question keeps today's paths;
   - `rateLimitWaitMs(result)` reads a finite delay from the run's own
     `stderrTail` and `providerError` only. A delay the agent quotes in a
     report or ask derives nothing;
   - the delay is at most `RESUME_AFTER_CAP_MS` (14 days). A delay over the
     cap parks as today (generic death park, no wait). A missing or
     unparseable delay goes to the section "A 429 that names no wait" below;
   - the previous turn's error does not open with the rate-limit park
     marker. A consecutive rate-limit death after a timed resume parks
     without a wait: one auto-resume per streak, so a repeated failure
     reaches a human.
2. The park keeps the classify stage (`in_progress` for work kind,
   `merging` for merge kind, `backlog` for grill). It is `needs_you`, so
   the scheduler starts no child before the wait ends. The reason names the
   observed failing provider when the result names one
   (`providerOf(result.model)`, the last provider that served a message —
   the fallback provider after a role fallback) and the relative delay.
3. The park carries `rateLimitResumeMs` (the delay, never persisted). The
   settle turns it into the board-authored wait: `planSettleWrite` stores
   `st.resumeWait.resumeAfter = runEndedAt + delay` when the final park is
   exactly classify's park object (identity, like the main-guard deferral
   wait) and no merge-hold park deferred. A settle that requeues the card
   instead of parking it (a steer that landed mid-run) or a guard that
   replaces the park (unreadable report, kept files, checkout or main
   guard, merge holds, review must-not-commit) spends the wait. A delay
   that already elapsed during the settle stores a past `resumeAfter`,
   which is valid and resumes at the next tick.
4. The supervisor's `resumeWaitPass` (docs/specs/resume-waits.md) requeues
   the card once after the time with the fixed resume prompt; a reply from
   the operator still resumes at once; a cancelled card never resumes.
   No new prompt text: the resume rides the existing `resumeAfterPrompt`.
5. An interrupted release delta round rides its record
   (docs/specs/release-delta-review.md "The interrupted round",
   OTTR-1451): the timed resume validates the round with the shared
   `deltaRetryVerdict` over the record (the last turn's board-authored
   delta input plus the card's delta fields). A "retry" verdict re-queues
   the card with the record's frozen input instead of the generic resume
   prompt and stamps the retry, so the settle recognizes the round,
   `prepareTurnWorktree` checks out `deltaReviewHead`, and `settledDelta`
   advances the base. A "spent" verdict (past `MAX_DELTA_RETRIES`) parks
   the card with the bound reason instead of resuming. Every other parked
   card keeps the generic prompt.

## A 429 that names no wait (OTTR-1801)

Turn 1 of OTTR-1582 ended after ten retries. Its last error was
`Retry budget exhausted after 10 retries: 429 Rate limit reached for requests
(type=1302)`. The error names no retry delay, so rule 1 did not apply. The card
stayed parked for 8 h 49 min until a person replied.

### Behavior

1. `rateLimitRetryRule` (src/runner.ts) runs inside `deathRule`, after
   `rateLimitParkRule`. It applies when all of these are true:
   - The run ended in the death shape, and the outcome is null. A run that
     reported `needs_you` keeps the paths above.
   - The agent has no open ask.
   - `rateLimitWaitMs(result)` reads no delay. A named delay keeps rule 1, also
     when the delay is over the cap.
   - The last error of the run contains `429 Rate limit reached`. The last
     error is the line that `deathLine` selects from `stderrTail` without the
     notice lines of omp: `Warning:`, `Note:`, `Still starting after`, `logs:`,
     and `Reading prompt from piped stdin`. When `stderrTail` holds no other
     line, the provider error is the last error.
   - A different failure at the end of `stderrTail` starts no retry, also after
     an earlier provider 429. omp can recover from a 429 and then fail for a
     different cause.
   - The card has fewer than three automatic retries since its last report.
2. The park is `needs_you` at the current stage. The delay is 5, then 15, then
   45 minutes. The settle stores `resumeAfter` as the run end plus the delay.
   It uses the same object identity as rule 1.
3. The reason opens with `RATE_LIMIT_RETRY`. It names the last served provider,
   the error line, the delay, and the retry number.
4. `rateLimitRetries` counts the retries from the turn rows. It counts the rows
   whose error opens with `RATE_LIMIT_RETRY`, back to the last row with an
   outcome. A turn that reports an outcome sets the count to zero. A reply of
   the user or a different error does not set the count to zero.
5. After the third retry, the run parks with the generic death reason, and both
   resume columns are null.
6. The `resumeWaitPass` of the supervisor queues the card, as for rule 1. There
   is no schema change and no new prompt text.

### Cells of the wait

| Path | Effect on the wait |
|---|---|
| Turn settle (`classifyTurnEnd`) of a primary turn | Starts the retry park. |
| Supervisor reclassify (`applyReclassify`) | Gives no count, so it never starts a retry. |
| `resumeWaitPass` at the time | Queues the card one time and clears the wait. |
| `resumeWaitPass` on an interrupted delta round | Queues the frozen input, as for rule 1. |
| Reply of the user | Runs the card now and clears the wait. |
| Cancel, or a kept park | The card never resumes. |
| Steer in the run, or a guard that replaces the park | The wait is spent. |
| Release-line hold of a Dependabot card | The hold replaces the park, as for rule 1. |
| `releaseUsageHolds`, quota pick, `earliestReset` | No effect. They do not read `resumeAfter`. |
| `endRenewedWaits` | The resume time of a named delay (rule 1) becomes now. The retry of a 429 without a delay keeps its time. |
| Usage-limit wording | `usageLimitRule` runs first. |
| Earlier usage-limit stop | The resume picks the model as a reply does. The park carries no recorded reset. |
| Server restart | `resumeAfter` is stored, so the card resumes. |

### Limits

- After a quota stop of provider A and a 429 of its fallback B, the park carries no recorded reset of A. The next pick can choose A before its reset, and the card stops there once more.
- When fallback B reaches its own quota after the timed retry, the hold sees only the stop of B. It can send the card to a third provider instead of waiting for the earlier reset.
- The restore marker of the previous turn wins over the 429 rule. A card that the board moved back to its default model, and that then gets a 429, asks for sign-in help and gets no timer.
- The counter also counts a retry that a review check prevented. The next wait is then 15 minutes, not 5.
- When the capture of the turn data fails after the timed park is stored, the counter misses that retry. A fourth 429 can then queue the card once more.

## A renewed limit (2027-01-02)

A 429 at the end of a used-up week names a delay until the end of that week. On
2027-01-02 it was 23 hours. The user renewed the limit after 90 minutes and had to
continue more than 20 cards by hand. Two held checks did not go on at all.

1. `limitRenewed` (src/quota.ts) compares two usage reports. A provider renewed its
   limit when a window with a use of 90 % or more falls below 50 %, and no window of
   the provider has 90 % or more now. A rolling window falls slowly, so it does not
   count.
2. The quota refresh runs every 5 minutes. It keeps the last rows of each provider, so
   a failed report does not hide a renewal.
3. `endRenewedWaits` (src/app.ts) then ends two kinds of waits:
   - A card that rule 1 parked, when its last turn names this provider or none:
     `resumeAfter` becomes now, and `resumeWaitPass` queues the card.
   - A check that waits out a 429 (`CHECK_RATE_LIMIT`): `holdUntil` becomes null. This
     hold names no provider, so each renewal lets it try again.
4. The board reads the error of the last turn without an outcome, and not the reason of
   the card, because an agent can write that reason.

Limit: after a server start, the board knows no earlier report. When the limit is
renewed in that time, each card goes on at its stored time.

## Unchanged

- Quota holds: usage-limit wording wins in `deathRule` before this rule;
  `stampUsageHold`, `usageHold`, and the check-turn rate-limit holds
  (`RATE_LIMIT_HOLD_MIN_MS`/`MAX_MS`) keep their paths. Only a renewed limit ends
  such a check hold early.
- Check retries: the rule reads primary runs only (it sits inside
  `deathRule`).
- The resume-wait columns, the supervisor pass, the drawer hint, and the
  board report: no schema or UI change; the park rides the existing
  `resumeAfter` column and its hint.
- `src/prompts.ts`: no wording change.
- The fallback configuration (`modelFallbacks`): untouched.

## Acceptance checks

1. A real-store work turn dies with `retry-after-ms=5851000` and model
   `zai/glm-5.3-flash`: the card parks `in_progress`/`needs_you`, the
   reason opens with the rate-limit marker and names the provider, and
   `resumeAfter` is the run's end plus the delay (a few seconds of slack).
2. The same death on a merge-stage card parks `merging`/`needs_you` with
   the same tracked wait.
3. A death whose last served provider is the fallback (`anthropic/...`)
   names that provider in the reason.
4. A delay of `0` (the window ended before the settle stamped it) stores a
   past `resumeAfter`, and the supervisor pass queues the card at the next
   tick.
5. A 429 without a retry delay and without the text `429 Rate limit reached`
   parks the generic death park with both resume columns null.
6. A delay over the 14-day cap parks the generic death park with both
   columns null.
7. A usage-limit wording with a retry-after still queues the quota hold
   (`pendingPrompt "."`, `holdUntil`), no rate-limit park.
8. A death with an outstanding ask parks the generic death park, no wait.
9. A death whose needs_you outcome quotes `retry-after-ms` but whose run
   error fields name no rate limit parks without a wait.
10. Supervisor pass: the parked card stays `needs_you` through a tick
    before the time (no schedule call), queues once at a tick after it with
    the fixed resume prompt, and clears both columns; a cancelled parked
    card never queues.
11. A steer that landed mid-run requeues the card instead of parking it:
    both resume columns stay null (a different park object spends the
    wait).
12. An interrupted delta round's timed resume re-queues the record's
    frozen input with `deltaRetries` stamped, and the completed resumed
    round advances the base to the reviewed head and publishes it.
13. A round past `MAX_DELTA_RETRIES` parks with the bound reason at the
    resume tick instead of resuming; the resume columns clear.
14. A real-store turn with no outcome and the error `Retry budget exhausted
    after 10 retries: 429 Rate limit reached for requests (type=1302)` parks
    with `resumeAfter` at the run end plus 5 minutes. A supervisor tick after
    that time queues it without a reply.
15. Four such failures in a row give delays of 5, 15, and 45 minutes. The
    fourth parks with the generic death reason and no wait.
16. A report between two failures sets the count to zero. A different error
    or a reply does not set the count to zero.
17. A turn with a different error keeps the generic death park.
18. A steer in the run stores no wait, and an interrupted delta round parks
    with its record intact.
19. A provider 429 and then a different failure at the end of `stderrTail` keep
    the generic death park. Notice lines of omp on `stderrTail` keep the retry.

## Non-goals

- No change to the fallback configuration, to any gate, or to any
  safeguard.
- No `holdUntil`/`holdKind` state for this class: the quota hold machinery
  stays out (the resume-wait columns carry the wait).
- No delay parse from agent text, card reasons, or session logs.
- No auto-resume loop: a named delay resumes one time in a row, and a 429
  with no delay resumes a maximum of three times until a report.
- No change to the rate-limit holds of check turns.

## Alternatives considered

- Reuse the usage-hold path (`holdUntil` on a queued continue): rejected;
  it adds a second hold kind to the quota refresh, the dispatch pick, and
  the release paths (the OTTR-880/1371 cell sweep), and the card would lose
  the parked surface while it waits.
- Wait without parking (sleep in the settle): rejected; the settle must
  stay fast, and a held process holds the worker.
- Clamp an over-cap delay to the cap instead of refusing it: rejected; a
  429 that asks for weeks is not a wait the board should ride unattended —
  the operator decides.
- A retry counter column on `tasks` (OTTR-1801): rejected. It needs two
  migrations, and the turn rows already hold the facts.
- A count from the previous turn only (OTTR-1801): rejected. A different
  failure between two rate limits sets the count to zero, and the card could
  retry without end.

## Risks

- The provider's window starts at the rejection, not at the run's end;
  `runEndedAt + delay` can overshoot by the run's shutdown seconds. The
  board resumes a few seconds late, never early.
- A card whose rate-limit park is replaced by a guard parks for a human as
  today; the operator's reply is the documented path for that case.
- A provider that is down for more than 65 minutes uses all three retries
  (OTTR-1801). Then the card parks for a person.
- The match uses the message text of the provider (OTTR-1801). A provider with
  a different text keeps the generic park.
- Each retry park is `needs_you`, so the board can notify the user for each
  one, as for rule 1.
