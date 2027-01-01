# The update's image gate: CI result, keep tags, idle rule

The hourly deploy never moves a container until it knows the new images are good.
GitHub runs the complete suite in the built image on every push (the job
`Root suite (uid 0)` in `.github/workflows/ci.yml` builds `Dockerfile.worker`
without a cache), and the board already watches that run: the supervisor's
`ciBranchPass` reads the newest finished ci.yml run of the target branch with
the board's own login. The deploy reuses the board's answer instead of asking
GitHub again. One answer covers the workers, the vm-runner, and the server,
because all three build from the same commit.

## The CI gate

After the builds and before the first container change (the sidecar deploys),
the updater reads GET /api/drain, which carries `ciRed`: the text of the
red-CI finding for the root-gate project (`ROOT_GATE_PROJECT` in
`src/rootTestGate.ts`), persistent or not, and null without one.

1. **A text**: the run stops with one log line — that text and "the stack
   keeps the old version" — and exit 1, as for the other stops.
2. **Null, a field the board lacks, or no board**: nothing changes, and the
   update goes on as today.

A stopped vm-runner waits behind the same answer, because the gate precedes
every container change. The board shows the red CI itself as a warning, so the
updater writes no notice of its own. The known limit: the run of the newest
commit can still be in progress; its red result stops the next hourly update.

## Keep tags before the prune

Before the run-end prune, the updater tags every image that any container of
the Docker daemon uses — stopped containers and other projects included — with
`ottr-keep:<full 64-character image id>`, and removes the `ottr-keep` tags
that no container uses any more, so the next prune reclaims them. Deduplication
and comparison use the full id, so images that share a prefix each get their
own tag, and an inspect that answers without a full id stops the pass. Under
the containerd image store an image that a container uses but that no tag
names counts as dangling, and a prune deletes it — that is how the 2026-12-26
roll lost the rollback target. With the tags, a used image cannot disappear,
so the rollback stop ("cannot be kept for the rollback") stays as it is; there
is no fallback roll. A failed pass (a `ps`, `inspect`, `images`, or tag
failure) skips the prune for that run: a kept-back prune is safe, a wrong
prune is not. A failed removal of an unused keep tag only logs.

## The idle rule's preparing count

`runnerTurns()` in `src/turn.ts` counts `preparing` claims only when no live
run covers them: a key in `preparing` for which `running` holds neither the key
nor its `:check` or `:workcheck` key. A dispatch still in progress and a merge
settle awaiting its git — the root test gate among it — keep their claim, so
the updater's busy rule still sees them. A run the live counters already carry
does not block a second time through its claim.

## Non-goals

No suite run on the update host; no proof per image; no host commands for the
gate; no new GitHub workflow; no fallback for a missing previous image.
