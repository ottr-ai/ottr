# Mutation preflight (OTTR-1378)

## Behavior

Both mutation package scripts run `bun scripts/mutation-preflight.ts` first.
A non-zero preflight result prevents the next command through `&&`.
The preflight never starts Stryker, takes its lock, or stops a process.

The preflight checks all three conditions and prints one line for each condition:

- TMPDIR filesystem space, from `statfsSync(tmpdir())`: `bavail * frsize` must reach 2 GiB (2147483648 bytes).
- Linux memory, from `MemAvailable` in `/proc/meminfo`: the value must reach 4 GiB (4294967296 bytes).
  Other platforms print an explicit memory-check skip.
- The mutation lock: report its path and its absent, live, stale, or invalid state.

Each resource line shows the measured byte count and the minimum byte count.
A value equal to its minimum passes.
Exit 0 means that every applicable check passes.
Exit 1 means that a check fails, or the preflight cannot read or parse its required input.
Each failure has one reason line.
Other checks still run after a failure, so every run reports the lock state.

## Lock contract

`scripts/stryker-base.mjs` passes `join(OTTR_TMP_ROOT ?? tmpdir(), "ott-stryker")` to `acquireMutationLock`.
That function appends `.lock` and writes JSON with one `pid` field.
The preflight uses that same path, including the `OTTR_TMP_ROOT` override.
The sandbox TMPDIR and the host lock root can differ.

Only a positive integer PID within the signed 32-bit range can reach `process.kill(pid, 0)`.
A live PID blocks the preflight and keeps the lock, as task acceptance item 1 requires.
A reused PID also blocks it.
Only `ESRCH` permits stale-lock removal.
`EPERM`, other probe errors, invalid JSON, and invalid PIDs keep the lock and fail the check.
Before removal, the preflight compares the file identity and contents with its original read.
A changed lock blocks the preflight and stays untouched.
The existing Stryker lock still controls concurrent acquisition after the preflight exits.

## Threshold overrides

`MUTATION_MIN_TMP_FREE_BYTES` and `MUTATION_MIN_MEM_AVAILABLE_BYTES` accept decimal integer byte counts.
An override can equal or exceed its default minimum, but cannot lower it.
Invalid, unsafe, or lower values fail the check.
These overrides permit fault tests without disk allocation or memory pressure.

## Acceptance checks

- Use real temporary files and real subprocesses for the CLI tests.
- Create a stale fixture from a real `acquireMutationLock` file and a child that exits.
  The preflight removes the stale fixture, names its PID, and exits 0.
- Write the test process PID into a lock.
  The preflight keeps its exact contents and exits 1.
- Cover the default lock root and a distinct `OTTR_TMP_ROOT` with real files.
- Raise the disk minimum above measured free space.
  The preflight exits 1 and prints the measured byte count and the minimum.
- On Linux, raise the memory minimum above the real `MemAvailable` value.
  The preflight exits 1 and prints both byte counts.
- Check invalid lock inputs, probe errors other than `ESRCH`, and lock replacement.
- Use fixed-seed properties for the PID and threshold input boundaries.
- Run the script directly on a healthy host and observe all three lines without a Stryker launch.
- Run `bun run check` and `bun test --timeout=20000`.

## Boundaries and non-goals

The checks measure current host conditions, not future resource use.
The memory check reads host `MemAvailable`, not cgroup headroom.
Existing cgroup-aware Stryker concurrency stays unchanged.
The preflight creates no scratch files or directories.
It removes only a lock whose PID probe returns `ESRCH` and whose snapshot still matches.
There is no portable atomic compare-and-unlink operation, so the existing acquisition lock remains necessary.
No orphan-process cleanup, new dependency, gate reduction, or mutation configuration change belongs to this task.
