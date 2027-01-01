# 0018. Listed projects can use the graphics card of a Windows host

Date: 2027-01-01

## Status

accepted (OTTR-1696). The user accepted the risk on 2026-12-30, for one project.

## Context

A game project draws its test pictures in its work turns. Without a graphics card, each
hidden game uses 5 to 14 processor cores and up to 8 GB of memory. On 2026-12-30 the host
was at 99 % load, and 12 cards waited for the test slot. On 2027-01-01 two such games
filled the 12 GB of one worker.

Docker Desktop on Windows can pass the graphics device `/dev/dxg` into a container. Docker
creates it open for every user of the container, and the turns of all projects share the
two worker containers.

## Decision

- The device comes with a compose file of its own, `docker-compose.gpu.yml`. Only the
  override file of a host includes it. The normal stack does not change.
- `OTTR_GPU_PROJECTS` names the projects that can open the device. The default is none.
- At each start, before it accepts a turn, the worker closes the device (mode 0600) and
  adds one access entry for the turn uid of each listed project (`src/gpuDevice.ts`). The
  Debian package `acl` gives `setfacl` for this.
- After an error, the device stays closed for every project, and the worker starts. Only a
  worker that cannot close the device, for example without root, does not start.

## Alternatives considered

- `--gpus all`: not necessary for `/dev/dxg`, and it opens the device for every project.
- A group for the device: turns run without supplementary groups, on purpose.
- The attribute `system.posix_acl_access` through libc: no package, but about 200 more
  lines of code for the encoding and the calls.

## Consequences

- The device is a path from a turn to the graphics driver of Windows. A fault in that
  driver can let a turn of a listed project out of its container (R5-1 in
  `docs/WORKERS.md`).
- Nothing limits the graphics memory or the graphics time of a turn. The desktop of the
  host uses the same card.
- Merge turns and microVM turns have no device. A project always needs a way without it.
