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
   - the delay is at most `RESUME_AFTER_CAP_MS` (14 days). A missing delay,
     an unparseable one, or one over the cap parks as today (generic death
     park, no wait);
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

## Unchanged

- Quota holds: usage-limit wording wins in `deathRule` before this rule;
  `stampUsageHold`, `usageHold`, and the check-turn rate-limit holds
  (`RATE_LIMIT_HOLD_MIN_MS`/`MAX_MS`) keep their paths.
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
5. A 429 without a retry delay parks the generic death park with both
   resume columns null.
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

## Non-goals

- No change to the fallback configuration, to any gate, or to any
  safeguard.
- No `holdUntil`/`holdKind` state for this class: the quota hold machinery
  stays out (the resume-wait columns carry the wait).
- No delay parse from agent text, card reasons, or session logs.
- No auto-resume loop: one timed resume per streak.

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

## Risks

- The provider's window starts at the rejection, not at the run's end;
  `runEndedAt + delay` can overshoot by the run's shutdown seconds. The
  board resumes a few seconds late, never early.
- A card whose rate-limit park is replaced by a guard parks for a human as
  today; the operator's reply is the documented path for that case.
