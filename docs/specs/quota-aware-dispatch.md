# Quota-aware dispatch (OTTR-1364)

A provider at its usage limit never holds a card while another entry of the
role's fallback chain has quota. The operator never moves cards between models
by hand.

## Measurement: why the start gate held cards with a fallback

On 2026-11-29 new cards got "The zai usage limit is reached. The board starts
the task again after the limit resets" while Anthropic 7d was at 0% and the
default role had a fallback chain. The code at 9b6a8f84 explains it:

1. `gateUsageStart` (src/turn.ts) calls `usageResetFor(runModel ?? roles.default)`.
   It reads only the dispatched model's provider. It never reads
   `retry.fallbackChains`. A blocked provider always gives a hold.
2. `stampUsageHold` (the settle of a run that died at the limit) has the same
   shape: it stamps a hold on the run's provider and never reads the chain.
3. OTTR-1203 (`checkFallbackSelector`) walks the chain only for check runs, and
   only after a check attempt died at the limit.
4. Commit 9071776e (`runGatewayWithFallbacks`) walks the chain only for one-shot
   gateway calls (prompt gate, deepen, duplicate gate), and only after a
   provider error. It does not read the quota report first.
5. `releaseUsageHolds` (src/app.ts) releases a hold only when the held provider
   itself recovers. A free fallback never releases a hold.

So no dispatch point that starts an omp turn consulted the chain before it
started or held the card. The fallback chain in config.yml had no effect on
turn starts.

## Terms

- Chain key: the role or model key whose chain applies.
  - A work, merge, or retro turn: the card model when the card sets one, else
    `default`.
  - A check run (review check, work check): the check role (`checkRoleFor`).
  - The prompt gate: `plan`.
- Primary: `roles[key]`, else the key itself when it is a model selector
  (it has a provider part), else `roles.default`. A turn start's primary is
  the model the run uses: a worker turn's execution model (`resolveExecModel`:
  card model, else the saved session model on a resume, else
  `roles.default`); a local turn's card model, else on a resume the saved
  session model that omp restores (the default role when the last turn failed
  that restore), else `roles.default`. When the pick moves a local resume off
  its session model, the run names the picked model with `--model`.
- Chain: the role's own primary, then `retry.fallbackChains[key]`. The role
  primary leads, so a dispatch whose primary differs (a worker resume on a
  saved fallback session model, a run that died on a fallback) can return to
  the role model when it has quota. The pick skips the entry that equals its
  own primary.
- Blocked: `usageReset(limits, selector, now)` is not null (a window of the
  provider is at 100% with a future reset). This is the test that the start
  gate, `providerBlocked`, and OTTR-1203 use today.

## Behavior

### The pick (`pickDispatchModel`, src/quotaDispatch.ts, pure)

Input: the quota limits (null when the report is absent or has an error), the
primary, the chain, and the time.

1. No limits, or the primary is not blocked: run the primary. Reason: role
   model.
2. The primary is blocked: walk the chain in order. Skip an entry that has no
   provider part, an entry that equals the primary, and a blocked entry. The
   first other entry runs. Reason: fallback because of quota, with the primary,
   its provider, and its reset.
3. No entry runs: hold. The hold time is the earliest reset over the blocked
   primary and the blocked chain entries. The hold names that entry's provider
   and window.

A report that is silent for a provider (no rows, or every row below 100%)
counts as quota left, as in the start gate today.

### Dispatch points

Each point runs the pick itself, right before it dispatches:

1. Turn start (work, merge, retro; worker and local runs), in `routeTurnRun`:
   - Early pick, before the env lends a token: a fallback replaces the
     execution model of a worker turn, or becomes the explicit `--model` of a
     local run. A hold requeues the card with the hold (as `gateUsageStart`
     does today) and stops.
   - Late re-check in `gateUsageStart` (the last await before the spawn):
     the pick runs again on the same primary and chain. When its answer differs
     from the early pick (the quota changed during the prepare awaits), the card
     goes back to the queue: held when the new answer is a hold, unheld
     otherwise, so that the next tick routes it again.
   - A queued user message still overrides a hold (the hold text promises
     it). It does not override a fallback: the turn runs on the fallback.
2. Turn settle (`stampUsageHold`), changed by OTTR-1371: a run that died at
   the usage limit gets one immediate fallback for each stop. The settle
   counts the stopped provider as blocked and takes the first chain entry on
   another provider that the report does not show blocked
   (`stopFallback`, src/quotaDispatch.ts). This is the pick that a Resume
   steer makes when the report shows the provider blocked. A silent or
   absent report counts as quota left for the other entry: the stop itself
   is the evidence against the stopped provider. The settle stamps no hold,
   the continue stays queued, and the card notice names the fallback model:
   `The run stopped at the provider's usage limit - the board continues the
   task now on the fallback model <model>. Cancel to stop it instead.`
   The settle also records the stop's known reset on the stopped turn row
   (`turns.usage_reset_at`): the earlier of the report's reset and the reset
   that the error names. It is null when neither source names one.
   The next turn start reads that notice from the previous turn row
   (`turns.error`). While the stop is in force, the start counts the stopped
   provider as blocked in the early pick and in the late re-check. The stop
   is in force until `usage_reset_at`, else until the first probe wait (30
   min) after the stop turn ended. The turn row records
   `fallback: <model> stopped at the <provider> usage limit` when the report
   names no reset for it. When no chain entry on another provider has quota
   at the start (the fallback reached its limit meanwhile), the start holds
   the card until the stop ends or until an earlier reset of a blocked chain
   entry. It never runs the stopped provider on a silent report. This hold
   has no chain key, because the refresh would release it at once on the
   silent report.
   When the chain has no such entry, or when the previous turn row carries
   the fallback notice and another provider (the fallback turn stopped too),
   the settle stamps a hold: the reported reset (the earliest over a fully
   blocked chain), else the reset named in the error, else the probe wait.
   After a fallback stop, the earlier stop's `usage_reset_at` or its current
   reported reset replaces that time when it is earlier. That hold has no
   chain key, so a third chain provider with quota does not release it. Each
   stop gets at most one fallback turn. When the earlier stop's
   `usage_reset_at` passed before the fallback turn stopped, that provider has
   quota again: the fallback stop counts as a new stop and gets its own
   immediate fallback, which goes back to the recovered provider. It does not
   hold until the later reset.
3. Check runs (review check, work check): the pick runs before each attempt,
   the retries included, on the attempt's selector and the check role's chain
   (minus the entries this check already ran). A fallback runs the attempt on
   that selector. A hold holds the card without another attempt. The reactive
   fallback of OTTR-1203 stays for a limit that the report did not show.
4. Prompt gate: the pick runs on the `plan` key before each gate model call,
   the retry included. A fallback calls the gateway with that selector (the
   rest of the chain stays the gateway's error fallback). A hold holds the card
   like the start gate, also when the limit came during the first call.
5. Retro: a retro turn is a local turn start (point 1).

### Hold role

A usage hold that a dispatch point stamps from a report that showed the
provider blocked records its chain key in the new `tasks.hold_role` column.
Holds that no report confirmed (the reset named in the error text, the probe
wait) have no chain key, and also older holds and rate-limit holds.

### Early release (`releaseUsageHolds`)

At each quota refresh (5 min), for each usage-held card with a `holdRole`:
when the refresh report has no error and the pick over that key's chain is not
a hold, the hold clears. The held provider's own model counts too: when every
candidate was full, the hold names the earliest reset, and that provider can
recover first. The scheduler starts the card at the next tick, and the start
gate picks again on a fresh report. The release for the held provider's own
recovery (OTTR-688, OTTR-880) stays as it is. A hold without `holdRole`
releases only by that rule, so a probe hold does not loop every refresh.

### Turn record

The new `turns.model_reason` column records why the turn ran on its model:
null for the role or card model, else one line, for example
`fallback: zai/glm-5.3-flash:max is at the zai 7d limit until 2026-11-29 17:50 UTC`.
`turns.model` keeps the model. The card log gets the same line. The card
drawer shows a "quota fallback" tag on the turn, with the reason as its title.

### 80% notice

The board bell shows one warning for each blocking window (provider and window)
at 80% or more with a future reset. A window at 100% counts too, because a
refresh can see a window jump from below 80% to the limit:

`The <provider> <window> quota is at 80% or more. It resets at <YYYY-MM-DD HH:MM> UTC. At the limit, new turns move to the role's fallback model.`

"Once per window": the board keeps the reset that it first saw for each
provider and window, and the text uses that reset. A rolling reset time that
moves between refreshes does not make a new warning. After that reset passes,
the next window can warn again. The text is not in src/prompts.ts.

## Store

- `tasks.hold_role TEXT` (nullable).
- `turns.model_reason TEXT` (nullable).
- OTTR-1371: `turns.usage_reset_at INTEGER` (nullable; PostgreSQL `bigint`,
  in its own numbered migration step).
- SQLite: `ProjectStore.addColumn` in `ProjectStore.open`.
- PostgreSQL: one numbered project migration step with both `ADD COLUMN`
  statements, plus the columns in the fresh DDL.

## Acceptance

- Sequence tests with the real store:
  - zai at 100% plus a chain entry with quota: the turn starts on the
    fallback, and the turn row records the model and the reason.
  - Every entry at its limit: the card holds with the earliest reset.
  - A hold ends at the next refresh when a chain entry gets quota.
- One test for each dispatch point: work turn on a worker, local turn,
  retro, settle, review check, work check, prompt gate.
- `pickDispatchModel` property test: a picked model is never blocked, a hold
  happens only when every entry with a provider is blocked, and its time is
  the earliest reset.

## Non-goals

- No change to how limits are read from providers (`fetchQuota`).
- No change to src/prompts.ts.
- No in-memory record of providers that died at the limit while the report
  was silent.

## Alternatives considered

- Make the scheduler skip a hold when the chain has quota: the scheduler is
  pure and has no quota input. A release write at the refresh gives the same
  result with a smaller change.
- Remember providers that died at the limit in memory: it covers a silent
  report, but it is lost at restart and adds shared state. Rejected.
  OTTR-1371 reads the stop from the previous turn row instead, which persists
  and names the stopped model. The stop's known reset is the
  `turns.usage_reset_at` column, so a later report that omits the provider
  does not lose it.
- Run the pick only in the late gate: a worker turn's token is lent for the
  execution model before that gate, so a late switch lends the wrong token.

## Risks

- A gated work turn reads the quota up to three times: the prompt gate, the
  early pick, and the late re-check. Each `ops.quota` call runs `omp usage`.
  Today's gate reads it once.
- The release uses the board's cached report, and the start gate a fresh one.
  When they differ, the start gate holds the card again, and the next refresh
  decides again. The loop is bounded by the 5-minute refresh.
- A fallback on a resumed session runs with an explicit `--model`. omp then
  skips the session model restore, as on today's restore-failure path.
