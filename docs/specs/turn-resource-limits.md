# Turn resource limits and supervisor host-fault checks (OTTR-1366)

Status: implemented by OTTR-1366. Builds on
[stale-turn-recovery.md](stale-turn-recovery.md) (a turn that waits on a dead
process or a stale lock) and the `/dev/null` guard of OTTR-1215
(`src/devNullGuard.ts`). Those specs stay in force. This spec adds two things:

1. Each worker run gets its own CPU share, process cap and scratch cap. With
   run cgroups on, the worker kills every process of the run when it ends.
2. The supervisor checks the hosts on each tick. It repairs the faults where a
   repair is safe, and it shows one notice for each finding with its cause.

Parts that the first design also had are on the follow-up card OTTR-1395:
see "Moved to a follow-up card".

## Incidents of record (2026-11-22 to 2026-11-29)

- The worker `/tmp` (20 GB) became full two times. Each turn then failed with
  `ENOSPC` until the operator deleted old entries.
- Orphaned mutation and test-server processes ran at 100% CPU for hours after
  their turn died (OTTR-1244, ALAT-219). The load reached 257 on 24 CPUs.
- 648 `sync` processes hung in D state on a dead FUSE mount. Only a Docker
  restart cleared them. Each `bun test` run added about 5 more (OTTR-1282).
- A dangling link in the board home stopped 20 merges (OTTR-1355).
  `/dev/null` became a regular file (OTTR-1215).

## Measured values of normal turns

Measured on 2026-11-29 in this worker container (24 CPUs, cgroup v2, load
average 3 to 8). The tool sampled the process tree of the command once each
second (`/proc/<pid>/stat`: process count, thread count, CPU ticks) and the
size of the command's `TMPDIR`. The script was a throwaway sampler, outside
the repository. A sample each second misses short bursts, so the peaks are
floors.

| Command | Tree | Wall | Peak processes | Peak threads | CPU mean | CPU p95 | CPU peak | Peak `TMPDIR` |
|---|---|---|---|---|---|---|---|---|
| `bun run check` | 9b6a8f84 | 8 s | 6 | 52 | 4.7 cores | 14.1 cores | 15.5 cores | 15 MiB |
| `bun test --timeout=20000` (8,977 tests) | 9b6a8f84 | 606 s | 143 | not sampled | 0.78 cores | 1.6 cores | 3.2 cores | 1,589 MiB |
| `bun test --timeout=20000` (9,030 tests) | this change | 910 s | 63 | 146 | 0.55 cores | 1.3 cores | 3.2 cores | 1,189 MiB |

A third suite run, while files changed under it, peaked at 254 processes and
286 threads. This is the highest count seen.

A mutation run was not measured here: AGENTS.md forbids
`bun run test:mutation` in a work turn. The recorded numbers
(`scripts/stryker-base.mjs:115-129`) are: concurrency is half of the host CPUs,
with a cap of 24 slots. Each slot is one `bun test` child of about 300 MiB.
Each slot runs only the tests that cover its mutant. A mutation run at 24 slots
thus needs about 12 CPUs and, as an estimate, 24 times the thread count of one
`bun test` process plus the children of its tests. This estimate is not
measured.

## Part 1: per-run limits on the worker

### Limits and defaults

| Limit | Env (worker daemon) | Default | Reason |
|---|---|---|---|
| CPU cap | `OTTR_RUN_CPU_MAX` (CPUs, decimal) | half of the host CPUs, at least 2 | A mutation run uses half of the CPUs by design. `check` bursts above it for seconds only. |
| CPU share | none | `cpu.weight` 100 (kernel default) | Two busy runs share the CPU equally. |
| Process cap | `OTTR_RUN_PIDS_MAX` (tasks) | 4096 | The kernel counts threads. The highest suite peak was 286 threads. The cap leaves room for a mutation run. |
| Scratch cap | `OTTR_RUN_SCRATCH_MAX` (bytes, or `8g`/`512m`) | 8 GiB | The full suite peaked at 1.6 GiB of `TMPDIR`. |

An env value that does not parse makes the worker log one line at boot and use
the default. `0` turns that one limit off.

### Mechanism

- **Boot** (`bootRunCgroups`, `src/runLimits.ts`): the worker daemon checks
  that `/sys/fs/cgroup` is a writable cgroup v2 root of a private cgroup
  namespace (`/proc/self/cgroup` is `0::/`), and that the `cpu` and `pids`
  controllers are available. It moves every process of the root cgroup into
  `ottr-daemon/`, enables `+cpu +pids` in the root `cgroup.subtree_control`,
  creates `ottr-runs/`, and enables `+cpu +pids` there too. When a check
  fails, run cgroups stay off. The daemon logs the reason, and every
  host-fault report carries it (finding `limits-off`). Leftover cgroups under
  `ottr-runs/` from an earlier daemon are killed and removed at boot.
- **Spawn**: with run cgroups on, the worker creates
  `ottr-runs/<run-id-segment>-<random>/`, writes `pids.max` and `cpu.max`
  (`<quota> 100000`), and spawns the run through a gate:
  `/bin/sh -c 'read -r _ <&3 || exit 125; exec 3<&-; exec "$0" "$@"' <omp> <argv...>`
  with a fourth stdio pipe. The gate shell already runs as the turn uid. The
  daemon writes the gate pid into the cgroup's `cgroup.procs`, then writes one
  line to the pipe. Only then does the gate `exec` omp. So omp and every
  process that it starts are in the run cgroup from the first instruction.
  When the move fails, the daemon kills the gate, removes the cgroup and the
  scratch, and answers `500 run cgroup: <cause>`. The run never starts
  unlimited when limits are on.
- **Run tag**: every run's env carries `OTTR_RUN_TAG=<run-id-segment>-<random>`.
  The run cgroup has the same name.
- **Scratch cap**: a per-run watch sums the regular-file bytes of the run's
  `TMPDIR` every 5 s (`SCRATCH_POLL_MS`, `sumFileBytes` in `src/tmpsweep.ts`),
  and the run end samples one more time. Above the cap, the worker stops the
  run: it kills the run's processes (below) and sets `limitStop` on the
  result, for example
  `scratch dir holds 8.2 GiB, above the 8 GiB cap (OTTR_RUN_SCRATCH_MAX)`.
  No other run is touched. A run that writes past the cap and exits before
  the next sample still ends with `limitStop`.

  **Limit (operator decision of 2026-11-30):** the cap is a stop rule, not a
  quota, and the workers get no new privilege for it. A write burst inside
  one 5 s sample can pass the cap before the stop. The worst case is the
  20 GB `/tmp` fallback (used when the project has no turn-homes scratch
  parent): one burst there can fill it and fail other runs on that worker
  until the run stops and its scratch goes. A quota or a size-capped
  directory for each run needs `CAP_SYS_ADMIN` (`mount`, `quotactl`) or an
  unprivileged user namespace. The worker container has neither: Docker's
  default seccomp profile refuses `unshare -Urm` (probe of 2026-11-29:
  `unshare failed: Operation not permitted`, `CapEff` 0).
- **Run end**: the run ends when its own process exits (the `exit` event),
  or on cancel or scratch stop, which make it exit. The end never waits for
  the output pipes' `close`: a descendant that inherited stdout or stderr
  holds them open after the run's process is gone. With run cgroups on, the
  worker first kills every process of the run: it writes `1` to
  `cgroup.kill` (kernel 5.14 and later, else `SIGKILL` to each pid in
  `cgroup.procs`) and removes the cgroup when it is empty. The kill closes
  the inherited pipes, and the stdout tail drains. With run cgroups off, the
  worker kills no process past omp (moved, see below). A pipe that is still
  open after 5 s (`RUN_DRAIN_MS`) belongs to a process that no kill reached:
  the worker closes it, and the result's stderr tail says so. Then the lease
  and the run's scratch go. A detached run (`/detach`) keeps its processes
  until its own process exits.
- **Process cap hit**: at run end, a `pids.events` `max` count above zero adds
  one stderr line: `ottr run limit: the run reached its process cap
  (pids.max=<n>) <m> times`. The run itself decides whether a failed fork
  fails it.

### Result and classify

The worker's done sentinel (and a detached result) carries
`limitStop?: string` when the scratch cap stopped the run. The board's
classify rule `runLimitRule` (`src/runner.ts`) parks the card at
`needs_you` with this reason:
`The run stopped at its run limit: <limitStop>. Free space or raise the limit on the worker, then reply.`
A rule without auto-continue is right here: the same turn hits the same cap
again. The text is board text, not `src/prompts.ts` wording. A detached run
(`/detach`) settles through `src/turn.ts` instead of classify: both detached
settle paths (`rebindDetachedRestart` at boot recovery and
`settleDetachedWatcher` on a later sweep) read `result.limitStop` and park
the card at `needs_you` with the same reason (`runLimitReason`), not the
automatic restart resume.

### Compose

The worker services get `cgroup: private` and
`security_opt: [writable-cgroups=true]` (Docker Engine 28.0 and later,
moby/moby#48828). The option mounts the container's own cgroup subtree
writable. It does not give access to other cgroups or `privileged` mode.
Podman and an older Docker do not know the option: there, the operator removes
the line, run cgroups stay off, the run tag and the scratch cap still work, and
the board shows the `limits-off` finding.

## Part 2: supervisor host-fault checks

### Worker side: `POST /hostfaults`

A new worker endpoint, with the worker token like `/sweep`. Each call runs
the checks and the safe repairs. The answer is a `HostFaultReport`
(`src/hostFaults.ts`):

```ts
interface HostFaultReport {
	host: string; // os.hostname()
	runLimits: { enabled: boolean; reason: string | null };
	tmp: { freeBytes: number; totalBytes: number; usedRatio: number } | null; // null: statfs failed
	leftovers: { pid: number; command: string; cgroup: string; killed: boolean }[];
	stuckSync: { pid: number; ageS: number; command: string; mounts: string[] }[];
	devNull: { broken: boolean; repaired: boolean; notice: string | null };
}
```

`collectHostFaults(opts)` computes it. Every input is injectable: `procRoot`,
`tmpRoot`, the statfs reader, `runsCgroupDir`, `liveCgroups`, the cgroup kill,
the `/dev/null` guard and the clock. The checks:

| Check | Rule | Repair |
|---|---|---|
| Worker `/tmp` | used share above 90% (`TMP_USED_LIMIT = 0.9`) | None: notice only. The worker deletes nothing in `/tmp` by itself. The finding tells the operator to free space by hand. |
| Processes of ended runs | a cgroup under `ottr-runs/` that is not a live run's cgroup | `cgroup.kill`, then `rmdir`. Each killed pid is reported. |
| Hung `sync` | `/proc/<pid>/stat` state `D`, comm `sync`, age above 10 min (`STUCK_SYNC_MS`) | None: notice only. A D-state process cannot be killed. The notice names the FUSE mounts (`fuse*` types in `/proc/self/mountinfo`) as the likely cause. |
| `/dev/null` | not a character device 1:3 | `devNullGuard.check()` (the OTTR-1215 repair). |

### Server side

The server adds checks of its own host to the same tick:

- `/dev/null` of the server: `devNullGuard.check()`.
- Hung `sync` processes on the server (the same scan).
- Dangling links that a merge reads (`danglingBoardLinks`,
  `src/boardHomeLinks.ts`): the walk lists every symlink under the board home
  roots that `prepareMergeHome` copies (`CONFIG_ROOTS` and the agent
  databases, `src/mergeHome.ts`) whose target does not exist. It does not
  follow links into directories. It stops after 20,000 entries and then
  reports the cap as a finding. Notice only (gate assumption below): the
  notice names the link and its target, because the safe target is unknown.

### Supervisor pass and notices

`hostFaultPass()` runs once on each normal tick, after the worker sweep (a
manual tick skips it, like the sweep). For each worker URL it calls
`ops.hostFaults(url, token)`, then runs the server checks.
Each result becomes zero or more findings:

```ts
interface HostFault {
	key: string; // stable identity of the finding
	host: string; // worker hostname, or "server"
	kind: "tmp" | "leftovers" | "stuck-sync" | "devnull" | "dangling-link" | "limits-off" | "check-failed";
	text: string; // one line: the fault, its cause, and the repair or the operator action
	repaired: boolean;
	at: number; // first seen
}
```

- **One notice for each finding**: the supervisor keeps findings by `key`. A
  key seen for the first time logs one `supervisor: host fault: <text>`
  console line. A key that stays present logs nothing more.
- A condition finding (`tmp` above 90%, `stuck-sync`, `dangling-link`,
  `limits-off`, `check-failed`) stays while the next tick still sees it, and
  goes when the fault goes.
- A repair finding (killed processes of ended run cgroups, a repaired
  `/dev/null`) stays for 24 hours (`REPAIR_NOTICE_MS`) and then expires. Its
  key names the repair (for example the killed pids), so a new repair is a
  new notice.
- A worker that does not answer becomes a `check-failed` finding with the
  error. It is never a silent skip.

The board shows the findings in two places:

- `StateResponse.hostFaults: HostFault[]` (`GET /api/state`).
- `StateResponse.warnings`: one bell advisory line for each finding (the
  `text`). The server's own `devnull` finding is the one exception: the
  OTTR-1215 guard notice already shows it in the bell, so a second line would
  repeat it.

### Board report

`.agents/skills/check-ottr-board/scripts/board-report.ts` reads
`hostFaults` from `GET /api/state` and prints a `## Host faults` section:
one line for each finding, `- <host> <kind>: <text>` with `(repaired)` for a
repair finding, or `none` when the list is empty. A board that does not send
the field (an older server) prints `unknown (the board sends no hostFaults)`.

## Acceptance

- Tests (`src/runLimits.test.ts`, `src/workers.test.ts`):
  - A run that forks past its process cap fails alone: on a host with
    writable cgroups, the real test spawns two runs and one fork bomb hits
    the cap while the other run ends with exit 0. On a host without them, the
    test checks the per-run cgroup files in a fake cgroup root, and the host
    drill below runs the real case.
  - A full scratch dir fails only its own run: two real runs, one writes past
    a small scratch cap. That run ends with `limitStop`. The other run ends
    with exit 0 and no `limitStop`. A run that writes past the cap and exits
    before the first sample also ends with `limitStop`.
  - A descendant that inherited the run's stdout and stderr does not keep the
    run open: the run ends on its own process exit, the pipes are cut off
    after the drain window, the stderr tail names it, and the stream ends long
    before the descendant would end by itself.
- Drills, one for each supervisor check (tests that plant the real fault
  where the container allows it):
  - `/tmp` above 90%: a statfs reader that reports 95% used and a temp root
    with a `run-*` dir that looks ended by name, age and marker, holding a
    live Unix listener's socket. The report says 95% used, nothing is
    deleted, and the listener still accepts a connection.
  - Processes of ended runs: a fake `ottr-runs/` with a live and an ended run
    cgroup. Only the ended cgroup is killed and reported.
  - Hung `sync`: a fixture `/proc` with a `sync` process in state `D` that
    started 11 minutes ago and a FUSE mount in `mountinfo`. The finding names
    the mount and nothing is killed.
  - `/dev/null`: a regular file at the guard's device path. The guard keeps
    it aside and recreates the device (`mknod` needs root; the test injects
    the exec op, as `src/devNullGuard.test.ts` does).
  - Dangling link: a real dangling symlink in a temporary board home under
    `.omp/agent`. The finding names the link and its target.
  - Supervisor: two ticks over the same finding log one console notice, and
    a repaired finding expires after 24 hours.
- `scripts/drill-run-limits.ts`: a host-runnable drill for a worker container
  with writable cgroups. It starts the worker daemon code path with a small
  process cap, runs a fork bomb and a normal run side by side, and prints
  `PASS`/`FAIL` for each case. Run it as in docs/WORKERS.md, "Run limits".

## Moved to a follow-up card (OTTR-1395)

The pre-merge check sent this card back four times on these parts, and the
operator moved them to OTTR-1395 on 2026-11-30. This card does not ship them:

- The run-end kill of the run's processes when run cgroups are off (by
  `OTTR_RUN_TAG` in `/proc/<pid>/environ`). Without run cgroups, the run end
  now kills no process past omp.
- Scratch removal only with proof that no process uses the scratch (the
  `heldScratch` record). The run's scratch now goes at run end without a
  check.
- The full-`/tmp` repair. The `/tmp` check is now a notice only.
- The `/hostfaults` kill of tagged leftover processes of ended runs. The
  check now kills only processes in leftover run cgroups.
- The cross-uid process scan (`src/procScan.ts`, removed).

## Non-goals

- Host disk compaction (a host task).
- Limits on server-local runs (`src/runner.ts` without workers) and on the
  microVM runner, which has its own pids cap (`docker/ottr-vm-init`).
- A memory limit for each run: the container's `mem_limit` and the OOM rule
  (docs/specs/worker-oom-continue.md) stay as they are.
- Automatic removal or re-pointing of a dangling link.
- Killing a D-state process.

## Gate assumptions used

- A dangling link in the board home gets a notice only, which names the link
  and its target. No automatic removal, because the safe target is unknown.

## Alternatives considered

- **Move the omp pid into the cgroup after `spawn()` returns**: rejected. omp
  can fork before the move, and those children stay outside the run cgroup.
- **`RLIMIT_NPROC` for the process cap**: rejected. The limit counts all
  processes of the uid, and all runs of one project share the project uid
  (OTTR-994). One run would fail its siblings.
- **A size-capped tmpfs or a loop device for each run's scratch**: rejected.
  Both need `CAP_SYS_ADMIN` in the worker container.
- **Kill by process group at run end**: rejected. OTTR-1244 leftovers left the
  group (`setsid`) and were reparented to pid 1.
- **Infer a run's end or a path's owner from side signals** (rejected after
  four review rounds): the first design ended a run on its pipes' `close` and
  let the `/tmp` repair pick "ended runs' entries" by name, age, `.live`
  marker and `/proc` holds. Later designs found a run's processes by the
  `OTTR_RUN_TAG` in `/proc/<pid>/environ`, also through a helper that read
  `/proc` as each uid. Every one of these failed a real probe: an inherited
  stdout keeps the pipes open, a listening Unix socket shows in no fd link,
  and a root daemon without `CAP_SYS_PTRACE` cannot read another uid's
  `environ` (`EACCES`). The shared premise was "a `/proc` scan by the daemon
  can prove which processes and paths belong to a run". It is false. On this
  card, the run cgroup is the only proof of ownership that any cleanup uses.

## Risks

- A burst inside one 5 s sample can pass the scratch cap (see "Limit"
  above). The worst case is the 20 GB `/tmp` fallback, which one burst can
  fill. The `/tmp` host check and the board's tmp-full hold stay the second
  line.
- With run cgroups off (Podman, Docker before 28.0), the run end kills no
  process past omp, and a leftover process of the run keeps running. The
  `limits-off` finding makes this state visible. The follow-up card OTTR-1395
  owns this case.
- The `/tmp` check is a notice only. A full `/tmp` stays full until the
  operator frees space. The pre-existing hourly sweep (24 h age rule,
  OTTR-754) still runs.
- `cpu.max` throttles a `check` burst above the cap. The measured burst lasts
  seconds, so the cost is small.
