# Turn resource limits and supervisor host-fault checks (OTTR-1366)

Status: implemented by OTTR-1366. Builds on
[stale-turn-recovery.md](stale-turn-recovery.md) (a turn that waits on a dead
process or a stale lock) and the `/dev/null` guard of OTTR-1215
(`src/devNullGuard.ts`). Those specs stay in force. This spec adds two things:

1. Each worker run gets its own CPU share, process cap and scratch cap. With
   run cgroups on, the worker kills every process that the run left, and it
   removes the run's scratch only once the cgroup proves that no process of
   the run lives. With run cgroups off, the worker kills nothing past omp and
   keeps the scratch, and the result's workerNotes say so.
2. The supervisor checks the hosts on each tick. It repairs the faults where a
   repair is safe, and it shows one notice for each finding with its cause.

The cleanup design follows the operator decision of 2026-11-30 (OTTR-1395):
a scan of `/proc` cannot prove which processes belong to a run. A root
daemon without `CAP_SYS_PTRACE` (Docker's default) cannot read another uid's
`/proc/<pid>/environ` or fd links, a same-uid helper does not fix all cases
(non-dumpable processes, a non-root daemon), and a listening Unix socket
shows in no fd link at all. The run cgroup is the only ownership proof.
Without it, cleanup does not run, and the result's workerNotes and the
finding say so. See "Alternatives considered".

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
- **Run tag**: every run's env carries `OTTR_RUN_TAG=<run-id-segment>-<random>`,
  and the run cgroup has the same name. The tag identifies the run's
  processes in logs and dumps. It is not a cleanup proof: an environ read
  cannot prove which processes belong to a run (see the operator decision
  above), so no cleanup path reads it.
- **Daemon dir**: the spawn sets `OMP_DAEMON_DIR` to an `omp-daemon` dir inside
  the run's own `TMPDIR` scratch (OTTR-1605). omp's default
  (`$HOME/.omp/run/daemon`) lands in the project's shared turn home, which the
  layer copies' `.omp/run` links share. A second run of the project would
  attach to the first run's daemon, and the first run's end (the cgroup kill,
  then the scratch removal) would kill it mid-turn. Each run starts its own
  daemon inside its own cgroup and scratch.
- **Ownership proof**: the run cgroup is the only proof of which processes
  belong to a run. The kernel tracks the membership: a run's first process
  enters the cgroup before its first instruction (the spawn gate), and every
  descendant inherits it. `cgroup.procs` empty after the run-end kill is
  the proof that no process of the run lives. `src/procScan.ts` and the
  `/proc` scans it fed (tag lookup, held-path lookup, unreadable report)
  are removed; no cleanup path reads another process's `/proc` state.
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
  holds them open after the run's process is gone. At the end, the worker
  kills the run's processes. With run cgroups on, it writes `1` to
  `cgroup.kill` (kernel 5.14 and later, else `SIGKILL` to each pid in
  `cgroup.procs`) and removes the cgroup when it is empty. The kill closes
  the inherited pipes, and the stdout tail drains. With run cgroups off, the
  worker kills nothing past omp: no scan can prove which processes belong to
  the run, so the result carries that fact as one workerNotes line. A pipe
  that is still open after 5 s (`RUN_DRAIN_MS`) belongs to a process no kill
  reached: the worker closes it, and the stderr tail says so (a rare fault,
  like the cap-hit line). A detached run (`/detach`) keeps its processes
  until its own process exits.
- **Worker notes**: the daemon's own run-end facts ride the done sentinel's
  `workerNotes` (and a detached result's `workerNotes`), never omp's stderr:
  classify's no-stderr death rules need an exact stderr, and a notice on
  every cgroups-off run would turn a silent provider rejection into a
  `needs_you`. The client logs each note in the run's log (`! ...` lines) and
  carries `workerNotes` on the run result. The rare fault lines (a pipe
  holder the kill could not reach, a cap hit, a failed kill, a cgroup that
  stayed busy at run end) keep their place on the stderr tail.
- **Scratch removal**: after the kill, the worker removes the run's scratch
  only when the run cgroup proves that no process of the run lives
  (`cgroup.procs` empty). Else the worker records the scratch in its own
  list of ended runs (`heldScratch`), keeps it, and adds one stderr line
  that names the cause. Without run cgroups there is no proof, so the
  worker never removes the scratch at run end: the result's workerNotes get
  one line that names the scratch and the reason. The pre-existing aged
  sweep (`sweepTmpDirs`, the 6 h rule of OTTR-754, OTTR-1710) stays the second
  line
  for scratches that a run without cgroups leaves. The `/tmp` repair
  (below) removes a recorded scratch once its cgroup is empty.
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
	tmp: {
		freeBytes: number;
		totalBytes: number;
		usedRatio: number; // after the sweep when one ran
		usedRatioBefore: number;
		swept: { name: string; bytes: number }[];
	} | null; // null: statfs failed
	leftovers: { pid: number; command: string; cgroup: string; killed: boolean }[];
	stuckSync: { pid: number; ageS: number; command: string; mounts: string[] }[];
	devNull: { broken: boolean; repaired: boolean; notice: string | null };
}
```

`collectHostFaults(opts)` computes it. Every input is injectable: `tmpRoot`,
the statfs reader, `removeEndedScratch`, `runsCgroupDir`, `liveCgroups`, the
cgroup kill, the `/dev/null` guard and the clock. The checks:

| Check | Rule | Repair |
|---|---|---|
| Worker `/tmp` | used share above 90% (`TMP_USED_LIMIT = 0.9`) | `removeEndedScratch`: the daemon removes the scratch dirs in its own list of ended runs (`heldScratch`) whose run cgroup is now empty. The check never selects a path by itself: no name, age or marker rule can prove that no live process uses a path (a listening Unix socket shows in no fd link). Without run cgroups no recorded scratch ever reaches the proof, so the repair removes nothing there. When the share stays above 90%, the finding stays and tells the operator to free space by hand. |
| Cgroups of ended runs | A cgroup under `ottr-runs/` that is not a live run's cgroup | `cgroup.kill`, then `rmdir`. Without run cgroups there are no run cgroups, so there is nothing to kill; the `limits-off` finding makes that state visible. |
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
  follow links into directories. It stops after 100,000 entries and then
  reports the cap as a finding. Notice only (gate assumption below): the
  notice names the link and its target, because the safe target is unknown.
- Alate reach (OTTR-1476): when an Alate URL is set, the tick runs the shared
  `/health` probe. A failure is the `alate-unreachable` condition finding. When
  the name does not resolve (`ENOTFOUND`, `EAI_AGAIN`), the server is not on
  the Docker network of the alate service. The finding then names that network
  (env `ALATE_NETWORK`) and the `docker network connect` command. The server
  has no Docker socket, so it cannot reconnect itself.
- Shared store modes (OTTR-1476): on a board with workers, the tick records
  the modes of `~/.omp/agent` (needs 1777) and `~/.omp/agent/agent.db` (needs
  666). Each change between two ticks is a `store-mode` finding with the old
  mode, the new mode, and the window between the two ticks. A drift finding
  stays for 24 hours. The check only records: the operator repair keeps
  running, and a repair here would hide the evidence of the cause.

### Supervisor pass and notices

`hostFaultPass()` runs once on each normal tick, after the worker sweep (a
manual tick skips it, like the sweep). For each worker URL it calls
`ops.hostFaults(url, token)`, then runs the server checks.
Each result becomes zero or more findings:

```ts
interface HostFault {
	key: string; // stable identity of the finding
	host: string; // worker hostname, or "server"
	kind: "tmp" | "leftovers" | "stuck-sync" | "devnull" | "dangling-link" | "layer-integrity" | "limits-off" | "alate-unreachable" | "store-mode" | "check-failed";
	text: string; // one line: the fault, its cause, and the repair or the operator action
	repaired: boolean;
	at: number; // first seen
}
```

- **One notice for each finding**: the supervisor keeps findings by `key`. A
  key seen for the first time logs one `supervisor: host fault: <text>`
  console line. A key that stays present logs nothing more.
- A condition finding (`tmp` still above 90% after the sweep, `stuck-sync`,
  `dangling-link`, `limits-off`, `check-failed`) stays while the next tick
  still sees it, and goes when the fault goes.
- A repair finding (swept `/tmp` entries, killed cgroups, a repaired
  `/dev/null`) stays for 24 hours (`REPAIR_NOTICE_MS`) and then expires. Its
  key names the repair (for example the killed cgroup), so a new repair is a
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
  - A child that outlives its run is killed: a real run starts a detached
    child (`setsid`, new session, reparented away from the run) that writes
    a beat file, and exits. The test checks that the beats stop after the
    run ends. `src/workers.test.ts` allows no pid or `/proc` probes.
  - A full scratch dir fails only its own run: two real runs, one writes past
    a small scratch cap. That run ends with `limitStop`. The other run ends
    with exit 0 and no `limitStop`.
  - A descendant that inherited the run's stdout and stderr dies when the
    run's process exits and the run cgroups are on, and the run's stream ends
    long before the descendant would end by itself. With run cgroups off,
    the descendant lives on, the pipe is cut off after the drain window and
    named on the stderr tail, and the result's workerNotes say that the
    run's left-behind processes were not killed.
  - A run's scratch whose run cgroup still holds a live pid stays at run end,
    a `/tmp` repair keeps it while the pid lives, and the next repair after
    the cgroup empties removes it once. A run's scratch with no run cgroup
    stays at run end, the result's workerNotes say so, and a full-`/tmp`
    repair with a live Unix listener's socket inside it never touches the
    scratch: after the repair, the listener still accepts a connection
    (`bun test src/hostFaults.test.ts`).
- Drills, one for each supervisor check (tests that plant the real fault
  where the container allows it):
  - `/tmp` above 90%: a statfs reader that reports 95% used and a temp root
    with a `run-*` dir that looks ended by name, age and marker, holding a
    live Unix listener's socket. The repair removes only what the daemon's
    record returns. The dir stays, and the listener still accepts a
    connection.
  - Cgroups of ended runs: a leftover cgroup under `ottr-runs/` that is not a
    live run's cgroup. The check kills it and reports it.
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
- `scripts/drill-run-cleanup.ts`: a host-runnable drill for the run cleanup
  of OTTR-1395. It needs a root host, because a descendant runs as uid 65534.
  It starts the worker daemon code path and runs, one per case: a run whose
  uid-65534 descendant inherits its stdout, with run cgroups off (the run
  ends, the result's workerNotes name the not-killed processes and the kept
  scratch, and the descendant stays alive), and with run cgroups on (the
  descendant dies at run end even cross-uid, the cgroup empties, and the
  scratch goes);
  and a full-`/tmp` repair over a recorded scratch that holds a live
  uid-65534 Unix listener (the listener still accepts a connection after the
  repair). It prints `PASS`/`FAIL` for each case.

## Non-goals

- Host disk compaction (a host task).
- Limits on server-local runs (`src/runner.ts` without workers) and on the
  microVM runner, which has its own pids cap (`docker/ottr-vm-init`).
- A memory limit for each run: the container's `mem_limit` and the OOM rule
  (docs/specs/worker-oom-continue.md) stay as they are.
- Automatic removal or re-pointing of a dangling link.
- Killing a D-state process.
- A pid namespace per run, a subreaper orphan registry, or any other new
  mechanism that infers run membership outside the run cgroup (see
  "Alternatives considered").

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
- **Infer a run's end from side signals** (rejected after two review rounds):
  the first design ended a run on its pipes' `close` and let the `/tmp`
  repair pick "ended runs' entries" by name, age, `.live` marker and `/proc`
  holds. Both inferences fail: an inherited stdout keeps the pipes open after
  the run's process exits, and a listening Unix socket shows in no fd link,
  so the repair deleted a live listener's socket. The design rule since then:
  a run ends only on its own process exit, the daemon records each ended run,
  and every cleanup (kill, scratch removal, the `/tmp` repair) acts only on
  that record. Nothing deletes a path that the daemon did not create for a
  run and record as ended.
- **Prove run membership from `/proc` scans** (the design of the first four
  review rounds, removed by the operator decision of 2026-11-30, OTTR-1395):
  the scan read each process's `environ` for the run tag and its fd links
  for held paths, and ran a helper as each unreadable uid. The premise
  fails: a root daemon without `CAP_SYS_PTRACE` cannot read another uid's
  `environ` or fd links, the helper misses non-dumpable processes and a
  non-root daemon cannot run it at all, and a listening Unix socket shows in
  no fd link. Every consumer of an incomplete scan either killed the wrong
  set or mistook "could not read" for "not the run's". The drills caught
  each case with a real uid-65534 descendant: it escaped the run-end kill,
  its scratch was deleted under its open file, and the `/hostfaults` repair
  neither saw nor killed it. The scans are gone; the run cgroup is the only
  membership proof.
- **A pid namespace per run**: rejected. Creating one needs
  `clone(CLONE_NEWPID)` with `CAP_SYS_ADMIN`, and the operator decision of
  2026-11-30 adds no worker privilege.
- **A per-run private scratch that the run cannot share**: rejected. The
  scratch is already per run, but permissions cannot make it unsharable:
  all runs of one project share the turn uid (OTTR-994), so a sibling run's
  process can open any path in the scratch, and no permission proves that
  no process holds an fd into it.
- **A child-subreaper orphan registry** (`prctl(PR_SET_CHILD_SUBREAPER)`,
  orphans attributed by `/proc/<pid>/stat` ppid chains): rejected. It needs
  a new syscall path in the daemon, orphan reparenting races the run-end
  scan, orphans of a dead daemon escape to pid 1, and the work container
  (no root) cannot test the cross-uid cases. It replaces one inference of
  run membership with another.

## Risks

- A burst inside one 5 s sample can pass the scratch cap (see "Limit"
  above). The worst case is the 20 GB `/tmp` fallback, which one burst can
  fill. The `/tmp` host check and the board's tmp-full hold stay the second
  line.
- With run cgroups off (Podman, Docker before 28.0), the worker kills nothing
  past omp, and a descendant that the run leaves keeps running until it ends
  by itself. The result's workerNotes and the `limits-off` finding make this
  visible; the scratch cap stop still ends the run's own process at once.
- Without run cgroups, every run's scratch stays until the aged sweep takes
  it (the 6 h age rule of OTTR-754, OTTR-1710) or the operator removes it. A
  host without writable cgroups therefore holds up to 6 h of scratch, and the
  `limits-off` finding asks the operator to turn run cgroups on.
- The run cgroup proves that no process of the run lives. It cannot prove
  anything about a process outside the run that found the scratch path (by
  listing the scratch parent): the cgroup never contained it. The scratch
  path is per run and unique (`mkdtemp`), the daemon holds no fd into it,
  and the run marker beside it covers sibling daemons (OTTR-1295). The
  residual risk is a hostile process of the same uid that hunts the path; a
  run that hostile already owns the turn home.
- The `/tmp` repair frees only scratch that the daemon recorded. A `/tmp`
  filled by other files (or by a previous daemon's runs before a restart)
  stays full: the finding stays and asks the operator. The pre-existing
  hourly sweep (6 h age rule, OTTR-754, OTTR-1710) still runs.
- `cpu.max` throttles a `check` burst above the cap. The measured burst lasts
  seconds, so the cost is small.
