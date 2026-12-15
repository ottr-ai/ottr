# Spec: prompt gate retries a transient capacity stop after the provider's stated delay

OTTR-1454. The prompt gate's model call (`promptGateCheck` through
`runGatewayWithFallbacks` in `src/forkAnalysis.ts`) fails on gateway capacity
errors (`gateway status 502` with provider code `turn_rate_limit_exceeded`).
OTTR-1443, OTTR-1451 and OTTR-1452 parked with `Prompt gate: gateway status
502`, and each provider text named a retry delay (47000, 3000 and 10000 ms).
The deployed `src/turn.ts` gate loop makes two immediate attempts and then
`parkGate`s the card needs_you; the operator must reply by hand after the
delay. This change arms a bounded timed retry that re-queues the gate check
when the delay elapses, with no operator reply.

## Behavior

### The transient classification (typed provider result)

`src/forkAnalysis.ts` gains a typed gateway failure and a classifier:

- `GatewayError extends Error` carries `status: number | null` (the gateway
  HTTP status when the failure is a status line, else null) and `body: string`
  (the provider body text). `runGateway` throws it at every existing throw
  site with the identical message, so every message-matching catch site and
  test assertion keeps working.
- `capacityRetryWait(err: unknown, capMs: number): RetryWait` reuses the
  `RetryWait` type from `src/githubRetry.ts` (`{ waitMs } | { stop: true } |
  null`). It returns non-null only when both hold:
  1. `isProviderError(err)` — a 429 or 5xx gateway status, or rate-limit or
     capacity wording (`turn_rate_limit_exceeded` contains `rate_limit`), the
     transient class the fallback chain already rides; and
  2. the error text names a parseable retry wait. Parse order on the message:
     `retry[-_ ]after[-_ ]ms` with `:` or `=` (JSON field or text form, ms);
     `retry[-_ ]after` with `:` or `=` excluding the `-ms` form (seconds,
     ×1000); prose `retry(ing)? after <n> (ms|milliseconds|s|seconds|secs)`
     with an explicit unit; a bare unitless number after `retry after` counts
     as ms. The result is clamped to `[0, capMs]`; a wait above `capMs`
     returns `{ stop: true }`.
- Everything else — a non-provider error (402 no quota, 404), a gate answer
  that fails `parseGateCheck` (`RangeError`), an unparseable or absent delay —
  returns null. The caller keeps today's terminal park.

### The bounded timed retry

In `promptGateTurnStart` (`src/turn.ts`), after the two-attempt loop fails:

- `capacityRetryWait(err, GATE_RETRY_WAIT_CAP_MS)` decides. With
  `GATE_RETRY_WAIT_CAP_MS = 120_000` and `GATE_RETRY_MAX = 3` (both constants
  live next to the gate code in `src/turn.ts`).
- When the wait is `{ waitMs }` and the card's error-park streak has scheduled
  fewer than `GATE_RETRY_MAX` timed retries, the park write carries a
  scheduled-retry note (`Prompt gate: <cause> — timed retry <n> of 3
  scheduled in <ms> ms`) and `gate.retries = n`, and the turn arms one timer
  for `waitMs`.
- When the wait is null or `{ stop: true }` (delay above the cap), or the
  bound is reached, the park write is today's terminal park, unchanged, with
  `gate.retries` carried unchanged. A longer delay or a fourth timed retry
  parks the card on the current `parkGate` path.
- The streak counter lives in `PromptGateState` as an optional `retries?:
  number` (JSON payload field, no schema change). It reads as 0 unless the
  previous gate state has `sig: "error"`; every timed-retry park increments
  it; a gate pass (which writes a fresh gate state without it) resets it.
  Manual operator replies keep the count, so repeated manual replies cannot
  re-arm an exhausted bound; Start anyway passes the gate and re-arms it.
- The timer seam is `TurnOps.gateRetrySchedule?: (fn, delayMs) => void`; the
  default arms a real `setTimeout` with `unref()`. Tests capture `(fn,
  delayMs)` and fire the callback at the simulated deadline, so no test waits
  on a wall clock and the scheduled delay is asserted exactly.

### What the timer does at the deadline

The timer callback re-checks the dispatch guards before the retry, because
the guarded state can change during the wait:

1. Re-read the card. Resume only when it still sits in this exact park:
   `cancelledAt === null`, `state === "needs_you"`, `needsReason` starts with
   `Prompt gate: `, `gate.parked === true`, `gate.sig === "error"`. A skip
   logs one line and touches nothing — an operator reply, an edit, a cancel
   or a card deletion owns the card then.
2. Re-check the hosted credit stop with `creditBlockedRun` (its own
   transactional park on a stop) — a stop that lands during the wait parks
   with the credit reason instead of re-queueing.
3. Write the resume transactionally: re-read inside `store.transaction` with
   the same five conditions, then write `state: "queued"`, `needsReason:
   null`, `asked: null`, `queuedAt`. The write never touches `pendingPrompt`,
   `pendingBy`, `pendingImages` or `gate` — the exact queued input survives
   untouched.
4. Call the loop's own `schedule()` so the dispatch picks the card up at once
   (production; the engine's `schedule` is already the write-driven entry).

The re-queued turn re-runs `promptGateTurnStart` from the top: it reads the
store's current pending text (never a stale captured copy), runs the quota
pick and the credit check before each model attempt (OTTR-1364, unchanged),
and starts the worker only after the gate passes. A resumed attempt that
fails again with a capacity wait parks and arms the next timer until the
bound; other failures park terminally as today.

### What stays on its current paths

- Real prompt questions: the blocking-questions park, the Open-questions
  deterministic park, and the board-author skip are untouched.
- Non-transient failures: a 402/404 gateway status, a usage-limit wording, an
  unparseable body, and a gate-answer shape violation park terminally with
  today's reason text.
- The two immediate attempts inside the loop stay, including their per-attempt
  quota pick and credit re-check. Each timed retry re-enters that same loop,
  so a resumed turn makes one model call when the gate passes and at most two
  when it fails again.
- `src/prompts.ts` is unchanged.

## Boundaries and error cases

- The wait is in-process. A server restart during the wait loses the timer
  and the card stays parked with the scheduled-retry note; the operator reply
  path works as today. Re-arming timers at boot is a non-goal.
- A capacity error whose body names the delay in a shape outside the parse
  set parks terminally (graceful degradation to today's behavior, no wrong
  wait).
- A delay of 0 ms schedules an immediate (next-tick) retry; still bounded.
- The timer callback swallows nothing silently: an unexpected store or log
  failure logs `! prompt gate: timed retry re-queue failed: <error>` and the
  card stays parked for a manual reply.

## Acceptance checks

All with real store state (`ProjectStore.open` fixture, the turn.test.ts
`setup` harness) and the captured-timer seam as the fixed clock:

1. Capacity error with a retry delay: the gate call fails with `gateway
   status 502` naming `retry_after_ms: 47000`; the park carries the scheduled
   note and `gate.retries = 1`; no further model call starts while the timer
   is pending; firing the timer re-queues the card and the dispatch starts
   exactly one gate check whose input matches the queued input of the failed
   attempt; the gate passes and the card leaves the park.
2. Credit stop: a hosted credit stop that lands during the wait makes the timer
   re-queue nothing — the card keeps its park (it is already needs_you); a stop
   that lands while a turn is still in flight parks with the credit reason
   through the existing credit paths.
3. Cancellation: a cancelled card at the deadline gets no resume write and no
   dispatch.
4. Operator reply raced the timer: a reply that lands mid-wait makes the
   timer skip; the reply path owns the dispatch.
5. Changed prompt: an edit that lands mid-wait makes the resumed gate judge
   the store's current pending text — the check input reflects the edit, and
   no check ever runs with a stale captured input.
6. Invalid delay: a capacity error naming no parseable delay parks
   terminally with today's reason, no timer; a delay above 120000 ms parks
   terminally; a delay of exactly 120000 ms schedules.
7. Second transient failure: the resumed attempt fails with another capacity
   delay; the card parks with `gate.retries = 2` and a second timer.
8. Finite bound: after the third timed retry fails, the next park is
   terminal, no fourth timer arms, and the reason carries no scheduled note.

## Detailed Implementation Plan

1. `src/forkAnalysis.ts`: add `GatewayError`; convert `runGateway`'s throw
   sites; add `capacityRetryWait` (imports the `RetryWait` type from
   `src/githubRetry.ts`).
2. `src/types.ts`: `PromptGateState.retries?: number`.
3. `src/turn.ts`: `TurnOps.gateRetrySchedule?`; the two constants; the
   classify-and-schedule branch in `promptGateTurnStart`'s error park;
   `scheduleGateRetry` beside `parkGate`.
4. Tests: `src/forkAnalysis.test.ts` for the classifier (status gate, parse
   set, cap, evidence delays 47000/3000/10000); `src/turn.test.ts` for the
   eight acceptance checks above.

## Alternatives considered

- Holding the turn alive with an in-loop sleep between attempts: keeps the
  project's turn lane busy for up to six minutes, hides the wait from the
  board, and needs fresh fingerprint/pending guards inside the loop. The
  park-and-resume design reuses the operator-reply resume machinery and shows
  the wait on the board.
- A new card state ("waiting for gate") for the wait: a new enum value in the
  tasks CHECK constraint needs the table-rebuild migration path. The park
  state already carries the wait visibly.
- Reusing `githubRetry.parseRetryWait` directly: it reads `Headers` objects;
  the gate's failure is an error text, so only the `RetryWait` type and the
  clamp convention are shared, and `runner.rateLimitWaitMs`'s text patterns
  are mirrored.

## Risks

- The real provider body's delay shape is not in this repo (the evidence
  cards are closed; the live store holds no copy). The parse set covers the
  JSON field and prose forms; an unmatched shape degrades to today's terminal
  park — never a wrong wait.
- A bare unitless `retry after <n>` is read as ms; a provider meaning seconds
  gets an early retry that burns one bound step and then re-parks. Bounded,
  converges to the terminal park.
- The timer's single-flight guard races a reply landing between the guard
  read and the transactional write; the write re-checks the five conditions
  inside the transaction, so a raced reply wins and the timer skips.
