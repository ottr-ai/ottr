# Requeue a merge when its verified base advances

OTTR-1453. The merge settle's server fast-forward refuses when the local target
branch and the verified integration head diverged. Today the card parks with
"the target branch main cannot fast-forward to the integration head" even when
the refusal is the normal interleaving: another card's merge landed and pushed
while this card was merging, so `main` advanced to the trusted origin tip and
the verified head can no longer fast-forward it (OTTR-1438, OTTR-1444). A
manual reply restarts each such merge by hand.

## Behavior

When a merge settle's `serverMergePush` fails with the fast-forward refusal —
the board's own `serverFastForward` ran `git merge-base --is-ancestor` in the
main checkout and both directions failed — the settle runs one proof. The proof
reads trusted Git facts only, never the error string:

1. The failure carries the board's structured `ffRefused` fact (set at the
   refusal site in `serverFastForward`), not a parsed message.
2. The project pins an origin URL.
3. A fetch of the target branch from the pinned URL succeeds.
4. No main hold latch is active (`getMainHoldTip() === null`).
5. The main checkout is clean (`git status --porcelain` empty).
6. The local target ref sits exactly at the fetched `origin/<target>` tip.
7. That origin tip is not an ancestor of the verified head: the fetched tip
   carries commits the verified head lacks. The verified head is the linked
   worktree's HEAD, else the task branch tip — the same head
   `integrationSha` names.

When every step proves, the settle requeues the merge turn: the card goes to
`merging`/`queued` with a supervisor-authored prompt (the OTTR-510 rebase-turn
shape). The prompt tells the merge agent to rebase the card branch onto
`origin/<branch>` in its own worktree, run the gates again, and report
integrated. The next settle's normal fast-forward then lands the rebased head
and the push publishes it. The requeue itself writes no main ref, no receipt,
and no main base: only the fetch's remote-tracking ref moves and the task row's
`pushRetries` and pending prompt change.

The requeue is bounded: the card's existing `pushRetries` counter (the shared
OTTR-510 automatic origin-move recovery budget, `MERGE_PUSH_RETRIES = 2`) gates
it. After two automatic requeues the card parks with the existing fast-forward
reason. The bound is per card across both recovery kinds, not re-armed per
head: each queued rebase turn mints a new verified head, so a per-head budget
would allow unbounded requeues while origin keeps advancing. Two per card
meets the accepted bound (two requeues for the repeated race, then park) and
cannot loop.

## Guard: the proof is absent

Every failed proof step keeps today's park (`merging`/`needs_you` with the
fast-forward reason); no retry budget is spent:

- No pinned origin URL, or the fetch fails: park. The fetch failure rides the
  park reason through the existing `recheckError` field.
- A main hold latch is active: park. An unexplained tip stays unexplained; the
  requeue must not bypass the latch.
- Dirty main checkout (porcelain status non-empty): park. No requeue may run
  over uncommitted changes and no step discards them.
- Local target ahead of origin (a local-only commit, so the target does not
  match the fetched tip): park. The refusal is then a local fault, not an
  origin advance.
- Verified head or a ref read fails: park, fail closed.
- A hold-approved merge (`holdTip` set by the merge-hold audit): park. The
  approval binds a push set audited against the old tip; rebasing onto a moved
  origin changes that set, so it must not auto-requeue.
- The origin tip is an ancestor of the verified head (another writer already
  landed the head): park. Nothing needs a rebase.

The OTTR-465 push retry is skipped for a fast-forward refusal: no push ran, so
the "origin did not move" retry cannot help and would only wait and repeat the
refusal. The OTTR-394/510 rejected-push recovery is unchanged.

## Acceptance checks

A real Git fixture: a bare origin, a project checkout cloned from it, a card
branch with one verified commit, then origin advances (another card's merge
lands and pushes; the checkout's `main` moves to the same tip).

1. The merge settle requeues the card: `merging`/`queued`, `pushRetries` 1,
   the prompt names the rebase instruction, no main ref moved, no receipt
   written, worktree kept.
2. The requeued turn runs the normal merge verification: the agent rebases,
   gates, reports integrated; the board fast-forwards `main` to the rebased
   head and pushes it; the card lands done with `origin/main` at the rebased
   head.
3. A dirty main checkout parks with the existing reason and keeps the changes.
4. A main checkout ahead of origin parks with the existing reason and keeps
   the local-only commit.
5. An unreadable origin parks with the existing reason; the budget stays 0.
6. A stale receipt (the standing receipt names a pre-advance tip) neither
   blocks the requeue nor gets rewritten: the proof reads Git facts, not the
   receipt.
7. An active hold parks: a planted main hold latch at requeue time, and a
   hold-approved merge whose fast-forward refused.
8. A repeated race requeues twice (retries 1 and 2), then parks with the
   existing reason on the third refusal.

## Non-goals

- No change to auth, no force-push, no weakened merge gate.
- No change to `src/prompts.ts` (the requeue prompt lives beside
  `recoverMergePush` in `src/turn.ts`).
- No rebase, reset, or merge of `main` during the requeue itself.
- No handling for the rejected-push path (OTTR-394/510 unchanged) or for
  PR-mode ships.

## Alternatives considered

- Detect by parsing the "cannot fast-forward" error string: rejected — the
  task text requires trusted Git facts, and a quoted marker can forge the
  input.
- Inline automatic rebase in the settle (the OTTR-510 converged path): the
  task text requires a queued retry that starts normal merge verification, so
  the agent re-runs the gates against the new head itself.
- A new per-head retry budget column: rejected — the tasks table change needs
  both store migrations, and a per-head budget re-arms on every rebase, which
  lets origin's advance loop the card. The shared `pushRetries` budget is
  strictly safer.

## Risks

- The fetch between the refusal and the proof widens the race window: a second
  advance between the proof and the queued turn is caught by the queued
  turn's own settle, which re-runs the same refusal handling.
- The proof's fetch writes only `refs/remotes/origin/<branch>`; a worker
  cannot read it, and the queued turn re-fetches before it starts (the
  OTTR-510 queue behavior), so a forged tracking ref cannot pass the proof for
  a later turn.
- `pushRetries` is shared with the OTTR-510 budget: a card that consumed
  push-rejection retries parks sooner on a later fast-forward refusal. Both
  failures are the same family (origin moved while merging), and the park
  names the reason.
