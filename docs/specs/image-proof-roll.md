# The update's image gate: CI result, keep tags, idle rule

The hourly deploy never moves a container until it knows the new images are good.
GitHub already runs the complete suite in the built image on every push (the job
`Root suite (uid 0)` in `.github/workflows/ci.yml` builds `Dockerfile.worker`
without a cache). The deploy reuses that result instead of running the suite a
second time on the host. One answer covers the workers, the vm-runner, and the
server, because all three build from the same commit.

## The CI gate

After the builds and before the first container change (the sidecar deploys),
the updater asks `gh` in the server container for ci.yml's run of the commit the
build holds, all jobs (`gh run list --workflow ci.yml --commit <sha> --limit 1
--json conclusion,status,url`). Four states:

1. **Green**: the deploy goes on as today.
2. **Still running**: the updater asks again every 60 seconds, for at most 25
   minutes. Then it ends the run with a log line; the next hourly run asks
   again. Nothing moved on the host in the meantime.
3. **Red**: the updater keeps the old stack, logs the run URL, and writes the
   canary-rollback record (`state: "failed"`), which the board already shows as
   its failed-update notice. A later green commit clears the record the normal
   way: the next successful roll removes it.
4. **No answer** (no `gh`, no login, no network, an answer that does not
   parse): the updater keeps the old stack and logs what is missing.

A stopped vm-runner waits behind the same answer, because the gate precedes
every container change.

## Keep tags before the prune

Before the run-end prune, the updater tags every image that any container of
the Docker daemon uses — stopped containers and other projects included — with
`ottr-keep:<first 12 characters of the image id>`, and removes the `ottr-keep`
tags that no container uses any more, so the next prune reclaims them. Under
the containerd image store an image that a container uses but that no tag names
counts as dangling, and a prune deletes it — that is how the 2026-12-26 roll
lost the rollback target. With the tags, a used image cannot disappear, so the
rollback stop ("cannot be kept for the rollback") stays as it is; there is no
fallback roll. A failed pass (a `ps`, `inspect`, `images`, or tag failure)
skips the prune for that run: a kept-back prune is safe, a wrong prune is not.
A failed removal of an unused keep tag only logs.

## The idle rule's preparing count

`runnerTurns()` in `src/turn.ts` counts `preparing` claims only when no live
run covers them: a key in `preparing` for which `running` holds neither the key
nor its `:check` or `:workcheck` key. A dispatch still in progress and a merge
settle awaiting its git — the root test gate among it — keep their claim, so
the updater's busy rule still sees them. A run the live counters already carry
does not block a second time through its claim.

## Non-goals

No suite run on the update host; no new GitHub workflow; no proof records; no
fallback for a missing previous image.

## Host-side checks only the operator can run

```sh
# The gate's ask, as the updater runs it in the server container:
docker compose exec -T server sh -c \
  'gh run list --workflow ci.yml --commit <sha> --limit 1 --json conclusion,status,url'
# The keep tags on the daemon, and that every running container's image is kept:
docker images ottr-keep --format '{{.ID}} {{.Repository}}:{{.Tag}}'
for c in $(docker ps -aq); do docker inspect -f '{{.Image}}' "$c"; done
# A dry run of what the prune would remove (never run without the keep pass):
docker images -f dangling=true --filter label=ottr.image=worker -q
```
